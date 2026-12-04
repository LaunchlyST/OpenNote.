/**
 * Creator task engine: one queue for media jobs, AI jobs, device actions and
 * automation workflow runs. Tasks are rows (so they survive restarts), picked
 * by priority, limited per computer, held back when a computer is short of
 * memory, retried on technical failures with back-off, and can be paused,
 * resumed, cancelled or restarted. Schedules (once / interval / daily /
 * weekly / monthly, in any time zone) create tasks when due.
 */
import { randomBytes } from 'node:crypto'
import { Router } from 'express'
import type { Request, Response } from 'express'
import { sql } from './db.ts'
import { bus, can, cleanText, getSettings, isTimeZone, localParts, newId, notify, now, saveSettings, sha256, safeEqual, toJson, zoned } from './creator-core.ts'
import type { CReq } from './creator-core.ts'
import { hub, logActivity } from './creator.ts'
import { TEMPLATES } from './creator-templates.ts'

export async function ensureTaskTables() {
  await sql.exec(`
    CREATE TABLE IF NOT EXISTS creator_task (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      op TEXT NOT NULL DEFAULT '',
      args TEXT NOT NULL DEFAULT '{}',
      "workflowId" TEXT,
      "scheduleId" TEXT,
      status TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 5,
      "runAt" TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      "maxAttempts" INTEGER NOT NULL DEFAULT 3,
      heavy INTEGER NOT NULL DEFAULT 0,
      progress REAL NOT NULL DEFAULT 0,
      message TEXT NOT NULL DEFAULT '',
      log TEXT NOT NULL DEFAULT '[]',
      state TEXT NOT NULL DEFAULT '{}',
      result TEXT NOT NULL DEFAULT '{}',
      "computerId" TEXT,
      "wantComputer" TEXT,
      error TEXT,
      test INTEGER NOT NULL DEFAULT 0,
      "createdBy" TEXT NOT NULL DEFAULT '',
      "createdAt" TEXT NOT NULL,
      "startedAt" TEXT,
      "finishedAt" TEXT,
      "cancelAsked" INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS creator_task_queue ON creator_task (status, "runAt");
    CREATE INDEX IF NOT EXISTS creator_task_owner ON creator_task ("userId", "createdAt");
    CREATE TABLE IF NOT EXISTS creator_schedule (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      target TEXT NOT NULL,
      rule TEXT NOT NULL,
      tz TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 5,
      enabled INTEGER NOT NULL DEFAULT 1,
      "nextRunAt" TEXT,
      "lastRunAt" TEXT,
      "lastTaskId" TEXT,
      "createdAt" TEXT NOT NULL,
      "updatedAt" TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS creator_schedule_due ON creator_schedule (enabled, "nextRunAt");
  `)
}

/* ------------------------------------------------------------------ */
/* Tasks                                                               */
/* ------------------------------------------------------------------ */

export interface TaskRow {
  id: string; userId: string; kind: string; title: string; op: string; args: string; workflowId: string | null; scheduleId: string | null
  status: string; priority: number; runAt: string; attempts: number; maxAttempts: number; heavy: number; progress: number; message: string
  log: string; state: string; result: string; computerId: string | null; wantComputer: string | null; error: string | null; test: number
  createdBy: string; createdAt: string; startedAt: string | null; finishedAt: string | null; cancelAsked: number
}
const pubTask = (t: TaskRow, withLog = false) => ({
  id: t.id, kind: t.kind, title: t.title, op: t.op, workflowId: t.workflowId, scheduleId: t.scheduleId, status: t.status, priority: t.priority,
  runAt: t.runAt, attempts: t.attempts, maxAttempts: t.maxAttempts, progress: t.progress, message: t.message, computerId: t.computerId,
  error: t.error, test: Boolean(t.test), createdBy: t.createdBy, createdAt: t.createdAt, startedAt: t.startedAt, finishedAt: t.finishedAt,
  result: toJson(t.result, {}), ...(withLog ? { log: toJson(t.log, []), args: toJson(t.args, {}) } : {}),
})

