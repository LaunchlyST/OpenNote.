/**
 * Creator AI tools: assistant (captions, hashtags, ideas, scripts…), voice-over,
 * image and video generation, background removal and the local model manager.
 * Everything runs on the customer's own computer through the companion with free
 * local models (Ollama, transformers.js, Kokoro, ComfyUI). No paid AI service.
 */
import { useEffect, useState } from 'react'
import { Copy, Download, Sparkles, Trash2, Wand2, Mic, RefreshCw, ImageIcon, Film, Cpu } from 'lucide-react'
import { api, mediaUrl, useApi } from './api'
import { Empty, confirmAction } from './screens'
import { MediaPicker } from './media'

interface ModelInfo { id: string; engine: string; task: string; name: string; sizeMB: number; ramGB: number; gpu: string; license: string; note: string }
interface Status {
  computerId?: string
  hardware: { cpus: number; cpuModel: string; ramMB: number; freeMB: number; gpus: { name?: string; vramMB?: number }[]; os: string }
  ollama: { running: boolean; models: { id: string; sizeMB: number; params?: string }[]; loaded: { id: string; ramMB: number }[] }
  transformers: { installed: boolean; models: { id: string; sizeMB?: number }[] }
  kokoro: { installed: boolean }
  comfyui: { running: boolean; url: string; checkpoints: string[] }
  ffmpeg: boolean
}
interface Task { id: string; status: string; progress: number; message: string; error: string | null; result: { mediaId?: string; name?: string; [k: string]: unknown } }

function useStatus() {
  const s = useApi<Status>('/ai/status')
  return s
}

/** Polls a task until it finishes. */
function useTask(id: string | null) {
  const [task, setTask] = useState<Task | null>(null)
  useEffect(() => {
    if (!id) { setTask(null); return }
    let stop = false
    const tick = async () => {
      try { const t = (await api<{ item: Task }>(`/tasks/${id}`)).item; if (stop) return; setTask(t); if (t.status === 'done' || t.status === 'failed' || t.status === 'cancelled') return } catch { /* retry */ }
      if (!stop) setTimeout(() => void tick(), 2000)
    }
    void tick()
    return () => { stop = true }
  }, [id])
  return task
}

function TaskLine({ task }: { task: Task | null }) {
  if (!task) return null
  if (task.status === 'failed') return <p className="cr-bad" role="alert">{task.error || 'Failed.'}</p>
  if (task.status === 'done') return null
  return (
    <div className="cr-field" role="status"><span>{task.message || (task.status === 'queued' ? 'Waiting for your computer…' : 'Working…')} {Math.round((task.progress || 0) * 100)}%</span>
      <div className="cr-bar"><span style={{ width: `${Math.round((task.progress || 0) * 100)}%` }} /></div></div>
  )
}

