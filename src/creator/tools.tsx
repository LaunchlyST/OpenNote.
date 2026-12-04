/**
 * Phase 3: Synchronizer, Application Manager, File Manager, Network Manager and ADB tools.
 * Every action runs on the customer's real phones through their desktop companion.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Search, RefreshCw, Download, Upload, Trash2, Pencil, FolderPlus, Folder, File as FileIcon, ArrowUp, Play, Square as StopIcon, Info, Package, Home, ArrowLeft, Pause, Wifi, Plane, Wrench, Terminal, Link2 } from 'lucide-react'
import { api, download, fmtBytes, link, useItems } from './api'
import { MediaPicker } from './media'
import type { Device } from './api'
import { Dialog, Empty, confirmAction, useCreator } from './screens'
import type { PhoneData } from './screens'
import { PhoneScreen } from './PhoneScreen'

type Target = { cid: string; serial: string }
const keyOf = (t: Target) => `${t.cid}|${t.serial}`
const call = <T = Record<string, unknown>,>(t: Target, op: string, args: Record<string, unknown> = {}, file?: ArrayBuffer, timeout = 120_000) =>
  link.request<T>(t.cid, op, { serial: t.serial, ...args }, file, file ? 900_000 : timeout)

/** Every running phone on every connected computer. */
function useRunning() {
  const { devices, computers } = useCreator()
  return useMemo(() => Object.entries(devices).flatMap(([cid, list]) => list.filter((d) => d.state === 'device').map((d) => ({ cid, d, computer: computers.find((c) => c.id === cid)?.name ?? 'Computer' }))), [devices, computers])
}
const label = (d: Device) => `${d.model || d.serial}${d.android ? ` · Android ${d.android}` : ''}`

/** Chooses one running phone; remembers the choice per module. */
function usePicker(id: string) {
  const running = useRunning()
  const [pick, setPick] = useState<string>(() => localStorage.getItem(`desknoty.creator.pick.${id}`) ?? '')
  const cur = running.find((r) => keyOf({ cid: r.cid, serial: r.d.serial }) === pick) ?? running[0]
  const target: Target | null = cur ? { cid: cur.cid, serial: cur.d.serial } : null
  const choose = (k: string) => { setPick(k); localStorage.setItem(`desknoty.creator.pick.${id}`, k) }
  const picker = (
    <select aria-label="Phone" value={target ? keyOf(target) : ''} onChange={(e) => choose(e.target.value)}>
      {running.map((r) => <option key={keyOf({ cid: r.cid, serial: r.d.serial })} value={keyOf({ cid: r.cid, serial: r.d.serial })}>{label(r.d)} — {r.d.serial} ({r.computer})</option>)}
    </select>
  )
  return { target, picker, running }
}
const NoPhones = () => <Empty title="No running phones"><p>Start a phone in Cloud Phones, or connect one in Connected Computers. It appears here as soon as Android is running.</p></Empty>

