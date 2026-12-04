/**
 * Creator developer tools: API keys, usage logs, webhooks and the OpenAPI
 * description of the public API (/api/v1).
 *
 * Webhooks are signed (HMAC-SHA256 over "<timestamp>.<body>"), retried with
 * back-off, and only ever sent to public HTTPS addresses: every resolved IP
 * is checked at connect time, so private networks cannot be reached.
 */
import { randomBytes } from 'node:crypto'
import { lookup } from 'node:dns'
import { request as httpsRequest } from 'node:https'
import { request as httpRequest } from 'node:http'
import { isIP } from 'node:net'
import { Router } from 'express'
import { sql } from './db.ts'
import { KEY_PREFIX, SCOPES, bus, can, cleanText, hmac, limit, newId, now, seal, sha256, toJson, unseal } from './creator-core.ts'
import type { CReq } from './creator-core.ts'
import { logActivity } from './creator.ts'

export const EVENTS = ['task.done', 'task.failed', 'task.cancelled', 'post.published', 'post.failed', 'media.uploaded', 'backup.done', 'automation.event', 'computer.offline'] as const

export async function ensureDevTables() {
  await sql.exec(`
    CREATE TABLE IF NOT EXISTS creator_webhook (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      events TEXT NOT NULL,
      "secretBox" TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1,
      "createdAt" TEXT NOT NULL,
      "failCount" INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS creator_delivery (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL,
      "webhookId" TEXT NOT NULL,
      event TEXT NOT NULL,
      payload TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      "nextAt" TEXT,
      code INTEGER,
      response TEXT,
      error TEXT,
      ms INTEGER,
      "createdAt" TEXT NOT NULL,
      "deliveredAt" TEXT
    );
    CREATE INDEX IF NOT EXISTS creator_delivery_due ON creator_delivery (status, "nextAt");
    CREATE INDEX IF NOT EXISTS creator_delivery_hook ON creator_delivery ("webhookId", "createdAt");
  `)
}

/* ---------------- SSRF-safe delivery ---------------- */

function privateIp(ip: string) {
  if (ip.includes(':')) {
    const v = ip.toLowerCase()
    if (v.startsWith('::ffff:')) return privateIp(v.slice(7))
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80') || v.startsWith('ff')
  }
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224 || (a === 198 && (b === 18 || b === 19))
}
const allowLocal = () => process.env.NODE_ENV !== 'production' && process.env.CREATOR_WEBHOOK_ALLOW_LOCAL === '1'

export function checkUrl(raw: string): URL | string {
  let u: URL
  try { u = new URL(raw) } catch { return 'That is not a valid URL.' }
  if (u.username || u.password) return 'URLs with a username or password are not allowed.'
  if (u.protocol !== 'https:' && !(allowLocal() && u.protocol === 'http:')) return 'Webhook URLs must use https://.'
  if (!allowLocal() && (u.hostname === 'localhost' || (isIP(u.hostname) && privateIp(u.hostname)) || /\.(local|internal|localhost)$/i.test(u.hostname))) return 'Webhooks cannot point at private or local addresses.'
  return u
}

function post(url: URL, body: string, headers: Record<string, string>): Promise<{ code: number; text: string }> {
  return new Promise((resolve, reject) => {
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)(url, {
      method: 'POST', timeout: 10_000, headers: { ...headers, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'User-Agent': 'Desknoty-Webhooks/1.0' },
      // Every address the name resolves to is checked when the connection is made (stops DNS rebinding).
      lookup: (host, opts, cb) => lookup(host, { ...opts, all: true }, (err, addrs) => {
        if (err) return cb(err, '', 4)
        const list = (addrs as unknown as { address: string; family: number }[])
        const bad = list.find((a) => privateIp(a.address))
        if (bad && !allowLocal()) return cb(new Error('Webhook host resolves to a private address.'), '', 4)
        if ((opts as { all?: boolean }).all) return (cb as unknown as (e: null, a: typeof list) => void)(null, list)
        cb(null, list[0].address, list[0].family)
      }),
    }, (res) => {
      let text = ''
      res.on('data', (c) => { if (text.length < 2000) text += c })
      res.on('end', () => resolve({ code: res.statusCode ?? 0, text: text.slice(0, 500) }))
    })
    req.on('timeout', () => req.destroy(new Error('Timed out after 10 s.')))
    req.on('error', reject)
    req.end(body)
  })
}

