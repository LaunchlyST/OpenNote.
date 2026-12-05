import { createHash, randomBytes, randomUUID } from 'node:crypto'
import type { IncomingMessage, Server } from 'node:http'
import { Router } from 'express'
import type { Request, Response } from 'express'
import { WebSocketServer, WebSocket } from 'ws'
import type { RawData } from 'ws'
import { fromNodeHeaders } from 'better-auth/node'
import { auth } from './auth.ts'
import { sql } from './db.ts'
import { planOf } from './plans.ts'
import { bus, can, ensureCoreTables, workspaceFor, withWorkspace } from './creator-core.ts'
import type { CReq, CW, Perm } from './creator-core.ts'
import { mediaRouter } from './creator-media.ts'
import { enqueueJob, tasksRouter } from './creator-tasks.ts'
import { socialRouter } from './creator-social.ts'
import { devRouter } from './creator-dev.ts'
import { teamRouter } from './creator-team.ts'
import { backupsRouter } from './creator-backups.ts'
import { aiRouter } from './creator-ai.ts'

/**
 * Desknoty Creator API. Mounted behind requirePlan('pro') in index.ts, so every
 * HTTP route here is already limited to signed-in Pro accounts. Every query is
 * scoped by the signed-in user's id: one account can never address another's
 * projects, phones, groups, browser profiles, computers or logs.
 *
 * Nothing is ever deleted automatically. "Delete" moves a row to the bin
 * (deletedAt is set) and it can be restored at any time.
 */

const now = () => new Date().toISOString()
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex')

export async function ensureCreatorTables() {
  await ensureCoreTables()
  const [m, t, so, d, b] = await Promise.all([import('./creator-media.ts'), import('./creator-tasks.ts'), import('./creator-social.ts'), import('./creator-dev.ts'), import('./creator-backups.ts')])
  await m.ensureMediaTables(); await t.ensureTaskTables(); await so.ensureSocialTables(); await d.ensureDevTables(); await b.ensureBackupTables()
  await sql.exec(`
    CREATE TABLE IF NOT EXISTS creator_item (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      "projectId" TEXT,
      name TEXT NOT NULL,
      data TEXT NOT NULL DEFAULT '{}',
      "createdAt" TEXT NOT NULL,
      "updatedAt" TEXT NOT NULL,
      "deletedAt" TEXT
    );
    CREATE INDEX IF NOT EXISTS creator_item_owner ON creator_item ("userId", kind);
    CREATE TABLE IF NOT EXISTS creator_activity (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      at TEXT NOT NULL,
      action TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS creator_activity_owner ON creator_activity ("userId", at);
    CREATE TABLE IF NOT EXISTS creator_computer (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      "tokenHash" TEXT NOT NULL UNIQUE,
      info TEXT NOT NULL DEFAULT '{}',
      "createdAt" TEXT NOT NULL,
      "lastSeen" TEXT,
      "revokedAt" TEXT
    );
    CREATE TABLE IF NOT EXISTS creator_pairing (
      "codeHash" TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      "expiresAt" TEXT NOT NULL,
      "usedAt" TEXT
    );
  `)
}

/** Things a user can own any number of. No limits are applied. */
const KINDS = new Set(['project', 'phone', 'group', 'browser', 'video', 'workflow', 'component'])
/** Which permission area each item kind belongs to. */
const AREA: Record<string, [Perm, Perm]> = {
  project: ['devices.view', 'devices.manage'], phone: ['devices.view', 'devices.manage'], group: ['devices.view', 'devices.manage'], browser: ['devices.view', 'devices.manage'],
  video: ['media.view', 'media.edit'], workflow: ['automation.view', 'automation.edit'], component: ['automation.view', 'automation.edit'],
}
const kindGuard = (write: boolean) => (req: CReq, res: Response, next: () => void) => {
  const a = AREA[String(req.params.kind)]
  if (!a) return void res.status(404).json({ error: 'Not found.' })
  return can(a[write ? 1 : 0])(req, res, next)
}

export async function logActivity(userId: string, action: string, target = '', detail = '') {
  await sql.run(
    'INSERT INTO creator_activity (id, "userId", at, action, target, detail) VALUES (?, ?, ?, ?, ?, ?)',
    randomUUID(), userId, now(), action.slice(0, 80), target.slice(0, 200), detail.slice(0, 500),
  )
}

type Authed = CReq

