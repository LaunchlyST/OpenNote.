import { useCallback, useEffect, useRef, useState } from 'react'
import { apiUrl } from '../lib/api-base'

export interface Item<D = Record<string, unknown>> {
  id: string; kind: string; projectId: string | null; name: string; data: D
  createdAt: string; updatedAt: string; deletedAt: string | null
}
export type Kind = 'project' | 'phone' | 'group' | 'browser' | 'video' | 'workflow' | 'component'

/** The team workspace being worked in (empty = your own). Sent with every request. */
export const WORKSPACE_KEY = 'desknoty.creator.workspace'
export const workspaceId = () => localStorage.getItem(WORKSPACE_KEY) ?? ''
const wsQuery = () => (workspaceId() ? `ws=${encodeURIComponent(workspaceId())}` : '')
/** A media file's address for <img>/<video> (the session cookie authorises it). */
export const mediaUrl = (id: string, what: 'raw' | 'thumb' = 'raw', download = false) => {
  const q = [wsQuery(), download ? 'download=1' : ''].filter(Boolean).join('&')
  return apiUrl(`/api/creator/media/${id}/${what}${q ? `?${q}` : ''}`)
}
export const creatorUrl = (path: string) => { const q = wsQuery(); return apiUrl(`/api/creator${path}${q ? `${path.includes('?') ? '&' : '?'}${q}` : ''}`) }

/** Upload with progress (fetch cannot report upload progress). */
export function uploadFile(path: string, body: Blob, headers: Record<string, string>, onProgress?: (f: number) => void): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest()
    x.open('POST', apiUrl(`/api/creator${path}`)); x.withCredentials = true
    for (const [k, v] of Object.entries({ ...headers, ...(workspaceId() ? { 'X-Creator-Workspace': workspaceId() } : {}) })) x.setRequestHeader(k, v)
    x.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total)
    x.onload = () => { let d: { error?: string } = {}; try { d = JSON.parse(x.responseText) } catch { /* empty */ } if (x.status < 300) resolve(d); else reject(new Error(d.error ?? `Upload failed (${x.status})`)) }
    x.onerror = () => reject(new Error('Upload failed: connection lost.'))
    x.send(body)
  })
}

