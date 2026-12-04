import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Upload, FolderPlus, Folder, Image as ImageIcon, Film, Music, Star, Trash2, RotateCcw, Download, Copy, Send, Wand2, Grid2x2, List, Search, ChevronRight, HardDrive, FileArchive, MoreHorizontal, X } from 'lucide-react'
import { api, creatorUrl, download, fmtBytes, fmtDur, mediaUrl, uploadFile, useApi, useLive } from './api'
import { Dialog, Empty, confirmAction, useCreator } from './screens'

export interface MediaItem { id: string; parentId: string | null; isFolder: boolean; name: string; mime: string; kind: 'folder' | 'image' | 'video' | 'audio'; size: number; meta: { width?: number; height?: number; duration?: number }; starred: boolean; hasThumb: boolean; createdAt: string; updatedAt: string; deletedAt: string | null }
interface FolderRow { id: string; parentId: string | null; name: string }
type Place = 'files' | 'starred' | 'image' | 'video' | 'audio' | 'bin'
const ACCEPT = 'image/*,video/*,audio/*'
const KIND_ICON = { folder: Folder, image: ImageIcon, video: Film, audio: Music }

/** Reads size/duration and makes a JPEG thumbnail in the browser, so uploads show a preview at once. */
async function probeFile(file: File): Promise<{ meta: Record<string, number>; thumb?: Blob }> {
  const url = URL.createObjectURL(file)
  const toJpeg = (src: CanvasImageSource, w: number, h: number) => {
    const s = Math.min(1, 480 / Math.max(w, h)); const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s))
    c.getContext('2d')!.drawImage(src, 0, 0, c.width, c.height)
    return new Promise<Blob | undefined>((r) => c.toBlob((b) => r(b ?? undefined), 'image/jpeg', 0.8))
  }
  try {
    if (file.type.startsWith('video/')) {
      const v = document.createElement('video'); v.muted = true; v.preload = 'auto'; v.src = url
      await new Promise((ok, bad) => { v.onloadeddata = ok; v.onerror = bad; setTimeout(bad, 15000) })
      v.currentTime = Math.min(1, (v.duration || 2) / 3)
      await new Promise((ok) => { v.onseeked = ok; setTimeout(ok, 5000) })
      return { meta: { width: v.videoWidth, height: v.videoHeight, duration: v.duration }, thumb: await toJpeg(v, v.videoWidth, v.videoHeight) }
    }
    if (file.type.startsWith('audio/')) {
      const a = document.createElement('audio'); a.src = url
      await new Promise((ok, bad) => { a.onloadedmetadata = ok; a.onerror = bad; setTimeout(bad, 10000) })
      return { meta: { duration: a.duration } }
    }
    const img = await createImageBitmap(file)
    return { meta: { width: img.width, height: img.height } }
  } catch { return { meta: {} } } finally { URL.revokeObjectURL(url) }
}

interface UploadJob { id: string; name: string; progress: number; error?: string; done?: boolean }

export function useUploader(folderId: string | null, onDone: () => void) {
  const [jobs, setJobs] = useState<UploadJob[]>([])
  const upload = useCallback(async (files: File[]) => {
    const list = files.map((f) => ({ id: crypto.randomUUID(), name: f.name, progress: 0 }))
    setJobs((j) => [...j.filter((x) => !x.done), ...list])
    for (const [i, f] of files.entries()) {
      const job = list[i]
      const set = (p: Partial<UploadJob>) => setJobs((all) => all.map((x) => (x.id === job.id ? { ...x, ...p } : x)))
      try {
        const { meta, thumb } = await probeFile(f)
        const r = await uploadFile('/media/upload', f, { 'Content-Type': 'application/octet-stream', 'X-File-Name': encodeURIComponent(f.name), 'X-Folder-Id': folderId ?? '', 'X-Media-Meta': encodeURIComponent(JSON.stringify(meta)) }, (p) => set({ progress: p })) as { item: MediaItem }
        if (thumb) await uploadFile(`/media/${r.item.id}/thumb`, thumb, { 'Content-Type': 'image/jpeg' }).catch(() => {})
        set({ progress: 1, done: true })
      } catch (e) { set({ error: (e as Error).message, done: true }) }
    }
    onDone()
  }, [folderId, onDone])
  return { jobs, upload, clear: () => setJobs((j) => j.filter((x) => !x.done)) }
}

