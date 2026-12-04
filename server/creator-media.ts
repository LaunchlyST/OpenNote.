/**
 * Creator Media Library: private per-workspace storage for images, video and
 * audio, with folders, a recycle bin, bulk actions, zip import/export and
 * jobs (conversion, compression, transfer to phones) run by the desktop
 * companion with FFmpeg.
 *
 * Files live in the private `creator` blob store (disk locally, a private
 * Supabase Storage bucket when hosted). Every id comes from the server and
 * every query is scoped by the workspace owner.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, createWriteStream, mkdirSync, readFileSync, rmSync, statSync, statfsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Router } from 'express'
import type { Request, Response } from 'express'
import { Zip, ZipPassThrough, unzipSync } from 'fflate'
import { makeBlobs, usingSupabaseStorage } from './blobs.ts'
import type { Blobs } from './blobs.ts'
import { sql } from './db.ts'
import { bus, can, cleanText, getSettings, limit, newId, now, sha256, toJson } from './creator-core.ts'
import type { CReq } from './creator-core.ts'
import { logActivity } from './creator.ts'
import { enqueueJob } from './creator-tasks.ts'

let store: Blobs | null = null
export const blobs = () => (store ??= makeBlobs({ creator: resolve(process.env.CREATOR_MEDIA_DIR ?? 'data/creator-media') }))
const STAGE = join(tmpdir(), 'desknoty-creator-upload')
export const MAX_UPLOAD = Number(process.env.CREATOR_MAX_UPLOAD_MB || (usingSupabaseStorage ? 50 : 4096)) * 1024 * 1024

export async function ensureMediaTables() {
  await sql.exec(`
    CREATE TABLE IF NOT EXISTS creator_media (
      id TEXT PRIMARY KEY,
      "userId" TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
      "parentId" TEXT,
      "isFolder" INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL,
      mime TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT '',
      size INTEGER NOT NULL DEFAULT 0,
      "blobId" TEXT,
      "thumbId" TEXT,
      sha TEXT,
      meta TEXT NOT NULL DEFAULT '{}',
      starred INTEGER NOT NULL DEFAULT 0,
      "createdAt" TEXT NOT NULL,
      "updatedAt" TEXT NOT NULL,
      "deletedAt" TEXT
    );
    CREATE INDEX IF NOT EXISTS creator_media_owner ON creator_media ("userId", "parentId");
  `)
}

/* ---------------- file type checks (by content, never by name) ---------------- */

export function sniff(b: Buffer): { mime: string; kind: 'image' | 'video' | 'audio'; ext: string } | null {
  const hex = b.subarray(0, 4).toString('hex')
  const ascii = (a: number, z: number) => b.subarray(a, z).toString('latin1')
  if (hex === '89504e47') return { mime: 'image/png', kind: 'image', ext: 'png' }
  if (hex.startsWith('ffd8ff')) return { mime: 'image/jpeg', kind: 'image', ext: 'jpg' }
  if (ascii(0, 4) === 'GIF8') return { mime: 'image/gif', kind: 'image', ext: 'gif' }
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { mime: 'image/webp', kind: 'image', ext: 'webp' }
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return { mime: 'audio/wav', kind: 'audio', ext: 'wav' }
  if (ascii(0, 4) === 'RIFF' && ascii(8, 11) === 'AVI') return { mime: 'video/x-msvideo', kind: 'video', ext: 'avi' }
  if (ascii(4, 8) === 'ftyp') {
    const brand = ascii(8, 12)
    if (/^(avif|avis)/.test(brand)) return { mime: 'image/avif', kind: 'image', ext: 'avif' }
    if (/^(heic|heix|mif1|msf1)/.test(brand)) return { mime: 'image/heic', kind: 'image', ext: 'heic' }
    if (brand === 'M4A ' || brand === 'M4B ') return { mime: 'audio/mp4', kind: 'audio', ext: 'm4a' }
    if (brand === 'qt  ') return { mime: 'video/quicktime', kind: 'video', ext: 'mov' }
    return { mime: 'video/mp4', kind: 'video', ext: 'mp4' }
  }
  if (hex === '1a45dfa3') return b.subarray(0, 64).includes('webm') ? { mime: 'video/webm', kind: 'video', ext: 'webm' } : { mime: 'video/x-matroska', kind: 'video', ext: 'mkv' }
  if (ascii(0, 4) === 'OggS') return { mime: 'audio/ogg', kind: 'audio', ext: 'ogg' }
  if (ascii(0, 4) === 'fLaC') return { mime: 'audio/flac', kind: 'audio', ext: 'flac' }
  if (ascii(0, 3) === 'ID3' || (b[0] === 0xff && (b[1] & 0xe6) === 0xe2)) return { mime: 'audio/mpeg', kind: 'audio', ext: 'mp3' }
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return { mime: 'audio/aac', kind: 'audio', ext: 'aac' }
  return null
}
// oxlint-disable-next-line no-control-regex -- strips control characters from file names
const cleanFileName = (n: string) => n.replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160) || 'file'

/* ---------------- rows ---------------- */