export async function api<T = unknown>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const { json, ...rest } = init
  const ws: Record<string, string> = workspaceId() ? { 'X-Creator-Workspace': workspaceId() } : {}
  const res = await fetch(apiUrl(`/api/creator${path}`), {
    credentials: 'include', ...rest,
    headers: json === undefined ? { ...ws, ...(rest.headers as Record<string, string>) } : { 'Content-Type': 'application/json', ...ws, ...(rest.headers as Record<string, string>) },
    body: json === undefined ? rest.body : JSON.stringify(json),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`)
  return data as T
}

/** A list of the signed-in user's items of one kind, with create/update/delete that keep the list in sync. */
export function useItems<D = Record<string, unknown>>(kind: Kind, opts: { bin?: boolean } = {}) {
  const [items, setItems] = useState<Item<D>[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const reload = useCallback(async () => {
    try { setItems((await api<{ items: Item<D>[] }>(`/items/${kind}${opts.bin ? '?bin=1' : ''}`)).items); setError(null) }
    catch (e) { setError((e as Error).message) }
  }, [kind, opts.bin])
  useEffect(() => { void reload() }, [reload])
  const create = async (name: string, data: Partial<D> = {}, extra: { projectId?: string | null; count?: number } = {}) => {
    const r = await api<{ items: Item<D>[] }>(`/items/${kind}`, { method: 'POST', json: { name, data, ...extra } })
    setItems((l) => [...(l ?? []), ...r.items]); return r.items
  }
  const update = async (id: string, patch: { name?: string; data?: D; projectId?: string; log?: string }) => {
    const r = await api<{ item: Item<D> }>(`/items/${kind}/${id}`, { method: 'PATCH', json: patch })
    setItems((l) => (l ?? []).map((x) => (x.id === id ? r.item : x))); return r.item
  }
  const remove = async (id: string) => { await api(`/items/${kind}/${id}`, { method: 'DELETE' }); setItems((l) => (l ?? []).filter((x) => x.id !== id)) }
  const restore = async (id: string) => { await api(`/items/${kind}/${id}/restore`, { method: 'POST' }); setItems((l) => (l ?? []).filter((x) => x.id !== id)) }
  const duplicate = async (id: string) => { const r = await api<{ item: Item<D> }>(`/items/${kind}/${id}/duplicate`, { method: 'POST' }); setItems((l) => [...(l ?? []), r.item]); return r.item }
  return { items, error, reload, create, update, remove, restore, duplicate, setItems }
}

/** Saves `value` automatically, 600 ms after the last change. */
export function useAutosave<T>(value: T, save: (v: T) => Promise<unknown>, enabled = true) {
  const [state, setState] = useState<'saved' | 'saving' | 'error'>('saved')
  const first = useRef(true)
  const saveRef = useRef(save); saveRef.current = save
  useEffect(() => {
    if (!enabled) return
    if (first.current) { first.current = false; return }
    setState('saving')
    const t = setTimeout(() => { saveRef.current(value).then(() => setState('saved'), () => setState('error')) }, 600)
    return () => clearTimeout(t)
  }, [value, enabled])
  return state
}

/* ------------------------------------------------------------------ */
/* Live connection to the user's desktop companions                    */
/* ------------------------------------------------------------------ */

export interface Device { serial: string; state: string; model: string; android?: string; abi?: string; size?: string; booted?: boolean; avd?: string }
export interface FrameEvent { serial: string; w: number; h: number; q: number; ms: number; url: string }
/** One packet of the fast (H.264 / Opus) mirror. kind: config | key | delta | audio.config | audio | audio.off */
export interface MirrorPacket { serial: string; kind: string; pts?: number; w?: number; h?: number; reason?: string; bytes: Uint8Array }
export interface LinkEvent { t: string; serial?: string; reason?: string; computerId?: string; type?: string; id?: string; text?: string; [k: string]: unknown }
type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
type FileResult = { blob: Blob; name: string; type: string }

class CompanionLink {
  ws: WebSocket | null = null
  online = new Set<string>()
  private pending = new Map<string, Pending>()
  private frameSubs = new Set<(f: FrameEvent) => void>()
  private mirrorSubs = new Set<(p: MirrorPacket) => void>()
  private eventSubs = new Set<(e: LinkEvent) => void>()
  private stateSubs = new Set<() => void>()
  private queue: Array<string | ArrayBuffer> = []
  private retry = 1000
  ready = false

  connect() {
    if (this.ws && this.ws.readyState <= 1) return
    const url = apiUrl(`/api/creator/ws/browser${wsQuery() ? `?${wsQuery()}` : ''}`).replace(/^http/, 'ws')
    const abs = url.startsWith('ws') ? url : `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${url}`
    const ws = new WebSocket(abs); ws.binaryType = 'arraybuffer'; this.ws = ws
    ws.onopen = () => { this.ready = true; this.retry = 1000; for (const m of this.queue.splice(0)) ws.send(m); this.emit() }
    ws.onclose = () => { this.ready = false; this.online.clear(); this.emit(); setTimeout(() => this.connect(), this.retry); this.retry = Math.min(this.retry * 2, 15000) }
    ws.onmessage = (ev) => {
      if (ev.data instanceof ArrayBuffer) {
        const dv = new DataView(ev.data); const n = dv.getUint32(0)
        const h = JSON.parse(new TextDecoder().decode(new Uint8Array(ev.data, 4, n)))
        const bytes = new Uint8Array(ev.data, 4 + n)
        if (h.t === 'frame') {
          const url = URL.createObjectURL(new Blob([bytes], { type: 'image/jpeg' }))
          for (const s of this.frameSubs) s({ serial: h.serial, w: h.w, h: h.h, q: h.q, ms: h.ms, url })
          setTimeout(() => URL.revokeObjectURL(url), 5000)
        } else if (h.t === 'v') {
          const p: MirrorPacket = { serial: h.serial, kind: h.kind, pts: h.pts, w: h.w, h: h.h, reason: h.reason, bytes: bytes.slice() }
          for (const s of this.mirrorSubs) s(p)
        } else if (h.t === 'res') this.settle(h.id, h.ok, { blob: new Blob([bytes], { type: h.file?.type }), name: h.file?.name, type: h.file?.type }, h.error)
        return
      }
      const m = JSON.parse(String(ev.data))
      if (m.t === 'hello') { this.online = new Set(m.computers); this.emit() }
      else if (m.t === 'computer') { if (m.online) this.online.add(m.computerId); else this.online.delete(m.computerId); this.emit() }
      else if (m.t === 'res') this.settle(m.id, m.ok, m.data, m.error)
      else for (const s of this.eventSubs) s(m)
    }
  }
  private settle(id: string, ok: boolean, data: unknown, error?: string) {
    const p = this.pending.get(id); if (!p) return
    clearTimeout(p.timer); this.pending.delete(id)
    if (ok) p.resolve(data); else p.reject(new Error(error ?? 'Failed.'))
  }
  private send(m: string | ArrayBuffer) { if (this.ws?.readyState === 1) this.ws.send(m); else { this.queue.push(m); this.connect() } }
  request<T = unknown>(computerId: string, op: string, args: Record<string, unknown> = {}, file?: ArrayBuffer, timeoutMs = 120_000): Promise<T> {
    const id = crypto.randomUUID()
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('The computer did not answer in time.')) }, timeoutMs)
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer })
      const header = JSON.stringify({ t: 'req', id, computerId, op, args })
      if (!file) return this.send(header)
      const h = new TextEncoder().encode(header); const out = new Uint8Array(4 + h.length + file.byteLength)
      new DataView(out.buffer).setUint32(0, h.length); out.set(h, 4); out.set(new Uint8Array(file), 4 + h.length)
      this.send(out.buffer)
    })
  }
  /** A request whose answer streams back as events (AI chat) before the final reply. */
  stream<T = unknown>(computerId: string, op: string, args: Record<string, unknown>, onPiece: (e: LinkEvent) => void, timeoutMs = 600_000): Promise<T> {
    const id = crypto.randomUUID()
    const off = this.onEvent((e) => { if (e.id === id) onPiece(e) })
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); off(); reject(new Error('The computer did not answer in time.')) }, timeoutMs)
      this.pending.set(id, { resolve: (v) => { off(); resolve(v as T) }, reject: (e) => { off(); reject(e) }, timer })
      this.send(JSON.stringify({ t: 'req', id, computerId, op, args }))
    })
  }
  requestFile(computerId: string, op: string, args: Record<string, unknown>) { return this.request<FileResult>(computerId, op, args) }
  onFrame(fn: (f: FrameEvent) => void) { this.frameSubs.add(fn); return () => { this.frameSubs.delete(fn) } }
  onMirror(fn: (p: MirrorPacket) => void) { this.mirrorSubs.add(fn); return () => { this.mirrorSubs.delete(fn) } }
  onEvent(fn: (e: LinkEvent) => void) { this.eventSubs.add(fn); return () => { this.eventSubs.delete(fn) } }
  onState(fn: () => void) { this.stateSubs.add(fn); return () => { this.stateSubs.delete(fn) } }
  private emit() { for (const s of this.stateSubs) s() }
}
export const link = new CompanionLink()

export function useLink() {
  const [, force] = useState(0)
  useEffect(() => { link.connect(); return link.onState(() => force((n) => n + 1)) }, [])
  return link
}

/** Live workspace events from the server (task, post, media, notice). */
export function useLive(types: string[], fn: (e: LinkEvent) => void) {
  const ref = useRef(fn); ref.current = fn
  const key = types.join(',')
  useEffect(() => { link.connect(); return link.onEvent((e) => { if (e.t === 'evt' && key.split(',').includes(String(e.type))) ref.current(e) }) }, [key])
}

/** GET a JSON endpoint, with reload; `deps` re-fetch it. */
export function useApi<T>(path: string | null, deps: unknown[] = []) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const reload = useCallback(async () => {
    if (!path) return
    setLoading(true)
    try { setData(await api<T>(path)); setError(null) } catch (e) { setError((e as Error).message) } finally { setLoading(false) }
  }, [path]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void reload() }, [reload, ...deps]) // eslint-disable-line react-hooks/exhaustive-deps
  return { data, error, loading, reload, setData }
}

export function download(blob: Blob, name: string) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000)
}

export const fmtBytes = (n: number) => (n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(n > 1e8 ? 0 : 1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`)
export const fmtDur = (s: number) => { s = Math.max(0, s || 0); const m = Math.floor(s / 60); return `${m}:${String(Math.floor(s % 60)).padStart(2, '0')}` }
export const fmtTime = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : 'Never')