export async function enqueueJob(userId: string, o: { title: string; op: string; args: Record<string, unknown>; computerId?: string | null; priority?: number; maxAttempts?: number; heavy?: boolean; createdBy: string; runAt?: string; scheduleId?: string | null }) {
  const id = newId('tsk'); const t = now()
  await sql.run(`INSERT INTO creator_task (id, "userId", kind, title, op, args, status, priority, "runAt", "maxAttempts", heavy, "wantComputer", "createdBy", "createdAt", "scheduleId") VALUES (?, ?, 'job', ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, userId, o.title.slice(0, 200), o.op, JSON.stringify(o.args), clampInt(o.priority ?? 5, 1, 10), o.runAt ?? t, clampInt(o.maxAttempts ?? 3, 1, 10), o.heavy ? 1 : 0, o.computerId ?? null, o.createdBy, t, o.scheduleId ?? null)
  bus.emit(userId, 'task', { id, status: 'queued' })
  kick()
  return id
}

export async function startWorkflow(userId: string, workflowId: string, o: { vars?: Record<string, unknown>; trigger?: Record<string, unknown>; test?: boolean; createdBy: string; priority?: number; scheduleId?: string | null }) {
  const wf = await sql.get<{ name: string; data: string }>(`SELECT name, data FROM creator_item WHERE id = ? AND "userId" = ? AND kind = 'workflow' AND "deletedAt" IS NULL`, workflowId, userId)
  if (!wf) throw Object.assign(new Error('Workflow not found.'), { status: 404 })
  const data = toJson<{ graph?: Graph; paused?: boolean; retries?: number; priority?: number }>(wf.data, {})
  const graph = data.graph ?? { nodes: [], edges: [] }
  const problems = validateGraph(graph)
  if (problems.length) throw Object.assign(new Error(`This workflow has problems: ${problems.map((p) => p.message).join(' ')}`), { status: 400 })
  if (data.paused && !o.test) throw Object.assign(new Error('This workflow is paused. Resume it to run it.'), { status: 409 })
  const start = graph.nodes.find((n) => n.type === 'trigger')!
  const vars: Record<string, unknown> = {}
  for (const v of graph.variables ?? []) vars[v.name] = v.value
  Object.assign(vars, o.vars ?? {})
  const id = newId('tsk'); const t = now()
  const state: RunState = { node: start.id, vars, trigger: o.trigger ?? {}, stack: [], steps: 0, graph, depth: 0 }
  await sql.run(`INSERT INTO creator_task (id, "userId", kind, title, op, "workflowId", status, priority, "runAt", "maxAttempts", state, test, "createdBy", "createdAt", "scheduleId") VALUES (?, ?, 'workflow', ?, 'workflow', ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, userId, `${o.test ? 'Test: ' : ''}${wf.name}`.slice(0, 200), workflowId, clampInt(o.priority ?? data.priority ?? 5, 1, 10), t, clampInt(data.retries ?? 2, 1, 10) , JSON.stringify(state), o.test ? 1 : 0, o.createdBy, t, o.scheduleId ?? null)
  bus.emit(userId, 'task', { id, status: 'queued' })
  kick()
  return id
}

const clampInt = (v: unknown, lo: number, hi: number) => Math.min(Math.max(Math.round(Number(v) || lo), lo), hi)

async function appendLog(t: TaskRow, level: 'info' | 'warn' | 'error', text: string) {
  const log = toJson<{ at: string; level: string; text: string }[]>(t.log, [])
  log.push({ at: now(), level, text: text.slice(0, 1000) })
  t.log = JSON.stringify(log.slice(-500))
  await sql.run('UPDATE creator_task SET log = ? WHERE id = ?', t.log, t.id)
}
async function setProgress(t: TaskRow, progress: number, message?: string) {
  t.progress = Math.max(0, Math.min(1, progress)); if (message !== undefined) t.message = message.slice(0, 300)
  await sql.run('UPDATE creator_task SET progress = ?, message = ? WHERE id = ?', t.progress, t.message, t.id)
  bus.emit(t.userId, 'task', { id: t.id, status: t.status, progress: t.progress, message: t.message })
}
async function finish(t: TaskRow, status: 'done' | 'failed' | 'cancelled', fields: { error?: string; result?: unknown } = {}) {
  t.status = status
  await sql.run('UPDATE creator_task SET status = ?, "finishedAt" = ?, error = ?, result = ?, progress = ? WHERE id = ?',
    status, now(), fields.error ?? null, JSON.stringify(fields.result ?? toJson(t.result, {})), status === 'done' ? 1 : t.progress, t.id)
  bus.emit(t.userId, 'task', { id: t.id, status })
  bus.emit(t.userId, `task.${status}`, { id: t.id, title: t.title, kind: t.kind, op: t.op, workflowId: t.workflowId, error: fields.error ?? null, result: fields.result ?? null })
  if (status === 'failed') await notify(t.userId, 'error', `Task failed: ${t.title}`, fields.error ?? '', `running-tasks?task=${t.id}`)
}

/* ---------------- job handlers ---------------- */

type Ctx = { task: TaskRow; userId: string; computerId: string | null; progress: (p: number, msg?: string) => Promise<void>; log: (text: string, level?: 'info' | 'warn' | 'error') => Promise<void> }
type Handler = (args: Record<string, unknown>, ctx: Ctx) => Promise<unknown>

/** Ops that run on the companion; the companion streams progress back. */
const COMPANION_JOBS = new Set(['media.transcode', 'media.push', 'media.render', 'media.analyze', 'ai.generate', 'ai.transcribe', 'ai.tts', 'ai.image', 'ai.video', 'ai.rembg', 'ai.pull', 'phone.backup', 'phone.restore', 'sdk.install', 'app.check'])
/** Device ops automation may use (a strict subset of the dashboard's). */
export const DEVICE_OPS = new Set(['phone.start', 'phone.stop', 'phone.restart', 'app.launch', 'app.stop', 'app.clear', 'url.open', 'input.tap', 'input.swipe', 'input.text', 'input.key', 'screenshot', 'apps.list', 'net.test', 'files.mkdir'])

async function onCompanion(op: string, args: Record<string, unknown>, ctx: Ctx, timeoutMs = 6 * 3600_000) {
  const r = await hub.ask(ctx.userId, op, { ...args, jobId: ctx.task.id }, { computerId: ctx.computerId, timeoutMs, onProgress: (p) => void ctx.progress(p.pct ?? ctx.task.progress, p.msg) })
  if (!ctx.task.computerId) { ctx.task.computerId = r.computerId; await sql.run('UPDATE creator_task SET "computerId" = ? WHERE id = ?', r.computerId, ctx.task.id) }
  return r.data
}

const handlers: Record<string, Handler> = {
  async 'device.op'(a, ctx) {
    const op = String(a.op)
    if (!DEVICE_OPS.has(op)) throw new Error(`"${op}" is not allowed in automation.`)
    const serial = await resolveSerial(ctx.userId, a, ctx)
    const r = await hub.ask(ctx.userId, op, { ...(a.args as object ?? {}), serial }, { computerId: ctx.computerId, timeoutMs: op === 'phone.start' ? 20 * 60_000 : 120_000 })
    return r.data
  },
}
for (const op of COMPANION_JOBS) handlers[op] = (a, ctx) => onCompanion(op, a, ctx)

/** A phone item id → the running device's serial on its computer. */
async function resolveSerial(userId: string, a: Record<string, unknown>, ctx: Ctx): Promise<string> {
  if (typeof a.serial === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(a.serial)) return a.serial
  const phone = typeof a.phoneId === 'string' ? await sql.get<{ data: string; name: string }>(`SELECT data, name FROM creator_item WHERE id = ? AND "userId" = ? AND kind = 'phone' AND "deletedAt" IS NULL`, a.phoneId, userId) : undefined
  if (!phone) throw new Error('Pick a phone for this step.')
  const d = toJson<{ serial?: string; avd?: string; computerId?: string }>(phone.data, {})
  if (d.computerId) ctx.computerId = d.computerId
  if (d.serial) return d.serial
  const r = await hub.ask(userId, 'devices', {}, { computerId: ctx.computerId, timeoutMs: 20_000 })
  const list = ((r.data as { devices?: { serial: string; avd?: string }[] }).devices ?? [])
  const hit = list.find((x) => x.avd && x.avd === d.avd)
  if (!hit) throw new Error(`${phone.name} is not running. Add a "Start phone" step first.`)
  return hit.serial
}

/* ------------------------------------------------------------------ */
/* Workflows                                                           */
/* ------------------------------------------------------------------ */

export interface GNode { id: string; type: string; label?: string; config?: Record<string, unknown>; x?: number; y?: number }
export interface GEdge { id?: string; from: string; port?: string; to: string }
export interface Graph { nodes: GNode[]; edges: GEdge[]; variables?: { name: string; value: unknown }[] }
interface Frame { kind: 'loop' | 'call'; node: string; i?: number; items?: unknown[]; varName?: string; graph?: Graph; returnTo?: string | null }
interface RunState { node: string | null; vars: Record<string, unknown>; trigger: Record<string, unknown>; stack: Frame[]; steps: number; graph: Graph; depth: number }

/** Node catalogue: ports and required config. The builder reads this. */
export const NODE_TYPES: Record<string, { group: string; label: string; ports: string[]; required?: string[]; external?: boolean }> = {
  trigger: { group: 'Triggers', label: 'Start', ports: ['out'] },
  condition: { group: 'Logic', label: 'If / else', ports: ['true', 'false'], required: ['left', 'op'] },
  set: { group: 'Logic', label: 'Set variable', ports: ['out'], required: ['name'] },
  loop: { group: 'Logic', label: 'Repeat', ports: ['body', 'done'], required: ['mode'] },
  delay: { group: 'Logic', label: 'Wait', ports: ['out'], required: ['seconds'] },
  component: { group: 'Logic', label: 'Run component', ports: ['out'], required: ['workflowId'] },
  log: { group: 'Logic', label: 'Write to log', ports: ['out'], required: ['message'] },
  end: { group: 'Logic', label: 'End', ports: [] },
  device: { group: 'Devices', label: 'Phone action', ports: ['out'], required: ['op'] },
  'media.convert': { group: 'Media', label: 'Convert / resize media', ports: ['out'], required: ['mediaId', 'preset'] },
  'media.push': { group: 'Media', label: 'Send media to phone', ports: ['out'], required: ['mediaId'] },
  'media.move': { group: 'Media', label: 'Move media to folder', ports: ['out'], required: ['mediaId'] },
  'ai.text': { group: 'AI', label: 'Generate text (local AI)', ports: ['out'], required: ['prompt', 'saveAs'] },
  'ai.subtitles': { group: 'AI', label: 'Make subtitles (Whisper)', ports: ['out'], required: ['mediaId'] },
  'social.post': { group: 'Social', label: 'Create post', ports: ['out'], required: ['caption'], external: true },
  notify: { group: 'Notify', label: 'Notify me', ports: ['out'], required: ['title'] },
  'webhook.emit': { group: 'Notify', label: 'Send webhook event', ports: ['out'], required: ['event'], external: true },
  backup: { group: 'Admin', label: 'Back up workspace', ports: ['out'] },
}

export function validateGraph(g: Graph): { node?: string; message: string }[] {
  const out: { node?: string; message: string }[] = []
  if (!g || !Array.isArray(g.nodes) || !Array.isArray(g.edges)) return [{ message: 'The workflow is empty.' }]
  if (g.nodes.length > 500) out.push({ message: 'Workflows can have up to 500 steps.' })
  const ids = new Set(g.nodes.map((n) => n.id))
  const triggers = g.nodes.filter((n) => n.type === 'trigger')
  if (triggers.length !== 1) out.push({ message: triggers.length ? 'Use exactly one Start step.' : 'Add a Start step.' })
  for (const n of g.nodes) {
    const t = NODE_TYPES[n.type]
    if (!t) { out.push({ node: n.id, message: `Unknown step type "${n.type}".` }); continue }
    for (const k of t.required ?? []) if (n.config?.[k] === undefined || n.config?.[k] === '') out.push({ node: n.id, message: `${n.label || t.label}: "${k}" is required.` })
    if (n.type === 'device' && n.config?.op && !DEVICE_OPS.has(String(n.config.op))) out.push({ node: n.id, message: `${t.label}: "${n.config.op}" is not allowed.` })
  }
  for (const e of g.edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) out.push({ message: 'A connection points at a missing step.' })
    const from = g.nodes.find((n) => n.id === e.from)
    if (from && NODE_TYPES[from.type] && !NODE_TYPES[from.type].ports.includes(e.port ?? 'out')) out.push({ node: from.id, message: `${from.label || NODE_TYPES[from.type].label}: unknown output "${e.port}".` })
  }
  // Each output port leads to at most one step.
  const seen = new Set<string>()
  for (const e of g.edges) { const k = `${e.from}|${e.port ?? 'out'}`; if (seen.has(k)) out.push({ node: e.from, message: 'An output can only connect to one step.' }); seen.add(k) }
  // Cycles are only allowed through a Repeat step's body (repeat is how loops are made).
  const adj = new Map<string, string[]>()
  for (const e of g.edges) adj.set(e.from, [...(adj.get(e.from) ?? []), e.to])
  const state = new Map<string, number>()
  const dfs = (n: string): boolean => { state.set(n, 1); for (const m of adj.get(n) ?? []) { if (state.get(m) === 1) return true; if (!state.get(m) && dfs(m)) return true } state.set(n, 2); return false }
  for (const n of g.nodes) if (!state.get(n.id) && dfs(n.id)) { out.push({ message: 'Steps loop back on themselves. Use a Repeat step for loops.' }); break }
  if (triggers.length === 1) {
    const reach = new Set<string>([triggers[0].id]); const q = [triggers[0].id]
    while (q.length) for (const m of adj.get(q.shift()!) ?? []) if (!reach.has(m)) { reach.add(m); q.push(m) }
    for (const n of g.nodes) if (!reach.has(n.id)) out.push({ node: n.id, message: `${n.label || NODE_TYPES[n.type]?.label || n.type} is not connected to Start.` })
  }
  return out
}

