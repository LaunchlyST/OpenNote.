/**
 * Social media: connected accounts (official OAuth only), content publisher,
 * calendar, post history and analytics. Nothing is published without an
 * explicit "Publish now" or an approved schedule; analytics show only numbers
 * the platforms report.
 */
import { useEffect, useMemo, useState } from 'react'
import { Plus, RefreshCw, Trash2, Copy, Send, CalendarClock, Image as ImageIcon, X, ChevronLeft, ChevronRight, ExternalLink, Sparkles, Hash, RotateCcw, Pencil } from 'lucide-react'
import { api, fmtTime, mediaUrl, useApi, useLive } from './api'
import { Empty, confirmAction } from './screens'
import { MediaPicker } from './media'
import { useRouter } from '../router'

interface Platform { key: string; name: string; configured: boolean; scopes: string[]; docs: string; review: string; limits: { caption: number; title?: number; needsMedia?: string; maxImages?: number; text?: boolean }; env: string[]; redirectUri: string }
interface Account { id: string; platform: string; platformName: string; name: string; handle: string | null; avatar: string | null; group: string; status: string; meta: { followers?: number; boards?: { id: string; name: string }[] }; lastError: string | null; checkedAt: string | null }
interface Result { status: string; externalId?: string; url?: string; error?: string; at?: string; note?: string }
interface Post { id: string; status: string; title: string; caption: string; mediaIds: string[]; targets: { accountId: string; options?: Record<string, string> }[]; scheduledFor: string | null; tz: string; results: Record<string, Result>; approvedAt: string | null; createdAt: string; updatedAt: string; deletedAt: string | null }

const PILL: Record<string, string> = { connected: ' is-live', published: ' is-live', scheduled: ' is-warn', publishing: ' is-warn', draft: '', partial: ' is-warn', failed: ' is-bad', error: ' is-bad', expired: ' is-bad', disconnected: '' }
const usePlatforms = () => useApi<{ items: Platform[] }>('/social/platforms')
const useAccounts = () => useApi<{ items: Account[] }>('/social/accounts')
const localInput = (iso: string | null) => { if (!iso) return ''; const d = new Date(iso); return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16) }

/* ------------------------------------------------------------------ accounts */

