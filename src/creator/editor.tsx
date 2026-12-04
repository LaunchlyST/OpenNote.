/**
 * Video Editor. Projects are saved automatically; the preview plays in the browser
 * (real-time canvas compositing of the actual media), and Export renders the same
 * project with FFmpeg on the customer's computer (companion `media.render`), so the
 * final file is full quality at 720p, 1080p or 4K.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Play, Pause, Scissors, Trash2, Undo2, Redo2, Plus, Type, Music, Film, Download, Captions, Wand2, Image as ImageIcon, Copy, Pencil, ArrowLeft, SkipBack, Camera } from 'lucide-react'
import { api, fmtDur, mediaUrl, uploadFile, useAutosave, useItems } from './api'
import type { Item } from './api'
import { Dialog, Empty, confirmAction } from './screens'
import { MediaPicker } from './media'
import type { MediaItem } from './media'

type Filters = { brightness?: number; contrast?: number; saturation?: number; hue?: number; temperature?: number; grayscale?: boolean; sepia?: boolean; blur?: number; vignette?: boolean; sharpen?: boolean }
type KF = { t: number; v: number }[]
export interface Clip {
  id: string; mediaId?: string; name?: string; kind?: 'video' | 'image' | 'audio'
  start?: number; in?: number; out?: number; duration?: number; speed?: number; reverse?: boolean; srcDuration?: number
  crop?: { x: number; y: number; w: number; h: number }; fit?: 'cover' | 'contain'; rotate?: number; flip?: boolean
  filters?: Filters; fadeIn?: number; fadeOut?: number; audioFadeIn?: number; audioFadeOut?: number; volume?: number
  transition?: { type: string; duration: number }
  scale?: number; x?: number; y?: number; opacity?: number; rotation?: number; keyframes?: { x?: KF; y?: KF }
  text?: string; size?: number; color?: string; background?: string; stroke?: boolean; shadow?: boolean; animation?: string
}
export interface Track { kind: 'video' | 'overlay' | 'audio' | 'text'; muted?: boolean; hidden?: boolean; volume?: number; clips: Clip[] }
export interface Project { width: number; height: number; fps: number; background: string; tracks: Track[]; subtitles: { burn: boolean; cues: { start: number; end: number; text: string }[]; style?: { size?: number; color?: string } } }

const FORMATS: Record<string, { label: string; w: number; h: number }> = {
  vertical: { label: 'Vertical 9:16 (TikTok, Reels, Shorts)', w: 1080, h: 1920 }, landscape: { label: 'Landscape 16:9 (YouTube)', w: 1920, h: 1080 },
  square: { label: 'Square 1:1', w: 1080, h: 1080 }, portrait: { label: 'Portrait 4:5 (feed)', w: 1080, h: 1350 },
}
const TRANSITIONS = ['none', 'fade', 'dissolve', 'wipeleft', 'wiperight', 'slideleft', 'slideright', 'circleopen', 'zoomin']
const ANIMS = ['none', 'fade', 'slide-up', 'pop', 'typewriter']
const newProject = (f = 'vertical'): Project => ({ width: FORMATS[f].w, height: FORMATS[f].h, fps: 30, background: '#000000', tracks: [{ kind: 'video', clips: [] }, { kind: 'overlay', clips: [] }, { kind: 'text', clips: [] }, { kind: 'audio', clips: [] }], subtitles: { burn: true, cues: [] } })
const uid = () => Math.random().toString(36).slice(2, 10)

/** Visible length of a clip on the timeline. */
export const lengthOf = (c: Clip) => (c.kind === 'image' || c.text !== undefined ? c.duration ?? 3 : Math.max(0.1, ((c.out ?? c.srcDuration ?? 3) - (c.in ?? 0)) / (c.speed ?? 1)))
/** The main (video) track plays back to back; transitions overlap. Other tracks use `start`. */
function layout(p: Project) {
  const main = p.tracks.find((t) => t.kind === 'video')?.clips ?? []
  let t = 0; const starts = new Map<string, number>()
  main.forEach((c, i) => { if (i > 0) t -= Math.min(c.transition?.type && c.transition.type !== 'none' ? c.transition.duration : 0, lengthOf(c) / 2); starts.set(c.id, Math.max(0, t)); t += lengthOf(c) })
  let end = t
  for (const tr of p.tracks) if (tr.kind !== 'video') for (const c of tr.clips) end = Math.max(end, (c.start ?? 0) + lengthOf(c))
  for (const q of p.subtitles.cues) end = Math.max(end, q.end)
  return { starts, duration: end }
}
const kfAt = (k: KF | undefined, t: number, d: number) => {
  if (!k?.length) return d
  const s = [...k].sort((a, b) => a.t - b.t); if (t <= s[0].t) return s[0].v; if (t >= s.at(-1)!.t) return s.at(-1)!.v
  const i = s.findIndex((x) => x.t > t); const a = s[i - 1], b = s[i]; return a.v + ((b.v - a.v) * (t - a.t)) / (b.t - a.t)
}
const cssFilter = (f: Filters = {}) => [`brightness(${1 + (f.brightness ?? 0)})`, `contrast(${f.contrast ?? 1})`, `saturate(${f.saturation ?? 1})`, `hue-rotate(${f.hue ?? 0}deg)`, f.grayscale ? 'grayscale(1)' : '', f.sepia ? 'sepia(1)' : '', f.blur ? `blur(${f.blur}px)` : ''].join(' ')