/** {{name}}, {{trigger.field}}, {{now}}, {{date}} */
export function fill(v: unknown, vars: Record<string, unknown>, trigger: Record<string, unknown>): unknown {
  if (typeof v === 'string') {
    const whole = /^\{\{\s*([\w.]+)\s*\}\}$/.exec(v)
    const get = (k: string): unknown => k === 'now' ? now() : k === 'date' ? now().slice(0, 10) : k.startsWith('trigger.') ? trigger[k.slice(8)] : k.split('.').reduce<unknown>((o, p) => (o && typeof o === 'object' ? (o as Record<string, unknown>)[p] : undefined), vars)
    if (whole) return get(whole[1]) ?? ''
    return v.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_m, k) => { const x = get(k); return x === undefined || x === null ? '' : typeof x === 'object' ? JSON.stringify(x) : String(x) })
  }
  if (Array.isArray(v)) return v.map((x) => fill(x, vars, trigger))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, vars, trigger)]))
  return v
}
function compare(l: unknown, op: string, r: unknown) {
  const ln = Number(l), rn = Number(r); const ls = String(l ?? ''), rs = String(r ?? '')
  switch (op) {
    case '==': return ls === rs
    case '!=': return ls !== rs
    case '>': return ln > rn
    case '<': return ln < rn
    case '>=': return ln >= rn
    case '<=': return ln <= rn
    case 'contains': return ls.toLowerCase().includes(rs.toLowerCase())
    case 'empty': return !ls.trim()
    case 'notEmpty': return Boolean(ls.trim())
    default: throw new Error(`Unknown comparison "${op}".`)
  }
}

const next = (g: Graph, id: string, port = 'out') => g.edges.find((e) => e.from === id && (e.port ?? 'out') === port)?.to ?? null