interface Row { id: string; parentId: string | null; isFolder: number; name: string; mime: string; kind: string; size: number; blobId: string | null; thumbId: string | null; sha: string | null; meta: string; starred: number; createdAt: string; updatedAt: string; deletedAt: string | null }
const COLS = 'id, "parentId", "isFolder", name, mime, kind, size, "blobId", "thumbId", sha, meta, starred, "createdAt", "updatedAt", "deletedAt"'
export const pub = (r: Row) => ({
  id: r.id, parentId: r.parentId, isFolder: Boolean(r.isFolder), name: r.name, mime: r.mime, kind: r.isFolder ? 'folder' : r.kind, size: r.size,
  meta: toJson(r.meta, {}), starred: Boolean(r.starred), hasThumb: Boolean(r.thumbId || r.kind === 'image'), createdAt: r.createdAt, updatedAt: r.updatedAt, deletedAt: r.deletedAt,
})
export const getMedia = (userId: string, id: string, inBin = false) =>
  sql.get<Row>(`SELECT ${COLS} FROM creator_media WHERE id = ? AND "userId" = ? AND "deletedAt" IS ${inBin ? 'NOT ' : ''}NULL`, id, userId)
async function folderOk(userId: string, id: string | null) {
  if (!id) return true
  const f = await getMedia(userId, id)
  return Boolean(f && f.isFolder)
}
/** All descendants of a folder (ids), including those in the bin when asked. */
async function descendants(userId: string, id: string, withBin = false): Promise<Row[]> {
  const out: Row[] = []
  let level = [id]
  for (let depth = 0; level.length && depth < 50; depth++) {
    const kids: Row[] = []
    for (const p of level) kids.push(...(await sql.all<Row>(`SELECT ${COLS} FROM creator_media WHERE "userId" = ? AND "parentId" = ?${withBin ? '' : ' AND "deletedAt" IS NULL'}`, userId, p)))
    out.push(...kids)
    level = kids.filter((k) => k.isFolder).map((k) => k.id)
  }
  return out
}
async function uniqueName(userId: string, parentId: string | null, name: string) {
  const taken = new Set((await sql.all<{ name: string }>(`SELECT name FROM creator_media WHERE "userId" = ? AND "deletedAt" IS NULL AND ${parentId ? '"parentId" = ?' : '"parentId" IS NULL'}`, ...(parentId ? [userId, parentId] : [userId]))).map((r) => r.name.toLowerCase()))
  if (!taken.has(name.toLowerCase())) return name
  const dot = name.lastIndexOf('.')
  const [base, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, '']
  for (let i = 2; i < 10_000; i++) { const n = `${base} (${i})${ext}`; if (!taken.has(n.toLowerCase())) return n }
  return `${base} ${randomUUID().slice(0, 6)}${ext}`
}

/* ---------------- saving a file ---------------- */

/** Streams a request body to a staging file, enforcing the size limit, and returns its path, size and hash. */
async function stage(req: Request, max = MAX_UPLOAD): Promise<{ path: string; size: number; sha: string; head: Buffer }> {
  mkdirSync(STAGE, { recursive: true })
  const path = join(STAGE, randomUUID())
  const out = createWriteStream(path)
  const h = createHash('sha256')
  let size = 0
  let head = Buffer.alloc(0)
  try {
    await new Promise<void>((done, fail) => {
      req.on('data', (c: Buffer) => {
        size += c.length
        if (size > max) { req.unpipe(); req.destroy(); fail(Object.assign(new Error(`Files can be up to ${Math.round(max / 1048576)} MB here.`), { status: 413 })); return }
        if (head.length < 64) head = Buffer.concat([head, c.subarray(0, 64)])
        h.update(c)
        if (!out.write(c)) { req.pause(); out.once('drain', () => req.resume()) }
      })
      req.on('end', () => out.end(() => done()))
      req.on('error', fail)
    })
  } catch (e) { out.destroy(); rmSync(path, { force: true }); throw e }
  return { path, size, sha: h.digest('hex'), head }
}