/* ---------------- history (undo / redo) ---------------- */
function useHistory(initial: Project) {
  const [state, setState] = useState({ past: [] as Project[], now: initial, future: [] as Project[] })
  const set = useCallback((fn: (p: Project) => Project) => setState((s) => ({ past: [...s.past.slice(-79), s.now], now: fn(structuredClone(s.now)), future: [] })), [])
  const undo = () => setState((s) => (s.past.length ? { past: s.past.slice(0, -1), now: s.past.at(-1)!, future: [s.now, ...s.future] } : s))
  const redo = () => setState((s) => (s.future.length ? { past: [...s.past, s.now], now: s.future[0], future: s.future.slice(1) } : s))
  return { project: state.now, set, undo, redo, canUndo: state.past.length > 0, canRedo: state.future.length > 0 }
}

export function EditorScreen() {
  const videos = useItems<Project>('video')
  const [open, setOpen] = useState<Item<Project> | null>(null)
  if (open) return <Editor item={open} onBack={() => { setOpen(null); void videos.reload() }} onSave={(data) => videos.update(open.id, { data })} />
  const list = videos.items ?? []
  return (
    <>
      <div className="cr-toolbar">
        {Object.entries(FORMATS).map(([k, f]) => <button key={k} className="cr-btn" onClick={() => void videos.create(`New ${f.label.split(' (')[0].toLowerCase()} video`, newProject(k)).then((r) => setOpen(r[0]))}><Plus size={14} /> {f.label}</button>)}
      </div>
      {videos.error && <div className="cr-error">{videos.error}</div>}
      {videos.items === null ? <div className="cr-loading">Loading…</div> : !list.length ? <Empty title="No video projects yet"><p>Pick a format above to start. Projects save automatically.</p></Empty> : (
        <table className="cr-table" data-testid="video-projects">
          <thead><tr><th>Project</th><th>Size</th><th>Length</th><th>Edited</th><th /></tr></thead>
          <tbody>{list.map((v) => <tr key={v.id}>
            <td><button className="cr-link" onClick={() => setOpen(v)}>{v.name}</button></td>
            <td className="cr-muted">{v.data.width}×{v.data.height}</td>
            <td className="cr-muted">{fmtDur(layout(v.data.tracks ? v.data : newProject()).duration)}</td>
            <td className="cr-muted">{new Date(v.updatedAt).toLocaleString()}</td>
            <td className="cr-row-actions">
              <button className="cr-icon-btn" title="Rename" onClick={() => { const n = prompt('Name', v.name); if (n) void videos.update(v.id, { name: n }) }}><Pencil size={13} /></button>
              <button className="cr-icon-btn" title="Duplicate" onClick={() => void videos.duplicate(v.id)}><Copy size={13} /></button>
              <button className="cr-icon-btn" title="Delete" onClick={() => confirmAction(`Move "${v.name}" to the bin?`) && void videos.remove(v.id)}><Trash2 size={13} /></button>
            </td></tr>)}</tbody>
        </table>
      )}
    </>
  )
}

