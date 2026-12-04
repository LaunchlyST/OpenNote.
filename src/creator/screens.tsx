import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react'
import type { ReactNode } from 'react'
import { Plus, Search, Play, Pause, Square as StopIcon, Copy, Trash2, Pencil, RotateCcw, Monitor, RefreshCw, X, Archive, Download, Upload, Smartphone } from 'lucide-react'
import { api, fmtBytes, fmtTime, link, useItems, useLink, useAutosave } from './api'
import type { Device, Item } from './api'
import { PhoneScreen, QUALITY } from './PhoneScreen'
import type { Quality } from './PhoneScreen'
import { AndroidVersions, PhoneNetwork } from './phonesys'

/* ---------------- shared state ---------------- */
export interface PhoneData { computerId?: string; avd?: string; serial?: string; groupId?: string; tags?: string[]; state?: 'running' | 'stopped' | 'paused'; frozen?: boolean; cores?: number; ramMb?: number; storageGb?: number; width?: number; height?: number; dpi?: number; image?: string; notes?: string }
export interface Computer { id: string; name: string; online: boolean; lastSeen: string | null; createdAt: string; info: Record<string, unknown> }
interface Ctx {
  projectId: string | null
  computers: Computer[]; reloadComputers: () => void
  devices: Record<string, Device[]> // computerId -> devices
  avds: Record<string, string[]>; images: Record<string, string[]>
  queued: Record<string, Queued[]> // computerId -> phones waiting for memory
  refreshDevices: () => Promise<void>
}
export interface Queued { avd: string; position: number; why: string }
export const CreatorCtx = createContext<Ctx>(null as unknown as Ctx)
export const useCreator = () => useContext(CreatorCtx)

export function CreatorProvider({ projectId, children }: { projectId: string | null; children: ReactNode }) {
  const l = useLink()
  const [computers, setComputers] = useState<Computer[]>([])
  const [devices, setDevices] = useState<Record<string, Device[]>>({})
  const [avds, setAvds] = useState<Record<string, string[]>>({})
  const [images, setImages] = useState<Record<string, string[]>>({})
  const [queued, setQueued] = useState<Record<string, Queued[]>>({})
  const reloadComputers = useCallback(() => { api<{ items: Computer[] }>('/computers').then((r) => setComputers(r.items)).catch(() => {}) }, [])
  useEffect(reloadComputers, [reloadComputers, l.online.size])
  const refreshDevices = useCallback(async () => {
    await Promise.all([...l.online].map(async (cid) => {
      try {
        const r = await link.request<{ devices: Device[]; avds: string[]; images: string[]; queued?: Queued[] }>(cid, 'devices', {}, undefined, 30_000)
        setDevices((d) => ({ ...d, [cid]: r.devices })); setAvds((d) => ({ ...d, [cid]: r.avds })); setImages((d) => ({ ...d, [cid]: r.images })); setQueued((d) => ({ ...d, [cid]: r.queued ?? [] }))
      } catch { /* offline */ }
    }))
  }, [l])
  useEffect(() => { void refreshDevices(); const t = setInterval(refreshDevices, 6000); return () => clearInterval(t) }, [refreshDevices, l.online.size])
  const value = useMemo(() => ({ projectId, computers: computers.map((c) => ({ ...c, online: l.online.has(c.id) })), reloadComputers, devices, avds, images, queued, refreshDevices }), [projectId, computers, l.online.size, reloadComputers, devices, avds, images, queued, refreshDevices]) // eslint-disable-line react-hooks/exhaustive-deps
  return <CreatorCtx.Provider value={value}>{children}</CreatorCtx.Provider>
}

/** Where a saved phone profile is right now: which device, and whether it is on. */
export function liveOf(p: PhoneData, devices: Record<string, Device[]>, queued?: Record<string, Queued[]>): { device?: Device; status: string; why?: string } {
  if (!p.computerId) return { status: 'No computer' }
  const list = devices[p.computerId]
  if (!list) return { status: 'Computer offline' }
  const d = list.find((x) => (p.serial && x.serial === p.serial) || (p.avd && x.avd === p.avd))
  const q = !d && p.avd ? queued?.[p.computerId]?.find((x) => x.avd === p.avd) : undefined
  if (q) return { status: `Queued #${q.position}`, why: q.why }
  if (d && d.state === 'device' && p.frozen) return { device: d, status: 'Paused' }
  // An emulator phone that was just started is not visible to ADB for its first moments.
  if (!d) return { status: p.state === 'paused' ? 'Paused (saved)' : p.state === 'running' && p.avd ? 'Starting' : 'Stopped' }
  if (d.state !== 'device') return { device: d, status: 'Starting' }
  return { device: d, status: d.booted === false ? 'Booting' : 'Running' }
}

