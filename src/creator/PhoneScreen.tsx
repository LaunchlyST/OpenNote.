import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, Circle, Square, Volume1, Volume2, Power, Camera, Video, Maximize2, Upload, Package, Loader2 } from 'lucide-react'
import { link, download } from './api'

const KEYS: Record<string, number> = { Enter: 66, Backspace: 67, Tab: 61, Escape: 111, ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22, Delete: 112, Home: 122, End: 123 }
export const QUALITY = { low: { width: 360, quality: 40, fps: 2 }, medium: { width: 540, quality: 60, fps: 4 }, high: { width: 900, quality: 80, fps: 8 } }
export type Quality = keyof typeof QUALITY

/** One live Android screen. Every pixel comes from the real phone; every tap and key goes to it. */
export function PhoneScreen({ computerId, serial, quality = 'medium', controls = true, onError }: {
  computerId: string; serial: string; quality?: Quality; controls?: boolean; onError?: (m: string) => void
}) {
  const [frame, setFrame] = useState<{ url: string; w: number; h: number; ms: number; q: number } | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [recording, setRecording] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const down = useRef<{ x: number; y: number; t: number } | null>(null)
  const typed = useRef(''); const typeTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const say = (m: string) => { setMsg(m); onError?.(m); setTimeout(() => setMsg(null), 4000) }
  const req = (op: string, args: Record<string, unknown> = {}, file?: ArrayBuffer) => link.request(computerId, op, { serial, ...args }, file, file ? 900_000 : 120_000)

  useEffect(() => {
    const off = link.onFrame((f) => { if (f.serial === serial) setFrame({ url: f.url, w: f.w, h: f.h, ms: f.ms, q: f.q }) })
    link.request(computerId, 'stream.start', { serial, ...QUALITY[quality] }).catch((e) => say(e.message))
    return () => { off(); link.request(computerId, 'stream.stop', { serial }).catch(() => {}) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [computerId, serial])
  useEffect(() => { link.request(computerId, 'stream.quality', { serial, ...QUALITY[quality] }).catch(() => {}) }, [computerId, serial, quality])

  const toDevice = (e: { clientX: number; clientY: number }) => {
    const r = boxRef.current!.querySelector('img')!.getBoundingClientRect()
    return { x: Math.round(((e.clientX - r.left) / r.width) * (frame?.w ?? 1)), y: Math.round(((e.clientY - r.top) / r.height) * (frame?.h ?? 1)) }
  }
  const onDown = (e: React.PointerEvent) => { if (!frame) return; boxRef.current?.focus(); down.current = { ...toDevice(e), t: Date.now() } }
  const onUp = (e: React.PointerEvent) => {
    const d = down.current; down.current = null; if (!d || !frame) return
    const p = toDevice(e); const dist = Math.hypot(p.x - d.x, p.y - d.y)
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
    if (Date.now() - wheelAt.current < 400) return // one swipe per wheel gesture
    wheelAt.current = Date.now()
    if (!frame) return
    const p = toDevice(e); const dy = Math.max(-frame.h / 3, Math.min(frame.h / 3, -e.deltaY * 2))
    void req('input.swipe', { x1: p.x, y1: p.y, x2: p.x, y2: Math.max(0, Math.min(frame.h, p.y + dy)), ms: 800 }).catch(() => {})
  }
  const flushText = () => { const t = typed.current; typed.current = ''; if (t) void req('input.text', { text: t }).catch((x) => say(x.message)) }
  const onKey = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey) return
    if (e.key.length === 1) { e.preventDefault(); typed.current += e.key; clearTimeout(typeTimer.current); typeTimer.current = setTimeout(flushText, 250); return }
    const code = KEYS[e.key]; if (code === undefined) return
    e.preventDefault(); flushText(); void req('input.key', { code }).catch((x) => say(x.message))
  }
  const key = (code: number) => void req('input.key', { code }).catch((x) => say(x.message))
  const act = async (label: string, fn: () => Promise<unknown>) => { setBusy(label); try { await fn() } catch (e) { say((e as Error).message) } finally { setBusy(null) } }
  const pick = (accept: string, op: 'apk.install' | 'file.push') => {
    const i = document.createElement('input'); i.type = 'file'; i.accept = accept
    i.onchange = () => { const f = i.files?.[0]; if (f) void act(op === 'apk.install' ? 'Installing…' : 'Sending…', async () => { const r = await req(op, { name: f.name }, await f.arrayBuffer()) as { result?: string; path?: string }; say(r.result ?? `Saved to ${r.path}`) }) }
    i.click()
  }

  return (
    <div className="cr-phone">
      <div ref={boxRef} className="cr-phone-screen" tabIndex={0} onKeyDown={onKey} onPointerDown={onDown} onPointerUp={onUp} onWheel={onWheel} data-testid="phone-screen">
        {frame ? <img src={frame.url} alt={`Live screen of ${serial}`} draggable={false} /> : <div className="cr-phone-wait"><Loader2 className="cr-spin" size={18} /> Connecting to the phone…</div>}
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
          </div>
          <div className="cr-phone-status">
            {busy ?? msg ?? (frame ? `${frame.w}×${frame.h} · quality ${frame.q} · ${frame.ms} ms per frame · click the screen, then type` : '')}
          </div>
        </>
      )}
    </div>
  )
}
