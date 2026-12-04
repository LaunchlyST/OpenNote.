/**
 * Media jobs for Creator, run on this computer with FFmpeg:
 * conversion, compression, resizing, thumbnails, video-project rendering,
 * silence / scene detection (AI-assisted editing) and sending files to phones.
 * Files are fetched from and saved back to the user's private Media Library
 * over HTTPS with this computer's token.
 */
import { spawn, execFileSync } from 'node:child_process'
import { createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir, platform } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { buildRender } from './render.mjs'

const WORK = join(tmpdir(), 'desknoty-companion-media')
const procs = new Map() // jobId -> child process (for cancel)

export function ffmpegPath(cfg = {}) {
  const cands = [cfg.ffmpeg, process.env.FFMPEG_PATH,
    platform() === 'win32' ? join(process.env.LOCALAPPDATA ?? '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe') : null, 'ffmpeg']
  for (const c of cands) {
    if (!c) continue
    if (c === 'ffmpeg') { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); return 'ffmpeg' } catch { return null } }
    if (existsSync(c)) return c
  }
  return null
}
const probePath = (ff) => (ff === 'ffmpeg' ? 'ffprobe' : ff.replace(/ffmpeg(\.exe)?$/i, (m) => m.replace('ffmpeg', 'ffprobe')))

/** Fetching from and saving to the user's Media Library with this computer's token. */
export function makeIO(config) {
  const server = () => config().server
  const auth = () => ({ Authorization: `Bearer ${config().token}` })
  async function download(mediaId, dir, name = 'source') {
    const r = await fetch(`${server()}/api/creator-companion/media/${encodeURIComponent(mediaId)}/raw`, { headers: auth() })
    if (!r.ok) throw new Error(`Could not fetch the file (${r.status}).`)
    const path = join(dir, name)
    await pipeline(Readable.fromWeb(r.body), createWriteStream(path))
    return path
  }
  async function upload(path, name, folderId, meta = {}) {
    const r = await fetch(`${server()}/api/creator-companion/media`, {
      method: 'POST', headers: { ...auth(), 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(name), 'X-Folder-Id': folderId ?? '', 'X-Media-Meta': encodeURIComponent(JSON.stringify(meta)) },
      body: readFileSync(path),
    })
    const d = await r.json().catch(() => ({}))
    if (!r.ok) throw new Error(d.error ?? `Upload failed (${r.status}).`)
    return d.item
  }
  return { download, upload, server, auth }
}

