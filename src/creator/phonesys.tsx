import { useEffect, useState } from 'react'
import { Download, RefreshCw, Cpu, MemoryStick, HardDrive, Gauge, X } from 'lucide-react'
import { api, fmtBytes, link } from './api'
import { Empty, useCreator } from './screens'

interface Img { id: string; api: number; android: string; tag: string; abi: string; label: string; playStore: boolean; installed: boolean; runsHere: boolean; recommended: boolean }

/** Android version picker: installed versions, plus official images this computer can download (Android 9 to 16). */
export function AndroidVersions({ computerId, value, onChange, fallback }: { computerId: string; value: string; onChange: (v: string) => void; fallback: string[] }) {
  const [list, setList] = useState<Img[] | null>(null)
  const [note, setNote] = useState(''); const [can, setCan] = useState(false)
  const [busy, setBusy] = useState(false); const [msg, setMsg] = useState<string | null>(null)
  const [dl, setDl] = useState(''); const [accept, setAccept] = useState(false)
  const load = (refresh = false) => {
    if (!computerId) return
    setBusy(true)
    link.request<{ images: Img[]; canDownload: boolean; note: string }>(computerId, 'sdk.images', { refresh }, undefined, 240_000)
      .then((r) => { setList(r.images); setCan(r.canDownload); setNote(r.note); if (!value) { const best = r.images.find((i) => i.installed && i.recommended) ?? r.images.find((i) => i.installed); if (best) onChange(best.id) } },
        () => setList(fallback.map((id) => ({ id, api: 0, android: '', tag: '', abi: '', label: id.split(';').slice(1).join(' · '), playStore: id.includes('playstore'), installed: true, runsHere: true, recommended: false }))))
      .finally(() => setBusy(false))
  }
  useEffect(() => { setList(null); load() }, [computerId]) // eslint-disable-line react-hooks/exhaustive-deps
  const installed = (list ?? []).filter((i) => i.installed)
  const more = (list ?? []).filter((i) => !i.installed)
  const download = () => api<{ taskId: string }>(`/computers/${computerId}/android-images`, { method: 'POST', json: { image: dl, acceptLicense: accept } })
    .then(() => setMsg('Downloading on your computer (about 1–2 GB). Progress is in Running Tasks; pick it here when it finishes.'), (e) => setMsg(e.message))
  return (
    <div className="cr-field" data-testid="android-versions">
      <span>Android version</span>
      <div className="cr-vrow">
        <select value={value} onChange={(e) => onChange(e.target.value)} aria-label="Android version">
          <option value="">{list === null ? 'Reading this computer…' : installed.length ? 'Choose…' : 'No Android version installed yet: download one below'}</option>
          {installed.map((i) => <option key={i.id} value={i.id}>{i.label}{i.recommended ? ' (recommended)' : ''}{i.runsHere ? '' : ' — not for this computer’s processor'}</option>)}
        </select>
        <button className="cr-icon-btn" type="button" title="Check again" disabled={busy} onClick={() => load(true)}><RefreshCw size={13} className={busy ? 'cr-spin' : ''} /></button>
      </div>
      {can && more.length > 0 && (
        <details className="cr-more">
          <summary>Download another Android version</summary>
          <select value={dl} onChange={(e) => setDl(e.target.value)} aria-label="Android version to download">
            <option value="">Choose…</option>
            {more.map((i) => <option key={i.id} value={i.id}>{i.label}{i.recommended ? ' (recommended)' : ''}</option>)}
          </select>
          <label className="cr-check"><input type="checkbox" checked={accept} onChange={(e) => setAccept(e.target.checked)} /> I accept the <a href="https://developer.android.com/studio/terms" target="_blank" rel="noreferrer">Android SDK License</a>{dl.includes('playstore') ? ' and the Google Play image terms' : ''}.</label>
          <button className="cr-btn" type="button" disabled={!dl || !accept} onClick={download}><Download size={13} /> Download</button>
          <p className="cr-small">"Google Play" versions include the Play Store, so you can sign in and install apps such as TikTok or Instagram. Versions without it can be rooted for network tools.</p>
        </details>
      )}
      {note && <p className="cr-small">{note}</p>}
      {msg && <p className="cr-small" role="status">{msg}</p>}
    </div>
  )
}

