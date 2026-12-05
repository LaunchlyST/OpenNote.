/**
 * Phase 7: team members and permissions, the developer API (keys + usage),
 * MCP integration, webhooks, developer documentation and backups. Every
 * action calls a real server route; secrets (API keys, webhook signing
 * secrets, invite links) are shown once and never stored in the browser.
 */
import { Fragment, useEffect, useState } from 'react'
import { Plus, Trash2, Copy, RefreshCw, Send, KeyRound, Download, ShieldCheck, RotateCcw, LogOut, Check } from 'lucide-react'
import { api, creatorUrl, fmtBytes, fmtTime, useApi, useItems, WORKSPACE_KEY, workspaceId } from './api'
import { Dialog, Empty, confirmAction } from './screens'
import { apiUrl } from '../lib/api-base'

interface Role { id: string; label: string; perms: string[] }
interface Member { id: string; email: string; name: string | null; role: string; roleLabel: string; perms: { add?: string[]; remove?: string[] }; effective: string[]; status: string; createdAt: string; acceptedAt: string | null }
interface TeamData { workspace: { ownerId: string; ownerName: string; ownerEmail?: string; myRole: string }; members: Member[]; workspaces: { ownerId: string; name: string; role: string }[]; invites: { id: string; ownerName: string; role: string }[] }

const copy = (t: string) => { void navigator.clipboard?.writeText(t) }
const errText = (e: unknown) => (e as Error).message
const PERM_LABEL: Record<string, string> = {
  'devices.view': 'See phones and computers', 'devices.control': 'Control phones', 'devices.manage': 'Create, delete and configure phones',
  'media.view': 'See media', 'media.edit': 'Upload and edit media',
  'automation.view': 'See workflows and tasks', 'automation.edit': 'Edit workflows and schedules', 'automation.run': 'Run workflows',
  'social.view': 'See accounts and posts', 'social.edit': 'Write drafts', 'social.publish': 'Publish and schedule posts',
  'developer.manage': 'API keys and webhooks', 'team.manage': 'Invite and manage members', 'backups.manage': 'Make and restore backups',
  'settings.manage': 'Change workspace settings', 'activity.view': 'See activity logs',
}

function Secret({ label, value, onDone }: { label: string; value: string; onDone: () => void }) {
  const [copied, setCopied] = useState(false)
  return (
    <div className="cr-note cr-secret" role="status" data-testid="secret-once">
      <b>{label}</b> Copy it now: it will not be shown again.
      <div className="cr-secret-row"><code>{value}</code>
        <button className="cr-btn" onClick={() => { copy(value); setCopied(true) }}>{copied ? <Check size={14} /> : <Copy size={14} />}{copied ? 'Copied' : 'Copy'}</button>
        <button className="cr-btn" onClick={onDone}>Done</button></div>
    </div>
  )
}

/* ------------------------------------------------------------------ team */