/* ---------------- small UI pieces ---------------- */
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return <div className="cr-empty"><h3>{title}</h3>{children}</div>
}
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  useEffect(() => { const k = (e: KeyboardEvent) => e.key === 'Escape' && onClose(); addEventListener('keydown', k); return () => removeEventListener('keydown', k) }, [onClose])
  return (
    <div className="cr-modal" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="cr-dialog" role="dialog" aria-label={title}>
        <div className="cr-dialog-head"><h3>{title}</h3><button className="cr-icon-btn" onClick={onClose} aria-label="Close"><X size={14} /></button></div>
        {children}
      </div>
    </div>
  )
}
export function confirmAction(text: string) { return window.confirm(text) }
const Pill = ({ s }: { s: string }) => <span className={`cr-pill${s === 'Running' ? ' is-live' : s.startsWith('Paused') ? ' is-warn' : ''}`}>{s}</span>
function Field({ label, children }: { label: string; children: ReactNode }) { return <label className="cr-field"><span>{label}</span>{children}</label> }

/* ---------------- Cloud Phones ---------------- */
export function PhonesScreen() {
  const { projectId, computers, devices, avds, images, queued, refreshDevices } = useCreator()
  const phones = useItems<PhoneData>('phone')
  const groups = useItems<{ color?: string }>('group')
  const [q, setQ] = useState(''); const [status, setStatus] = useState('all'); const [group, setGroup] = useState('all')
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [creating, setCreating] = useState(false); const [open, setOpen] = useState<Item<PhoneData> | null>(null)
  const [note, setNote] = useState<string | null>(null)
  const list = (phones.items ?? []).filter((p) => p.projectId === projectId)
  const shown = list.filter((p) => {
    const s = liveOf(p.data, devices, queued).status
    return (!q || `${p.name} ${(p.data.tags ?? []).join(' ')} ${p.data.avd ?? ''} ${p.data.serial ?? ''}`.toLowerCase().includes(q.toLowerCase()))
      && (status === 'all' || (status === 'running' ? s === 'Running' : s !== 'Running')) && (group === 'all' || p.data.groupId === group)
  })
  const run = async (label: string, fn: () => Promise<unknown>) => { setNote(`${label}…`); try { await fn(); setNote(`${label}: done.`); void refreshDevices() } catch (e) { setNote(`${label}: ${(e as Error).message}`) } }
  const start = (p: Item<PhoneData>) => run(`Starting ${p.name}`, async () => {
    if (!p.data.computerId) throw new Error('Pick a computer for this phone first.')
    if (p.data.avd) { const r = await link.request<{ queued?: boolean; note?: string }>(p.data.computerId, 'phone.start', { avd: p.data.avd }); if (r.queued) setNote(r.note ?? 'Queued until the computer has room.') }
    else if (p.data.serial?.includes(':')) await link.request(p.data.computerId, 'adb.connect', { host: p.data.serial })
    else throw new Error('This phone is linked to a device that is switched on from the computer itself.')
    await phones.update(p.id, { data: { ...p.data, state: 'running' }, log: 'start' })
  })
  const stop = (p: Item<PhoneData>) => run(`Stopping ${p.name}`, async () => {
    const d = liveOf(p.data, devices).device; if (!d || !p.data.computerId) throw new Error('It is not running.')
    await link.request(p.data.computerId, 'phone.stop', { serial: d.serial })
    await phones.update(p.id, { data: { ...p.data, state: 'stopped', frozen: false }, log: 'stop' })
  })
  const unqueue = (p: Item<PhoneData>) => run(`Cancelling the start of ${p.name}`, async () => { await link.request(p.data.computerId!, 'phone.queue.cancel', { avd: p.data.avd }); await phones.update(p.id, { data: { ...p.data, state: 'stopped' }, log: 'unqueue' }) })
  /** Pause freezes the running emulator in memory (no CPU use); resume continues instantly. */
  const freeze = (p: Item<PhoneData>, on: boolean) => run(`${on ? 'Pausing' : 'Resuming'} ${p.name}`, async () => {
    const d = liveOf(p.data, devices).device; if (!d || !p.data.computerId) throw new Error('It is not running.')
    await link.request(p.data.computerId, on ? 'phone.pause' : 'phone.resume', { serial: d.serial })
    await phones.update(p.id, { data: { ...p.data, frozen: on }, log: on ? 'pause' : 'resume' })
  })
  const bulk = async (fn: (p: Item<PhoneData>) => Promise<unknown>) => { for (const p of list.filter((x) => sel.has(x.id))) await fn(p); setSel(new Set()) }

  if (open) {
    const live = liveOf(open.data, devices, queued)
    return <PhoneDetail phone={open} live={live} onBack={() => setOpen(null)} onSave={(patch) => phones.update(open.id, patch).then(setOpen)} groups={groups.items ?? []} />
  }
  return (
    <>
      <div className="cr-toolbar">
        <div className="cr-search"><Search size={14} /><input placeholder="Search phones, tags, devices" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <select value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status filter"><option value="all">All statuses</option><option value="running">Running</option><option value="stopped">Not running</option></select>
        <select value={group} onChange={(e) => setGroup(e.target.value)} aria-label="Group filter"><option value="all">All groups</option>{(groups.items ?? []).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select>
        <button className="cr-btn" onClick={() => void refreshDevices()}><RefreshCw size={14} /> Refresh</button>
        <button className="cr-btn cr-btn-primary" onClick={() => setCreating(true)} disabled={!projectId}><Plus size={14} /> New phone</button>
      </div>
      {sel.size > 0 && (
        <div className="cr-bulk">
          {sel.size} selected
          <button className="cr-btn" onClick={() => bulk(start)}><Play size={13} /> Start</button>
          <button className="cr-btn" onClick={() => bulk(stop)}><StopIcon size={13} /> Stop</button>
          <button className="cr-btn" onClick={() => bulk((p) => (liveOf(p.data, devices).status === 'Running' ? freeze(p, true) : Promise.resolve()))}><Pause size={13} /> Pause</button>
          <button className="cr-btn" onClick={() => bulk((p) => (p.data.frozen ? freeze(p, false) : Promise.resolve()))}><Play size={13} /> Resume</button>
          <select defaultValue="" onChange={(e) => { const g = e.target.value; if (g) void bulk((p) => phones.update(p.id, { data: { ...p.data, groupId: g === 'none' ? undefined : g }, log: 'group' })) }}>
            <option value="" disabled>Move to group…</option><option value="none">No group</option>{(groups.items ?? []).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
          <button className="cr-btn cr-btn-danger" onClick={() => confirmAction(`Move ${sel.size} phone profiles to the bin? You can restore them later.`) && bulk((p) => phones.remove(p.id))}><Trash2 size={13} /> Delete</button>
        </div>
      )}
      {note && <div className="cr-note" role="status">{note}</div>}
      {phones.error && <div className="cr-error">{phones.error}</div>}
      {phones.items === null ? <div className="cr-loading">Loading phones…</div> : list.length === 0 ? (
        <Empty title="No phones in this project yet">
          <p>Create a phone profile, pick the computer it runs on, then start it. There is no limit on how many you save.</p>
          {computers.length === 0 && <p>First connect your computer in <b>Connected Computers</b>.</p>}
        </Empty>
      ) : (
        <table className="cr-table" data-testid="phones-table">
          <thead><tr><th><input type="checkbox" aria-label="Select all" checked={sel.size === shown.length && shown.length > 0} onChange={(e) => setSel(e.target.checked ? new Set(shown.map((p) => p.id)) : new Set())} /></th><th>Name</th><th>Device</th><th>Computer</th><th>Group / tags</th><th>Status</th><th /></tr></thead>
          <tbody>
            {shown.map((p) => {
              const live = liveOf(p.data, devices, queued); const comp = computers.find((c) => c.id === p.data.computerId)
              return (
                <tr key={p.id}>
                  <td><input type="checkbox" aria-label={`Select ${p.name}`} checked={sel.has(p.id)} onChange={(e) => { const n = new Set(sel); if (e.target.checked) n.add(p.id); else n.delete(p.id); setSel(n) }} /></td>
                  <td><button className="cr-link" onClick={() => setOpen(p)}>{p.name}</button></td>
                  <td className="cr-muted">{p.data.avd ? `Emulator: ${p.data.avd}` : p.data.serial ? `ADB: ${p.data.serial}` : '—'}{live.device?.android ? ` · Android ${live.device.android}` : ''}</td>
                  <td className="cr-muted">{comp ? comp.name : '—'}</td>
                  <td className="cr-muted">{(groups.items ?? []).find((g) => g.id === p.data.groupId)?.name ?? ''} {(p.data.tags ?? []).map((t) => <span key={t} className="cr-tag">{t}</span>)}</td>
                  <td title={live.why}><Pill s={live.status} /></td>
                  <td className="cr-row-actions">
                    {live.status.startsWith('Queued') ? <button className="cr-icon-btn" title="Cancel the queued start" onClick={() => unqueue(p)}><X size={13} /></button>
                      : live.status === 'Running' || live.status === 'Paused' || live.status === 'Booting' || (live.status === 'Starting' && live.device) ? <button className="cr-icon-btn" title="Stop and save" onClick={() => stop(p)}><StopIcon size={13} /></button> : <button className="cr-icon-btn" title="Start" onClick={() => start(p)}><Play size={13} /></button>}
                    {live.status === 'Running' && p.data.avd && <button className="cr-icon-btn" title="Pause (frozen in memory, no CPU)" onClick={() => freeze(p, true)}><Pause size={13} /></button>}
                    {live.status === 'Paused' && <button className="cr-icon-btn" title="Resume" onClick={() => freeze(p, false)}><Play size={13} /></button>}
                    <button className="cr-icon-btn" title="Open" onClick={() => setOpen(p)}><Monitor size={13} /></button>
                    <button className="cr-icon-btn" title="Rename" onClick={() => { const n = prompt('New name', p.name); if (n) void phones.update(p.id, { name: n }) }}><Pencil size={13} /></button>
                    <button className="cr-icon-btn" title="Duplicate" onClick={() => void phones.duplicate(p.id)}><Copy size={13} /></button>
                    <button className="cr-icon-btn" title="Delete" onClick={() => confirmAction(`Move "${p.name}" to the bin? You can restore it.`) && void phones.remove(p.id)}><Trash2 size={13} /></button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      )}
      <Bin kind="phone" onRestored={phones.reload} />
      {creating && <NewPhone onClose={() => setCreating(false)} computers={computers} devices={devices} avds={avds} images={images} groups={groups.items ?? []}
        onCreate={async (name, data, count, createAvd) => {
          if (createAvd && data.computerId) for (let i = 0; i < count; i++)
            await link.request(data.computerId, 'phone.create', { ...data, avd: count > 1 ? `${data.avd}_${i + 1}` : data.avd }, undefined, 180_000)
          if (count > 1 && data.avd) for (let i = 0; i < count; i++) await phones.create(`${name} ${i + 1}`, { ...data, avd: `${data.avd}_${i + 1}` }, { projectId })
          else await phones.create(name, data, { projectId, count })
          void refreshDevices()
        }} />}
    </>
  )
}

function NewPhone({ onClose, onCreate, computers, devices, avds, images, groups }: {
  onClose: () => void; onCreate: (name: string, d: PhoneData, count: number, createAvd: boolean) => Promise<void>
  computers: Computer[]; devices: Record<string, Device[]>; avds: Record<string, string[]>; images: Record<string, string[]>; groups: Item[]
}) {
  const online = computers.filter((c) => c.online)
  const [name, setName] = useState('Phone'); const [cid, setCid] = useState(online[0]?.id ?? '')
  const [mode, setMode] = useState<'new' | 'avd' | 'adb'>('adb'); const [count, setCount] = useState(1)
  const [d, setD] = useState<PhoneData>({ cores: 2, ramMb: 2048, storageGb: 8, width: 1080, height: 1920, dpi: 420, tags: [] })
  const [err, setErr] = useState<string | null>(null); const [busy, setBusy] = useState(false)
  const set = (k: keyof PhoneData, v: unknown) => setD((x) => ({ ...x, [k]: v }))
  const submit = async () => {
    setBusy(true); setErr(null)
    try {
      if (mode !== 'adb' && !d.avd) throw new Error('Pick or name the emulator profile.')
      if (mode === 'adb' && !d.serial) throw new Error('Pick a device.')
      if (mode === 'new' && !d.image) throw new Error('Pick an Android version (system image).')
      await onCreate(name, { ...d, computerId: cid || undefined, state: 'stopped' }, count, mode === 'new'); onClose()
    } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }
  return (
    <Dialog title="New phone" onClose={onClose}>
      <div className="cr-form">
        <Field label="Name"><input value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Computer"><select value={cid} onChange={(e) => setCid(e.target.value)}>{online.length === 0 && <option value="">No computer online</option>}{online.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
        <Field label="Phone"><select value={mode} onChange={(e) => setMode(e.target.value as typeof mode)}>
          <option value="adb">Use a device that is already connected</option><option value="avd">Use an existing Android Emulator profile</option><option value="new">Create a new Android Emulator phone</option>
        </select></Field>
        {mode === 'adb' && <Field label="Device"><select value={d.serial ?? ''} onChange={(e) => set('serial', e.target.value)}><option value="">Choose…</option>{(devices[cid] ?? []).map((x) => <option key={x.serial} value={x.serial}>{x.serial} {x.model} {x.android ? `Android ${x.android}` : ''}</option>)}</select></Field>}
        {mode === 'avd' && <Field label="Emulator profile"><select value={d.avd ?? ''} onChange={(e) => set('avd', e.target.value)}><option value="">Choose…</option>{(avds[cid] ?? []).map((a) => <option key={a}>{a}</option>)}</select></Field>}
        {mode === 'new' && <>
          <Field label="Profile id (letters, numbers, _)"><input value={d.avd ?? ''} onChange={(e) => set('avd', e.target.value.replace(/[^\w.-]/g, ''))} /></Field>
          <AndroidVersions computerId={cid} value={d.image ?? ''} onChange={(v) => set('image', v)} fallback={images[cid] ?? []} />
          <div className="cr-grid3">
            <Field label="CPU cores"><input type="number" min={1} max={16} value={d.cores} onChange={(e) => set('cores', +e.target.value)} /></Field>
            <Field label="RAM (MB)"><input type="number" min={1024} step={512} value={d.ramMb} onChange={(e) => set('ramMb', +e.target.value)} /></Field>
            <Field label="Storage (GB)"><input type="number" min={2} value={d.storageGb} onChange={(e) => set('storageGb', +e.target.value)} /></Field>
            <Field label="Width"><input type="number" value={d.width} onChange={(e) => set('width', +e.target.value)} /></Field>
            <Field label="Height"><input type="number" value={d.height} onChange={(e) => set('height', +e.target.value)} /></Field>
            <Field label="Density"><input type="number" value={d.dpi} onChange={(e) => set('dpi', +e.target.value)} /></Field>
          </div>
          <Field label="How many"><input type="number" min={1} max={100} value={count} onChange={(e) => setCount(Math.max(1, +e.target.value))} /></Field>
        </>}
        <Field label="Group"><select value={d.groupId ?? ''} onChange={(e) => set('groupId', e.target.value || undefined)}><option value="">No group</option>{groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}</select></Field>
        <Field label="Tags (comma separated)"><input onChange={(e) => set('tags', e.target.value.split(',').map((t) => t.trim()).filter(Boolean))} /></Field>
        {err && <div className="cr-error">{err}</div>}
        <div className="cr-dialog-foot"><button className="cr-btn" onClick={onClose}>Cancel</button><button className="cr-btn cr-btn-primary" disabled={busy} onClick={submit}>{busy ? 'Creating…' : 'Create'}</button></div>
      </div>
    </Dialog>
  )
}

function PhoneDetail({ phone, live, onBack, onSave, groups }: { phone: Item<PhoneData>; live: { device?: Device; status: string }; onBack: () => void; onSave: (p: { name?: string; data?: PhoneData }) => Promise<unknown>; groups: Item[] }) {
  const [quality, setQuality] = useState<Quality>('medium')
  const [notes, setNotes] = useState(phone.data.notes ?? '')
  const saved = useAutosave(notes, (n) => onSave({ data: { ...phone.data, notes: n } }))
  const [apps, setApps] = useState<string[] | null>(null)
  const cid = phone.data.computerId; const dev = live.device
  return (
    <div className="cr-detail">
      <div className="cr-toolbar">
        <button className="cr-btn" onClick={onBack}>← All phones</button>
        <h2 className="cr-detail-title">{phone.name}</h2><Pill s={live.status} />
        <select value={quality} onChange={(e) => setQuality(e.target.value as Quality)} aria-label="Stream quality">{Object.keys(QUALITY).map((k) => <option key={k} value={k}>{k} quality</option>)}</select>
      </div>
      <div className="cr-detail-grid">
        {cid && dev && dev.state === 'device' ? <PhoneScreen computerId={cid} serial={dev.serial} quality={quality} /> : <Empty title={live.status}><p>Start this phone from the list to see its live screen.</p></Empty>}
        <div className="cr-side-panel">
          <div className="cr-card cr-prose">
            <p><b>Device</b> {dev ? `${dev.serial} · ${dev.model} · Android ${dev.android ?? '?'} · ${dev.abi ?? ''} · ${dev.size ?? ''}` : '—'}</p>
            <p><b>Group</b> {groups.find((g) => g.id === phone.data.groupId)?.name ?? 'None'}</p>
            {phone.data.avd && <p><b>Settings</b> {phone.data.cores ?? '?'} cores · {phone.data.ramMb ?? '?'} MB RAM · {phone.data.storageGb ?? '?'} GB</p>}
          </div>
          <Field label={`Notes (${saved === 'saving' ? 'saving…' : saved === 'error' ? 'not saved' : 'saved'})`}><textarea rows={4} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
          {cid && dev && <div className="cr-card cr-prose">
            <button className="cr-btn" onClick={() => link.request<{ packages: string[] }>(cid, 'apps.list', { serial: dev.serial }).then((r) => setApps(r.packages), (e) => alert(e.message))}><Smartphone size={13} /> Installed apps</button>
            {apps && <ul className="cr-apps">{apps.length === 0 ? <li className="cr-muted">No apps you installed yet.</li> : apps.map((a) => <li key={a}><span>{a}</span><button className="cr-link" onClick={() => void link.request(cid, 'app.launch', { serial: dev.serial, pkg: a })}>Open</button></li>)}</ul>}
          </div>}
          {cid && <PhoneNetwork computerId={cid} avd={phone.data.avd} serial={dev?.state === 'device' ? dev.serial : undefined} />}
          {cid && phone.data.avd && <div className="cr-card cr-prose">
            <p><b>Backup</b> copies the whole emulator phone (apps and data) on your computer. Stop the phone first.</p>
            <button className="cr-btn" onClick={() => link.request<{ size: number; path: string }>(cid, 'phone.backup', { avd: phone.data.avd }, undefined, 3_600_000).then((r) => alert(`Backup saved on your computer (${fmtBytes(r.size)}): ${r.path}`), (e) => alert(e.message))}><Archive size={13} /> Back up</button>{' '}
            <button className="cr-btn" onClick={() => confirmAction('Replace this phone with its last backup?') && link.request(cid, 'phone.restore', { avd: phone.data.avd }, undefined, 3_600_000).then(() => alert('Restored from the backup. Start the phone to use it.'), (e) => alert(e.message))}><RotateCcw size={13} /> Restore</button>
          </div>}
        </div>
      </div>
    </div>
  )
}

/* ---------------- Device Wall ---------------- */
export function WallScreen() {
  const { devices, computers } = useCreator()
  const [cols, setCols] = useState(4); const [quality, setQuality] = useState<Quality>('low')
  const [focus, setFocus] = useState<{ cid: string; serial: string } | null>(null)
  const all = Object.entries(devices).flatMap(([cid, list]) => list.filter((d) => d.state === 'device').map((d) => ({ cid, d })))
  if (focus) return <div><button className="cr-btn" onClick={() => setFocus(null)}>← Back to wall</button><PhoneScreen computerId={focus.cid} serial={focus.serial} quality="high" /></div>
  return (
    <>
      <div className="cr-toolbar">
        <span className="cr-muted">Layout</span>
        {[1, 2, 4, 6, 12, 24].map((n) => <button key={n} className={`cr-btn${cols === n ? ' is-on' : ''}`} onClick={() => setCols(n)}>{n}</button>)}
        <input type="number" min={1} max={48} value={cols} onChange={(e) => setCols(Math.max(1, +e.target.value))} aria-label="Custom layout" style={{ width: 64 }} />
        <select value={quality} onChange={(e) => setQuality(e.target.value as Quality)} aria-label="Wall quality">{Object.keys(QUALITY).map((k) => <option key={k} value={k}>{k} quality</option>)}</select>
      </div>
      {all.length === 0 ? <Empty title="No running phones"><p>Start phones in Cloud Phones and they appear here live.</p></Empty> : (
        <div className="cr-wall" style={{ gridTemplateColumns: `repeat(${Math.min(cols, 6)}, minmax(0, 1fr))` }}>
          {all.slice(0, cols).map(({ cid, d }) => (
            <div key={cid + d.serial} className="cr-wall-cell">
              <div className="cr-wall-head"><span>{d.serial}</span><span className="cr-muted">{computers.find((c) => c.id === cid)?.name}</span><button className="cr-link" onClick={() => setFocus({ cid, serial: d.serial })}>Open</button></div>
              <PhoneScreen computerId={cid} serial={d.serial} quality={quality} controls={false} />
            </div>
          ))}
        </div>
      )}
    </>
  )
}

/* ---------------- Connected Computers ---------------- */
export function ComputersScreen() {
  const { computers, reloadComputers, devices } = useCreator()
  const [code, setCode] = useState<string | null>(null); const [err, setErr] = useState<string | null>(null)
  const server = location.origin
  return (
    <>
      <div className="cr-card cr-prose">
        <p><b>Run phones on your own computer.</b> Install the Desknoty Creator companion, then pair it with a one-time code. It connects out to Desknoty securely and opens no ports on your computer.</p>
        <ol>
          <li>Download the companion: <a href="/downloads/desknoty-companion.zip" download>desknoty-companion.zip</a> and unzip it to a permanent folder.</li>
          <li><b>Windows 10/11:</b> double-click <code>start-windows.bat</code>. It checks your PC (virtualisation, memory, disk), installs what is missing after asking (Node.js, Java, Android tools, Android 14 with Google Play) and pairs with the code below.</li>
          <li><b>macOS / Linux:</b> install Node.js 20+ and Android Studio, run <code>npm install</code>, then <code>node companion.mjs pair CODE --server {server}</code> and <code>node companion.mjs run</code>.</li>
          <li>Needs: VT-x/AMD-V and "Windows Hypervisor Platform" switched on; 8 GB memory for one phone (each running phone uses its RAM setting + about 0.8 GB).</li>
        </ol>
        <button className="cr-btn cr-btn-primary" onClick={() => api<{ code: string }>('/computers/pairing', { method: 'POST' }).then((r) => setCode(r.code), (e) => setErr(e.message))}><Plus size={14} /> Get pairing code</button>
        {code && <p className="cr-code" data-testid="pair-code">{code} <span className="cr-muted">(works once, for 10 minutes)</span></p>}
        {err && <div className="cr-error">{err}</div>}
      </div>
      {computers.length === 0 ? <Empty title="No computers connected yet" /> : (
        <table className="cr-table">
          <thead><tr><th>Name</th><th>System</th><th>Phones seen</th><th>Status</th><th>Last seen</th><th /></tr></thead>
          <tbody>{computers.map((c) => (
            <tr key={c.id}>
              <td>{c.name}</td><td className="cr-muted">{String(c.info.os ?? '')} · {String(c.info.cpus ?? '?')} CPUs · {c.info.totalMem ? fmtBytes(Number(c.info.totalMem)) : ''}</td>
              <td>{(devices[c.id] ?? []).length}</td><td><Pill s={c.online ? 'Running' : 'Offline'} /></td><td className="cr-muted">{c.online ? 'Now' : fmtTime(c.lastSeen)}</td>
              <td className="cr-row-actions">
                <button className="cr-icon-btn" title="Rename" onClick={() => { const n = prompt('Name', c.name); if (n) void api(`/computers/${c.id}`, { method: 'PATCH', json: { name: n } }).then(reloadComputers) }}><Pencil size={13} /></button>
                <button className="cr-icon-btn" title="Disconnect" onClick={() => confirmAction(`Disconnect "${c.name}"? It will need a new code to reconnect.`) && void api(`/computers/${c.id}`, { method: 'DELETE' }).then(reloadComputers)}><Trash2 size={13} /></button>
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </>
  )
}

/* Computer Resources lives in phonesys.tsx */
export { ResourcesScreen } from './phonesys'

/* ---------------- Device Groups ---------------- */
export function GroupsScreen() {
  const { projectId } = useCreator()
  const groups = useItems<{ color?: string }>('group'); const phones = useItems<PhoneData>('phone')
  const list = (groups.items ?? []).filter((g) => g.projectId === projectId)
  return (
    <>
      <div className="cr-toolbar"><button className="cr-btn cr-btn-primary" disabled={!projectId} onClick={() => { const n = prompt('Group name'); if (n) void groups.create(n, {}, { projectId }) }}><Plus size={14} /> New group</button></div>
      {groups.items === null ? <div className="cr-loading">Loading…</div> : list.length === 0 ? <Empty title="No groups yet"><p>Groups let you filter phones and act on many at once.</p></Empty> : (
        <table className="cr-table"><thead><tr><th>Group</th><th>Phones</th><th>Created</th><th /></tr></thead><tbody>
          {list.map((g) => <tr key={g.id}><td>{g.name}</td><td>{(phones.items ?? []).filter((p) => p.data.groupId === g.id).length}</td><td className="cr-muted">{fmtTime(g.createdAt)}</td>
            <td className="cr-row-actions"><button className="cr-icon-btn" title="Rename" onClick={() => { const n = prompt('Name', g.name); if (n) void groups.update(g.id, { name: n }) }}><Pencil size={13} /></button>
              <button className="cr-icon-btn" title="Delete" onClick={() => confirmAction(`Move group "${g.name}" to the bin? Phones stay.`) && void groups.remove(g.id)}><Trash2 size={13} /></button></td></tr>)}
        </tbody></table>
      )}
      <Bin kind="group" onRestored={groups.reload} />
    </>
  )
}

/* ---------------- Browser Profiles ---------------- */
interface BrowserData { computerId?: string; startUrl?: string; bookmarks?: string[]; groupId?: string; notes?: string }
export function BrowsersScreen() {
  const { projectId, computers } = useCreator()
  const list = useItems<BrowserData>('browser')
  const [note, setNote] = useState<string | null>(null)
  const mine = (list.items ?? []).filter((b) => b.projectId === projectId)
  const online = computers.filter((c) => c.online)
  const act = (label: string, p: Promise<unknown>) => { setNote(`${label}…`); p.then(() => setNote(`${label}: done.`), (e) => setNote(`${label}: ${e.message}`)) }
  const exportAll = () => { const blob = new Blob([JSON.stringify(mine.map(({ name, data }) => ({ name, data })), null, 2)], { type: 'application/json' }); const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'desknoty-browser-profiles.json'; a.click() }
  const importFile = () => { const i = document.createElement('input'); i.type = 'file'; i.accept = '.json'; i.onchange = async () => { const f = i.files?.[0]; if (!f) return; try { const arr = JSON.parse(await f.text()) as Array<{ name: string; data: BrowserData }>; for (const x of arr) await list.create(String(x.name), x.data ?? {}, { projectId }); setNote(`Imported ${arr.length} profiles.`) } catch { setNote('That file is not a Desknoty browser profile export.') } }; i.click() }
  return (
    <>
      <div className="cr-card cr-prose"><p>Each profile is its own Chrome profile on your computer, with its own logins, cookies and history kept between sessions. They are ordinary browser profiles: Desknoty does not disguise or fake browser fingerprints.</p></div>
      <div className="cr-toolbar">
        <button className="cr-btn cr-btn-primary" disabled={!projectId} onClick={() => { const n = prompt('Profile name'); if (n) void list.create(n, { computerId: online[0]?.id, startUrl: 'https://www.google.com', bookmarks: [] }, { projectId }) }}><Plus size={14} /> New profile</button>
        <button className="cr-btn" onClick={exportAll} disabled={!mine.length}><Download size={14} /> Export</button>
        <button className="cr-btn" onClick={importFile} disabled={!projectId}><Upload size={14} /> Import</button>
      </div>
      {note && <div className="cr-note">{note}</div>}
      {list.items === null ? <div className="cr-loading">Loading…</div> : mine.length === 0 ? <Empty title="No browser profiles yet" /> : (
        <table className="cr-table"><thead><tr><th>Name</th><th>Computer</th><th>Start page</th><th>Bookmarks</th><th /></tr></thead><tbody>
          {mine.map((b) => <tr key={b.id}>
            <td>{b.name}</td>
            <td><select value={b.data.computerId ?? ''} onChange={(e) => void list.update(b.id, { data: { ...b.data, computerId: e.target.value } })}><option value="">—</option>{computers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></td>
            <td><input className="cr-inline" defaultValue={b.data.startUrl ?? ''} onBlur={(e) => e.target.value !== b.data.startUrl && void list.update(b.id, { data: { ...b.data, startUrl: e.target.value } })} /></td>
            <td><input className="cr-inline" placeholder="https://… , https://…" defaultValue={(b.data.bookmarks ?? []).join(', ')} onBlur={(e) => void list.update(b.id, { data: { ...b.data, bookmarks: e.target.value.split(',').map((s) => s.trim()).filter(Boolean) } })} /></td>
            <td className="cr-row-actions">
              <button className="cr-icon-btn" title="Open" disabled={!b.data.computerId} onClick={() => act(`Opening ${b.name}`, link.request(b.data.computerId!, 'browser.start', { id: b.id, url: b.data.startUrl }))}><Play size={13} /></button>
              <button className="cr-icon-btn" title="Close" disabled={!b.data.computerId} onClick={() => act(`Closing ${b.name}`, link.request(b.data.computerId!, 'browser.stop', { id: b.id }))}><StopIcon size={13} /></button>
              <button className="cr-icon-btn" title="Rename" onClick={() => { const n = prompt('Name', b.name); if (n) void list.update(b.id, { name: n }) }}><Pencil size={13} /></button>
              <button className="cr-icon-btn" title="Duplicate" onClick={() => void list.duplicate(b.id)}><Copy size={13} /></button>
              <button className="cr-icon-btn" title="Delete" onClick={() => confirmAction(`Move "${b.name}" to the bin? Its Chrome data stays on your computer.`) && void list.remove(b.id)}><Trash2 size={13} /></button>
            </td></tr>)}
        </tbody></table>
      )}
      <Bin kind="browser" onRestored={list.reload} />
    </>
  )
}

/* ---------------- Activity Logs ---------------- */
export function ActivityScreen() {
  const [rows, setRows] = useState<Array<{ at: string; action: string; target: string; detail: string }> | null>(null)
  const [q, setQ] = useState('')
  const load = () => api<{ items: typeof rows }>('/activity').then((r) => setRows(r.items ?? []), () => setRows([]))
  useEffect(() => { void load() }, [])
  const shown = (rows ?? []).filter((r) => !q || `${r.action} ${r.target} ${r.detail}`.toLowerCase().includes(q.toLowerCase()))
  return (
    <>
      <div className="cr-toolbar"><div className="cr-search"><Search size={14} /><input placeholder="Search activity" value={q} onChange={(e) => setQ(e.target.value)} /></div><button className="cr-btn" onClick={() => void load()}><RefreshCw size={14} /> Refresh</button></div>
      {rows === null ? <div className="cr-loading">Loading…</div> : shown.length === 0 ? <Empty title="No activity yet" /> : (
        <table className="cr-table" data-testid="activity-table"><thead><tr><th>When</th><th>Action</th><th>What</th><th>Details</th></tr></thead>
          <tbody>{shown.map((r, i) => <tr key={i}><td className="cr-muted">{fmtTime(r.at)}</td><td>{r.action}</td><td>{r.target}</td><td className="cr-muted">{r.detail}</td></tr>)}</tbody></table>
      )}
    </>
  )
}

/* ---------------- the bin (nothing is deleted automatically) ---------------- */
function Bin({ kind, onRestored }: { kind: 'phone' | 'group' | 'browser' | 'project'; onRestored: () => void }) {
  const [open, setOpen] = useState(false)
  const bin = useItems(kind, { bin: true })
  useEffect(() => { if (open) void bin.reload() }, [open]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <details className="cr-bin" onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary>Bin {bin.items?.length ? `(${bin.items.length})` : ''}</summary>
      {open && ((bin.items ?? []).length === 0 ? <p className="cr-muted">The bin is empty. Deleted items stay here until you restore them; nothing is removed automatically.</p> : (
        <ul>{bin.items!.map((x) => <li key={x.id}>{x.name} <span className="cr-muted">deleted {fmtTime(x.deletedAt)}</span> <button className="cr-link" onClick={() => void bin.restore(x.id).then(onRestored)}>Restore</button></li>)}</ul>
      ))}
    </details>
  )
}
export { Bin }