function StatusCard({ st, error, reload, show }: { st: Status | null; error: string | null; reload: () => void; show: ('ollama' | 'comfyui' | 'speech')[] }) {
  if (error) return <div className="cr-note" role="alert">{error.includes('No computer') || error.includes('online') ? error : `Your computer could not be reached: ${error}`} Connect it under Connected Computers; AI runs there, free.</div>
  if (!st) return <div className="cr-note">Checking your computer…</div>
  const gpu = st.hardware.gpus.map((g) => `${g.name ?? 'GPU'}${g.vramMB ? ` ${Math.round(g.vramMB / 1024)} GB` : ''}`).join(', ') || 'no dedicated GPU found'
  return (
    <div className="cr-card cr-ai-status" data-testid="ai-status">
      <div className="cr-toolbar"><Cpu size={15} /><b>Your computer</b><span className="cr-small cr-muted">{st.hardware.cpus} CPU threads · {Math.round(st.hardware.ramMB / 1024)} GB RAM ({Math.round(st.hardware.freeMB / 1024)} GB free) · {gpu}</span>
        <button className="cr-icon-btn" title="Check again" onClick={reload}><RefreshCw size={14} /></button></div>
      <div className="cr-row-wrap cr-small">
        {show.includes('ollama') && <span className={`cr-pill${st.ollama.running ? ' is-live' : ' is-warn'}`}>Ollama (text) {st.ollama.running ? `running · ${st.ollama.models.length} model${st.ollama.models.length === 1 ? '' : 's'}` : 'not running'}</span>}
        {show.includes('speech') && <span className={`cr-pill${st.kokoro.installed ? ' is-live' : ' is-warn'}`}>Voice-over {st.kokoro.installed ? 'ready' : 'not installed'}</span>}
        {show.includes('comfyui') && <span className={`cr-pill${st.comfyui.running ? ' is-live' : ' is-warn'}`}>ComfyUI (images, video) {st.comfyui.running ? `running · ${st.comfyui.checkpoints.length} model${st.comfyui.checkpoints.length === 1 ? '' : 's'}` : 'not running'}</span>}
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ assistant */

const FIELDS: Record<string, [string, string, 'text' | 'area' | 'platform' | 'tone'][]> = {
  assistant: [['prompt', 'Ask anything', 'area']],
  ideas: [['topic', 'Topic', 'text'], ['audience', 'Audience', 'text'], ['platform', 'Platform', 'platform']],
  hooks: [['topic', 'Video topic', 'text']],
  script: [['topic', 'Video topic', 'text'], ['length', 'Length (seconds)', 'text'], ['platform', 'Platform', 'platform'], ['tone', 'Tone', 'tone']],
  caption: [['topic', 'What the post is about', 'area'], ['platform', 'Platform', 'platform'], ['tone', 'Tone', 'tone'], ['max', 'Max characters', 'text']],
  hashtags: [['topic', 'Topic', 'text'], ['platform', 'Platform', 'platform'], ['count', 'How many', 'text']],
  product: [['product', 'Product (name and what it is)', 'area'], ['price', 'Price', 'text'], ['audience', 'Audience', 'text']],
  thumbnail: [['topic', 'Video topic', 'text']],
}
const PLATFORMS = ['TikTok', 'Instagram', 'YouTube', 'Facebook', 'Pinterest', 'X', 'Reddit']
const TONES = ['friendly', 'professional', 'funny', 'bold', 'calm', 'educational']
interface HistoryRow { tool: string; inputs: Record<string, string>; text: string; model: string; at: string }
const HKEY = 'desknoty.creator.ai.history'

export function AiAssistantScreen() {
  const { data: st, error, reload } = useStatus()
  const { data: cat } = useApi<{ models: ModelInfo[]; tools: Record<string, string> }>('/ai/catalog')
  const [tool, setTool] = useState('caption')
  const [inputs, setInputs] = useState<Record<string, string>>({ platform: 'TikTok', tone: 'friendly' })
  const [model, setModel] = useState('')
  const [busy, setBusy] = useState(false)
  const [out, setOut] = useState<{ text: string; model: string; ms: number } | null>(null)
  const [err, setErr] = useState('')
  const [history, setHistory] = useState<HistoryRow[]>(() => { try { return JSON.parse(localStorage.getItem(HKEY) ?? '[]') } catch { return [] } })
  const [tab, setTab] = useState<'write' | 'voice' | 'models'>('write')
  // Use a model that is really installed when the Settings default is not downloaded.
  useEffect(() => { if (!model && st?.ollama.models.length) setModel(st.ollama.models[0].id) }, [st]) // eslint-disable-line react-hooks/exhaustive-deps

  const run = async () => {
    setBusy(true); setErr(''); setOut(null)
    try {
      const r = await api<{ text: string; model: string; ms: number }>('/ai/generate', { method: 'POST', json: { tool, inputs, model: model || undefined } })
      setOut(r)
      const h = [{ tool, inputs, text: r.text, model: r.model, at: new Date().toISOString() }, ...history].slice(0, 30)
      setHistory(h); localStorage.setItem(HKEY, JSON.stringify(h))
    } catch (e) { setErr((e as Error).message) } finally { setBusy(false) }
  }
  const fields = FIELDS[tool] ?? FIELDS.assistant
  const ready = fields.every(([k, , t]) => t !== 'text' && t !== 'area' ? true : k === 'audience' || k === 'price' || k === 'length' || k === 'max' || k === 'count' ? true : (inputs[k] ?? '').trim())

  return (
    <div className="cr-ai" data-testid="ai-assistant">
      <StatusCard st={st} error={error} reload={reload} show={['ollama', 'speech']} />
      <div className="cr-tabs" role="tablist">
        {(['write', 'voice', 'models'] as const).map((t) => <button key={t} role="tab" aria-selected={tab === t} className={`cr-tab${tab === t ? ' is-on' : ''}`} onClick={() => setTab(t)}>{t === 'write' ? 'Write' : t === 'voice' ? 'Voice-over' : 'Models'}</button>)}
      </div>
      {tab === 'write' && (
        <div className="cr-ai-cols">
          <div className="cr-card cr-wide">
            <div className="cr-row-wrap">{Object.entries(cat?.tools ?? { caption: 'Caption' }).map(([k, label]) => <button key={k} className={`cr-btn${tool === k ? ' cr-btn-primary' : ''}`} onClick={() => { setTool(k); setOut(null) }}>{label}</button>)}</div>
            {fields.map(([k, label, t]) => (
              <label key={k} className="cr-field">{label}
                {t === 'area' ? <textarea rows={4} value={inputs[k] ?? ''} onChange={(e) => setInputs({ ...inputs, [k]: e.target.value })} />
                  : t === 'platform' ? <select value={inputs[k] ?? 'TikTok'} onChange={(e) => setInputs({ ...inputs, [k]: e.target.value })}>{PLATFORMS.map((p) => <option key={p}>{p}</option>)}</select>
                  : t === 'tone' ? <select value={inputs[k] ?? 'friendly'} onChange={(e) => setInputs({ ...inputs, [k]: e.target.value })}>{TONES.map((p) => <option key={p}>{p}</option>)}</select>
                  : <input value={inputs[k] ?? ''} onChange={(e) => setInputs({ ...inputs, [k]: e.target.value })} />}
              </label>
            ))}
            <div className="cr-toolbar">
              <label className="cr-small cr-ai-model">Model <select value={model} onChange={(e) => setModel(e.target.value)}><option value="">Default (Settings)</option>{(st?.ollama.models ?? []).map((m) => <option key={m.id} value={m.id}>{m.id}</option>)}</select></label>
              <button className="cr-btn cr-btn-primary" disabled={busy || !ready} onClick={() => void run()}><Sparkles size={14} /> {busy ? 'Writing… (runs on your computer)' : 'Generate'}</button>
            </div>
            {err && <p className="cr-bad" role="alert">{err}</p>}
            {out && (
              <div className="cr-ai-out" data-testid="ai-output">
                <pre>{out.text}</pre>
                <div className="cr-toolbar"><button className="cr-btn" onClick={() => void navigator.clipboard.writeText(out.text)}><Copy size={14} /> Copy</button><span className="cr-small cr-muted">{out.model} · {(out.ms / 1000).toFixed(1)} s</span></div>
              </div>
            )}
          </div>
          <div className="cr-card cr-ai-history">
            <div className="cr-toolbar"><b>Recent</b>{history.length > 0 && <button className="cr-link cr-small" onClick={() => { if (confirmAction('Clear the list of recent results on this browser?')) { setHistory([]); localStorage.removeItem(HKEY) } }}>Clear</button>}</div>
            {history.length === 0 ? <p className="cr-small cr-muted">Results you generate appear here (kept in this browser).</p>
              : history.map((h, i) => (
                <button key={i} className="cr-ai-hrow" onClick={() => { setTool(h.tool); setInputs(h.inputs); setOut({ text: h.text, model: h.model, ms: 0 }) }}>
                  <b>{cat?.tools[h.tool] ?? h.tool}</b><span className="cr-small cr-muted">{new Date(h.at).toLocaleString()}</span><span className="cr-small">{h.text.slice(0, 90)}</span>
                </button>
              ))}
          </div>
        </div>
      )}
      {tab === 'voice' && <VoiceOver ready={Boolean(st?.kokoro.installed)} />}
      {tab === 'models' && <Models st={st} models={cat?.models ?? []} reload={reload} />}
    </div>
  )
}

const VOICES: [string, string][] = [['af_heart', 'Heart (US, female)'], ['af_bella', 'Bella (US, female)'], ['af_nicole', 'Nicole (US, female)'], ['am_michael', 'Michael (US, male)'], ['am_fenrir', 'Fenrir (US, male)'], ['bf_emma', 'Emma (UK, female)'], ['bm_george', 'George (UK, male)']]

function VoiceOver({ ready }: { ready: boolean }) {
  const [text, setText] = useState('')
  const [voice, setVoice] = useState('af_heart')
  const [speed, setSpeed] = useState(1)
  const [taskId, setTaskId] = useState<string | null>(null)
  const [err, setErr] = useState('')
  const task = useTask(taskId)
  const go = async () => { setErr(''); try { setTaskId((await api<{ taskId: string }>('/ai/jobs', { method: 'POST', json: { op: 'ai.tts', args: { text, voice, speed, name: text.slice(0, 40) } } })).taskId) } catch (e) { setErr((e as Error).message) } }
  return (
    <div className="cr-card cr-wide" data-testid="ai-voice">
      <h3><Mic size={15} /> Voice-over</h3>
      {!ready && <div className="cr-note">Voice-over needs the free Kokoro voice package on your computer. In the companion folder run <code>npm install kokoro-js</code>, then restart the companion. The voice model (330 MB) downloads on first use.</div>}
      <label className="cr-field">Text (English, up to 5000 characters)<textarea rows={5} maxLength={5000} value={text} onChange={(e) => setText(e.target.value)} /></label>
      <div className="cr-grid3">
        <label className="cr-field">Voice<select value={voice} onChange={(e) => setVoice(e.target.value)}>{VOICES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></label>
        <label className="cr-field">Speed {speed.toFixed(1)}×<input type="range" min={0.5} max={2} step={0.1} value={speed} onChange={(e) => setSpeed(+e.target.value)} /></label>
      </div>
      <div className="cr-toolbar"><button className="cr-btn cr-btn-primary" disabled={!text.trim() || (task != null && task.status !== 'done' && task.status !== 'failed')} onClick={() => void go()}>Create voice-over</button></div>
      {err && <p className="cr-bad" role="alert">{err}</p>}
      <TaskLine task={task} />
      {task?.status === 'done' && task.result.mediaId && <div className="cr-ai-out"><audio controls src={mediaUrl(task.result.mediaId)} /><p className="cr-small">Saved to the Media Library as <b>{task.result.name}</b>; add it in the Video Editor under Music / audio.</p></div>}
    </div>
  )
}

function Models({ st, models, reload }: { st: Status | null; models: ModelInfo[]; reload: () => void }) {
  const [pulling, setPulling] = useState<Record<string, string>>({})
  const [err, setErr] = useState('')
  const installed = (m: ModelInfo) => m.engine === 'ollama' ? Boolean(st?.ollama.models.some((x) => x.id === m.id || x.id === `${m.id}:latest`))
    : m.engine === 'transformers' ? Boolean(st?.transformers.models.some((x) => x.id === m.id))
    : m.engine === 'kokoro' ? Boolean(st?.transformers.models.some((x) => x.id === m.id))
    : false
  const pull = async (m: ModelInfo) => { setErr(''); try { const r = await api<{ taskId: string }>('/ai/jobs', { method: 'POST', json: { op: 'ai.pull', args: { model: m.id, engine: m.engine } } }); setPulling({ ...pulling, [m.id]: r.taskId }) } catch (e) { setErr((e as Error).message) } }
  const remove = async (m: ModelInfo) => { if (!confirmAction(`Remove ${m.name} from your computer? You can download it again later.`)) return; try { await api('/ai/models/remove', { method: 'POST', json: { model: m.id, engine: m.engine } }); reload() } catch (e) { setErr((e as Error).message) } }
  return (
    <div className="cr-card cr-wide" data-testid="ai-models">
      <h3>Local AI models</h3>
      <p className="cr-small cr-muted">All models are free and run on your own computer. Sizes are download sizes; RAM is what the model needs while it runs. Image and video models run in ComfyUI (free, comfy.org): put the checkpoint file in ComfyUI's <code>models/checkpoints</code> folder.</p>
      {err && <p className="cr-bad" role="alert">{err}</p>}
      <table className="cr-table">
        <thead><tr><th>Model</th><th>For</th><th>Download</th><th>RAM</th><th>GPU</th><th>Licence</th><th /></tr></thead>
        <tbody>{models.map((m) => (
          <tr key={m.id}>
            <td><b>{m.name}</b><div className="cr-small cr-muted">{m.note}</div></td>
            <td>{m.task}</td><td>{m.sizeMB >= 1000 ? `${(m.sizeMB / 1024).toFixed(1)} GB` : `${m.sizeMB} MB`}</td><td>{m.ramGB} GB</td><td className="cr-small">{m.gpu}</td><td className="cr-small">{m.license}</td>
            <td>{m.engine === 'comfyui' ? <span className="cr-small cr-muted">{st?.comfyui.checkpoints.length ? 'In ComfyUI' : 'Install in ComfyUI'}</span>
              : installed(m) ? <span className="cr-row-wrap"><span className="cr-pill is-live">Installed</span><button className="cr-icon-btn" title="Remove" onClick={() => void remove(m)}><Trash2 size={13} /></button></span>
              : pulling[m.id] ? <PullState id={pulling[m.id]} onDone={reload} />
              : <button className="cr-btn" disabled={m.engine === 'ollama' && !st?.ollama.running} title={m.engine === 'ollama' && !st?.ollama.running ? 'Start Ollama first (free, ollama.com)' : undefined} onClick={() => void pull(m)}><Download size={13} /> Download</button>}</td>
          </tr>
        ))}</tbody>
      </table>
    </div>
  )
}

function PullState({ id, onDone }: { id: string; onDone: () => void }) {
  const t = useTask(id)
  useEffect(() => { if (t?.status === 'done') onDone() }, [t?.status]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!t || t.status === 'queued' || t.status === 'running') return <span className="cr-small">{Math.round((t?.progress ?? 0) * 100)}%</span>
  return t.status === 'done' ? <span className="cr-pill is-live">Installed</span> : <span className="cr-bad cr-small">{t.error}</span>
}

/* ------------------------------------------------------------------ images */

const IMG_SIZES: [string, number, number][] = [['Square 1:1', 1024, 1024], ['Portrait 4:5', 896, 1120], ['Story 9:16', 768, 1344], ['Landscape 16:9', 1344, 768], ['Small square (fast)', 512, 512]]

export function AiImageScreen() {
  const { data: st, error, reload } = useStatus()
  const [prompt, setPrompt] = useState('')
  const [negative, setNegative] = useState('blurry, low quality, watermark, text')
  const [ckpt, setCkpt] = useState('')
  const [size, setSize] = useState(0)
  const [steps, setSteps] = useState(25)
  const [seed, setSeed] = useState('')
  const [taskId, setTaskId] = useState<string | null>(null)
  const [err, setErr] = useState('')
  const [rembg, setRembg] = useState(false)
  const [rembgModel, setRembgModel] = useState('Xenova/modnet')
  const [rbTask, setRbTask] = useState<string | null>(null)
  const task = useTask(taskId)
  const rb = useTask(rbTask)
  const cps = (st?.comfyui.checkpoints ?? []).filter((c) => !/ltx/i.test(c))
  useEffect(() => { if (!ckpt && cps.length) setCkpt(cps[0]) }, [cps.length]) // eslint-disable-line react-hooks/exhaustive-deps
  const go = async () => {
    setErr(''); const [, w, h] = IMG_SIZES[size]
    try { setTaskId((await api<{ taskId: string }>('/ai/jobs', { method: 'POST', json: { op: 'ai.image', args: { prompt, negative, checkpoint: ckpt, width: w, height: h, steps, seed } } })).taskId) } catch (e) { setErr((e as Error).message) }
  }
  const busy = task != null && task.status !== 'done' && task.status !== 'failed'
  return (
    <div className="cr-ai" data-testid="ai-image">
      <StatusCard st={st} error={error} reload={reload} show={['comfyui']} />
      {st && !st.comfyui.running && <ComfyHelp kind="image" url={st.comfyui.url} />}
      <div className="cr-ai-cols">
        <div className="cr-card cr-wide">
          <h3><ImageIcon size={15} /> Generate an image</h3>
          <label className="cr-field">Describe the image<textarea rows={4} maxLength={2000} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Flat-lay of a planner template on a wooden desk, soft morning light, photo" /></label>
          <label className="cr-field">Avoid<input value={negative} onChange={(e) => setNegative(e.target.value)} /></label>
          <div className="cr-grid3">
            <label className="cr-field">Model<select value={ckpt} onChange={(e) => setCkpt(e.target.value)}>{cps.length === 0 && <option value="">No image models in ComfyUI</option>}{cps.map((c) => <option key={c}>{c}</option>)}</select></label>
            <label className="cr-field">Size<select value={size} onChange={(e) => setSize(+e.target.value)}>{IMG_SIZES.map(([l, w, h], i) => <option key={l} value={i}>{l} ({w}×{h})</option>)}</select></label>
            <label className="cr-field">Steps (more = slower, finer)<input type="number" min={1} max={80} value={steps} onChange={(e) => setSteps(+e.target.value)} /></label>
            <label className="cr-field">Seed (blank = random)<input value={seed} onChange={(e) => setSeed(e.target.value.replace(/\D/g, ''))} /></label>
          </div>
          <div className="cr-toolbar"><button className="cr-btn cr-btn-primary" disabled={!prompt.trim() || !ckpt || busy || !st?.comfyui.running} onClick={() => void go()}><Sparkles size={14} /> Generate</button></div>
          {err && <p className="cr-bad" role="alert">{err}</p>}
          <TaskLine task={task} />
          {task?.status === 'done' && task.result.mediaId && <div className="cr-ai-out"><img className="cr-ai-img" src={mediaUrl(task.result.mediaId)} alt={prompt} /><p className="cr-small">Saved to the Media Library as <b>{task.result.name}</b>.</p></div>}
        </div>
        <div className="cr-card">
          <h3><Wand2 size={15} /> Remove a background</h3>
          <p className="cr-small cr-muted">Cut out the subject of a photo from your Media Library. Runs on your computer; the result is saved as a new transparent PNG.</p>
          <label className="cr-field">Model<select value={rembgModel} onChange={(e) => setRembgModel(e.target.value)}><option value="Xenova/modnet">MODNet: people, commercial use OK</option><option value="briaai/RMBG-1.4">RMBG 1.4: objects, non-commercial licence</option></select></label>
          <div className="cr-toolbar"><button className="cr-btn" disabled={rb != null && rb.status !== 'done' && rb.status !== 'failed'} onClick={() => setRembg(true)}>Choose a photo…</button></div>
          <TaskLine task={rb} />
          {rb?.status === 'done' && rb.result.mediaId && <div className="cr-ai-out cr-checker"><img className="cr-ai-img" src={mediaUrl(rb.result.mediaId)} alt="Cut-out" /><p className="cr-small">Saved as <b>{rb.result.name}</b>.</p></div>}
        </div>
      </div>
      {rembg && <MediaPicker kinds={['image']} title="Remove background from…" onClose={() => setRembg(false)} onPick={(items) => { setRembg(false); const m = items[0]; if (m) void api<{ taskId: string }>('/ai/jobs', { method: 'POST', json: { op: 'ai.rembg', args: { mediaId: m.id, name: m.name, model: rembgModel } } }).then((r) => setRbTask(r.taskId)).catch((e) => setErr((e as Error).message)) }} />}
    </div>
  )
}

function ComfyHelp({ kind, url }: { kind: 'image' | 'video'; url: string }) {
  return (
    <div className="cr-note" data-testid="comfy-help">
      <b>{kind === 'image' ? 'Image' : 'Video'} generation uses ComfyUI on your computer (free).</b>
      <ol className="cr-small">
        <li>Install ComfyUI Desktop from comfy.org and open it once.</li>
        {kind === 'image'
          ? <li>Put an image model in ComfyUI's <code>models/checkpoints</code> folder, e.g. Stable Diffusion 1.5 (2 GB, NVIDIA 4 GB+ recommended) or SDXL (7 GB, NVIDIA 8 GB+).</li>
          : <li>Put <code>ltx-video-2b-v0.9.5.safetensors</code> in <code>models/checkpoints</code> and <code>t5xxl_fp16.safetensors</code> in <code>models/text_encoders</code> (about 19 GB in total; NVIDIA 12 GB+ recommended).</li>}
        <li>Leave ComfyUI running at {url} and press the refresh button above.</li>
      </ol>
      <span className="cr-small cr-muted">Without an NVIDIA GPU it still works on the CPU, but one {kind} can take {kind === 'image' ? '5–20 minutes' : 'hours'}.</span>
    </div>
  )
}

/* ------------------------------------------------------------------ video */

const VID_SIZES: [string, number, number][] = [['Landscape 3:2', 768, 512], ['Vertical 2:3', 512, 768], ['Square', 640, 640]]

export function AiVideoScreen() {
  const { data: st, error, reload } = useStatus()
  const [prompt, setPrompt] = useState('')
  const [seconds, setSeconds] = useState(4)
  const [size, setSize] = useState(1)
  const [steps, setSteps] = useState(30)
  const [ckpt, setCkpt] = useState('')
  const [taskId, setTaskId] = useState<string | null>(null)
  const [err, setErr] = useState('')
  const task = useTask(taskId)
  const ltx = (st?.comfyui.checkpoints ?? []).filter((c) => /ltx/i.test(c))
  useEffect(() => { if (!ckpt && ltx.length) setCkpt(ltx[0]) }, [ltx.length]) // eslint-disable-line react-hooks/exhaustive-deps
  const go = async () => {
    setErr(''); const [, w, h] = VID_SIZES[size]
    try { setTaskId((await api<{ taskId: string }>('/ai/jobs', { method: 'POST', json: { op: 'ai.video', args: { prompt, seconds, width: w, height: h, steps, checkpoint: ckpt } } })).taskId) } catch (e) { setErr((e as Error).message) }
  }
  const busy = task != null && task.status !== 'done' && task.status !== 'failed'
  return (
    <div className="cr-ai" data-testid="ai-video">
      <StatusCard st={st} error={error} reload={reload} show={['comfyui']} />
      {st && (!st.comfyui.running || ltx.length === 0) && <ComfyHelp kind="video" url={st.comfyui.url} />}
      <div className="cr-card cr-wide">
        <h3><Film size={15} /> Generate a short video clip</h3>
        <p className="cr-small cr-muted">Text to video with the open LTX-Video model. Best for short b-roll (2–8 s); combine clips, text and voice-over in the Video Editor.</p>
        <label className="cr-field">Describe the scene and the camera movement<textarea rows={4} maxLength={2000} value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="Slow push-in on a laptop showing a colourful budget spreadsheet, warm desk lamp, shallow depth of field" /></label>
        <div className="cr-grid3">
          <label className="cr-field">Model<select value={ckpt} onChange={(e) => setCkpt(e.target.value)}>{ltx.length === 0 && <option value="">No LTX-Video model in ComfyUI</option>}{ltx.map((c) => <option key={c}>{c}</option>)}</select></label>
          <label className="cr-field">Length: {seconds} s<input type="range" min={2} max={10} value={seconds} onChange={(e) => setSeconds(+e.target.value)} /></label>
          <label className="cr-field">Shape<select value={size} onChange={(e) => setSize(+e.target.value)}>{VID_SIZES.map(([l, w, h], i) => <option key={l} value={i}>{l} ({w}×{h})</option>)}</select></label>
          <label className="cr-field">Steps<input type="number" min={8} max={60} value={steps} onChange={(e) => setSteps(+e.target.value)} /></label>
        </div>
        <div className="cr-toolbar"><button className="cr-btn cr-btn-primary" disabled={!prompt.trim() || !ckpt || busy || !st?.comfyui.running} onClick={() => void go()}><Sparkles size={14} /> Generate video</button></div>
        {err && <p className="cr-bad" role="alert">{err}</p>}
        <TaskLine task={task} />
        {task?.status === 'done' && task.result.mediaId && <div className="cr-ai-out"><video className="cr-ai-img" controls loop src={mediaUrl(task.result.mediaId)} /><p className="cr-small">Saved to the Media Library as <b>{task.result.name}</b>.</p></div>}
      </div>
      {!st && !error && <Empty title="Checking your computer…" />}
    </div>
  )
}