export function TeamScreen() {
  const { data, reload, error } = useApi<TeamData>('/team')
  const { data: roles } = useApi<{ roles: Role[] }>('/team/roles')
  const [msg, setMsg] = useState('')
  const [link, setLink] = useState('')
  const [email, setEmail] = useState('')
  const [role, setRole] = useState('viewer')
  const [busy, setBusy] = useState(false)

  // Accept an emailed invitation link (/creator/team-members?invite=…).
  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get('invite')
    if (!token) return
    history.replaceState(null, '', window.location.pathname)
    api<{ ownerId: string }>('/team/accept', { method: 'POST', json: { token } })
      .then((r) => { localStorage.setItem(WORKSPACE_KEY, r.ownerId); setMsg('Invitation accepted. You are now working in that workspace.'); setTimeout(() => location.reload(), 900) })
      .catch((e) => setMsg(errText(e)))
  }, [])

  const invite = async () => {
    setBusy(true); setMsg('')
    try { const r = await api<{ url: string; emailed: boolean }>('/team/invite', { method: 'POST', json: { email, role } }); setLink(r.url); setMsg(r.emailed ? `Invitation emailed to ${email}.` : 'Email is not set up, so share the link below with them.'); setEmail(''); void reload() }
    catch (e) { setMsg(errText(e)) } finally { setBusy(false) }
  }
  const setMemberRole = async (m: Member, r: string) => { try { await api(`/team/${m.id}`, { method: 'PATCH', json: { role: r } }); void reload() } catch (e) { setMsg(errText(e)) } }
  const remove = async (m: Member) => {
    if (!confirmAction(`${m.status === 'active' ? 'Remove' : 'Cancel the invitation for'} ${m.email}? Their access ends immediately.`)) return
    try { await api(`/team/${m.id}`, { method: 'DELETE' }); void reload() } catch (e) { setMsg(errText(e)) }
  }
  const accept = async (id: string) => { try { const r = await api<{ ownerId: string }>('/team/accept', { method: 'POST', json: { id } }); switchTo(r.ownerId) } catch (e) { setMsg(errText(e)) } }
  const leave = async () => {
    const ws = data?.workspace
    if (!ws || !confirmAction(`Leave ${ws.ownerName}'s workspace? You lose access until they invite you again.`)) return
    try { await api('/team/leave', { method: 'POST', json: { ownerId: ws.ownerId } }); switchTo('') } catch (e) { setMsg(errText(e)) }
  }
  const mine = data && data.workspaces[0]?.ownerId === data.workspace.ownerId
  const canManage = data && (data.workspace.myRole === 'owner' || data.workspace.myRole === 'admin')

  return (
    <div data-testid="team-screen">
      {msg && <div className="cr-note" role="status">{msg}</div>}
      {link && <Secret label="Invitation link (valid 7 days)." value={link} onDone={() => setLink('')} />}
      {error && <div className="cr-note is-bad">{error}</div>}
      {data && (
        <div className="cr-card">
          <div className="cr-hrow"><b>Workspace</b>
            <select className="cr-input" value={workspaceId() || data.workspaces[0]?.ownerId} onChange={(e) => switchTo(e.target.value === data.workspaces[0]?.ownerId ? '' : e.target.value)} aria-label="Switch workspace" data-testid="ws-switch">
              {data.workspaces.map((w) => <option key={w.ownerId} value={w.ownerId}>{w.name} ({w.role})</option>)}
            </select>
            <span className="cr-muted">Your role here: {data.workspace.myRole}</span>
            {!mine && <button className="cr-btn" onClick={leave}><LogOut size={14} />Leave</button>}
          </div>
          {data.invites.length > 0 && <div className="cr-stack">{data.invites.map((i) => (
            <div key={i.id} className="cr-hrow"><span>{i.ownerName} invited you as {i.role}.</span><button className="cr-btn cr-btn-primary" onClick={() => accept(i.id)}>Accept</button></div>))}</div>}
        </div>
      )}
      {canManage && (
        <div className="cr-card">
          <h3>Invite someone</h3>
          <div className="cr-hrow">
            <input className="cr-input" type="email" placeholder="name@example.com" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Email" data-testid="invite-email" />
            <select className="cr-input" value={role} onChange={(e) => setRole(e.target.value)} aria-label="Role">{roles?.roles.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}</select>
            <button className="cr-btn cr-btn-primary" disabled={!email || busy} onClick={invite} data-testid="invite-send"><Send size={14} />Send invitation</button>
          </div>
          <p className="cr-muted">Members sign in with their own Desknoty account and need their own Pro plan to open Creator. Phones, media and posts stay in this workspace.</p>
        </div>
      )}
      {data && (data.members.length ? (
        <table className="cr-table">
          <thead><tr><th>Member</th><th>Role</th><th>Status</th><th>Since</th><th /></tr></thead>
          <tbody>{data.members.map((m) => (
            <tr key={m.id}>
              <td><b>{m.name ?? m.email}</b>{m.name && <div className="cr-muted">{m.email}</div>}</td>
              <td>{canManage ? <select className="cr-input" value={m.role} onChange={(e) => setMemberRole(m, e.target.value)} aria-label={`Role for ${m.email}`}>{roles?.roles.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}</select> : m.roleLabel}</td>
              <td><span className={`cr-pill${m.status === 'active' ? ' is-live' : m.status === 'invited' ? ' is-warn' : ' is-bad'}`}>{m.status}</span></td>
              <td>{fmtTime(m.acceptedAt ?? m.createdAt)}</td>
              <td>{canManage && <button className="cr-icon-btn" onClick={() => remove(m)} aria-label={`Remove ${m.email}`}><Trash2 size={14} /></button>}</td>
            </tr>))}</tbody>
        </table>
      ) : <Empty title="No team members yet">{canManage ? 'Invite someone above. You choose what each person can do.' : 'Only the workspace owner sees members.'}</Empty>)}
    </div>
  )
}

function switchTo(ownerId: string) {
  if (ownerId) localStorage.setItem(WORKSPACE_KEY, ownerId); else localStorage.removeItem(WORKSPACE_KEY)
  location.reload()
}

/* ------------------------------------------------------------------ permissions */

