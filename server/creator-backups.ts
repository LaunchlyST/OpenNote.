/**
 * Creator backups and recovery.
 *
 * - Workspace backup: projects, phone profiles, groups, browser profiles,
 *   video projects, workflows, schedules, the media index, posts, social
 *   account names (never tokens), webhooks (never secrets) and settings, as a
 *   gzipped JSON file with a SHA-256 checksum.
 * - Media backup: a zip of every file in the Media Library.
 * - Phone backup: a copy of the phone's disk on the computer that runs it
 *   (done by the companion; recorded here so history is in one place).
 *
 * Backups are kept until the user deletes them or sets a retention count;
 * anything removed by retention is written to the activity log and notified.
 */
import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { Router } from 'express'
import { Zip, ZipPassThrough } from 'fflate'
import { sql } from './db.ts'
import { bus, can, getSettings, newId, notify, now, toJson } from './creator-core.ts'
import type { CReq } from './creator-core.ts'
import { logActivity } from './creator.ts'
import { blobs } from './creator-media.ts'
import { enqueueJob } from './creator-tasks.ts'

export async function ensureBackupTables() {
  await sql.exec(`
    CREATE TABLE IF NOT EXISTS creator_backup (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      "blobId" TEXT,
      size INTEGER NOT NULL DEFAULT 0,
      sha TEXT,
      summary TEXT NOT NULL DEFAULT '{}',
      "by" TEXT NOT NULL DEFAULT '',
      note TEXT NOT NULL DEFAULT '',
      "createdAt" TEXT NOT NULL,
      "verifiedAt" TEXT,
      "verifyOk" INTEGER,
      "removedAt" TEXT,
      "removedWhy" TEXT
    );
    CREATE INDEX IF NOT EXISTS creator_backup_owner ON creator_backup ("userId", "createdAt");
  `)
}

interface BackupRow { id: string; userId: string; kind: string; status: string; blobId: string | null; size: number; sha: string | null; summary: string; by: string; note: string; createdAt: string; verifiedAt: string | null; verifyOk: number | null; removedAt: string | null; removedWhy: string | null }
const pub = (b: BackupRow) => ({ id: b.id, kind: b.kind, status: b.status, size: b.size, sha: b.sha, summary: toJson(b.summary, {}), by: b.by, note: b.note, createdAt: b.createdAt, verifiedAt: b.verifiedAt, verifyOk: b.verifyOk === null ? null : Boolean(b.verifyOk), removedAt: b.removedAt, removedWhy: b.removedWhy })

/** Everything that makes up a workspace, minus secrets and file bytes. */
async function snapshot(userId: string) {
  const all = async (q: string) => sql.all<Record<string, unknown>>(q, userId)
  return {
    format: 'desknoty-creator-backup', version: 1, createdAt: now(),
    items: await all('SELECT id, kind, "projectId", name, data, "createdAt", "updatedAt", "deletedAt" FROM creator_item WHERE "userId" = ?'),
    schedules: await all('SELECT id, name, target, rule, tz, priority, enabled, "createdAt" FROM creator_schedule WHERE "userId" = ?'),
    media: await all('SELECT id, "parentId", "isFolder", name, mime, kind, size, "blobId", sha, meta, starred, "createdAt", "updatedAt", "deletedAt" FROM creator_media WHERE "userId" = ?'),
    posts: await all('SELECT id, status, title, caption, "mediaIds", targets, "scheduledFor", tz, results, "createdBy", "createdAt", "updatedAt", "deletedAt" FROM creator_post WHERE "userId" = ?'),
    socialAccounts: await all('SELECT id, platform, name, handle, "groupName" FROM creator_social_account WHERE "userId" = ?'),
    webhooks: await all('SELECT id, url, events, active, "createdAt" FROM creator_webhook WHERE "userId" = ?'),
    settings: await getSettings(userId),
  }
}