function cleanName(v: unknown): string | null {
  if (typeof v !== 'string') return null
  const t = v.trim().slice(0, 120)
  return t || null
}

function cleanData(v: unknown): string | null {
  if (v === undefined) return null
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const s = JSON.stringify(v)
  return s.length <= 200_000 ? s : null
}

interface ItemRow { id: string; kind: string; projectId: string | null; name: string; data: string; createdAt: string; updatedAt: string; deletedAt: string | null }
const toItem = (r: ItemRow) => ({ ...r, data: JSON.parse(r.data || '{}') })
const COLS = 'id, kind, "projectId", name, data, "createdAt", "updatedAt", "deletedAt"'

/** Browser (session) entry point: resolves the workspace, then the shared feature routes. */
export function creatorRouter() {
  const r = Router()
  r.use(withWorkspace)
  r.get('/access', (req: Authed, res) => res.json({ ok: true, plan: 'pro', workspace: req.cw!.owner, role: req.cw!.role, perms: [...req.cw!.perms], me: req.cw!.actor }))
  r.use('/team', teamRouter())
  r.get('/dev/mcp-tools', can('developer.manage'), async (_req, res) => res.json({ items: (await import('./creator-api.ts')).mcpToolList() }))
  r.use('/dev', devRouter())
  r.use(creatorFeatures())
  return r
}