export function PermissionsScreen() {
  const { data: roles } = useApi<{ roles: Role[]; permissions: string[] }>('/team/roles')
  const { data, reload } = useApi<TeamData>('/team')
  const [msg, setMsg] = useState('')
  const canManage = data && (data.workspace.myRole === 'owner' || data.workspace.myRole === 'admin')
  if (!roles) return null
  const perms = roles.permissions
  const toggle = async (m: Member, p: string) => {
    const base = new Set(roles.roles.find((r) => r.id === m.role)?.perms ?? [])
    const eff = new Set(m.effective)
    if (eff.has(p)) eff.delete(p); else eff.add(p)
    const add = [...eff].filter((x) => !base.has(x)); const remove = [...base].filter((x) => !eff.has(x))
    try { await api(`/team/${m.id}`, { method: 'PATCH', json: { perms: { add, remove } } }); setMsg(`Updated ${m.email}.`); void reload() } catch (e) { setMsg(errText(e)) }
  }
  return (
    <div data-testid="permissions-screen">
      {msg && <div className="cr-note" role="status">{msg}</div>}
      <p className="cr-lead">Each role has a set of permissions. The owner always has all of them. Checked on the server for every request, the API and MCP included.</p>
      <div className="cr-scroll-x">
        <table className="cr-table cr-matrix">
          <thead><tr><th>Permission</th><th>Owner</th>{roles.roles.map((r) => <th key={r.id}>{r.label}</th>)}</tr></thead>
          <tbody>{perms.map((p) => (
            <tr key={p}><td>{PERM_LABEL[p] ?? p}<div className="cr-muted">{p}</div></td><td><Check size={14} aria-label="yes" /></td>
              {roles.roles.map((r) => <td key={r.id}>{r.perms.includes(p) ? <Check size={14} aria-label="yes" /> : <span className="cr-muted" aria-label="no">—</span>}</td>)}</tr>))}</tbody>
        </table>
      </div>
      <h3>Adjust a member</h3>
      {data?.members.filter((m) => m.status !== 'removed').length ? (
        <div className="cr-scroll-x">
          <table className="cr-table cr-matrix">
            <thead><tr><th>Permission</th>{data.members.map((m) => <th key={m.id}>{m.name ?? m.email}<div className="cr-muted">{m.roleLabel}</div></th>)}</tr></thead>
            <tbody>{perms.map((p) => (
              <tr key={p}><td>{PERM_LABEL[p] ?? p}</td>{data.members.map((m) => {
                const base = roles.roles.find((r) => r.id === m.role)?.perms.includes(p); const on = m.effective.includes(p)
                return <td key={m.id}><input type="checkbox" checked={on} disabled={!canManage || (p === 'team.manage' && data.workspace.myRole !== 'owner')} onChange={() => toggle(m, p)} aria-label={`${p} for ${m.email}`} />{on !== base && <span className="cr-muted"> changed</span>}</td>
              })}</tr>))}</tbody>
          </table>
        </div>
      ) : <Empty title="No members to adjust">Invite people in Team Members first.</Empty>}
    </div>
  )
}

/* ------------------------------------------------------------------ API */

interface Key { id: string; name: string; prefix: string; scopes: string[]; createdAt: string; expiresAt: string | null; lastUsedAt: string | null; revokedAt: string | null; rateLimit: number }
interface Usage { days: { day: string; calls: number; errors: number }[]; recent: { keyId: string; at: string; method: string; path: string; status: number; ms: number; via: string }[] }

export function ApiScreen() {
  const { data, reload, error } = useApi<{ items: Key[]; scopes: string[] }>('/dev/keys')
  const { data: usage, reload: reloadUsage } = useApi<Usage>('/dev/usage')
  const [open, setOpen] = useState(false)
  const [secret, setSecret] = useState('')
  const [msg, setMsg] = useState('')
  const revoke = async (k: Key) => { if (!confirmAction(`Revoke "${k.name}"? Anything using it stops working immediately.`)) return; try { await api(`/dev/keys/${k.id}`, { method: 'DELETE' }); void reload() } catch (e) { setMsg(errText(e)) } }
  const max = Math.max(1, ...(usage?.days.map((d) => d.calls) ?? [1]))
  const names = new Map((data?.items ?? []).map((k) => [k.id, k.name]))
  return (
    <div data-testid="api-screen">
      {msg && <div className="cr-note" role="status">{msg}</div>}
      {secret && <Secret label="Your new API key." value={secret} onDone={() => setSecret('')} />}
      {error && <div className="cr-note is-bad">{error}</div>}
      <div className="cr-toolbar">
        <p className="cr-lead">Use the REST API at <code>{apiUrl('/api/v1')}</code> with <code>Authorization: Bearer dsk_live_…</code>. Keys only reach this workspace and only what their scopes allow.</p>
        <button className="cr-btn cr-btn-primary" onClick={() => setOpen(true)} data-testid="key-new"><Plus size={14} />New key</button>
      </div>
      {data?.items.length ? (
        <table className="cr-table">
          <thead><tr><th>Name</th><th>Key</th><th>Scopes</th><th>Limit</th><th>Last used</th><th>Expires</th><th /></tr></thead>
          <tbody>{data.items.map((k) => (
            <tr key={k.id} className={k.revokedAt ? 'is-dim' : ''}>
              <td><b>{k.name}</b></td><td><code>{k.prefix}…</code></td><td>{k.scopes.join(', ')}</td><td>{k.rateLimit}/min</td>
              <td>{fmtTime(k.lastUsedAt)}</td><td>{k.revokedAt ? <span className="cr-pill is-bad">revoked</span> : k.expiresAt ? fmtTime(k.expiresAt) : 'Never'}</td>
              <td>{!k.revokedAt && <button className="cr-btn" onClick={() => revoke(k)}>Revoke</button>}</td>
            </tr>))}</tbody>
        </table>
      ) : <Empty title="No API keys">Create a key to use the API or connect an AI assistant through MCP.</Empty>}
      <div className="cr-card">
        <div className="cr-hrow"><h3>Usage, last 30 days</h3><button className="cr-icon-btn" onClick={() => void reloadUsage()} aria-label="Refresh usage"><RefreshCw size={14} /></button></div>
        {usage?.days.length ? (
          <div className="cr-bars" role="img" aria-label="Calls per day">{usage.days.map((d) => (
            <div key={d.day} className="cr-bar" title={`${d.day}: ${d.calls} calls, ${d.errors} errors`}><span style={{ height: `${(d.calls / max) * 100}%` }} /><small>{d.day.slice(5)}</small></div>))}</div>
        ) : <p className="cr-muted">No calls yet.</p>}
        {!!usage?.recent.length && (
          <table className="cr-table">
            <thead><tr><th>When</th><th>Key</th><th>Via</th><th>Request</th><th>Status</th><th>Time</th></tr></thead>
            <tbody>{usage.recent.slice(0, 50).map((l, i) => (
              <tr key={i}><td>{fmtTime(l.at)}</td><td>{names.get(l.keyId) ?? l.keyId}</td><td>{l.via}</td><td><code>{l.method} {l.path}</code></td>
                <td><span className={`cr-pill${l.status < 400 ? ' is-live' : ' is-bad'}`}>{l.status}</span></td><td>{l.ms} ms</td></tr>))}</tbody>
          </table>
        )}
      </div>
      {open && data && <KeyDialog scopes={data.scopes} onClose={() => setOpen(false)} onMade={(k) => { setOpen(false); setSecret(k); void reload() }} />}
    </div>
  )
}