function Editor({ item, onBack, onSave }: { item: Item<Project>; onBack: () => void; onSave: (p: Project) => Promise<unknown> }) {
  const h = useHistory(item.data.tracks ? item.data : newProject())
  const p = h.project
  const saved = useAutosave(p, onSave)
  const { starts, duration } = useMemo(() => layout(p), [p])
  const [t, setT] = useState(0); const [playing, setPlaying] = useState(false)
  const [sel, setSel] = useState<{ tr: number; id: string } | null>(null)
  const [adding, setAdding] = useState<Track['kind'] | null>(null)
  const [exporting, setExporting] = useState(false); const [msg, setMsg] = useState<string | null>(null)
  const [zoom, setZoom] = useState(40) // pixels per second
  const canvas = useRef<HTMLCanvasElement>(null)
  const els = useRef(new Map<string, HTMLVideoElement | HTMLImageElement | HTMLAudioElement>())
  const clipOf = sel ? p.tracks[sel.tr]?.clips.find((c) => c.id === sel.id) : undefined
  const startOf = (tr: Track, c: Clip) => (tr.kind === 'video' ? starts.get(c.id) ?? 0 : c.start ?? 0)
  const flash = (m: string) => { setMsg(m); setTimeout(() => setMsg(null), 5000) }
  const edit = (fn: (c: Clip, tr: Track) => void) => sel && h.set((x) => { const tr = x.tracks[sel.tr]; const c = tr.clips.find((k) => k.id === sel.id); if (c) fn(c, tr); return x })

  // Media elements for preview, one per clip.
  const element = (c: Clip) => {
    let el = els.current.get(c.id)
    if (!el && c.mediaId) {
      el = c.kind === 'image' ? new Image() : c.kind === 'audio' ? new Audio() : document.createElement('video')
      el.crossOrigin = 'use-credentials'; (el as HTMLImageElement).src = mediaUrl(c.mediaId)
      if (el instanceof HTMLMediaElement) { el.preload = 'auto'; if (el instanceof HTMLVideoElement) { el.playsInline = true } }
      els.current.set(c.id, el)
    }
    return el
  }
  useEffect(() => () => { for (const el of els.current.values()) if (el instanceof HTMLMediaElement) el.pause() }, [])

  // Draw one frame of the composition at time `t`.
  const draw = useCallback((time: number, live: boolean) => {
    const cv = canvas.current; if (!cv) return
    const ctx = cv.getContext('2d')!; const W = cv.width, H = cv.height
    ctx.filter = 'none'; ctx.globalAlpha = 1; ctx.fillStyle = p.background; ctx.fillRect(0, 0, W, H)
    const active = new Set<string>()
    for (const tr of p.tracks) {
      if (tr.hidden) continue
      for (const c of tr.clips) {
        const s = startOf(tr, c); const len = lengthOf(c); if (time < s || time >= s + len) continue
        const local = time - s
        if (tr.kind === 'text') { drawText(ctx, c, local, len, W, H); continue }
        const el = element(c); if (!el) continue
        active.add(c.id)
        if (el instanceof HTMLMediaElement) {
          const src = c.reverse ? (c.out ?? el.duration) - local * (c.speed ?? 1) : (c.in ?? 0) + local * (c.speed ?? 1)
          el.muted = Boolean(tr.muted); el.volume = Math.min(1, (c.volume ?? 1) * (tr.volume ?? 1))
          el.playbackRate = Math.min(4, Math.max(0.25, c.speed ?? 1))
          if (!live || c.reverse || Math.abs(el.currentTime - src) > 0.3) el.currentTime = Math.max(0, src)
          if (live && !c.reverse && el.paused) void el.play().catch(() => {})
          if (!live && !el.paused) el.pause()
        }
        if (tr.kind === 'audio' || c.kind === 'audio') continue
        const iw = (el as HTMLVideoElement).videoWidth || (el as HTMLImageElement).naturalWidth; const ih = (el as HTMLVideoElement).videoHeight || (el as HTMLImageElement).naturalHeight
        if (!iw || !ih) continue
        const cr = c.crop ?? { x: 0, y: 0, w: 1, h: 1 }; const sw = iw * cr.w, sh = ih * cr.h
        let alpha = 1; if (c.fadeIn && local < c.fadeIn) alpha = local / c.fadeIn; if (c.fadeOut && local > len - c.fadeOut) alpha = Math.max(0, (len - local) / c.fadeOut)
        ctx.save(); ctx.filter = cssFilter(c.filters); ctx.globalAlpha = alpha * (c.opacity ?? 1)
        if (tr.kind === 'overlay') {
          const sc = c.scale ?? 0.4; const w = W * sc; const hh = (w * sh) / sw
          const x = kfAt(c.keyframes?.x, local, c.x ?? 0.5) * W, y = kfAt(c.keyframes?.y, local, c.y ?? 0.5) * H
          ctx.translate(x, y); ctx.rotate(((c.rotation ?? 0) * Math.PI) / 180); ctx.drawImage(el as CanvasImageSource, iw * cr.x, ih * cr.y, sw, sh, -w / 2, -hh / 2, w, hh)
        } else {
          const s2 = (c.fit === 'contain' ? Math.min : Math.max)(W / sw, H / sh); const w = sw * s2, hh = sh * s2
          ctx.translate(W / 2, H / 2); ctx.rotate(((c.rotate ?? 0) * Math.PI) / 180); if (c.flip) ctx.scale(-1, 1)
          ctx.drawImage(el as CanvasImageSource, iw * cr.x, ih * cr.y, sw, sh, -w / 2, -hh / 2, w, hh)
        }
        ctx.restore()
        if (c.filters?.vignette) { const g = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.3, W / 2, H / 2, Math.max(W, H) * 0.7); g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(0,0,0,.6)'); ctx.fillStyle = g; ctx.fillRect(0, 0, W, H) }
      }
    }
    for (const [id, el] of els.current) if (!active.has(id) && el instanceof HTMLMediaElement && !el.paused) el.pause()
    const cue = p.subtitles.cues.find((q) => time >= q.start && time < q.end)
    if (cue) drawText(ctx, { id: 'cue', text: cue.text, size: p.subtitles.style?.size ?? 56, color: p.subtitles.style?.color ?? '#ffffff', stroke: true, x: 0.5, y: 0.82 }, 1, 2, W, H)
  }, [p, starts]) // eslint-disable-line react-hooks/exhaustive-deps

  // Playback loop.
  useEffect(() => {
    if (!playing) { draw(t, false); return }
    let raf = 0; const t0 = performance.now() - t * 1000
    const step = () => { const now = (performance.now() - t0) / 1000; if (now >= duration) { setPlaying(false); setT(0); return } setT(now); draw(now, true); raf = requestAnimationFrame(step) }
    raf = requestAnimationFrame(step); return () => cancelAnimationFrame(raf)
  }, [playing, duration]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!playing) { const id = setTimeout(() => draw(t, false), 60); return () => clearTimeout(id) } }, [t, p, playing, draw])

  // Keyboard: space play, S split, Delete, Ctrl+Z / Ctrl+Shift+Z.
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input,textarea,select')) return
      if (e.key === ' ') { e.preventDefault(); setPlaying((x) => !x) }
      else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); if (e.shiftKey) h.redo(); else h.undo() }
      else if (e.key === 's' && !e.ctrlKey) split()
      else if (e.key === 'Delete' || e.key === 'Backspace') remove()
    }
    addEventListener('keydown', k); return () => removeEventListener('keydown', k)
  })

  const addMedia = (items: MediaItem[]) => {
    const kind = adding!; setAdding(null)
    h.set((x) => {
      const tr = x.tracks.find((k) => k.kind === kind)!
      for (const m of items) {
        const isImg = m.kind === 'image'; const d = m.meta.duration ?? 0
        tr.clips.push({ id: uid(), mediaId: m.id, name: m.name, kind: m.kind === 'folder' ? 'video' : m.kind, in: 0, out: isImg ? undefined : d || 5, srcDuration: d || undefined, duration: isImg ? 3 : undefined, speed: 1, volume: 1, start: kind === 'video' ? undefined : t, ...(kind === 'overlay' ? { scale: 0.4, x: 0.5, y: 0.5 } : {}) })
      }
      return x
    })
  }
  const addText = () => h.set((x) => { const c = { id: uid(), text: 'Your text', start: t, duration: 3, size: 72, color: '#ffffff', stroke: true, x: 0.5, y: 0.3, animation: 'pop' }; x.tracks.find((k) => k.kind === 'text')!.clips.push(c); setSel({ tr: x.tracks.findIndex((k) => k.kind === 'text'), id: c.id }); return x })
  const split = () => {
    if (!sel || !clipOf) return
    const tr = p.tracks[sel.tr]; const s = startOf(tr, clipOf); const at = t - s
    if (at <= 0.05 || at >= lengthOf(clipOf) - 0.05) return flash('Move the playhead inside the selected clip to split it.')
    h.set((x) => {
      const T = x.tracks[sel.tr]; const i = T.clips.findIndex((c) => c.id === sel.id); const a = T.clips[i]; const b: Clip = { ...structuredClone(a), id: uid(), transition: undefined }
      if (a.text !== undefined || a.kind === 'image') { a.duration = at; b.duration = (b.duration ?? 3) - at; b.start = (a.start ?? 0) + at }
      else { const cut = (a.in ?? 0) + at * (a.speed ?? 1); a.out = cut; b.in = cut; if (T.kind !== 'video') b.start = (a.start ?? 0) + at }
      T.clips.splice(i + 1, 0, b); return x
    })
  }
  const remove = () => { if (!sel) return; h.set((x) => { x.tracks[sel.tr].clips = x.tracks[sel.tr].clips.filter((c) => c.id !== sel.id); return x }); setSel(null) }
  const move = (dir: -1 | 1) => sel && h.set((x) => { const c = x.tracks[sel.tr].clips; const i = c.findIndex((k) => k.id === sel.id); const j = i + dir; if (j >= 0 && j < c.length) [c[i], c[j]] = [c[j], c[i]]; return x })

  const subtitles = async () => {
    const src = p.tracks.find((k) => k.kind === 'video')?.clips.find((c) => c.kind === 'video') ?? p.tracks.find((k) => k.kind === 'audio')?.clips[0]
    if (!src?.mediaId) return flash('Add a video or audio clip first.')
    try {
      const r = await api<{ taskId: string }>('/ai/jobs', { method: 'POST', json: { op: 'ai.transcribe', args: { mediaId: src.mediaId, name: src.name } } })
      flash('Transcribing on your computer with Whisper… subtitles appear here when it finishes.')
      for (let i = 0; i < 360; i++) {
        await new Promise((res) => setTimeout(res, 5000))
        const task = (await api<{ item: { status: string; result?: { cues?: { start: number; end: number; text: string }[] }; error?: string } }>(`/tasks/${r.taskId}`)).item
        if (task.status === 'done') { const off = (starts.get(src.id) ?? src.start ?? 0) - (src.in ?? 0); h.set((x) => { x.subtitles.cues = (task.result?.cues ?? []).map((q) => ({ ...q, start: q.start + off, end: q.end + off })).filter((q) => q.end > 0); return x }); return flash(`Added ${task.result?.cues?.length ?? 0} subtitle lines.`) }
        if (task.status === 'failed' || task.status === 'cancelled') return flash(task.error ?? 'Transcription failed.')
      }
    } catch (e) { flash((e as Error).message) }
  }
  const removeBg = async () => {
    if (!clipOf?.mediaId || clipOf.kind !== 'image') return flash('Select an image clip.')
    try { await api('/ai/jobs', { method: 'POST', json: { op: 'ai.rembg', args: { mediaId: clipOf.mediaId, name: clipOf.name } } }); flash('Removing the background on your computer. The cut-out appears in the Media Library; add it as an overlay.') } catch (e) { flash((e as Error).message) }
  }
  const thumbnail = () => canvas.current?.toBlob((b) => { if (b) void uploadFile('/media/upload', b, { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(`${item.name} thumbnail ${fmtDur(t).replace(':', '-')}.jpg`), 'X-Folder-Id': '', 'X-Media-Meta': encodeURIComponent(JSON.stringify({ width: p.width, height: p.height })) }).then(() => flash('Thumbnail saved to the Media Library.'), (e) => flash(e.message)) }, 'image/jpeg', 0.9)

  const scale = Math.min(1, 360 / p.height)
  return (
    <div className="cr-editor" data-testid="video-editor">
      <div className="cr-toolbar">
        <button className="cr-btn" onClick={onBack}><ArrowLeft size={14} /> Projects</button>
        <b>{item.name}</b><span className="cr-small cr-muted">{saved === 'saving' ? 'Saving…' : saved === 'error' ? 'Not saved' : 'Saved'}</span>
        <button className="cr-icon-btn" title="Undo (Ctrl+Z)" disabled={!h.canUndo} onClick={h.undo}><Undo2 size={15} /></button>
        <button className="cr-icon-btn" title="Redo (Ctrl+Shift+Z)" disabled={!h.canRedo} onClick={h.redo}><Redo2 size={15} /></button>
        <select aria-label="Format" value={Object.keys(FORMATS).find((k) => FORMATS[k].w === p.width && FORMATS[k].h === p.height) ?? ''} onChange={(e) => { const f = FORMATS[e.target.value]; if (f) h.set((x) => ({ ...x, width: f.w, height: f.h })) }}>
          {Object.entries(FORMATS).map(([k, f]) => <option key={k} value={k}>{f.label}</option>)}
        </select>
        <button className="cr-btn cr-btn-primary" onClick={() => setExporting(true)}><Download size={14} /> Export</button>
      </div>
      {msg && <div className="cr-note" role="status">{msg}</div>}
      <div className="cr-editor-top">
        <div className="cr-editor-preview">
          <canvas ref={canvas} width={Math.round(p.width * scale * 2) / 2} height={Math.round(p.height * scale * 2) / 2} style={{ aspectRatio: `${p.width}/${p.height}` }} aria-label="Preview" />
          <div className="cr-toolbar">
            <button className="cr-icon-btn" title="Start" onClick={() => { setPlaying(false); setT(0) }}><SkipBack size={15} /></button>
            <button className="cr-icon-btn" title="Play / pause (space)" onClick={() => setPlaying((x) => !x)}>{playing ? <Pause size={15} /> : <Play size={15} />}</button>
            <span className="cr-small">{fmtDur(t)} / {fmtDur(duration)}</span>
            <button className="cr-icon-btn" title="Save this frame as a thumbnail" onClick={thumbnail}><Camera size={15} /></button>
          </div>
        </div>
        <Inspector clip={clipOf} track={sel ? p.tracks[sel.tr] : undefined} local={clipOf && sel ? t - startOf(p.tracks[sel.tr], clipOf) : 0} edit={edit} project={p} setProject={h.set} />
      </div>
      <div className="cr-toolbar">
        <button className="cr-btn" onClick={() => setAdding('video')}><Film size={14} /> Add clips</button>
        <button className="cr-btn" onClick={() => setAdding('overlay')}><ImageIcon size={14} /> Overlay</button>
        <button className="cr-btn" onClick={() => setAdding('audio')}><Music size={14} /> Music / audio</button>
        <button className="cr-btn" onClick={addText}><Type size={14} /> Text</button>
        <button className="cr-btn" disabled={!clipOf} onClick={split} title="Split at the playhead (S)"><Scissors size={14} /> Split</button>
        <button className="cr-btn" disabled={!clipOf} onClick={remove}><Trash2 size={14} /> Delete</button>
        <button className="cr-btn" disabled={!clipOf || sel?.tr !== 0} onClick={() => move(-1)}>◀ Move</button>
        <button className="cr-btn" disabled={!clipOf || sel?.tr !== 0} onClick={() => move(1)}>Move ▶</button>
        <button className="cr-btn" onClick={() => void subtitles()}><Captions size={14} /> Auto subtitles</button>
        <button className="cr-btn" disabled={clipOf?.kind !== 'image'} onClick={() => void removeBg()}><Wand2 size={14} /> Remove background</button>
        <label className="cr-inline cr-small">Zoom <input type="range" min={10} max={160} value={zoom} onChange={(e) => setZoom(+e.target.value)} /></label>
      </div>
      <div className="cr-timeline" data-testid="timeline" onClick={(e) => { const r = (e.currentTarget.querySelector('.cr-tl-lanes') as HTMLElement).getBoundingClientRect(); const x = e.clientX - r.left + (e.currentTarget as HTMLElement).scrollLeft; if (x >= 0 && (e.target as HTMLElement).classList.contains('cr-tl-lane')) { setPlaying(false); setT(Math.min(duration, x / zoom)) } }}>
        <div className="cr-tl-heads">{p.tracks.map((tr, i) => (
          <div key={i} className="cr-tl-head">{tr.kind}
            {tr.kind !== 'text' && <button className="cr-link cr-small" onClick={(e) => { e.stopPropagation(); h.set((x) => { x.tracks[i].muted = !x.tracks[i].muted; return x }) }}>{tr.muted ? 'unmute' : 'mute'}</button>}
            <button className="cr-link cr-small" onClick={(e) => { e.stopPropagation(); h.set((x) => { x.tracks[i].hidden = !x.tracks[i].hidden; return x }) }}>{tr.hidden ? 'show' : 'hide'}</button>
          </div>))}{p.subtitles.cues.length > 0 && <div className="cr-tl-head">subtitles</div>}</div>
        <div className="cr-tl-lanes" style={{ width: Math.max(600, (duration + 5) * zoom) }}>
          <div className="cr-tl-ruler">{Array.from({ length: Math.ceil(duration + 5) }, (_, s) => <span key={s} style={{ left: s * zoom }}>{s % 5 === 0 ? fmtDur(s) : ''}</span>)}</div>
          {p.tracks.map((tr, i) => (
            <div key={i} className={`cr-tl-lane is-${tr.kind}`}>
              {tr.clips.map((c) => { const s = startOf(tr, c); return (
                <button key={c.id} className={`cr-tl-clip${sel?.id === c.id ? ' is-sel' : ''}`} style={{ left: s * zoom, width: Math.max(8, lengthOf(c) * zoom) }} title={c.name ?? c.text}
                  onClick={(e) => { e.stopPropagation(); setSel({ tr: i, id: c.id }) }}
                  onPointerDown={(e) => { if (tr.kind === 'video') return; const x0 = e.clientX, s0 = c.start ?? 0; const mv = (ev: PointerEvent) => h.set((x) => { const k = x.tracks[i].clips.find((q) => q.id === c.id); if (k) k.start = Math.max(0, s0 + (ev.clientX - x0) / zoom); return x }); const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up) }; addEventListener('pointermove', mv); addEventListener('pointerup', up) }}>
                  {c.text ?? c.name}{c.transition && c.transition.type !== 'none' ? ' ⟷' : ''}{c.speed && c.speed !== 1 ? ` ${c.speed}×` : ''}</button>) })}
            </div>))}
          {p.subtitles.cues.length > 0 && <div className="cr-tl-lane is-subs">{p.subtitles.cues.map((q, i) => <span key={i} className="cr-tl-clip" style={{ left: q.start * zoom, width: Math.max(4, (q.end - q.start) * zoom) }} title={q.text}>{q.text}</span>)}</div>}
          <div className="cr-tl-playhead" style={{ left: t * zoom }} />
        </div>
      </div>
      {adding && <MediaPicker multiple kinds={adding === 'audio' ? ['audio', 'video'] : adding === 'overlay' ? ['image', 'video'] : ['video', 'image']} title={`Add to the ${adding} track`} onClose={() => setAdding(null)} onPick={addMedia} />}
      {exporting && <ExportDialog project={p} name={item.name} onClose={() => setExporting(false)} onDone={(m) => { setExporting(false); flash(m) }} />}
    </div>
  )
}

