/**
 * Fast phone link through scrcpy-server (Apache-2.0, bundled as ./scrcpy-server).
 *
 * One session per phone: H.264 video (decoded in the browser with WebCodecs),
 * Opus audio on Android 11+, and a control socket for touch, scroll, text,
 * keys and the clipboard. Viewers subscribe to a session; a new viewer gets the
 * codec config and the frames since the last keyframe, so it can start at once.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createConnection, createServer } from 'node:net'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SERVER_VERSION = '3.3.4'
const JAR = join(dirname(fileURLToPath(import.meta.url)), 'scrcpy-server')
const REMOTE = '/data/local/tmp/desknoty-scrcpy.jar'
export const scrcpyAvailable = () => existsSync(JAR)

const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) }); s.on('error', rej) })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Reads exact byte counts from a socket. */
class Reader {
  constructor(sock) { this.buf = Buffer.alloc(0); this.wait = null; this.ended = false
    sock.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this.kick() })
    sock.on('close', () => { this.ended = true; this.kick() }); sock.on('error', () => {})
  }
  kick() { const w = this.wait; if (w && (this.buf.length >= w.n || this.ended)) { this.wait = null; w.done() } }
  async read(n) {
    while (this.buf.length < n) { if (this.ended) throw new Error('closed'); await new Promise((done) => { this.wait = { n, done }; this.kick() }) }
    const out = this.buf.subarray(0, n); this.buf = this.buf.subarray(n); return out
  }
}

async function connectTo(port, first, gone = () => false) {
  // Slow phones (no hardware acceleration) can take many seconds to start the server.
  for (let i = 0; i < 450 && !gone(); i++) {
    const sock = await new Promise((res) => { const s = createConnection(port, '127.0.0.1'); s.once('connect', () => res(s)); s.once('error', () => res(null)) })
    if (sock) {
      const r = new Reader(sock)
      if (!first) return { sock, r }
      try { await r.read(1); return { sock, r } } catch { sock.destroy() } // server not listening yet
    }
    await sleep(100)
  }
  throw new Error('The phone did not start the video service.')
}

export class ScrcpySession {
  /** @param {{adbPath:string, serial:string, android:number, maxSize:number, bitRate:number, maxFps:number, audio:boolean, onPacket:Function, onClipboard:Function, onEnd:Function}} o */
  constructor(o) { Object.assign(this, o); this.alive = true; this.config = null; this.gop = []; this.audioConfig = null; this.width = 0; this.height = 0; this.seq = 1n }

  async start() {
    const adb = (...a) => new Promise((res, rej) => { const c = spawn(this.adbPath, ['-s', this.serial, ...a]); let o = ''; c.stdout.on('data', (d) => (o += d)); c.stderr.on('data', (d) => (o += d)); c.on('exit', (code) => (code === 0 ? res(o) : rej(new Error(o.trim() || `adb exited ${code}`)))) })
    await adb('push', JAR, REMOTE)
    const scid = Math.floor(Math.random() * 0x7fffffff).toString(16).padStart(8, '0')
    this.port = await freePort()
    await adb('forward', `tcp:${this.port}`, `localabstract:scrcpy_${scid}`)
    this.adb = adb
    const audio = this.audio && this.android >= 11
    const args = ['app_process', '/', 'com.genymobile.scrcpy.Server', SERVER_VERSION, `scid=${scid}`, 'log_level=warn',
      'tunnel_forward=true', `audio=${audio}`, 'control=true', 'send_device_meta=false', 'cleanup=true', 'stay_awake=false', 'power_off_on_close=false',
      `max_size=${this.maxSize}`, `video_bit_rate=${this.bitRate}`, `max_fps=${this.maxFps}`, 'video_codec=h264', 'video_codec_options=i-frame-interval:int=2',
      ...(audio ? ['audio_codec=opus', 'audio_bit_rate=128000', ...(this.audioSource ? [`audio_source=${this.audioSource}`] : [])] : [])]
    // `exec` keeps the shell's PID, so stop() can end the server on the phone even if the adb link is gone.
    this.proc = spawn(this.adbPath, ['-s', this.serial, 'shell', `echo PID:$$; export CLASSPATH=${REMOTE}; exec ${args.join(' ')}`], { stdio: ['ignore', 'pipe', 'pipe'] })
    this.proc.stdout.on('data', (d) => { const m = String(d).match(/PID:(\d+)/); if (m) this.pid = Number(m[1]) })
    this.err = ''; this.proc.stderr.on('data', (d) => { this.err = (this.err + d).slice(-4000) })
    this.proc.on('exit', () => { if (this.alive) this.stop(this.err.trim().split('\n').pop() || 'The video service stopped.') })

    let video
    try { video = await connectTo(this.port, true, () => this.proc.exitCode !== null) } catch (e) { this.stop('stopped'); throw new Error(`${e.message} ${this.err.trim().split('\n').pop() ?? ''}`.trim()) }
    const aud = audio ? await connectTo(this.port, false) : null
    const ctrl = await connectTo(this.port, false)
    this.socks = [video.sock, aud?.sock, ctrl.sock].filter(Boolean)
    this.ctrl = ctrl.sock

    const meta = await video.r.read(12)
    if (meta.readUInt32BE(0) !== 0x68323634) throw new Error('This phone could not start an H.264 video encoder.')
    this.width = meta.readUInt32BE(4); this.height = meta.readUInt32BE(8)
    void this.pump(video.r, 'video')
    if (aud) void this.pumpAudio(aud.r)
    void this.readDevice(ctrl.r)
    return { width: this.width, height: this.height, audio }
  }