/** Feature routes shared by the browser dashboard and the public API (/api/v1). */
export function creatorFeatures() {
  const r = Router()
  r.use('/media', mediaRouter())
  r.use(tasksRouter())
  r.use('/social', socialRouter())
  r.use('/backups', backupsRouter())
  r.use('/ai', aiRouter())

  // ---- items: projects, phones, groups, browser profiles ----
  r.get('/items/:kind', kindGuard(false), async (req: Authed, res) => {
    const kind = String(req.params.kind)
    if (!KINDS.has(kind)) return void res.status(404).json({ error: 'Not found.' })
    const bin = req.query.bin === '1'
    const rows = await sql.all<ItemRow>(
      `SELECT ${COLS} FROM creator_item WHERE "userId" = ? AND kind = ? AND "deletedAt" IS ${bin ? 'NOT ' : ''}NULL ORDER BY "createdAt"`,
      req.creatorUser!, kind,
    )
    res.json({ items: rows.map(toItem) })
  })

  r.post('/items/:kind', kindGuard(true), async (req: Authed, res) => {
    const kind = String(req.params.kind)
    if (!KINDS.has(kind)) return void res.status(404).json({ error: 'Not found.' })
    const name = cleanName(req.body?.name)
    const data = cleanData(req.body?.data ?? {})
    if (!name || data === null) return void res.status(400).json({ error: 'A name and valid settings are needed.' })
    const projectId = kind === 'project' ? null : typeof req.body?.projectId === 'string' ? req.body.projectId : null
    if (projectId && !(await owns(req.creatorUser!, projectId, 'project')))
      return void res.status(400).json({ error: 'Unknown project.' })
    const count = Math.min(Math.max(Number(req.body?.count) || 1, 1), 100) // per request, not a total limit
    const out = []
    for (let i = 0; i < count; i++) {
      const id = randomUUID(); const t = now()
      const n = count > 1 ? `${name} ${i + 1}` : name
      await sql.run(
        'INSERT INTO creator_item (id, "userId", kind, "projectId", name, data, "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        id, req.creatorUser!, kind, projectId, n, data, t, t,
      )
      out.push({ id, kind, projectId, name: n, data: JSON.parse(data), createdAt: t, updatedAt: t, deletedAt: null })
    }
    await logActivity(req.creatorUser!, `${kind}.create`, out.map((o) => o.name).join(', ').slice(0, 200), actorNote(req))
    res.status(201).json({ items: out })
  })

  r.patch('/items/:kind/:id', kindGuard(true), async (req: Authed, res) => {
    const kind = String(req.params.kind); const id = String(req.params.id)
    const row = await load(req.creatorUser!, id, kind)
    if (!row) return void res.status(404).json({ error: 'Not found.' })
    const name = req.body?.name === undefined ? row.name : cleanName(req.body.name)
    const data = req.body?.data === undefined ? row.data : cleanData(req.body.data)
    if (!name || data === null) return void res.status(400).json({ error: 'Invalid name or settings.' })
    let projectId = row.projectId
    if (kind !== 'project' && typeof req.body?.projectId === 'string') {
      if (!(await owns(req.creatorUser!, req.body.projectId, 'project'))) return void res.status(400).json({ error: 'Unknown project.' })
      projectId = req.body.projectId
    }
    const t = now()
    await sql.run('UPDATE creator_item SET name = ?, data = ?, "projectId" = ?, "updatedAt" = ? WHERE id = ? AND "userId" = ?', name, data, projectId, t, id, req.creatorUser!)
    if (name !== row.name) await logActivity(req.creatorUser!, `${kind}.rename`, `${row.name} → ${name}`)
    else if (req.body?.log) await logActivity(req.creatorUser!, `${kind}.${String(req.body.log).slice(0, 30)}`, name)
    res.json({ item: toItem({ ...row, name, data, projectId, updatedAt: t }) })
  })

  r.post('/items/:kind/:id/duplicate', kindGuard(true), async (req: Authed, res) => {
    const kind = String(req.params.kind); const id = String(req.params.id)
    const row = await load(req.creatorUser!, id, kind)
    if (!row) return void res.status(404).json({ error: 'Not found.' })
    const t = now(); const newId = randomUUID(); const name = `${row.name} copy`.slice(0, 120)
    const strip = (s: string) => { const d = JSON.parse(s || '{}'); delete d.serial; delete d.state; return JSON.stringify(d) }
    const data = strip(row.data)
    await sql.run(
      'INSERT INTO creator_item (id, "userId", kind, "projectId", name, data, "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      newId, req.creatorUser!, kind, row.projectId, name, data, t, t,
    )
    if (kind === 'project') {
      // A duplicated project gets copies of its phones, groups and browser profiles (settings only).
      const children = await sql.all<ItemRow>(`SELECT ${COLS} FROM creator_item WHERE "userId" = ? AND "projectId" = ? AND "deletedAt" IS NULL`, req.creatorUser!, id)
      for (const c of children)
        await sql.run(
          'INSERT INTO creator_item (id, "userId", kind, "projectId", name, data, "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          randomUUID(), req.creatorUser!, c.kind, newId, c.name, strip(c.data), t, t,
        )
    }
    await logActivity(req.creatorUser!, `${kind}.duplicate`, `${row.name} → ${name}`)
    res.status(201).json({ item: toItem({ ...row, id: newId, name, data, createdAt: t, updatedAt: t, deletedAt: null }) })
  })

  // Delete = move to the bin. Restore brings it back. Nothing is purged automatically.
  r.delete('/items/:kind/:id', kindGuard(true), async (req: Authed, res) => {
    const kind = String(req.params.kind); const id = String(req.params.id)
    const row = await load(req.creatorUser!, id, kind)
    if (!row) return void res.status(404).json({ error: 'Not found.' })
    await sql.run('UPDATE creator_item SET "deletedAt" = ? WHERE id = ? AND "userId" = ?', now(), id, req.creatorUser!)
    await logActivity(req.creatorUser!, `${kind}.delete`, row.name, 'Moved to the bin; can be restored.')
    res.json({ ok: true })
  })
  r.post('/items/:kind/:id/restore', kindGuard(true), async (req: Authed, res) => {
    const kind = String(req.params.kind); const id = String(req.params.id)
    const row = await load(req.creatorUser!, id, kind, true)
    if (!row) return void res.status(404).json({ error: 'Not found.' })
    await sql.run('UPDATE creator_item SET "deletedAt" = NULL WHERE id = ? AND "userId" = ?', id, req.creatorUser!)
    await logActivity(req.creatorUser!, `${kind}.restore`, row.name)
    res.json({ ok: true })
  })

  // ---- activity log ----
  r.get('/activity', can('activity.view'), async (req: Authed, res) => {
    const rows = await sql.all('SELECT at, action, target, detail FROM creator_activity WHERE "userId" = ? ORDER BY at DESC LIMIT 2000', req.creatorUser!)
    res.json({ items: rows })
  })
  r.post('/activity', can('devices.view'), async (req: Authed, res) => {
    const action = cleanName(req.body?.action)
    if (!action) return void res.status(400).json({ error: 'Missing action.' })
    await logActivity(req.creatorUser!, action, String(req.body?.target ?? ''), `${String(req.body?.detail ?? '')}${actorNote(req)}`)
    res.json({ ok: true })
  })

  // ---- computers (desktop companion) ----
  r.get('/computers', can('devices.view'), async (req: Authed, res) => {
    const rows = await sql.all<{ id: string; name: string; info: string; createdAt: string; lastSeen: string | null }>(
      'SELECT id, name, info, "createdAt", "lastSeen" FROM creator_computer WHERE "userId" = ? AND "revokedAt" IS NULL ORDER BY "createdAt"', req.creatorUser!,
    )
    res.json({ items: rows.map((c) => ({ ...c, info: JSON.parse(c.info || '{}'), online: hub.isOnline(req.creatorUser!, c.id) })) })
  })
  r.post('/computers/pairing', can('settings.manage'), async (req: Authed, res) => {
    const code = randomBytes(5).toString('hex').toUpperCase() // 10 characters, single use, 10 minutes
    await sql.run('INSERT INTO creator_pairing ("codeHash", "userId", "expiresAt") VALUES (?, ?, ?)', sha256(code), req.creatorUser!, new Date(Date.now() + 600_000).toISOString())
    await logActivity(req.creatorUser!, 'computer.pairing-code')
    res.json({ code, expiresInSeconds: 600 })
  })
  /** Run one device operation on a computer (dashboard tools and the public API). */
  r.post('/computers/:id/ops', can('devices.view'), async (req: Authed, res) => {
    const op = String(req.body?.op ?? '')
    if (!OPS.has(op) || op.startsWith('stream.') || op.startsWith('mirror.') || op.startsWith('files.upload') || op === 'apk.install' || op === 'file.push') return void res.status(400).json({ error: 'That operation is not available here.' })
    const need: Perm = READ_OPS.test(op) ? 'devices.view' : MANAGE_OPS.test(op) ? 'devices.manage' : 'devices.control'
    if (!req.cw!.perms.has(need)) return void res.status(403).json({ error: `Your role does not allow this (${need}).` })
    const args = req.body?.args && typeof req.body.args === 'object' ? req.body.args : {}
    try {
      const { data } = await hub.ask(req.creatorUser!, op, args, { computerId: String(req.params.id), timeoutMs: op === 'phone.start' ? 20 * 60_000 : op === 'app.check' ? 600_000 : op === 'sdk.images' ? 240_000 : 120_000 })
      if (!QUIET.test(op)) await logActivity(req.creatorUser!, `phone.${op}`, String((args as { serial?: string }).serial ?? ''), `computer ${String(req.params.id).slice(0, 8)}${actorNote(req)}`)
      res.json({ ok: true, data })
    } catch (e) { res.status(502).json({ error: (e as Error).message }) }
  })
  /** Download an Android version (official emulator system image) on that computer, as a task with progress. */
  r.post('/computers/:id/android-images', can('devices.manage'), async (req: Authed, res) => {
    const image = String(req.body?.image ?? '')
    if (!/^system-images;android-\d+(?:-ext\d+)?;[\w.-]+;[\w.-]+$/.test(image)) return void res.status(400).json({ error: 'Pick an Android version.' })
    if (req.body?.acceptLicense !== true) return void res.status(400).json({ error: 'Accept the Android SDK License first.' })
    const comp = await sql.get('SELECT id FROM creator_computer WHERE id = ? AND "userId" = ? AND "revokedAt" IS NULL', String(req.params.id), req.creatorUser!)
    if (!comp) return void res.status(404).json({ error: 'Computer not found.' })
    const id = await enqueueJob(req.creatorUser!, { title: `Download ${image.split(';').slice(1).join(' ')}`, op: 'sdk.install', args: { image, acceptLicense: true }, computerId: String(req.params.id), maxAttempts: 2, createdBy: req.cw!.actor })
    await logActivity(req.creatorUser!, 'computer.android-image', image, `computer ${String(req.params.id).slice(0, 8)}${actorNote(req)}`)
    res.json({ taskId: id })
  })
  r.patch('/computers/:id', can('settings.manage'), async (req: Authed, res) => {
    const name = cleanName(req.body?.name)
    if (!name) return void res.status(400).json({ error: 'Name needed.' })
    const r2 = await sql.run('UPDATE creator_computer SET name = ? WHERE id = ? AND "userId" = ? AND "revokedAt" IS NULL', name, String(req.params.id), req.creatorUser!)
    res.status(r2.changes ? 200 : 404).json({ ok: Boolean(r2.changes) })
  })
  r.delete('/computers/:id', can('settings.manage'), async (req: Authed, res) => {
    const id = String(req.params.id)
    const r2 = await sql.run('UPDATE creator_computer SET "revokedAt" = ? WHERE id = ? AND "userId" = ? AND "revokedAt" IS NULL', now(), id, req.creatorUser!)
    if (r2.changes) { hub.kick(req.creatorUser!, id); await logActivity(req.creatorUser!, 'computer.disconnect', id) }
    res.status(r2.changes ? 200 : 404).json({ ok: Boolean(r2.changes) })
  })

  r.use((_req, res) => res.status(404).json({ error: 'Not found.' }))
  return r
}