interface Stats {
  cpu: number | null; cores: number; memTotal: number; memFree: number; disk: { free: number; total: number } | null
  gpu: { name: string; util: number; memUsedMb?: number; memTotalMb?: number } | null
  phones: { avd: string; pid: number; memMb: number; cpu: number | null }[]
  queue: { avd: string; position: number; since: string; why: string }[]
  limits: { maxPhones: number; reserveMb: number }; suggestedMax: number
}
interface Info { os: string; cpuModel: string; version: string; sdk: string | null; acceleration: boolean; accelDetail?: string; chrome: boolean; mirror: boolean }

const Meter = ({ pct, warn = 85 }: { pct: number; warn?: number }) => <div className={`cr-meter${pct >= warn ? ' is-hot' : ''}`}><span style={{ width: `${Math.max(0, Math.min(100, pct))}%` }} /></div>

function ComputerCard({ id, name }: { id: string; name: string }) {
  const [s, setS] = useState<Stats | null>(null); const [info, setInfo] = useState<Info | null>(null)
  const [err, setErr] = useState<string | null>(null)
  const [lim, setLim] = useState<{ maxPhones: number; reserveMb: number } | null>(null)
  useEffect(() => {
    let alive = true
    link.request<Info>(id, 'system.info', {}, undefined, 70_000).then((r) => alive && setInfo(r), () => {})
    const load = () => link.request<Stats>(id, 'system.stats', {}, undefined, 20_000).then((r) => { if (alive) { setS(r); setErr(null) } }, (e) => alive && setErr(e.message))
    void load(); const t = setInterval(load, 3000)
    return () => { alive = false; clearInterval(t) }
  }, [id])
  useEffect(() => { if (s && !lim) setLim(s.limits) }, [s, lim])
  const memUsed = s ? s.memTotal - s.memFree : 0
  return (
    <div className="cr-card cr-prose" data-testid="resources-card">
      <h3>{name}</h3>
      {info && <p className="cr-small">{info.os} · {info.cpuModel} · companion {info.version}</p>}
      {info && <p className={info.acceleration ? 'cr-small' : 'cr-small cr-bad'}>{info.acceleration ? 'Hardware virtualisation is on: phones run at full speed.' : `Hardware virtualisation is off: phones run very slowly. Turn on "Windows Hypervisor Platform" in Windows Features and VT-x/AMD-V in the BIOS. ${info.accelDetail ?? ''}`}</p>}
      {err && <p className="cr-bad">{err.includes('Not supported') ? 'Update the companion on this computer to see live resource use.' : err}</p>}
      {!s ? (!err && <p className="cr-muted">Reading…</p>) : <>
        <div className="cr-stat-row"><Cpu size={14} /> <b>CPU</b> {s.cpu ?? '…'}% of {s.cores} cores</div><Meter pct={s.cpu ?? 0} />
        <div className="cr-stat-row"><MemoryStick size={14} /> <b>Memory</b> {fmtBytes(memUsed)} of {fmtBytes(s.memTotal)} used · {fmtBytes(s.memFree)} free</div><Meter pct={(memUsed / s.memTotal) * 100} />
        {s.gpu ? <><div className="cr-stat-row"><Gauge size={14} /> <b>GPU</b> {s.gpu.name} · {s.gpu.util}%{s.gpu.memTotalMb ? ` · ${s.gpu.memUsedMb} of ${s.gpu.memTotalMb} MB` : ''}</div><Meter pct={s.gpu.util} /></>
          : <div className="cr-stat-row cr-muted"><Gauge size={14} /> GPU use is not reported on this computer.</div>}
        {s.disk && <><div className="cr-stat-row"><HardDrive size={14} /> <b>Phone storage disk</b> {fmtBytes(s.disk.free)} free of {fmtBytes(s.disk.total)}</div><Meter pct={(1 - s.disk.free / s.disk.total) * 100} warn={90} /></>}
        <h4>Running phones ({s.phones.length})</h4>
        {s.phones.length ? <table className="cr-table"><thead><tr><th>Phone</th><th>CPU</th><th>Memory</th></tr></thead><tbody>
          {s.phones.map((p) => <tr key={p.pid}><td>{p.avd || `process ${p.pid}`}</td><td>{p.cpu ?? '…'}%</td><td>{p.memMb} MB</td></tr>)}
        </tbody></table> : <p className="cr-muted">No emulator is running.</p>}
        {s.queue.length > 0 && <>
          <h4>Waiting to start ({s.queue.length})</h4>
          <ul>{s.queue.map((q) => <li key={q.avd}>#{q.position} {q.avd} <span className="cr-small">{q.why}</span> <button className="cr-icon-btn" title="Cancel" onClick={() => void link.request(id, 'phone.queue.cancel', { avd: q.avd })}><X size={12} /></button></li>)}</ul>
        </>}
        {lim && <div className="cr-limits">
          <h4>Limits</h4>
          <p className="cr-small">Phones start only when there is memory for them; others wait in the queue and start by themselves. Saved phone profiles are unlimited.</p>
          <label className="cr-field"><span>Most phones running at once (0 = as many as memory allows; about {s.suggestedMax} fit)</span><input type="number" min={0} max={64} value={lim.maxPhones} onChange={(e) => setLim({ ...lim, maxPhones: +e.target.value })} /></label>
          <label className="cr-field"><span>Memory kept free for your computer (MB)</span><input type="number" min={0} step={256} value={lim.reserveMb} onChange={(e) => setLim({ ...lim, reserveMb: +e.target.value })} /></label>
          <button className="cr-btn" onClick={() => link.request(id, 'phone.settings', { avd: '_computer', set: lim }).then(() => setErr(null), (e) => setErr(e.message))}>Save limits</button>
        </div>}
      </>}
    </div>
  )
}

/** Computer Resources: live CPU, memory, GPU and disk, per computer and per phone, with the start queue. */
export function ResourcesScreen() {
  const { computers } = useCreator()
  const online = computers.filter((c) => c.online)
  if (!online.length) return <Empty title="No computer online"><p>Start the companion on your computer to see its resources.</p></Empty>
  return <div className="cr-cards">{online.map((c) => <ComputerCard key={c.id} id={c.id} name={c.name} />)}</div>
}

/** Per-phone network settings that survive restarts. */
export function PhoneNetwork({ computerId, avd, serial }: { computerId: string; avd?: string; serial?: string }) {
  const [dns, setDns] = useState(''); const [gpu, setGpu] = useState('auto'); const [msg, setMsg] = useState<string | null>(null)
  useEffect(() => { if (avd) link.request<{ settings: { dns?: string; gpu?: string } }>(computerId, 'phone.settings', { avd }).then((r) => { setDns(r.settings.dns ?? ''); setGpu(r.settings.gpu ?? 'auto') }, () => {}) }, [computerId, avd])
  const save = (v: string) => link.request(computerId, 'phone.settings', { avd, set: { dns: v } }).then(async () => {
    setDns(v)
    if (!serial) return setMsg(v ? 'Saved. It applies when the phone next starts.' : 'Saved: the phone uses your computer’s DNS from its next start.')
    // Apply now as well where the phone allows it (images without Google Play); otherwise from the next start.
    try { await link.request(computerId, 'net.repair', { serial, dns: v }); setMsg('Saved and applied now. It also applies on every start.') }
    catch { setMsg('Saved. Restart the phone to apply it (this Android image does not allow changing DNS while running).') }
  }, (e) => setMsg(e.message))
  if (!avd) return null
  return (
    <div className="cr-card cr-prose" data-testid="phone-network">
      <p><b>Internet</b> If websites do not open but the phone shows Wi-Fi, your computer's DNS may not work inside Android (common with VPNs or company networks). Fixed DNS servers solve this and stay after restarts.</p>
      <div className="cr-vrow"><input value={dns} placeholder="Use the computer's DNS" onChange={(e) => setDns(e.target.value)} aria-label="DNS servers" />
        <button className="cr-btn" onClick={() => void save(dns.trim())}>Save</button>
        <button className="cr-btn" onClick={() => void save('8.8.8.8,1.1.1.1')}>Fix DNS</button></div>
      <label className="cr-field"><span>Graphics (applies on next start)</span>
        <select value={gpu} onChange={(e) => { const v = e.target.value; link.request(computerId, 'phone.settings', { avd, set: { gpu: v } }).then(() => { setGpu(v); setMsg('Saved. Restart the phone to use it.') }, (er) => setMsg(er.message)) }}>
          <option value="auto">Automatic (graphics card when available)</option><option value="host">Always the graphics card (fastest)</option><option value="swiftshader_indirect">Software (if the screen is black or glitchy)</option>
        </select></label>
      <label className="cr-field"><span>Graphics (applies on next start)</span>
        <select value={gpu} onChange={(e) => { const v = e.target.value; link.request(computerId, 'phone.settings', { avd, set: { gpu: v } }).then(() => { setGpu(v); setMsg('Saved. Restart the phone to use it.') }, (er) => setMsg(er.message)) }}>
          <option value="auto">Automatic (graphics card when available)</option><option value="host">Always the graphics card (fastest)</option><option value="swiftshader_indirect">Software (if the screen is black or glitchy)</option>
        </select></label>
      {msg && <p className="cr-small" role="status">{msg}</p>}
    </div>
  )
}
