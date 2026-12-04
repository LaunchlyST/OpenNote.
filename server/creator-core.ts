/**
 * Desknoty Creator core: workspaces, roles and permissions, API-key auth,
 * secret sealing, rate limits, notifications and the event bus used by
 * webhooks. Every Creator router relies on `req.cw` set here.
 *
 * Data is always scoped by the workspace OWNER's user id (`req.creatorUser`).
 * A team member acts inside the owner's workspace with the permissions of
 * their role; the owner must hold an active Pro plan for anyone to get in.
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import { auth } from './auth.ts'
import { sql } from './db.ts'
import { planOf } from './plans.ts'

export const now = () => new Date().toISOString()
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')
export const newId = (p: string) => `${p}_${randomBytes(12).toString('base64url')}`

/* ------------------------------------------------------------------ */
/* Roles and permissions                                               */
/* ------------------------------------------------------------------ */

export const PERMISSIONS = [
  'devices.view', 'devices.control', 'devices.manage',
  'media.view', 'media.edit',
  'automation.view', 'automation.edit', 'automation.run',
  'social.view', 'social.edit', 'social.publish',
  'developer.manage', 'team.manage', 'backups.manage', 'settings.manage', 'activity.view',
] as const
export type Perm = (typeof PERMISSIONS)[number]
export const ROLES = ['owner', 'admin', 'editor', 'operator', 'viewer'] as const
export type Role = (typeof ROLES)[number]

const VIEW: Perm[] = ['devices.view', 'media.view', 'automation.view', 'social.view', 'activity.view']
export const ROLE_PERMS: Record<Role, Perm[]> = {
  owner: [...PERMISSIONS],
  admin: [...PERMISSIONS],
  editor: [...VIEW, 'media.edit', 'automation.edit', 'social.edit'],
  operator: [...VIEW, 'devices.control', 'automation.run'],
  viewer: VIEW,
}
export const ROLE_LABEL: Record<Role, string> = { owner: 'Owner', admin: 'Administrator', editor: 'Editor', operator: 'Operator', viewer: 'Viewer' }

export interface CW {
  owner: string // workspace owner (all data belongs to them)
  actor: string // who is acting (user id, or "key:<id>")
  role: Role
  perms: Set<Perm>
  via: 'session' | 'key'
  keyId?: string
}
export type CReq = Request & { creatorUser?: string; cw?: CW }

export function permsFor(role: Role, extra?: { add?: string[]; remove?: string[] }): Set<Perm> {
  const s = new Set<Perm>(ROLE_PERMS[role])
  for (const p of extra?.add ?? []) if ((PERMISSIONS as readonly string[]).includes(p)) s.add(p as Perm)
  for (const p of extra?.remove ?? []) s.delete(p as Perm)
  if (role === 'owner') return new Set(PERMISSIONS)
  return s
}

/** Route guard: `can('media.edit')`. */
export const can = (...need: Perm[]) => (req: CReq, res: Response, next: NextFunction) => {
  const cw = req.cw
  if (!cw) return void res.status(401).json({ error: 'Not signed in.' })
  const missing = need.find((p) => !cw.perms.has(p))
  if (missing) return void res.status(403).json({ error: `Your role does not allow this (${missing}).`, permission: missing })
  next()
}

export async function ensureCoreTables() {
  await sql.exec(`
    CREATE TABLE IF NOT EXISTS creator_member (
      id TEXT PRIMARY KEY,
      "ownerId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      "userId" TEXT,
      role TEXT NOT NULL,
      perms TEXT NOT NULL DEFAULT '{}',
      "tokenHash" TEXT,
      "invitedBy" TEXT NOT NULL,
      "createdAt" TEXT NOT NULL,
      "expiresAt" TEXT,
      "acceptedAt" TEXT,
      "revokedAt" TEXT
    );
    CREATE INDEX IF NOT EXISTS creator_member_owner ON creator_member ("ownerId");
    CREATE INDEX IF NOT EXISTS creator_member_user ON creator_member ("userId");
    CREATE TABLE IF NOT EXISTS creator_notice (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      at TEXT NOT NULL,
      level TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      link TEXT NOT NULL DEFAULT '',
      "readAt" TEXT
    );
    CREATE INDEX IF NOT EXISTS creator_notice_owner ON creator_notice ("userId", at);
    CREATE TABLE IF NOT EXISTS creator_setting (
      "userId" TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
      data TEXT NOT NULL DEFAULT '{}',
      "updatedAt" TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS creator_apikey (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      prefix TEXT NOT NULL,
      "keyHash" TEXT NOT NULL UNIQUE,
      scopes TEXT NOT NULL,
      "createdBy" TEXT NOT NULL,
      "createdAt" TEXT NOT NULL,
      "expiresAt" TEXT,
      "lastUsedAt" TEXT,
      "revokedAt" TEXT,
      "rateLimit" INTEGER NOT NULL DEFAULT 120
    );
    CREATE TABLE IF NOT EXISTS creator_apilog (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL,
      "keyId" TEXT NOT NULL,
      at TEXT NOT NULL,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      status INTEGER NOT NULL,
      ms INTEGER NOT NULL,
      via TEXT NOT NULL DEFAULT 'api'
    );
    CREATE INDEX IF NOT EXISTS creator_apilog_owner ON creator_apilog ("userId", at);
  `)
}