/** Marks audit entries made by a team member or an API key. */
export const actorNote = (req: CReq) => (req.cw && req.cw.actor !== req.cw.owner ? ` · by ${req.cw.actor.startsWith('key:') ? `API key ${req.cw.actor.slice(4, 12)}` : `member ${req.cw.actor.slice(0, 8)}`}` : '')

async function load(userId: string, id: string, kind: string, inBin = false) {
  return sql.get<ItemRow>(
    `SELECT ${COLS} FROM creator_item WHERE id = ? AND "userId" = ? AND kind = ? AND "deletedAt" IS ${inBin ? 'NOT ' : ''}NULL`,
    id, userId, kind,
  )
}
async function owns(userId: string, id: string, kind: string) {
  return Boolean(await load(userId, id, kind))
}

/** The workspace a companion's bearer token belongs to (for its HTTP job endpoints). */
export async function companionOwner(req: Request): Promise<string | null> {
  const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
  if (!token) return null
  const row = await sql.get<{ userId: string }>('SELECT "userId" FROM creator_computer WHERE "tokenHash" = ? AND "revokedAt" IS NULL', sha256(token))
  if (!row) return null
  const user = await sql.get<{ plan: string | null }>('SELECT plan FROM "user" WHERE id = ?', row.userId)
  return planOf(user) === 'pro' ? row.userId : null
}

