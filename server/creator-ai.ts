/**
 * Creator AI tools. Everything runs on the customer's own computer through the
 * companion, with free local models: Ollama (text), Whisper via
 * transformers.js (speech to text / subtitles), Kokoro (text to speech),
 * RMBG via transformers.js (background removal) and ComfyUI (image and
 * video generation). No paid AI service is required or called.
 */
import { Router } from 'express'
import { can, cleanText, getSettings, limit } from './creator-core.ts'
import type { CReq } from './creator-core.ts'
import { hub, logActivity } from './creator.ts'
import { enqueueJob } from './creator-tasks.ts'

/** Model catalogue shown in the model manager. Sizes are download sizes. */
export const CATALOG = [
  { id: 'qwen2.5:0.5b', engine: 'ollama', task: 'text', name: 'Qwen 2.5 0.5B', sizeMB: 398, ramGB: 1, gpu: 'Not needed', license: 'Apache-2.0', note: 'Fastest; fine for hashtags and short captions.' },
  { id: 'qwen2.5:1.5b', engine: 'ollama', task: 'text', name: 'Qwen 2.5 1.5B', sizeMB: 986, ramGB: 2, gpu: 'Not needed', license: 'Apache-2.0', note: 'Recommended default on laptops.' },
  { id: 'llama3.2:3b', engine: 'ollama', task: 'text', name: 'Llama 3.2 3B', sizeMB: 2019, ramGB: 4, gpu: 'Optional', license: 'Llama 3.2 Community', note: 'Better scripts and ideas.' },
  { id: 'qwen2.5:7b', engine: 'ollama', task: 'text', name: 'Qwen 2.5 7B', sizeMB: 4683, ramGB: 8, gpu: 'Recommended (6 GB+)', license: 'Apache-2.0', note: 'Best quality on a desktop.' },
  { id: 'onnx-community/whisper-base', engine: 'transformers', task: 'speech-to-text', name: 'Whisper base', sizeMB: 150, ramGB: 1, gpu: 'Not needed', license: 'MIT', note: 'Subtitles in ~100 languages.' },
  { id: 'onnx-community/whisper-small', engine: 'transformers', task: 'speech-to-text', name: 'Whisper small', sizeMB: 480, ramGB: 2, gpu: 'Not needed', license: 'MIT', note: 'More accurate, slower.' },
  { id: 'onnx-community/Kokoro-82M-v1.0-ONNX', engine: 'kokoro', task: 'text-to-speech', name: 'Kokoro 82M', sizeMB: 330, ramGB: 1, gpu: 'Not needed', license: 'Apache-2.0', note: 'Natural English voices.' },
  { id: 'briaai/RMBG-1.4', engine: 'transformers', task: 'background-removal', name: 'RMBG 1.4', sizeMB: 176, ramGB: 1, gpu: 'Not needed', license: 'BRIA RMBG-1.4 (non-commercial use)', note: 'Check the licence before commercial use.' },
  { id: 'Xenova/modnet', engine: 'transformers', task: 'background-removal', name: 'MODNet (portraits)', sizeMB: 26, ramGB: 1, gpu: 'Not needed', license: 'Apache-2.0', note: 'Commercial use allowed; best for people.' },
  { id: 'comfyui:sd15', engine: 'comfyui', task: 'image', name: 'Stable Diffusion 1.5 (ComfyUI)', sizeMB: 2132, ramGB: 8, gpu: 'NVIDIA 4 GB+ strongly recommended', license: 'CreativeML OpenRAIL-M', note: 'Install ComfyUI and place the checkpoint in models/checkpoints.' },
  { id: 'comfyui:sdxl', engine: 'comfyui', task: 'image', name: 'SDXL 1.0 (ComfyUI)', sizeMB: 6938, ramGB: 16, gpu: 'NVIDIA 8 GB+', license: 'CreativeML OpenRAIL++-M', note: 'Higher quality images.' },
  { id: 'comfyui:ltxv', engine: 'comfyui', task: 'video', name: 'LTX-Video 2B (ComfyUI)', sizeMB: 9370, ramGB: 16, gpu: 'NVIDIA 12 GB+', license: 'LTX-Video Open Weights', note: 'Short text-to-video clips.' },
]

