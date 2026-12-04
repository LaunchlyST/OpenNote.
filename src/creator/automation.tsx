/**
 * Automation: Studio (workflow list), Visual Workflow Builder, Templates, Task
 * Scheduler, Running Tasks and Task History. Workflows run on the server task
 * engine; phone, media and AI steps are carried out by the customer's companion.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as RPointerEvent } from 'react'
import { Play, FlaskConical, Pause, Copy, Trash2, Download, Upload, Plus, ArrowLeft, CheckCircle2, AlertTriangle, Link2, RotateCcw, X, Search, Clock } from 'lucide-react'
import { api, creatorUrl, download, fmtTime, useApi, useAutosave, useItems, useLive } from './api'
import type { Item } from './api'
import { Dialog, Empty, confirmAction } from './screens'
import { MediaPicker } from './media'
import { useRouter } from '../router'

interface GNode { id: string; type: string; label?: string; config?: Record<string, unknown>; x?: number; y?: number }
interface GEdge { id?: string; from: string; port?: string; to: string }
interface Graph { nodes: GNode[]; edges: GEdge[]; variables?: { name: string; value: unknown }[] }
interface WfData { graph?: Graph; paused?: boolean; retries?: number; priority?: number; description?: string }
interface NodeType { group: string; label: string; ports: string[]; required?: string[]; external?: boolean }
interface Catalog { nodes: Record<string, NodeType>; deviceOps: string[] }
interface Template { id: string; name: string; category: string; description: string; graph: Graph }
interface Task { id: string; kind: string; title: string; op: string | null; workflowId: string | null; scheduleId: string | null; status: string; priority: number; runAt: string; attempts: number; maxAttempts: number; progress: number; message: string; error: string | null; test: boolean; createdAt: string; startedAt: string | null; finishedAt: string | null; result: Record<string, unknown>; log?: { at: string; level: string; text: string }[] }
interface Rule { freq: 'once' | 'interval' | 'daily' | 'weekly' | 'monthly'; at?: string; date?: string; days?: number[]; dayOfMonth?: number; everyMinutes?: number }
interface Schedule { id: string; name: string; target: { type: 'workflow' | 'backup'; workflowId?: string }; rule: Rule; tz: string; priority: number; enabled: boolean; nextRunAt: string | null; lastRunAt: string | null; lastTaskId: string | null }

const uid = () => Math.random().toString(36).slice(2, 9)
const STATUS_PILL: Record<string, string> = { done: ' is-live', running: ' is-live', failed: ' is-bad', cancelled: '', queued: ' is-warn', waiting: ' is-warn', paused: ' is-warn' }
const emptyGraph = (): Graph => ({ nodes: [{ id: 'start', type: 'trigger', x: 60, y: 120 }], edges: [], variables: [] })

/* ------------------------------------------------------------------ studio */