function KeyDialog({ scopes, onClose, onMade }: { scopes: string[]; onClose: () => void; onMade: (key: string) => void }) {
  const [name, setName] = useState('')
  const [pick, setPick] = useState<string[]>(scopes.filter((s) => s.endsWith(':read')))
  const [days, setDays] = useState('90')
  const [rate, setRate] = useState('120')
  const [err, setErr] = useState('')
  const make = async () => { try { const r = await api<{ key: string }>('/dev/keys', { method: 'POST', json: { name, scopes: pick, expiresInDays: Number(days), rateLimit: Number(rate) } }); onMade(r.key) } catch (e) { setErr(errText(e)) } }
  return (
    <Dialog title="New API key" onClose={onClose}>
      <div className="cr-form">
        <label>Name<input className="cr-input" value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Zapier, my script" data-testid="key-name" /></label>
        <fieldset><legend>Scopes</legend>{scopes.map((s) => (
          <label key={s} className="cr-check"><input type="checkbox" checked={pick.includes(s)} onChange={(e) => setPick(e.target.checked ? [...pick, s] : pick.filter((x) => x !== s))} />{s}</label>))}</fieldset>
        <label>Expires<select className="cr-input" value={days} onChange={(e) => setDays(e.target.value)}><option value="30">In 30 days</option><option value="90">In 90 days</option><option value="365">In a year</option><option value="0">Never</option></select></label>
        <label>Requests per minute<input className="cr-input" type="number" min={10} max={1000} value={rate} onChange={(e) => setRate(e.target.value)} /></label>
        {err && <div className="cr-note is-bad">{err}</div>}
        <div className="cr-hrow"><button className="cr-btn" onClick={onClose}>Cancel</button><button className="cr-btn cr-btn-primary" disabled={!name || !pick.length} onClick={make} data-testid="key-create"><KeyRound size={14} />Create key</button></div>
      </div>
    </Dialog>
  )
}

/* ------------------------------------------------------------------ MCP */

interface McpTool { name: string; description: string; scope: string; confirm: string | null; input: Record<string, { type: string; description: string }> }

export function McpScreen() {
  const { data, error } = useApi<{ items: McpTool[] }>('/dev/mcp-tools')
  const url = new URL(apiUrl('/api/mcp'), window.location.origin).toString()
  const desktop = JSON.stringify({ mcpServers: { desknoty: { command: 'npx', args: ['-y', 'mcp-remote', url, '--header', 'Authorization:Bearer ${DESKNOTY_API_KEY}'], env: { DESKNOTY_API_KEY: 'dsk_live_…' } } } }, null, 2)
  const code = `claude mcp add --transport http desknoty ${url} --header "Authorization: Bearer dsk_live_…"`
  return (
    <div data-testid="mcp-screen">
      <p className="cr-lead">Let an AI assistant (Claude, or any MCP client) use your workspace through the Model Context Protocol. It authenticates with an API key and can only do what that key's scopes allow.</p>
      <div className="cr-card cr-prose">
        <h3>1. Create a key</h3><p>In <a href="/creator/api">API</a>, make a key with only the scopes the assistant needs (for example <code>devices:read</code> and <code>automation:read</code>).</p>
        <h3>2. Endpoint</h3><Snippet text={url} />
        <p className="cr-muted">Streamable HTTP, JSON responses. Send <code>Authorization: Bearer dsk_live_…</code>.</p>
        <h3>3. Add it to your client</h3>
        <p>Claude Code:</p><Snippet text={code} />
        <p>Claude Desktop or another client that reads <code>mcpServers</code>:</p><Snippet text={desktop} />
        <p className="cr-muted">Tools that change things (run a workflow, schedule a post, cancel a task) say so in their description, so the assistant asks you before using them. Nothing is published without a scheduled, approved post.</p>
      </div>
      <h3>Tools ({data?.items.length ?? 0})</h3>
      {error && <div className="cr-note is-bad">{error}</div>}
      <table className="cr-table">
        <thead><tr><th>Tool</th><th>What it does</th><th>Scope</th><th>Inputs</th></tr></thead>
        <tbody>{data?.items.map((t) => (
          <tr key={t.name}><td><code>{t.name}</code>{t.confirm && <div><span className="cr-pill is-warn">asks first</span></div>}</td><td>{t.description}</td><td>{t.scope}</td>
            <td>{Object.keys(t.input).length ? Object.entries(t.input).map(([k, v]) => <div key={k}><code>{k}</code> <span className="cr-muted">{v.type}</span></div>) : <span className="cr-muted">none</span>}</td></tr>))}</tbody>
      </table>
    </div>
  )
}