/** Runs workflow steps until it ends, waits (delay), is paused or cancelled. */
async function runWorkflow(t: TaskRow, ctx: Ctx) {
  const s = toJson<RunState>(t.state, null as unknown as RunState)
  const save = async () => { t.state = JSON.stringify(s); await sql.run('UPDATE creator_task SET state = ? WHERE id = ?', t.state, t.id) }
  const total = Math.max(1, s.graph.nodes.length)
  for (;;) {
    const fresh = await sql.get<{ status: string; cancelAsked: number }>('SELECT status, "cancelAsked" FROM creator_task WHERE id = ?', t.id)
    if (fresh?.cancelAsked) { await ctx.log('Cancelled by user.', 'warn'); return finish(t, 'cancelled') }
    if (fresh?.status === 'paused') { await ctx.log('Paused.'); return }
    if (s.node === null) {
      const f = s.stack.pop()
      if (!f) { await save(); return finish(t, 'done', { result: { vars: s.vars } }) }
      if (f.kind === 'loop') { s.node = f.node; s.stack.push(f); const top = s.stack[s.stack.length - 1]; top.i = (top.i ?? 0) + 1 }
      else { s.graph = f.graph!; s.node = f.returnTo ?? null; s.depth-- }
      continue
    }
    if (++s.steps > 20_000) throw Object.assign(new Error('Stopped after 20,000 steps (possible endless repeat).'), { fatal: true })
    const n = s.graph.nodes.find((x) => x.id === s.node)
    if (!n) throw Object.assign(new Error('The workflow changed while running.'), { fatal: true })
    const c = (fill(n.config ?? {}, s.vars, s.trigger) ?? {}) as Record<string, unknown>
    const label = n.label || NODE_TYPES[n.type]?.label || n.type
    await setProgress(t, Math.min(0.99, (s.steps % (total * 4)) / (total * 4)), label)
    let port = 'out'
    switch (n.type) {
      case 'trigger': break
      case 'end': s.node = null; s.stack = s.stack.filter((f) => f.kind === 'call'); continue
      case 'log': await ctx.log(String(c.message)); break
      case 'set': s.vars[String(c.name)] = c.value; await ctx.log(`${c.name} = ${JSON.stringify(c.value).slice(0, 200)}`); break
      case 'condition': port = compare(c.left, String(c.op), c.right) ? 'true' : 'false'; await ctx.log(`${label}: ${port}`); break
      case 'delay': {
        const secs = Math.min(Math.max(Number(c.seconds) || 0, 0), 30 * 86400)
        s.node = next(s.graph, n.id)
        await save()
        if (secs > 0) {
          await ctx.log(`Waiting ${secs}s.`)
          await sql.run(`UPDATE creator_task SET status = 'waiting', "runAt" = ? WHERE id = ?`, new Date(Date.now() + secs * 1000).toISOString(), t.id)
          bus.emit(t.userId, 'task', { id: t.id, status: 'waiting' })
          return
        }
        continue
      }
      case 'loop': {
        let top = s.stack[s.stack.length - 1]
        if (!top || top.kind !== 'loop' || top.node !== n.id) {
          let items: unknown[]
          if (c.mode === 'count') items = Array.from({ length: Math.min(Math.max(Number(c.count) || 0, 0), 1000) }, (_, i) => i + 1)
          else if (c.mode === 'phones') items = (await sql.all<{ id: string }>(`SELECT id FROM creator_item WHERE "userId" = ? AND kind = 'phone' AND "deletedAt" IS NULL${c.groupId ? ' AND data LIKE ?' : ''}`, ...(c.groupId ? [t.userId, `%"groupId":"${String(c.groupId).replace(/[%_"]/g, '')}"%`] : [t.userId]))).map((p) => p.id)
          else if (c.mode === 'media') items = (await sql.all<{ id: string }>(`SELECT id FROM creator_media WHERE "userId" = ? AND "isFolder" = 0 AND "deletedAt" IS NULL AND ${c.folderId ? '"parentId" = ?' : '"parentId" IS NULL'} ORDER BY name`, ...(c.folderId ? [t.userId, String(c.folderId)] : [t.userId]))).map((m) => m.id)
          else items = Array.isArray(c.list) ? c.list : String(c.list ?? '').split(/[,\n]/).map((x) => x.trim()).filter(Boolean)
          top = { kind: 'loop', node: n.id, i: 0, items: items.slice(0, 1000), varName: String(c.as || 'item') }
          s.stack.push(top)
        }
        if ((top.i ?? 0) < (top.items?.length ?? 0)) { s.vars[top.varName!] = top.items![top.i!]; s.vars[`${top.varName}Index`] = top.i; port = 'body'; await ctx.log(`Repeat ${top.i! + 1}/${top.items!.length}`) }
        else { s.stack.pop(); port = 'done' }
        const to = next(s.graph, n.id, port)
        if (port === 'body' && !to) { top.i = (top.i ?? 0) + 1; continue }
        s.node = to
        await save()
        continue
      }
      case 'component': {
        if (s.depth >= 5) throw Object.assign(new Error('Components can be nested 5 levels deep.'), { fatal: true })
        const wf = await sql.get<{ data: string; name: string }>(`SELECT data, name FROM creator_item WHERE id = ? AND "userId" = ? AND kind IN ('workflow', 'component') AND "deletedAt" IS NULL`, String(c.workflowId), t.userId)
        if (!wf) throw Object.assign(new Error('That component no longer exists.'), { fatal: true })
        const sub = toJson<{ graph?: Graph }>(wf.data, {}).graph
        if (!sub || validateGraph(sub).length) throw Object.assign(new Error(`Component "${wf.name}" has problems.`), { fatal: true })
        s.stack.push({ kind: 'call', node: n.id, graph: s.graph, returnTo: next(s.graph, n.id) })
        s.graph = sub; s.depth++
        s.node = sub.nodes.find((x) => x.type === 'trigger')!.id
        await ctx.log(`Running component ${wf.name}.`)
        await save()
        continue
      }
      case 'device': {
        const r = await handlers['device.op']({ op: c.op, phoneId: c.phoneId, serial: c.serial, args: c.args ?? {} }, ctx)
        if (c.saveAs) s.vars[String(c.saveAs)] = r
        await ctx.log(`${label}: done`)
        break
      }
      case 'media.convert': { const r = await handlers['media.transcode']({ mediaId: c.mediaId, preset: c.preset, folderId: c.folderId ?? null }, ctx) as { mediaId?: string }; if (c.saveAs) s.vars[String(c.saveAs)] = r?.mediaId; await ctx.log(`Converted → ${r?.mediaId ?? '?'}`); break }
      case 'media.push': { const m = await sql.get<{ name: string; kind: string }>('SELECT name, kind FROM creator_media WHERE id = ? AND "userId" = ?', String(c.mediaId), t.userId); if (!m) throw new Error('That media file is gone.'); const serial = await resolveSerial(t.userId, c, ctx); await handlers['media.push']({ files: [{ id: c.mediaId, name: m.name, kind: m.kind }], serial, dir: 'Download' }, ctx); break }
      case 'media.move': { const r = await sql.run('UPDATE creator_media SET "parentId" = ?, "updatedAt" = ? WHERE id = ? AND "userId" = ?', c.folderId ? String(c.folderId) : null, now(), String(c.mediaId), t.userId); await ctx.log(r.changes ? 'Moved.' : 'Nothing to move.', r.changes ? 'info' : 'warn'); break }
      case 'ai.text': { const r = await handlers['ai.generate']({ prompt: c.prompt, system: c.system, model: c.model }, ctx) as { text?: string }; s.vars[String(c.saveAs)] = r?.text ?? ''; await ctx.log(`AI wrote ${String(r?.text ?? '').length} characters.`); break }
      case 'ai.subtitles': { const r = await handlers['ai.transcribe']({ mediaId: c.mediaId, language: c.language, model: c.model }, ctx) as { srt?: string }; if (c.saveAs) s.vars[String(c.saveAs)] = r?.srt ?? ''; break }
      case 'social.post': {
        if (t.test) { await ctx.log('Test run: post not created (external action).', 'warn'); break }
        const { createPostFromAutomation } = await import('./creator-social.ts')
        const id = await createPostFromAutomation(t.userId, c, t.createdBy)
        s.vars[String(c.saveAs || 'postId')] = id
        await ctx.log(`Post ${id} created (${c.when ? 'scheduled' : 'draft'}).`)
        break
      }
      case 'notify': await notify(t.userId, (['info', 'success', 'warning', 'error'].includes(String(c.level)) ? c.level : 'info') as 'info', String(c.title), String(c.message ?? ''), `running-tasks?task=${t.id}`); break
      case 'webhook.emit': {
        if (t.test) { await ctx.log('Test run: webhook not sent (external action).', 'warn'); break }
        bus.emit(t.userId, 'automation.event', { event: String(c.event).slice(0, 60), payload: c.payload ?? {}, workflowId: t.workflowId, taskId: t.id }); break
      }
      case 'backup': { const { runBackup } = await import('./creator-backups.ts'); const b = await runBackup(t.userId, { what: String(c.what || 'workspace'), by: 'automation' }); await ctx.log(`Backup ${b.id} saved.`); break }
      default: throw Object.assign(new Error(`Unknown step type ${n.type}.`), { fatal: true })
    }
    s.node = next(s.graph, n.id, port)
    await save()
  }
}