export function StudioScreen() {
  const wfs = useItems<WfData>('workflow')
  const { navigate } = useRouter()
  const [q, setQ] = useState('')
  const [msg, setMsg] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const open = (id: string) => navigate(`/creator/visual-workflow-builder?wf=${id}`)
  const create = async () => { const r = await wfs.create('New workflow', { graph: emptyGraph(), retries: 2, priority: 5 }); open(r[0].id) }
  const run = async (w: Item<WfData>, test: boolean) => {
    setMsg('')
    try { await api(`/workflows/${w.id}/run`, { method: 'POST', json: { test } }); setMsg(`${test ? 'Test run' : 'Run'} of "${w.name}" started. Follow it in Running Tasks.`) } catch (e) { setMsg((e as Error).message) }
  }
  const exportOne = (w: Item<WfData>) => download(new Blob([JSON.stringify({ desknotyWorkflow: 1, name: w.name, data: w.data }, null, 2)], { type: 'application/json' }), `${w.name.replace(/[^\w-]+/g, '_')}.workflow.json`)
  const importFile = async (f: File) => {
    try {
      const j = JSON.parse(await f.text()) as { desknotyWorkflow?: number; name?: string; data?: WfData }
      if (!j.desknotyWorkflow || !j.data?.graph?.nodes) throw new Error('This is not a Desknoty workflow file.')
      const { problems } = await api<{ problems: { message: string }[] }>('/workflows/validate', { method: 'POST', json: { graph: j.data.graph } })
      await wfs.create(String(j.name || 'Imported workflow').slice(0, 120), { ...j.data, paused: false })
      setMsg(problems.length ? `Imported with ${problems.length} problem(s) to fix in the builder.` : 'Imported.')
    } catch (e) { setMsg((e as Error).message) }
  }
  const list = (wfs.items ?? []).filter((w) => !q || w.name.toLowerCase().includes(q.toLowerCase()))
  return (
    <div data-testid="automation-studio">
      <div className="cr-toolbar">
        <button className="cr-btn cr-btn-primary" onClick={() => void create()}><Plus size={14} /> New workflow</button>
        <button className="cr-btn" onClick={() => navigate('/creator/automation-templates')}>From a template</button>
        <button className="cr-btn" onClick={() => fileRef.current?.click()}><Upload size={14} /> Import</button>
        <input ref={fileRef} type="file" accept=".json,application/json" hidden onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void importFile(f) }} />
        <label className="cr-search"><Search size={14} /><input placeholder="Search workflows" value={q} onChange={(e) => setQ(e.target.value)} /></label>
      </div>
      {msg && <div className="cr-note" role="status">{msg}</div>}
      {wfs.error && <p className="cr-bad">{wfs.error}</p>}
      {wfs.items && list.length === 0 ? <Empty title={q ? 'No workflows match.' : 'No workflows yet'}>Build one from scratch or start from a template. Workflows can control your phones, prepare media, write with local AI and create posts.</Empty> : (
        <table className="cr-table">
          <thead><tr><th>Workflow</th><th>Steps</th><th>Status</th><th>Updated</th><th /></tr></thead>
          <tbody>{list.map((w) => (
            <tr key={w.id}>
              <td><button className="cr-link" onClick={() => open(w.id)}>{w.name}</button>{w.data.description && <div className="cr-small cr-muted">{w.data.description}</div>}</td>
              <td>{(w.data.graph?.nodes.length ?? 1) - 1}</td>
              <td><span className={`cr-pill${w.data.paused ? ' is-warn' : ' is-live'}`}>{w.data.paused ? 'Paused' : 'Active'}</span></td>
              <td className="cr-small">{fmtTime(w.updatedAt)}</td>
              <td className="cr-row-wrap">
                <button className="cr-icon-btn" title="Run" disabled={w.data.paused} onClick={() => void run(w, false)}><Play size={14} /></button>
                <button className="cr-icon-btn" title="Test run (no posts or webhooks sent)" onClick={() => void run(w, true)}><FlaskConical size={14} /></button>
                <button className="cr-icon-btn" title={w.data.paused ? 'Resume' : 'Pause'} onClick={() => void wfs.update(w.id, { data: { ...w.data, paused: !w.data.paused }, log: w.data.paused ? 'workflow resumed' : 'workflow paused' })}>{w.data.paused ? <RotateCcw size={14} /> : <Pause size={14} />}</button>
                <button className="cr-icon-btn" title="Duplicate" onClick={() => void wfs.duplicate(w.id)}><Copy size={14} /></button>
                <button className="cr-icon-btn" title="Export" onClick={() => exportOne(w)}><Download size={14} /></button>
                <button className="cr-icon-btn" title="Delete" onClick={() => confirmAction(`Move "${w.name}" to the bin? Schedules that run it will stop working.`) && void wfs.remove(w.id)}><Trash2 size={14} /></button>
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
    </div>
  )
}

/* ------------------------------------------------------------------ templates */

export function TemplatesScreen() {
  const { data } = useApi<{ items: Template[] }>('/workflows/templates')
  const { data: cat } = useApi<Catalog>('/workflows/catalog')
  const wfs = useItems<WfData>('workflow')
  const { navigate } = useRouter()
  const [cat2, setCat2] = useState('All')
  const cats = ['All', ...new Set((data?.items ?? []).map((t) => t.category))]
  const use = async (t: Template) => { const r = await wfs.create(t.name, { graph: t.graph, description: t.description, retries: 2, priority: 5 }); navigate(`/creator/visual-workflow-builder?wf=${r[0].id}`) }
  return (
    <div data-testid="automation-templates">
      <div className="cr-row-wrap">{cats.map((c) => <button key={c} className={`cr-btn${cat2 === c ? ' cr-btn-primary' : ''}`} onClick={() => setCat2(c)}>{c}</button>)}</div>
      <div className="cr-cards" style={{ marginTop: 12 }}>
        {(data?.items ?? []).filter((t) => cat2 === 'All' || t.category === cat2).map((t) => (
          <div key={t.id} className="cr-card">
            <span className="cr-pill">{t.category}</span>
            <h3 style={{ marginTop: 8 }}>{t.name}</h3>
            <p className="cr-small">{t.description}</p>
            <p className="cr-small cr-muted">{t.graph.nodes.filter((n) => n.type !== 'trigger').map((n) => n.label || cat?.nodes[n.type]?.label || n.type).join(' → ')}</p>
            <button className="cr-btn cr-btn-primary" onClick={() => void use(t)}>Use template</button>
          </div>
        ))}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ builder */

type FieldKind = 'text' | 'area' | 'number' | 'select' | 'phone' | 'media' | 'folder' | 'group' | 'workflow' | 'json' | 'datetime' | 'accounts'
interface Field { k: string; label: string; kind: FieldKind; options?: [string, string][]; hint?: string }
const PRESETS: [string, string][] = [['mp4-h264', 'MP4 (H.264)'], ['mp4-compress', 'Compress video'], ['resize-916', 'Resize to 9:16'], ['resize-11', 'Resize to 1:1'], ['resize-169', 'Resize to 16:9'], ['thumbnail', 'Thumbnail (JPG)'], ['image-compress', 'Compress image'], ['webm', 'WebM'], ['gif', 'GIF (10 s)'], ['mp3', 'MP3 audio'], ['jpg', 'JPG'], ['png', 'PNG'], ['webp', 'WebP']]
const FIELDS: Record<string, Field[]> = {
  condition: [{ k: 'left', label: 'Value', kind: 'text', hint: 'e.g. {{caption}}' }, { k: 'op', label: 'Test', kind: 'select', options: [['==', 'equals'], ['!=', 'is not'], ['>', 'greater than'], ['<', 'less than'], ['>=', 'at least'], ['<=', 'at most'], ['contains', 'contains'], ['empty', 'is empty'], ['notEmpty', 'is not empty']] }, { k: 'right', label: 'Compare with', kind: 'text' }],
  set: [{ k: 'name', label: 'Variable name', kind: 'text' }, { k: 'value', label: 'Value', kind: 'text', hint: 'Text, or {{another}}' }],
  loop: [{ k: 'mode', label: 'Repeat for', kind: 'select', options: [['count', 'a number of times'], ['phones', 'each phone'], ['media', 'each file in a folder'], ['list', 'each item in a list']] }, { k: 'count', label: 'Times', kind: 'number' }, { k: 'groupId', label: 'Only phones in group', kind: 'group' }, { k: 'folderId', label: 'Folder', kind: 'folder' }, { k: 'list', label: 'List (one per line)', kind: 'area' }, { k: 'as', label: 'Name each item', kind: 'text', hint: 'Use it as {{item}}' }],
  delay: [{ k: 'seconds', label: 'Seconds', kind: 'number' }],
  component: [{ k: 'workflowId', label: 'Workflow to run', kind: 'workflow' }],
  log: [{ k: 'message', label: 'Message', kind: 'text' }],
  'media.convert': [{ k: 'mediaId', label: 'File', kind: 'media' }, { k: 'preset', label: 'Convert to', kind: 'select', options: PRESETS }, { k: 'folderId', label: 'Save in folder', kind: 'folder' }, { k: 'saveAs', label: 'Save new file id as', kind: 'text' }],
  'media.push': [{ k: 'mediaId', label: 'File', kind: 'media' }, { k: 'phoneId', label: 'Phone', kind: 'phone' }],
  'media.move': [{ k: 'mediaId', label: 'File', kind: 'media' }, { k: 'folderId', label: 'To folder', kind: 'folder' }],
  'ai.text': [{ k: 'prompt', label: 'Prompt', kind: 'area', hint: 'Use {{variables}}' }, { k: 'system', label: 'Instructions (optional)', kind: 'text' }, { k: 'model', label: 'Model (blank = default)', kind: 'text' }, { k: 'saveAs', label: 'Save text as', kind: 'text' }],
  'ai.subtitles': [{ k: 'mediaId', label: 'Video or audio', kind: 'media' }, { k: 'language', label: 'Language (blank = detect)', kind: 'text' }, { k: 'saveAs', label: 'Save SRT as', kind: 'text' }],
  'social.post': [{ k: 'caption', label: 'Caption', kind: 'area' }, { k: 'title', label: 'Title (YouTube, Pinterest, Reddit)', kind: 'text' }, { k: 'accountIds', label: 'Accounts', kind: 'accounts' }, { k: 'mediaIds', label: 'Media file ids (comma separated or {{var}})', kind: 'text' }, { k: 'when', label: 'Publish at (blank = save as draft)', kind: 'datetime' }],
  notify: [{ k: 'title', label: 'Title', kind: 'text' }, { k: 'message', label: 'Message', kind: 'area' }, { k: 'level', label: 'Kind', kind: 'select', options: [['info', 'Info'], ['success', 'Success'], ['warning', 'Warning'], ['error', 'Error']] }],
  'webhook.emit': [{ k: 'event', label: 'Event name', kind: 'text' }, { k: 'payload', label: 'Data (JSON)', kind: 'json' }],
  backup: [{ k: 'what', label: 'Back up', kind: 'select', options: [['workspace', 'Workspace (settings, workflows, posts)'], ['media', 'Media Library']] }],
}
const DEVICE_ARGS: Record<string, Field[]> = {
  'app.launch': [{ k: 'pkg', label: 'App id', kind: 'text', hint: 'e.g. com.zhiliaoapp.musically' }], 'app.stop': [{ k: 'pkg', label: 'App id', kind: 'text' }], 'app.clear': [{ k: 'pkg', label: 'App id', kind: 'text' }],
  'url.open': [{ k: 'url', label: 'Web address', kind: 'text' }],
  'input.tap': [{ k: 'x', label: 'X (pixels)', kind: 'number' }, { k: 'y', label: 'Y (pixels)', kind: 'number' }],
  'input.swipe': [{ k: 'x1', label: 'From X', kind: 'number' }, { k: 'y1', label: 'From Y', kind: 'number' }, { k: 'x2', label: 'To X', kind: 'number' }, { k: 'y2', label: 'To Y', kind: 'number' }, { k: 'ms', label: 'Duration (ms)', kind: 'number' }],
  'input.text': [{ k: 'text', label: 'Text to type', kind: 'text' }], 'input.key': [{ k: 'code', label: 'Key code (3 home, 4 back, 66 enter)', kind: 'number' }],
  'files.mkdir': [{ k: 'path', label: 'Folder path on the phone', kind: 'text', hint: '/sdcard/Download/…' }],
}
const DEVICE_LABEL: Record<string, string> = { 'phone.start': 'Start phone', 'phone.stop': 'Stop phone (saves state)', 'phone.restart': 'Restart phone', 'app.launch': 'Open app', 'app.stop': 'Close app', 'app.clear': 'Clear app data', 'url.open': 'Open web address', 'input.tap': 'Tap', 'input.swipe': 'Swipe', 'input.text': 'Type text', 'input.key': 'Press key', screenshot: 'Screenshot', 'apps.list': 'List apps', 'net.test': 'Test internet', 'files.mkdir': 'Create folder' }
const NODE_W = 200
const portY = (i: number) => 44 + i * 22
const nodeH = (t?: NodeType) => Math.max(56, 34 + (t?.ports.length ?? 1) * 22)

export function BuilderScreen() {
  const wfs = useItems<WfData>('workflow')
  const { data: cat } = useApi<Catalog>('/workflows/catalog')
  const { navigate } = useRouter()
  const [wfId, setWfId] = useState(() => new URLSearchParams(window.location.search).get('wf') ?? '')
  const wf = wfs.items?.find((w) => w.id === wfId)
  if (!wfs.items) return <p className="cr-muted">Loading…</p>
  if (!wf) return (
    <div data-testid="wf-builder-pick">
      <p className="cr-lead">Choose a workflow to edit.</p>
      {wfs.items.length === 0 ? <Empty title="No workflows yet"><button className="cr-btn cr-btn-primary" onClick={() => void wfs.create('New workflow', { graph: emptyGraph(), retries: 2, priority: 5 }).then((r) => setWfId(r[0].id))}><Plus size={14} /> New workflow</button></Empty>
        : <div className="cr-cards">{wfs.items.map((w) => <button key={w.id} className="cr-card cr-pick" onClick={() => { setWfId(w.id); window.history.replaceState(null, '', `${window.location.pathname}?wf=${w.id}`) }}><b>{w.name}</b><span className="cr-small cr-muted">{(w.data.graph?.nodes.length ?? 1) - 1} steps</span></button>)}</div>}
    </div>
  )
  if (!cat) return <p className="cr-muted">Loading…</p>
  return <Builder key={wf.id} wf={wf} cat={cat} save={(data, name) => wfs.update(wf.id, { data, name })} onBack={() => navigate('/creator/automation-studio')} />
}

function Builder({ wf, cat, save, onBack }: { wf: Item<WfData>; cat: Catalog; save: (d: WfData, name: string) => Promise<unknown>; onBack: () => void }) {
  const [name, setName] = useState(wf.name)
  const [data, setData] = useState<WfData>(() => ({ ...wf.data, graph: wf.data.graph ?? emptyGraph() }))
  const g = data.graph!
  const [sel, setSel] = useState<{ node?: string; edge?: number } | null>(null)
  const [linking, setLinking] = useState<{ from: string; port: string } | null>(null)
  const [problems, setProblems] = useState<{ node?: string; message: string }[] | null>(null)
  const [msg, setMsg] = useState('')
  const [hist, setHist] = useState<Graph[]>([])
  const doc = useMemo(() => ({ data, name }), [data, name])
  const saved = useAutosave(doc, (v) => save(v.data, v.name.trim() || 'Workflow'))
  const canvas = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: string; dx: number; dy: number; moved: boolean } | null>(null)
  const lists = useLists()

  const setGraph = (fn: (x: Graph) => Graph, undoable = true) => setData((d) => { if (undoable) setHist((h) => [...h.slice(-60), d.graph!]); return { ...d, graph: fn(structuredClone(d.graph!)) } })
  const undo = () => setHist((h) => { if (!h.length) return h; const prev = h[h.length - 1]; setData((d) => ({ ...d, graph: prev })); return h.slice(0, -1) })
  const node = sel?.node ? g.nodes.find((n) => n.id === sel.node) : undefined
  const add = (type: string) => {
    const el = canvas.current; const x = (el?.scrollLeft ?? 0) + 300 + (g.nodes.length % 5) * 24, y = (el?.scrollTop ?? 0) + 80 + (g.nodes.length % 5) * 24
    const n: GNode = { id: uid(), type, x, y, config: type === 'device' ? { op: 'app.launch', args: {} } : type === 'loop' ? { mode: 'count', count: 3, as: 'item' } : type === 'notify' ? { level: 'info' } : type === 'backup' ? { what: 'workspace' } : {} }
    setGraph((x2) => { x2.nodes.push(n); if (linking) { x2.edges = x2.edges.filter((e) => !(e.from === linking.from && (e.port ?? 'out') === linking.port)); x2.edges.push({ id: uid(), from: linking.from, port: linking.port, to: n.id }) } return x2 })
    setLinking(null); setSel({ node: n.id })
  }
  const remove = () => {
    if (sel?.node) { if (g.nodes.find((n) => n.id === sel.node)?.type === 'trigger') { setMsg('The Start step cannot be removed.'); return } setGraph((x) => ({ ...x, nodes: x.nodes.filter((n) => n.id !== sel.node), edges: x.edges.filter((e) => e.from !== sel.node && e.to !== sel.node) })) }
    else if (sel?.edge !== undefined) setGraph((x) => ({ ...x, edges: x.edges.filter((_e, i) => i !== sel.edge) }))
    setSel(null)
  }
  const connect = (to: string) => {
    if (!linking || linking.from === to) { setLinking(null); return }
    setGraph((x) => { x.edges = x.edges.filter((e) => !(e.from === linking.from && (e.port ?? 'out') === linking.port)); x.edges.push({ id: uid(), from: linking.from, port: linking.port, to }); return x })
    setLinking(null)
  }
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement).closest('input,textarea,select')) return
      if (e.key === 'Escape') setLinking(null)
      if ((e.key === 'Delete' || e.key === 'Backspace') && sel) { e.preventDefault(); remove() }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); undo() }
    }
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k)
  })
  const onDown = (e: RPointerEvent, n: GNode) => {
    if ((e.target as HTMLElement).closest('.cr-wf-port')) return
    const r = canvas.current!.getBoundingClientRect()
    drag.current = { id: n.id, dx: e.clientX - r.left + canvas.current!.scrollLeft - (n.x ?? 0), dy: e.clientY - r.top + canvas.current!.scrollTop - (n.y ?? 0), moved: false }
    ;(e.currentTarget as HTMLElement).setPointerCapture(e.pointerId)
  }
  const onMove = (e: RPointerEvent) => {
    const d = drag.current; if (!d) return
    const r = canvas.current!.getBoundingClientRect()
    const x = Math.max(0, Math.round((e.clientX - r.left + canvas.current!.scrollLeft - d.dx) / 10) * 10), y = Math.max(0, Math.round((e.clientY - r.top + canvas.current!.scrollTop - d.dy) / 10) * 10)
    if (!d.moved) { d.moved = true; setHist((h) => [...h.slice(-60), g]) }
    setData((dd) => ({ ...dd, graph: { ...dd.graph!, nodes: dd.graph!.nodes.map((n) => (n.id === d.id ? { ...n, x, y } : n)) } }))
  }
  const onUp = (n: GNode) => { const d = drag.current; drag.current = null; if (d && !d.moved) { if (linking) connect(n.id); else setSel({ node: n.id }) } }
  const tidy = () => setGraph((x) => {
    const start = x.nodes.find((n) => n.type === 'trigger'); if (!start) return x
    const depth = new Map<string, number>([[start.id, 0]]); const q = [start.id]
    while (q.length) { const id = q.shift()!; for (const e of x.edges.filter((k) => k.from === id)) if (!depth.has(e.to)) { depth.set(e.to, depth.get(id)! + 1); q.push(e.to) } }
    const max = Math.max(0, ...depth.values()); const rows = new Map<number, number>()
    for (const n of x.nodes) { const d = depth.get(n.id) ?? max + 1; const r = rows.get(d) ?? 0; rows.set(d, r + 1); n.x = 40 + d * 250; n.y = 40 + r * 120 }
    return x
  })
  useEffect(() => { const el = canvas.current; if (!el || !g.nodes.length) return; el.scrollLeft = Math.max(0, Math.min(...g.nodes.map((n) => n.x ?? 0)) - 40); el.scrollTop = Math.max(0, Math.min(...g.nodes.map((n) => n.y ?? 0)) - 40) }, []) // eslint-disable-line react-hooks/exhaustive-deps
  const validate = async () => { const r = await api<{ problems: { node?: string; message: string }[] }>('/workflows/validate', { method: 'POST', json: { graph: g } }); setProblems(r.problems); return r.problems }
  const run = async (test: boolean) => {
    setMsg('')
    if ((await validate()).length) return
    try { await save(data, name); await api(`/workflows/${wf.id}/run`, { method: 'POST', json: { test } }); setMsg(`${test ? 'Test run' : 'Run'} started. Follow it in Running Tasks${test ? '; posts and webhooks are skipped in a test' : ''}.`) } catch (e) { setMsg((e as Error).message) }
  }
  const hook = async () => {
    if (!confirmAction('Create a webhook URL that starts this workflow? Any previous URL stops working.')) return
    try { const r = await api<{ path: string }>(`/workflows/${wf.id}/hook`, { method: 'POST' }); const url = `${window.location.origin}${r.path}`; await navigator.clipboard.writeText(url).catch(() => {}); setMsg(`Webhook URL (copied; keep it secret): ${url}. POST JSON to it; fields appear as {{trigger.name}}.`) } catch (e) { setMsg((e as Error).message) }
  }
  const groups = useMemo(() => { const m: Record<string, [string, NodeType][]> = {}; for (const [k, t] of Object.entries(cat.nodes)) if (k !== 'trigger') (m[t.group] ??= []).push([k, t]); return m }, [cat])
  const bad = new Set((problems ?? []).map((p) => p.node).filter(Boolean))
  const W = Math.max(1600, ...g.nodes.map((n) => (n.x ?? 0) + NODE_W + 200)), H = Math.max(900, ...g.nodes.map((n) => (n.y ?? 0) + 260))

  return (
    <ListsCtx.Provider value={lists}>
    <div className="cr-wf" data-testid="wf-builder">
      <div className="cr-toolbar">
        <button className="cr-btn" onClick={onBack}><ArrowLeft size={14} /> Studio</button>
        <input className="cr-wf-name" aria-label="Workflow name" value={name} onChange={(e) => setName(e.target.value)} />
        <span className="cr-small cr-muted">{saved === 'saving' ? 'Saving…' : saved === 'error' ? 'Not saved' : 'Saved'}</span>
        <button className="cr-btn" disabled={!hist.length} onClick={undo} title="Undo (Ctrl+Z)">Undo</button>
        <button className="cr-btn" onClick={() => { tidy(); canvas.current?.scrollTo({ left: 0, top: 0 }) }} title="Lay the steps out left to right">Tidy up</button>
        <button className="cr-btn" onClick={() => void validate()}><CheckCircle2 size={14} /> Check</button>
        <button className="cr-btn" onClick={() => void run(true)}><FlaskConical size={14} /> Test run</button>
        <button className="cr-btn cr-btn-primary" disabled={data.paused} onClick={() => void run(false)}><Play size={14} /> Run</button>
        <button className="cr-btn" onClick={() => void hook()}><Link2 size={14} /> Webhook trigger</button>
      </div>
      {msg && <div className="cr-note" role="status">{msg}</div>}
      {problems && (problems.length ? <div className="cr-note cr-bad" role="alert"><AlertTriangle size={14} /> {problems.length} problem{problems.length > 1 ? 's' : ''}: <ul>{problems.map((p, i) => <li key={i}><button className="cr-link" onClick={() => p.node && setSel({ node: p.node })}>{p.message}</button></li>)}</ul></div> : <div className="cr-note" role="status"><CheckCircle2 size={14} /> Ready to run.</div>)}
      {linking && <div className="cr-note">Click the step to connect to, or add a new one from the left. <button className="cr-link" onClick={() => setLinking(null)}>Cancel</button> (Esc)</div>}
      <div className="cr-wf-body">
        <aside className="cr-wf-palette" aria-label="Steps">
          {Object.entries(groups).map(([gname, items]) => (
            <div key={gname}><div className="cr-place-title">{gname}</div>{items.map(([k, t]) => <button key={k} className="cr-wf-pal" onClick={() => add(k)} title={t.external ? 'Acts outside Desknoty; skipped in test runs' : undefined}><Plus size={12} /> {t.label}</button>)}</div>
          ))}
        </aside>
        <div className="cr-wf-canvas" ref={canvas} onClick={(e) => { if (e.target === e.currentTarget || (e.target as Element).tagName === 'svg') setSel(null) }}>
          <svg width={W} height={H} className="cr-wf-svg">
            {g.edges.map((e, i) => {
              const a = g.nodes.find((n) => n.id === e.from), b = g.nodes.find((n) => n.id === e.to); if (!a || !b) return null
              const pi = Math.max(0, cat.nodes[a.type]?.ports.indexOf(e.port ?? 'out') ?? 0)
              const x1 = (a.x ?? 0) + NODE_W, y1 = (a.y ?? 0) + portY(pi), x2 = b.x ?? 0, y2 = (b.y ?? 0) + 28
              const dx = Math.max(40, Math.abs(x2 - x1) / 2)
              const d = `M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`
              return <g key={e.id ?? i} onClick={(ev) => { ev.stopPropagation(); setSel({ edge: i }) }} className={`cr-wf-edge${sel?.edge === i ? ' is-sel' : ''}`}><path d={d} className="cr-wf-hit" /><path d={d} className="cr-wf-line" markerEnd="url(#arr)" /></g>
            })}
            <defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" fill="currentColor" /></marker></defs>
          </svg>
          {g.nodes.map((n) => {
            const t = cat.nodes[n.type]
            const sub = n.type === 'device' ? DEVICE_LABEL[String(n.config?.op)] ?? String(n.config?.op ?? '') : n.type === 'delay' ? `${n.config?.seconds ?? '?'} s` : n.type === 'loop' ? String(n.config?.mode ?? '') : ''
            return (
              <div key={n.id} className={`cr-wf-node is-${t?.group.toLowerCase() ?? 'x'}${sel?.node === n.id ? ' is-sel' : ''}${bad.has(n.id) ? ' is-bad' : ''}${linking ? ' is-target' : ''}`} style={{ left: n.x ?? 0, top: n.y ?? 0, width: NODE_W, height: nodeH(t) }}
                onPointerDown={(e) => onDown(e, n)} onPointerMove={onMove} onPointerUp={() => onUp(n)} data-testid={`wf-node-${n.type}`}>
                <div className="cr-wf-head">{n.label || t?.label || n.type}</div>
                {sub && <div className="cr-wf-sub">{sub}</div>}
                {(t?.ports ?? []).map((p, i) => (
                  <button key={p} className={`cr-wf-port${linking?.from === n.id && linking.port === p ? ' is-on' : ''}`} style={{ top: portY(i) - 9 }} title={`Connect "${p}" to the next step`} onClick={(e) => { e.stopPropagation(); setLinking({ from: n.id, port: p }) }}>
                    {p !== 'out' && <span>{p}</span>}●
                  </button>
                ))}
              </div>
            )
          })}
        </div>
        <aside className="cr-wf-inspector cr-card" aria-label="Step settings">
          {node ? <Inspector node={node} type={cat.nodes[node.type]} deviceOps={cat.deviceOps} change={(fn) => setGraph((x) => { const m = x.nodes.find((k) => k.id === node.id)!; fn(m); return x }, false)} onDelete={remove} />
            : sel?.edge !== undefined ? <><h3>Connection</h3><button className="cr-btn" onClick={remove}><Trash2 size={14} /> Remove connection</button></>
            : <WorkflowSettings data={data} setData={setData} />}
        </aside>
      </div>
    </div>
    </ListsCtx.Provider>
  )
}