/**
 * Pairing endpoint for the desktop companion. Not behind the Pro session guard
 * (the companion has no browser session): it trades a one-time code, made by a
 * signed-in Pro user, for a long-lived computer token. Only the token's hash
 * is stored.
 */
export function companionPairRouter() {
  const r = Router()
  r.post('/api/creator-companion/pair', async (req: Request, res: Response) => {
    const code = typeof req.body?.code === 'string' ? req.body.code.trim().toUpperCase() : ''
    const row = code ? await sql.get<{ userId: string; expiresAt: string; usedAt: string | null }>(
      'SELECT "userId", "expiresAt", "usedAt" FROM creator_pairing WHERE "codeHash" = ?', sha256(code)) : undefined
    if (!row || row.usedAt || row.expiresAt < now()) return void res.status(400).json({ error: 'That code is wrong or has expired. Make a new one in Creator → Connected Computers.' })
    const user = await sql.get<{ plan: string | null }>('SELECT plan FROM "user" WHERE id = ?', row.userId)
    if (planOf(user) !== 'pro') return void res.status(403).json({ error: 'Creator needs Desknoty Pro.' })
    const used = await sql.run('UPDATE creator_pairing SET "usedAt" = ? WHERE "codeHash" = ? AND "usedAt" IS NULL', now(), sha256(code))
    if (!used.changes) return void res.status(400).json({ error: 'That code has already been used.' })
    const token = randomBytes(32).toString('base64url')
    const id = randomUUID()
    const name = cleanName(req.body?.name) ?? 'My computer'
    const info = cleanData(req.body?.info ?? {}) ?? '{}'
    await sql.run('INSERT INTO creator_computer (id, "userId", name, "tokenHash", info, "createdAt") VALUES (?, ?, ?, ?, ?, ?)', id, row.userId, name, sha256(token), info, now())
    await logActivity(row.userId, 'computer.paired', name)
    res.json({ computerId: id, token })
  })
  return r
}

/* ------------------------------------------------------------------ */
/* Live relay: browser <-> server <-> desktop companion                */
/* ------------------------------------------------------------------ */

interface Peer { ws: WebSocket; userId: string; computerId?: string; id: string; cw?: CW; info?: Record<string, unknown>; infoAt?: number }
interface Pending { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; onProgress?: (p: { pct?: number; msg?: string }) => void; userId: string; computerId: string }