export async function runBackup(userId: string, o: { what: string; by: string }) {
  const id = newId('bak'); const t = now()
  const kind = o.what === 'media' ? 'media' : 'workspace'
  await sql.run('INSERT INTO creator_backup (id, "userId", kind, status, "by", "createdAt") VALUES (?, ?, ?, \'running\', ?, ?)', id, userId, kind, o.by.slice(0, 80), t)
  try {
    let bytes: Buffer | null = null; let file: string | null = null; let summary: Record<string, number>
    if (kind === 'workspace') {
      const snap = await snapshot(userId)
      bytes = gzipSync(Buffer.from(JSON.stringify(snap)))
      summary = { items: snap.items.length, schedules: snap.schedules.length, media: snap.media.length, posts: snap.posts.length, webhooks: snap.webhooks.length }
    } else {
      const rows = await sql.all<{ name: string; blobId: string | null; parentId: string | null; id: string; isFolder: number }>('SELECT id, name, "blobId", "parentId", "isFolder" FROM creator_media WHERE "userId" = ? AND "deletedAt" IS NULL', userId)
      const byId = new Map(rows.map((r) => [r.id, r]))
      const pathOf = (r: { name: string; parentId: string | null }): string => { const p = r.parentId ? byId.get(r.parentId) : null; return p ? `${pathOf(p)}/${r.name}` : r.name }
      const files = rows.filter((r) => !r.isFolder && r.blobId)
      if (files.some((f) => !blobs().pathOf('creator', f.blobId!))) throw new Error('Media backups run on self-hosted storage; hosted storage is already replicated by Supabase.')
      mkdirSync(join(tmpdir(), 'desknoty-creator-backup'), { recursive: true })
      file = join(tmpdir(), 'desknoty-creator-backup', `${id}.zip`)
      const out = createWriteStream(file)
      await new Promise<void>((done, fail) => {
        const zip = new Zip((err, chunk, final) => { if (err) return fail(err); out.write(Buffer.from(chunk)); if (final) out.end(() => done()) })
        void (async () => {
          for (const f of files) {
            const e = new ZipPassThrough(pathOf(f)); zip.add(e)
            await new Promise<void>((ok, bad) => { const s = createReadStream(blobs().pathOf('creator', f.blobId!)!); s.on('data', (c) => e.push(new Uint8Array(c as Buffer))); s.on('end', () => { e.push(new Uint8Array(0), true); ok() }); s.on('error', bad) })
          }
          zip.end()
        })().catch(fail)
      })
      summary = { files: files.length }
    }
    const blobId = `${userId}/backups/${id}.${kind === 'workspace' ? 'json.gz' : 'zip'}`
    let sha: string; let size: number
    if (bytes) { sha = createHash('sha256').update(bytes).digest('hex'); size = bytes.length; await blobs().put('creator', blobId, bytes, 'application/gzip') }
    else {
      const h = createHash('sha256'); await new Promise<void>((ok, bad) => { const s = createReadStream(file!); s.on('data', (c) => h.update(c)); s.on('end', () => ok()); s.on('error', bad) })
      sha = h.digest('hex'); size = statSync(file!).size; await blobs().putFile('creator', blobId, file!, 'application/zip'); rmSync(file!, { force: true })
    }
    await sql.run('UPDATE creator_backup SET status = \'done\', "blobId" = ?, size = ?, sha = ?, summary = ? WHERE id = ?', blobId, size, sha, JSON.stringify(summary), id)
    await logActivity(userId, 'backup.create', kind, `${(size / 1048576).toFixed(2)} MB · ${o.by}`)
    bus.emit(userId, 'backup.done', { id, kind, size })
    await applyRetention(userId, kind)
    return { id, size, sha }
  } catch (e) {
    await sql.run('UPDATE creator_backup SET status = \'failed\', note = ? WHERE id = ?', (e as Error).message.slice(0, 300), id)
    await notify(userId, 'error', 'Backup failed', (e as Error).message)
    throw e
  }
}