function WorkflowSettings({ data, setData }: { data: WfData; setData: (fn: (d: WfData) => WfData) => void }) {
  const vars = data.graph!.variables ?? []
  const setVars = (v: { name: string; value: unknown }[]) => setData((d) => ({ ...d, graph: { ...d.graph!, variables: v } }))
  return (
    <>
      <h3>Workflow</h3>
      <label className="cr-field">Description<textarea rows={2} value={data.description ?? ''} onChange={(e) => setData((d) => ({ ...d, description: e.target.value.slice(0, 300) }))} /></label>
      <label className="cr-field">Retries when a step fails for a technical reason<input type="number" min={1} max={10} value={data.retries ?? 2} onChange={(e) => setData((d) => ({ ...d, retries: Math.min(10, Math.max(1, +e.target.value)) }))} /></label>
      <label className="cr-field">Priority (1 = first)<input type="number" min={1} max={10} value={data.priority ?? 5} onChange={(e) => setData((d) => ({ ...d, priority: Math.min(10, Math.max(1, +e.target.value)) }))} /></label>
      <label className="cr-check"><input type="checkbox" checked={Boolean(data.paused)} onChange={(e) => setData((d) => ({ ...d, paused: e.target.checked }))} /> Paused (schedules skip it)</label>
      <h3 style={{ marginTop: 12 }}>Variables</h3>
      <p className="cr-small cr-muted">Starting values. Use them in any field as {'{{name}}'}; also {'{{date}}'}, {'{{now}}'}, {'{{trigger.field}}'}.</p>
      {vars.map((v, i) => (
        <div key={i} className="cr-row-wrap"><input aria-label="Name" value={v.name} onChange={(e) => setVars(vars.map((x, j) => (j === i ? { ...x, name: e.target.value.replace(/[^\w]/g, '') } : x)))} style={{ width: 90 }} />
          <input aria-label="Value" value={String(v.value ?? '')} onChange={(e) => setVars(vars.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))} style={{ width: 110 }} />
          <button className="cr-icon-btn" title="Remove" onClick={() => setVars(vars.filter((_x, j) => j !== i))}><X size={13} /></button></div>
      ))}
      <button className="cr-btn" onClick={() => setVars([...vars, { name: `var${vars.length + 1}`, value: '' }])}><Plus size={13} /> Variable</button>
      <p className="cr-small cr-muted" style={{ marginTop: 12 }}>Tips: click a step's ● to connect it, drag steps to move them, Delete removes the selected step, Ctrl+Z undoes.</p>
    </>
  )
}