export async function saveFile(userId: string, o: { path: string; size: number; sha: string; head: Buffer; name: string; parentId: string | null; meta?: Record<string, unknown>; by?: string }) {
  const t = sniff(o.head)
  if (!t) throw Object.assign(new Error('Only images, video and audio can be added to the Media Library.'), { status: 415 })
  if (o.size === 0) throw Object.assign(new Error('That file is empty.'), { status: 400 })
  let name = cleanFileName(o.name)
  if (!/\.[a-z0-9]{2,5}$/i.test(name)) name = `${name}.${t.ext}`
  name = await uniqueName(userId, o.parentId, name)
  const id = newId('med')
  const blobId = `${userId}/${id}`
  await blobs().putFile('creator', blobId, o.path, t.mime)
  const ts = now()
  await sql.run(`INSERT INTO creator_media (id, "userId", "parentId", "isFolder", name, mime, kind, size, "blobId", sha, meta, "createdAt", "updatedAt") VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id, userId, o.parentId, name, t.mime, t.kind, o.size, blobId, o.sha, JSON.stringify(o.meta ?? {}), ts, ts)
  const row = (await getMedia(userId, id))!
  bus.emit(userId, 'media', { action: 'added', id, parentId: o.parentId, name })
  bus.emit(userId, 'media.uploaded', { id, name, kind: t.kind, parentId: o.parentId })
  await logActivity(userId, 'media.upload', name, `${(o.size / 1048576).toFixed(1)} MB${o.by ?? ''}`)
  return pub(row)
}

/** Shared upload handler (browser and companion). Headers: X-File-Name (URI-encoded), X-Folder-Id. */
export async function handleUpload(req: Request, res: Response, userId: string, by = '') {
  const parentId = (req.headers['x-folder-id'] as string) || null
  if (!(await folderOk(userId, parentId))) return void res.status(400).json({ error: 'That folder does not exist.' })
  const name = decodeURIComponent(String(req.headers['x-file-name'] ?? 'file'))
  let meta: Record<string, unknown> = {}
  try { meta = JSON.parse(decodeURIComponent(String(req.headers['x-media-meta'] ?? '%7B%7D'))) } catch { /* optional */ }
  let staged
  try { staged = await stage(req) } catch (e) { return void res.status((e as { status?: number }).status ?? 400).json({ error: (e as Error).message }) }
  try {
    const item = await saveFile(userId, { ...staged, name, parentId, meta: pickMeta(meta), by })
    res.status(201).json({ item })
  } catch (e) {
    const status = (e as { status?: number }).status
    if (!status) console.error('[creator] media save failed:', e)
    res.status(status ?? 500).json({ error: status ? (e as Error).message : 'Could not save that file on the server. Please try again.' })
  } finally { rmSync(staged.path, { force: true }) }
}
const pickMeta = (m: Record<string, unknown>) => {
  const o: Record<string, unknown> = {}
  for (const k of ['width', 'height', 'duration', 'fps', 'codec', 'audio', 'source', 'from']) if (typeof m[k] === 'number' || typeof m[k] === 'string' || typeof m[k] === 'boolean') o[k] = typeof m[k] === 'string' ? String(m[k]).slice(0, 120) : m[k]
  return o
}

/** Range-aware streaming of a stored file (inline, private, never cached publicly). */
export async function streamFile(req: Request, res: Response, row: Row, thumb = false) {
  const blobId = thumb ? (row.thumbId ?? (row.kind === 'image' ? row.blobId : null)) : row.blobId
  if (!blobId) return void res.status(404).json({ error: 'No preview.' })
  const type = thumb && row.thumbId ? 'image/jpeg' : row.mime
  const path = blobs().pathOf('creator', blobId)
  if (!path) {
    const url = await blobs().signed('creator', blobId, 600, req.query.download ? row.name : undefined)
    return url ? void res.redirect(302, url) : void res.status(404).json({ error: 'This file is no longer available.' })
  }
  const size = statSync(path).size
  res.set({ 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'private, max-age=300', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; media-src 'self'; img-src 'self'" })
  if (req.query.download) res.set('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(row.name)}`)
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''))
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : size - Number(m[2])
    let end = m[1] && m[2] ? Number(m[2]) : size - 1
    start = Math.max(0, start); end = Math.min(end, size - 1)
    if (start > end) return void res.status(416).set('Content-Range', `bytes */${size}`).end()
    res.status(206).set({ 'Content-Range': `bytes ${start}-${end}/${size}`, 'Content-Length': String(end - start + 1) })
    return void createReadStream(path, { start, end }).pipe(res)
  }
  res.set('Content-Length', String(size))
  createReadStream(path).pipe(res)
}

async function purge(userId: string, rows: Row[]) {
  for (const r of rows) {
    if (r.blobId) {
      // The same stored bytes may be shared by duplicates: only remove the blob when no other row points at it.
      const others = await sql.get<{ n: number }>('SELECT COUNT(*) AS n FROM creator_media WHERE "blobId" = ? AND id <> ?', r.blobId, r.id)
      if (!Number(others?.n)) await blobs().remove('creator', r.blobId)
    }
    if (r.thumbId) await blobs().remove('creator', r.thumbId)
    await sql.run('DELETE FROM creator_media WHERE id = ? AND "userId" = ?', r.id, userId)
  }
}