/* ------------------------------------------------------------------ */
/* Session → workspace                                                 */
/* ------------------------------------------------------------------ */

async function isPro(userId: string) {
  const u = await sql.get<{ plan: string | null }>('SELECT plan FROM "user" WHERE id = ?', userId)
  return planOf(u) === 'pro'
}

/**
 * Resolves the workspace for a signed-in browser. The header
 * `X-Creator-Workspace: <ownerId>` (or `?ws=`) picks a team workspace the user
 * has accepted an invitation to; without it the user's own workspace is used.
 */
export async function workspaceFor(userId: string, wanted?: string | null): Promise<CW | { error: string; status: number }> {
  if (!wanted || wanted === userId) return { owner: userId, actor: userId, role: 'owner', perms: permsFor('owner'), via: 'session' }
  const m = await sql.get<{ role: string; perms: string }>(
    'SELECT role, perms FROM creator_member WHERE "ownerId" = ? AND "userId" = ? AND "acceptedAt" IS NOT NULL AND "revokedAt" IS NULL', wanted, userId)
  if (!m || !(ROLES as readonly string[]).includes(m.role)) return { error: 'You are not a member of that workspace.', status: 403 }
  if (!(await isPro(wanted))) return { error: 'That workspace’s owner no longer has Desknoty Pro, so Creator is paused for the team.', status: 402 }
  return { owner: wanted, actor: userId, role: m.role as Role, perms: permsFor(m.role as Role, JSON.parse(m.perms || '{}')), via: 'session' }
}

export async function withWorkspace(req: CReq, res: Response, next: NextFunction) {
  const s = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) }).catch(() => null)
  if (!s?.user?.id) return void res.status(401).json({ error: 'Not signed in.' })
  const wanted = (req.headers['x-creator-workspace'] as string | undefined) ?? (typeof req.query.ws === 'string' ? req.query.ws : null)
  const cw = await workspaceFor(s.user.id, wanted)
  if ('error' in cw) return void res.status(cw.status).json({ error: cw.error })
  req.cw = cw
  req.creatorUser = cw.owner
  res.set('Cache-Control', 'no-store')
  next()
}

/* ------------------------------------------------------------------ */
/* API keys                                                            */
/* ------------------------------------------------------------------ */

/** Scopes a key can carry; each maps onto role permissions. */
export const SCOPES: Record<string, Perm[]> = {
  'devices:read': ['devices.view'],
  'devices:write': ['devices.view', 'devices.control', 'devices.manage'],
  'media:read': ['media.view'],
  'media:write': ['media.view', 'media.edit'],
  'automation:read': ['automation.view'],
  'automation:write': ['automation.view', 'automation.edit', 'automation.run'],
  'publishing:read': ['social.view'],
  'publishing:write': ['social.view', 'social.edit', 'social.publish'],
  'activity:read': ['activity.view'],
}
export const KEY_PREFIX = 'dsk_live_'