/* ------------------------------------------------------------------ */
/* Worker                                                              */
/* ------------------------------------------------------------------ */

const running = new Set<string>()
let ticking = false
let timer: NodeJS.Timeout | null = null
const kick = () => { if (timer) setImmediate(() => void tick()) }

export function startCreatorWorker(ms = 1500) {
  if (timer) return
  // Tasks that were running when the server stopped resume (workflows) or retry (jobs).
  void sql.run(`UPDATE creator_task SET status = 'queued', message = 'Resumed after a server restart.' WHERE status = 'running'`)
  timer = setInterval(() => void tick(), ms)
}
export function stopCreatorWorker() { if (timer) clearInterval(timer); timer = null }

export async function tick() {
  if (ticking) return
  ticking = true
  try {
    await runSchedules()
    const t = now()
    await sql.run(`UPDATE creator_task SET status = 'queued' WHERE status = 'waiting' AND "runAt" <= ?`, t)
    const due = await sql.all<TaskRow>(`SELECT * FROM creator_task WHERE status = 'queued' AND "runAt" <= ? ORDER BY priority DESC, "runAt" LIMIT 50`, t)
    for (const task of due) {
      if (running.has(task.id)) continue
      const settings = await getSettings(task.userId)
      const busy = [...running].length
      if (busy > 200) break
      // Per-computer concurrency for companion work.
      const isCompanion = task.kind === 'workflow' || COMPANION_JOBS.has(task.op) || task.op === 'device.op'
      const target = task.wantComputer ?? task.computerId
      if (isCompanion) {
        const onIt = await sql.get<{ n: number }>(`SELECT COUNT(*) AS n FROM creator_task WHERE "userId" = ? AND status = 'running'${target ? ' AND "computerId" = ?' : ''}`, ...(target ? [task.userId, target] : [task.userId]))
        if (Number(onIt?.n) >= Math.max(1, settings.maxConcurrentJobs) * Math.max(1, target ? 1 : hub.computersOf(task.userId).length)) continue
      }
      if (task.heavy && target) {
        const info = await hub.infoOf(task.userId, target) as { freeMem?: number } | undefined
        if (info?.freeMem !== undefined && info.freeMem < settings.heavyJobMinFreeMemMB * 1048576) {
          if (!task.message.startsWith('Waiting')) await sql.run('UPDATE creator_task SET message = ? WHERE id = ?', 'Waiting for free memory on the computer.', task.id)
          continue
        }
      }
      const claimed = await sql.run(`UPDATE creator_task SET status = 'running', "startedAt" = COALESCE("startedAt", ?), attempts = attempts + ${task.kind === 'job' ? 1 : 0} WHERE id = ? AND status = 'queued'`, now(), task.id)
      if (!claimed.changes) continue
      running.add(task.id)
      void execute({ ...task, status: 'running', attempts: task.attempts + (task.kind === 'job' ? 1 : 0) }).finally(() => running.delete(task.id))
    }
  } catch (e) { console.error('creator worker', e) } finally { ticking = false }
}

async function execute(t: TaskRow) {
  bus.emit(t.userId, 'task', { id: t.id, status: 'running' })
  const ctx: Ctx = {
    task: t, userId: t.userId, computerId: t.wantComputer ?? t.computerId,
    progress: (p, m) => setProgress(t, p, m), log: (text, level = 'info') => appendLog(t, level, text),
  }
  try {
    if (t.kind === 'workflow') { await runWorkflow(t, ctx); return }
    const h = handlers[t.op]
    if (!h) throw Object.assign(new Error(`Unknown job ${t.op}.`), { fatal: true })
    await ctx.log(`Started (attempt ${t.attempts}/${t.maxAttempts}).`)
    const result = await h(toJson(t.args, {}), ctx)
    const fresh = await sql.get<{ cancelAsked: number }>('SELECT "cancelAsked" FROM creator_task WHERE id = ?', t.id)
    if (fresh?.cancelAsked) return void (await finish(t, 'cancelled'))
    await ctx.log('Finished.')
    await finish(t, 'done', { result })
  } catch (e) {
    const err = e as Error & { fatal?: boolean }
    const msg = String(err.message ?? err).slice(0, 500)
    await ctx.log(msg, 'error')
    const fresh = await sql.get<{ cancelAsked: number; attempts: number }>('SELECT "cancelAsked", attempts FROM creator_task WHERE id = ?', t.id)
    if (fresh?.cancelAsked) return void (await finish(t, 'cancelled'))
    // Technical failures retry with back-off (30 s, 2 min, 8 min …); rule errors do not.
    const attempts = t.kind === 'workflow' ? (fresh?.attempts ?? 0) + 1 : t.attempts
    if (t.kind === 'workflow') await sql.run('UPDATE creator_task SET attempts = ? WHERE id = ?', attempts, t.id)
    if (!err.fatal && attempts < t.maxAttempts) {
      const wait = 30_000 * 4 ** (attempts - 1)
      await sql.run(`UPDATE creator_task SET status = 'queued', "runAt" = ?, message = ?, error = ? WHERE id = ?`, new Date(Date.now() + wait).toISOString(), `Retrying in ${Math.round(wait / 1000)}s`, msg, t.id)
      bus.emit(t.userId, 'task', { id: t.id, status: 'queued' })
    } else await finish(t, 'failed', { error: msg })
  }
}

/* ------------------------------------------------------------------ */
/* Schedules                                                           */
/* ------------------------------------------------------------------ */

