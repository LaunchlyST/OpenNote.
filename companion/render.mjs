/**
 * Video editor renderer: turns a Creator video project into one FFmpeg run.
 *
 * Project model (the editor in the dashboard writes the same shape):
 *   { width, height, fps, background, tracks: [{ kind: 'video'|'overlay'|'audio'|'text', muted, hidden, volume, clips: [...] }], subtitles }
 * Track 0 (kind 'video') is the main, back-to-back sequence with transitions.
 * Overlay tracks are placed on top, audio tracks are mixed in, text tracks are
 * drawn last, then subtitles (styled ASS) are burned in when asked.
 */
import { writeFileSync } from 'node:fs'

const r3 = (n) => Math.round(n * 1000) / 1000
const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d)
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, num(v, lo)))
/** A file path as a filter option value (Windows drive colons and specials escaped for both parsing levels). */
const fpath = (p) => String(p).replace(/\\/g, '/').replace(/([:,'\[\];\\])/g, '\\\\$1')
/** Commas inside filter options must be escaped at the graph level. */
const ex = (e) => String(e).replace(/,/g, '\\,')
const color = (c, a = 1) => { const m = /^#?([0-9a-f]{6})$/i.exec(String(c ?? '')); return `0x${m ? m[1] : 'ffffff'}@${r3(clamp(a, 0, 1))}` }

/** Seconds a clip occupies on the timeline. */
export function clipLength(c) {
  if (c.kind === 'image' || c.kind === 'text' || c.kind === 'color') return Math.max(0.1, num(c.duration, 3))
  return Math.max(0.05, (num(c.out) - num(c.in)) / clamp(c.speed ?? 1, 0.1, 16))
}

/** atempo only takes 0.5–2 per stage: chain stages for other speeds. */
function atempo(speed) {
  const out = []; let s = speed
  while (s > 2) { out.push('atempo=2'); s /= 2 }
  while (s < 0.5) { out.push('atempo=0.5'); s /= 0.5 }
  out.push(`atempo=${r3(s)}`)
  return out.join(',')
}

/** CSS-like adjustments → FFmpeg (the dashboard preview uses the same numbers with canvas filters). */
function look(f = {}) {
  const parts = []
  const b = clamp(f.brightness ?? 0, -1, 1), c = clamp(f.contrast ?? 0, -1, 1), s = clamp(f.saturation ?? 0, -1, 1)
  if (b || c || s) parts.push(`eq=brightness=${r3(b * 0.35)}:contrast=${r3(1 + c)}:saturation=${r3(Math.max(0, 1 + s))}`)
  if (num(f.hue)) parts.push(`hue=h=${r3(num(f.hue))}`)
  if (num(f.temperature)) parts.push(`colortemperature=temperature=${Math.round(6500 + clamp(f.temperature, -1, 1) * 3500)}`)
  if (f.grayscale) parts.push('hue=s=0')
  if (f.sepia) parts.push('colorchannelmixer=.393:.769:.189:0:.349:.686:.168:0:.272:.534:.131')
  if (num(f.blur) > 0) parts.push(`gblur=sigma=${r3(clamp(f.blur, 0, 40))}`)
  if (f.vignette) parts.push('vignette=PI/4')
  if (num(f.sharpen) > 0) parts.push(`unsharp=5:5:${r3(clamp(f.sharpen, 0, 2))}`)
  return parts
}

/** Piecewise-linear keyframes → an FFmpeg expression of t (seconds since the clip started on the timeline). */
function kfExpr(frames, fallback, start) {
  const k = (frames ?? []).filter((f) => Number.isFinite(f.t) && Number.isFinite(f.v)).sort((a, b) => a.t - b.t)
  if (!k.length) return String(r3(fallback))
  if (k.length === 1) return String(r3(k[0].v))
  let e = String(r3(k[k.length - 1].v))
  for (let i = k.length - 2; i >= 0; i--) {
    const a = k[i], b = k[i + 1], ta = r3(a.t + start), tb = r3(b.t + start)
    e = `if(lt(t,${tb}),${r3(a.v)}+(${r3(b.v - a.v)})*(t-${ta})/${r3(Math.max(0.001, tb - ta))},${e})`
  }
  return `if(lt(t,${r3(k[0].t + start)}),${r3(k[0].v)},${e})`
}

function assTime(s) { const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60; return `${h}:${String(m).padStart(2, '0')}:${sec.toFixed(2).padStart(5, '0')}` }
function assColor(hex, alpha = 0) { const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex ?? '#ffffff')) ?? [0, 'ff', 'ff', 'ff']; return `&H${Math.round(alpha * 255).toString(16).padStart(2, '0')}${m[3]}${m[2]}${m[1]}`.toUpperCase() }
export function toAss(sub, W, H) {
  const st = sub.style ?? {}
  const size = Math.round(H * clamp(st.size ?? 0.045, 0.02, 0.15))
  const align = st.position === 'top' ? 8 : st.position === 'middle' ? 5 : 2
  const box = st.background ? 3 : 1
  const lines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 0', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Default,${st.font ?? 'Arial'},${size},${assColor(st.color ?? '#ffffff')},&H000000FF,${assColor(st.outline ?? '#000000')},${assColor(st.background ?? '#000000', st.background ? 0.35 : 0)},${st.bold === false ? 0 : -1},0,0,0,100,100,0,0,${box},${box === 3 ? 8 : Math.max(1, Math.round(size / 14))},0,${align},${Math.round(W * 0.06)},${Math.round(W * 0.06)},${Math.round(H * (st.margin ?? 0.08))},1`,
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ]
  for (const c of sub.cues ?? []) {
    const text = String(c.text ?? '').replace(/[{}]/g, '').replace(/\r?\n/g, '\\N')
    lines.push(`Dialogue: 0,${assTime(Math.max(0, num(c.start)))},${assTime(Math.max(num(c.start) + 0.05, num(c.end)))},Default,,0,0,0,,${st.uppercase ? text.toUpperCase() : text}`)
  }
  return lines.join('\n')
}

/**
 * Builds FFmpeg arguments.
 * @param project the video project
 * @param src map mediaId -> { path, hasAudio, width, height, duration }
 * @param out output file path; `assPath` where subtitles are written
 */
export function buildRender(project, src, out, { assPath, fontFile, quality = 'high', preview = false } = {}) {
  const W = Math.round(clamp(project.width, 64, 4096) / 2) * 2, H = Math.round(clamp(project.height, 64, 4096) / 2) * 2
  const fps = clamp(project.fps ?? 30, 10, 60)
  const args = ['-y', '-hide_banner', '-nostdin']
  const graph = []
  const audio = []
  let input = 0
  const addInput = (path, opts = []) => { args.push(...opts, '-i', path); return input++ }
  const tracks = (project.tracks ?? []).filter((t) => !t.hidden)
  const main = tracks.find((t) => t.kind === 'video') ?? { clips: [] }
  const fit = (c, w = W, h = H) => c.fit === 'contain'
    ? `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=${color(project.background ?? '#000000')}`
    : `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`

  /* ---- main sequence ---- */
  const seq = [...main.clips].sort((a, b) => num(a.start) - num(b.start))
  if (!seq.length) throw new Error('Add at least one clip to the main video track.')
  let cursor = 0; let prev = null; let total = 0
  const items = []
  for (const c of seq) {
    const len = clipLength(c)
    const st = Math.max(num(c.start), cursor)
    if (st - cursor > 0.04) items.push({ kind: 'color', duration: st - cursor, start: cursor })
    items.push({ ...c, start: st, len })
    cursor = st + len - (c.transition?.type && c.transition.type !== 'none' ? 0 : 0)
  }
  items.forEach((it, i) => {
    const label = `m${i}`
    const len = it.len ?? clipLength(it)
    if (it.kind === 'color') { graph.push(`color=c=${color(project.background ?? '#000000')}:s=${W}x${H}:r=${fps}:d=${r3(len)},format=yuv420p,settb=AVTB[${label}]`); it.len = len; return }
    const s = src[it.mediaId]; if (!s) throw new Error(`A clip's media is missing (${it.mediaId}).`)
    const speed = clamp(it.speed ?? 1, 0.1, 16)
    const chain = []
    if (it.kind === 'image') { const n = addInput(s.path, ['-loop', '1', '-t', String(r3(len)), '-framerate', String(fps)]); chain.push(`[${n}:v]`) }
    else { const n = addInput(s.path, ['-ss', String(r3(num(it.in))), '-t', String(r3(num(it.out) - num(it.in)))]); chain.push(`[${n}:v]`); it._n = n }
    const f = []
    if (it.crop && (it.crop.w < 1 || it.crop.h < 1)) f.push(`crop=iw*${r3(clamp(it.crop.w, 0.05, 1))}:ih*${r3(clamp(it.crop.h, 0.05, 1))}:iw*${r3(clamp(it.crop.x, 0, 0.95))}:ih*${r3(clamp(it.crop.y, 0, 0.95))}`)
    if (it.reverse && it.kind !== 'image') f.push('reverse')
    if (speed !== 1 && it.kind !== 'image') f.push(`setpts=PTS/${r3(speed)}`)
    if (it.rotate) f.push(it.rotate === 90 ? 'transpose=1' : it.rotate === 180 ? 'hflip,vflip' : it.rotate === 270 ? 'transpose=2' : 'null')
    if (it.flip) f.push('hflip')
    f.push(fit(it), ...look(it.filters), `fps=${fps}`, 'format=yuv420p', 'setsar=1', 'settb=AVTB')
    if (num(it.fadeIn) > 0) f.push(`fade=t=in:st=0:d=${r3(it.fadeIn)}`)
    if (num(it.fadeOut) > 0) f.push(`fade=t=out:st=${r3(Math.max(0, len - it.fadeOut))}:d=${r3(it.fadeOut)}`)
    f.push(`trim=duration=${r3(len)}`, 'setpts=PTS-STARTPTS')
    graph.push(`${chain[0]}${f.join(',')}[${label}]`)
    it.len = len
    // Clip sound (main track): trimmed, sped up, faded, delayed to its place.
    if (!main.muted && !it.muted && s.hasAudio && it.kind !== 'image') {
      const a = [`[${it._n}:a]`]
      const af = []
      if (it.reverse) af.push('areverse')
      if (speed !== 1) af.push(atempo(speed))
      af.push(`volume=${r3(clamp(it.volume ?? 1, 0, 4) * clamp(main.volume ?? 1, 0, 4))}`)
      if (num(it.audioFadeIn) > 0) af.push(`afade=t=in:st=0:d=${r3(it.audioFadeIn)}`)
      if (num(it.audioFadeOut) > 0) af.push(`afade=t=out:st=${r3(Math.max(0, len - it.audioFadeOut))}:d=${r3(it.audioFadeOut)}`)
      af.push(`atrim=duration=${r3(len)}`, 'asetpts=PTS-STARTPTS', 'aresample=48000', 'aformat=channel_layouts=stereo')
      it._a = `ma${i}`
      graph.push(`${a[0]}${af.join(',')}[${it._a}]`)
    }
  })
  // Join with transitions (xfade overlaps the end of one clip with the start of the next).
  let cur = 'm0'; let length = items[0].len; const starts = [0]
  for (let i = 1; i < items.length; i++) {
    const t = items[i - 1].transition
    const d = t && t.type && t.type !== 'none' ? clamp(t.duration ?? 0.5, 0.1, Math.min(items[i - 1].len, items[i].len) - 0.05) : 0
    const label = `x${i}`
    if (d > 0) { graph.push(`[${cur}][m${i}]xfade=transition=${/^[a-z]+$/.test(t.type) ? t.type : 'fade'}:duration=${r3(d)}:offset=${r3(length - d)}[${label}]`); starts.push(length - d); length += items[i].len - d }
    else { graph.push(`[${cur}][m${i}]concat=n=2:v=1:a=0[${label}]`); starts.push(length); length += items[i].len }
    cur = label
  }
  total = length
  items.forEach((it, i) => { if (it._a) audio.push(`[${it._a}]adelay=${Math.round(starts[i] * 1000)}:all=1[mad${i}]`) })
  let v = cur

  /* ---- overlays (picture-in-picture, logos, images) ---- */
  tracks.filter((t) => t.kind === 'overlay').forEach((t, ti) => {
    for (const [ci, c] of t.clips.entries()) {
      const s = src[c.mediaId]; if (!s) continue
      const len = clipLength(c); const st = Math.max(0, num(c.start))
      const n = c.kind === 'image' ? addInput(s.path, ['-loop', '1', '-t', String(r3(len)), '-framerate', String(fps)]) : addInput(s.path, ['-ss', String(r3(num(c.in))), '-t', String(r3(num(c.out) - num(c.in)))])
      const w = Math.round(W * clamp(c.scale ?? 0.4, 0.02, 4) / 2) * 2
      const f = [`scale=${w}:-2`, ...look(c.filters), 'format=yuva420p']
      if (c.speed && c.speed !== 1 && c.kind !== 'image') f.push(`setpts=PTS/${r3(c.speed)}`)
      if (num(c.opacity, 1) < 1) f.push(`colorchannelmixer=aa=${r3(clamp(c.opacity, 0, 1))}`)
      if (num(c.rotation)) f.push(`rotate=${r3(num(c.rotation) * Math.PI / 180)}:c=none:ow=rotw(iw):oh=roth(ih)`)
      if (num(c.fadeIn) > 0) f.push(`fade=t=in:st=0:d=${r3(c.fadeIn)}:alpha=1`)
      if (num(c.fadeOut) > 0) f.push(`fade=t=out:st=${r3(Math.max(0, len - c.fadeOut))}:d=${r3(c.fadeOut)}:alpha=1`)
      f.push(`trim=duration=${r3(len)}`, `setpts=PTS-STARTPTS+${r3(st)}/TB`)
      const lbl = `o${ti}_${ci}`
      graph.push(`[${n}:v]${f.join(',')}[${lbl}]`)
      const kx = kfExpr(c.keyframes?.x, num(c.x, 0.5), st), ky = kfExpr(c.keyframes?.y, num(c.y, 0.5), st)
      graph.push(`[${v}][${lbl}]overlay=x=${ex(`(${kx})*W-w/2`)}:y=${ex(`(${ky})*H-h/2`)}:enable=${ex(`between(t,${r3(st)},${r3(st + len)})`)}:eof_action=pass[ov${ti}_${ci}]`)
      v = `ov${ti}_${ci}`
      if (!t.muted && s.hasAudio && c.kind !== 'image' && !c.muted) {
        graph.push(`[${n}:a]${c.speed && c.speed !== 1 ? `${atempo(c.speed)},` : ''}volume=${r3(clamp(c.volume ?? 1, 0, 4))},atrim=duration=${r3(len)},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,adelay=${Math.round(st * 1000)}:all=1[oa${ti}_${ci}]`)
        audio.push(null); audio[audio.length - 1] = `__ref:oa${ti}_${ci}`
      }
    }
  })

  /* ---- audio tracks (music, voice-over) ---- */
  tracks.filter((t) => t.kind === 'audio' && !t.muted).forEach((t, ti) => {
    for (const [ci, c] of t.clips.entries()) {
      const s = src[c.mediaId]; if (!s) continue
      const len = clipLength(c); const st = Math.max(0, num(c.start))
      const n = addInput(s.path, ['-ss', String(r3(num(c.in))), '-t', String(r3(num(c.out) - num(c.in)))])
      const af = []
      if (c.speed && c.speed !== 1) af.push(atempo(clamp(c.speed, 0.1, 16)))
      af.push(`volume=${r3(clamp(c.volume ?? 1, 0, 4) * clamp(t.volume ?? 1, 0, 4))}`)
      if (num(c.fadeIn) > 0) af.push(`afade=t=in:st=0:d=${r3(c.fadeIn)}`)
      if (num(c.fadeOut) > 0) af.push(`afade=t=out:st=${r3(Math.max(0, len - c.fadeOut))}:d=${r3(c.fadeOut)}`)
      af.push(`atrim=duration=${r3(len)}`, 'asetpts=PTS-STARTPTS', 'aresample=48000', 'aformat=channel_layouts=stereo', `adelay=${Math.round(st * 1000)}:all=1`)
      graph.push(`[${n}:a]${af.join(',')}[aa${ti}_${ci}]`)
      audio.push(`__ref:aa${ti}_${ci}`)
    }
  })

  /* ---- text (animated titles) ---- */
  const font = fontFile ? `fontfile=${fpath(fontFile)}` : 'font=Sans'
  const textDir = (assPath ?? out).replace(/[\\/][^\\/]*$/, '')
  tracks.filter((t) => t.kind === 'text').forEach((t, ti) => {
    for (const [ci, c] of t.clips.entries()) {
      const st = Math.max(0, num(c.start)); const len = Math.max(0.1, num(c.duration, 3)); const en = st + len
      const size = Math.round(H * clamp(c.size ?? 0.06, 0.01, 0.4))
      const a = c.animation ?? 'fade'
      const d = r3(Math.min(0.4, len / 3))
      const x = `(${r3(num(c.x, 0.5))})*w-text_w/2`
      let y = `(${r3(num(c.y, 0.5))})*h-text_h/2`
      let alpha = '1'
      if (a === 'fade' || a === 'slide-up' || a === 'pop') alpha = `if(lt(t,${r3(st + d)}),(t-${r3(st)})/${d},if(gt(t,${r3(en - d)}),(${r3(en)}-t)/${d},1))`
      if (a === 'slide-up') y = `${y}+${Math.round(H * 0.05)}*max(0,1-(t-${r3(st)})/${d})`
      const lines = String(c.text ?? '').split('\n')
      const step = a === 'typewriter' ? lines.join(' ').split(' ') : null
      const draws = step
        ? step.map((_w, k) => ({ text: step.slice(0, k + 1).join(' '), from: st + (len * 0.6 * k) / step.length, to: k === step.length - 1 ? en : st + (len * 0.6 * (k + 1)) / step.length }))
        : [{ text: lines.join('\n'), from: st, to: en }]
      for (const [k, dr] of draws.entries()) {
        // Text goes through a file so no character in it can break the filter graph.
        const tf = `${textDir}/t${ti}_${ci}_${k}.txt`
        writeFileSync(tf, dr.text)
        const opts = [font, `textfile=${fpath(tf)}`, 'expansion=none', `fontsize=${size}`, `fontcolor=${color(c.color ?? '#ffffff')}`, `x=${ex(x)}`, `y=${ex(y)}`, `alpha=${ex(alpha)}`, `enable=${ex(`between(t,${r3(dr.from)},${r3(dr.to)})`)}`, 'line_spacing=8']
        if (c.background) opts.push('box=1', `boxcolor=${color(c.background, c.backgroundOpacity ?? 0.6)}`, `boxborderw=${Math.round(size * 0.35)}`)
        if (c.stroke) opts.push(`borderw=${Math.max(1, Math.round(size / 16))}`, `bordercolor=${color(c.stroke)}`)
        if (c.shadow) opts.push('shadowx=2', 'shadowy=2', 'shadowcolor=0x000000@0.6')
        graph.push(`[${v}]drawtext=${opts.join(':')}[t${ti}_${ci}_${k}]`)
        v = `t${ti}_${ci}_${k}`
      }
    }
  })

  /* ---- subtitles ---- */
  if (project.subtitles?.burn && project.subtitles.cues?.length && assPath) {
    writeFileSync(assPath, toAss(project.subtitles, W, H))
    graph.push(`[${v}]subtitles=filename=${fpath(assPath)}[subs]`)
    v = 'subs'
  }
  graph.push(`[${v}]format=yuv420p[vout]`)

  /* ---- audio mix ---- */
  const refs = []
  audio.forEach((a) => { if (!a) return; if (a.startsWith('__ref:')) refs.push(a.slice(6)); else { graph.push(a); refs.push(a.match(/\[(\w+)\]$/)[1]) } })
  if (refs.length) graph.push(`${refs.map((x) => `[${x}]`).join('')}amix=inputs=${refs.length}:normalize=0:dropout_transition=0,alimiter=limit=0.95,atrim=duration=${r3(total)}[aout]`)
  else graph.push(`anullsrc=r=48000:cl=stereo,atrim=duration=${r3(total)}[aout]`)

  const crf = preview ? 30 : quality === 'max' ? 18 : quality === 'small' ? 26 : 21
  args.push('-filter_complex', graph.join(';'), '-map', '[vout]', '-map', '[aout]',
    '-c:v', 'libx264', '-preset', preview ? 'ultrafast' : W * H > 2_100_000 ? 'fast' : 'medium', '-crf', String(crf), '-pix_fmt', 'yuv420p', '-r', String(fps),
    '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', '-t', String(r3(total)), '-progress', 'pipe:1', '-stats_period', '0.5', out)
  return { args, duration: total, width: W, height: H }
}