/** Keeps the newest N backups of a kind when the user set a retention count. Never silent. */
async function applyRetention(userId: string, kind: string) {
  const keep = (await getSettings(userId)).backupRetention
  if (!keep) return
  const rows = await sql.all<BackupRow>('SELECT * FROM creator_backup WHERE "userId" = ? AND kind = ? AND status = \'done\' AND "removedAt" IS NULL ORDER BY "createdAt" DESC', userId, kind)
  for (const b of rows.slice(keep)) {
    if (b.blobId) await blobs().remove('creator', b.blobId)
    await sql.run('UPDATE creator_backup SET "removedAt" = ?, "removedWhy" = ?, "blobId" = NULL WHERE id = ?', now(), `Retention: keep the newest ${keep}`, b.id)
    await logActivity(userId, 'backup.retention', b.id, `Removed by your retention setting (keep ${keep}). Created ${b.createdAt}.`)
  }
  if (rows.length > keep) await notify(userId, 'info', `${rows.length - keep} old ${kind} backup(s) removed by your retention setting`, `Keeping the newest ${keep}. Change this in Backups.`)
}

async function readSnapshot(b: BackupRow) {
  const p = blobs().pathOf('creator', b.blobId!)
  const raw = p ? readFileSync(p) : Buffer.from(await (await fetch((await blobs().signed('creator', b.blobId!, 300))!)).arrayBuffer())
  const sha = createHash('sha256').update(raw).digest('hex')
  if (b.sha && sha !== b.sha) throw new Error('This backup is damaged (checksum mismatch).')
  return JSON.parse(gunzipSync(raw).toString('utf8')) as Awaited<ReturnType<typeof snapshot>>
}

/** Phone backups made by the companion are recorded here when their task finishes. */
bus.on((userId, type, data) => {
  if (type !== 'task.done' || (data.op !== 'phone.backup' && data.op !== 'phone.restore')) return
  const r = (data.result ?? {}) as { path?: string; size?: number; version?: string; avd?: string }
  if (data.op === 'phone.backup') void sql.run('INSERT INTO creator_backup (id, "userId", kind, status, size, summary, "by", note, "createdAt") VALUES (?, ?, \'phone\', \'done\', ?, ?, ?, ?, ?)',
    newId('bak'), userId, r.size ?? 0, JSON.stringify({ avd: r.avd, version: r.version }), 'task', `Stored on your computer: ${r.path ?? ''}`, now())
})