export function AccountsScreen() {
  const { data: plats } = usePlatforms()
  const { data, reload, error } = useAccounts()
  const [msg, setMsg] = useState(() => { const q = new URLSearchParams(window.location.search); return q.get('connected') ? `Connected: ${q.get('connected')}` : q.get('error') ? `Could not connect: ${q.get('error')}` : '' })
  const [group, setGroup] = useState('')
  const [busy, setBusy] = useState('')
  const connect = async (p: Platform) => { setMsg(''); try { const r = await api<{ url: string }>(`/social/connect/${p.key}`, { method: 'POST' }); window.location.href = r.url } catch (e) { setMsg((e as Error).message) } }
  const check = async (a: Account) => { setBusy(a.id); try { const r = await api<{ ok: boolean; error?: string }>(`/social/accounts/${a.id}/check`, { method: 'POST' }); setMsg(r.ok ? `${a.name}: connection works.` : `${a.name}: ${r.error}`) } catch (e) { setMsg((e as Error).message) } finally { setBusy(''); void reload() } }
  const edit = async (a: Account, patch: { name?: string; group?: string }) => { await api(`/social/accounts/${a.id}`, { method: 'PATCH', json: patch }); void reload() }
  const disconnect = async (a: Account) => { if (!confirmAction(`Disconnect ${a.platformName}: ${a.name}? Desknoty erases its access tokens now. Scheduled posts to it will fail until you reconnect.`)) return; await api(`/social/accounts/${a.id}`, { method: 'DELETE' }); void reload() }
  const accounts = (data?.items ?? []).filter((a) => a.status !== 'disconnected' || !group)
  const groups = [...new Set((data?.items ?? []).map((a) => a.group).filter(Boolean))]
  return (
    <div data-testid="social-accounts">
      {msg && <div className="cr-note" role="status">{msg}</div>}
      {error && <p className="cr-bad">{error}</p>}
      <h3>Connect an account</h3>
      <p className="cr-small cr-muted">Desknoty connects through each platform's official sign-in (OAuth). Your password is never shown to Desknoty, and you can disconnect at any time.</p>
      <div className="cr-cards cr-plat-cards">
        {(plats?.items ?? []).map((p) => (
          <div key={p.key} className="cr-card" data-testid={`platform-${p.key}`}>
            <h3>{p.name}</h3>
            <p className="cr-small cr-muted">{p.review}</p>
            {p.configured ? <button className="cr-btn cr-btn-primary" onClick={() => void connect(p)}><Plus size={14} /> Connect {p.name}</button>
              : <p className="cr-small"><span className="cr-pill is-warn">Not set up on this server</span> The site owner adds {p.env.join(' and ')} (see docs/creator/SOCIAL_SETUP.md). Redirect URL: <code>{p.redirectUri}</code></p>}
          </div>
        ))}
      </div>
      <div className="cr-toolbar" style={{ marginTop: 16 }}><h3 style={{ margin: 0 }}>Your accounts</h3>
        {groups.length > 0 && <select aria-label="Group" value={group} onChange={(e) => setGroup(e.target.value)}><option value="">All groups</option>{groups.map((g) => <option key={g}>{g}</option>)}</select>}</div>
      {data && accounts.length === 0 ? <Empty title="No accounts connected">Connect an account above. Posts are created as drafts until you publish or schedule them.</Empty> : (
        <table className="cr-table">
          <thead><tr><th>Account</th><th>Platform</th><th>Group</th><th>Status</th><th>Followers</th><th>Checked</th><th /></tr></thead>
          <tbody>{accounts.filter((a) => !group || a.group === group).map((a) => (
            <tr key={a.id}>
              <td><span className="cr-acct">{a.avatar ? <img src={a.avatar} alt="" referrerPolicy="no-referrer" /> : <span className="cr-acct-dot">{a.name.slice(0, 1)}</span>}<span><b>{a.name}</b><span className="cr-small cr-muted"> {a.handle}</span></span></span></td>
              <td>{a.platformName}</td>
              <td><input className="cr-inline-edit" aria-label="Group" defaultValue={a.group} placeholder="No group" onBlur={(e) => e.target.value !== a.group && void edit(a, { group: e.target.value })} /></td>
              <td><span className={`cr-pill${PILL[a.status] ?? ''}`}>{a.status}</span>{a.lastError && <div className="cr-small cr-bad">{a.lastError.slice(0, 140)}</div>}</td>
              <td>{a.meta.followers?.toLocaleString() ?? '—'}</td>
              <td className="cr-small">{fmtTime(a.checkedAt)}</td>
              <td className="cr-row-wrap">
                {a.status === 'disconnected' || a.status === 'expired' ? <button className="cr-btn" onClick={() => { const p = plats?.items.find((x) => x.key === a.platform); if (p) void connect(p) }}>Reconnect</button>
                  : <button className="cr-icon-btn" title="Check connection" disabled={busy === a.id} onClick={() => void check(a)}><RefreshCw size={14} /></button>}
                <button className="cr-icon-btn" title="Rename" onClick={() => { const n = prompt('Name in Desknoty', a.name); if (n) void edit(a, { name: n }) }}><Pencil size={14} /></button>
                {a.status !== 'disconnected' && <button className="cr-icon-btn" title="Disconnect" onClick={() => void disconnect(a)}><Trash2 size={14} /></button>}
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ publisher */

export function PublisherScreen() {
  const { navigate } = useRouter()
  const [postId, setPostId] = useState(() => new URLSearchParams(window.location.search).get('post'))
  const drafts = useApi<{ items: Post[] }>('/social/posts?status=draft,scheduled,failed')
  useLive(['post'], () => void drafts.reload())
  return (
    <div data-testid="content-publisher">
      <Composer key={postId ?? 'new'} postId={postId} onSaved={(id) => { setPostId(id); window.history.replaceState(null, '', `${window.location.pathname}?post=${id}`); void drafts.reload() }} onNew={() => { setPostId(null); window.history.replaceState(null, '', window.location.pathname) }} />
      <h3 style={{ marginTop: 20 }}>Drafts and scheduled</h3>
      {(drafts.data?.items ?? []).length === 0 ? <p className="cr-small cr-muted">Nothing waiting.</p> : (
        <table className="cr-table"><tbody>{drafts.data!.items.map((p) => (
          <tr key={p.id}><td><button className="cr-link" onClick={() => { setPostId(p.id); window.history.replaceState(null, '', `${window.location.pathname}?post=${p.id}`) }}>{p.caption.slice(0, 90) || p.title || '(no text)'}</button></td>
            <td><span className={`cr-pill${PILL[p.status] ?? ''}`}>{p.status}</span></td><td className="cr-small">{p.scheduledFor ? new Date(p.scheduledFor).toLocaleString() : fmtTime(p.updatedAt)}</td>
            <td><button className="cr-link cr-small" onClick={() => navigate('/creator/content-calendar')}>Calendar</button></td></tr>
        ))}</tbody></table>
      )}
    </div>
  )
}

function Composer({ postId, onSaved, onNew }: { postId: string | null; onSaved: (id: string) => void; onNew: () => void }) {
  const { data: plats } = usePlatforms()
  const { data: accts } = useAccounts()
  const [p, setP] = useState<Partial<Post>>({ caption: '', title: '', mediaIds: [], targets: [] })
  const [loaded, setLoaded] = useState(!postId)
  const [problems, setProblems] = useState<{ accountId?: string; message: string }[]>([])
  const [msg, setMsg] = useState('')
  const [pick, setPick] = useState(false)
  const [when, setWhen] = useState('')
  const [ai, setAi] = useState('')
  useEffect(() => { if (postId) void api<{ item: Post }>(`/social/posts/${postId}`).then((r) => { setP(r.item); setWhen(localInput(r.item.scheduledFor)); setLoaded(true) }).catch((e) => setMsg((e as Error).message)) }, [postId])
  const connected = (accts?.items ?? []).filter((a) => a.status === 'connected')
  const plat = (a?: Account) => plats?.items.find((x) => x.key === a?.platform)
  const chosen = (p.targets ?? []).map((t) => ({ t, a: accts?.items.find((x) => x.id === t.accountId) }))
  const editable = !p.status || ['draft', 'scheduled', 'failed'].includes(p.status)
  const body = { caption: p.caption ?? '', title: p.title ?? '', mediaIds: p.mediaIds ?? [], targets: p.targets ?? [], tz: Intl.DateTimeFormat().resolvedOptions().timeZone }
  useEffect(() => { if (!loaded) return; const t = setTimeout(() => void api<{ problems: { message: string }[] }>('/social/posts/validate', { method: 'POST', json: body }).then((r) => setProblems(r.problems)).catch(() => {}), 400); return () => clearTimeout(t) }, [JSON.stringify(body), loaded]) // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = (a: Account) => setP((x) => ({ ...x, targets: (x.targets ?? []).some((t) => t.accountId === a.id) ? (x.targets ?? []).filter((t) => t.accountId !== a.id) : [...(x.targets ?? []), { accountId: a.id, options: {} }] }))
  const setOpt = (id: string, k: string, v: string) => setP((x) => ({ ...x, targets: (x.targets ?? []).map((t) => (t.accountId === id ? { ...t, options: { ...(t.options ?? {}), [k]: v } } : t)) }))
  const save = async (): Promise<string | null> => {
    setMsg('')
    try { const r = p.id ? await api<{ item: Post }>(`/social/posts/${p.id}`, { method: 'PATCH', json: body }) : await api<{ item: Post }>('/social/posts', { method: 'POST', json: body }); setP(r.item); onSaved(r.item.id); return r.item.id } catch (e) { setMsg((e as Error).message); return null }
  }
  const schedule = async () => {
    if (!when) { setMsg('Pick a date and time first.'); return }
    const id = await save(); if (!id) return
    try { await api(`/social/posts/${id}/schedule`, { method: 'POST', json: { when: new Date(when).toISOString(), approve: true } }); setMsg(`Scheduled for ${new Date(when).toLocaleString()}. It will be published then, while your Desknoty account is active.`); const r = await api<{ item: Post }>(`/social/posts/${id}`); setP(r.item) } catch (e) { setMsg((e as Error).message) }
  }
  const unschedule = async () => { if (!p.id) return; await api(`/social/posts/${p.id}/schedule`, { method: 'POST', json: { when: null } }); const r = await api<{ item: Post }>(`/social/posts/${p.id}`); setP(r.item); setMsg('Back to draft.') }
  const publish = async () => {
    const names = chosen.map(({ a }) => `${a?.platformName}: ${a?.name}`).join(', ')
    if (!confirmAction(`Publish now to ${names}? This posts publicly on those accounts.`)) return
    const id = await save(); if (!id) return
    try { await api(`/social/posts/${id}/publish`, { method: 'POST' }); setMsg('Publishing… results appear in Post History.') } catch (e) { setMsg((e as Error).message) }
  }
  const aiWrite = async (tool: 'caption' | 'hashtags') => {
    const topic = (p.caption || p.title || '').trim(); if (!topic) { setMsg('Write a few words about the post first.'); return }
    setAi(tool); setMsg('')
    try {
      const platform = chosen[0]?.a?.platformName ?? 'Instagram'
      const r = await api<{ text: string }>('/ai/generate', { method: 'POST', json: { tool, inputs: { topic, platform } } })
      setP((x) => ({ ...x, caption: tool === 'caption' ? r.text.replace(/^"|"$/g, '') : `${x.caption ?? ''}\n\n${r.text.trim()}` }))
    } catch (e) { setMsg(`Local AI: ${(e as Error).message}`) } finally { setAi('') }
  }
  if (!loaded) return <p className="cr-muted">Loading…</p>
  return (
    <div className="cr-compose">
      <div className="cr-card cr-wide">
        <div className="cr-toolbar"><b>{p.id ? (editable ? 'Edit post' : 'Post (read only)') : 'New post'}</b>{p.status && <span className={`cr-pill${PILL[p.status] ?? ''}`}>{p.status}</span>}{p.id && <button className="cr-btn" onClick={onNew}><Plus size={14} /> New post</button>}</div>
        <div className="cr-field">Post to
          {connected.length === 0 ? <span className="cr-small cr-muted">No connected accounts. Connect one in Social Accounts.</span>
            : <div className="cr-row-wrap">{connected.map((a) => <label key={a.id} className={`cr-chip${(p.targets ?? []).some((t) => t.accountId === a.id) ? ' is-on' : ''}`}><input type="checkbox" disabled={!editable} checked={(p.targets ?? []).some((t) => t.accountId === a.id)} onChange={() => toggle(a)} /> {a.platformName}: {a.name}</label>)}</div>}
        </div>
        {chosen.some(({ a }) => plat(a)?.limits.title) && <label className="cr-field">Title<input disabled={!editable} value={p.title ?? ''} onChange={(e) => setP({ ...p, title: e.target.value })} /></label>}
        <label className="cr-field">Text<textarea rows={6} disabled={!editable} value={p.caption ?? ''} onChange={(e) => setP({ ...p, caption: e.target.value })} /></label>
        <div className="cr-row-wrap cr-small">
          {chosen.map(({ a }) => { const L = plat(a)?.limits; if (!L || !a) return null; const n = (p.caption ?? '').length; return <span key={a.id} className={`cr-pill${n > L.caption ? ' is-bad' : ''}`}>{a.platformName} {n}/{L.caption}</span> })}
          {editable && <><button className="cr-btn" disabled={Boolean(ai)} onClick={() => void aiWrite('caption')}><Sparkles size={13} /> {ai === 'caption' ? 'Writing…' : 'AI caption'}</button><button className="cr-btn" disabled={Boolean(ai)} onClick={() => void aiWrite('hashtags')}><Hash size={13} /> {ai === 'hashtags' ? 'Thinking…' : 'AI hashtags'}</button></>}
        </div>
        <div className="cr-field">Media
          <div className="cr-row-wrap">
            {(p.mediaIds ?? []).map((id) => <span key={id} className="cr-post-media"><img src={mediaUrl(id, 'thumb')} alt="" />{editable && <button className="cr-icon-btn" title="Remove" onClick={() => setP({ ...p, mediaIds: (p.mediaIds ?? []).filter((x) => x !== id) })}><X size={12} /></button>}</span>)}
            {editable && <button className="cr-btn" onClick={() => setPick(true)}><ImageIcon size={14} /> Add from Media Library</button>}
          </div>
        </div>
        {chosen.map(({ t, a }) => a && <TargetOptions key={a.id} a={a} o={t.options ?? {}} set={(k, v) => setOpt(a.id, k, v)} disabled={!editable} />)}
        {problems.length > 0 && <ul className="cr-bad cr-small">{problems.map((x, i) => <li key={i}>{x.message}</li>)}</ul>}
        {msg && <div className="cr-note" role="status">{msg}</div>}
        {editable && (
          <div className="cr-toolbar">
            <button className="cr-btn" onClick={() => void save().then((id) => id && setMsg('Draft saved.'))}>Save draft</button>
            <input type="datetime-local" aria-label="Publish at" value={when} onChange={(e) => setWhen(e.target.value)} />
            <button className="cr-btn" disabled={problems.length > 0} onClick={() => void schedule()}><CalendarClock size={14} /> Schedule</button>
            {p.status === 'scheduled' && <button className="cr-btn" onClick={() => void unschedule()}>Unschedule</button>}
            <button className="cr-btn cr-btn-primary" disabled={problems.length > 0} onClick={() => void publish()}><Send size={14} /> Publish now</button>
          </div>
        )}
        {p.results && Object.keys(p.results).filter((k) => !k.startsWith('__')).length > 0 && <Results post={p as Post} accounts={accts?.items ?? []} />}
      </div>
      {pick && <MediaPicker multiple kinds={['image', 'video']} title="Add media to the post" onClose={() => setPick(false)} onPick={(items) => { setPick(false); setP((x) => ({ ...x, mediaIds: [...new Set([...(x.mediaIds ?? []), ...items.map((m) => m.id)])].slice(0, 20) })) }} />}
    </div>
  )
}

function TargetOptions({ a, o, set, disabled }: { a: Account; o: Record<string, string>; set: (k: string, v: string) => void; disabled: boolean }) {
  if (a.platform === 'youtube') return <label className="cr-field">YouTube ({a.name}) visibility<select disabled={disabled} value={o.privacy ?? 'private'} onChange={(e) => set('privacy', e.target.value)}><option value="private">Private</option><option value="unlisted">Unlisted</option><option value="public">Public</option></select></label>
  if (a.platform === 'reddit') return <div className="cr-grid3"><label className="cr-field">Subreddit ({a.name})<input disabled={disabled} value={o.subreddit ?? ''} placeholder="r/…" onChange={(e) => set('subreddit', e.target.value)} /></label><label className="cr-field">Link (optional)<input disabled={disabled} value={o.link ?? ''} onChange={(e) => set('link', e.target.value)} /></label></div>
  if (a.platform === 'pinterest') return <div className="cr-grid3"><label className="cr-field">Board ({a.name})<select disabled={disabled} value={o.boardId ?? ''} onChange={(e) => set('boardId', e.target.value)}><option value="">First board</option>{(a.meta.boards ?? []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</select></label><label className="cr-field">Link (optional)<input disabled={disabled} value={o.link ?? ''} onChange={(e) => set('link', e.target.value)} /></label></div>
  if (a.platform === 'facebook' || a.platform === 'x') return <label className="cr-field">Link ({a.platformName}, optional)<input disabled={disabled} value={o.link ?? ''} onChange={(e) => set('link', e.target.value)} /></label>
  return null
}

function Results({ post, accounts }: { post: Post; accounts: Account[] }) {
  return (
    <div className="cr-small" style={{ marginTop: 10 }}>{Object.entries(post.results).filter(([k]) => !k.startsWith('__')).map(([id, r]) => {
      const a = accounts.find((x) => x.id === id)
      return <div key={id}><span className={`cr-pill${PILL[r.status] ?? ''}`}>{r.status}</span> {a ? `${a.platformName}: ${a.name}` : 'Removed account'} {r.url && <a href={r.url} target="_blank" rel="noreferrer">open <ExternalLink size={11} /></a>} {r.note && <span className="cr-muted">{r.note}</span>} {r.error && <span className="cr-bad">{r.error}</span>}</div>
    })}</div>
  )
}

/* ------------------------------------------------------------------ calendar */

export function CalendarScreen() {
  const { navigate } = useRouter()
  const [month, setMonth] = useState(() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1) })
  const from = new Date(month.getFullYear(), month.getMonth(), 1 - ((month.getDay() + 6) % 7))
  const to = new Date(from.getTime() + 42 * 86400000)
  const { data, reload } = useApi<{ items: Post[] }>(`/social/posts?from=${from.toISOString()}&to=${to.toISOString()}`, [month])
  useLive(['post'], () => void reload())
  const [msg, setMsg] = useState('')
  const byDay = useMemo(() => { const m = new Map<string, Post[]>(); for (const p of data?.items ?? []) { const k = new Date(p.scheduledFor ?? p.createdAt).toDateString(); m.set(k, [...(m.get(k) ?? []), p]) } return m }, [data])
  const move = async (id: string, day: Date) => {
    const p = data?.items.find((x) => x.id === id); if (!p || p.status !== 'scheduled' || !p.scheduledFor) { setMsg('Only scheduled posts can be moved. Open a draft to schedule it.'); return }
    const old = new Date(p.scheduledFor); const n = new Date(day.getFullYear(), day.getMonth(), day.getDate(), old.getHours(), old.getMinutes())
    if (n.getTime() < Date.now()) { setMsg('Pick a day in the future.'); return }
    try { await api(`/social/posts/${id}/schedule`, { method: 'POST', json: { when: n.toISOString(), approve: true } }); setMsg(`Moved to ${n.toLocaleString()}.`); void reload() } catch (e) { setMsg((e as Error).message) }
  }
  const days = Array.from({ length: 42 }, (_, i) => new Date(from.getFullYear(), from.getMonth(), from.getDate() + i))
  return (
    <div data-testid="content-calendar">
      <div className="cr-toolbar">
        <button className="cr-icon-btn" title="Previous month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))}><ChevronLeft size={16} /></button>
        <b style={{ minWidth: 140, textAlign: 'center' }}>{month.toLocaleString(undefined, { month: 'long', year: 'numeric' })}</b>
        <button className="cr-icon-btn" title="Next month" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))}><ChevronRight size={16} /></button>
        <button className="cr-btn" onClick={() => { const d = new Date(); setMonth(new Date(d.getFullYear(), d.getMonth(), 1)) }}>Today</button>
        <button className="cr-btn cr-btn-primary" onClick={() => navigate('/creator/content-publisher')}><Plus size={14} /> New post</button>
        <span className="cr-small cr-muted">Drag a scheduled post to another day to move it.</span>
      </div>
      {msg && <div className="cr-note" role="status">{msg}</div>}
      <div className="cr-cal">
        {['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((d) => <div key={d} className="cr-cal-h">{d}</div>)}
        {days.map((d) => (
          <div key={d.toISOString()} className={`cr-cal-day${d.getMonth() !== month.getMonth() ? ' is-out' : ''}${d.toDateString() === new Date().toDateString() ? ' is-today' : ''}`} onDragOver={(e) => e.preventDefault()} onDrop={(e) => { e.preventDefault(); const id = e.dataTransfer.getData('text/post'); if (id) void move(id, d) }}>
            <span className="cr-cal-n">{d.getDate()}</span>
            {(byDay.get(d.toDateString()) ?? []).map((p) => (
              <button key={p.id} draggable={p.status === 'scheduled'} onDragStart={(e) => e.dataTransfer.setData('text/post', p.id)} className={`cr-cal-post is-${p.status}`} title={p.caption} onClick={() => navigate(`/creator/content-publisher?post=${p.id}`)}>
                {p.scheduledFor && <span>{new Date(p.scheduledFor).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })} </span>}{p.caption.slice(0, 40) || p.title || '(no text)'}
              </button>
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ history */

export function PostHistoryScreen() {
  const { navigate } = useRouter()
  const [bin, setBin] = useState(false)
  const [status, setStatus] = useState('')
  const [q, setQ] = useState('')
  const { data, reload } = useApi<{ items: Post[] }>(`/social/posts${bin ? '?bin=1' : status ? `?status=${status}` : ''}`, [bin, status])
  const { data: accts } = useAccounts()
  useLive(['post'], () => void reload())
  const [msg, setMsg] = useState('')
  const act = async (fn: () => Promise<unknown>, ok: string) => { setMsg(''); try { await fn(); setMsg(ok); void reload() } catch (e) { setMsg((e as Error).message) } }
  const rows = (data?.items ?? []).filter((p) => !q || `${p.caption} ${p.title}`.toLowerCase().includes(q.toLowerCase()))
  return (
    <div data-testid="post-history">
      <div className="cr-toolbar">
        <input className="cr-search-input" placeholder="Search posts" value={q} onChange={(e) => setQ(e.target.value)} />
        <select aria-label="Status" value={status} disabled={bin} onChange={(e) => setStatus(e.target.value)}><option value="">All</option>{['published', 'partial', 'failed', 'scheduled', 'draft', 'publishing'].map((s) => <option key={s}>{s}</option>)}</select>
        <label className="cr-check"><input type="checkbox" checked={bin} onChange={(e) => setBin(e.target.checked)} /> Recycle bin</label>
      </div>
      {msg && <div className="cr-note" role="status">{msg}</div>}
      {data && rows.length === 0 ? <Empty title={bin ? 'The bin is empty' : 'No posts yet'}>Posts you create, schedule and publish are listed here with each platform's result.</Empty> : (
        <table className="cr-table">
          <thead><tr><th>Post</th><th>Status</th><th>Results</th><th>When</th><th /></tr></thead>
          <tbody>{rows.map((p) => (
            <tr key={p.id}>
              <td><button className="cr-link" onClick={() => navigate(`/creator/content-publisher?post=${p.id}`)}>{p.caption.slice(0, 100) || p.title || '(no text)'}</button><div className="cr-small cr-muted">{p.mediaIds.length} media · {p.targets.length} account{p.targets.length === 1 ? '' : 's'}</div></td>
              <td><span className={`cr-pill${PILL[p.status] ?? ''}`}>{p.status}</span></td>
              <td><Results post={p} accounts={accts?.items ?? []} /></td>
              <td className="cr-small">{p.scheduledFor ? new Date(p.scheduledFor).toLocaleString() : fmtTime(p.updatedAt)}</td>
              <td className="cr-row-wrap">
                {bin ? <button className="cr-icon-btn" title="Restore" onClick={() => void act(() => api(`/social/posts/${p.id}/restore`, { method: 'POST' }), 'Restored.')}><RotateCcw size={14} /></button> : <>
                  {['failed', 'partial'].includes(p.status) && <button className="cr-btn" onClick={() => confirmAction('Try the failed accounts again? This publishes to them.') && void act(() => api(`/social/posts/${p.id}/publish`, { method: 'POST', json: { retryFailed: true } }), 'Retrying…')}>Retry failed</button>}
                  <button className="cr-icon-btn" title="Duplicate as a new draft" onClick={() => void act(() => api(`/social/posts/${p.id}/duplicate`, { method: 'POST' }), 'Duplicated as a draft.')}><Copy size={14} /></button>
                  <button className="cr-icon-btn" title="Move to bin" disabled={p.status === 'publishing'} onClick={() => confirmAction('Move this post to the bin? Anything already published stays on the platform.') && void act(() => api(`/social/posts/${p.id}`, { method: 'DELETE' }), 'Moved to the bin.')}><Trash2 size={14} /></button></>}
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ analytics */

interface Analytics { accounts: { id: string; name: string; platform: string; platformName: string; followers: number | null; checkedAt: string | null }[]; posts: { id: string; caption: string; at: string; results: { accountId: string; url?: string; metrics: { at: string; data: Record<string, number> } | null }[] }[] }

export function AnalyticsScreen() {
  const { data, reload } = useApi<Analytics>('/social/analytics')
  const [msg, setMsg] = useState('')
  const [busy, setBusy] = useState(false)
  const refresh = async () => { setBusy(true); setMsg(''); try { const r = await api<{ updated: number; errors: string[] }>('/social/analytics/refresh', { method: 'POST' }); setMsg(`Updated ${r.updated} result${r.updated === 1 ? '' : 's'}.${r.errors.length ? ` Problems: ${r.errors.join(' · ')}` : ''}`); void reload() } catch (e) { setMsg((e as Error).message) } finally { setBusy(false) } }
  const keys = [...new Set((data?.posts ?? []).flatMap((p) => p.results.flatMap((r) => Object.keys(r.metrics?.data ?? {}))))]
  const totals = Object.fromEntries(keys.map((k) => [k, (data?.posts ?? []).reduce((s, p) => s + p.results.reduce((s2, r) => s2 + (r.metrics?.data[k] ?? 0), 0), 0)]))
  const name = (id: string) => data?.accounts.find((a) => a.id === id)
  return (
    <div data-testid="social-analytics">
      <div className="cr-toolbar"><button className="cr-btn cr-btn-primary" disabled={busy} onClick={() => void refresh()}><RefreshCw size={14} /> {busy ? 'Asking the platforms…' : 'Refresh numbers'}</button><span className="cr-small cr-muted">Only numbers the platforms report through their official APIs; nothing is estimated.</span></div>
      {msg && <div className="cr-note" role="status">{msg}</div>}
      <div className="cr-cards" style={{ marginTop: 10 }}>
        {(data?.accounts ?? []).map((a) => <div key={a.id} className="cr-card"><span className="cr-small cr-muted">{a.platformName}</span><h3 style={{ margin: '4px 0' }}>{a.name}</h3><div className="cr-stat">{a.followers?.toLocaleString() ?? '—'}</div><span className="cr-small cr-muted">followers · checked {fmtTime(a.checkedAt)}</span></div>)}
        {keys.map((k) => <div key={k} className="cr-card"><span className="cr-small cr-muted">All published posts</span><h3 style={{ margin: '4px 0', textTransform: 'capitalize' }}>{k}</h3><div className="cr-stat">{totals[k].toLocaleString()}</div></div>)}
      </div>
      {data && data.posts.length === 0 ? <Empty title="No published posts yet">Publish a post, then refresh to see views, likes and comments from each platform.</Empty> : (
        <table className="cr-table" style={{ marginTop: 12 }}>
          <thead><tr><th>Post</th><th>Account</th>{keys.map((k) => <th key={k}>{k}</th>)}<th>Updated</th></tr></thead>
          <tbody>{(data?.posts ?? []).flatMap((p) => p.results.map((r) => (
            <tr key={`${p.id}-${r.accountId}`}><td>{p.caption.slice(0, 70) || '(no text)'} {r.url && <a href={r.url} target="_blank" rel="noreferrer"><ExternalLink size={12} /></a>}</td><td>{name(r.accountId)?.platformName}: {name(r.accountId)?.name ?? 'Removed'}</td>{keys.map((k) => <td key={k}>{r.metrics?.data[k]?.toLocaleString() ?? '—'}</td>)}<td className="cr-small">{fmtTime(r.metrics?.at ?? null)}</td></tr>
          )))}</tbody>
        </table>
      )}
    </div>
  )
}

