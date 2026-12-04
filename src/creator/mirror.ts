/**
 * Plays the fast phone mirror in the browser: H.264 video through WebCodecs
 * onto a canvas, and Opus sound through WebCodecs + Web Audio.
 * Every frame is the phone's real screen, encoded on the phone by scrcpy.
 */
import type { MirrorPacket } from './api'

export const mirrorSupported = () => typeof window !== 'undefined' && 'VideoDecoder' in window && 'EncodedVideoChunk' in window

const hex = (n: number) => n.toString(16).padStart(2, '0')
/** avc1.PPCCLL from the SPS inside an Annex B config packet. */
function codecOf(cfg: Uint8Array) {
  for (let i = 0; i + 4 < cfg.length; i++) {
    if (cfg[i] === 0 && cfg[i + 1] === 0 && cfg[i + 2] === 1 && (cfg[i + 3] & 0x1f) === 7) return `avc1.${hex(cfg[i + 4])}${hex(cfg[i + 5])}${hex(cfg[i + 6])}`
  }
  return 'avc1.42e01f'
}
const join = (a: Uint8Array, b: Uint8Array) => { const o = new Uint8Array(a.length + b.length); o.set(a); o.set(b, a.length); return o }

export class MirrorPlayer {
  private dec: VideoDecoder | null = null
  private config: Uint8Array | null = null
  private needKey = true
  private frames = 0
  private since = performance.now()
  fps = 0
  width = 0
  height = 0
  onSize?: (w: number, h: number) => void
  private audio: { ctx: AudioContext; dec: AudioDecoder; at: number; gain: GainNode } | null = null
  private volume = 1
  muted = true

  private canvas: HTMLCanvasElement
  constructor(canvas: HTMLCanvasElement) { this.canvas = canvas }

  push(p: MirrorPacket) {
    if (p.kind === 'config') {
      this.config = p.bytes; this.needKey = true
      if (p.w && p.h && (p.w !== this.width || p.h !== this.height)) { this.width = p.w; this.height = p.h; this.canvas.width = p.w; this.canvas.height = p.h; this.onSize?.(p.w, p.h) }
      this.reset(codecOf(p.bytes))
      return
    }
    if (p.kind === 'key' || p.kind === 'delta') return this.video(p)
    if (p.kind === 'audio.config') return this.audioConfig(p.bytes)
    if (p.kind === 'audio') return this.audioPacket(p)
  }

  private reset(codec: string) {
    try { this.dec?.close() } catch { /* closed */ }
    const ctx = this.canvas.getContext('2d')
    this.dec = new VideoDecoder({
      output: (frame) => {
        if (frame.displayWidth !== this.canvas.width || frame.displayHeight !== this.canvas.height) { this.canvas.width = frame.displayWidth; this.canvas.height = frame.displayHeight }
        ctx?.drawImage(frame, 0, 0); frame.close()
        this.frames++; const t = performance.now(); if (t - this.since > 1000) { this.fps = Math.round((this.frames * 1000) / (t - this.since)); this.frames = 0; this.since = t }
      },
      error: () => { this.needKey = true; if (this.config) setTimeout(() => this.config && this.reset(codecOf(this.config)), 0) },
    })
    this.dec.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'no-preference' })
  }

  private video(p: MirrorPacket) {
    if (!this.dec || this.dec.state !== 'configured' || !this.config) return
    if (this.needKey && p.kind !== 'key') return
    // Drop late frames rather than building up delay.
    if (this.dec.decodeQueueSize > 6 && p.kind !== 'key') { this.needKey = true; return }
    const data = p.kind === 'key' ? join(this.config, p.bytes) : p.bytes
    this.dec.decode(new EncodedVideoChunk({ type: p.kind === 'key' ? 'key' : 'delta', timestamp: p.pts ?? 0, data }))
    if (p.kind === 'key') this.needKey = false
  }

  private audioConfig(desc: Uint8Array) {
    if (!('AudioDecoder' in window)) return
    try { this.audio?.dec.close() } catch { /* closed */ }
    const ctx = this.audio?.ctx ?? new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' })
    const gain = this.audio?.gain ?? Object.assign(ctx.createGain(), {}); gain.gain.value = this.volume
    if (!this.audio) gain.connect(ctx.destination)
    const a = { ctx, at: 0, gain, dec: null as unknown as AudioDecoder }
    a.dec = new AudioDecoder({
      output: (data) => {
        if (!this.muted) {
          const buf = ctx.createBuffer(data.numberOfChannels, data.numberOfFrames, data.sampleRate)
          for (let c = 0; c < data.numberOfChannels; c++) data.copyTo(buf.getChannelData(c), { planeIndex: c, format: 'f32-planar' })
          const src = ctx.createBufferSource(); src.buffer = buf; src.connect(gain)
          const now = ctx.currentTime
          if (a.at < now || a.at > now + 0.5) a.at = now + 0.08 // keep about 80 ms of sound buffered
          src.start(a.at); a.at += buf.duration
        }
        data.close()
      },
      error: () => { /* skip the bad packet */ },
    })
    a.dec.configure({ codec: 'opus', sampleRate: 48000, numberOfChannels: 2, description: desc })
    this.audio = a
  }
  private audioPacket(p: MirrorPacket) {
    if (!this.audio || this.audio.dec.state !== 'configured') return
    this.audio.dec.decode(new EncodedAudioChunk({ type: 'key', timestamp: p.pts ?? 0, data: p.bytes }))
  }
  /** Browser-side volume, 0..1 (the phone's own volume keys are separate). */
  setVolume(v: number) { this.volume = Math.max(0, Math.min(1, v)); if (this.audio) this.audio.gain.gain.value = this.volume }
  setMuted(m: boolean) { this.muted = m; if (!m) void this.audio?.ctx.resume() }
  /** True once Opus sound has started arriving. */
  get hasAudio() { return Boolean(this.audio) }

  close() {
    try { this.dec?.close() } catch { /* closed */ }
    try { this.audio?.dec.close(); void this.audio?.ctx.close() } catch { /* closed */ }
  }
}