function useAsync<T>(fn: (() => Promise<T>) | null, deps: unknown[]) {
  const [state, setState] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: Boolean(fn) })
  const reload = useCallback(() => {
    if (!fn) return
    setState((s) => ({ ...s, loading: true, error: undefined }))
    fn().then((data) => setState({ data, loading: false }), (e: Error) => setState({ error: e.message, loading: false }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps)
  useEffect(reload, [reload])
  return { ...state, reload }
}
function useNotice() {
  const [n, setN] = useState<{ ok: boolean; text: string } | null>(null)
  const t = useRef<ReturnType<typeof setTimeout>>(undefined)
  const show = (ok: boolean, text: string) => { setN({ ok, text }); clearTimeout(t.current); t.current = setTimeout(() => setN(null), 6000) }
  const el = n ? <div className={n.ok ? 'cr-note' : 'cr-error'} role="status">{n.text}</div> : null
  const run = async (fn: () => Promise<unknown>, done?: string) => { try { const r = await fn(); if (done) show(true, done); return r } catch (e) { show(false, (e as Error).message); return undefined } }
  return { el, show, run }
}
const pickFiles = (accept: string, multiple: boolean) => new Promise<File[]>((res) => {
  const i = document.createElement('input'); i.type = 'file'; i.accept = accept; i.multiple = multiple
  i.onchange = () => res([...(i.files ?? [])]); i.click()
})

/* ======================= Synchronizer ======================= */
type SyncResult = { status: 'ok' | 'error' | 'busy'; detail: string; ms: number }
export function SyncScreen() {
  const running = useRunning()
  const phones = useItems<PhoneData>('phone')
  const groups = useItems<{ color?: string }>('group')
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [main, setMain] = useState<string>('')
  const [paused, setPaused] = useState(false)
  const [results, setResults] = useState<Record<string, SyncResult & { action: string }>>({})
  const [url, setUrl] = useState('https://'); const [pkg, setPkg] = useState('')
  const all = running.map((r) => ({ ...r, t: { cid: r.cid, serial: r.d.serial } }))
  const mainT = all.find((r) => keyOf(r.t) === main) ?? all.find((r) => sel.has(keyOf(r.t))) ?? all[0]
  const typed = useRef(''); const typeTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  const down = useRef<{ nx: number; ny: number; t: number } | null>(null)
  const surface = useRef<HTMLDivElement>(null)

  /** Sends one action to the main phone, and to every selected phone unless synchronising is paused. */
  const broadcast = async (action: string, op: string, args: Record<string, unknown> = {}, file?: ArrayBuffer) => {
    const targets = all.filter((r) => (paused ? mainT && keyOf(r.t) === keyOf(mainT.t) : sel.has(keyOf(r.t)) || (mainT && keyOf(r.t) === keyOf(mainT.t))))
    setResults((s) => { const n = { ...s }; for (const r of targets) n[keyOf(r.t)] = { action, status: 'busy', detail: '…', ms: 0 }; return n })
    await Promise.all(targets.map(async (r) => {
      const t0 = Date.now()
      try { const out = await call<{ result?: string }>(r.t, op, args, file); setResults((s) => ({ ...s, [keyOf(r.t)]: { action, status: 'ok', detail: out?.result ?? 'Done', ms: Date.now() - t0 } })) }
      catch (e) { setResults((s) => ({ ...s, [keyOf(r.t)]: { action, status: 'error', detail: (e as Error).message, ms: Date.now() - t0 } })) }
    }))
  }
  const norm = (e: { clientX: number; clientY: number }) => {
    const el = surface.current?.querySelector('canvas:not([hidden]), img'); const r = el?.getBoundingClientRect()
    if (!r) return null
    return { nx: (e.clientX - r.left) / r.width, ny: (e.clientY - r.top) / r.height }
  }
  const onDown = (e: React.PointerEvent) => { const p = norm(e); if (p) down.current = { ...p, t: Date.now() }; surface.current?.focus() }
  const onUp = (e: React.PointerEvent) => {
    const d = down.current; down.current = null; const p = norm(e); if (!d || !p) return
    if (Math.hypot(p.nx - d.nx, p.ny - d.ny) < 0.015) void broadcast('Tap', 'input.tap', { nx: p.nx, ny: p.ny })
    else void broadcast('Swipe', 'input.swipe', { nx1: d.nx, ny1: d.ny, nx2: p.nx, ny2: p.ny, ms: Math.max(300, Date.now() - d.t) })
  }
  const flush = () => { const t = typed.current; typed.current = ''; if (t) void broadcast(`Type "${t.slice(0, 20)}"`, 'input.text', { text: t }) }
  const onKey = (e: React.KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey) return
    if (e.key.length === 1) { e.preventDefault(); typed.current += e.key; clearTimeout(typeTimer.current); typeTimer.current = setTimeout(flush, 300); return }
    const code = ({ Enter: 66, Backspace: 67, Tab: 61, Escape: 111 } as Record<string, number>)[e.key]
    if (code !== undefined) { e.preventDefault(); flush(); void broadcast(e.key, 'input.key', { code }) }
  }
  const toggle = (k: string) => setSel((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n })
  const selectGroup = (gid: string) => {
    const serials = new Set((phones.items ?? []).filter((p) => p.data.groupId === gid).map((p) => `${p.data.computerId}|${p.data.serial}`))
    setSel(new Set(all.filter((r) => serials.has(keyOf(r.t)) || (phones.items ?? []).some((p) => p.data.groupId === gid && p.data.avd && p.data.avd === r.d.avd && p.data.computerId === r.cid)).map((r) => keyOf(r.t))))
  }
  if (!all.length) return <NoPhones />
  const count = paused ? 1 : new Set([...sel, ...(mainT ? [keyOf(mainT.t)] : [])]).size
  return (
    <div className="cr-sync">
      <div className="cr-toolbar">
        <button className="cr-btn" onClick={() => setSel(new Set(all.map((r) => keyOf(r.t))))}>Select all</button>
        <button className="cr-btn" onClick={() => setSel(new Set())}>Clear</button>
        <select aria-label="Select a group" value="" onChange={(e) => e.target.value && selectGroup(e.target.value)}>
          <option value="">Select a device group…</option>
          {(groups.items ?? []).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
        </select>
        <button className={`cr-btn${paused ? ' is-on' : ''}`} onClick={() => setPaused((p) => !p)} data-testid="sync-pause">{paused ? <><Play size={14} /> Resume synchronising</> : <><Pause size={14} /> Pause synchronising</>}</button>
        <span className="cr-muted" data-testid="sync-count">{paused ? 'Paused: only the main phone receives input' : `Controlling ${count} phone${count === 1 ? '' : 's'}`}</span>
      </div>
      <div className="cr-sync-grid">
        <div>
          {mainT && (
            <div className="cr-sync-surface" ref={surface} tabIndex={0} onKeyDown={onKey} onPointerDown={onDown} onPointerUp={onUp} data-testid="sync-surface">
              <PhoneScreen computerId={mainT.t.cid} serial={mainT.t.serial} quality="medium" controls={false} />
              <div className="cr-sync-overlay" aria-hidden />
            </div>
          )}
          <div className="cr-phone-keys">
            <button title="Back" onClick={() => void broadcast('Back', 'input.key', { code: 4 })}><ArrowLeft size={15} /></button>
            <button title="Home" onClick={() => void broadcast('Home', 'input.key', { code: 3 })}><Home size={15} /></button>
            <button title="Recent apps" onClick={() => void broadcast('Recent apps', 'input.key', { code: 187 })}><StopIcon size={14} /></button>
          </div>
          <p className="cr-muted cr-small">Click or drag on the main phone: the same tap or swipe lands at the same relative spot on every selected phone. Click it, then type to type on all of them.</p>
        </div>
        <div className="cr-side-panel">
          <table className="cr-table" data-testid="sync-table">
            <thead><tr><th>Sync</th><th>Main</th><th>Phone</th><th>Last action</th><th>Result</th></tr></thead>
            <tbody>{all.map((r) => { const k = keyOf(r.t); const res = results[k]; return (
              <tr key={k}>
                <td><input type="checkbox" aria-label={`Synchronise ${r.d.serial}`} checked={sel.has(k)} onChange={() => toggle(k)} /></td>
                <td><input type="radio" name="sync-main" aria-label={`Main phone ${r.d.serial}`} checked={mainT ? keyOf(mainT.t) === k : false} onChange={() => setMain(k)} /></td>
                <td>{label(r.d)}<div className="cr-muted cr-small">{r.d.serial} · {r.computer}</div></td>
                <td>{res?.action ?? '—'}</td>
                <td className={res?.status === 'error' ? 'cr-bad' : res?.status === 'ok' ? 'cr-good' : 'cr-muted'}>{res ? `${res.status === 'busy' ? 'Running…' : res.detail}${res.ms ? ` · ${res.ms} ms` : ''}` : '—'}</td>
              </tr>) })}</tbody>
          </table>
          <h4>Actions on every selected phone</h4>
          <div className="cr-inline"><input aria-label="Web address" value={url} onChange={(e) => setUrl(e.target.value)} /><button className="cr-btn" onClick={() => void broadcast('Open web address', 'url.open', { url })}><Link2 size={14} /> Open</button></div>
          <div className="cr-inline"><input aria-label="App id" placeholder="App id, e.g. org.fdroid.fdroid" value={pkg} onChange={(e) => setPkg(e.target.value.trim())} /><button className="cr-btn" disabled={!pkg} onClick={() => void broadcast(`Open ${pkg}`, 'app.launch', { pkg })}><Play size={14} /> Open app</button><button className="cr-btn" disabled={!pkg} onClick={() => void broadcast(`Stop ${pkg}`, 'app.stop', { pkg })}><StopIcon size={14} /> Stop app</button></div>
          <button className="cr-btn" onClick={async () => { const [f] = await pickFiles('.apk', false); if (f) await broadcast(`Install ${f.name}`, 'apk.install', { name: f.name }, await f.arrayBuffer()) }}><Package size={14} /> Install an APK on all</button>
        </div>
      </div>
    </div>
  )
}

/* ======================= Application Manager ======================= */
type AppRow = { pkg: string; versionCode: string; system: boolean; disabled: boolean }
export function AppsScreen() {
  const { target, picker } = usePicker('apps')
  const [system, setSystem] = useState(false); const [q, setQ] = useState('')
  const [info, setInfo] = useState<Record<string, unknown> | null>(null)
  const [sel, setSel] = useState<Set<string>>(new Set())
  const [multi, setMulti] = useState(false)
  const n = useNotice()
  const apps = useAsync(target ? () => call<{ apps: AppRow[] }>(target, 'apps.details', { system }) : null, [target && keyOf(target), system])
  if (!target) return <NoPhones />
  const rows = (apps.data?.apps ?? []).filter((a) => !q || a.pkg.toLowerCase().includes(q.toLowerCase()))
  const act = (op: string, pkg: string, done: string, ask?: string) => async () => { if (ask && !confirmAction(ask)) return; await n.run(() => call(target, op, { pkg }), done); apps.reload() }
  const bulk = async (op: string, verb: string) => {
    if (!sel.size || !confirmAction(`${verb} ${sel.size} app${sel.size === 1 ? '' : 's'}?`)) return
    const fails: string[] = []
    for (const pkg of sel) await call(target, op, { pkg }).catch((e) => fails.push(`${pkg}: ${(e as Error).message}`))
    n.show(!fails.length, fails.length ? fails.join(' · ') : `${verb}: done for ${sel.size}`); setSel(new Set()); apps.reload()
  }
  return (
    <>
      <div className="cr-toolbar">
        {picker}
        <div className="cr-search"><Search size={14} /><input placeholder="Search apps" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <label className="cr-inline"><input type="checkbox" checked={system} onChange={(e) => setSystem(e.target.checked)} /> Show system apps</label>
        <button className="cr-btn" onClick={apps.reload}><RefreshCw size={14} /> Refresh</button>
        <button className="cr-btn cr-btn-primary" onClick={async () => { const files = await pickFiles('.apk', true); for (const f of files) await n.run(async () => { const r = await call<{ result: string }>(target, 'apk.install', { name: f.name }, await f.arrayBuffer()); if (!/Success/i.test(r.result)) throw new Error(`${f.name}: ${r.result}`) }, `Installed ${f.name}`); apps.reload() }}><Package size={14} /> Install APK</button>
        <button className="cr-btn" onClick={() => setMulti(true)}><Package size={14} /> Install on several phones</button>
      </div>
      {sel.size > 0 && <div className="cr-bulk"><span>{sel.size} selected</span><button className="cr-btn" onClick={() => void bulk('app.stop', 'Stop')}>Stop</button><button className="cr-btn" onClick={() => void bulk('app.clear', 'Clear data of')}>Clear data</button><button className="cr-btn cr-btn-danger" onClick={() => void bulk('app.uninstall', 'Uninstall')}>Uninstall</button></div>}
      {n.el}
      {apps.loading && !apps.data ? <div className="cr-loading">Reading the phone's apps…</div> : apps.error ? <div className="cr-error">{apps.error}</div> : rows.length === 0 ? <Empty title="No apps match" /> : (
        <table className="cr-table" data-testid="apps-table">
          <thead><tr><th><input type="checkbox" aria-label="Select all" checked={sel.size === rows.length} onChange={(e) => setSel(e.target.checked ? new Set(rows.map((r) => r.pkg)) : new Set())} /></th><th>App id</th><th>Version code</th><th>Type</th><th>State</th><th /></tr></thead>
          <tbody>{rows.map((a) => (
            <tr key={a.pkg}>
              <td><input type="checkbox" aria-label={`Select ${a.pkg}`} checked={sel.has(a.pkg)} onChange={() => setSel((s) => { const x = new Set(s); if (x.has(a.pkg)) x.delete(a.pkg); else x.add(a.pkg); return x })} /></td>
              <td>{a.pkg}</td><td className="cr-muted">{a.versionCode || '—'}</td><td>{a.system ? 'System' : 'Installed'}</td>
              <td>{a.disabled ? <span className="cr-pill is-warn">Disabled</span> : <span className="cr-pill">Enabled</span>}</td>
              <td className="cr-row-actions">
                <button className="cr-link" onClick={act('app.launch', a.pkg, `Opened ${a.pkg}`)}>Open</button>
                <button className="cr-link" onClick={act('app.stop', a.pkg, `Stopped ${a.pkg}`)}>Stop</button>
                <button className="cr-link" onClick={() => void n.run(async () => setInfo(await call(target, 'app.info', { pkg: a.pkg })))}>Details</button>
                <button className="cr-link" onClick={() => void n.run(async () => { const f = await link.requestFile(target.cid, 'app.apk', { serial: target.serial, pkg: a.pkg }); download(f.blob, f.name) }, `Downloaded ${a.pkg}.apk`)}>APK</button>
                <button className="cr-link" onClick={act('app.clear', a.pkg, `Cleared data of ${a.pkg}`, `Clear all data of ${a.pkg}? Its accounts, settings and files on the phone are erased.`)}>Clear data</button>
                {a.disabled ? <button className="cr-link" onClick={act('app.enable', a.pkg, `Enabled ${a.pkg}`)}>Enable</button> : <button className="cr-link" onClick={act('app.disable', a.pkg, `Disabled ${a.pkg}`, `Disable ${a.pkg}? It stays installed but cannot run.`)}>Disable</button>}
                {!a.system && <button className="cr-link cr-bad" onClick={act('app.uninstall', a.pkg, `Uninstalled ${a.pkg}`, `Uninstall ${a.pkg} and delete its data from the phone?`)}>Uninstall</button>}
              </td>
            </tr>))}</tbody>
        </table>
      )}
      <AppCompat target={target} installed={new Set((apps.data?.apps ?? []).map((a) => a.pkg))} onChanged={apps.reload} />
      {multi && <MultiInstall onClose={() => setMulti(false)} />}
      {info && (
        <Dialog title={String(info.pkg)} onClose={() => setInfo(null)}>
          <dl className="cr-dl" data-testid="app-info">
            <dt>Version</dt><dd>{String(info.versionName || '—')} ({String(info.versionCode || '—')})</dd>
            <dt>Target Android SDK</dt><dd>{String(info.targetSdk || '—')}</dd>
            <dt>Installed</dt><dd>{String(info.firstInstall || '—')}</dd>
            <dt>Updated</dt><dd>{String(info.lastUpdate || '—')}</dd>
            <dt>Granted permissions</dt><dd>{(info.granted as string[]).length ? (info.granted as string[]).map((p) => <div key={p} className="cr-small">{p.replace('android.permission.', '')}</div>) : 'None'}</dd>
          </dl>
        </Dialog>
      )}
    </>
  )
}

/** Install one or more APKs on several running phones at once, phone by phone, with a result for each. */
function MultiInstall({ onClose }: { onClose: () => void }) {
  const running = useRunning()
  const [sel, setSel] = useState<Set<string>>(new Set(running.map((r) => keyOf({ cid: r.cid, serial: r.d.serial }))))
  const [files, setFiles] = useState<File[]>([]); const [log, setLog] = useState<string[]>([]); const [busy, setBusy] = useState(false)
  const go = async () => {
    setBusy(true); setLog([])
    for (const f of files) {
      const buf = await f.arrayBuffer()
      for (const r of running.filter((x) => sel.has(keyOf({ cid: x.cid, serial: x.d.serial })))) {
        const res = await call<{ result: string }>({ cid: r.cid, serial: r.d.serial }, 'apk.install', { name: f.name }, buf.slice(0)).then((x) => x.result, (e: Error) => e.message)
        setLog((l) => [...l, `${/Success/i.test(res) ? '✓' : '✗'} ${f.name} → ${label(r.d)} (${r.d.serial}): ${res}`])
      }
    }
    setBusy(false)
  }
  return (
    <Dialog title="Install on several phones" onClose={onClose}>
      <div className="cr-checks">{running.map((r) => { const k = keyOf({ cid: r.cid, serial: r.d.serial }); return <label key={k}><input type="checkbox" checked={sel.has(k)} onChange={() => setSel((s) => { const x = new Set(s); if (x.has(k)) x.delete(k); else x.add(k); return x })} /> {label(r.d)} <span className="cr-muted">{r.d.serial} · {r.computer}</span></label> })}</div>
      <button className="cr-btn" onClick={async () => setFiles(await pickFiles('.apk', true))}><Package size={14} /> Choose APK files</button> <span className="cr-small">{files.map((f) => f.name).join(', ')}</span>
      {log.length > 0 && <pre className="cr-pre" data-testid="multi-install-log">{log.join('\n')}</pre>}
      <div className="cr-dialog-foot"><button className="cr-btn" onClick={onClose}>Close</button><button className="cr-btn cr-btn-primary" disabled={busy || !files.length || !sel.size} onClick={() => void go()}>{busy ? 'Installing…' : `Install on ${sel.size} phone(s)`}</button></div>
    </Dialog>
  )
}

/** Apps people market with. The check really opens the app on this phone and reports what works. */
const POPULAR: [string, string][] = [['com.zhiliaoapp.musically', 'TikTok'], ['com.instagram.android', 'Instagram'], ['com.pinterest', 'Pinterest'], ['com.google.android.youtube', 'YouTube'], ['com.facebook.katana', 'Facebook'], ['com.android.chrome', 'Chrome'], ['com.android.vending', 'Google Play Store']]
type AppCheck = { pkg: string; name: string; abis: string; ok: boolean; at: string; steps: { name: string; ok: boolean; detail: string; ms: number }[] }
function AppCompat({ target, installed, onChanged }: { target: Target; installed: Set<string>; onChanged: () => void }) {
  const [results, setResults] = useState<Record<string, AppCheck>>(() => JSON.parse(localStorage.getItem('desknoty.creator.compat') ?? '{}'))
  const [busy, setBusy] = useState<string | null>(null)
  const n = useNotice()
  const key = (pkg: string) => `${target.serial}|${pkg}`
  const check = async (pkg: string) => {
    setBusy(pkg)
    const r = await n.run(() => call<AppCheck>(target, 'app.check', { pkg }, undefined, 240_000)) as AppCheck | undefined
    if (r) setResults((x) => { const y = { ...x, [key(pkg)]: r }; localStorage.setItem('desknoty.creator.compat', JSON.stringify(y)); return y })
    setBusy(null)
  }
  return (
    <div className="cr-card cr-prose" data-testid="app-compat">
      <h3>App compatibility check</h3>
      <p className="cr-small">Opens the app on this phone, checks it reaches the front, scrolls, stays running, logs no crash and has an internet connection. Sign-in, posting and uploads are yours to try: each platform decides whether it allows virtual devices.</p>
      {n.el}
      <table className="cr-table"><thead><tr><th>App</th><th>On this phone</th><th>Last check</th><th /></tr></thead><tbody>
        {POPULAR.map(([pkg, name]) => { const r = results[key(pkg)]; const has = installed.has(pkg) || pkg === 'com.android.vending' || pkg === 'com.android.chrome'; return (
          <tr key={pkg}>
            <td><b>{name}</b> <span className="cr-small">{pkg}</span></td>
            <td>{installed.has(pkg) ? 'Installed' : <button className="cr-link" onClick={() => void n.run(() => call(target, 'app.store', { pkg }), `Opened ${name} in Google Play on the phone. Install it there, then run the check.`)}>Get it on Google Play</button>}</td>
            <td>{r ? <details><summary className={r.ok ? '' : 'cr-bad'}>{r.ok ? 'Works' : `${r.steps.filter((s) => !s.ok).length} problem(s)`} · {new Date(r.at).toLocaleString()}</summary><ul>{r.steps.map((s) => <li key={s.name} className={s.ok ? '' : 'cr-bad'}>{s.ok ? '✓' : '✗'} {s.name}: {s.detail}</li>)}</ul></details> : <span className="cr-muted">Not checked</span>}</td>
            <td><button className="cr-btn" disabled={!!busy || !has} onClick={() => void check(pkg).then(onChanged)}>{busy === pkg ? 'Checking…' : 'Check'}</button></td>
          </tr>) })}
      </tbody></table>
    </div>
  )
}

/* ======================= File Manager ======================= */
type Entry = { name: string; dir: boolean; link: boolean; size: number; mtime: number }
const PLACES = ['/sdcard', '/sdcard/Download', '/sdcard/DCIM', '/sdcard/Pictures', '/sdcard/Movies', '/data/local/tmp']
export function FilesScreen() {
  const { target, picker, running } = usePicker('files')
  const [path, setPath] = useState('/sdcard'); const [q, setQ] = useState(''); const [drag, setDrag] = useState(false)
  const [progress, setProgress] = useState<string | null>(null)
  const [sel, setSel] = useState<Set<string>>(new Set()); const [picking, setPicking] = useState(false); const [sendTo, setSendTo] = useState<string[] | null>(null)
  const n = useNotice()
  const list = useAsync(target ? () => call<{ path: string; entries: Entry[] }>(target, 'files.list', { path }) : null, [target && keyOf(target), path])
  useEffect(() => setSel(new Set()), [path, target && keyOf(target)]) // eslint-disable-line react-hooks/exhaustive-deps
  const storage = useAsync(target ? () => call<{ volumes: Array<{ mount: string; total: number; used: number; free: number }> }>(target, 'files.storage') : null, [target && keyOf(target)])
  if (!target) return <NoPhones />
  const join = (name: string) => `${path === '/' ? '' : path}/${name}`
  const send = async (files: File[]) => {
    const fails: string[] = []
    for (const [i, f] of files.entries()) {
      setProgress(`Uploading ${f.name} (${i + 1} of ${files.length}, ${fmtBytes(f.size)})…`)
      try { await call(target, 'files.upload', { path, name: f.name }, await f.arrayBuffer()) } catch (e) { fails.push(`${f.name}: ${(e as Error).message}`) }
    }
    setProgress(null); n.show(!fails.length, fails.length ? fails.join(' · ') : `Uploaded ${files.length} file${files.length === 1 ? '' : 's'} to ${path}`); list.reload(); storage.reload()
  }
  const rows = (list.data?.entries ?? []).filter((e) => !q || e.name.toLowerCase().includes(q.toLowerCase()))
  const crumbs = path.split('/').filter(Boolean)
  /** Move or copy the selected items into another folder on the same phone. */
  const relocate = (op: 'files.rename' | 'files.copy') => {
    const dest = prompt(`${op === 'files.copy' ? 'Copy' : 'Move'} ${sel.size} item(s) to which folder? (full path)`, path); if (!dest || !dest.startsWith('/')) return
    void (async () => { const fails: string[] = []; for (const name of sel) await call(target, op, { path: join(name), to: `${dest.replace(/\/+$/, '')}/${name}` }).catch((e) => fails.push(`${name}: ${(e as Error).message}`))
      n.show(!fails.length, fails.length ? fails.join(' · ') : `${op === 'files.copy' ? 'Copied' : 'Moved'} ${sel.size} item(s) to ${dest}`); setSel(new Set()); list.reload() })()
  }
  const removeSel = () => { if (!confirmAction(`Delete ${sel.size} item(s) from the phone? This cannot be undone.`)) return
    void (async () => { const fails: string[] = []; for (const name of sel) await call(target, 'files.delete', { path: join(name) }).catch((e) => fails.push(`${name}: ${(e as Error).message}`)); n.show(!fails.length, fails.length ? fails.join(' · ') : `Deleted ${sel.size} item(s)`); setSel(new Set()); list.reload(); storage.reload() })() }
  const others = running.filter((r) => r.cid === target.cid && r.d.serial !== target.serial)
  return (
    <div className={`cr-files${drag ? ' is-drag' : ''}`} onDragOver={(e) => { e.preventDefault(); setDrag(true) }} onDragLeave={() => setDrag(false)} onDrop={(e) => { e.preventDefault(); setDrag(false); const fs = [...e.dataTransfer.files]; if (fs.length) void send(fs) }}>
      <div className="cr-toolbar">
        {picker}
        <select aria-label="Places" value="" onChange={(e) => e.target.value && setPath(e.target.value)}><option value="">Go to…</option>{PLACES.map((p) => <option key={p}>{p}</option>)}</select>
        <button className="cr-btn" disabled={path === '/'} onClick={() => setPath(path.replace(/\/[^/]+$/, '') || '/')}><ArrowUp size={14} /> Up</button>
        <button className="cr-btn" onClick={() => { list.reload(); storage.reload() }}><RefreshCw size={14} /> Refresh</button>
        <button className="cr-btn" onClick={() => { const name = prompt('New folder name'); if (name && !name.includes('/')) void n.run(() => call(target, 'files.mkdir', { path: join(name) }), `Created ${name}`).then(list.reload) }}><FolderPlus size={14} /> New folder</button>
        <button className="cr-btn cr-btn-primary" onClick={async () => { const fs = await pickFiles('*/*', true); if (fs.length) await send(fs) }}><Upload size={14} /> Upload</button>
        <button className="cr-btn" onClick={() => setPicking(true)}><Upload size={14} /> From Media Library</button>
        <div className="cr-search"><Search size={14} /><input placeholder="Filter this folder" value={q} onChange={(e) => setQ(e.target.value)} /></div>
      </div>
      <div className="cr-crumbs" data-testid="files-path">
        <button className="cr-link" onClick={() => setPath('/')}>/</button>
        {crumbs.map((c, i) => <span key={i}><button className="cr-link" onClick={() => setPath(`/${crumbs.slice(0, i + 1).join('/')}`)}>{c}</button>{i < crumbs.length - 1 ? ' / ' : ''}</span>)}
        {storage.data?.volumes.map((v) => <span key={v.mount} className="cr-muted cr-small"> · {v.mount}: {fmtBytes(v.free)} free of {fmtBytes(v.total)}</span>)}
      </div>
      {n.el}{progress && <div className="cr-note">{progress}</div>}
      {sel.size > 0 && <div className="cr-bulk" data-testid="files-bulk"><span>{sel.size} selected</span>
        <button className="cr-btn" onClick={() => relocate('files.rename')}>Move to…</button>
        <button className="cr-btn" onClick={() => relocate('files.copy')}>Copy to…</button>
        <button className="cr-btn" disabled={!others.length} title={others.length ? '' : 'Start another phone on this computer'} onClick={() => setSendTo([...sel])}>Send to another phone</button>
        <button className="cr-btn cr-btn-danger" onClick={removeSel}>Delete</button></div>}
      {picking && <MediaPicker multiple title="Send from Media Library" onClose={() => setPicking(false)} onPick={(items) => { setPicking(false); const dir = path.startsWith('/sdcard/DCIM') ? 'DCIM' : 'Download'
        void n.run(() => api('/media/transfer', { method: 'POST', json: { ids: items.map((i) => i.id), computerId: target.cid, serials: [target.serial], dir } }), `Sending ${items.length} file(s) to /sdcard/${dir === 'DCIM' ? 'DCIM/Desknoty' : 'Download'} — progress in Running Tasks.`) }} />}
      {sendTo && <Dialog title={`Send ${sendTo.length} item(s) to another phone`} onClose={() => setSendTo(null)}>
        <p className="cr-small">Copies into the other phone's Download folder. Both phones must run on the same computer.</p>
        <div className="cr-checks">{others.map((r) => <button key={r.d.serial} className="cr-btn" onClick={() => { const items = sendTo; setSendTo(null); void (async () => { const fails: string[] = []; for (const name of items) await call(target, 'files.transfer', { path: join(name), toSerial: r.d.serial, toDir: '/sdcard/Download' }, undefined, 900_000).catch((e) => fails.push(`${name}: ${(e as Error).message}`)); n.show(!fails.length, fails.length ? fails.join(' · ') : `Sent ${items.length} item(s) to ${label(r.d)}`) })() }}>{label(r.d)} · {r.d.serial}</button>)}</div>
      </Dialog>}
      {list.loading && !list.data ? <div className="cr-loading">Reading the folder…</div> : list.error ? <div className="cr-error">{list.error}</div> : rows.length === 0 ? <Empty title="This folder is empty"><p>Drop files here, or use Upload.</p></Empty> : (
        <table className="cr-table" data-testid="files-table">
          <thead><tr><th><input type="checkbox" aria-label="Select all" checked={sel.size === rows.length && rows.length > 0} onChange={(ev) => setSel(ev.target.checked ? new Set(rows.map((r) => r.name)) : new Set())} /></th><th>Name</th><th>Size</th><th>Modified</th><th /></tr></thead>
          <tbody>{rows.map((e) => (
            <tr key={e.name}>
              <td><input type="checkbox" aria-label={`Select ${e.name}`} checked={sel.has(e.name)} onChange={() => setSel((s0) => { const x = new Set(s0); if (x.has(e.name)) x.delete(e.name); else x.add(e.name); return x })} /></td>
              <td>{e.dir ? <button className="cr-link" onClick={() => setPath(join(e.name))}><Folder size={14} /> {e.name}</button> : <span><FileIcon size={14} /> {e.name}</span>}{e.link ? <span className="cr-muted cr-small"> (link)</span> : null}</td>
              <td className="cr-muted">{e.dir ? '—' : e.size < 1e6 ? `${Math.max(1, Math.round(e.size / 1024))} KB` : fmtBytes(e.size)}</td>
              <td className="cr-muted">{e.mtime ? new Date(e.mtime).toLocaleString() : '—'}</td>
              <td className="cr-row-actions">
                {!e.dir && <button className="cr-link" onClick={() => void n.run(async () => { const f = await link.requestFile(target.cid, 'files.pull', { serial: target.serial, path: join(e.name) }); download(f.blob, f.name) }, `Downloaded ${e.name}`)}><Download size={13} /> Download</button>}
                <button className="cr-link" onClick={() => { const to = prompt('New name', e.name); if (to && to !== e.name && !to.includes('/')) void n.run(() => call(target, 'files.rename', { path: join(e.name), to: join(to) }), `Renamed to ${to}`).then(list.reload) }}><Pencil size={13} /> Rename</button>
                <button className="cr-link cr-bad" onClick={() => { if (confirmAction(`Delete ${e.name}${e.dir ? ' and everything inside it' : ''} from the phone? This cannot be undone.`)) void n.run(() => call(target, 'files.delete', { path: join(e.name) }), `Deleted ${e.name}`).then(() => { list.reload(); storage.reload() }) }}><Trash2 size={13} /> Delete</button>
              </td>
            </tr>))}</tbody>
        </table>
      )}
    </div>
  )
}

/* ======================= Network Manager ======================= */
type NetInfo = { interfaces: Array<{ name: string; address: string }>; defaultRoute: string; dns: string[]; proxy: string; wifi: boolean; airplane: boolean; registered: boolean; validated: boolean; activeDefault: string }
type Check = { label: string; ok: boolean; detail: string; ms: number }
export function NetworkScreen() {
  const { target, picker } = usePicker('network')
  const n = useNotice()
  const [checks, setChecks] = useState<Check[] | null>(null); const [testing, setTesting] = useState(false)
  const [host, setHost] = useState('example.com'); const [ph, setPh] = useState(''); const [pp, setPp] = useState('8080')
  const info = useAsync(target ? () => call<NetInfo>(target, 'net.info') : null, [target && keyOf(target)])
  if (!target) return <NoPhones />
  const i = info.data
  const test = async () => { setTesting(true); setChecks(null); await n.run(async () => setChecks((await call<{ checks: Check[] }>(target, 'net.test', { host }, undefined, 60_000)).checks)); setTesting(false) }
  const Row = ({ k, children }: { k: string; children: ReactNode }) => <><dt>{k}</dt><dd>{children}</dd></>
  return (
    <>
      <div className="cr-toolbar">{picker}<button className="cr-btn" onClick={info.reload}><RefreshCw size={14} /> Refresh</button></div>
      {n.el}
      <div className="cr-cards">
        <div className="cr-card" data-testid="net-info">
          <h4>Connection</h4>
          {info.loading && !i ? <div className="cr-loading">Reading…</div> : info.error ? <div className="cr-error">{info.error}</div> : i && (
            <dl className="cr-dl">
              <Row k="Connectivity service">{i.registered ? <span className="cr-good">Network registered{i.validated ? ' · internet verified by Android' : ''}</span> : <span className="cr-muted">No network registered. If the test shows the name lookup failing, use Repair network.</span>}</Row>
              <Row k="Addresses">{i.interfaces.length ? i.interfaces.map((x) => <div key={x.name}>{x.name}: {x.address}</div>) : 'None'}</Row>
              <Row k="Default route">{i.defaultRoute || 'None'}</Row>
              <Row k="DNS servers">{i.dns.filter(Boolean).join(', ') || 'None'}</Row>
              <Row k="Proxy">{i.proxy || 'None'}</Row>
              <Row k="Wi-Fi">{i.wifi ? 'On' : 'Off'}</Row>
              <Row k="Airplane mode">{i.airplane ? 'On' : 'Off'}</Row>
            </dl>
          )}
          <div className="cr-inline">
            <button className="cr-btn" onClick={() => void n.run(() => call(target, 'net.wifi', { on: !i?.wifi }), `Wi-Fi turned ${i?.wifi ? 'off' : 'on'}`).then(info.reload)}><Wifi size={14} /> Turn Wi-Fi {i?.wifi ? 'off' : 'on'}</button>
            <button className="cr-btn" onClick={() => void n.run(() => call(target, 'net.airplane', { on: !i?.airplane }), `Airplane mode ${i?.airplane ? 'off' : 'on'}`).then(info.reload)}><Plane size={14} /> Airplane mode {i?.airplane ? 'off' : 'on'}</button>
          </div>
        </div>
        <div className="cr-card">
          <h4>Test the connection</h4>
          <div className="cr-inline"><input aria-label="Host to test" value={host} onChange={(e) => setHost(e.target.value.trim())} /><button className="cr-btn cr-btn-primary" disabled={testing} onClick={() => void test()}>{testing ? 'Testing…' : 'Run test'}</button></div>
          {checks && <ul className="cr-checks" data-testid="net-checks">{checks.map((c) => <li key={c.label} className={c.ok ? 'cr-good' : 'cr-bad'}><b>{c.ok ? '✓' : '✗'} {c.label}</b><div className="cr-muted cr-small">{c.detail}{c.ms ? ` · ${c.ms} ms` : ''}</div></li>)}</ul>}
          <h4>Repair</h4>
          <p className="cr-muted cr-small">If the phone has an address but apps have no internet or DNS, this registers its connection with Android. Needs root on the phone (Android Emulator images without Google Play, or rooted devices).</p>
          <button className="cr-btn" data-testid="net-repair" onClick={() => void n.run(async () => { const r = await call<{ checks: Check[] }>(target, 'net.repair', {}, undefined, 60_000); setChecks(r.checks) }, 'Network repaired; results below').then(info.reload)}><Wrench size={14} /> Repair network</button>
        </div>
        <div className="cr-card">
          <h4>HTTP proxy</h4>
          <p className="cr-muted cr-small">Sends the phone's web traffic through a proxy you run or rent. Leave it off unless you need it.</p>
          <div className="cr-inline"><input aria-label="Proxy host" placeholder="proxy.example.com" value={ph} onChange={(e) => setPh(e.target.value.trim())} /><input aria-label="Proxy port" style={{ width: 80 }} value={pp} onChange={(e) => setPp(e.target.value.replace(/\D/g, ''))} /></div>
          <div className="cr-inline">
            <button className="cr-btn" disabled={!ph || !pp} onClick={() => void n.run(() => call(target, 'net.proxy', { host: ph, port: Number(pp) }), `Proxy set to ${ph}:${pp}`).then(info.reload)}>Use proxy</button>
            <button className="cr-btn" disabled={!i?.proxy} onClick={() => void n.run(() => call(target, 'net.proxy', { clear: true }), 'Proxy removed').then(info.reload)}>Remove proxy</button>
          </div>
        </div>
      </div>
    </>
  )
}

/* ======================= ADB tools ======================= */
export function AdbScreen() {
  const { target, picker } = usePicker('adb')
  const [tab, setTab] = useState<'shell' | 'logcat' | 'props' | 'device'>('shell')
  if (!target) return <><ConnectBox /><NoPhones /></>
  return (
    <>
      <div className="cr-toolbar">
        {picker}
        {(['shell', 'logcat', 'props', 'device'] as const).map((t) => <button key={t} className={`cr-btn${tab === t ? ' is-on' : ''}`} onClick={() => setTab(t)}>{{ shell: 'Shell', logcat: 'Logcat', props: 'Properties', device: 'Device' }[t]}</button>)}
      </div>
      {tab === 'shell' && <Shell key={keyOf(target)} target={target} />}
      {tab === 'logcat' && <Logcat key={keyOf(target)} target={target} />}
      {tab === 'props' && <Props key={keyOf(target)} target={target} />}
      {tab === 'device' && <DeviceTools target={target} />}
    </>
  )
}
function Shell({ target }: { target: Target }) {
  const [cmd, setCmd] = useState(''); const [busy, setBusy] = useState(false)
  const [log, setLog] = useState<Array<{ cmd: string; output: string; code: number; ms: number }>>([])
  const [hist, setHist] = useState<string[]>(() => JSON.parse(localStorage.getItem('desknoty.creator.shellHistory') ?? '[]'))
  const [hi, setHi] = useState(-1)
  const out = useRef<HTMLDivElement>(null)
  useEffect(() => { out.current?.scrollTo(0, out.current.scrollHeight) }, [log])
  const runCmd = async () => {
    const c = cmd.trim(); if (!c) return
    setBusy(true); setCmd(''); setHi(-1)
    const h = [c, ...hist.filter((x) => x !== c)].slice(0, 50); setHist(h); localStorage.setItem('desknoty.creator.shellHistory', JSON.stringify(h))
    try { const r = await call<{ output: string; code: number; ms: number }>(target, 'adb.shell', { command: c }, undefined, 620_000); setLog((l) => [...l, { cmd: c, ...r }]) }
    catch (e) { setLog((l) => [...l, { cmd: c, output: (e as Error).message, code: 1, ms: 0 }]) }
    setBusy(false)
  }
  return (
    <div className="cr-term">
      <p className="cr-muted cr-small">Runs on the phone as the ADB shell user, like <code>adb shell</code>. Commands are kept in your activity log; their output is not stored.</p>
      <div className="cr-term-out" ref={out} data-testid="shell-out">
        {log.length === 0 && <span className="cr-muted">Try: getprop ro.product.model · pm list packages -3 · df -h · dumpsys battery</span>}
        {log.map((l, i) => <div key={i}><div className="cr-term-cmd">$ {l.cmd} <span className="cr-muted">({l.code === 0 ? 'ok' : `exit ${l.code}`}, {l.ms} ms)</span></div><pre>{l.output}</pre></div>)}
      </div>
      <form className="cr-inline" onSubmit={(e) => { e.preventDefault(); void runCmd() }}>
        <Terminal size={14} />
        <input aria-label="Shell command" value={cmd} disabled={busy} placeholder={busy ? 'Running…' : 'Type a command and press Enter'} onChange={(e) => setCmd(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'ArrowUp' && hist.length) { e.preventDefault(); const n = Math.min(hi + 1, hist.length - 1); setHi(n); setCmd(hist[n]) } if (e.key === 'ArrowDown') { e.preventDefault(); const n = hi - 1; setHi(n); setCmd(n >= 0 ? hist[n] : '') } }} style={{ flex: 1 }} />
        <button className="cr-btn cr-btn-primary" disabled={busy || !cmd.trim()}>Run</button>
        <button type="button" className="cr-btn" onClick={() => setLog([])}>Clear</button>
      </form>
    </div>
  )
}
function Logcat({ target }: { target: Target }) {
  const [level, setLevel] = useState('I'); const [filter, setFilter] = useState(''); const [lines, setLines] = useState(300); const [live, setLive] = useState(false)
  const n = useNotice()
  const data = useAsync(() => call<{ lines: string[] }>(target, 'adb.logcat', { level, filter, lines }, undefined, 40_000), [level, filter, lines])
  useEffect(() => { if (!live) return; const t = setInterval(data.reload, 3000); return () => clearInterval(t) }, [live, data.reload])
  return (
    <>
      <div className="cr-toolbar">
        <select aria-label="Level" value={level} onChange={(e) => setLevel(e.target.value)}>{[['V', 'Verbose'], ['D', 'Debug'], ['I', 'Info'], ['W', 'Warning'], ['E', 'Error'], ['F', 'Fatal']].map(([k, v]) => <option key={k} value={k}>{v} and above</option>)}</select>
        <div className="cr-search"><Search size={14} /><input placeholder="Filter (e.g. an app id)" value={filter} onChange={(e) => setFilter(e.target.value)} /></div>
        <select aria-label="Lines" value={lines} onChange={(e) => setLines(+e.target.value)}>{[100, 300, 1000, 5000].map((x) => <option key={x} value={x}>Last {x}</option>)}</select>
        <button className="cr-btn" onClick={data.reload}><RefreshCw size={14} /> Refresh</button>
        <button className={`cr-btn${live ? ' is-on' : ''}`} onClick={() => setLive((l) => !l)}>{live ? 'Stop following' : 'Follow'}</button>
        <button className="cr-btn" onClick={() => data.data && download(new Blob([data.data.lines.join('\n')], { type: 'text/plain' }), `logcat-${target.serial.replace(/\W/g, '_')}.txt`)}><Download size={14} /> Save</button>
        <button className="cr-btn" onClick={() => { if (confirmAction('Clear the phone\'s log buffer?')) void n.run(() => call(target, 'adb.logcat.clear'), 'Log cleared').then(data.reload) }}><Trash2 size={14} /> Clear</button>
      </div>
      {n.el}
      {data.error ? <div className="cr-error">{data.error}</div> : <pre className="cr-term-out cr-log" data-testid="logcat">{data.data ? data.data.lines.join('\n') || 'No lines match.' : 'Reading…'}</pre>}
    </>
  )
}
function Props({ target }: { target: Target }) {
  const [q, setQ] = useState('')
  const data = useAsync(() => call<{ props: Array<{ key: string; value: string }> }>(target, 'adb.props'), [])
  const rows = (data.data?.props ?? []).filter((p) => !q || `${p.key} ${p.value}`.toLowerCase().includes(q.toLowerCase()))
  return (
    <>
      <div className="cr-toolbar"><div className="cr-search"><Search size={14} /><input placeholder="Search properties" value={q} onChange={(e) => setQ(e.target.value)} /></div><button className="cr-btn" onClick={data.reload}><RefreshCw size={14} /> Refresh</button><span className="cr-muted">{rows.length} properties</span></div>
      {data.error ? <div className="cr-error">{data.error}</div> : <table className="cr-table" data-testid="props-table"><thead><tr><th>Property</th><th>Value</th></tr></thead><tbody>{rows.slice(0, 1000).map((p) => <tr key={p.key}><td>{p.key}</td><td className="cr-muted">{p.value}</td></tr>)}</tbody></table>}
    </>
  )
}
function DeviceTools({ target }: { target: Target }) {
  const n = useNotice()
  const reboot = (mode?: string) => { if (confirmAction(`Restart ${target.serial}${mode ? ` into ${mode}` : ''}? Unsaved work in its apps is lost.`)) void n.run(() => call(target, 'adb.reboot', { mode }), 'Restarting') }
  return (
    <div className="cr-cards">
      <div className="cr-card"><h4>Restart</h4>{n.el}
        <div className="cr-inline"><button className="cr-btn" onClick={() => reboot()}>Restart</button><button className="cr-btn" onClick={() => reboot('recovery')}>Recovery</button><button className="cr-btn" onClick={() => reboot('bootloader')}>Bootloader</button></div>
      </div>
      <ConnectBox />
    </div>
  )
}
function ConnectBox() {
  const { computers, refreshDevices } = useCreator()
  const online = computers.filter((c) => c.online)
  const [cid, setCid] = useState(''); const [hostPort, setHostPort] = useState('')
  const n = useNotice()
  const c = online.find((x) => x.id === cid) ?? online[0]
  if (!c) return null
  return (
    <div className="cr-card"><h4>Connect a phone over the network</h4>
      <p className="cr-muted cr-small">For a phone or emulator with wireless debugging on: enter its address and port.</p>
      {n.el}
      <div className="cr-inline">
        {online.length > 1 && <select aria-label="Computer" value={c.id} onChange={(e) => setCid(e.target.value)}>{online.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>}
        <input aria-label="Address and port" placeholder="192.168.1.20:5555" value={hostPort} onChange={(e) => setHostPort(e.target.value.trim())} />
        <button className="cr-btn" disabled={!hostPort} onClick={() => void n.run(async () => { const r = await link.request<{ result: string }>(c.id, 'adb.connect', { host: hostPort }); await refreshDevices(); n.show(!/fail|unable|cannot/i.test(r.result), r.result) })}><Info size={14} /> Connect</button>
      </div>
    </div>
  )
}