function Snippet({ text }: { text: string }) {
  const [done, setDone] = useState(false)
  return <div className="cr-snippet"><pre>{text}</pre><button className="cr-icon-btn" onClick={() => { copy(text); setDone(true); setTimeout(() => setDone(false), 1500) }} aria-label="Copy">{done ? <Check size={14} /> : <Copy size={14} />}</button></div>
}

/* ------------------------------------------------------------------ webhooks */

interface Hook { id: string; url: string; events: string[]; active: boolean; createdAt: string; failCount: number }
interface Delivery { id: string; event: string; status: string; attempts: number; code: number | null; response: string | null; error: string | null; ms: number | null; createdAt: string; deliveredAt: string | null; nextAt: string | null }

export function WebhooksScreen() {
  const { data, reload, error } = useApi<{ items: Hook[]; events: string[] }>('/dev/webhooks')
  const [edit, setEdit] = useState<Hook | 'new' | null>(null)
  const [view, setView] = useState<Hook | null>(null)
  const [secret, setSecret] = useState('')
  const [msg, setMsg] = useState('')
  const act = async (fn: () => Promise<unknown>, ok?: string) => { setMsg(''); try { await fn(); if (ok) setMsg(ok); void reload() } catch (e) { setMsg(errText(e)) } }
  const test = (h: Hook) => act(async () => { const r = await api<{ delivery: Delivery }>(`/dev/webhooks/${h.id}/test`, { method: 'POST' }); setMsg(`Test delivery: ${r.delivery.status}${r.delivery.code ? ` (HTTP ${r.delivery.code})` : ''}${r.delivery.error ? `: ${r.delivery.error}` : ''}`) })
  const rotate = (h: Hook) => confirmAction('Make a new signing secret? The old one stops working now.') && act(async () => { const r = await api<{ secret: string }>(`/dev/webhooks/${h.id}`, { method: 'PATCH', json: { rotate: true } }); setSecret(r.secret) })
  const del = (h: Hook) => confirmAction(`Delete the webhook to ${h.url}?`) && act(() => api(`/dev/webhooks/${h.id}`, { method: 'DELETE' }))
  return (
    <div data-testid="webhooks-screen">
      {msg && <div className="cr-note" role="status">{msg}</div>}
      {secret && <Secret label="Signing secret." value={secret} onDone={() => setSecret('')} />}
      {error && <div className="cr-note is-bad">{error}</div>}
      <div className="cr-toolbar">
        <p className="cr-lead">Desknoty POSTs JSON to your URL when events happen. Each request has a <code>Desknoty-Signature: t=…,v1=…</code> header: an HMAC-SHA256 of <code>t.body</code> made with the signing secret. Failed deliveries are retried with backoff.</p>
        <button className="cr-btn cr-btn-primary" onClick={() => setEdit('new')} data-testid="hook-new"><Plus size={14} />Add webhook</button>
      </div>
      {data?.items.length ? (
        <table className="cr-table">
          <thead><tr><th>URL</th><th>Events</th><th>Status</th><th /></tr></thead>
          <tbody>{data.items.map((h) => (
            <tr key={h.id}>
              <td><code>{h.url}</code></td><td>{h.events.join(', ')}</td>
              <td><span className={`cr-pill${!h.active ? '' : h.failCount ? ' is-warn' : ' is-live'}`}>{!h.active ? 'paused' : h.failCount ? `failing (${h.failCount})` : 'active'}</span></td>
              <td className="cr-row-actions">
                <button className="cr-btn" onClick={() => test(h)} data-testid="hook-test">Send test</button>
                <button className="cr-btn" onClick={() => setView(h)} data-testid="hook-deliveries">Deliveries</button>
                <button className="cr-btn" onClick={() => setEdit(h)}>Edit</button>
                <button className="cr-btn" onClick={() => act(() => api(`/dev/webhooks/${h.id}`, { method: 'PATCH', json: { active: !h.active } }))}>{h.active ? 'Pause' : 'Resume'}</button>
                <button className="cr-icon-btn" onClick={() => rotate(h)} aria-label="New signing secret" title="New signing secret"><KeyRound size={14} /></button>
                <button className="cr-icon-btn" onClick={() => del(h)} aria-label="Delete"><Trash2 size={14} /></button>
              </td>
            </tr>))}</tbody>
        </table>
      ) : <Empty title="No webhooks">Add one to hear about finished tasks, published posts, uploads, backups and offline computers.</Empty>}
      {edit && data && <HookDialog hook={edit === 'new' ? null : edit} events={data.events} onClose={() => setEdit(null)} onSaved={(s) => { setEdit(null); if (s) setSecret(s); void reload() }} />}
      {view && <Deliveries hook={view} onClose={() => setView(null)} />}
    </div>
  )
}