function Inspector({ node, type, deviceOps, change, onDelete }: { node: GNode; type?: NodeType; deviceOps: string[]; change: (fn: (n: GNode) => void) => void; onDelete: () => void }) {
  const c = node.config ?? {}
  const set = (k: string, v: unknown) => change((n) => { n.config = { ...(n.config ?? {}), [k]: v } })
  const setArg = (k: string, v: unknown) => change((n) => { n.config = { ...(n.config ?? {}), args: { ...((n.config?.args as object) ?? {}), [k]: v } } })
  const fields = FIELDS[node.type] ?? []
  return (
    <div data-testid="wf-inspector">
      <h3>{type?.label ?? node.type}</h3>
      {node.type !== 'trigger' && <label className="cr-field">Step name<input value={node.label ?? ''} placeholder={type?.label} onChange={(e) => change((n) => { n.label = e.target.value.slice(0, 80) })} /></label>}
      {node.type === 'trigger' && <p className="cr-small">The workflow starts here when you press Run, when a schedule fires, or when its webhook URL is called.</p>}
      {node.type === 'end' && <p className="cr-small">Stops the workflow.</p>}
      {node.type === 'device' && (
        <>
          <label className="cr-field">Action<select value={String(c.op ?? '')} onChange={(e) => change((n) => { n.config = { ...(n.config ?? {}), op: e.target.value, args: {} } })}>{deviceOps.map((o) => <option key={o} value={o}>{DEVICE_LABEL[o] ?? o}</option>)}</select></label>
          <FieldInput f={{ k: 'phoneId', label: 'Phone', kind: 'phone' }} value={c.phoneId} set={(v) => set('phoneId', v)} />
          {(DEVICE_ARGS[String(c.op)] ?? []).map((f) => <FieldInput key={f.k} f={f} value={(c.args as Record<string, unknown> | undefined)?.[f.k]} set={(v) => setArg(f.k, v)} />)}
          <FieldInput f={{ k: 'saveAs', label: 'Save result as (optional)', kind: 'text' }} value={c.saveAs} set={(v) => set('saveAs', v)} />
        </>
      )}
      {fields.filter((f) => node.type !== 'loop' || f.k === 'mode' || f.k === 'as' || (c.mode === 'count' && f.k === 'count') || (c.mode === 'phones' && f.k === 'groupId') || (c.mode === 'media' && f.k === 'folderId') || ((c.mode ?? 'list') === 'list' && f.k === 'list'))
        .filter((f) => !(node.type === 'condition' && f.k === 'right' && (c.op === 'empty' || c.op === 'notEmpty')))
        .map((f) => <FieldInput key={f.k} f={f} value={c[f.k]} set={(v) => set(f.k, v)} />)}
      {type?.external && <p className="cr-small cr-muted">This step acts outside Desknoty. Test runs skip it.</p>}
      {node.type !== 'trigger' && <button className="cr-btn" style={{ marginTop: 12 }} onClick={onDelete}><Trash2 size={14} /> Remove step</button>}
    </div>
  )
}

