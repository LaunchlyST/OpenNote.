import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Circle, Square, Volume1, Volume2, VolumeX, Power, Camera, Video, Maximize2, Upload, Package, Loader2, ClipboardPaste, ClipboardCopy } from 'lucide-react'
import { link, download } from './api'
import { MirrorPlayer, mirrorSupported } from './mirror'

const KEYS: Record<string, number> = { Enter: 66, Backspace: 67, Tab: 61, Escape: 111, ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22, Delete: 112, Home: 122, End: 123 }
/** Image-stream fallback presets (phones or browsers that cannot use the H.264 mirror). */
export const QUALITY = { low: { width: 360, quality: 40, fps: 2 }, medium: { width: 540, quality: 60, fps: 4 }, high: { width: 900, quality: 80, fps: 8 } }
export type Quality = keyof typeof QUALITY

/**
 * One live Android screen. Every pixel comes from the real phone; every tap and key goes to it.
 * Uses the fast mirror (H.264 video, Opus sound, direct touch) when it can, else the image stream.
 */
export function PhoneScreen({ computerId, serial, quality = 'medium', controls = true, onError }: {
  computerId: string; serial: string; quality?: Quality; controls?: boolean; onError?: (m: string) => void
}) {
  const [mode, setMode] = useState<'connecting' | 'video' | 'image'>('connecting')
  const [frame, setFrame] = useState<{ url: string; w: number; h: number; ms: number; q: number } | null>(null)
  const [size, setSize] = useState<{ w: number; h: number } | null>(null)
  const [fps, setFps] = useState(0)
  const [busy, setBusy] = useState<string | null>(null)
  const [recording, setRecording] = useState(false)
  const [sound, setSound] = useState(false)
  const [vol, setVol] = useState(() => Number(localStorage.getItem('desknoty.creator.volume') ?? 0.8))
  const [msg, setMsg] = useState<string | null>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const player = useRef<MirrorPlayer | null>(null)
  const down = useRef<{ x: number; y: number; t: number } | null>(null)
  const moveAt = useRef(0)
  const typed = useRef(''); const typeTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const say = (m: string) => { setMsg(m); onError?.(m); setTimeout(() => setMsg(null), 5000) }
  const req = (op: string, args: Record<string, unknown> = {}, file?: ArrayBuffer) => link.request(computerId, op, { serial, ...args }, file, file ? 900_000 : 120_000)
  const video = mode === 'video'

  // Start the fast mirror; fall back to the image stream if the phone or browser cannot do it.
  useEffect(() => {
    let alive = true
    const offs: Array<() => void> = []
    const startImages = (why?: string) => {
      if (!alive) return
      if (why) say(`Using the image stream: ${why}`)
      setMode('image')
      offs.push(link.onFrame((f) => { if (f.serial === serial) setFrame({ url: f.url, w: f.w, h: f.h, ms: f.ms, q: f.q }) }))
      link.request(computerId, 'stream.start', { serial, ...QUALITY[quality] }).catch((e) => say(e.message))
      offs.push(() => { link.request(computerId, 'stream.stop', { serial }).catch(() => {}) })
    }
    if (!mirrorSupported() || !canvasRef.current) { startImages(); return () => { alive = false; offs.forEach((f) => f()) } }
    const p = new MirrorPlayer(canvasRef.current); player.current = p
    p.onSize = (w, h) => setSize({ w, h })
    offs.push(link.onMirror((m) => { if (m.serial === serial) p.push(m) }))
    offs.push(link.onEvent((e) => { if (e.t === 'mirror.end' && e.serial === serial && alive) { p.close(); startImages(e.reason) } }))
    link.request<{ width: number; height: number }>(computerId, 'mirror.start', { serial, quality }, undefined, 60_000)
      .then((r) => { if (!alive) return; setSize({ w: r.width, h: r.height }); setMode('video') })
      .catch((e) => { p.close(); startImages(e.message) })
    offs.push(() => { link.request(computerId, 'mirror.stop', { serial }).catch(() => {}); p.close() })
    const t = setInterval(() => setFps(p.fps), 1000); offs.push(() => clearInterval(t))
    return () => { alive = false; offs.forEach((f) => f()); player.current = null }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [computerId, serial])

  // Quality changes: the mirror restarts at the new size and bit rate; the image stream adjusts in place.
  const first = useRef(true)
  useEffect(() => {
    if (first.current) { first.current = false; return }
    if (mode === 'video') link.request(computerId, 'mirror.start', { serial, quality, audio: sound }, undefined, 60_000).catch((e) => say(e.message))
    else if (mode === 'image') link.request(computerId, 'stream.quality', { serial, ...QUALITY[quality] }).catch(() => {})
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [quality])

  const dims = video ? size : frame ? { w: frame.w, h: frame.h } : null
  const toDevice = (e: { clientX: number; clientY: number }) => {
    const el = boxRef.current!.querySelector(video ? 'canvas' : 'img')!; const r = el.getBoundingClientRect()
    return { x: Math.round(((e.clientX - r.left) / r.width) * (dims?.w ?? 1)), y: Math.round(((e.clientY - r.top) / r.height) * (dims?.h ?? 1)) }
  }
  const onDown = (e: React.PointerEvent) => {
    if (!dims) return; boxRef.current?.focus(); const p = toDevice(e); down.current = { ...p, t: Date.now() }
    if (video) { (e.target as Element).setPointerCapture?.(e.pointerId); void req('mirror.touch', { action: 0, ...p }).catch(() => {}) }
  }
  const onMove = (e: React.PointerEvent) => {
    if (!video || !down.current || Date.now() - moveAt.current < 30) return
    moveAt.current = Date.now(); void req('mirror.touch', { action: 2, ...toDevice(e) }).catch(() => {})
  }
  const onUp = (e: React.PointerEvent) => {
    const d = down.current; down.current = null; if (!d || !dims) return
    const p = toDevice(e)
    if (video) return void req('mirror.touch', { action: 1, ...p }).catch((x) => say(x.message))
    const dist = Math.hypot(p.x - d.x, p.y - d.y)
    if (dist < 12) void req('input.tap', { x: p.x, y: p.y }).catch((x) => say(x.message))
    else void req('input.swipe', { x1: d.x, y1: d.y, x2: p.x, y2: p.y, ms: Math.max(400, Date.now() - d.t) }).catch((x) => say(x.message))
  }
  // Wheel scrolls the phone, not the page: a non-passive listener so the page does not move.
  useEffect(() => {
    const el = boxRef.current; if (!el) return
    const stop = (e: WheelEvent) => e.preventDefault()
    el.addEventListener('wheel', stop, { passive: false })
    return () => el.removeEventListener('wheel', stop)
  }, [])
  const wheelAt = useRef(0)
  const onWheel = (e: React.WheelEvent) => {
    if (!dims) return
    const p = toDevice(e)
    if (video) { if (Date.now() - wheelAt.current < 40) return; wheelAt.current = Date.now(); return void req('mirror.scroll', { ...p, dy: Math.max(-1, Math.min(1, -e.deltaY / 100)) }).catch(() => {}) }
    if (Date.now() - wheelAt.current < 400) return // one swipe per wheel gesture
    wheelAt.current = Date.now()
    const dy = Math.max(-dims.h / 3, Math.min(dims.h / 3, -e.deltaY * 2))
    void req('input.swipe', { x1: p.x, y1: p.y, x2: p.x, y2: Math.max(0, Math.min(dims.h, p.y + dy)), ms: 800 }).catch(() => {})
  }
  const flushText = () => { const t = typed.current; typed.current = ''; if (t) void req(video ? 'mirror.text' : 'input.text', { text: t }).catch((x) => say(x.message)) }
  const onKey = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey) return
    if (e.key.length === 1) { e.preventDefault(); typed.current += e.key; clearTimeout(typeTimer.current); typeTimer.current = setTimeout(flushText, video ? 30 : 250); return }
    const code = KEYS[e.key]; if (code === undefined) return
    e.preventDefault(); flushText(); key(code)
  }
  const key = (code: number) => void req(video ? 'mirror.key' : 'input.key', { code }).catch((x) => say(x.message))
  const onPaste = (e: React.ClipboardEvent) => {
    const text = e.clipboardData.getData('text'); if (!text) return
    e.preventDefault()
    if (video) void req('clipboard.set', { text, paste: true }).catch((x) => say(x.message))
    else void req('input.text', { text }).catch((x) => say(x.message))
  }
  const act = async (label: string, fn: () => Promise<unknown>) => { setBusy(label); try { await fn() } catch (e) { say((e as Error).message) } finally { setBusy(null) } }
  const pick = (accept: string, op: 'apk.install' | 'file.push') => {
    const i = document.createElement('input'); i.type = 'file'; i.accept = accept
    i.onchange = () => { const f = i.files?.[0]; if (f) void act(op === 'apk.install' ? 'Installing…' : 'Sending…', async () => { const r = await req(op, { name: f.name }, await f.arrayBuffer()) as { result?: string; path?: string }; say(r.result ?? `Saved to ${r.path}`) }) }
    i.click()
  }
  const toggleSound = () => act(sound ? 'Muting…' : 'Starting sound…', async () => {
    const on = !sound
    if (on && !player.current?.hasAudio) {
      const r = await link.request<{ audio: boolean }>(computerId, 'mirror.start', { serial, quality, audio: true }, undefined, 60_000)
      if (!r.audio) throw new Error('This phone cannot share its sound. Android 11 or newer is needed.')
    }
    player.current?.setVolume(vol); player.current?.setMuted(!on); setSound(on)
  })

  return (
    <div className="cr-phone">
      <div ref={boxRef} className="cr-phone-screen" tabIndex={0} onKeyDown={onKey} onPaste={onPaste} onPointerDown={onDown} onPointerMove={onMove} onPointerUp={onUp} onPointerCancel={onUp} onWheel={onWheel} data-testid="phone-screen" data-mode={mode}>
        <canvas ref={canvasRef} hidden={!video} aria-label={`Live screen of ${serial}`} />
        {mode === 'image' && frame && <img src={frame.url} alt={`Live screen of ${serial}`} draggable={false} />}
        {(mode === 'connecting' || (mode === 'image' && !frame)) && <div className="cr-phone-wait"><Loader2 className="cr-spin" size={18} /> Connecting to the phone…</div>}
      </div>
      {controls && (
        <>
          <div className="cr-phone-keys">
            <button title="Back" onClick={() => key(4)}><ArrowLeft size={15} /></button>
            <button title="Home" onClick={() => key(3)}><Circle size={15} /></button>
            <button title="Recent apps" onClick={() => key(187)}><Square size={14} /></button>
            <button title="Volume down" onClick={() => key(25)}><Volume1 size={15} /></button>
            <button title="Volume up" onClick={() => key(24)}><Volume2 size={15} /></button>
            <button title="Power" onClick={() => key(26)}><Power size={15} /></button>
          </div>
          <div className="cr-phone-tools">
            <button className="cr-btn" disabled={!!busy} onClick={() => act('Saving…', async () => { const f = await link.requestFile(computerId, 'screenshot', { serial }); download(f.blob, f.name) })}><Camera size={14} /> Screenshot</button>
            <button className="cr-btn" disabled={!!busy} onClick={() => act(recording ? 'Finishing…' : 'Starting…', async () => {
              if (!recording) { await req('record.start'); setRecording(true) } else { setRecording(false); const f = await link.requestFile(computerId, 'record.stop', { serial }); download(f.blob, f.name) }
            })}><Video size={14} /> {recording ? 'Stop recording' : 'Record'}</button>
            <button className="cr-btn" onClick={() => boxRef.current?.requestFullscreen()}><Maximize2 size={14} /> Full screen</button>
            <button className="cr-btn" disabled={!!busy} onClick={() => pick('.apk', 'apk.install')}><Package size={14} /> Install APK</button>
            <button className="cr-btn" disabled={!!busy} onClick={() => pick('*/*', 'file.push')}><Upload size={14} /> Send file</button>
            {video && <>
              <button className="cr-btn" disabled={!!busy} title="Paste your computer's clipboard into the phone" onClick={() => act('Pasting…', async () => { const text = await navigator.clipboard.readText(); if (!text) throw new Error('Your clipboard is empty.'); await req('clipboard.set', { text, paste: true }) })}><ClipboardPaste size={14} /> Paste to phone</button>
              <button className="cr-btn" disabled={!!busy} title="Copy the phone's clipboard to this computer" onClick={() => act('Copying…', async () => { const r = await req('clipboard.get') as { text: string }; await navigator.clipboard.writeText(r.text); say(r.text ? `Copied: ${r.text.slice(0, 60)}` : 'The phone clipboard is empty.') })}><ClipboardCopy size={14} /> Copy from phone</button>
              <button className="cr-btn" disabled={!!busy} aria-pressed={sound} onClick={toggleSound}>{sound ? <Volume2 size={14} /> : <VolumeX size={14} />} {sound ? 'Sound on' : 'Sound off'}</button>
              {sound && <input type="range" min={0} max={1} step={0.05} value={vol} aria-label="Volume" title={`Volume ${Math.round(vol * 100)}%`} style={{ width: 90 }} onChange={(e) => { const v = +e.target.value; setVol(v); localStorage.setItem('desknoty.creator.volume', String(v)); player.current?.setVolume(v) }} />}
            </>}
          </div>
          <div className="cr-phone-status" data-testid="phone-status">
            {busy ?? msg ?? (video && size ? `Fast mirror · H.264 ${size.w}×${size.h} · ${fps} fps · click the screen, then type or paste`
              : frame ? `Image stream · ${frame.w}×${frame.h} · quality ${frame.q} · ${frame.ms} ms per frame · click the screen, then type` : '')}
          </div>
        </>
      )}
    </div>
  )
}