function HookDialog({ hook, events, onClose, onSaved }: { hook: Hook | null; events: string[]; onClose: () => void; onSaved: (secret?: string) => void }) {
  const [url, setUrl] = useState(hook?.url ?? 'https://')
  const [pick, setPick] = useState<string[]>(hook?.events ?? ['task.done', 'task.failed'])
  const [err, setErr] = useState('')
  const save = async () => {
    try {
      if (hook) { await api(`/dev/webhooks/${hook.id}`, { method: 'PATCH', json: { url, events: pick } }); onSaved() }
      else { const r = await api<{ secret: string }>('/dev/webhooks', { method: 'POST', json: { url, events: pick } }); onSaved(r.secret) }
    } catch (e) { setErr(errText(e)) }
  }
  return (
    <Dialog title={hook ? 'Edit webhook' : 'Add webhook'} onClose={onClose}>
      <div className="cr-form">
        <label>Endpoint URL (https)<input className="cr-input" value={url} onChange={(e) => setUrl(e.target.value)} data-testid="hook-url" /></label>
        <fieldset><legend>Events</legend>
          <label className="cr-check"><input type="checkbox" checked={pick.includes('*')} onChange={(e) => setPick(e.target.checked ? ['*'] : [])} />All events</label>
          {events.map((ev) => <label key={ev} className="cr-check"><input type="checkbox" disabled={pick.includes('*')} checked={pick.includes(ev) || pick.includes('*')} onChange={(e) => setPick(e.target.checked ? [...pick, ev] : pick.filter((x) => x !== ev))} />{ev}</label>)}
        </fieldset>
        {err && <div className="cr-note is-bad">{err}</div>}
        <div className="cr-hrow"><button className="cr-btn" onClick={onClose}>Cancel</button><button className="cr-btn cr-btn-primary" disabled={!pick.length} onClick={save} data-testid="hook-save">Save</button></div>
      </div>
    </Dialog>
  )
}

function Deliveries({ hook, onClose }: { hook: Hook; onClose: () => void }) {
  const { data, reload } = useApi<{ items: Delivery[] }>(`/dev/webhooks/${hook.id}/deliveries`)
  const [open, setOpen] = useState('')
  const redeliver = async (d: Delivery) => { await api(`/dev/deliveries/${d.id}/redeliver`, { method: 'POST' }); setTimeout(() => void reload(), 1500) }
  return (
    <Dialog title={`Deliveries · ${hook.url}`} onClose={onClose}>
      <div className="cr-hrow"><button className="cr-btn" onClick={() => void reload()}><RefreshCw size={14} />Refresh</button></div>
      {data?.items.length ? (
        <table className="cr-table">
          <thead><tr><th>When</th><th>Event</th><th>Result</th><th>Tries</th><th /></tr></thead>
          <tbody>{data.items.map((d) => (
            <Fragment key={d.id}>
              <tr onClick={() => setOpen(open === d.id ? '' : d.id)} className="cr-click">
                <td>{fmtTime(d.createdAt)}</td><td>{d.event}</td>
                <td><span className={`cr-pill${d.status === 'delivered' ? ' is-live' : d.status === 'failed' ? ' is-bad' : ' is-warn'}`}>{d.status}{d.code ? ` · ${d.code}` : ''}</span>{d.ms != null && <span className="cr-muted"> {d.ms} ms</span>}</td>
                <td>{d.attempts}</td>
                <td><button className="cr-btn" onClick={(e) => { e.stopPropagation(); void redeliver(d) }}><RotateCcw size={14} />Redeliver</button></td>
              </tr>
              {open === d.id && <tr><td colSpan={5}><pre className="cr-pre">{d.error ?? d.response ?? 'No response body.'}{d.nextAt ? `\nNext try: ${fmtTime(d.nextAt)}` : ''}</pre></td></tr>}
            </Fragment>))}</tbody>
        </table>
      ) : <Empty title="No deliveries yet">Send a test to see one here.</Empty>}
    </Dialog>
  )
}

/* ------------------------------------------------------------------ developer docs */

interface OpenApi { info: { description: string }; paths: Record<string, Record<string, { summary: string; description?: string; requestBody?: { content: { 'application/json': { example?: unknown } } } }>> }