class Hub {
  companions = new Map<string, Peer>() // computerId -> peer
  browsers = new Map<string, Peer>() // browser socket id -> peer
  isOnline(userId: string, computerId: string) {
    const p = this.companions.get(computerId)
    return Boolean(p && p.userId === userId)
  }
  kick(userId: string, computerId: string) {
    const p = this.companions.get(computerId)
    if (p && p.userId === userId) p.ws.close(4001, 'revoked')
  }
  toBrowsers(userId: string, data: RawData | string, binary: boolean, only?: string) {
    for (const b of this.browsers.values())
      if (b.userId === userId && (!only || b.id === only) && b.ws.readyState === WebSocket.OPEN) b.ws.send(data as Buffer, { binary })
  }
  computersOf(userId: string) {
    return [...this.companions.values()].filter((p) => p.userId === userId).map((p) => p.computerId!)
  }
  pending = new Map<string, Pending>()
  /**
   * The server's own request to a companion (media jobs, automation, AI).
   * Picks the given computer, or the least busy online one of this user.
   */
  async ask(userId: string, op: string, args: Record<string, unknown>, o: { computerId?: string | null; timeoutMs?: number; onProgress?: Pending['onProgress'] } = {}) {
    const c = o.computerId ? this.companions.get(o.computerId) : await this.pick(userId)
    if (!c || c.userId !== userId || c.ws.readyState !== WebSocket.OPEN)
      throw new Error(o.computerId ? 'That computer is offline. Start the Desknoty companion on it.' : 'No computer is online. Start the Desknoty companion on your PC.')
    const id = randomUUID()
    const from = `srv:${id}`
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(from); reject(new Error('The computer did not answer in time.')) }, o.timeoutMs ?? 120_000)
      this.pending.set(from, { resolve, reject, timer, onProgress: o.onProgress, userId, computerId: c.computerId! })
      c.ws.send(JSON.stringify({ t: 'req', id, op, args, from, computerId: c.computerId }))
    }).then((data) => ({ data, computerId: c.computerId! }))
  }
  /** Least-loaded online computer (load average per core, then free memory). */
  async pick(userId: string) {
    const mine = [...this.companions.values()].filter((p) => p.userId === userId && p.ws.readyState === WebSocket.OPEN)
    if (mine.length <= 1) return mine[0]
    await Promise.all(mine.map((p) => this.refreshInfo(p)))
    const score = (p: Peer) => { const i = p.info as { load?: number[]; cpus?: number } | undefined; return i?.load && i.cpus ? i.load[0] / i.cpus : 1 }
    return mine.sort((a, b) => score(a) - score(b))[0]
  }
  async refreshInfo(p: Peer) {
    if (p.infoAt && Date.now() - p.infoAt < 20_000) return p.info
    try { p.info = (await this.ask(p.userId, 'system.info', {}, { computerId: p.computerId, timeoutMs: 8000 })).data as Record<string, unknown>; p.infoAt = Date.now() } catch { /* keep the old figure */ }
    return p.info
  }
  async infoOf(userId: string, computerId: string) {
    const p = this.companions.get(computerId)
    return p && p.userId === userId ? this.refreshInfo(p) : undefined
  }
  settle(from: string, msg: { t?: string; ok?: boolean; data?: unknown; error?: string; pct?: number; msg?: string }) {
    const p = this.pending.get(from)
    if (!p) return
    if (msg.t === 'progress') return void p.onProgress?.({ pct: msg.pct, msg: msg.msg })
    if (msg.t !== 'res') return
    clearTimeout(p.timer); this.pending.delete(from)
    if (msg.ok) p.resolve(msg.data); else p.reject(new Error(msg.error || 'The computer reported an error.'))
  }
}
export const hub = new Hub()
/** Live dashboard updates (tasks, notices, posts) go to the workspace's open browsers. */
bus.on((userId, type, data) => { if (['task', 'notice', 'post', 'media'].includes(type)) hub.toBrowsers(userId, JSON.stringify({ t: 'evt', type, ...data }), false) })