/** Prompt recipes for the creator tools; shared by the dashboard, automation and the API. */
export const TOOLS: Record<string, { label: string; system: string; build: (i: Record<string, string>) => string }> = {
  assistant: { label: 'Assistant', system: 'You are a helpful assistant for an independent creator who sells digital products. Be concise and practical.', build: (i) => i.prompt },
  ideas: { label: 'Content ideas', system: 'You suggest original, specific short-form video ideas. Reply as a numbered list.', build: (i) => `Give 10 content ideas about: ${i.topic}. Audience: ${i.audience || 'general'}. Platform: ${i.platform || 'TikTok'}.` },
  hooks: { label: 'Hooks', system: 'You write scroll-stopping but honest opening lines for short videos. No clickbait lies. Numbered list.', build: (i) => `Write 10 hooks (max 12 words each) for a video about: ${i.topic}.` },
  script: { label: 'Video script', system: 'You write short video scripts with timestamps, on-screen text and a call to action.', build: (i) => `Write a ${i.length || '30'}-second ${i.platform || 'TikTok'} script about: ${i.topic}. Tone: ${i.tone || 'friendly'}.` },
  caption: { label: 'Caption', system: 'You write short social captions. Plain text, no quotes around it.', build: (i) => `Write a ${i.platform || 'Instagram'} caption about: ${i.topic}. Tone: ${i.tone || 'friendly'}. Max ${i.max || '220'} characters. End with a call to action.` },
  hashtags: { label: 'Hashtags', system: 'You suggest relevant hashtags. Reply with hashtags only, separated by spaces.', build: (i) => `Suggest ${i.count || '15'} hashtags for ${i.platform || 'TikTok'} about: ${i.topic}. Mix broad and niche.` },
  product: { label: 'Product marketing', system: 'You are a marketing assistant for digital products (templates, e-books, presets, courses). Honest claims only.', build: (i) => `Product: ${i.product}\nPrice: ${i.price || 'n/a'}\nAudience: ${i.audience || 'general'}\nWrite: 1) a one-line pitch, 2) three benefit bullets, 3) a short product description, 4) three social captions, 5) an email subject line.` },
  thumbnail: { label: 'Thumbnail text', system: 'You write very short, bold thumbnail text (2-5 words). Reply with 5 options, one per line.', build: (i) => `Video topic: ${i.topic}` },
}

export function aiRouter() {
  const r = Router()
  r.get('/catalog', can('media.view'), (_req, res) => res.json({ models: CATALOG, tools: Object.fromEntries(Object.entries(TOOLS).map(([k, v]) => [k, v.label])) }))

  r.get('/status', can('media.view'), async (req: CReq, res) => {
    try {
      const { data, computerId } = await hub.ask(req.creatorUser!, 'ai.status', {}, { computerId: (req.query.computerId as string) || null, timeoutMs: 15_000 })
      res.json({ ...(data as object), computerId })
    } catch (e) { res.status(503).json({ error: (e as Error).message }) }
  })

  /** One-shot text generation (used by tools, automation and the API). */
  r.post('/generate', can('media.edit'), limit('ai-generate', 30), async (req: CReq, res) => {
    const tool = TOOLS[String(req.body?.tool ?? 'assistant')]
    if (!tool) return void res.status(400).json({ error: 'Unknown tool.' })
    const inputs: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.body?.inputs ?? { prompt: req.body?.prompt })) if (typeof v === 'string' || typeof v === 'number') inputs[k] = String(v).slice(0, 4000)
    const prompt = tool.build(inputs)
    if (!prompt?.trim() || prompt.includes('undefined')) return void res.status(400).json({ error: 'Fill in the fields first.' })
    const model = cleanText(req.body?.model, 80) ?? (await getSettings(req.creatorUser!)).ollamaModel
    try {
      const { data } = await hub.ask(req.creatorUser!, 'ai.generate', { prompt, system: tool.system, model }, { computerId: req.body?.computerId || null, timeoutMs: 300_000 })
      await logActivity(req.creatorUser!, 'ai.generate', tool.label, model)
      res.json(data)
    } catch (e) { res.status(503).json({ error: (e as Error).message }) }
  })

  /** Long AI work becomes a task (progress, retries, history): subtitles, speech, images, video, background removal, model downloads. */
  const JOBS: Record<string, string> = { 'ai.transcribe': 'Subtitles', 'ai.tts': 'Text to speech', 'ai.image': 'Image generation', 'ai.video': 'Video generation', 'ai.rembg': 'Background removal', 'ai.pull': 'Model download' }
  r.post('/jobs', can('media.edit'), async (req: CReq, res) => {
    const op = String(req.body?.op ?? '')
    if (!JOBS[op]) return void res.status(400).json({ error: 'Unknown AI job.' })
    const args = req.body?.args && typeof req.body.args === 'object' ? req.body.args : {}
    const json = JSON.stringify(args)
    if (json.length > 20_000) return void res.status(400).json({ error: 'Too much input.' })
    const what = String(args.model ?? args.prompt ?? args.name ?? '').slice(0, 60)
    const id = await enqueueJob(req.creatorUser!, { title: `${JOBS[op]}${what ? `: ${what}` : ''}`, op, args, heavy: op !== 'ai.pull', computerId: req.body?.computerId || null, createdBy: req.cw!.actor, maxAttempts: op === 'ai.pull' ? 3 : 2 })
    res.status(202).json({ taskId: id })
  })

  r.post('/models/remove', can('settings.manage'), async (req: CReq, res) => {
    const model = cleanText(req.body?.model, 120)
    if (!model) return void res.status(400).json({ error: 'Which model?' })
    try {
      const { data } = await hub.ask(req.creatorUser!, 'ai.remove', { model, engine: req.body?.engine }, { computerId: req.body?.computerId || null, timeoutMs: 60_000 })
      await logActivity(req.creatorUser!, 'ai.model.remove', model)
      res.json(data)
    } catch (e) { res.status(503).json({ error: (e as Error).message }) }
  })
  return r
}