export function DevDocsScreen() {
  const [spec, setSpec] = useState<OpenApi | null>(null)
  const [err, setErr] = useState('')
  const [q, setQ] = useState('')
  const base = new URL(apiUrl('/api/v1'), window.location.origin).toString()
  useEffect(() => { fetch(apiUrl('/api/v1/openapi.json')).then((r) => r.json()).then(setSpec).catch(() => setErr('Could not load the API reference.')) }, [])
  const ops = spec ? Object.entries(spec.paths).flatMap(([p, ms]) => Object.entries(ms).map(([m, o]) => ({ p, m, o }))).filter((x) => !q || `${x.p} ${x.o.summary}`.toLowerCase().includes(q.toLowerCase())) : []
  return (
    <div data-testid="devdocs-screen">
      <div className="cr-card cr-prose">
        <h3>Quick start</h3>
        <p>1. Create a key in <a href="/creator/api">API</a>. 2. Call the API from anywhere:</p>
        <Snippet text={`curl -H "Authorization: Bearer $DESKNOTY_API_KEY" ${base}/me`} />
        <p>Responses are JSON. Errors are <code>{'{"error":"…"}'}</code> with a 4xx/5xx status. Rate limits are per key (429 when exceeded). Device operations run on your own computer through the companion, so that computer must be online.</p>
        <h3>Webhook signatures</h3>
        <p>Each delivery has <code>Desknoty-Event</code>, <code>Desknoty-Delivery</code> and <code>Desknoty-Signature: t=1700000000,v1=…</code>, where <code>v1</code> is the hex HMAC-SHA256 of <code>{'`${t}.${rawBody}`'}</code> with your signing secret. Compare in constant time and reject timestamps older than five minutes.</p>
        <Snippet text={`import crypto from 'node:crypto'\nfunction verify(rawBody, header, secret) {\n  const { t, v1 } = Object.fromEntries(header.split(',').map((p) => p.split('=')))\n  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false\n  const want = crypto.createHmac('sha256', secret).update(\`\${t}.\${rawBody}\`).digest('hex')\n  return v1?.length === want.length && crypto.timingSafeEqual(Buffer.from(v1), Buffer.from(want))\n}`} />
        <p>Full machine-readable reference: <a href={apiUrl('/api/v1/openapi.json')} target="_blank" rel="noreferrer">openapi.json</a> (import it into Postman or Insomnia). AI assistants: see <a href="/creator/mcp-integration">MCP Integration</a>.</p>
      </div>
      <div className="cr-toolbar"><h3>Endpoints</h3><input className="cr-input cr-search-input" placeholder="Search endpoints" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search endpoints" /></div>
      {err && <div className="cr-note is-bad">{err}</div>}
      <table className="cr-table">
        <thead><tr><th>Method</th><th>Path</th><th>What it does</th><th>Scope</th></tr></thead>
        <tbody>{ops.map(({ p, m, o }) => (
          <tr key={`${m} ${p}`}><td><span className="cr-pill">{m.toUpperCase()}</span></td><td><code>{p}</code></td>
            <td>{o.summary}{o.requestBody?.content['application/json'].example !== undefined && <pre className="cr-pre">{JSON.stringify(o.requestBody.content['application/json'].example, null, 2)}</pre>}</td><td>{(o.description ?? '').replace('Scope: ', '')}</td></tr>))}</tbody>
      </table>
    </div>
  )
}

/* ------------------------------------------------------------------ backups */

interface Backup { id: string; kind: string; status: string; size: number; sha: string | null; summary: Record<string, unknown>; by: string; note: string; createdAt: string; verifiedAt: string | null; verifyOk: boolean | null; removedAt: string | null; removedWhy?: string | null }