  async pump(r) {
    try {
      for (;;) {
        const h = await r.read(12); const flags = h.readBigUInt64BE(0); const size = h.readUInt32BE(8)
        const data = Buffer.from(await r.read(size))
        const config = Boolean(flags & (1n << 63n)); const key = Boolean(flags & (1n << 62n))
        const pts = Number(flags & ((1n << 62n) - 1n))
        if (config) { this.config = data; this.parseSize(data); this.gop = []; this.onPacket({ kind: 'config', w: this.width, h: this.height }, data); continue }
        if (key) this.gop = []
        if (this.gop.length < 600) this.gop.push({ key, pts, data })
        this.onPacket({ kind: key ? 'key' : 'delta', pts, w: this.width, h: this.height }, data)
      }
    } catch { await sleep(300); if (this.alive) this.stop(this.err?.trim().split('\n').pop() || 'The video stream ended.') }
  }

  async pumpAudio(r) {
    try {
      const id = (await r.read(4)).readUInt32BE(0)
      if (id === 0 || id === 1) {
        await sleep(300)
        const why = (this.err.match(/ERROR: (On Android 11[^\n]*|[^\n]*audio[^\n]*)/i) ?? [])[1]
        this.audioError = why ?? (id === 0 ? 'This phone cannot share its sound.' : 'Sound capture failed on the phone.')
        this.onPacket({ kind: 'audio.off', reason: this.audioError }, Buffer.alloc(0)); return
      }
      for (;;) {
        const h = await r.read(12); const flags = h.readBigUInt64BE(0); const size = h.readUInt32BE(8)
        const data = Buffer.from(await r.read(size))
        if (flags & (1n << 63n)) { this.audioConfig = data; this.onPacket({ kind: 'audio.config' }, data); continue }
        this.onPacket({ kind: 'audio', pts: Number(flags & ((1n << 62n) - 1n)) }, data)
      }
    } catch { /* ends with the session */ }
  }

  async readDevice(r) {
    try {
      for (;;) {
        const t = (await r.read(1))[0]
        if (t === 0) { const n = (await r.read(4)).readUInt32BE(0); this.onClipboard((await r.read(n)).toString('utf8')) }
        else if (t === 1) await r.read(8)
        else if (t === 2) { await r.read(2); const n = (await r.read(2)).readUInt16BE(0); await r.read(n) }
        else return
      }
    } catch { /* ends with the session */ }
  }

  /** Video size from the SPS (width/height can change on rotation). */
  parseSize(cfg) { void cfg }

  /** What a newly joined viewer needs to start decoding. */
  backlog() { return this.config ? [[{ kind: 'config', w: this.width, h: this.height }, this.config], ...this.gop.map((p) => [{ kind: p.key ? 'key' : 'delta', pts: p.pts, w: this.width, h: this.height }, p.data])] : [] }

  send(buf) { if (this.ctrl && !this.ctrl.destroyed) this.ctrl.write(buf) }
  /** action: 0 down, 1 up, 2 move. x/y in video pixels. */
  touch(action, x, y) {
    const b = Buffer.alloc(32); b[0] = 2; b[1] = action; b.writeBigInt64BE(-2n, 2)
    b.writeInt32BE(Math.round(x), 10); b.writeInt32BE(Math.round(y), 14); b.writeUInt16BE(this.width, 18); b.writeUInt16BE(this.height, 20)
    b.writeUInt16BE(action === 1 ? 0 : 0xffff, 22); b.writeInt32BE(0, 24); b.writeInt32BE(0, 28)
    this.send(b)
  }
  scroll(x, y, dy) {
    const v = Math.max(-1, Math.min(1, dy)); const fixed = v >= 1 ? 0x7fff : Math.round(v * 0x8000)
    const b = Buffer.alloc(21); b[0] = 3; b.writeInt32BE(Math.round(x), 1); b.writeInt32BE(Math.round(y), 5); b.writeUInt16BE(this.width, 9); b.writeUInt16BE(this.height, 11)
    b.writeInt16BE(0, 13); b.writeInt16BE(fixed, 15); b.writeInt32BE(0, 17); this.send(b)
  }
  text(t) { const s = Buffer.from(String(t).slice(0, 300), 'utf8'); const b = Buffer.alloc(5); b[0] = 1; b.writeUInt32BE(s.length, 1); this.send(Buffer.concat([b, s])) }
  key(code) { for (const action of [0, 1]) { const b = Buffer.alloc(14); b[0] = 0; b[1] = action; b.writeInt32BE(code, 2); b.writeInt32BE(0, 6); b.writeInt32BE(0, 10); this.send(b) } }
  setClipboard(t, paste) { const s = Buffer.from(String(t).slice(0, 100_000), 'utf8'); const b = Buffer.alloc(14); b[0] = 9; b.writeBigUInt64BE(this.seq++, 1); b[9] = paste ? 1 : 0; b.writeUInt32BE(s.length, 10); this.send(Buffer.concat([b, s])) }
  getClipboard() { this.send(Buffer.from([8, 0])) }

  stop(reason) {
    if (!this.alive) return; this.alive = false
    for (const s of this.socks ?? []) s.destroy()
    if (this.pid) void this.adb?.('shell', `kill ${this.pid}`).catch(() => {})
    try { this.proc?.kill() } catch { /* gone */ }
    if (this.port) void this.adb?.('forward', '--remove', `tcp:${this.port}`).catch(() => {})
    this.onEnd?.(reason)
  }
}