export interface Rule { freq: 'once' | 'interval' | 'daily' | 'weekly' | 'monthly'; at?: string; date?: string; days?: number[]; dayOfMonth?: number; everyMinutes?: number }

export function nextRun(rule: Rule, tz: string, after = new Date()): Date | null {
  const [hh, mm] = (rule.at ?? '09:00').split(':').map(Number)
  if (rule.freq === 'once') {
    if (!rule.date) return null
    const [y, m, d] = rule.date.split('-').map(Number)
    const t = zoned(y, m - 1, d, hh, mm, tz)
    return t > after ? t : null
  }
  if (rule.freq === 'interval') return new Date(after.getTime() + Math.max(5, Math.min(rule.everyMinutes ?? 60, 525_600)) * 60_000)
  const start = localParts(after, tz)
  for (let i = 0; i < 400; i++) {
    const day = new Date(Date.UTC(start.y, start.mo, start.d + i))
    const y = day.getUTCFullYear(), mo = day.getUTCMonth(), d = day.getUTCDate(), dow = day.getUTCDay()
    if (rule.freq === 'weekly' && !(rule.days ?? [1]).includes(dow)) continue
    if (rule.freq === 'monthly') {
      const last = new Date(Date.UTC(y, mo + 1, 0)).getUTCDate()
      if (d !== Math.min(rule.dayOfMonth ?? 1, last)) continue
    }
    const t = zoned(y, mo, d, hh, mm, tz)
    if (t > after) return t
  }
  return null
}

function cleanRule(v: unknown): Rule | null {
  if (!v || typeof v !== 'object') return null
  const r = v as Rule
  if (!['once', 'interval', 'daily', 'weekly', 'monthly'].includes(r.freq)) return null
  const out: Rule = { freq: r.freq }
  if (r.at !== undefined) { if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(r.at))) return null; out.at = r.at }
  if (r.freq === 'once') { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(r.date))) return null; out.date = r.date }
  if (r.freq === 'weekly') { const d = (Array.isArray(r.days) ? r.days : []).map(Number).filter((x) => x >= 0 && x <= 6); if (!d.length) return null; out.days = [...new Set(d)] }
  if (r.freq === 'monthly') out.dayOfMonth = clampInt(r.dayOfMonth ?? 1, 1, 31)
  if (r.freq === 'interval') out.everyMinutes = clampInt(r.everyMinutes ?? 60, 5, 525_600)
  return out
}

interface SchedRow { id: string; userId: string; name: string; target: string; rule: string; tz: string; priority: number; enabled: number; nextRunAt: string | null; lastRunAt: string | null; lastTaskId: string | null; createdAt: string; updatedAt: string }
const pubSched = (s: SchedRow) => ({ ...s, target: toJson(s.target, {}), rule: toJson(s.rule, {}), enabled: Boolean(s.enabled) })

async function fire(s: SchedRow) {
  const target = toJson<{ type: string; workflowId?: string; vars?: Record<string, unknown>; op?: string; args?: Record<string, unknown> }>(s.target, { type: '' })
  if (target.type === 'workflow' && target.workflowId) return startWorkflow(s.userId, target.workflowId, { vars: target.vars, trigger: { schedule: s.name, at: now() }, createdBy: `schedule:${s.id}`, priority: s.priority, scheduleId: s.id })
  if (target.type === 'backup') { const { runBackup } = await import('./creator-backups.ts'); const b = await runBackup(s.userId, { what: 'workspace', by: `schedule ${s.name}` }); return b.id }
  throw new Error('Nothing to run.')
}

async function runSchedules() {
  const due = await sql.all<SchedRow>(`SELECT * FROM creator_schedule WHERE enabled = 1 AND "nextRunAt" IS NOT NULL AND "nextRunAt" <= ? LIMIT 100`, now())
  for (const s of due) {
    const nxt = nextRun(toJson<Rule>(s.rule, { freq: 'once' }), s.tz, new Date())
    // Claim first (moving nextRunAt), so two workers never fire the same run.
    const claimed = await sql.run('UPDATE creator_schedule SET "nextRunAt" = ?, "lastRunAt" = ?, enabled = ? WHERE id = ? AND "nextRunAt" = ?', nxt?.toISOString() ?? null, now(), nxt ? 1 : 0, s.id, s.nextRunAt)
    if (!claimed.changes) continue
    try {
      const taskId = await fire(s)
      await sql.run('UPDATE creator_schedule SET "lastTaskId" = ? WHERE id = ?', taskId, s.id)
    } catch (e) {
      await notify(s.userId, 'error', `Scheduled run failed: ${s.name}`, (e as Error).message, 'task-scheduler')
    }
  }
}

/* ------------------------------------------------------------------ */
/* Routes                                                              */
/* ------------------------------------------------------------------ */