export async function keyAuth(header: string | undefined): Promise<CW | { error: string; status: number }> {
  const token = (header ?? '').replace(/^Bearer\s+/i, '').trim()
  if (!token.startsWith(KEY_PREFIX)) return { error: 'Missing or malformed API key. Send "Authorization: Bearer dsk_live_…".', status: 401 }
  const k = await sql.get<{ id: string; userId: string; scopes: string; expiresAt: string | null; revokedAt: string | null; rateLimit: number }>(
    'SELECT id, "userId", scopes, "expiresAt", "revokedAt", "rateLimit" FROM creator_apikey WHERE "keyHash" = ?', sha256(token))
  if (!k || k.revokedAt) return { error: 'This API key is not valid or was revoked.', status: 401 }
  if (k.expiresAt && k.expiresAt < now()) return { error: 'This API key has expired.', status: 401 }
  if (!(await isPro(k.userId))) return { error: 'Creator needs Desknoty Pro.', status: 402 }
  if (!rateLimit(`key:${k.id}`, k.rateLimit || 120, 60_000)) return { error: 'Rate limit reached. Try again in a minute.', status: 429 }
  const perms = new Set<Perm>()
  for (const s of JSON.parse(k.scopes) as string[]) for (const p of SCOPES[s] ?? []) perms.add(p)
  void sql.run('UPDATE creator_apikey SET "lastUsedAt" = ? WHERE id = ?', now(), k.id)
  return { owner: k.userId, actor: `key:${k.id}`, role: 'operator', perms, via: 'key', keyId: k.id }
}