export function backupsRouter() {
  const r = Router()
  const M = can('backups.manage')

  r.get('/', can('devices.view'), async (req: CReq, res) => {
    const rows = await sql.all<BackupRow>('SELECT * FROM creator_backup WHERE "userId" = ? ORDER BY "createdAt" DESC LIMIT 500', req.creatorUser!)
    const s = await getSettings(req.creatorUser!)
    const sched = await sql.all<{ id: string; name: string; rule: string; tz: string; enabled: number; nextRunAt: string | null }>(`SELECT id, name, rule, tz, enabled, "nextRunAt" FROM creator_schedule WHERE "userId" = ? AND target LIKE '%"backup"%'`, req.creatorUser!)
    res.json({ items: rows.map(pub), retention: s.backupRetention, schedules: sched.map((x) => ({ ...x, rule: toJson(x.rule, {}), enabled: Boolean(x.enabled) })) })
  })

  r.post('/', M, async (req: CReq, res) => {
    const what = req.body?.what === 'media' ? 'media' : 'workspace'
    try { const b = await runBackup(req.creatorUser!, { what, by: req.cw!.actor === req.cw!.owner ? 'you' : `member ${req.cw!.actor.slice(0, 8)}` }); res.status(201).json(b) }
    catch (e) { res.status(500).json({ error: (e as Error).message }) }
  })

  r.post('/phone', M, async (req: CReq, res) => {
    const phone = await sql.get<{ name: string; data: string }>(`SELECT name, data FROM creator_item WHERE id = ? AND "userId" = ? AND kind = 'phone' AND "deletedAt" IS NULL`, String(req.body?.phoneId ?? ''), req.creatorUser!)
    if (!phone) return void res.status(404).json({ error: 'Choose a phone.' })
    const d = toJson<{ avd?: string; computerId?: string }>(phone.data, {})
    if (!d.avd || !d.computerId) return void res.status(400).json({ error: 'Only virtual phones made by Creator can be backed up this way.' })
    const restore = req.body?.restore === true
    if (restore && req.body?.confirm !== 'RESTORE') return void res.status(400).json({ error: 'Confirm with "RESTORE": the phone’s current data is replaced by the backup.' })
    const id = await enqueueJob(req.creatorUser!, { title: `${restore ? 'Restore' : 'Back up'} ${phone.name}`, op: restore ? 'phone.restore' : 'phone.backup', args: { avd: d.avd, version: req.body?.version }, computerId: d.computerId, heavy: true, createdBy: req.cw!.actor, maxAttempts: 1 })
    res.status(202).json({ taskId: id })
  })

  r.post('/retention', M, async (req: CReq, res) => {
    const keep = Math.max(0, Math.min(1000, Math.round(Number(req.body?.keep) || 0)))
    const { saveSettings } = await import('./creator-core.ts')
    await saveSettings(req.creatorUser!, { backupRetention: keep })
    await logActivity(req.creatorUser!, 'backup.retention.set', keep ? `keep ${keep}` : 'keep all')
    res.json({ ok: true, keep })
  })

  r.post('/:id/verify', M, async (req: CReq, res) => {
    const b = await sql.get<BackupRow>('SELECT * FROM creator_backup WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (!b || !b.blobId) return void res.status(404).json({ error: 'Not found.' })
    let ok = false; let note = ''
    try {
      if (b.kind === 'workspace') { const s = await readSnapshot(b); ok = s.format === 'desknoty-creator-backup'; note = `${s.items.length} items, ${s.media.length} media entries` }
      else { const p = blobs().pathOf('creator', b.blobId); const h = createHash('sha256'); await new Promise<void>((y, n) => { const s = createReadStream(p!); s.on('data', (c) => h.update(c)); s.on('end', () => y()); s.on('error', n) }); ok = h.digest('hex') === b.sha; note = ok ? 'Checksum matches.' : 'Checksum mismatch.' }
    } catch (e) { note = (e as Error).message }
    await sql.run('UPDATE creator_backup SET "verifiedAt" = ?, "verifyOk" = ? WHERE id = ?', now(), ok ? 1 : 0, b.id)
    res.json({ ok, note })
  })

  r.get('/:id/download', M, async (req: CReq, res) => {
    const b = await sql.get<BackupRow>('SELECT * FROM creator_backup WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (!b || !b.blobId) return void res.status(404).json({ error: 'Not found.' })
    await blobs().send('creator', b.blobId, res, { fileName: `desknoty-${b.kind}-${b.createdAt.slice(0, 10)}.${b.kind === 'workspace' ? 'json.gz' : 'zip'}`, type: 'application/octet-stream', cache: 'private, no-store' })
  })

  /**
   * Restore a workspace backup. "missing" (default) only brings back things that
   * were deleted or are gone; "overwrite" also rolls changed items back and must
   * be confirmed. Nothing created after the backup is ever removed.
   */
  r.post('/:id/restore', M, async (req: CReq, res) => {
    const u = req.creatorUser!
    const b = await sql.get<BackupRow>('SELECT * FROM creator_backup WHERE id = ? AND "userId" = ? AND kind = \'workspace\'', String(req.params.id), u)
    if (!b || !b.blobId) return void res.status(404).json({ error: 'Not found.' })
    const mode = req.body?.mode === 'overwrite' ? 'overwrite' : 'missing'
    if (mode === 'overwrite' && req.body?.confirm !== 'RESTORE') return void res.status(400).json({ error: 'Confirm with "RESTORE" to roll changed items back.' })
    let snap
    try { snap = await readSnapshot(b) } catch (e) { return void res.status(422).json({ error: (e as Error).message }) }
    // Safety net: back up the current state first, so a restore can itself be undone.
    const before = await runBackup(u, { what: 'workspace', by: `before restoring ${b.id}` })
    const counts = { added: 0, undeleted: 0, overwritten: 0, mediaSkipped: 0 }
    for (const it of snap.items as Record<string, string | null>[]) {
      const cur = await sql.get<{ data: string; name: string; deletedAt: string | null }>('SELECT data, name, "deletedAt" FROM creator_item WHERE id = ? AND "userId" = ?', it.id, u)
      if (!cur) { await sql.run('INSERT INTO creator_item (id, "userId", kind, "projectId", name, data, "createdAt", "updatedAt", "deletedAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', it.id, u, it.kind, it.projectId, it.name, it.data, it.createdAt, now(), it.deletedAt); counts.added++ }
      else if (cur.deletedAt && !it.deletedAt) { await sql.run('UPDATE creator_item SET "deletedAt" = NULL, data = ?, name = ?, "updatedAt" = ? WHERE id = ? AND "userId" = ?', it.data, it.name, now(), it.id, u); counts.undeleted++ }
      else if (mode === 'overwrite' && (cur.data !== it.data || cur.name !== it.name)) { await sql.run('UPDATE creator_item SET data = ?, name = ?, "updatedAt" = ? WHERE id = ? AND "userId" = ?', it.data, it.name, now(), it.id, u); counts.overwritten++ }
    }
    for (const s of snap.schedules as Record<string, string | number>[]) {
      if (await sql.get('SELECT 1 AS x FROM creator_schedule WHERE id = ? AND "userId" = ?', s.id, u)) continue
      await sql.run('INSERT INTO creator_schedule (id, "userId", name, target, rule, tz, priority, enabled, "nextRunAt", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?, ?)', s.id, u, s.name, s.target, s.rule, s.tz, s.priority, s.createdAt, now())
      counts.added++
    }
    for (const m of snap.media as Record<string, string | number | null>[]) {
      const cur = await sql.get<{ deletedAt: string | null }>('SELECT "deletedAt" FROM creator_media WHERE id = ? AND "userId" = ?', m.id, u)
      if (cur && !cur.deletedAt) continue
      if (!m.isFolder && (!m.blobId || !(await blobs().exists('creator', String(m.blobId))))) { counts.mediaSkipped++; continue }
      if (cur) { await sql.run('UPDATE creator_media SET "deletedAt" = NULL WHERE id = ? AND "userId" = ?', m.id, u); counts.undeleted++ }
      else { await sql.run('INSERT INTO creator_media (id, "userId", "parentId", "isFolder", name, mime, kind, size, "blobId", sha, meta, starred, "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', m.id, u, m.parentId, m.isFolder, m.name, m.mime, m.kind, m.size, m.blobId, m.sha, m.meta, m.starred, m.createdAt, now()); counts.added++ }
    }
    for (const p of snap.posts as Record<string, string | null>[]) {
      if (await sql.get('SELECT 1 AS x FROM creator_post WHERE id = ? AND "userId" = ?', p.id, u)) continue
      // Restored posts come back as drafts: nothing is re-published by a restore.
      await sql.run('INSERT INTO creator_post (id, "userId", status, title, caption, "mediaIds", targets, tz, results, "createdBy", "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', p.id, u, p.status === 'scheduled' ? 'draft' : p.status, p.title, p.caption, p.mediaIds, p.targets, p.tz, p.results, p.createdBy, p.createdAt, now())
      counts.added++
    }
    await logActivity(u, 'backup.restore', b.id, `${mode}: ${JSON.stringify(counts)} · safety backup ${before.id}`)
    res.json({ ok: true, ...counts, safetyBackup: before.id })
  })

  /** Delete a backup the user chose (confirmation required). */
  r.delete('/:id', M, async (req: CReq, res) => {
    const b = await sql.get<BackupRow>('SELECT * FROM creator_backup WHERE id = ? AND "userId" = ?', String(req.params.id), req.creatorUser!)
    if (!b) return void res.status(404).json({ error: 'Not found.' })
    if (req.body?.confirm !== 'DELETE') return void res.status(400).json({ error: 'Confirm with "DELETE".' })
    if (b.blobId) await blobs().remove('creator', b.blobId)
    await sql.run('UPDATE creator_backup SET "removedAt" = ?, "removedWhy" = ?, "blobId" = NULL WHERE id = ?', now(), 'Deleted by you', b.id)
    await logActivity(req.creatorUser!, 'backup.delete', b.id)
    res.json({ ok: true })
  })
  return r
}