export function tasksRouter() {
  const r = Router()
  const V = can('automation.view')

  r.get('/tasks', V, async (req: CReq, res) => {
    const u = req.creatorUser!
    const status = String(req.query.status ?? '')
    const groups: Record<string, string[]> = { active: ['queued', 'running', 'waiting', 'paused'], history: ['done', 'failed', 'cancelled'] }
    const list = groups[status] ?? (status ? [status] : null)
    const lim = clampInt(req.query.limit ?? 200, 1, 1000)
    const rows = await sql.all<TaskRow>(`SELECT * FROM creator_task WHERE "userId" = ?${list ? ` AND status IN (${list.map(() => '?').join(',')})` : ''} ORDER BY "createdAt" DESC LIMIT ${lim}`, u, ...(list ?? []))
    const q = String(req.query.q ?? '').toLowerCase()
    res.json({ items: rows.filter((t) => !q || t.title.toLowerCase().includes(q) || (t.error ?? '').toLowerCase().includes(q)).map((t) => pubTask(t)) })
  })

  r.get('/tasks/export', V, async (req: CReq, res) => {
    const rows = await sql.all<TaskRow>(`SELECT * FROM creator_task WHERE "userId" = ? ORDER BY "createdAt" DESC LIMIT 10000`, req.creatorUser!)
    if (req.query.format === 'json') return void res.set('Content-Disposition', 'attachment; filename="task-history.json"').json(rows.map((t) => pubTask(t, true)))
    const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`
    const csv = ['id,title,kind,status,priority,attempts,created,started,finished,duration_s,error', ...rows.map((t) => [t.id, t.title, t.kind, t.status, t.priority, t.attempts, t.createdAt, t.startedAt, t.finishedAt,
      t.startedAt && t.finishedAt ? Math.round((Date.parse(t.finishedAt) - Date.parse(t.startedAt)) / 1000) : '', t.error].map(esc).join(','))].join('\n')
    res.set({ 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename="task-history.csv"' }).send(csv)
  })

  r.get('/tasks/:id', V, async (req: CReq, res) => {
    const t = await sql.get<TaskRow>('SELECT * FROM creator_task WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (!t) return void res.status(404).json({ error: 'Not found.' })
    res.json({ item: pubTask(t, true) })
  })

  r.post('/tasks/:id/:action', can('automation.run'), async (req: CReq, res) => {
    const u = req.creatorUser!
    const t = await sql.get<TaskRow>('SELECT * FROM creator_task WHERE id = ? AND "userId" = ?', String(req.params.id), u)
    if (!t) return void res.status(404).json({ error: 'Not found.' })
    const a = String(req.params.action)
    if (a === 'pause' && ['queued', 'waiting', 'running'].includes(t.status)) {
      // A running job finishes its current step first; workflows stop between steps.
      await sql.run(`UPDATE creator_task SET status = 'paused', message = 'Paused' WHERE id = ?`, t.id)
    } else if (a === 'resume' && t.status === 'paused') {
      await sql.run(`UPDATE creator_task SET status = 'queued', message = 'Resumed', "runAt" = ? WHERE id = ?`, now(), t.id)
    } else if (a === 'cancel' && !['done', 'failed', 'cancelled'].includes(t.status)) {
      await sql.run('UPDATE creator_task SET "cancelAsked" = 1 WHERE id = ?', t.id)
      if (t.status !== 'running') await finish(t, 'cancelled')
      else if (t.computerId) void hub.ask(u, 'job.cancel', { jobId: t.id }, { computerId: t.computerId, timeoutMs: 10_000 }).catch(() => {})
    } else if ((a === 'retry' && t.status === 'failed') || (a === 'restart' && ['done', 'failed', 'cancelled'].includes(t.status))) {
      let state = t.state
      if (t.kind === 'workflow') { const s = toJson<RunState>(t.state, null as unknown as RunState); if (s) { s.node = s.graph.nodes.find((n) => n.type === 'trigger')?.id ?? null; s.stack = []; s.steps = 0; s.depth = 0; state = JSON.stringify(s) } }
      if (a === 'retry' && t.kind === 'workflow') state = t.state // retry continues from the failed step
      await sql.run(`UPDATE creator_task SET status = 'queued', "runAt" = ?, attempts = 0, error = NULL, "finishedAt" = NULL, "cancelAsked" = 0, progress = 0, message = ?, state = ? WHERE id = ?`, now(), a === 'retry' ? 'Retrying' : 'Restarted', state, t.id)
    } else if (a === 'priority') {
      await sql.run('UPDATE creator_task SET priority = ? WHERE id = ?', clampInt(req.body?.priority, 1, 10), t.id)
    } else return void res.status(409).json({ error: `Cannot ${a} a task that is ${t.status}.` })
    await logActivity(u, `task.${a}`, t.title)
    bus.emit(u, 'task', { id: t.id })
    kick()
    res.json({ ok: true })
  })

  /* ---- workflows ---- */
  r.get('/workflows/catalog', V, (_req, res) => res.json({ nodes: NODE_TYPES, deviceOps: [...DEVICE_OPS] }))
  r.get('/workflows/templates', V, (_req, res) => res.json({ items: TEMPLATES }))
  r.post('/workflows/validate', V, (req, res) => res.json({ problems: validateGraph(req.body?.graph) }))
  r.post('/workflows/:id/run', can('automation.run'), async (req: CReq, res) => {
    try {
      const vars = req.body?.vars && typeof req.body.vars === 'object' ? req.body.vars : {}
      const id = await startWorkflow(req.creatorUser!, String(req.params.id), { vars, test: Boolean(req.body?.test), createdBy: req.cw!.actor, trigger: { manual: true, by: req.cw!.actor } })
      await logActivity(req.creatorUser!, req.body?.test ? 'workflow.test' : 'workflow.run', String(req.params.id))
      res.status(202).json({ taskId: id })
    } catch (e) { res.status((e as { status?: number }).status ?? 500).json({ error: (e as Error).message }) }
  })
  /** Inbound webhook trigger: makes (or rotates) the secret URL for a workflow. */
  r.post('/workflows/:id/hook', can('automation.edit'), async (req: CReq, res) => {
    const u = req.creatorUser!
    const wf = await sql.get<{ data: string; name: string }>(`SELECT data, name FROM creator_item WHERE id = ? AND "userId" = ? AND kind = 'workflow' AND "deletedAt" IS NULL`, String(req.params.id), u)
    if (!wf) return void res.status(404).json({ error: 'Not found.' })
    const secret = randomBytes(24).toString('base64url')
    const data = { ...toJson<Record<string, unknown>>(wf.data, {}), hookHash: sha256(secret) }
    await sql.run('UPDATE creator_item SET data = ?, "updatedAt" = ? WHERE id = ? AND "userId" = ?', JSON.stringify(data), now(), String(req.params.id), u)
    await logActivity(u, 'workflow.hook', wf.name, 'Webhook trigger URL created; the old one (if any) stops working.')
    res.json({ path: `/api/creator-hooks/${req.params.id}/${secret}` })
  })

  /* ---- schedules ---- */
  r.get('/schedules', V, async (req: CReq, res) => {
    const rows = await sql.all<SchedRow>('SELECT * FROM creator_schedule WHERE "userId" = ? ORDER BY "createdAt"', req.creatorUser!)
    res.json({ items: rows.map(pubSched) })
  })
  const readSched = async (req: CReq, res: Response, cur?: SchedRow) => {
    const name = cleanText(req.body?.name ?? cur?.name, 120)
    const rule = cleanRule(req.body?.rule ?? toJson(cur?.rule, null))
    const tz = String(req.body?.tz ?? cur?.tz ?? (await getSettings(req.creatorUser!)).timezone)
    const target = req.body?.target ?? toJson(cur?.target, null)
    if (!name || !rule) return void res.status(400).json({ error: 'A name and a valid repeat rule are needed.' })
    if (!isTimeZone(tz)) return void res.status(400).json({ error: 'Unknown time zone.' })
    if (!target || !['workflow', 'backup'].includes(target.type)) return void res.status(400).json({ error: 'Choose what to run.' })
    if (target.type === 'workflow' && !(await sql.get(`SELECT 1 AS x FROM creator_item WHERE id = ? AND "userId" = ? AND kind = 'workflow' AND "deletedAt" IS NULL`, String(target.workflowId), req.creatorUser!)))
      return void res.status(400).json({ error: 'Choose a workflow.' })
    const nxt = nextRun(rule, tz)
    if (rule.freq === 'once' && !nxt) return void res.status(400).json({ error: 'That time is in the past.' })
    return { name, rule, tz, target: { type: target.type, workflowId: target.workflowId, vars: target.vars && typeof target.vars === 'object' ? target.vars : undefined }, nxt, priority: clampInt(req.body?.priority ?? cur?.priority ?? 5, 1, 10) }
  }
  r.post('/schedules', can('automation.edit'), async (req: CReq, res) => {
    const v = await readSched(req, res); if (!v) return
    const id = newId('sch'); const t = now()
    await sql.run('INSERT INTO creator_schedule (id, "userId", name, target, rule, tz, priority, enabled, "nextRunAt", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)',
      id, req.creatorUser!, v.name, JSON.stringify(v.target), JSON.stringify(v.rule), v.tz, v.priority, v.nxt?.toISOString() ?? null, t, t)
    await logActivity(req.creatorUser!, 'schedule.create', v.name)
    res.status(201).json({ item: pubSched((await sql.get<SchedRow>('SELECT * FROM creator_schedule WHERE id = ?', id))!) })
  })
  r.patch('/schedules/:id', can('automation.edit'), async (req: CReq, res) => {
    const u = req.creatorUser!
    const cur = await sql.get<SchedRow>('SELECT * FROM creator_schedule WHERE id = ? AND "userId" = ?', String(req.params.id), u)
    if (!cur) return void res.status(404).json({ error: 'Not found.' })
    if (typeof req.body?.enabled === 'boolean' && Object.keys(req.body).length === 1) {
      const nxt = req.body.enabled ? nextRun(toJson<Rule>(cur.rule, { freq: 'once' }), cur.tz) : null
      await sql.run('UPDATE creator_schedule SET enabled = ?, "nextRunAt" = ?, "updatedAt" = ? WHERE id = ?', req.body.enabled && nxt ? 1 : 0, nxt?.toISOString() ?? null, now(), cur.id)
      await logActivity(u, req.body.enabled ? 'schedule.resume' : 'schedule.pause', cur.name)
    } else {
      const v = await readSched(req, res, cur); if (!v) return
      await sql.run('UPDATE creator_schedule SET name = ?, target = ?, rule = ?, tz = ?, priority = ?, "nextRunAt" = ?, enabled = 1, "updatedAt" = ? WHERE id = ?',
        v.name, JSON.stringify(v.target), JSON.stringify(v.rule), v.tz, v.priority, v.nxt?.toISOString() ?? null, now(), cur.id)
      await logActivity(u, 'schedule.edit', v.name)
    }
    res.json({ item: pubSched((await sql.get<SchedRow>('SELECT * FROM creator_schedule WHERE id = ?', cur.id))!) })
  })
  r.delete('/schedules/:id', can('automation.edit'), async (req: CReq, res) => {
    const cur = await sql.get<SchedRow>('SELECT * FROM creator_schedule WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (!cur) return void res.status(404).json({ error: 'Not found.' })
    await sql.run('DELETE FROM creator_schedule WHERE id = ?', cur.id)
    await logActivity(req.creatorUser!, 'schedule.delete', cur.name)
    res.json({ ok: true })
  })
  r.post('/schedules/:id/run', can('automation.run'), async (req: CReq, res) => {
    const cur = await sql.get<SchedRow>('SELECT * FROM creator_schedule WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (!cur) return void res.status(404).json({ error: 'Not found.' })
    try { const id = await fire(cur); res.status(202).json({ taskId: id }) } catch (e) { res.status(400).json({ error: (e as Error).message }) }
  })
  r.post('/schedules/preview', V, (req, res) => {
    const rule = cleanRule(req.body?.rule); const tz = String(req.body?.tz ?? 'UTC')
    if (!rule || !isTimeZone(tz)) return void res.status(400).json({ error: 'Invalid rule.' })
    const out: string[] = []; let after = new Date()
    for (let i = 0; i < 5; i++) { const n = nextRun(rule, tz, after); if (!n) break; out.push(n.toISOString()); after = new Date(n.getTime() + 1000) }
    res.json({ next: out })
  })

  /* ---- notifications and settings ---- */
  r.get('/notices', async (req: CReq, res) => {
    const rows = await sql.all('SELECT id, at, level, title, body, link, "readAt" FROM creator_notice WHERE "userId" = ? ORDER BY at DESC LIMIT 200', req.creatorUser!)
    res.json({ items: rows })
  })
  r.post('/notices/read', async (req: CReq, res) => {
    await sql.run('UPDATE creator_notice SET "readAt" = ? WHERE "userId" = ? AND "readAt" IS NULL', now(), req.creatorUser!)
    res.json({ ok: true })
  })
  r.get('/settings', async (req: CReq, res) => res.json({ settings: await getSettings(req.creatorUser!) }))
  r.patch('/settings', can('settings.manage'), async (req: CReq, res) => {
    const s = await saveSettings(req.creatorUser!, req.body ?? {})
    await logActivity(req.creatorUser!, 'settings.change', Object.keys(req.body ?? {}).join(', ').slice(0, 200))
    res.json({ settings: s })
  })
  return r
}

/** Public inbound trigger: POST /api/creator-hooks/:workflowId/:secret with an optional JSON body. */
export function hooksRouter() {
  const r = Router()
  r.post('/api/creator-hooks/:id/:secret', async (req: Request, res) => {
    const wf = await sql.get<{ userId: string; data: string }>(`SELECT "userId", data FROM creator_item WHERE id = ? AND kind = 'workflow' AND "deletedAt" IS NULL`, String(req.params.id))
    const hash = wf ? toJson<{ hookHash?: string }>(wf.data, {}).hookHash : undefined
    if (!wf || !hash || !safeEqual(hash, sha256(String(req.params.secret)))) return void res.status(404).json({ error: 'Not found.' })
    const { rateLimit } = await import('./creator-core.ts')
    if (!rateLimit(`hook:${req.params.id}`, 60, 60_000)) return void res.status(429).json({ error: 'Too many calls.' })
    const body = req.body && typeof req.body === 'object' ? req.body : {}
    try {
      const id = await startWorkflow(wf.userId, String(req.params.id), { trigger: { webhook: true, ...flatten(body) }, createdBy: 'webhook' })
      res.status(202).json({ taskId: id })
    } catch (e) { res.status((e as { status?: number }).status ?? 500).json({ error: (e as Error).message }) }
  })
  return r
}
const flatten = (o: unknown) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.fromEntries(Object.entries(o as object).slice(0, 50).map(([k, v]) => [k.slice(0, 40), typeof v === 'object' ? JSON.stringify(v).slice(0, 2000) : v])) : {})

/** File trigger: workflows whose Start step watches a media folder run when a file arrives there. */
bus.on((userId, type, data) => {
  if (type !== 'media.uploaded') return
  void (async () => {
    const wfs = await sql.all<{ id: string; data: string }>(`SELECT id, data FROM creator_item WHERE "userId" = ? AND kind = 'workflow' AND "deletedAt" IS NULL`, userId)
    for (const wf of wfs) {
      const d = toJson<{ graph?: Graph; paused?: boolean }>(wf.data, {})
      const start = d.graph?.nodes.find((n) => n.type === 'trigger')
      if (d.paused || start?.config?.kind !== 'file') continue
      const folder = start.config.folderId || null
      if (folder !== (data.parentId ?? null)) continue
      if (start.config.fileKind && start.config.fileKind !== 'any' && start.config.fileKind !== data.kind) continue
      await startWorkflow(userId, wf.id, { trigger: { mediaId: data.id, name: data.name, kind: data.kind }, createdBy: 'file-trigger' }).catch((e) => notify(userId, 'error', 'A file trigger could not start', (e as Error).message))
    }
  })()
})