export function withApiKey(via: 'api' | 'mcp' = 'api') {
  return async (req: CReq, res: Response, next: NextFunction) => {
    const cw = await keyAuth(req.headers.authorization)
    if ('error' in cw) return void res.status(cw.status).json({ error: cw.error })
    req.cw = cw
    req.creatorUser = cw.owner
    res.set('Cache-Control', 'no-store')
    const t0 = Date.now()
    const how = req.headers['x-via'] === 'mcp' ? 'mcp' : via
    res.on('finish', () => {
      void sql.run('INSERT INTO creator_apilog (id, "userId", "keyId", at, method, path, status, ms, via) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        randomUUID(), cw.owner, cw.keyId!, now(), req.method, req.originalUrl.split('?')[0].slice(0, 200), res.statusCode, Date.now() - t0, how)
    })
    next()
  }
}

/* ------------------------------------------------------------------ */
/* Rate limiting (fixed window, per process)                           */
/* ------------------------------------------------------------------ */

const windows = new Map<string, { start: number; n: number }>()
export function rateLimit(key: string, max: number, ms: number) {
  const t = Date.now()
  const w = windows.get(key)
  if (!w || t - w.start >= ms) { windows.set(key, { start: t, n: 1 }); return true }
  w.n++
  if (windows.size > 50_000) for (const [k, v] of windows) if (t - v.start > ms) windows.delete(k)
  return w.n <= max
}
export const limit = (name: string, max: number, ms = 60_000) => (req: CReq, res: Response, next: NextFunction) =>
  rateLimit(`${name}:${req.cw?.actor ?? req.ip}`, max, ms) ? next() : void res.status(429).json({ error: 'Too many requests. Please slow down.' })

/* ------------------------------------------------------------------ */
/* Secrets at rest: AES-256-GCM                                        */
/* ------------------------------------------------------------------ */

function secretKey() {
  const base = process.env.CREATOR_ENCRYPTION_KEY || `${process.env.BETTER_AUTH_SECRET ?? ''}:desknoty-creator`
  if (base.length < 24) throw new Error('Set CREATOR_ENCRYPTION_KEY (or BETTER_AUTH_SECRET) before storing secrets.')
  return createHash('sha256').update(base).digest()
}
export function seal(plain: string): string {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', secretKey(), iv)
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()])
  return `v1.${iv.toString('base64url')}.${c.getAuthTag().toString('base64url')}.${enc.toString('base64url')}`
}
export function unseal(box: string): string {
  const [v, iv, tag, enc] = box.split('.')
  if (v !== 'v1') throw new Error('Unknown secret format.')
  const d = createDecipheriv('aes-256-gcm', secretKey(), Buffer.from(iv, 'base64url'))
  d.setAuthTag(Buffer.from(tag, 'base64url'))
  return Buffer.concat([d.update(Buffer.from(enc, 'base64url')), d.final()]).toString('utf8')
}
export const hmac = (secret: string, body: string) => createHmac('sha256', secret).update(body).digest('hex')
export function safeEqual(a: string, b: string) {
  const x = Buffer.from(a); const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

/* ------------------------------------------------------------------ */
/* Settings, notifications, events                                     */
/* ------------------------------------------------------------------ */

export const DEFAULT_SETTINGS = {
  timezone: 'UTC',
  maxConcurrentJobs: 2, // per computer
  heavyJobMinFreeMemMB: 1024,
  storageWarnGB: 0, // 0 = no warning; no limit is ever enforced
  backupRetention: 0, // 0 = keep every backup
  requirePublishApproval: true,
  ollamaModel: 'qwen2.5:1.5b',
}
export type Settings = typeof DEFAULT_SETTINGS

export async function getSettings(userId: string): Promise<Settings> {
  const r = await sql.get<{ data: string }>('SELECT data FROM creator_setting WHERE "userId" = ?', userId)
  return { ...DEFAULT_SETTINGS, ...(r ? JSON.parse(r.data) : {}) }
}
export async function saveSettings(userId: string, patch: Partial<Settings>) {
  const cur = await getSettings(userId)
  const next = { ...cur }
  for (const [k, v] of Object.entries(patch)) {
    if (!(k in DEFAULT_SETTINGS)) continue
    const def = (DEFAULT_SETTINGS as Record<string, unknown>)[k]
    if (typeof v !== typeof def) continue
    if (typeof v === 'string' && v.length > 80) continue
    if (typeof v === 'number' && (!Number.isFinite(v) || v < 0 || v > 1e6)) continue
    ;(next as Record<string, unknown>)[k] = v
  }
  if (!isTimeZone(next.timezone)) next.timezone = cur.timezone
  const t = now()
  const exists = await sql.get('SELECT 1 AS x FROM creator_setting WHERE "userId" = ?', userId)
  if (exists) await sql.run('UPDATE creator_setting SET data = ?, "updatedAt" = ? WHERE "userId" = ?', JSON.stringify(next), t, userId)
  else await sql.run('INSERT INTO creator_setting ("userId", data, "updatedAt") VALUES (?, ?, ?)', userId, JSON.stringify(next), t)
  return next
}

export function isTimeZone(tz: string) {
  try { new Intl.DateTimeFormat('en-GB', { timeZone: tz }); return true } catch { return false }
}

export async function notify(userId: string, level: 'info' | 'success' | 'warning' | 'error', title: string, body = '', link = '') {
  await sql.run('INSERT INTO creator_notice (id, "userId", at, level, title, body, link) VALUES (?, ?, ?, ?, ?, ?, ?)',
    randomUUID(), userId, now(), level, title.slice(0, 200), body.slice(0, 1000), link.slice(0, 200))
  bus.emit(userId, 'notice', { level, title })
}

type Listener = (userId: string, type: string, data: Record<string, unknown>) => void
/** In-process event bus: webhooks, live browser updates and file triggers subscribe to it. */
export const bus = {
  listeners: [] as Listener[],
  on(fn: Listener) { this.listeners.push(fn) },
  emit(userId: string, type: string, data: Record<string, unknown>) {
    for (const l of this.listeners) { try { l(userId, type, data) } catch (e) { console.error('creator event', type, e) } }
  },
}

export function cleanText(v: unknown, max = 120): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim().slice(0, max)
  return t || null
}
export const toJson = <T>(s: string | null | undefined, d: T): T => { try { return s ? (JSON.parse(s) as T) : d } catch { return d } }

/* ------------------------------------------------------------------ */
/* Time zones: next local wall-clock time as a UTC instant             */
/* ------------------------------------------------------------------ */

/** Offset (ms) of `tz` at the instant `utc`. */
export function tzOffset(utc: Date, tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(utc).map((x) => [x.type, x.value]))
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second)
  return asUtc - Math.floor(utc.getTime() / 1000) * 1000
}
/** The UTC instant for a local wall time in `tz`. */
export function zoned(y: number, mo: number, d: number, h: number, mi: number, tz: string) {
  const guess = Date.UTC(y, mo, d, h, mi)
  let t = guess - tzOffset(new Date(guess), tz)
  t = guess - tzOffset(new Date(t), tz)
  return new Date(t)
}
/** Local calendar parts of an instant in `tz`. */
export function localParts(utc: Date, tz: string) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(utc).map((x) => [x.type, x.value]))
  return { y: +p.year, mo: +p.month - 1, d: +p.day, h: +p.hour, mi: +p.minute, dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(p.weekday) }
}