export function BackupsScreen() {
  const { data, reload, error } = useApi<{ items: Backup[]; retention: number; schedules: { id: string; name: string; enabled: boolean; nextRunAt: string | null }[] }>('/backups')
  const { items: phones } = useItems<{ avd?: string; computerId?: string }>('phone')
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState('')
  const [keep, setKeep] = useState<string | null>(null)
  const [phone, setPhone] = useState('')
  const run = async (key: string, fn: () => Promise<string | void>) => { setBusy(key); setMsg(''); try { const m = await fn(); if (m) setMsg(m); void reload() } catch (e) { setMsg(errText(e)) } finally { setBusy('') } }
  const make = (what: string) => run(what, async () => { await api('/backups', { method: 'POST', json: { what } }); return `${what === 'media' ? 'Media' : 'Workspace'} backup made.` })
  const verify = (b: Backup) => run(b.id, async () => { const r = await api<{ ok: boolean; note: string }>(`/backups/${b.id}/verify`, { method: 'POST' }); return r.ok ? `Backup is intact: ${r.note}` : `Backup failed its check: ${r.note}` })
  const restore = (b: Backup) => {
    const overwrite = window.confirm('Also roll back items that changed since this backup?\n\nOK = roll back changes too (overwrite)\nCancel = only bring back things that were deleted or missing')
    if (overwrite && window.prompt('Type RESTORE to roll changed items back. A safety backup is made first.') !== 'RESTORE') return
    void run(b.id, async () => { const r = await api<{ added: number; undeleted: number; overwritten: number; mediaSkipped: number; safetyBackup: string }>(`/backups/${b.id}/restore`, { method: 'POST', json: { mode: overwrite ? 'overwrite' : 'missing', confirm: overwrite ? 'RESTORE' : undefined } }); return `Restored: ${r.added} added, ${r.undeleted} brought back from the bin, ${r.overwritten} rolled back${r.mediaSkipped ? `, ${r.mediaSkipped} media files missing` : ''}. A safety backup was made first.` })
  }
  const del = (b: Backup) => { if (window.prompt('Type DELETE to delete this backup permanently.') !== 'DELETE') return; void run(b.id, async () => { await api(`/backups/${b.id}`, { method: 'DELETE', json: { confirm: 'DELETE' } }) }) }
  const phoneBackup = (restoreIt: boolean) => {
    if (!phone) return
    if (restoreIt && window.prompt('Type RESTORE: the phone’s current data is replaced by its latest backup.') !== 'RESTORE') return
    void run('phone', async () => { await api('/backups/phone', { method: 'POST', json: { phoneId: phone, restore: restoreIt, confirm: restoreIt ? 'RESTORE' : undefined } }); return `${restoreIt ? 'Restore' : 'Backup'} started. Follow it in Running Tasks. Phone backups are stored on the computer that runs the phone.` })
  }
  const saveKeep = () => run('keep', async () => { await api('/backups/retention', { method: 'POST', json: { keep: Number(keep) } }); setKeep(null); return 'Retention saved.' })
  const items = data?.items ?? []
  return (
    <div data-testid="backups-screen">
      {msg && <div className="cr-note" role="status">{msg}</div>}
      {error && <div className="cr-note is-bad">{error}</div>}
      <div className="cr-grid-2">
        <div className="cr-card">
          <h3>Workspace and media</h3>
          <p className="cr-muted">A workspace backup holds phones, groups, workflows, schedules, posts, webhooks and media details (no passwords or tokens). A media backup holds the files themselves.</p>
          <div className="cr-hrow">
            <button className="cr-btn cr-btn-primary" disabled={!!busy} onClick={() => make('workspace')} data-testid="backup-workspace"><ShieldCheck size={14} />{busy === 'workspace' ? 'Backing up…' : 'Back up workspace'}</button>
            <button className="cr-btn" disabled={!!busy} onClick={() => make('media')}>{busy === 'media' ? 'Backing up…' : 'Back up media files'}</button>
          </div>
          <div className="cr-hrow">
            <label>Keep the newest <input className="cr-input cr-num" type="number" min={0} value={keep ?? String(data?.retention ?? 0)} onChange={(e) => setKeep(e.target.value)} aria-label="Backups to keep" /> of each kind (0 = keep all)</label>
            {keep !== null && <button className="cr-btn" onClick={saveKeep}>Save</button>}
          </div>
          {!!data?.schedules.length && <p className="cr-muted">Scheduled: {data.schedules.map((s) => `${s.name}${s.enabled ? ` (next ${fmtTime(s.nextRunAt)})` : ' (paused)'}`).join(', ')}</p>}
          <p className="cr-muted">To back up on a schedule, add a “Back up” schedule in <a href="/creator/task-scheduler">Task Scheduler</a>.</p>
        </div>
        <div className="cr-card">
          <h3>Phones</h3>
          <p className="cr-muted">Saves a phone’s whole data on the computer that runs it. The phone is stopped during a backup.</p>
          <div className="cr-hrow">
            <select className="cr-input" value={phone} onChange={(e) => setPhone(e.target.value)} aria-label="Phone"><option value="">Choose a phone…</option>{(phones ?? []).filter((p) => p.data.avd).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select>
            <button className="cr-btn" disabled={!phone || !!busy} onClick={() => phoneBackup(false)}>Back up</button>
            <button className="cr-btn" disabled={!phone || !!busy} onClick={() => phoneBackup(true)}>Restore latest</button>
          </div>
        </div>
      </div>
      {items.length ? (
        <div className="cr-scroll-x"><table className="cr-table">
          <thead><tr><th>Made</th><th>Kind</th><th>Contents</th><th>Size</th><th>Check</th><th /></tr></thead>
          <tbody>{items.map((b) => (
            <tr key={b.id} className={b.removedAt ? 'is-dim' : ''}>
              <td>{fmtTime(b.createdAt)}<div className="cr-muted">by {b.by}</div></td>
              <td>{b.kind}</td>
              <td>{Object.entries(b.summary).filter(([, v]) => v != null && v !== '').map(([k, v]) => `${k}: ${v}`).join(', ')}{b.note && <div className="cr-muted">{b.note}</div>}{b.removedAt && <div className="cr-muted">Removed: {b.removedWhy ?? ''}</div>}</td>
              <td>{fmtBytes(b.size)}</td>
              <td>{b.status !== 'done' ? <span className="cr-pill is-bad">{b.status}</span> : b.verifyOk == null ? <span className="cr-muted">Not checked</span> : <span className={`cr-pill${b.verifyOk ? ' is-live' : ' is-bad'}`}>{b.verifyOk ? 'OK' : 'Damaged'}</span>}</td>
              <td className="cr-row-actions">{!b.removedAt && b.kind !== 'phone' && b.status === 'done' && <>
                <button className="cr-btn" disabled={!!busy} onClick={() => verify(b)}>Verify</button>
                <a className="cr-btn" href={creatorUrl(`/backups/${b.id}/download`)} download><Download size={14} />Download</a>
                {b.kind === 'workspace' && <button className="cr-btn" disabled={!!busy} onClick={() => restore(b)} data-testid="backup-restore"><RotateCcw size={14} />Restore</button>}
                <button className="cr-icon-btn" onClick={() => del(b)} aria-label="Delete backup"><Trash2 size={14} /></button></>}</td>
            </tr>))}</tbody>
        </table></div>
      ) : <Empty title="No backups yet">Make your first workspace backup above.</Empty>}
    </div>
  )
}