async function copyTree(userId: string, row: Row, parentId: string | null, nameOverride?: string): Promise<string> {
  const id = newId('med'); const t = now()
  const name = nameOverride ?? (await uniqueName(userId, parentId, row.name))
  // Duplicates share the stored bytes (copy-on-write style); deleting one never removes the other's data.
  await sql.run(`INSERT INTO creator_media (id, "userId", "parentId", "isFolder", name, mime, kind, size, "blobId", "thumbId", sha, meta, starred, "createdAt", "updatedAt") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
    id, userId, parentId, row.isFolder, name, row.mime, row.kind, row.size, row.blobId, null, row.sha, row.meta, t, t)
  if (row.thumbId) {
    const p = blobs().pathOf('creator', row.thumbId)
    if (p) { const thumbId = `${userId}/${id}.thumb`; await blobs().putFile('creator', thumbId, p, 'image/jpeg'); await sql.run('UPDATE creator_media SET "thumbId" = ? WHERE id = ?', thumbId, id) }
  }
  if (row.isFolder) for (const k of await sql.all<Row>(`SELECT ${COLS} FROM creator_media WHERE "userId" = ? AND "parentId" = ? AND "deletedAt" IS NULL`, userId, row.id)) await copyTree(userId, k, id, k.name)
  return id
}

/** Conversion presets the companion knows (see companion/media.mjs). */
export const PRESETS: Record<string, { label: string; for: string[] }> = {
  'mp4-h264': { label: 'MP4 (H.264 + AAC)', for: ['video'] },
  'mp4-compress': { label: 'Compress video (smaller MP4)', for: ['video'] },
  webm: { label: 'WebM (VP9 + Opus)', for: ['video'] },
  gif: { label: 'Animated GIF (first 10 s)', for: ['video'] },
  mp3: { label: 'MP3 audio', for: ['video', 'audio'] },
  aac: { label: 'AAC (.m4a) audio', for: ['video', 'audio'] },
  wav: { label: 'WAV audio', for: ['video', 'audio'] },
  jpg: { label: 'JPEG image', for: ['image'] },
  png: { label: 'PNG image', for: ['image'] },
  webp: { label: 'WebP image', for: ['image'] },
  'image-compress': { label: 'Compress image', for: ['image'] },
  'resize-916': { label: 'Resize to 9:16 (1080×1920, TikTok / Reels / Shorts)', for: ['video', 'image'] },
  'resize-11': { label: 'Resize to 1:1 (1080×1080)', for: ['video', 'image'] },
  'resize-169': { label: 'Resize to 16:9 (1920×1080)', for: ['video', 'image'] },
  thumbnail: { label: 'Make a thumbnail (JPEG)', for: ['video'] },
}

/* ---------------- browser routes ---------------- */

export function mediaRouter() {
  const r = Router()
  const V = can('media.view'), E = can('media.edit')

  r.get('/', V, async (req: CReq, res) => {
    const u = req.creatorUser!
    const bin = req.query.bin === '1'
    const q = typeof req.query.q === 'string' ? req.query.q.trim().toLowerCase().slice(0, 100) : ''
    const type = typeof req.query.type === 'string' ? req.query.type : ''
    const folder = typeof req.query.folder === 'string' && req.query.folder ? req.query.folder : null
    let rows: Row[]
    if (bin) rows = await sql.all<Row>(`SELECT ${COLS} FROM creator_media WHERE "userId" = ? AND "deletedAt" IS NOT NULL ORDER BY "deletedAt" DESC`, u)
    else if (q || type === 'starred' || (type && type !== 'all' && req.query.everywhere === '1')) rows = await sql.all<Row>(`SELECT ${COLS} FROM creator_media WHERE "userId" = ? AND "deletedAt" IS NULL ORDER BY "updatedAt" DESC LIMIT 5000`, u)
    else rows = await sql.all<Row>(`SELECT ${COLS} FROM creator_media WHERE "userId" = ? AND "deletedAt" IS NULL AND ${folder ? '"parentId" = ?' : '"parentId" IS NULL'}`, ...(folder ? [u, folder] : [u]))
    if (q) rows = rows.filter((x) => x.name.toLowerCase().includes(q))
    if (type === 'starred') rows = rows.filter((x) => x.starred)
    else if (type && type !== 'all') rows = rows.filter((x) => x.isFolder ? !q && req.query.everywhere !== '1' : x.kind === type)
    // In the bin, only show the top of each deleted tree.
    if (bin) { const ids = new Set(rows.map((x) => x.id)); rows = rows.filter((x) => !x.parentId || !ids.has(x.parentId)) }
    const sort = String(req.query.sort ?? 'name')
    const dir = req.query.dir === 'desc' ? -1 : 1
    const key: Record<string, (x: Row) => string | number> = { name: (x) => x.name.toLowerCase(), size: (x) => x.size, date: (x) => x.createdAt, updated: (x) => x.updatedAt, type: (x) => x.kind }
    const k = key[sort] ?? key.name
    rows.sort((a, b) => (b.isFolder - a.isFolder) || (k(a) < k(b) ? -dir : k(a) > k(b) ? dir : 0))
    res.json({ items: rows.map(pub) })
  })

  r.get('/folders', V, async (req: CReq, res) => {
    const rows = await sql.all<{ id: string; parentId: string | null; name: string }>('SELECT id, "parentId", name FROM creator_media WHERE "userId" = ? AND "isFolder" = 1 AND "deletedAt" IS NULL ORDER BY name', req.creatorUser!)
    res.json({ items: rows })
  })

  r.get('/usage', V, async (req: CReq, res) => {
    const u = req.creatorUser!
    const rows = await sql.all<{ kind: string; bin: number; n: number; bytes: number }>(
      `SELECT kind, CASE WHEN "deletedAt" IS NULL THEN 0 ELSE 1 END AS bin, COUNT(*) AS n, COALESCE(SUM(size), 0) AS bytes FROM creator_media WHERE "userId" = ? AND "isFolder" = 0 GROUP BY kind, bin`, u)
    let disk: { free: number; total: number } | null = null
    const path = blobs().pathOf('creator', '')
    if (path) try { const s = statfsSync(path); disk = { free: s.bavail * s.bsize, total: s.blocks * s.bsize } } catch { /* unknown */ }
    const settings = await getSettings(u)
    res.json({ byKind: rows.map((x) => ({ ...x, n: Number(x.n), bytes: Number(x.bytes), bin: Number(x.bin) })), disk, warnAtGB: settings.storageWarnGB, maxUploadMB: Math.round(MAX_UPLOAD / 1048576), hosted: usingSupabaseStorage })
  })

  r.get('/presets', V, (_req, res) => res.json({ presets: PRESETS }))

  r.post('/folders', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    const name = cleanText(req.body?.name, 120)
    const parentId = typeof req.body?.parentId === 'string' && req.body.parentId ? req.body.parentId : null
    if (!name) return void res.status(400).json({ error: 'Give the folder a name.' })
    if (!(await folderOk(u, parentId))) return void res.status(400).json({ error: 'That folder does not exist.' })
    const id = newId('med'); const t = now()
    const finalName = await uniqueName(u, parentId, cleanFileName(name))
    await sql.run(`INSERT INTO creator_media (id, "userId", "parentId", "isFolder", name, "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?, ?)`, id, u, parentId, finalName, t, t)
    await logActivity(u, 'media.folder', finalName)
    res.status(201).json({ item: pub((await getMedia(u, id))!) })
  })

  r.post('/upload', E, limit('media-upload', 600), (req: CReq, res) => handleUpload(req, res, req.creatorUser!))

  r.post('/:id/thumb', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    const row = await getMedia(u, String(req.params.id))
    if (!row || row.isFolder) return void res.status(404).json({ error: 'Not found.' })
    let st
    try { st = await stage(req, 3 * 1024 * 1024) } catch (e) { return void res.status(413).json({ error: (e as Error).message }) }
    try {
      const t = sniff(st.head)
      if (!t || t.kind !== 'image') return void res.status(415).json({ error: 'A thumbnail must be an image.' })
      const thumbId = `${u}/${row.id}.thumb`
      await blobs().putFile('creator', thumbId, st.path, 'image/jpeg')
      await sql.run('UPDATE creator_media SET "thumbId" = ? WHERE id = ? AND "userId" = ?', thumbId, row.id, u)
      res.json({ ok: true })
    } finally { rmSync(st.path, { force: true }) }
  })

  r.get('/:id/raw', V, async (req: CReq, res) => {
    const row = await getMedia(req.creatorUser!, String(req.params.id)) ?? await getMedia(req.creatorUser!, String(req.params.id), true)
    if (!row || row.isFolder) return void res.status(404).json({ error: 'Not found.' })
    await streamFile(req, res, row)
  })
  r.get('/:id/thumb', V, async (req: CReq, res) => {
    const row = await getMedia(req.creatorUser!, String(req.params.id)) ?? await getMedia(req.creatorUser!, String(req.params.id), true)
    if (!row || row.isFolder) return void res.status(404).json({ error: 'Not found.' })
    await streamFile(req, res, row, true)
  })

  r.patch('/:id', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    const row = await getMedia(u, String(req.params.id))
    if (!row) return void res.status(404).json({ error: 'Not found.' })
    let name = row.name; let parentId = row.parentId
    if (req.body?.parentId !== undefined) {
      const p = req.body.parentId || null
      if (!(await folderOk(u, p))) return void res.status(400).json({ error: 'That folder does not exist.' })
      if (p && row.isFolder && (p === row.id || (await descendants(u, row.id)).some((d) => d.id === p))) return void res.status(400).json({ error: 'A folder cannot go inside itself.' })
      parentId = p
    }
    if (req.body?.name !== undefined) {
      const n = cleanText(req.body.name, 160)
      if (!n) return void res.status(400).json({ error: 'Name needed.' })
      name = cleanFileName(n)
    }
    if (name !== row.name || parentId !== row.parentId) name = name.toLowerCase() === row.name.toLowerCase() && parentId === row.parentId ? name : await uniqueName(u, parentId, name)
    const meta = req.body?.meta && typeof req.body.meta === 'object' ? JSON.stringify({ ...toJson(row.meta, {}), ...pickMeta(req.body.meta) }) : row.meta
    const starred = typeof req.body?.starred === 'boolean' ? Number(req.body.starred) : row.starred
    await sql.run('UPDATE creator_media SET name = ?, "parentId" = ?, meta = ?, starred = ?, "updatedAt" = ? WHERE id = ? AND "userId" = ?', name, parentId, meta, starred, now(), row.id, u)
    if (name !== row.name) await logActivity(u, 'media.rename', `${row.name} → ${name}`)
    if (parentId !== row.parentId) await logActivity(u, 'media.move', name)
    bus.emit(u, 'media', { action: 'changed', id: row.id })
    res.json({ item: pub((await getMedia(u, row.id))!) })
  })

  r.post('/:id/duplicate', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    const row = await getMedia(u, String(req.params.id))
    if (!row) return void res.status(404).json({ error: 'Not found.' })
    const id = await copyTree(u, row, row.parentId)
    await logActivity(u, 'media.duplicate', row.name)
    res.status(201).json({ item: pub((await getMedia(u, id))!) })
  })

  const binTree = async (u: string, row: Row, t: string) => {
    await sql.run('UPDATE creator_media SET "deletedAt" = ? WHERE id = ? AND "userId" = ?', t, row.id, u)
    if (row.isFolder) for (const d of await descendants(u, row.id)) await sql.run('UPDATE creator_media SET "deletedAt" = ? WHERE id = ? AND "userId" = ?', t, d.id, u)
  }
  const restoreTree = async (u: string, row: Row) => {
    let parentId = row.parentId
    if (parentId && !(await folderOk(u, parentId))) parentId = null // parent is gone or in the bin: restore to the top
    const name = await uniqueName(u, parentId, row.name)
    await sql.run('UPDATE creator_media SET "deletedAt" = NULL, "parentId" = ?, name = ? WHERE id = ? AND "userId" = ?', parentId, name, row.id, u)
    if (row.isFolder) for (const d of await descendants(u, row.id, true)) if (d.deletedAt === row.deletedAt) await sql.run('UPDATE creator_media SET "deletedAt" = NULL WHERE id = ? AND "userId" = ?', d.id, u)
  }

  r.delete('/:id', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    const row = await getMedia(u, String(req.params.id))
    if (!row) return void res.status(404).json({ error: 'Not found.' })
    await binTree(u, row, now())
    await logActivity(u, 'media.delete', row.name, 'Moved to the recycle bin; can be restored.')
    res.json({ ok: true })
  })
  r.post('/:id/restore', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    const row = await getMedia(u, String(req.params.id), true)
    if (!row) return void res.status(404).json({ error: 'Not found.' })
    await restoreTree(u, row)
    await logActivity(u, 'media.restore', row.name)
    res.json({ ok: true })
  })

  /** Permanent deletion: only from the bin, only with explicit confirmation. */
  r.post('/bin/purge', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    if (req.body?.confirm !== 'DELETE') return void res.status(400).json({ error: 'Confirm permanent deletion by sending confirm: "DELETE".' })
    const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.filter((x: unknown) => typeof x === 'string').slice(0, 5000) : []
    const all = ids.length ? [] : await sql.all<Row>(`SELECT ${COLS} FROM creator_media WHERE "userId" = ? AND "deletedAt" IS NOT NULL`, u)
    for (const id of ids) {
      const row = await getMedia(u, id, true)
      if (row) { all.push(row); if (row.isFolder) all.push(...(await descendants(u, row.id, true))) }
    }
    await purge(u, all)
    await logActivity(u, 'media.purge', `${all.length} item(s)`, 'Permanently deleted from the recycle bin by the user.')
    res.json({ ok: true, removed: all.length })
  })

  r.post('/bulk', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.filter((x: unknown) => typeof x === 'string').slice(0, 2000) : []
    const action = String(req.body?.action ?? '')
    if (!ids.length) return void res.status(400).json({ error: 'Select something first.' })
    let done = 0; const t = now()
    if (action === 'move') {
      const p = req.body?.parentId || null
      if (!(await folderOk(u, p))) return void res.status(400).json({ error: 'That folder does not exist.' })
      for (const id of ids) {
        const row = await getMedia(u, id); if (!row) continue
        if (p && row.isFolder && (p === row.id || (await descendants(u, row.id)).some((d) => d.id === p))) continue
        await sql.run('UPDATE creator_media SET "parentId" = ?, name = ?, "updatedAt" = ? WHERE id = ? AND "userId" = ?', p, await uniqueName(u, p, row.name), t, id, u); done++
      }
    } else if (action === 'delete') {
      for (const id of ids) { const row = await getMedia(u, id); if (row) { await binTree(u, row, t); done++ } }
    } else if (action === 'restore') {
      for (const id of ids) { const row = await getMedia(u, id, true); if (row) { await restoreTree(u, row); done++ } }
    } else if (action === 'star' || action === 'unstar') {
      for (const id of ids) done += (await sql.run('UPDATE creator_media SET starred = ? WHERE id = ? AND "userId" = ?', action === 'star' ? 1 : 0, id, u)).changes
    } else if (action === 'duplicate') {
      for (const id of ids) { const row = await getMedia(u, id); if (row) { await copyTree(u, row, row.parentId); done++ } }
    } else return void res.status(400).json({ error: 'Unknown action.' })
    await logActivity(u, `media.bulk.${action}`, `${done} item(s)`)
    bus.emit(u, 'media', { action: 'bulk' })
    res.json({ ok: true, done })
  })

  /** Zip export of files and folders (stored, not recompressed: media is already compressed). */
  r.post('/export', V, async (req: CReq, res) => {
    const u = req.creatorUser!
    const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.filter((x: unknown) => typeof x === 'string').slice(0, 2000) : []
    const files: { path: string; row: Row }[] = []
    const walk = async (row: Row, prefix: string) => {
      if (!row.isFolder) return void files.push({ path: prefix + row.name, row })
      for (const k of await sql.all<Row>(`SELECT ${COLS} FROM creator_media WHERE "userId" = ? AND "parentId" = ? AND "deletedAt" IS NULL`, u, row.id)) await walk(k, `${prefix}${row.name}/`)
    }
    const roots = ids.length ? (await Promise.all(ids.map((id) => getMedia(u, id)))).filter(Boolean) as Row[]
      : await sql.all<Row>(`SELECT ${COLS} FROM creator_media WHERE "userId" = ? AND "parentId" IS NULL AND "deletedAt" IS NULL`, u)
    for (const row of roots) await walk(row, '')
    if (files.some((f) => !blobs().pathOf('creator', f.row.blobId!))) return void res.status(501).json({ error: 'Zip export runs on self-hosted storage. Hosted storage: download files one by one or use a backup.' })
    res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="desknoty-media-${now().slice(0, 10)}.zip"` })
    const zip = new Zip((err, chunk, final) => { if (err) { res.destroy(err); return } res.write(Buffer.from(chunk)); if (final) res.end() })
    for (const f of files) {
      const entry = new ZipPassThrough(f.path)
      zip.add(entry)
      await new Promise<void>((done, fail) => {
        const s = createReadStream(blobs().pathOf('creator', f.row.blobId!)!)
        s.on('data', (c) => entry.push(new Uint8Array(c as Buffer)))
        s.on('end', () => { entry.push(new Uint8Array(0), true); done() })
        s.on('error', fail)
      })
    }
    zip.end()
    await logActivity(u, 'media.export', `${files.length} file(s)`)
  })

  /** Zip import: recreates folders, keeps only images, video and audio. */
  r.post('/import', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    const parentId = (req.headers['x-folder-id'] as string) || null
    if (!(await folderOk(u, parentId))) return void res.status(400).json({ error: 'That folder does not exist.' })
    let st
    try { st = await stage(req, Math.min(MAX_UPLOAD, 1024 * 1024 * 1024)) } catch (e) { return void res.status(413).json({ error: (e as Error).message }) }
    let added = 0; let skipped = 0
    try {
      if (st.head.subarray(0, 2).toString('latin1') !== 'PK') return void res.status(415).json({ error: 'That is not a zip file.' })
      const entries = unzipSync(new Uint8Array(readFileSync(st.path)), { filter: (f) => !f.name.endsWith('/') && !f.name.includes('__MACOSX') && f.originalSize < MAX_UPLOAD })
      const folderIds = new Map<string, string | null>([['', parentId]])
      const folderFor = async (dir: string): Promise<string | null> => {
        if (folderIds.has(dir)) return folderIds.get(dir)!
        const parts = dir.split('/'); const name = cleanFileName(parts.pop()!); const parent = await folderFor(parts.join('/'))
        const existing = await sql.get<{ id: string }>(`SELECT id FROM creator_media WHERE "userId" = ? AND "isFolder" = 1 AND "deletedAt" IS NULL AND name = ? AND ${parent ? '"parentId" = ?' : '"parentId" IS NULL'}`, ...(parent ? [u, name, parent] : [u, name]))
        let id = existing?.id
        if (!id) { id = newId('med'); const t = now(); await sql.run(`INSERT INTO creator_media (id, "userId", "parentId", "isFolder", name, "createdAt", "updatedAt") VALUES (?, ?, ?, 1, ?, ?, ?)`, id, u, parent, name, t, t) }
        folderIds.set(dir, id); return id
      }
      for (const [path, bytes] of Object.entries(entries)) {
        const buf = Buffer.from(bytes)
        if (!sniff(buf.subarray(0, 64)) || path.split('/').some((p) => p === '..')) { skipped++; continue }
        const parts = path.split('/').filter(Boolean); const name = parts.pop()!
        const p = await folderFor(parts.join('/'))
        mkdirSync(STAGE, { recursive: true })
        const tmp = join(STAGE, randomUUID())
        await import('node:fs/promises').then((f) => f.writeFile(tmp, buf))
        try { await saveFile(u, { path: tmp, size: buf.length, sha: sha256(buf.toString('latin1')), head: buf.subarray(0, 64), name, parentId: p }); added++ } catch { skipped++ } finally { rmSync(tmp, { force: true }) }
      }
    } catch (e) { return void res.status(400).json({ error: `Could not read that zip: ${(e as Error).message}` }) } finally { rmSync(st.path, { force: true }) }
    await logActivity(u, 'media.import', `${added} file(s)`, skipped ? `${skipped} skipped (not media)` : '')
    res.json({ ok: true, added, skipped })
  })

  /** Conversion / compression / resize: a job for the desktop companion (FFmpeg). */
  r.post('/:id/convert', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    const row = await getMedia(u, String(req.params.id))
    if (!row || row.isFolder) return void res.status(404).json({ error: 'Not found.' })
    const preset = String(req.body?.preset ?? '')
    const p = PRESETS[preset]
    if (!p || !p.for.includes(row.kind)) return void res.status(400).json({ error: 'That conversion does not fit this file.' })
    const id = await enqueueJob(u, { title: `${p.label}: ${row.name}`, op: 'media.transcode', args: { mediaId: row.id, name: row.name, kind: row.kind, preset, folderId: row.parentId, quality: req.body?.quality ?? 'balanced' }, heavy: true, createdBy: req.cw!.actor, computerId: req.body?.computerId })
    res.status(202).json({ taskId: id })
  })

  /** Renders a video editor project with FFmpeg on the customer's computer; the result lands in the Media Library. */
  r.post('/render', E, async (req: CReq, res) => {
    const u = req.creatorUser!
    const project = req.body?.project
    if (!project || typeof project !== 'object' || !Array.isArray(project.tracks)) return void res.status(400).json({ error: 'Nothing to render.' })
    if (JSON.stringify(project).length > 2_000_000) return void res.status(413).json({ error: 'This project is too large.' })
    const ids = new Set<string>()
    for (const t of project.tracks) for (const c of (Array.isArray(t?.clips) ? t.clips : [])) if (typeof c?.mediaId === 'string') ids.add(c.mediaId)
    if (!ids.size && !project.tracks.some((t: { kind?: string; clips?: unknown[] }) => t?.kind === 'text' && t.clips?.length)) return void res.status(400).json({ error: 'Add at least one clip first.' })
    for (const id of ids) { const row = await getMedia(u, id); if (!row || row.isFolder) return void res.status(400).json({ error: 'A clip uses a file that is no longer in the Media Library.' }) }
    const w = Math.round(Number(project.width)), h = Math.round(Number(project.height))
    if (!(w >= 128 && w <= 3840 && h >= 128 && h <= 3840)) return void res.status(400).json({ error: 'Pick an export size.' })
    const name = String(req.body?.name ?? 'Video').slice(0, 120)
    const id = await enqueueJob(u, { title: `Export ${name} (${w}×${h})`, op: 'media.render', args: { project, name, quality: ['small', 'balanced', 'high'].includes(req.body?.quality) ? req.body.quality : 'balanced', folderId: typeof req.body?.folderId === 'string' ? req.body.folderId : null }, heavy: true, maxAttempts: 2, createdBy: req.cw!.actor, computerId: req.body?.computerId })
    res.status(202).json({ taskId: id })
  })
  r.post('/:id/analyze', E, async (req: CReq, res) => {
    const row = await getMedia(req.creatorUser!, String(req.params.id))
    if (!row || row.isFolder || row.kind === 'image') return void res.status(404).json({ error: 'Pick a video or audio file.' })
    const mode = req.body?.mode === 'scenes' ? 'scenes' : 'silence'
    const id = await enqueueJob(req.creatorUser!, { title: `Find ${mode} in ${row.name}`, op: 'media.analyze', args: { mediaId: row.id, mode }, createdBy: req.cw!.actor, computerId: req.body?.computerId })
    res.status(202).json({ taskId: id })
  })

  /** Copies media onto phones (Download folder, then a media scan so galleries see it). */
  r.post('/transfer', can('media.view', 'devices.control'), async (req: CReq, res) => {
    const u = req.creatorUser!
    const ids: string[] = Array.isArray(req.body?.ids) ? req.body.ids.filter((x: unknown) => typeof x === 'string').slice(0, 200) : []
    const serials: string[] = Array.isArray(req.body?.serials) ? req.body.serials.filter((x: unknown) => typeof x === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(x)).slice(0, 200) : []
    const computerId = typeof req.body?.computerId === 'string' ? req.body.computerId : null
    if (!ids.length || !serials.length || !computerId) return void res.status(400).json({ error: 'Pick files, a computer and at least one phone.' })
    const files = []
    for (const id of ids) { const row = await getMedia(u, id); if (row && !row.isFolder) files.push({ id: row.id, name: row.name, kind: row.kind }) }
    if (!files.length) return void res.status(400).json({ error: 'No files selected.' })
    const tasks = []
    for (const serial of serials) tasks.push(await enqueueJob(u, { title: `Send ${files.length} file(s) to ${serial}`, op: 'media.push', args: { files, serial, dir: req.body?.dir === 'DCIM' ? 'DCIM' : 'Download' }, computerId, createdBy: req.cw!.actor }))
    res.status(202).json({ taskIds: tasks })
  })

  return r
}

/** Endpoints the companion uses for jobs (authenticated with its computer token in index.ts). */
export function companionMediaRouter(ownerOf: (req: Request) => Promise<string | null>) {
  const r = Router()
  r.get('/api/creator-companion/media/:id/raw', async (req, res) => {
    const u = await ownerOf(req); if (!u) return void res.status(401).json({ error: 'Not paired.' })
    const row = await getMedia(u, String(req.params.id))
    if (!row || row.isFolder) return void res.status(404).json({ error: 'Not found.' })
    await streamFile(req, res, row)
  })
  r.post('/api/creator-companion/media', async (req, res) => {
    const u = await ownerOf(req); if (!u) return void res.status(401).json({ error: 'Not paired.' })
    await handleUpload(req, res, u, ' · made on your computer')
  })
  r.post('/api/creator-companion/media/:id/thumb', async (req, res) => {
    const u = await ownerOf(req); if (!u) return void res.status(401).json({ error: 'Not paired.' })
    const row = await getMedia(u, String(req.params.id))
    if (!row) return void res.status(404).json({ error: 'Not found.' })
    const st = await stage(req, 3 * 1024 * 1024)
    try {
      if (sniff(st.head)?.kind !== 'image') return void res.status(415).json({ error: 'Not an image.' })
      const thumbId = `${u}/${row.id}.thumb`
      await blobs().putFile('creator', thumbId, st.path, 'image/jpeg')
      await sql.run('UPDATE creator_media SET "thumbId" = ? WHERE id = ?', thumbId, row.id)
      res.json({ ok: true })
    } finally { rmSync(st.path, { force: true }) }
  })
  return r
}