interface HookRow { id: string; userId: string; url: string; events: string; secretBox: string; active: number; createdAt: string; failCount: number }
interface DelRow { id: string; userId: string; webhookId: string; event: string; payload: string; status: string; attempts: number; nextAt: string | null; code: number | null; response: string | null; error: string | null; ms: number | null; createdAt: string; deliveredAt: string | null }

async function deliver(d: DelRow) {
  const hook = await sql.get<HookRow>('SELECT * FROM creator_webhook WHERE id = ?', d.webhookId)
  if (!hook) return void (await sql.run(`UPDATE creator_delivery SET status = 'failed', error = 'Webhook deleted.' WHERE id = ?`, d.id))
  const u = checkUrl(hook.url)
  const t = Math.floor(Date.now() / 1000)
  const attempts = d.attempts + 1
  const t0 = Date.now()
  try {
    if (typeof u === 'string') throw new Error(u)
    const sig = hmac(unseal(hook.secretBox), `${t}.${d.payload}`)
    const r = await post(u, d.payload, { 'Desknoty-Event': d.event, 'Desknoty-Delivery': d.id, 'Desknoty-Signature': `t=${t},v1=${sig}` })
    const ok = r.code >= 200 && r.code < 300
    await sql.run('UPDATE creator_delivery SET status = ?, attempts = ?, code = ?, response = ?, error = NULL, ms = ?, "deliveredAt" = ?, "nextAt" = ? WHERE id = ?',
      ok ? 'success' : attempts >= 6 ? 'failed' : 'retrying', attempts, r.code, r.text, Date.now() - t0, ok ? now() : null, ok || attempts >= 6 ? null : new Date(Date.now() + 60_000 * 4 ** (attempts - 1)).toISOString(), d.id)
    await sql.run('UPDATE creator_webhook SET "failCount" = ? WHERE id = ?', ok ? 0 : hook.failCount + 1, hook.id)
  } catch (e) {
    await sql.run('UPDATE creator_delivery SET status = ?, attempts = ?, error = ?, ms = ?, "nextAt" = ? WHERE id = ?',
      attempts >= 6 ? 'failed' : 'retrying', attempts, (e as Error).message.slice(0, 300), Date.now() - t0, attempts >= 6 ? null : new Date(Date.now() + 60_000 * 4 ** (attempts - 1)).toISOString(), d.id)
    await sql.run('UPDATE creator_webhook SET "failCount" = "failCount" + 1 WHERE id = ?', hook.id)
  }
}

let delivering = false
export async function deliverDue() {
  if (delivering) return
  delivering = true
  try {
    const due = await sql.all<DelRow>(`SELECT * FROM creator_delivery WHERE status IN ('pending', 'retrying') AND ("nextAt" IS NULL OR "nextAt" <= ?) ORDER BY "createdAt" LIMIT 50`, now())
    for (const d of due) {
      const claimed = await sql.run(`UPDATE creator_delivery SET status = 'sending' WHERE id = ? AND status = ?`, d.id, d.status)
      if (claimed.changes) await deliver(d)
    }
  } catch (e) { console.error('creator webhooks', e) } finally { delivering = false }
}

async function queue(userId: string, event: string, data: Record<string, unknown>, only?: string) {
  const hooks = await sql.all<HookRow>(`SELECT * FROM creator_webhook WHERE "userId" = ? AND active = 1${only ? ' AND id = ?' : ''}`, ...(only ? [userId, only] : [userId]))
  const ids: string[] = []
  for (const h of hooks) {
    const events = toJson<string[]>(h.events, [])
    if (!only && !events.includes(event) && !events.includes('*')) continue
    const id = newId('dlv')
    const payload = JSON.stringify({ id, event, createdAt: now(), data })
    await sql.run(`INSERT INTO creator_delivery (id, "userId", "webhookId", event, payload, status, "createdAt") VALUES (?, ?, ?, ?, ?, 'pending', ?)`, id, userId, h.id, event, payload, now())
    ids.push(id)
  }
  return ids
}
bus.on((userId, type, data) => { if ((EVENTS as readonly string[]).includes(type)) void queue(userId, type, data).catch((e) => console.error('webhook queue', e)) })

