/**
 * Local AI for Creator, on this computer only. Free, open models:
 *  - Text: Ollama (http://127.0.0.1:11434), any model the user pulls.
 *  - Speech to text / subtitles: Whisper through transformers.js (ONNX, CPU).
 *  - Text to speech: Kokoro-82M through kokoro-js.
 *  - Background removal: RMBG / MODNet through transformers.js.
 *  - Images and video: ComfyUI (http://127.0.0.1:8188) with the user's models.
 * transformers.js and kokoro-js are optional packages: features that need
 * them say so until they are installed (the installer offers them).
 */
import { spawn, execFile } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { cpus, freemem, homedir, platform, tmpdir, totalmem } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { ffmpegPath } from './media.mjs'

const run = promisify(execFile)
const CACHE = join(homedir(), '.desknoty-companion', 'models')
mkdirSync(CACHE, { recursive: true })
const OLLAMA = () => (process.env.OLLAMA_HOST ? `http://${process.env.OLLAMA_HOST.replace(/^https?:\/\//, '')}` : 'http://127.0.0.1:11434')
const COMFY = (cfg) => (cfg.comfyui ?? 'http://127.0.0.1:8188').replace(/\/$/, '')

async function tryImport(name) { try { return await import(name) } catch { return null } }
let tf = null
async function transformers() {
  tf ??= await tryImport('@huggingface/transformers')
  if (!tf) throw new Error('Local speech and image AI is not installed. In the companion folder run: npm install @huggingface/transformers')
  tf.env.cacheDir = CACHE
  tf.env.allowLocalModels = true
  return tf
}
const pipes = new Map()
async function pipe(task, model, progress) {
  const key = `${task}|${model}`
  if (!pipes.has(key)) {
    const t = await transformers()
    const files = {}
    pipes.set(key, t.pipeline(task, model, {
      dtype: task === 'automatic-speech-recognition' ? 'q8' : 'fp32',
      progress_callback: (p) => {
        if (p.status === 'progress' && p.total) { files[p.file] = [p.loaded, p.total]; const all = Object.values(files); progress?.(all.reduce((a, b) => a + b[0], 0) / all.reduce((a, b) => a + b[1], 0), `Downloading ${model}`) }
      },
    }).catch((e) => { pipes.delete(key); throw e }))
  }
  return pipes.get(key)
}