export function Thumb({ item, size = 'md' }: { item: MediaItem; size?: 'sm' | 'md' }) {
  const Icon = KIND_ICON[item.kind] ?? Folder
  const [broken, setBroken] = useState(false)
  if (item.isFolder || !item.hasThumb || broken) return <div className={`cr-thumb cr-thumb-${size} is-icon`}><Icon size={size === 'sm' ? 16 : 28} /></div>
  return (
    <div className={`cr-thumb cr-thumb-${size}`}>
      <img src={mediaUrl(item.id, 'thumb')} alt="" loading="lazy" onError={() => setBroken(true)} />
      {item.kind === 'video' && item.meta.duration ? <span className="cr-thumb-dur">{fmtDur(item.meta.duration)}</span> : null}
    </div>
  )
}

function useFolders() {
  const f = useApi<{ items: FolderRow[] }>('/media/folders')
  const byId = useMemo(() => new Map((f.data?.items ?? []).map((x) => [x.id, x])), [f.data])
  const pathOf = (id: string | null) => { const out: FolderRow[] = []; let cur = id ? byId.get(id) : undefined; while (cur && out.length < 50) { out.unshift(cur); cur = cur.parentId ? byId.get(cur.parentId) : undefined } return out }
  return { folders: f.data?.items ?? [], reload: f.reload, pathOf }
}

function FolderTree({ folders, current, onOpen, parent = null, depth = 0 }: { folders: FolderRow[]; current: string | null; onOpen: (id: string) => void; parent?: string | null; depth?: number }) {
  const kids = folders.filter((f) => f.parentId === parent)
  if (!kids.length || depth > 8) return null
  return <>{kids.map((f) => (
    <div key={f.id}>
      <button className={`cr-place${current === f.id ? ' is-active' : ''}`} style={{ paddingLeft: 10 + depth * 14 }} onClick={() => onOpen(f.id)}><Folder size={14} /> <span>{f.name}</span></button>
      <FolderTree folders={folders} current={current} onOpen={onOpen} parent={f.id} depth={depth + 1} />
    </div>
  ))}</>
}