/* ---------------- routes ---------------- */

export function devRouter() {
  const r = Router()
  const D = can('developer.manage')

  r.get('/keys', D, async (req: CReq, res) => {
    const rows = await sql.all('SELECT id, name, prefix, scopes, "createdAt", "expiresAt", "lastUsedAt", "revokedAt", "rateLimit" FROM creator_apikey WHERE "userId" = ? ORDER BY "createdAt" DESC', req.creatorUser!)
    res.json({ items: rows.map((k) => ({ ...k, scopes: toJson((k as { scopes: string }).scopes, []) })), scopes: Object.keys(SCOPES) })
  })
  r.post('/keys', D, limit('apikey-create', 20, 3600_000), async (req: CReq, res) => {
    const name = cleanText(req.body?.name, 80)
    const scopes = (Array.isArray(req.body?.scopes) ? req.body.scopes : []).filter((s: string) => s in SCOPES)
    if (!name || !scopes.length) return void res.status(400).json({ error: 'Give the key a name and at least one scope.' })
    const days = Number(req.body?.expiresInDays) || 0
    const rate = Math.max(10, Math.min(1000, Math.round(Number(req.body?.rateLimit) || 120)))
    const key = `${KEY_PREFIX}${randomBytes(24).toString('base64url')}`
    const id = newId('key')
    await sql.run('INSERT INTO creator_apikey (id, "userId", name, prefix, "keyHash", scopes, "createdBy", "createdAt", "expiresAt", "rateLimit") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, req.creatorUser!, name, key.slice(0, 14), sha256(key), JSON.stringify(scopes), req.cw!.actor, now(), days > 0 ? new Date(Date.now() + days * 86400_000).toISOString() : null, rate)
    await logActivity(req.creatorUser!, 'api.key.create', name, scopes.join(' '))
    res.status(201).json({ id, key }) // shown once; only its hash is stored
  })
  r.delete('/keys/:id', D, async (req: CReq, res) => {
    const r2 = await sql.run('UPDATE creator_apikey SET "revokedAt" = ? WHERE id = ? AND "userId" = ? AND "revokedAt" IS NULL', now(), String(req.params.id), req.creatorUser!)
    if (r2.changes) await logActivity(req.creatorUser!, 'api.key.revoke', String(req.params.id))
    res.status(r2.changes ? 200 : 404).json({ ok: Boolean(r2.changes) })
  })

  r.get('/usage', D, async (req: CReq, res) => {
    const since = new Date(Date.now() - 30 * 86400_000).toISOString()
    const logs = await sql.all<{ keyId: string; at: string; method: string; path: string; status: number; ms: number; via: string }>('SELECT "keyId", at, method, path, status, ms, via FROM creator_apilog WHERE "userId" = ? AND at >= ? ORDER BY at DESC LIMIT 5000', req.creatorUser!, since)
    const byDay = new Map<string, { day: string; calls: number; errors: number }>()
    for (const l of logs) { const d = l.at.slice(0, 10); const x = byDay.get(d) ?? { day: d, calls: 0, errors: 0 }; x.calls++; if (l.status >= 400) x.errors++; byDay.set(d, x) }
    res.json({ days: [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day)), recent: logs.slice(0, 300) })
  })

  r.get('/webhooks', D, async (req: CReq, res) => {
    const rows = await sql.all<HookRow>('SELECT * FROM creator_webhook WHERE "userId" = ? ORDER BY "createdAt"', req.creatorUser!)
    res.json({ items: rows.map((h) => ({ id: h.id, url: h.url, events: toJson(h.events, []), active: Boolean(h.active), createdAt: h.createdAt, failCount: h.failCount })), events: EVENTS })
  })
  r.post('/webhooks', D, async (req: CReq, res) => {
    const url = checkUrl(String(req.body?.url ?? ''))
    if (typeof url === 'string') return void res.status(400).json({ error: url })
    const events = (Array.isArray(req.body?.events) ? req.body.events : []).filter((e: string) => (EVENTS as readonly string[]).includes(e) || e === '*')
    if (!events.length) return void res.status(400).json({ error: 'Choose at least one event.' })
    const secret = `whsec_${randomBytes(24).toString('base64url')}`
    const id = newId('whk')
    await sql.run('INSERT INTO creator_webhook (id, "userId", url, events, "secretBox", "createdAt") VALUES (?, ?, ?, ?, ?, ?)', id, req.creatorUser!, url.toString(), JSON.stringify(events), seal(secret), now())
    await logActivity(req.creatorUser!, 'webhook.create', url.host)
    res.status(201).json({ id, secret }) // shown once
  })
  r.patch('/webhooks/:id', D, async (req: CReq, res) => {
    const h = await sql.get<HookRow>('SELECT * FROM creator_webhook WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (!h) return void res.status(404).json({ error: 'Not found.' })
    let url = h.url
    if (req.body?.url !== undefined) { const u = checkUrl(String(req.body.url)); if (typeof u === 'string') return void res.status(400).json({ error: u }); url = u.toString() }
    const events = Array.isArray(req.body?.events) ? JSON.stringify(req.body.events.filter((e: string) => (EVENTS as readonly string[]).includes(e) || e === '*')) : h.events
    const active = typeof req.body?.active === 'boolean' ? Number(req.body.active) : h.active
    let secret: string | undefined
    let box = h.secretBox
    if (req.body?.rotate === true) { secret = `whsec_${randomBytes(24).toString('base64url')}`; box = seal(secret) }
    await sql.run('UPDATE creator_webhook SET url = ?, events = ?, active = ?, "secretBox" = ? WHERE id = ?', url, events, active, box, h.id)
    await logActivity(req.creatorUser!, secret ? 'webhook.rotate' : 'webhook.edit', new URL(url).host)
    res.json({ ok: true, secret })
  })
  r.delete('/webhooks/:id', D, async (req: CReq, res) => {
    const r2 = await sql.run('DELETE FROM creator_webhook WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (r2.changes) await logActivity(req.creatorUser!, 'webhook.delete', String(req.params.id))
    res.status(r2.changes ? 200 : 404).json({ ok: Boolean(r2.changes) })
  })
  r.post('/webhooks/:id/test', D, limit('webhook-test', 20), async (req: CReq, res) => {
    const h = await sql.get<HookRow>('SELECT * FROM creator_webhook WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (!h) return void res.status(404).json({ error: 'Not found.' })
    const [id] = await queue(req.creatorUser!, 'webhook.test', { message: 'This is a test delivery from Desknoty Creator.' }, h.id)
    const d = await sql.get<DelRow>('SELECT * FROM creator_delivery WHERE id = ?', id)
    if (d) { await sql.run(`UPDATE creator_delivery SET status = 'sending' WHERE id = ?`, id); await deliver(d) }
    res.json({ delivery: await sql.get<DelRow>('SELECT id, status, code, response, error, ms FROM creator_delivery WHERE id = ?', id) })
  })
  r.get('/webhooks/:id/deliveries', D, async (req: CReq, res) => {
    const rows = await sql.all<DelRow>('SELECT id, event, status, attempts, code, response, error, ms, "createdAt", "deliveredAt", "nextAt" FROM creator_delivery WHERE "webhookId" = ? AND "userId" = ? ORDER BY "createdAt" DESC LIMIT 200', String(req.params.id), req.creatorUser!)
    res.json({ items: rows })
  })
  r.post('/deliveries/:id/redeliver', D, async (req: CReq, res) => {
    const d = await sql.get<DelRow>('SELECT * FROM creator_delivery WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (!d) return void res.status(404).json({ error: 'Not found.' })
    await sql.run(`UPDATE creator_delivery SET status = 'pending', "nextAt" = NULL, attempts = 0 WHERE id = ?`, d.id)
    res.json({ ok: true })
  })
  return r
}