async function gpuInfo() {
  try {
    const { stdout } = await run('nvidia-smi', ['--query-gpu=name,memory.total,memory.used,utilization.gpu', '--format=csv,noheader,nounits'], { timeout: 5000 })
    return stdout.trim().split('\n').filter(Boolean).map((l) => { const [name, total, used, util] = l.split(',').map((x) => x.trim()); return { name, vramMB: Number(total), usedMB: Number(used), util: Number(util) } })
  } catch { return [] }
}
function dirSize(p) {
  let n = 0
  try { for (const e of readdirSync(p, { withFileTypes: true })) { const f = join(p, e.name); n += e.isDirectory() ? dirSize(f) : statSync(f).size } } catch { /* missing */ }
  return n
}
const wav = (pcm, rate) => {
  const b = Buffer.alloc(44 + pcm.length * 2)
  b.write('RIFF', 0); b.writeUInt32LE(36 + pcm.length * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22)
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(pcm.length * 2, 40)
  for (let i = 0; i < pcm.length; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767))), 44 + i * 2)
  return b
}
const srtTime = (s) => { const ms = Math.round(s * 1000); const h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, sec = Math.floor(ms / 1000) % 60; return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')},${String(ms % 1000).padStart(3, '0')}` }

export function aiOps({ config, download, upload, sharp }) {
  const tmp = () => { const d = join(tmpdir(), 'desknoty-ai', Math.random().toString(36).slice(2)); mkdirSync(d, { recursive: true }); return d }

  async function ollama(path, body, opts = {}) {
    const r = await fetch(`${OLLAMA()}${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined, signal: opts.signal })
    if (!r.ok) throw new Error(`Ollama: ${(await r.text()).slice(0, 200) || r.status}`)
    return r
  }
  async function ollamaUp() { try { await ollama('/api/version'); return true } catch { return false } }
  async function needOllama() { if (!(await ollamaUp())) throw new Error('Ollama is not running. Install it free from ollama.com, start it, then try again.') }

  return {
    'ai.status': async () => {
      const up = await ollamaUp()
      const models = up ? ((await (await ollama('/api/tags')).json()).models ?? []).map((m) => ({ id: m.name, sizeMB: Math.round(m.size / 1048576), family: m.details?.family, params: m.details?.parameter_size, quant: m.details?.quantization_level })) : []
      const loaded = up ? ((await (await ollama('/api/ps')).json()).models ?? []).map((m) => ({ id: m.name, ramMB: Math.round(m.size / 1048576), vramMB: Math.round((m.size_vram ?? 0) / 1048576) })) : []
      const hf = []
      for (const org of readdirSync(CACHE, { withFileTypes: true }).filter((e) => e.isDirectory())) for (const m of readdirSync(join(CACHE, org.name), { withFileTypes: true }).filter((e) => e.isDirectory())) hf.push({ id: `${org.name}/${m.name}`, sizeMB: Math.round(dirSize(join(CACHE, org.name, m.name)) / 1048576) })
      let comfy = null
      try { const r = await fetch(`${COMFY(config())}/system_stats`, { signal: AbortSignal.timeout(2500) }); if (r.ok) comfy = await r.json() } catch { /* not running */ }
      let checkpoints = []
      if (comfy) try { const r = await (await fetch(`${COMFY(config())}/object_info/CheckpointLoaderSimple`)).json(); checkpoints = r.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0] ?? [] } catch { /* older ComfyUI */ }
      return {
        hardware: { cpus: cpus().length, cpuModel: cpus()[0]?.model ?? '', ramMB: Math.round(totalmem() / 1048576), freeMB: Math.round(freemem() / 1048576), gpus: await gpuInfo(), os: platform() },
        ollama: { running: up, models, loaded },
        transformers: { installed: Boolean(await tryImport('@huggingface/transformers')), models: hf, cacheDir: CACHE },
        kokoro: { installed: Boolean(await tryImport('kokoro-js')) },
        comfyui: { running: Boolean(comfy), url: COMFY(config()), devices: comfy?.devices ?? [], checkpoints },
        ffmpeg: Boolean(ffmpegPath(config())),
      }
    },

    'ai.generate': async (a) => {
      await needOllama()
      const model = String(a.model || 'qwen2.5:1.5b')
      const r = await ollama('/api/generate', { model, prompt: String(a.prompt ?? '').slice(0, 20000), system: a.system ? String(a.system).slice(0, 4000) : undefined, stream: false, options: { temperature: Number(a.temperature ?? 0.7) } })
        .catch((e) => { if (/not found/i.test(e.message)) throw new Error(`The model ${model} is not downloaded. Get it in Creator → AI Assistant → Models.`); throw e })
      const j = await r.json()
      return { text: String(j.response ?? '').trim(), model, ms: Math.round((j.total_duration ?? 0) / 1e6), tokens: j.eval_count ?? 0 }
    },

    /** Chat with streaming: each piece of text goes to the browser as it is written. */
    'ai.chat': async (a, _body, ctx) => {
      await needOllama()
      const model = String(a.model || 'qwen2.5:1.5b')
      const messages = (Array.isArray(a.messages) ? a.messages : []).slice(-30).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user', content: String(m.content ?? '').slice(0, 20000) }))
      const r = await ollama('/api/chat', { model, messages, stream: true })
      let text = ''; let buf = ''
      const dec = new TextDecoder()
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true })
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1)
          if (!line.trim()) continue
          const j = JSON.parse(line)
          if (j.message?.content) { text += j.message.content; ctx.event({ t: 'ai.delta', text: j.message.content }) }
        }
      }
      return { text, model }
    },

    'ai.pull': async (a, _body, ctx) => {
      const model = String(a.model ?? '')
      if (a.engine === 'transformers' || a.engine === 'kokoro') {
        if (a.engine === 'kokoro') { const k = await tryImport('kokoro-js'); if (!k) throw new Error('kokoro-js is not installed. In the companion folder run: npm install kokoro-js'); await k.KokoroTTS.from_pretrained(model, { dtype: 'q8', progress_callback: (p) => { if (p.status === 'progress' && p.total) ctx.progress(p.loaded / p.total, `Downloading ${p.file}`) } }); return { model } }
        const task = /whisper/i.test(model) ? 'automatic-speech-recognition' : 'background-removal'
        await pipe(task, model, (x, m) => ctx.progress(x, m))
        return { model }
      }
      if (!/^[\w.:/-]{1,100}$/.test(model)) throw new Error('Bad model name.')
      await needOllama()
      const r = await ollama('/api/pull', { model, stream: true })
      const dec = new TextDecoder(); let buf = ''; let last = ''
      for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true })
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
          const j = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1)
          if (j.error) throw new Error(j.error)
          last = j.status
          if (j.total) ctx.progress(j.completed / j.total, `${j.status} ${Math.round(j.completed / 1048576)} / ${Math.round(j.total / 1048576)} MB`)
        }
      }
      return { model, status: last }
    },

    'ai.remove': async (a) => {
      const model = String(a.model ?? '')
      if (a.engine === 'transformers' || a.engine === 'kokoro' || model.includes('/')) {
        if (!/^[\w.-]+\/[\w.-]+$/.test(model)) throw new Error('Bad model name.')
        const p = join(CACHE, ...model.split('/'))
        if (!p.startsWith(CACHE)) throw new Error('Bad model name.')
        rmSync(p, { recursive: true, force: true }); pipes.clear()
        return { removed: model }
      }
      await needOllama()
      await ollama('/api/delete', { model }).catch(async () => fetch(`${OLLAMA()}/api/delete`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }) }))
      return { removed: model }
    },

    /** Subtitles: audio → 16 kHz mono → Whisper with timestamps → cues + SRT. */
    'ai.transcribe': async (a, _body, ctx) => {
      const ff = ffmpegPath(config()); if (!ff) throw new Error('FFmpeg is needed for subtitles.')
      const dir = tmp()
      try {
        ctx.progress(0.02, 'Downloading media')
        const src = await download(String(a.mediaId), dir)
        const raw = join(dir, 'audio.f32')
        await new Promise((res, rej) => { const p = spawn(ff, ['-y', '-i', src, '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', raw]); p.on('exit', (c) => (c === 0 ? res() : rej(new Error('Could not read the sound from this file.')))); p.on('error', rej) })
        const buf = readFileSync(raw)
        const audio = new Float32Array(buf.buffer, buf.byteOffset, buf.length / 4)
        const model = String(a.model || 'onnx-community/whisper-base')
        const asr = await pipe('automatic-speech-recognition', model, (x, m) => ctx.progress(0.05 + x * 0.25, m))
        ctx.progress(0.35, `Transcribing ${Math.round(audio.length / 16000)}s of audio`)
        const out = await asr(audio, { return_timestamps: true, chunk_length_s: 30, stride_length_s: 5, language: a.language || null, task: a.translate ? 'translate' : 'transcribe' })
        // Long phrases are split so each subtitle stays short and readable.
        const cues = []
        for (const c of out.chunks ?? []) {
          const [s, e] = c.timestamp; const words = String(c.text).trim().split(/\s+/).filter(Boolean)
          const end = e ?? s + 2; const per = Math.max(1, Math.ceil(words.length / 7))
          for (let k = 0; k < per; k++) {
            const part = words.slice(Math.floor((k * words.length) / per), Math.floor(((k + 1) * words.length) / per))
            if (part.length) cues.push({ start: s + ((end - s) * k) / per, end: s + ((end - s) * (k + 1)) / per, text: part.join(' ') })
          }
        }
        const srt = cues.map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`).join('\n')
        return { text: String(out.text ?? '').trim(), cues, srt, model }
      } finally { rmSync(dir, { recursive: true, force: true }) }
    },

    'ai.tts': async (a, _body, ctx) => {
      const k = await tryImport('kokoro-js')
      if (!k) throw new Error('Text to speech is not installed. In the companion folder run: npm install kokoro-js')
      const text = String(a.text ?? '').slice(0, 5000)
      if (!text.trim()) throw new Error('Type some text.')
      ctx.progress(0.05, 'Loading voice model')
      const tts = await k.KokoroTTS.from_pretrained(String(a.model || 'onnx-community/Kokoro-82M-v1.0-ONNX'), { dtype: 'q8', progress_callback: (p) => { if (p.status === 'progress' && p.total) ctx.progress(0.05 + 0.3 * (p.loaded / p.total), 'Downloading voice') } })
      ctx.progress(0.4, 'Speaking')
      const voice = String(a.voice || 'af_heart')
      const audio = await tts.generate(text, { voice, speed: Math.min(2, Math.max(0.5, Number(a.speed) || 1)) })
      const dir = tmp()
      try {
        const file = join(dir, 'speech.wav'); writeFileSync(file, wav(audio.audio, audio.sampling_rate))
        const item = await upload(file, `${String(a.name || text.slice(0, 40)).replace(/[^\w\s-]/g, '').trim() || 'Speech'}.wav`, a.folderId ?? null, { duration: audio.audio.length / audio.sampling_rate, source: `kokoro:${voice}` })
        return { mediaId: item.id, name: item.name }
      } finally { rmSync(dir, { recursive: true, force: true }) }
    },

    'ai.rembg': async (a, _body, ctx) => {
      const dir = tmp()
      try {
        ctx.progress(0.05, 'Downloading image')
        const src = await download(String(a.mediaId), dir)
        const t = await transformers()
        const model = String(a.model || 'Xenova/modnet')
        const seg = await pipe('background-removal', model, (x, m) => ctx.progress(0.1 + x * 0.4, m))
        ctx.progress(0.6, 'Removing background')
        const img = await t.RawImage.read(src)
        const [out] = await seg(img)
        const png = await sharp(Buffer.from(out.data), { raw: { width: out.width, height: out.height, channels: out.channels } }).png().toBuffer()
        const file = join(dir, 'cutout.png'); writeFileSync(file, png)
        const item = await upload(file, `${String(a.name || 'image').replace(/\.[^.]+$/, '')} (no background).png`, a.folderId ?? null, { width: out.width, height: out.height, source: model })
        return { mediaId: item.id, name: item.name }
      } finally { rmSync(dir, { recursive: true, force: true }) }
    },

    /** Image generation through the user's own ComfyUI (txt2img with their checkpoint). */
    'ai.image': async (a, _body, ctx) => {
      const base = COMFY(config())
      try { await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(3000) }) } catch { throw new Error(`ComfyUI is not running at ${base}. Install it free from comfy.org, start it, then try again.`) }
      const w = Math.round(Math.min(2048, Math.max(256, Number(a.width) || 768)) / 8) * 8, h = Math.round(Math.min(2048, Math.max(256, Number(a.height) || 1024)) / 8) * 8
      const seed = Number.isFinite(Number(a.seed)) && a.seed !== '' ? Number(a.seed) : Math.floor(Math.random() * 2 ** 31)
      const ckpt = String(a.checkpoint ?? '')
      if (!ckpt) throw new Error('Choose a checkpoint (model) installed in ComfyUI.')
      const graph = {
        4: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: ckpt } },
        5: { class_type: 'EmptyLatentImage', inputs: { width: w, height: h, batch_size: 1 } },
        6: { class_type: 'CLIPTextEncode', inputs: { text: String(a.prompt ?? '').slice(0, 2000), clip: ['4', 1] } },
        7: { class_type: 'CLIPTextEncode', inputs: { text: String(a.negative ?? 'blurry, low quality, watermark, text').slice(0, 1000), clip: ['4', 1] } },
        3: { class_type: 'KSampler', inputs: { seed, steps: Math.min(80, Math.max(1, Number(a.steps) || 25)), cfg: Number(a.cfg) || 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1, model: ['4', 0], positive: ['6', 0], negative: ['7', 0], latent_image: ['5', 0] } },
        8: { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
        9: { class_type: 'SaveImage', inputs: { filename_prefix: 'desknoty', images: ['8', 0] } },
      }
      return comfyRun(base, graph, a, ctx, 'png', { width: w, height: h, seed })
    },

    /** Text-to-video through ComfyUI's built-in LTX-Video nodes (needs the LTX-Video model and a T5 text encoder). */
    'ai.video': async (a, _body, ctx) => {
      const base = COMFY(config())
      try { await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(3000) }) } catch { throw new Error(`ComfyUI is not running at ${base}.`) }
      const w = Math.round((Number(a.width) || 768) / 32) * 32, h = Math.round((Number(a.height) || 512) / 32) * 32
      const frames = Math.min(257, Math.max(9, Math.round(((Number(a.seconds) || 4) * 24) / 8) * 8 + 1))
      const graph = {
        1: { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: String(a.checkpoint || 'ltx-video-2b-v0.9.5.safetensors') } },
        2: { class_type: 'CLIPLoader', inputs: { clip_name: String(a.textEncoder || 't5xxl_fp16.safetensors'), type: 'ltxv' } },
        3: { class_type: 'CLIPTextEncode', inputs: { text: String(a.prompt ?? '').slice(0, 2000), clip: ['2', 0] } },
        4: { class_type: 'CLIPTextEncode', inputs: { text: 'low quality, worst quality, deformed, distorted', clip: ['2', 0] } },
        5: { class_type: 'LTXVConditioning', inputs: { positive: ['3', 0], negative: ['4', 0], frame_rate: 24 } },
        6: { class_type: 'EmptyLTXVLatentVideo', inputs: { width: w, height: h, length: frames, batch_size: 1 } },
        7: { class_type: 'LTXVScheduler', inputs: { steps: Math.min(60, Number(a.steps) || 30), max_shift: 2.05, base_shift: 0.95, stretch: true, terminal: 0.1, latent: ['6', 0] } },
        8: { class_type: 'KSamplerSelect', inputs: { sampler_name: 'euler' } },
        9: { class_type: 'RandomNoise', inputs: { noise_seed: Math.floor(Math.random() * 2 ** 31) } },
        10: { class_type: 'CFGGuider', inputs: { model: ['1', 0], positive: ['5', 0], negative: ['5', 1], cfg: 3 } },
        11: { class_type: 'SamplerCustomAdvanced', inputs: { noise: ['9', 0], guider: ['10', 0], sampler: ['8', 0], sigmas: ['7', 0], latent_image: ['6', 0] } },
        12: { class_type: 'VAEDecode', inputs: { samples: ['11', 0], vae: ['1', 2] } },
        13: { class_type: 'SaveWEBM', inputs: { images: ['12', 0], filename_prefix: 'desknoty', codec: 'vp9', fps: 24, crf: 32 } },
      }
      return comfyRun(base, graph, a, ctx, 'webm', { width: w, height: h, duration: (frames - 1) / 24 })
    },
  }

  async function comfyRun(base, graph, a, ctx, ext, meta) {
    const sub = await fetch(`${base}/prompt`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ prompt: graph, client_id: 'desknoty' }) })
    const sj = await sub.json().catch(() => ({}))
    if (!sub.ok) throw new Error(`ComfyUI refused the job: ${JSON.stringify(sj.error?.message ?? sj.node_errors ?? sj).slice(0, 300)}`)
    const id = sj.prompt_id
    ctx.progress(0.05, 'Queued in ComfyUI')
    for (let i = 0; i < 3600; i++) {
      await new Promise((r) => setTimeout(r, 2000))
      const h = await (await fetch(`${base}/history/${id}`)).json()
      const entry = h[id]
      if (!entry) { ctx.progress(Math.min(0.9, 0.05 + i / 300), 'Generating'); continue }
      if (entry.status?.status_str === 'error') throw new Error(`ComfyUI failed: ${JSON.stringify(entry.status.messages?.slice(-1) ?? '').slice(0, 300)}`)
      const files = Object.values(entry.outputs ?? {}).flatMap((o) => [...(o.images ?? []), ...(o.gifs ?? []), ...(o.videos ?? [])])
      if (!files.length) continue
      const f = files[0]
      const bytes = Buffer.from(await (await fetch(`${base}/view?filename=${encodeURIComponent(f.filename)}&subfolder=${encodeURIComponent(f.subfolder ?? '')}&type=${encodeURIComponent(f.type ?? 'output')}`)).arrayBuffer())
      const dir = tmp()
      try {
        const file = join(dir, `out.${f.filename.split('.').pop() || ext}`); writeFileSync(file, bytes)
        const item = await upload(file, `${String(a.prompt ?? 'AI').slice(0, 40).replace(/[^\w\s-]/g, '').trim() || 'AI'}.${f.filename.split('.').pop() || ext}`, a.folderId ?? null, { ...meta, source: 'comfyui' })
        return { mediaId: item.id, name: item.name, ...meta }
      } finally { rmSync(dir, { recursive: true, force: true }) }
    }
    throw new Error('ComfyUI took too long.')
  }
}