export function MediaScreen() {
  const [place, setPlace] = useState<Place>('files')
  const [folder, setFolder] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [sort, setSort] = useState('name')
  const [dir, setDir] = useState<'asc' | 'desc'>('asc')
  const [view, setView] = useState<'grid' | 'list'>(() => (localStorage.getItem('desknoty.creator.mediaView') as 'grid' | 'list') ?? 'grid')
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [open, setOpen] = useState<MediaItem | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; item: MediaItem } | null>(null)
  const [moving, setMoving] = useState<string[] | null>(null)
  const [converting, setConverting] = useState<MediaItem | null>(null)
  const [sending, setSending] = useState<string[] | null>(null)
  const [drag, setDrag] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const fileInput = useRef<HTMLInputElement>(null)
  const zipInput = useRef<HTMLInputElement>(null)
  const { folders, reload: reloadFolders, pathOf } = useFolders()
  useEffect(() => { localStorage.setItem('desknoty.creator.mediaView', view) }, [view])

  const query = useMemo(() => {
    const p = new URLSearchParams({ sort, dir })
    if (place === 'bin') p.set('bin', '1')
    else if (place === 'files') { if (folder) p.set('folder', folder) } else { p.set('type', place); p.set('everywhere', '1') }
    if (q.trim()) p.set('q', q.trim())
    return `/media?${p}`
  }, [place, folder, q, sort, dir])
  const list = useApi<{ items: MediaItem[] }>(query)
  const usage = useApi<{ byKind: { kind: string; bin: number; n: number; bytes: number }[]; disk: { free: number; total: number } | null; warnAtGB: number; maxUploadMB: number; hosted: boolean }>('/media/usage')
  const reloadAll = useCallback(() => { void list.reload(); void usage.reload(); void reloadFolders() }, [list, usage, reloadFolders])
  useLive(['media'], () => { void list.reload(); void usage.reload() })
  const up = useUploader(place === 'files' ? folder : null, reloadAll)
  const items = list.data?.items ?? []
  const selected = items.filter((x) => sel.has(x.id))
  useEffect(() => { setSel(new Set()) }, [query])

  const flash = (t: string) => { setMsg(t); setTimeout(() => setMsg(null), 4000) }
  const run = async (fn: () => Promise<unknown>, ok?: string) => { try { await fn(); if (ok) flash(ok); reloadAll() } catch (e) { flash((e as Error).message) } }
  const bulk = (action: string, extra: Record<string, unknown> = {}) => run(() => api('/media/bulk', { method: 'POST', json: { ids: [...sel], action, ...extra } }).then(() => setSel(new Set())))
  const openItem = (it: MediaItem) => { if (it.deletedAt) return; if (it.isFolder) { setPlace('files'); setFolder(it.id); setQ('') } else setOpen(it) }
  const rename = (it: MediaItem) => { const n = prompt('New name', it.name); if (n && n !== it.name) void run(() => api(`/media/${it.id}`, { method: 'PATCH', json: { name: n } })) }
  const remove = (ids: string[]) => { if (confirmAction(`Move ${ids.length} item(s) to the recycle bin? You can restore them later.`)) void run(() => api('/media/bulk', { method: 'POST', json: { ids, action: 'delete' } }).then(() => setSel(new Set())), 'Moved to the recycle bin.') }
  const exportZip = async (ids: string[]) => {
    try {
      const r = await fetch(creatorUrl('/media/export'), { method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }) })
      if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? 'Export failed.')
      download(await r.blob(), `desknoty-media-${new Date().toISOString().slice(0, 10)}.zip`)
    } catch (e) { flash((e as Error).message) }
  }
  const importZip = async (f: File) => { try { const r = await uploadFile('/media/import', f, { 'Content-Type': 'application/zip', 'X-Folder-Id': folder ?? '' }) as { added: number; skipped: number }; flash(`Imported ${r.added} file(s)${r.skipped ? `, skipped ${r.skipped}` : ''}.`); reloadAll() } catch (e) { flash((e as Error).message) } }
  const purge = (ids: string[]) => { if (confirmAction(ids.length ? `Delete ${ids.length} item(s) forever? This cannot be undone.` : 'Empty the recycle bin? Everything in it is deleted forever.')) void run(() => api('/media/bin/purge', { method: 'POST', json: { ids, confirm: 'DELETE' } }).then(() => setSel(new Set())), 'Deleted permanently.') }

  const totals = usage.data?.byKind ?? []
  const used = totals.filter((t) => !t.bin).reduce((a, b) => a + b.bytes, 0)
  const binBytes = totals.filter((t) => t.bin).reduce((a, b) => a + b.bytes, 0)
  const warn = usage.data?.warnAtGB ? used > usage.data.warnAtGB * 1e9 : false
  const crumbs = place === 'files' ? pathOf(folder) : []
  const placeLabel = { files: 'All files', starred: 'Starred', image: 'Images', video: 'Videos', audio: 'Audio', bin: 'Recycle bin' }[place]

  return (
    <div className="cr-media" onClick={() => setMenu(null)}>
      <aside className="cr-media-side">
        {(['files', 'starred', 'image', 'video', 'audio'] as Place[]).map((p) => {
          const Icon = { files: HardDrive, starred: Star, image: ImageIcon, video: Film, audio: Music, bin: Trash2 }[p]
          return <button key={p} className={`cr-place${place === p && (p !== 'files' || !folder) ? ' is-active' : ''}`} onClick={() => { setPlace(p); setFolder(null) }}><Icon size={14} /> <span>{{ files: 'All files', starred: 'Starred', image: 'Images', video: 'Videos', audio: 'Audio' }[p as 'files']}</span></button>
        })}
        <div className="cr-place-title">Folders</div>
        <FolderTree folders={folders} current={place === 'files' ? folder : null} onOpen={(id) => { setPlace('files'); setFolder(id) }} />
        <button className={`cr-place${place === 'bin' ? ' is-active' : ''}`} onClick={() => { setPlace('bin'); setFolder(null) }}><Trash2 size={14} /> <span>Recycle bin</span>{binBytes > 0 && <em>{fmtBytes(binBytes)}</em>}</button>
        <div className={`cr-storage${warn ? ' is-warn' : ''}`} data-testid="media-storage">
          <b>Storage</b>
          <div className="cr-small">{fmtBytes(used)} in {totals.filter((t) => !t.bin).reduce((a, b) => a + b.n, 0)} files</div>
          {usage.data?.disk && <div className="cr-bar"><span style={{ width: `${Math.min(100, ((usage.data.disk.total - usage.data.disk.free) / usage.data.disk.total) * 100)}%` }} /></div>}
          {usage.data?.disk && <div className="cr-small">{fmtBytes(usage.data.disk.free)} free on the server disk</div>}
          {['image', 'video', 'audio'].map((k) => { const t = totals.find((x) => x.kind === k && !x.bin); return t ? <div key={k} className="cr-small">{k}: {t.n} · {fmtBytes(t.bytes)}</div> : null })}
          {warn && <div className="cr-small cr-bad">Over your {usage.data?.warnAtGB} GB warning level (Settings).</div>}
        </div>
      </aside>

      <div className={`cr-media-main${drag ? ' is-drag' : ''}`}
        onDragOver={(e) => { if (place === 'files' && e.dataTransfer.types.includes('Files')) { e.preventDefault(); setDrag(true) } }}
        onDragLeave={(e) => { if (e.currentTarget === e.target) setDrag(false) }}
        onDrop={(e) => { e.preventDefault(); setDrag(false); if (place === 'files' && e.dataTransfer.files.length) void up.upload([...e.dataTransfer.files]) }}>
        <div className="cr-toolbar">
          {place !== 'bin' && <>
            <button className="cr-btn cr-btn-primary" onClick={() => fileInput.current?.click()} disabled={place !== 'files'} title={place !== 'files' ? 'Open a folder or All files to upload' : ''}><Upload size={14} /> Upload</button>
            <button className="cr-btn" disabled={place !== 'files'} onClick={() => { const n = prompt('Folder name'); if (n) void run(() => api('/media/folders', { method: 'POST', json: { name: n, parentId: folder } })) }}><FolderPlus size={14} /> New folder</button>
            <button className="cr-btn" disabled={place !== 'files'} onClick={() => zipInput.current?.click()}><FileArchive size={14} /> Import zip</button>
            <button className="cr-btn" onClick={() => void exportZip([])}><Download size={14} /> Export all</button>
          </>}
          {place === 'bin' && <button className="cr-btn cr-btn-danger" disabled={!items.length} onClick={() => purge([])}><Trash2 size={14} /> Empty bin</button>}
          <div className="cr-search"><Search size={14} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${placeLabel.toLowerCase()}`} aria-label="Search media" /></div>
          <select value={`${sort}:${dir}`} onChange={(e) => { const [s, d] = e.target.value.split(':'); setSort(s); setDir(d as 'asc') }} aria-label="Sort">
            <option value="name:asc">Name A–Z</option><option value="name:desc">Name Z–A</option><option value="date:desc">Newest</option><option value="date:asc">Oldest</option>
            <option value="size:desc">Largest</option><option value="size:asc">Smallest</option><option value="type:asc">Type</option>
          </select>
          <button className={`cr-icon-btn${view === 'grid' ? ' is-on' : ''}`} onClick={() => setView('grid')} aria-label="Grid view"><Grid2x2 size={15} /></button>
          <button className={`cr-icon-btn${view === 'list' ? ' is-on' : ''}`} onClick={() => setView('list')} aria-label="List view"><List size={15} /></button>
          <input ref={fileInput} type="file" multiple accept={ACCEPT} hidden onChange={(e) => { if (e.target.files?.length) void up.upload([...e.target.files]); e.target.value = '' }} />
          <input ref={zipInput} type="file" accept=".zip,application/zip" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void importZip(f); e.target.value = '' }} />
        </div>

        <div className="cr-crumbs">
          <button className="cr-link" onClick={() => setFolder(null)}>{placeLabel}</button>
          {crumbs.map((c) => <span key={c.id}><ChevronRight size={12} /> <button className="cr-link" onClick={() => setFolder(c.id)}>{c.name}</button></span>)}
        </div>

        {sel.size > 0 && (
          <div className="cr-bulk" data-testid="media-bulk">
            <b>{sel.size} selected</b>
            {place === 'bin' ? <>
              <button className="cr-btn" onClick={() => void bulk('restore')}><RotateCcw size={14} /> Restore</button>
              <button className="cr-btn cr-btn-danger" onClick={() => purge([...sel])}><Trash2 size={14} /> Delete forever</button>
            </> : <>
              <button className="cr-btn" onClick={() => setMoving([...sel])}><Folder size={14} /> Move</button>
              <button className="cr-btn" onClick={() => void bulk('duplicate')}><Copy size={14} /> Duplicate</button>
              <button className="cr-btn" onClick={() => void bulk(selected.every((x) => x.starred) ? 'unstar' : 'star')}><Star size={14} /> {selected.every((x) => x.starred) ? 'Unstar' : 'Star'}</button>
              <button className="cr-btn" onClick={() => void exportZip([...sel])}><Download size={14} /> Zip</button>
              <button className="cr-btn" disabled={!selected.some((x) => !x.isFolder)} onClick={() => setSending(selected.filter((x) => !x.isFolder).map((x) => x.id))}><Send size={14} /> Send to phones</button>
              <button className="cr-btn cr-btn-danger" onClick={() => remove([...sel])}><Trash2 size={14} /> Delete</button>
            </>}
            <button className="cr-icon-btn" aria-label="Clear selection" onClick={() => setSel(new Set())}><X size={14} /></button>
          </div>
        )}

        {up.jobs.length > 0 && (
          <div className="cr-uploads">
            {up.jobs.map((j) => <div key={j.id} className="cr-upload"><span>{j.name}</span>{j.error ? <span className="cr-bad">{j.error}</span> : <div className="cr-bar"><span style={{ width: `${Math.round(j.progress * 100)}%` }} /></div>}</div>)}
            {up.jobs.every((j) => j.done) && <button className="cr-link" onClick={up.clear}>Clear</button>}
          </div>
        )}
        {msg && <div className="cr-note" role="status">{msg}</div>}
        {list.error && <div className="cr-note cr-bad">{list.error}</div>}

        {!list.data ? <p className="cr-muted">Loading…</p> : !items.length ? (
          <Empty title={place === 'bin' ? 'The recycle bin is empty' : q ? 'Nothing matches' : 'No media here yet'}>
            {place === 'files' && !q && <p>Drag images, videos or audio here, or use Upload. Up to {usage.data?.maxUploadMB ?? '…'} MB per file.</p>}
          </Empty>
        ) : view === 'grid' ? (
          <div className="cr-grid-media" data-testid="media-grid">
            {items.map((it) => (
              <div key={it.id} className={`cr-tile${sel.has(it.id) ? ' is-sel' : ''}`} onDoubleClick={() => openItem(it)} onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, item: it }) }}
                draggable={!it.deletedAt} onDragStart={(e) => e.dataTransfer.setData('text/x-desknoty-media', JSON.stringify(sel.has(it.id) ? [...sel] : [it.id]))}
                onDragOver={(e) => { if (it.isFolder && e.dataTransfer.types.includes('text/x-desknoty-media')) e.preventDefault() }}
                onDrop={(e) => { const ids = JSON.parse(e.dataTransfer.getData('text/x-desknoty-media') || '[]') as string[]; if (it.isFolder && ids.length && !ids.includes(it.id)) { e.preventDefault(); e.stopPropagation(); void run(() => api('/media/bulk', { method: 'POST', json: { ids, action: 'move', parentId: it.id } }), `Moved into ${it.name}.`) } }}>
                <input type="checkbox" className="cr-tile-check" checked={sel.has(it.id)} onChange={() => setSel((s) => { const n = new Set(s); if (n.has(it.id)) n.delete(it.id); else n.add(it.id); return n })} aria-label={`Select ${it.name}`} />
                <button className="cr-tile-body" onClick={() => openItem(it)} title={it.name}>
                  <Thumb item={it} />
                  <span className="cr-tile-name">{it.starred && <Star size={11} className="cr-star" />}{it.name}</span>
                  <span className="cr-small">{it.isFolder ? 'Folder' : `${fmtBytes(it.size)}${it.meta.width ? ` · ${it.meta.width}×${it.meta.height}` : ''}`}</span>
                </button>
                <button className="cr-icon-btn cr-tile-more" aria-label="More" onClick={(e) => { e.stopPropagation(); setMenu({ x: e.clientX, y: e.clientY, item: it }) }}><MoreHorizontal size={14} /></button>
              </div>
            ))}
          </div>
        ) : (
          <table className="cr-table" data-testid="media-list">
            <thead><tr><th style={{ width: 28 }}><input type="checkbox" checked={sel.size === items.length} onChange={(e) => setSel(e.target.checked ? new Set(items.map((x) => x.id)) : new Set())} aria-label="Select all" /></th><th>Name</th><th>Type</th><th>Size</th><th>{place === 'bin' ? 'Deleted' : 'Added'}</th><th /></tr></thead>
            <tbody>{items.map((it) => (
              <tr key={it.id} onContextMenu={(e) => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, item: it }) }} onDoubleClick={() => openItem(it)}>
                <td><input type="checkbox" checked={sel.has(it.id)} onChange={() => setSel((s) => { const n = new Set(s); if (n.has(it.id)) n.delete(it.id); else n.add(it.id); return n })} aria-label={`Select ${it.name}`} /></td>
                <td><button className="cr-link cr-row-name" onClick={() => openItem(it)}><Thumb item={it} size="sm" /> {it.name}</button></td>
                <td className="cr-muted">{it.isFolder ? 'Folder' : it.mime}</td>
                <td className="cr-muted">{it.isFolder ? '' : fmtBytes(it.size)}</td>
                <td className="cr-muted">{new Date(it.deletedAt ?? it.createdAt).toLocaleDateString()}</td>
                <td><button className="cr-icon-btn" aria-label="More" onClick={(e) => { e.stopPropagation(); setMenu({ x: e.clientX, y: e.clientY, item: it }) }}><MoreHorizontal size={14} /></button></td>
              </tr>
            ))}</tbody>
          </table>
        )}
        {drag && <div className="cr-drop-hint"><Upload size={28} /> Drop to upload{folder ? ` into ${pathOf(folder).slice(-1)[0]?.name}` : ''}</div>}
      </div>

      {menu && (
        <div className="cr-menu" style={{ left: Math.min(menu.x, innerWidth - 220), top: Math.min(menu.y, innerHeight - 320) }} onClick={(e) => e.stopPropagation()} role="menu">
          {menu.item.deletedAt ? <>
            <button onClick={() => { setMenu(null); void run(() => api(`/media/${menu.item.id}/restore`, { method: 'POST' }), 'Restored.') }}><RotateCcw size={14} /> Restore</button>
            <button className="cr-bad" onClick={() => { setMenu(null); purge([menu.item.id]) }}><Trash2 size={14} /> Delete forever</button>
          </> : <>
            <button onClick={() => { setMenu(null); openItem(menu.item) }}>{menu.item.isFolder ? <Folder size={14} /> : <ImageIcon size={14} />} Open</button>
            <button onClick={() => { setMenu(null); rename(menu.item) }}>Rename</button>
            <button onClick={() => { setMenu(null); void run(() => api(`/media/${menu.item.id}/duplicate`, { method: 'POST' }), 'Duplicated.') }}><Copy size={14} /> Duplicate</button>
            <button onClick={() => { setMenu(null); setMoving([menu.item.id]) }}><Folder size={14} /> Move to…</button>
            <button onClick={() => { setMenu(null); void run(() => api(`/media/${menu.item.id}`, { method: 'PATCH', json: { starred: !menu.item.starred } })) }}><Star size={14} /> {menu.item.starred ? 'Unstar' : 'Star'}</button>
            {!menu.item.isFolder && <button onClick={() => { setMenu(null); setConverting(menu.item) }}><Wand2 size={14} /> Convert / compress…</button>}
            {!menu.item.isFolder && <button onClick={() => { setMenu(null); setSending([menu.item.id]) }}><Send size={14} /> Send to phones…</button>}
            {!menu.item.isFolder && <a href={mediaUrl(menu.item.id, 'raw', true)} onClick={() => setMenu(null)}><Download size={14} /> Download</a>}
            {menu.item.isFolder && <button onClick={() => { setMenu(null); void exportZip([menu.item.id]) }}><Download size={14} /> Download as zip</button>}
            <button className="cr-bad" onClick={() => { setMenu(null); remove([menu.item.id]) }}><Trash2 size={14} /> Delete</button>
          </>}
        </div>
      )}

      {open && <Preview item={open} onClose={() => setOpen(null)} onConvert={() => setConverting(open)} onSend={() => setSending([open.id])} onRename={() => rename(open)} />}
      {moving && <MoveDialog folders={folders} ids={moving} onClose={() => setMoving(null)} onMove={(to) => run(() => api('/media/bulk', { method: 'POST', json: { ids: moving, action: 'move', parentId: to } }).then(() => { setMoving(null); setSel(new Set()) }), 'Moved.')} />}
      {converting && <ConvertDialog item={converting} onClose={() => setConverting(null)} onDone={(t) => { setConverting(null); flash(t) }} />}
      {sending && <TransferDialog ids={sending} onClose={() => setSending(null)} onDone={(t) => { setSending(null); flash(t) }} />}
    </div>
  )
}

function Preview({ item, onClose, onConvert, onSend, onRename }: { item: MediaItem; onClose: () => void; onConvert: () => void; onSend: () => void; onRename: () => void }) {
  return (
    <Dialog title={item.name} onClose={onClose}>
      <div className="cr-preview">
        {item.kind === 'image' && <img src={mediaUrl(item.id)} alt={item.name} />}
        {item.kind === 'video' && <video src={mediaUrl(item.id)} controls autoPlay playsInline />}
        {item.kind === 'audio' && <audio src={mediaUrl(item.id)} controls autoPlay />}
      </div>
      <dl className="cr-dl">
        <dt>Type</dt><dd>{item.mime}</dd><dt>Size</dt><dd>{fmtBytes(item.size)}</dd>
        {item.meta.width ? <><dt>Dimensions</dt><dd>{item.meta.width} × {item.meta.height}</dd></> : null}
        {item.meta.duration ? <><dt>Length</dt><dd>{fmtDur(item.meta.duration)}</dd></> : null}
        <dt>Added</dt><dd>{new Date(item.createdAt).toLocaleString()}</dd>
      </dl>
      <div className="cr-toolbar">
        <button className="cr-btn" onClick={onRename}>Rename</button>
        <button className="cr-btn" onClick={onConvert}><Wand2 size={14} /> Convert</button>
        <button className="cr-btn" onClick={onSend}><Send size={14} /> Send to phones</button>
        <a className="cr-btn" href={mediaUrl(item.id, 'raw', true)}><Download size={14} /> Download</a>
      </div>
    </Dialog>
  )
}

function MoveDialog({ folders, ids, onClose, onMove }: { folders: FolderRow[]; ids: string[]; onClose: () => void; onMove: (to: string | null) => void }) {
  const [to, setTo] = useState<string>('')
  const label = (f: FolderRow): string => { const p = folders.find((x) => x.id === f.parentId); return p ? `${label(p)} / ${f.name}` : f.name }
  return (
    <Dialog title={`Move ${ids.length} item(s)`} onClose={onClose}>
      <select value={to} onChange={(e) => setTo(e.target.value)} aria-label="Destination folder" className="cr-wide">
        <option value="">Top level (All files)</option>
        {folders.filter((f) => !ids.includes(f.id)).map((f) => <option key={f.id} value={f.id}>{label(f)}</option>)}
      </select>
      <div className="cr-dialog-foot"><button className="cr-btn" onClick={onClose}>Cancel</button><button className="cr-btn cr-btn-primary" onClick={() => onMove(to || null)}>Move</button></div>
    </Dialog>
  )
}

function ComputerSelect({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const { computers } = useCreator()
  return (
    <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Computer">
      <option value="">Any online computer</option>
      {computers.map((c) => <option key={c.id} value={c.id} disabled={!c.online}>{c.name}{c.online ? '' : ' (offline)'}</option>)}
    </select>
  )
}

function ConvertDialog({ item, onClose, onDone }: { item: MediaItem; onClose: () => void; onDone: (msg: string) => void }) {
  const presets = useApi<{ presets: Record<string, { label: string; for: string[] }> }>('/media/presets')
  const [preset, setPreset] = useState('')
  const [quality, setQuality] = useState('balanced')
  const [computerId, setComputerId] = useState('')
  const [err, setErr] = useState<string | null>(null)
  const options = Object.entries(presets.data?.presets ?? {}).filter(([, p]) => p.for.includes(item.kind))
  return (
    <Dialog title={`Convert ${item.name}`} onClose={onClose}>
      <p className="cr-muted">Runs with FFmpeg on your computer; the result is saved next to the original. Progress shows in Running Tasks.</p>
      <div className="cr-choices">{options.map(([k, p]) => <label key={k} className={`cr-choice${preset === k ? ' is-on' : ''}`}><input type="radio" name="preset" checked={preset === k} onChange={() => setPreset(k)} /> {p.label}</label>)}</div>
      <div className="cr-grid3">
        <label className="cr-field"><span>Quality</span><select value={quality} onChange={(e) => setQuality(e.target.value)}><option value="small">Smaller file</option><option value="balanced">Balanced</option><option value="high">Higher quality</option></select></label>
        <label className="cr-field"><span>Run on</span><ComputerSelect value={computerId} onChange={setComputerId} /></label>
      </div>
      {err && <p className="cr-bad">{err}</p>}
      <div className="cr-dialog-foot"><button className="cr-btn" onClick={onClose}>Cancel</button>
        <button className="cr-btn cr-btn-primary" disabled={!preset} onClick={() => api(`/media/${item.id}/convert`, { method: 'POST', json: { preset, quality, computerId: computerId || undefined } }).then(() => onDone('Conversion started. See Running Tasks.'), (e) => setErr(e.message))}>Start</button></div>
    </Dialog>
  )
}

export function TransferDialog({ ids, onClose, onDone }: { ids: string[]; onClose: () => void; onDone: (msg: string) => void }) {
  const { computers, devices } = useCreator()
  const online = computers.filter((c) => c.online)
  const [computerId, setComputerId] = useState(online[0]?.id ?? '')
  const [serials, setSerials] = useState<Set<string>>(new Set())
  const [dir, setDir] = useState('Download')
  const [err, setErr] = useState<string | null>(null)
  const phones = (devices[computerId] ?? []).filter((d) => d.state === 'device')
  return (
    <Dialog title={`Send ${ids.length} file(s) to phones`} onClose={onClose}>
      {!online.length ? <p className="cr-muted">No computer is online. Start the Desknoty companion first.</p> : <>
        <label className="cr-field"><span>Computer</span><select value={computerId} onChange={(e) => { setComputerId(e.target.value); setSerials(new Set()) }}>{online.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></label>
        <div className="cr-checks">
          {phones.length ? phones.map((d) => <label key={d.serial}><input type="checkbox" checked={serials.has(d.serial)} onChange={() => setSerials((s) => { const n = new Set(s); if (n.has(d.serial)) n.delete(d.serial); else n.add(d.serial); return n })} /> {d.avd ?? d.model} <span className="cr-muted">{d.serial}</span></label>) : <p className="cr-muted">No running phones on this computer.</p>}
        </div>
        <label className="cr-field"><span>Folder on the phone</span><select value={dir} onChange={(e) => setDir(e.target.value)}><option value="Download">Download</option><option value="DCIM">DCIM/Desknoty (gallery)</option></select></label>
      </>}
      {err && <p className="cr-bad">{err}</p>}
      <div className="cr-dialog-foot"><button className="cr-btn" onClick={onClose}>Cancel</button>
        <button className="cr-btn cr-btn-primary" disabled={!serials.size} onClick={() => api('/media/transfer', { method: 'POST', json: { ids, computerId, serials: [...serials], dir } }).then(() => onDone(`Sending to ${serials.size} phone(s). See Running Tasks.`), (e) => setErr(e.message))}>Send</button></div>
    </Dialog>
  )
}

/** Choose media from the library (video editor, publisher, automation). */
export function MediaPicker({ kinds, multiple, onPick, onClose, title = 'Choose media' }: { kinds?: string[]; multiple?: boolean; onPick: (items: MediaItem[]) => void; onClose: () => void; title?: string }) {
  const [folder, setFolder] = useState<string | null>(null)
  const [q, setQ] = useState('')
  const [sel, setSel] = useState<MediaItem[]>([])
  const p = new URLSearchParams({ sort: 'date', dir: 'desc' }); if (folder) p.set('folder', folder); if (q) p.set('q', q)
  const list = useApi<{ items: MediaItem[] }>(`/media?${p}`)
  const { pathOf } = useFolders()
  const up = useUploader(folder, () => void list.reload())
  const fileInput = useRef<HTMLInputElement>(null)
  const items = (list.data?.items ?? []).filter((x) => x.isFolder || !kinds || kinds.includes(x.kind))
  const toggle = (it: MediaItem) => setSel((s) => (s.some((x) => x.id === it.id) ? s.filter((x) => x.id !== it.id) : multiple ? [...s, it] : [it]))
  return (
    <Dialog title={title} onClose={onClose}>
      <div className="cr-toolbar">
        <div className="cr-search"><Search size={14} /><input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" aria-label="Search media" /></div>
        <button className="cr-btn" onClick={() => fileInput.current?.click()}><Upload size={14} /> Upload</button>
        <input ref={fileInput} type="file" multiple accept={kinds?.map((k) => `${k}/*`).join(',') ?? ACCEPT} hidden onChange={(e) => { if (e.target.files?.length) void up.upload([...e.target.files]); e.target.value = '' }} />
      </div>
      <div className="cr-crumbs"><button className="cr-link" onClick={() => setFolder(null)}>All files</button>{pathOf(folder).map((c) => <span key={c.id}><ChevronRight size={12} /> <button className="cr-link" onClick={() => setFolder(c.id)}>{c.name}</button></span>)}</div>
      {up.jobs.some((j) => !j.done) && <div className="cr-small">Uploading…</div>}
      <div className="cr-grid-media cr-picker">
        {items.map((it) => (
          <button key={it.id} className={`cr-tile cr-tile-body${sel.some((x) => x.id === it.id) ? ' is-sel' : ''}`} onClick={() => (it.isFolder ? setFolder(it.id) : toggle(it))} onDoubleClick={() => !it.isFolder && onPick([it])}>
            <Thumb item={it} /><span className="cr-tile-name">{it.name}</span>
          </button>
        ))}
        {!items.length && <p className="cr-muted">Nothing here.</p>}
      </div>
      <div className="cr-dialog-foot"><button className="cr-btn" onClick={onClose}>Cancel</button><button className="cr-btn cr-btn-primary" disabled={!sel.length} onClick={() => onPick(sel)}>Use {sel.length > 1 ? `${sel.length} files` : 'file'}</button></div>
    </Dialog>
  )
}
export type { ReactNode }