interface Lists { phones: [string, string][]; groups: [string, string][]; workflows: [string, string][]; folders: [string, string][]; accounts: { id: string; platform: string; name: string }[] }
const ListsCtx = createContext<Lists>({ phones: [], groups: [], workflows: [], folders: [], accounts: [] })
function useLists(): Lists {
  const phones = useItems('phone'), groups = useItems('group'), wfs = useItems('workflow')
  const { data: folders } = useApi<{ items: { id: string; name: string }[] }>('/media/folders')
  const { data: accounts } = useApi<{ items: { id: string; platform: string; name: string }[] }>('/social/accounts')
  const pairs = (l: { id: string; name: string }[] | null | undefined): [string, string][] => (l ?? []).map((x) => [x.id, x.name])
  return { phones: pairs(phones.items), groups: pairs(groups.items), workflows: pairs(wfs.items), folders: pairs(folders?.items), accounts: accounts?.items ?? [] }
}

function FieldInput({ f, value, set }: { f: Field; value: unknown; set: (v: unknown) => void }) {
  const L = useContext(ListsCtx)
  const [pick, setPick] = useState(false)
  const v = value === undefined || value === null ? '' : value
  let input
  switch (f.kind) {
    case 'area': input = <textarea rows={3} value={String(v)} onChange={(e) => set(e.target.value)} />; break
    case 'number': input = <input type="number" value={String(v)} onChange={(e) => set(e.target.value === '' ? '' : Number(e.target.value))} />; break
    case 'select': input = <select value={String(v)} onChange={(e) => set(e.target.value)}><option value="">Choose…</option>{f.options!.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select>; break
    case 'phone': input = <select value={String(v)} onChange={(e) => set(e.target.value || undefined)}><option value="">{'Choose a phone (or {{item}} in a Repeat)'}</option><option value="{{item}}">{'{{item}} (current phone in Repeat)'}</option>{L.phones.map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select>; break
    case 'group': input = <select value={String(v)} onChange={(e) => set(e.target.value || undefined)}><option value="">All phones</option>{L.groups.map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select>; break
    case 'workflow': input = <select value={String(v)} onChange={(e) => set(e.target.value)}><option value="">Choose…</option>{L.workflows.map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select>; break
    case 'folder': input = <select value={String(v)} onChange={(e) => set(e.target.value || undefined)}><option value="">Top level</option>{L.folders.map(([id, n]) => <option key={id} value={id}>{n}</option>)}</select>; break
    case 'media': input = <span className="cr-row-wrap"><input value={String(v)} placeholder="File id or {{item}}" onChange={(e) => set(e.target.value)} /><button className="cr-btn" type="button" onClick={() => setPick(true)}>Choose…</button></span>; break
    case 'datetime': input = <input type="datetime-local" value={String(v).slice(0, 16)} onChange={(e) => set(e.target.value ? new Date(e.target.value).toISOString() : '')} />; break
    case 'json': input = <textarea rows={3} defaultValue={typeof v === 'string' ? v : JSON.stringify(v ?? {}, null, 1)} onBlur={(e) => { try { set(JSON.parse(e.target.value || '{}')) } catch { set(e.target.value) } }} />; break
    case 'accounts': {
      const ids = Array.isArray(v) ? (v as string[]) : []
      input = L.accounts.length === 0 ? <span className="cr-small cr-muted">No social accounts connected yet (Social Accounts).</span>
        : <span className="cr-row-wrap">{L.accounts.map((a) => <label key={a.id} className="cr-check"><input type="checkbox" checked={ids.includes(a.id)} onChange={(e) => set(e.target.checked ? [...ids, a.id] : ids.filter((x) => x !== a.id))} /> {a.platform}: {a.name}</label>)}</span>
      break
    }
    default: input = <input value={String(v)} onChange={(e) => set(e.target.value)} />
  }
  return (
    <label className="cr-field">{f.label}{input}{f.hint && <span className="cr-small cr-muted">{f.hint}</span>}
      {pick && <MediaPicker onClose={() => setPick(false)} onPick={(items) => { setPick(false); if (items[0]) set(items[0].id) }} />}
    </label>
  )
}

/* ------------------------------------------------------------------ scheduler */

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const ruleText = (r: Rule) => r.freq === 'once' ? `Once on ${r.date} at ${r.at ?? '09:00'}` : r.freq === 'interval' ? `Every ${r.everyMinutes} minutes` : r.freq === 'daily' ? `Every day at ${r.at ?? '09:00'}` : r.freq === 'weekly' ? `${(r.days ?? []).map((d) => DAYS[d]).join(', ')} at ${r.at ?? '09:00'}` : `Day ${r.dayOfMonth} of each month at ${r.at ?? '09:00'}`

export function SchedulerScreen() {
  const { data, reload, error } = useApi<{ items: Schedule[] }>('/schedules')
  const wfs = useItems('workflow')
  const [edit, setEdit] = useState<Partial<Schedule> | null>(null)
  const [msg, setMsg] = useState('')
  const act = async (fn: () => Promise<unknown>, ok: string) => { setMsg(''); try { await fn(); setMsg(ok); void reload() } catch (e) { setMsg((e as Error).message) } }
  const wfName = (id?: string) => wfs.items?.find((w) => w.id === id)?.name ?? 'Deleted workflow'
  return (
    <div data-testid="task-scheduler">
      <div className="cr-toolbar"><button className="cr-btn cr-btn-primary" onClick={() => setEdit({ name: '', target: { type: 'workflow' }, rule: { freq: 'daily', at: '09:00' }, tz: Intl.DateTimeFormat().resolvedOptions().timeZone, priority: 5 })}><Plus size={14} /> New schedule</button></div>
      {msg && <div className="cr-note" role="status">{msg}</div>}
      {error && <p className="cr-bad">{error}</p>}
      {data && data.items.length === 0 ? <Empty title="Nothing scheduled">Run a workflow or a backup once, every few minutes, daily, weekly or monthly. Schedules run on the server; steps that need your computer wait until it is online.</Empty> : (
        <table className="cr-table">
          <thead><tr><th>Schedule</th><th>Runs</th><th>When</th><th>Next run</th><th>Last run</th><th /></tr></thead>
          <tbody>{(data?.items ?? []).map((s) => (
            <tr key={s.id}>
              <td><b>{s.name}</b> <span className={`cr-pill${s.enabled ? ' is-live' : ' is-warn'}`}>{s.enabled ? 'On' : 'Paused'}</span></td>
              <td>{s.target.type === 'backup' ? 'Workspace backup' : wfName(s.target.workflowId)}</td>
              <td className="cr-small">{ruleText(s.rule)} <span className="cr-muted">({s.tz})</span></td>
              <td className="cr-small">{s.enabled ? fmtTime(s.nextRunAt) : '—'}</td>
              <td className="cr-small">{fmtTime(s.lastRunAt)}</td>
              <td className="cr-row-wrap">
                <button className="cr-icon-btn" title="Run now" onClick={() => void act(() => api(`/schedules/${s.id}/run`, { method: 'POST' }), `"${s.name}" started.`)}><Play size={14} /></button>
                <button className="cr-icon-btn" title={s.enabled ? 'Pause' : 'Resume'} onClick={() => void act(() => api(`/schedules/${s.id}`, { method: 'PATCH', json: { enabled: !s.enabled } }), s.enabled ? 'Paused.' : 'Resumed.')}>{s.enabled ? <Pause size={14} /> : <RotateCcw size={14} />}</button>
                <button className="cr-btn" onClick={() => setEdit(s)}>Edit</button>
                <button className="cr-icon-btn" title="Delete" onClick={() => confirmAction(`Delete the schedule "${s.name}"? The workflow itself is kept.`) && void act(() => api(`/schedules/${s.id}`, { method: 'DELETE' }), 'Deleted.')}><Trash2 size={14} /></button>
              </td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {edit && <ScheduleDialog s={edit} workflows={(wfs.items ?? []).map((w) => [w.id, w.name])} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); setMsg('Saved.'); void reload() }} />}
    </div>
  )
}

function ScheduleDialog({ s, workflows, onClose, onSaved }: { s: Partial<Schedule>; workflows: [string, string][]; onClose: () => void; onSaved: () => void }) {
  const [v, setV] = useState(s)
  const [next, setNext] = useState<string[] | null>(null)
  const [err, setErr] = useState('')
  const rule = v.rule ?? { freq: 'daily', at: '09:00' }
  const setRule = (p: Partial<Rule>) => setV({ ...v, rule: { ...rule, ...p } })
  useEffect(() => { const t = setTimeout(() => void api<{ next: string[] }>('/schedules/preview', { method: 'POST', json: { rule, tz: v.tz } }).then((r) => setNext(r.next)).catch(() => setNext(null)), 300); return () => clearTimeout(t) }, [JSON.stringify(rule), v.tz]) // eslint-disable-line react-hooks/exhaustive-deps
  const save = async () => { setErr(''); try { await api(s.id ? `/schedules/${s.id}` : '/schedules', { method: s.id ? 'PATCH' : 'POST', json: { name: v.name, target: v.target, rule, tz: v.tz, priority: v.priority } }); onSaved() } catch (e) { setErr((e as Error).message) } }
  return (
    <Dialog title={s.id ? 'Edit schedule' : 'New schedule'} onClose={onClose}>
      <div data-testid="schedule-dialog">
        <label className="cr-field">Name<input value={v.name ?? ''} onChange={(e) => setV({ ...v, name: e.target.value })} /></label>
        <label className="cr-field">Run<select value={v.target?.type === 'backup' ? 'backup' : v.target?.workflowId ?? ''} onChange={(e) => setV({ ...v, target: e.target.value === 'backup' ? { type: 'backup' } : { type: 'workflow', workflowId: e.target.value } })}>
          <option value="">Choose…</option>{workflows.map(([id, n]) => <option key={id} value={id}>Workflow: {n}</option>)}<option value="backup">Workspace backup</option></select></label>
        <div className="cr-grid3">
          <label className="cr-field">Repeat<select value={rule.freq} onChange={(e) => setRule({ freq: e.target.value as Rule['freq'], days: e.target.value === 'weekly' ? rule.days ?? [1] : rule.days, date: rule.date ?? new Date(Date.now() + 86400000).toISOString().slice(0, 10), everyMinutes: rule.everyMinutes ?? 60, dayOfMonth: rule.dayOfMonth ?? 1 })}>
            <option value="once">Once</option><option value="interval">Every few minutes</option><option value="daily">Daily</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option></select></label>
          {rule.freq === 'once' && <label className="cr-field">Date<input type="date" value={rule.date ?? ''} onChange={(e) => setRule({ date: e.target.value })} /></label>}
          {rule.freq === 'interval' ? <label className="cr-field">Every (minutes, min 5)<input type="number" min={5} value={rule.everyMinutes ?? 60} onChange={(e) => setRule({ everyMinutes: +e.target.value })} /></label>
            : <label className="cr-field">Time<input type="time" value={rule.at ?? '09:00'} onChange={(e) => setRule({ at: e.target.value })} /></label>}
          {rule.freq === 'monthly' && <label className="cr-field">Day of month<input type="number" min={1} max={31} value={rule.dayOfMonth ?? 1} onChange={(e) => setRule({ dayOfMonth: +e.target.value })} /></label>}
          <label className="cr-field">Time zone<input value={v.tz ?? ''} onChange={(e) => setV({ ...v, tz: e.target.value })} /></label>
          <label className="cr-field">Priority (1 = first)<input type="number" min={1} max={10} value={v.priority ?? 5} onChange={(e) => setV({ ...v, priority: +e.target.value })} /></label>
        </div>
        {rule.freq === 'weekly' && <div className="cr-row-wrap" style={{ marginTop: 8 }}>{DAYS.map((d, i) => <label key={d} className="cr-check"><input type="checkbox" checked={(rule.days ?? []).includes(i)} onChange={(e) => setRule({ days: e.target.checked ? [...(rule.days ?? []), i].sort() : (rule.days ?? []).filter((x) => x !== i) })} /> {d}</label>)}</div>}
        <p className="cr-small"><Clock size={13} /> Next runs: {next?.length ? next.map((n) => new Date(n).toLocaleString()).join(' · ') : 'none (check the date and time)'}</p>
        {err && <p className="cr-bad" role="alert">{err}</p>}
        <div className="cr-dialog-foot"><button className="cr-btn" onClick={onClose}>Cancel</button><button className="cr-btn cr-btn-primary" disabled={!v.name?.trim() || !v.target || (v.target.type === 'workflow' && !v.target.workflowId)} onClick={() => void save()}>Save</button></div>
      </div>
    </Dialog>
  )
}

/* ------------------------------------------------------------------ tasks */

function useTasks(status: 'active' | 'history', q: string) {
  const path = `/tasks?status=${status}&limit=300${q ? `&q=${encodeURIComponent(q)}` : ''}`
  const r = useApi<{ items: Task[] }>(path, [q])
  useLive(['task'], () => void r.reload())
  useEffect(() => { const t = setInterval(() => void r.reload(), status === 'active' ? 3000 : 15000); return () => clearInterval(t) }, [status, r.reload]) // eslint-disable-line react-hooks/exhaustive-deps
  return r
}

function TaskActions({ t, done }: { t: Task; done: () => void }) {
  const [err, setErr] = useState('')
  const act = async (a: string, json?: unknown) => { setErr(''); try { await api(`/tasks/${t.id}/${a}`, { method: 'POST', json }); done() } catch (e) { setErr((e as Error).message) } }
  return (
    <span className="cr-row-wrap">
      {['queued', 'waiting', 'running'].includes(t.status) && <button className="cr-icon-btn" title="Pause" onClick={() => void act('pause')}><Pause size={14} /></button>}
      {t.status === 'paused' && <button className="cr-icon-btn" title="Resume" onClick={() => void act('resume')}><Play size={14} /></button>}
      {!['done', 'failed', 'cancelled'].includes(t.status) && <button className="cr-icon-btn" title="Cancel" onClick={() => confirmAction(`Cancel "${t.title}"?`) && void act('cancel')}><X size={14} /></button>}
      {t.status === 'failed' && <button className="cr-btn" title="Try again from the failed step" onClick={() => void act('retry')}>Retry</button>}
      {['done', 'failed', 'cancelled'].includes(t.status) && <button className="cr-icon-btn" title="Run again from the start" onClick={() => void act('restart')}><RotateCcw size={14} /></button>}
      {err && <span className="cr-bad cr-small">{err}</span>}
    </span>
  )
}

function TaskLog({ id, onClose }: { id: string; onClose: () => void }) {
  const { data, reload } = useApi<{ item: Task }>(`/tasks/${id}`)
  useEffect(() => { const t = setInterval(() => void reload(), 2500); return () => clearInterval(t) }, [reload])
  const t = data?.item
  return (
    <Dialog title={t?.title ?? 'Task'} onClose={onClose}>
      {t && <div data-testid="task-log">
        <p className="cr-small"><span className={`cr-pill${STATUS_PILL[t.status] ?? ''}`}>{t.status}</span> {t.test && <span className="cr-pill is-warn">test</span>} attempt {t.attempts}/{t.maxAttempts} · created {fmtTime(t.createdAt)}{t.finishedAt ? ` · finished ${fmtTime(t.finishedAt)}` : ''}</p>
        {t.error && <p className="cr-bad">{t.error}</p>}
        <div className="cr-wf-log">{(t.log ?? []).map((l, i) => <div key={i} className={`is-${l.level}`}><span className="cr-muted">{new Date(l.at).toLocaleTimeString()}</span> {l.text}</div>)}{!(t.log ?? []).length && <span className="cr-muted">No log lines yet.</span>}</div>
        {Object.keys(t.result ?? {}).length > 0 && <details><summary className="cr-small">Result</summary><pre className="cr-small">{JSON.stringify(t.result, null, 2).slice(0, 4000)}</pre></details>}
      </div>}
    </Dialog>
  )
}

function TaskTable({ status }: { status: 'active' | 'history' }) {
  const [q, setQ] = useState('')
  const [filter, setFilter] = useState('')
  const [open, setOpen] = useState<string | null>(() => new URLSearchParams(window.location.search).get('task'))
  const { data, reload, error } = useTasks(status, q)
  const rows = (data?.items ?? []).filter((t) => !filter || t.status === filter)
  return (
    <div data-testid={status === 'active' ? 'running-tasks' : 'task-history'}>
      <div className="cr-toolbar">
        <label className="cr-search"><Search size={14} /><input placeholder="Search tasks and errors" value={q} onChange={(e) => setQ(e.target.value)} /></label>
        <select aria-label="Status" value={filter} onChange={(e) => setFilter(e.target.value)}><option value="">All</option>{(status === 'active' ? ['running', 'queued', 'waiting', 'paused'] : ['done', 'failed', 'cancelled']).map((s) => <option key={s}>{s}</option>)}</select>
        {status === 'history' && <><a className="cr-btn" href={creatorUrl('/tasks/export')}><Download size={14} /> CSV</a><a className="cr-btn" href={creatorUrl('/tasks/export?format=json')}><Download size={14} /> JSON</a></>}
      </div>
      {error && <p className="cr-bad">{error}</p>}
      {data && rows.length === 0 ? <Empty title={status === 'active' ? 'Nothing running' : 'No finished tasks yet'}>{status === 'active' ? 'Workflows, exports, AI jobs, backups and downloads appear here while they run.' : 'Finished, failed and cancelled tasks are kept here.'}</Empty> : (
        <table className="cr-table">
          <thead><tr><th>Task</th><th>Status</th><th>{status === 'active' ? 'Progress' : 'Took'}</th><th>{status === 'active' ? 'Started' : 'Finished'}</th><th /></tr></thead>
          <tbody>{rows.map((t) => (
            <tr key={t.id}>
              <td><button className="cr-link" onClick={() => setOpen(t.id)}>{t.title}</button>{t.error && <div className="cr-small cr-bad">{t.error.slice(0, 160)}</div>}{t.message && status === 'active' && <div className="cr-small cr-muted">{t.message}</div>}</td>
              <td><span className={`cr-pill${STATUS_PILL[t.status] ?? ''}`}>{t.status}</span>{t.test && <span className="cr-pill is-warn">test</span>}</td>
              <td>{status === 'active' ? <div className="cr-bar" style={{ width: 120 }}><span style={{ width: `${Math.round(t.progress * 100)}%` }} /></div> : t.startedAt && t.finishedAt ? `${Math.max(0, Math.round((Date.parse(t.finishedAt) - Date.parse(t.startedAt)) / 1000))} s` : '—'}</td>
              <td className="cr-small">{fmtTime(status === 'active' ? t.startedAt ?? t.createdAt : t.finishedAt)}</td>
              <td><TaskActions t={t} done={() => void reload()} /></td>
            </tr>
          ))}</tbody>
        </table>
      )}
      {open && <TaskLog id={open} onClose={() => setOpen(null)} />}
    </div>
  )
}

export const RunningTasksScreen = () => <TaskTable status="active" />
export const TaskHistoryScreen = () => <TaskTable status="history" />