function drawText(ctx: CanvasRenderingContext2D, c: Clip, local: number, len: number, W: number, H: number) {
  let text = c.text ?? ''; let alpha = 1, dy = 0, sc = 1
  const a = c.animation ?? 'none'; const k = Math.min(1, local / 0.4)
  if (a === 'fade') alpha = Math.min(k, Math.max(0, (len - local) / 0.4))
  if (a === 'slide-up') { dy = (1 - k) * 60; alpha = k }
  if (a === 'pop') sc = 0.6 + 0.4 * Math.min(1, k * 1.2)
  if (a === 'typewriter') text = text.slice(0, Math.ceil((text.length * local) / Math.max(0.5, len * 0.6)))
  const size = (c.size ?? 64) * (W / 1080) * sc
  ctx.save(); ctx.globalAlpha = alpha; ctx.font = `700 ${size}px Inter, system-ui, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
  const x = (c.x ?? 0.5) * W, y = (c.y ?? 0.5) * H + dy
  const lines = text.split('\n')
  lines.forEach((ln, i) => {
    const yy = y + (i - (lines.length - 1) / 2) * size * 1.2
    if (c.background) { const w = ctx.measureText(ln).width; ctx.fillStyle = c.background; ctx.fillRect(x - w / 2 - size * 0.3, yy - size * 0.65, w + size * 0.6, size * 1.3) }
    if (c.shadow) { ctx.shadowColor = 'rgba(0,0,0,.6)'; ctx.shadowBlur = size * 0.15; ctx.shadowOffsetY = size * 0.05 }
    if (c.stroke) { ctx.lineWidth = Math.max(2, size / 12); ctx.strokeStyle = '#000'; ctx.strokeText(ln, x, yy) }
    ctx.fillStyle = c.color ?? '#fff'; ctx.fillText(ln, x, yy)
  })
  ctx.restore()
}

function Num({ label, value, onChange, step = 0.1, min, max }: { label: string; value: number | undefined; onChange: (v: number) => void; step?: number; min?: number; max?: number }) {
  return <label className="cr-field"><span>{label}</span><input type="number" step={step} min={min} max={max} value={value ?? ''} onChange={(e) => onChange(Number(e.target.value))} /></label>
}
function Inspector({ clip, track, local, edit, project, setProject }: { clip?: Clip; track?: Track; local: number; edit: (fn: (c: Clip, tr: Track) => void) => void; project: Project; setProject: (fn: (p: Project) => Project) => void }) {
  if (!clip || !track) return (
    <div className="cr-card cr-inspector">
      <h4>Project</h4>
      <label className="cr-field"><span>Background</span><input type="color" value={project.background} onChange={(e) => setProject((x) => ({ ...x, background: e.target.value }))} /></label>
      <label className="cr-check"><input type="checkbox" checked={project.subtitles.burn} onChange={(e) => setProject((x) => { x.subtitles.burn = e.target.checked; return x })} /> Burn subtitles into the video ({project.subtitles.cues.length} lines)</label>
      {project.subtitles.cues.length > 0 && <details><summary className="cr-small">Edit subtitles</summary>{project.subtitles.cues.map((q, i) => <input key={i} value={q.text} aria-label={`Subtitle ${i + 1}`} onChange={(e) => setProject((x) => { x.subtitles.cues[i].text = e.target.value; return x })} />)}</details>}
      <p className="cr-small cr-muted">Select a clip on the timeline to trim, speed up, crop, colour, fade or animate it.</p>
    </div>
  )
  const f = clip.filters ?? {}
  const setF = (k: keyof Filters, v: number | boolean) => edit((c) => { c.filters = { ...c.filters, [k]: v } })
  const isMedia = clip.mediaId && clip.kind !== 'image'
  return (
    <div className="cr-card cr-inspector" data-testid="inspector">
      <h4>{clip.text !== undefined ? 'Text' : clip.name}</h4>
      {clip.text !== undefined ? <>
        <label className="cr-field"><span>Text</span><textarea rows={2} value={clip.text} onChange={(e) => edit((c) => { c.text = e.target.value })} /></label>
        <div className="cr-grid3"><Num label="Size" step={2} value={clip.size} onChange={(v) => edit((c) => { c.size = v })} /><label className="cr-field"><span>Colour</span><input type="color" value={clip.color ?? '#ffffff'} onChange={(e) => edit((c) => { c.color = e.target.value })} /></label>
          <label className="cr-field"><span>Animation</span><select value={clip.animation ?? 'none'} onChange={(e) => edit((c) => { c.animation = e.target.value })}>{ANIMS.map((a) => <option key={a}>{a}</option>)}</select></label></div>
        <label className="cr-check"><input type="checkbox" checked={Boolean(clip.stroke)} onChange={(e) => edit((c) => { c.stroke = e.target.checked })} /> Outline</label>
        <label className="cr-check"><input type="checkbox" checked={Boolean(clip.shadow)} onChange={(e) => edit((c) => { c.shadow = e.target.checked })} /> Shadow</label>
        <label className="cr-check"><input type="checkbox" checked={Boolean(clip.background)} onChange={(e) => edit((c) => { c.background = e.target.checked ? 'rgba(0,0,0,0.55)' : undefined })} /> Background box</label>
      </> : null}
      <div className="cr-grid3">
        {track.kind !== 'video' && <Num label="Starts at (s)" value={clip.start} min={0} onChange={(v) => edit((c) => { c.start = Math.max(0, v) })} />}
        {(clip.kind === 'image' || clip.text !== undefined) && <Num label="Length (s)" value={clip.duration} min={0.2} onChange={(v) => edit((c) => { c.duration = Math.max(0.2, v) })} />}
        {isMedia && <><Num label="Trim in (s)" value={clip.in} min={0} onChange={(v) => edit((c) => { c.in = Math.max(0, Math.min(v, (c.out ?? 1e9) - 0.1)) })} /><Num label="Trim out (s)" value={clip.out} onChange={(v) => edit((c) => { c.out = Math.max((c.in ?? 0) + 0.1, Math.min(v, c.srcDuration ?? v)) })} />
          <Num label="Speed" value={clip.speed} min={0.25} max={4} step={0.25} onChange={(v) => edit((c) => { c.speed = Math.min(4, Math.max(0.25, v)) })} /></>}
      </div>
      {isMedia && <label className="cr-check"><input type="checkbox" checked={Boolean(clip.reverse)} onChange={(e) => edit((c) => { c.reverse = e.target.checked })} /> Reverse</label>}
      {clip.mediaId && clip.kind !== 'audio' && track.kind !== 'audio' && <>
        <h4>Picture</h4>
        <div className="cr-grid3">
          <Num label="Brightness" value={f.brightness ?? 0} min={-1} max={1} onChange={(v) => setF('brightness', v)} />
          <Num label="Contrast" value={f.contrast ?? 1} min={0} max={3} onChange={(v) => setF('contrast', v)} />
          <Num label="Saturation" value={f.saturation ?? 1} min={0} max={3} onChange={(v) => setF('saturation', v)} />
          <Num label="Hue (°)" step={5} value={f.hue ?? 0} onChange={(v) => setF('hue', v)} />
          <Num label="Blur" step={1} value={f.blur ?? 0} min={0} max={30} onChange={(v) => setF('blur', v)} />
          <Num label="Fade in (s)" value={clip.fadeIn ?? 0} min={0} onChange={(v) => edit((c) => { c.fadeIn = v })} />
          <Num label="Fade out (s)" value={clip.fadeOut ?? 0} min={0} onChange={(v) => edit((c) => { c.fadeOut = v })} />
          <Num label="Rotate (°)" step={90} value={clip.rotate ?? 0} onChange={(v) => edit((c) => { c.rotate = v })} />
        </div>
        <div className="cr-row-wrap">{(['grayscale', 'sepia', 'vignette', 'sharpen'] as const).map((k) => <label key={k} className="cr-check"><input type="checkbox" checked={Boolean(f[k])} onChange={(e) => setF(k, e.target.checked)} /> {k}</label>)}
          <label className="cr-check"><input type="checkbox" checked={Boolean(clip.flip)} onChange={(e) => edit((c) => { c.flip = e.target.checked })} /> mirror</label>
          <label className="cr-check"><input type="checkbox" checked={clip.fit === 'contain'} onChange={(e) => edit((c) => { c.fit = e.target.checked ? 'contain' : 'cover' })} /> fit whole picture</label></div>
        <h4>Crop</h4>
        <div className="cr-grid3">{(['x', 'y', 'w', 'h'] as const).map((k) => <Num key={k} label={{ x: 'Left', y: 'Top', w: 'Width', h: 'Height' }[k]} step={0.05} min={0} max={1} value={(clip.crop ?? { x: 0, y: 0, w: 1, h: 1 })[k]} onChange={(v) => edit((c) => { c.crop = { ...(c.crop ?? { x: 0, y: 0, w: 1, h: 1 }), [k]: Math.min(1, Math.max(0, v)) } })} />)}</div>
      </>}
      {track.kind === 'overlay' && <>
        <h4>Position</h4>
        <div className="cr-grid3"><Num label="Scale" step={0.05} value={clip.scale} onChange={(v) => edit((c) => { c.scale = v })} /><Num label="X (0–1)" step={0.05} value={clip.x} onChange={(v) => edit((c) => { c.x = v })} /><Num label="Y (0–1)" step={0.05} value={clip.y} onChange={(v) => edit((c) => { c.y = v })} />
          <Num label="Opacity" step={0.1} min={0} max={1} value={clip.opacity ?? 1} onChange={(v) => edit((c) => { c.opacity = v })} /><Num label="Rotation" step={5} value={clip.rotation ?? 0} onChange={(v) => edit((c) => { c.rotation = v })} /></div>
        <button className="cr-btn" onClick={() => edit((c) => { const k = { x: [...(c.keyframes?.x ?? []).filter((q) => Math.abs(q.t - local) > 0.05), { t: local, v: c.x ?? 0.5 }], y: [...(c.keyframes?.y ?? []).filter((q) => Math.abs(q.t - local) > 0.05), { t: local, v: c.y ?? 0.5 }] }; c.keyframes = k })}>Add keyframe at {local.toFixed(1)} s ({clip.keyframes?.x?.length ?? 0})</button>
        {clip.keyframes?.x?.length ? <button className="cr-link cr-small" onClick={() => edit((c) => { c.keyframes = undefined })}>Clear keyframes</button> : null}
      </>}
      {clip.mediaId && (clip.kind === 'video' || clip.kind === 'audio') && <>
        <h4>Sound</h4>
        <div className="cr-grid3"><Num label="Volume" step={0.1} min={0} max={2} value={clip.volume ?? 1} onChange={(v) => edit((c) => { c.volume = v })} /><Num label="Sound fade in" value={clip.audioFadeIn ?? 0} min={0} onChange={(v) => edit((c) => { c.audioFadeIn = v })} /><Num label="Sound fade out" value={clip.audioFadeOut ?? 0} min={0} onChange={(v) => edit((c) => { c.audioFadeOut = v })} /></div>
      </>}
      {track.kind === 'video' && <>
        <h4>Transition into this clip</h4>
        <div className="cr-grid3"><label className="cr-field"><span>Type</span><select value={clip.transition?.type ?? 'none'} onChange={(e) => edit((c) => { c.transition = { type: e.target.value, duration: c.transition?.duration ?? 0.5 } })}>{TRANSITIONS.map((x) => <option key={x}>{x}</option>)}</select></label>
          <Num label="Length (s)" value={clip.transition?.duration ?? 0.5} min={0.1} max={3} onChange={(v) => edit((c) => { c.transition = { type: c.transition?.type ?? 'fade', duration: v } })} /></div>
      </>}
    </div>
  )
}

/** The editor measures text in pixels of a 1080-wide frame; the FFmpeg renderer wants a share of the frame height. */
function forRender(p: Project): Project {
  const k = p.width / (1080 * p.height)
  const st = p.subtitles.style
  return {
    ...p,
    tracks: p.tracks.map((tr) => ({ ...tr, clips: tr.clips.map((c) => {
      const o: Clip & { rotation?: number } = { ...c }
      if (tr.kind === 'text') { o.size = (c.size ?? 64) * k; (o as { stroke?: unknown }).stroke = c.stroke ? '#000000' : undefined }
      if (c.rotate != null) o.rotation = c.rotate
      return o
    }) })),
    subtitles: { ...p.subtitles, style: { ...st, size: (st?.size ?? 56) * k } },
  }
}

function ExportDialog({ project, name, onClose, onDone }: { project: Project; name: string; onClose: () => void; onDone: (m: string) => void }) {
  const [res, setRes] = useState(1080); const [quality, setQuality] = useState('balanced'); const [file, setFile] = useState(name); const [err, setErr] = useState<string | null>(null)
  const short = Math.min(project.width, project.height); const k = res / short
  const w = Math.round((project.width * k) / 2) * 2, hh = Math.round((project.height * k) / 2) * 2
  return (
    <Dialog title="Export video" onClose={onClose}>
      <label className="cr-field"><span>File name</span><input value={file} onChange={(e) => setFile(e.target.value)} /></label>
      <div className="cr-choices">{[720, 1080, 2160].map((r) => <label key={r} className={`cr-choice${res === r ? ' is-on' : ''}`}><input type="radio" checked={res === r} onChange={() => setRes(r)} /> {r === 2160 ? '4K' : `${r}p`}</label>)}</div>
      <label className="cr-field"><span>Quality</span><select value={quality} onChange={(e) => setQuality(e.target.value)}><option value="small">Smaller file</option><option value="balanced">Balanced</option><option value="high">Highest</option></select></label>
      <p className="cr-small">{w}×{hh}, H.264 + AAC MP4. Renders with FFmpeg on your computer; the video is saved to the Media Library. Progress is in Running Tasks.</p>
      {err && <div className="cr-error">{err}</div>}
      <div className="cr-dialog-foot"><button className="cr-btn" onClick={onClose}>Cancel</button>
        <button className="cr-btn cr-btn-primary" onClick={() => api('/media/render', { method: 'POST', json: { project: { ...forRender(project), width: w, height: hh }, name: file, quality } }).then(() => onDone('Export started. See Running Tasks; the video appears in the Media Library.'), (e) => setErr(e.message))}>Export</button></div>
    </Dialog>
  )
}