/** The only operations a browser may ask a companion to run. */
const OPS = new Set([
  'devices', 'phone.start', 'phone.stop', 'phone.restart', 'phone.create', 'phone.backup', 'phone.restore',
  'stream.start', 'stream.stop', 'stream.quality', 'input.tap', 'input.swipe', 'input.text', 'input.key',
  'apk.install', 'apps.list', 'app.launch', 'screenshot', 'file.push', 'clipboard.set', 'clipboard.get',
  'browser.start', 'browser.stop', 'browser.list', 'system.info', 'record.start', 'record.stop', 'adb.connect',
  // Phase 3: fast mirroring, App / File / Network managers, ADB tools
  'mirror.start', 'mirror.stop', 'mirror.touch', 'mirror.scroll', 'mirror.text', 'mirror.key',
  'apps.details', 'app.info', 'app.uninstall', 'app.clear', 'app.stop', 'app.disable', 'app.enable', 'app.apk', 'url.open',
  'files.list', 'files.pull', 'files.upload', 'files.mkdir', 'files.rename', 'files.delete', 'files.storage', 'files.copy', 'files.transfer',
  'net.info', 'net.test', 'net.proxy', 'net.wifi', 'net.airplane', 'net.repair',
  'adb.shell', 'adb.logcat', 'adb.logcat.clear', 'adb.props', 'adb.reboot',
  // Phase 4: local AI chat (streams back), AI and media tool status
  'ai.chat', 'ai.status', 'media.tools', 'phone.backups',
  // Cloud Phones: Android versions, resource monitor and start queue, pause/resume, per-phone settings, app checks
  'sdk.images', 'system.stats', 'phone.settings', 'phone.queue.cancel', 'phone.pause', 'phone.resume', 'app.check', 'app.store',
])
/** Read-only or high-frequency operations that are not written to the activity log. */
const QUIET = /^(sdk\.images$|system\.stats$|ai\.(chat|status)$|media\.tools$|phone\.backups$|input\.|stream\.|mirror\.(touch|scroll|text|key)$|devices$|system\.info$|apps\.details$|app\.info$|files\.(list|storage)$|net\.info$|adb\.(logcat|props)$|clipboard\.get$)/

export function attachCreatorSockets(server: Server) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 300 * 1024 * 1024 })
  server.on('upgrade', async (req: IncomingMessage, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname === '/api/creator/ws/browser') {
      const s = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) }).catch(() => null)
      if (!s || planOf(s.user as { plan?: string }) !== 'pro') return void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      const cw = await workspaceFor(s.user.id, url.searchParams.get('ws'))
      if ('error' in cw || !cw.perms.has('devices.view')) return void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      wss.handleUpgrade(req, socket, head, (ws) => onBrowser(ws, cw.owner, cw))
    } else if (url.pathname === '/api/creator/ws/companion') {
      const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
      const row = token ? await sql.get<{ id: string; userId: string }>('SELECT id, "userId" FROM creator_computer WHERE "tokenHash" = ? AND "revokedAt" IS NULL', sha256(token)) : undefined
      if (!row) return void socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
      const user = await sql.get<{ plan: string | null }>('SELECT plan FROM "user" WHERE id = ?', row.userId)
      if (planOf(user) !== 'pro') return void socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
      wss.handleUpgrade(req, socket, head, (ws) => onCompanion(ws, row.userId, row.id))
    }
  })
}

/** Operations that only look; everything else needs devices.control, and these need devices.manage. */
const READ_OPS = /^(devices|system\.(info|stats)|sdk\.images|apps\.(list|details)|app\.info|files\.(list|storage|pull)|net\.(info|test)|adb\.(logcat|props)|browser\.list|screenshot|stream\.|mirror\.(start|stop)|clipboard\.get)$/
const MANAGE_OPS = /^(phone\.(create|backup|restore|settings)|sdk\.install|app\.(uninstall|clear|disable)|files\.(delete|rename)|adb\.(shell|reboot|logcat\.clear)|net\.(proxy|wifi|airplane|repair))$/