export function mediaOps({ config, adb, serialOf }) {
  const { download, upload, server, auth } = makeIO(config)
  const ff = () => { const p = ffmpegPath(config()); if (!p) throw new Error('FFmpeg is not installed on this computer. Run the installer again (it offers FFmpeg) or install it from ffmpeg.org.'); return p }

  async function thumb(path, id, seek = 1) {
    const out = `${path}.thumb.jpg`
    try {
      await run(ff(), ['-y', '-ss', String(seek), '-i', path, '-frames:v', '1', '-vf', 'scale=480:-2', '-q:v', '4', out], {}, null)
      await fetch(`${server()}/api/creator-companion/media/${id}/thumb`, { method: 'POST', headers: { ...auth(), 'Content-Type': 'image/jpeg' }, body: readFileSync(out) })
    } catch { /* a thumbnail is optional */ }
  }

  /** Runs FFmpeg, reporting progress from -progress output against `duration`. */
  function run(bin, args, { duration = 0, jobId } = {}, progress) {
    return new Promise((resolve, reject) => {
      const p = spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'] })
      if (jobId) procs.set(jobId, p)
      let err = ''; let out = ''
      p.stdout.on('data', (d) => {
        out += d; if (out.length > 1e6) out = out.slice(-1e5)
        const m = String(d).match(/out_time_(?:us|ms)=(\d+)/g)
        if (m && duration && progress) progress(Math.min(0.99, Number(m[m.length - 1].split('=')[1]) / 1e6 / duration))
      })
      p.stderr.on('data', (d) => { err = (err + d).slice(-20000) })
      p.on('error', reject)
      p.on('exit', (code, sig) => {
        if (jobId) procs.delete(jobId)
        if (sig) return reject(new Error('Cancelled.'))
        if (code === 0) resolve({ out, err })
        else reject(new Error(err.trim().split('\n').filter((l) => !/^\s*(frame|size)=/.test(l)).slice(-2).join(' ').slice(0, 300) || `FFmpeg exited with ${code}`))
      })
    })
  }
  async function probe(path) {
    try {
      const { out } = await run(probePath(ff()), ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', path], {}, null)
      const j = JSON.parse(out)
      const v = j.streams?.find((s) => s.codec_type === 'video'); const a = j.streams?.find((s) => s.codec_type === 'audio')
      return { duration: Number(j.format?.duration) || 0, width: v?.width ?? 0, height: v?.height ?? 0, hasAudio: Boolean(a), hasVideo: Boolean(v) }
    } catch { return { duration: 0, width: 0, height: 0, hasAudio: false, hasVideo: true } }
  }
  const job = () => { const d = join(WORK, Math.random().toString(36).slice(2)); mkdirSync(d, { recursive: true }); return d }
  const base = (n) => String(n ?? 'file').replace(/\.[^.]+$/, '')

  const H264 = ['-c:v', 'libx264', '-preset', 'veryfast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart']
  const blurFill = (w, h) => `split[a][b];[a]scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h},boxblur=20:2[bg];[b]scale=${w}:${h}:force_original_aspect_ratio=decrease[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1`
  const PRESET = {
    'mp4-h264': (k, q) => ({ ext: 'mp4', args: [...H264, '-crf', q === 'small' ? '26' : q === 'high' ? '19' : '22', '-c:a', 'aac', '-b:a', '160k'] }),
    'mp4-compress': (_k, q) => ({ ext: 'mp4', args: ['-vf', "scale=-2:'min(ih,1080)'", ...H264, '-crf', q === 'small' ? '31' : '28', '-c:a', 'aac', '-b:a', '96k'] }),
    webm: () => ({ ext: 'webm', args: ['-c:v', 'libvpx-vp9', '-b:v', '0', '-crf', '33', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4', '-c:a', 'libopus', '-b:a', '128k'] }),
    gif: () => ({ ext: 'gif', args: ['-t', '10', '-vf', 'fps=12,scale=480:-2:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse', '-an'] }),
    mp3: () => ({ ext: 'mp3', args: ['-vn', '-c:a', 'libmp3lame', '-q:a', '2'] }),
    aac: () => ({ ext: 'm4a', args: ['-vn', '-c:a', 'aac', '-b:a', '192k'] }),
    wav: () => ({ ext: 'wav', args: ['-vn', '-c:a', 'pcm_s16le'] }),
    jpg: () => ({ ext: 'jpg', args: ['-frames:v', '1', '-q:v', '3'] }),
    png: () => ({ ext: 'png', args: ['-frames:v', '1'] }),
    webp: () => ({ ext: 'webp', args: ['-frames:v', '1', '-c:v', 'libwebp', '-quality', '82'] }),
    'image-compress': () => ({ ext: 'jpg', args: ['-frames:v', '1', '-vf', "scale='min(iw,2048)':-2", '-q:v', '6'] }),
    'resize-916': (k) => k === 'image' ? { ext: 'jpg', args: ['-frames:v', '1', '-filter_complex', blurFill(1080, 1920), '-q:v', '3'] } : { ext: 'mp4', args: ['-filter_complex', blurFill(1080, 1920), ...H264, '-crf', '21', '-c:a', 'aac', '-b:a', '160k'] },
    'resize-11': (k) => k === 'image' ? { ext: 'jpg', args: ['-frames:v', '1', '-filter_complex', blurFill(1080, 1080), '-q:v', '3'] } : { ext: 'mp4', args: ['-filter_complex', blurFill(1080, 1080), ...H264, '-crf', '21', '-c:a', 'aac', '-b:a', '160k'] },
    'resize-169': (k) => k === 'image' ? { ext: 'jpg', args: ['-frames:v', '1', '-filter_complex', blurFill(1920, 1080), '-q:v', '3'] } : { ext: 'mp4', args: ['-filter_complex', blurFill(1920, 1080), ...H264, '-crf', '21', '-c:a', 'aac', '-b:a', '160k'] },
    thumbnail: () => ({ ext: 'jpg', args: ['-frames:v', '1', '-vf', 'scale=1280:-2', '-q:v', '3'], seek: true }),
  }
  const LABEL = { 'mp4-compress': 'compressed', 'resize-916': '9x16', 'resize-11': '1x1', 'resize-169': '16x9', thumbnail: 'thumbnail', 'image-compress': 'compressed' }

  return {
    'media.tools': async () => ({ ffmpeg: Boolean(ffmpegPath(config())), path: ffmpegPath(config()) }),

    'media.transcode': async (a, _body, ctx) => {
      const p = PRESET[a.preset]; if (!p) throw new Error('Unknown conversion.')
      const dir = job()
      try {
        ctx.progress(0.02, 'Downloading')
        const src = await download(String(a.mediaId), dir)
        const info = await probe(src)
        const spec = p(a.kind, a.quality)
        const name = `${base(a.name)} (${LABEL[a.preset] ?? a.preset}).${spec.ext}`
        const out = join(dir, `out.${spec.ext}`)
        const pre = spec.seek ? ['-ss', String(Math.max(0, info.duration * 0.1).toFixed(2))] : []
        ctx.progress(0.05, 'Converting')
        await run(ff(), ['-y', '-hide_banner', '-nostdin', ...pre, '-i', src, ...spec.args, '-progress', 'pipe:1', out], { duration: info.duration, jobId: a.jobId }, (x) => ctx.progress(0.05 + x * 0.85, 'Converting'))
        ctx.progress(0.92, 'Saving to Media Library')
        const o = await probe(out)
        const item = await upload(out, name, a.folderId ?? null, { width: o.width, height: o.height, duration: o.duration, from: String(a.mediaId) })
        if (o.duration > 0 && o.hasVideo && spec.ext !== 'gif') await thumb(out, item.id, Math.min(1, o.duration / 3))
        return { mediaId: item.id, name: item.name, size: statSync(out).size }
      } finally { rmSync(dir, { recursive: true, force: true }) }
    },

    'media.render': async (a, _body, ctx) => {
      const dir = job()
      try {
        const project = a.project ?? {}
        const ids = new Set()
        for (const t of project.tracks ?? []) for (const c of t.clips ?? []) if (c.mediaId) ids.add(c.mediaId)
        const src = {}
        let i = 0
        for (const id of ids) {
          ctx.progress(0.02 + (0.18 * i++) / Math.max(1, ids.size), `Downloading media ${i}/${ids.size}`)
          const path = await download(id, dir, `m${i}`)
          src[id] = { path, ...(await probe(path)) }
        }
        const out = join(dir, 'render.mp4')
        const { args, duration, width, height } = buildRender(project, src, out, { assPath: join(dir, 'subs.ass'), quality: a.quality, fontFile: config().fontFile })
        ctx.progress(0.2, 'Rendering')
        await run(ff(), args, { duration, jobId: a.jobId }, (x) => ctx.progress(0.2 + x * 0.72, `Rendering ${Math.round(x * 100)}%`))
        ctx.progress(0.94, 'Saving to Media Library')
        const item = await upload(out, `${base(a.name || 'Video')}.mp4`, a.folderId ?? null, { width, height, duration, source: 'editor' })
        await thumb(out, item.id, Math.min(1, duration / 3))
        return { mediaId: item.id, name: item.name, size: statSync(out).size, duration }
      } finally { rmSync(dir, { recursive: true, force: true }) }
    },

    /** AI-assisted editing helpers: where the sound is silent, and where scenes change. */
    'media.analyze': async (a, _body, ctx) => {
      const dir = job()
      try {
        ctx.progress(0.05, 'Downloading')
        const src = await download(String(a.mediaId), dir)
        const info = await probe(src)
        ctx.progress(0.2, 'Analysing')
        if (a.what === 'scenes') {
          const { err } = await run(ff(), ['-hide_banner', '-nostdin', '-i', src, '-vf', `select='gt(scene,${Math.min(0.9, Math.max(0.1, Number(a.threshold) || 0.35))})',showinfo`, '-an', '-f', 'null', '-'], { jobId: a.jobId }, null)
          const cuts = [...err.matchAll(/pts_time:([\d.]+)/g)].map((m) => Number(m[1]))
          return { duration: info.duration, scenes: cuts }
        }
        const noise = Math.min(-10, Math.max(-70, Number(a.noise) || -35))
        const { err } = await run(ff(), ['-hide_banner', '-nostdin', '-i', src, '-af', `silencedetect=noise=${noise}dB:d=${Math.max(0.2, Number(a.min) || 0.6)}`, '-vn', '-f', 'null', '-'], { jobId: a.jobId }, null)
        const starts = [...err.matchAll(/silence_start: ([\d.]+)/g)].map((m) => Number(m[1]))
        const ends = [...err.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1]))
        return { duration: info.duration, silences: starts.map((s, k) => ({ start: s, end: ends[k] ?? info.duration })) }
      } finally { rmSync(dir, { recursive: true, force: true }) }
    },

    'media.push': async (a, _body, ctx) => {
      const serial = serialOf(a)
      const files = Array.isArray(a.files) ? a.files.slice(0, 200) : []
      const dirName = a.dir === 'DCIM' ? 'DCIM/Desknoty' : 'Download'
      const dir = job(); const done = []
      try {
        for (const [k, f] of files.entries()) {
          ctx.progress(k / files.length, `Sending ${f.name}`)
          const local = await download(String(f.id), dir, `f${k}`)
          const safe = String(f.name).replace(/[^\w.\- ()]/g, '_').slice(0, 120)
          const remote = `/sdcard/${dirName}/${safe}`
          await adb(serial, 'shell', 'mkdir', '-p', `/sdcard/${dirName}`)
          await adb(serial, 'push', local, remote)
          // Ask the phone to index it so it shows in the gallery / music apps.
          await adb(serial, 'shell', 'am', 'broadcast', '-a', 'android.intent.action.MEDIA_SCANNER_SCAN_FILE', '-d', `file://${remote.replace(/ /g, '%20')}`).catch(() => {})
          done.push(remote)
        }
        return { sent: done.length, paths: done }
      } finally { rmSync(dir, { recursive: true, force: true }) }
    },

    'job.cancel': async (a) => { const p = procs.get(String(a.jobId)); if (p) p.kill('SIGKILL'); return { cancelled: Boolean(p) } },
  }
}