function onBrowser(ws: WebSocket, userId: string, cw: CW) {
  const peer: Peer = { ws, userId, id: randomUUID(), cw }
  hub.browsers.set(peer.id, peer)
  ws.send(JSON.stringify({ t: 'hello', computers: hub.computersOf(userId) }))
  ws.on('message', (raw, isBinary) => {
    // Binary from the browser = a file upload: [4-byte header length][JSON header][bytes]
    let msg: { t?: string; computerId?: string; op?: string; id?: string; args?: { serial?: string } }
    let buf: Buffer | null = null
    try {
      if (isBinary) {
        buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer)
        msg = JSON.parse(buf.subarray(4, 4 + buf.readUInt32BE(0)).toString('utf8'))
      } else msg = JSON.parse(String(raw))
    } catch { return }
    if (msg.t !== 'req' || !msg.computerId || !msg.op || !OPS.has(msg.op)) return
    const need: Perm = msg.op.startsWith('ai.') || msg.op === 'media.tools' ? 'media.edit' : READ_OPS.test(msg.op) ? 'devices.view' : MANAGE_OPS.test(msg.op) ? 'devices.manage' : 'devices.control'
    if (!cw.perms.has(need)) return void ws.send(JSON.stringify({ t: 'res', id: msg.id, ok: false, error: `Your role does not allow this (${need}).` }))
    const c = hub.companions.get(msg.computerId)
    if (!c || c.userId !== userId) return void ws.send(JSON.stringify({ t: 'res', id: msg.id, ok: false, error: 'That computer is offline.' }))
    // Tag the request with this browser socket so the reply comes back here only.
    if (buf) {
      const header = Buffer.from(JSON.stringify({ ...msg, from: peer.id }))
      const len = Buffer.alloc(4); len.writeUInt32BE(header.length)
      c.ws.send(Buffer.concat([len, header, buf.subarray(4 + buf.readUInt32BE(0))]), { binary: true })
    } else c.ws.send(JSON.stringify({ ...msg, from: peer.id }))
    if (!QUIET.test(msg.op)) {
      const a = msg.args as Record<string, unknown> | undefined
      // adb.shell keeps the command (not its output) in the audit log; paths and app ids are logged too.
      const what = [a?.pkg, a?.path, msg.op === 'adb.shell' ? String(a?.command ?? '').slice(0, 200) : undefined].filter(Boolean).join(' ')
      const by = cw.actor !== cw.owner ? ` · by member ${cw.actor.slice(0, 8)}` : ''
      void logActivity(userId, `phone.${msg.op}`, String(a?.serial ?? ''), `computer ${msg.computerId.slice(0, 8)}${what ? ` · ${what}` : ''}${by}`)
    }
  })
  ws.on('close', () => {
    hub.browsers.delete(peer.id)
    // Tell this user's computers the viewer has gone, so they stop streaming to it.
    for (const c of hub.companions.values()) if (c.userId === userId && c.ws.readyState === WebSocket.OPEN) c.ws.send(JSON.stringify({ t: 'viewer.gone', from: peer.id }))
  })
}

function onCompanion(ws: WebSocket, userId: string, computerId: string) {
  hub.companions.get(computerId)?.ws.close(4000, 'replaced')
  const peer: Peer = { ws, userId, computerId, id: randomUUID() }
  hub.companions.set(computerId, peer)
  void sql.run('UPDATE creator_computer SET "lastSeen" = ? WHERE id = ?', now(), computerId)
  hub.toBrowsers(userId, JSON.stringify({ t: 'computer', computerId, online: true }), false)
  ws.on('message', (raw, isBinary) => {
    if (isBinary) {
      // Frames: [4-byte header length][JSON header with `to`][image]
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer)
      try {
        const h = JSON.parse(buf.subarray(4, 4 + buf.readUInt32BE(0)).toString('utf8'))
        hub.toBrowsers(userId, buf, true, typeof h.to === 'string' ? h.to : undefined)
      } catch { /* ignore malformed */ }
      return
    }
    let msg: { to?: string; t?: string }
    try { msg = JSON.parse(String(raw)) } catch { return }
    if (typeof msg.to === 'string' && msg.to.startsWith('srv:')) return void hub.settle(msg.to, msg)
    hub.toBrowsers(userId, JSON.stringify({ ...msg, computerId }), false, msg.to)
  })
  ws.on('close', () => {
    if (hub.companions.get(computerId) === peer) hub.companions.delete(computerId)
    // Work in flight on this computer is lost: fail it now so the task can retry elsewhere.
    for (const [k, p] of hub.pending) if (p.computerId === computerId) { clearTimeout(p.timer); hub.pending.delete(k); p.reject(new Error('The computer went offline.')) }
    bus.emit(userId, 'computer.offline', { computerId })
    void sql.run('UPDATE creator_computer SET "lastSeen" = ? WHERE id = ?', now(), computerId)
    hub.toBrowsers(userId, JSON.stringify({ t: 'computer', computerId, online: false }), false)
  })
}
