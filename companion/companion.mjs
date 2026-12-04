#!/usr/bin/env node
/**
 * Desknoty Creator desktop companion.
 *
 * Runs on the customer's own computer. It controls Android phones there
 * (Android Emulator virtual devices, or any device ADB can reach) and streams
 * their screens to the customer's Creator dashboard. It only ever makes an
 * outgoing, authenticated connection to Desknoty; it opens no ports.
 *
 *   node companion.mjs pair <CODE> [--server https://desknoty.com] [--name "My PC"]
 *   node companion.mjs run
 *   node companion.mjs status
 *
 * Needs: Node 20+, Android SDK platform-tools (adb). For creating and starting
 * virtual phones: Android SDK emulator + a system image (Android Studio installs
 * both). Settings live in ~/.desknoty-companion (readable by you only).
 */
import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, openSync, statSync, readSync, writeSync, closeSync, ftruncateSync, statfsSync, renameSync } from 'node:fs'
import { tmpdir, homedir, hostname, cpus, totalmem, freemem, loadavg, platform, release } from 'node:os'
import { join, basename } from 'node:path'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import WebSocket from 'ws'
import sharp from 'sharp'
import { manage } from './manage.mjs'
import { ScrcpySession, scrcpyAvailable } from './scrcpy.mjs'
import { makeIO, mediaOps } from './media.mjs'
import { aiOps } from './ai.mjs'
import { phonesEngine } from './phones.mjs'

const run = promisify(execFile)
const HOME = join(homedir(), '.desknoty-companion')
const CONFIG = join(HOME, 'config.json')
const VERSION = '0.5.0'
mkdirSync(HOME, { recursive: true, mode: 0o700 })

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)
const readConfig = () => (existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, 'utf8')) : {})
const writeConfig = (c) => writeFileSync(CONFIG, JSON.stringify(c, null, 2), { mode: 0o600 })

/* ---------------- Android SDK discovery ---------------- */
function sdkRoot() {
  const c = readConfig()
  const cands = [c.sdk, process.env.ANDROID_SDK_ROOT, process.env.ANDROID_HOME,
    platform() === 'win32' ? join(process.env.LOCALAPPDATA ?? '', 'Android', 'Sdk') : null,
    platform() === 'darwin' ? join(homedir(), 'Library', 'Android', 'sdk') : join(homedir(), 'Android', 'Sdk')]
  return cands.find((p) => p && existsSync(p)) ?? null
}
const exe = (n) => (platform() === 'win32' ? `${n}.exe` : n)
function tool(name) {
  const root = sdkRoot()
  const paths = {
    adb: root && join(root, 'platform-tools', exe('adb')),
    emulator: root && join(root, 'emulator', exe('emulator')),
    avdmanager: root && join(root, 'cmdline-tools', 'latest', 'bin', platform() === 'win32' ? 'avdmanager.bat' : 'avdmanager'),
  }
  const p = paths[name]
  return p && existsSync(p) ? p : name // fall back to PATH
}
const avdHome = () => process.env.ANDROID_AVD_HOME ?? join(homedir(), '.android', 'avd')
/** avdmanager (Java) and the emulator must agree on where phone profiles live, whatever HOME says. */
const sdkEnv = () => ({ ...process.env, ANDROID_AVD_HOME: avdHome(), ANDROID_SDK_ROOT: sdkRoot() ?? process.env.ANDROID_SDK_ROOT ?? '' })

/* ---------------- safe argument checks ---------------- */
const SERIAL = /^[A-Za-z0-9._:-]{1,64}$/
const AVD = /^[A-Za-z0-9._-]{1,64}$/
const PKG = /^[A-Za-z0-9._]{1,200}$/
const int = (v, lo, hi) => { const n = Math.round(Number(v)); if (!Number.isFinite(n)) throw new Error('Bad number.'); return Math.min(Math.max(n, lo), hi) }
function serialOf(a) { if (!SERIAL.test(String(a?.serial ?? ''))) throw new Error('Unknown phone.'); return a.serial }
const adb = (serial, ...args) => run(tool('adb'), ['-s', serial, ...args], { maxBuffer: 64 * 1024 * 1024, timeout: args[0] === 'install' || args[0] === 'push' ? 900_000 : 120_000 })
/** `input text` runs through the phone's shell: escape everything that is not a letter or digit. */
/** One command string for the phone's own shell (callers quote their arguments). */
const shell = (serial, cmd, timeout = 120_000) => run(tool('adb'), ['-s', serial, 'shell', cmd], { maxBuffer: 64 * 1024 * 1024, timeout })
const allowShell = () => readConfig().allowShell !== false && !process.argv.includes('--no-shell')
const info = new Map() // serial -> { android, size: [w, h] }
const inputText = (t) => String(t).slice(0, 2000).replace(/[^A-Za-z0-9]/g, (ch) => (ch === ' ' ? '%s' : `\\${ch}`))

/* ---------------- phones ---------------- */
async function devices() {
  const out = []
  try {
    const { stdout } = await run(tool('adb'), ['devices', '-l'], { timeout: 20_000 })
    for (const line of stdout.split('\n').slice(1)) {
      const m = line.trim().match(/^(\S+)\s+(\S+)(.*)$/)
      if (!m) continue
      const d = { serial: m[1], state: m[2], model: (m[3].match(/model:(\S+)/) ?? [])[1] ?? '' }
      if (d.state === 'device') {
        try {
          const { stdout: p } = await adb(d.serial, 'shell', 'echo "R=$(getprop ro.build.version.release)"; echo "A=$(getprop ro.product.cpu.abi)"; echo "B=$(getprop sys.boot_completed)"; wm size')
          const val = (k) => (p.match(new RegExp(`^${k}=(.*)$`, 'm')) ?? [])[1]?.trim() ?? ''
          const sizes = [...p.matchAll(/size:\s*(\d+x\d+)/g)].map((m) => m[1])
          Object.assign(d, { android: val('R'), abi: val('A'), size: sizes.pop() ?? '', booted: val('B') === '1' })
          info.set(d.serial, { android: parseInt(d.android, 10) || 0, size: d.size.split('x').map(Number) })
        } catch { /* still booting */ }
        if (d.serial.startsWith('emulator-')) {
          try { const { stdout: n } = await adb(d.serial, 'emu', 'avd', 'name'); d.avd = n.split('\n')[0].trim() } catch { /* ignore */ }
        }
      }
      out.push(d)
    }
  } catch (e) { return { devices: [], avds: [], error: `adb not found or not working: ${e.message.split('\n')[0]}` } }
  let avds = []
  try { avds = (await run(tool('emulator'), ['-list-avds'], { timeout: 20_000, env: sdkEnv() })).stdout.split('\n').map((s) => s.trim()).filter((s) => AVD.test(s)) } catch { /* no emulator installed */ }
  return { devices: out, avds }
}

const running = new Map() // avd -> child process
let accel = null, accelDetail = '' // cached result of `emulator -accel-check`
async function hasAccel() {
  if (accel === null) {
    try { const { stdout } = await run(tool('emulator'), ['-accel-check'], { timeout: 60_000 }); accel = /is installed and usable|is usable/i.test(stdout); accelDetail = stdout.trim().split('\n').slice(-2).join(' ').slice(0, 300) }
    catch (e) { accel = false; accelDetail = String(`${e.stdout ?? ''}`.trim() || e.message).split('\n').slice(-2).join(' ').slice(0, 300) }
  }
  return accel
}
/** Starts a phone now (the queue in phones.mjs decides when). Settings: per-phone DNS servers and graphics mode, kept across restarts. */
async function phoneStartNow(a, prof = {}) {
  const avd = String(a?.avd ?? '')
  if (!AVD.test(avd)) throw new Error('Unknown phone profile.')
  if (running.has(avd)) return { started: false, note: 'Already running.' }
  const args = ['-avd', avd, '-no-boot-anim', '-netdelay', 'none', '-netspeed', 'full']
  if (a?.headless !== false) args.push('-no-window')
  const fast = await hasAccel()
  // Without hardware acceleration (no KVM / Hyper-V / WHPX) the emulator can still run x86 images in software, very slowly.
  if (!fast) {
    args.push('-accel', 'off', '-gpu', 'swiftshader_indirect')
    // In software mode the emulator otherwise runs every phone on one CPU core; use the phone's own core count.
    let cores = 2
    try { cores = Number((/^hw\.cpu\.ncore\s*=\s*(\d+)/m.exec(readFileSync(join(avdHome(), `${avd}.avd`, 'config.ini'), 'utf8')) ?? [])[1]) || 2 } catch { /* default */ }
    args.push('-cores', String(Math.max(1, Math.min(16, cores))))
  }
  else args.push('-gpu', prof.gpu ?? 'auto')
  // Fixed DNS servers: the usual cure for "connected but no internet" when the computer's own DNS (VPN, IPv6-only, company DNS) does not work inside Android.
  if (prof.dns) args.push('-dns-server', prof.dns)
  const logFile = join(HOME, 'logs', `${avd}.log`); mkdirSync(join(HOME, 'logs'), { recursive: true })
  const out = openSync(logFile, 'a')
  const child = spawn(tool('emulator'), args, { stdio: ['ignore', out, out], detached: false, env: fast ? sdkEnv() : { ...sdkEnv(), ANDROID_I_WANT_MY_TCG: 'yes' } })
  running.set(avd, child)
  child.on('exit', (code) => { running.delete(avd); log(`Phone ${avd} exited (${code}). Log: ${logFile}`) })
  return { started: true, note: fast ? 'Starting. It appears in the device list once Android has booted.' : 'Starting without hardware acceleration: switch on virtualisation (Windows Hypervisor Platform, or KVM on Linux) for full speed. Booting can take many minutes.' }
}
const phoneStart = (a) => { if (!AVD.test(String(a?.avd ?? ''))) throw new Error('Unknown phone profile.'); return engine.start(a) }
async function phoneStop(a) {
  const serial = serialOf(a)
  // For Android Emulator phones, "emu kill" saves a Quick Boot snapshot first, so the phone resumes exactly where it was.
  if (serial.startsWith('emulator-')) { await adb(serial, 'emu', 'kill'); return { stopped: true, saved: true } }
  await adb(serial, 'shell', 'sync')
  return { stopped: false, saved: true, note: 'This phone is not an Android Emulator device; its data was flushed to disk but it keeps running.' }
}
async function phoneCreate(a) {
  const name = String(a?.avd ?? '')
  if (!AVD.test(name)) throw new Error('Profile names can use letters, numbers, dots, dashes and underscores.')
  const image = String(a?.image ?? '')
  if (!/^system-images;[\w.-]+;[\w.-]+;[\w.-]+$/.test(image)) throw new Error('Pick an installed Android system image.')
  mkdirSync(avdHome(), { recursive: true })
  await run(tool('avdmanager'), ['create', 'avd', '-n', name, '-k', image, '-d', 'pixel', '--force'], { timeout: 180_000, env: sdkEnv() })
  const cfg = join(avdHome(), `${name}.avd`, 'config.ini')
  const set = { 'hw.cpu.ncore': int(a.cores ?? 2, 1, 16), 'hw.ramSize': int(a.ramMb ?? 2048, 1024, 16384), 'disk.dataPartition.size': `${int(a.storageGb ?? 8, 2, 256)}G`,
    'hw.lcd.width': int(a.width ?? 1080, 320, 2160), 'hw.lcd.height': int(a.height ?? 1920, 480, 3840), 'hw.lcd.density': int(a.dpi ?? 420, 120, 640),
    'hw.keyboard': 'yes', 'fastboot.forceColdBoot': 'no', 'hw.audioInput': 'yes', 'hw.audioOutput': 'yes', 'hw.gpu.enabled': 'yes', 'hw.gpu.mode': 'auto',
    ...(image.includes('playstore') ? { 'PlayStore.enabled': 'true' } : {}) }
  let ini = readFileSync(cfg, 'utf8')
  for (const [k, v] of Object.entries(set)) ini = new RegExp(`^${k.replace(/\./g, '\\.')}=.*$`, 'm').test(ini) ? ini.replace(new RegExp(`^${k.replace(/\./g, '\\.')}=.*$`, 'm'), `${k}=${v}`) : `${ini.trimEnd()}\n${k}=${v}\n`
  writeFileSync(cfg, ini)
  return { created: name }
}
async function systemImages() {
  const root = sdkRoot(); if (!root) return []
  const base = join(root, 'system-images'); if (!existsSync(base)) return []
  const out = []
  for (const api of readdirSync(base)) for (const tag of readdirSync(join(base, api))) for (const abi of readdirSync(join(base, api, tag))) out.push(`system-images;${api};${tag};${abi}`)
  return out
}
/**
 * Copies a phone's folder without filling in the empty parts of its disk images:
 * an 8 GB data disk that holds 400 MB stays about 400 MB. Zero blocks become holes.
 */
function copySparse(src, dst) {
  mkdirSync(dst, { recursive: true })
  for (const e of readdirSync(src, { withFileTypes: true })) {
    const from = join(src, e.name), to = join(dst, e.name)
    if (e.isDirectory()) { copySparse(from, to); continue }
    if (!e.isFile() || e.name.endsWith('.lock')) continue
    const size = statSync(from).size
    rmSync(to, { force: true })
    const out = openSync(to, 'w')
    if (platform() === 'win32') { try { execFileSync('fsutil', ['sparse', 'setflag', to], { stdio: 'ignore' }) } catch { /* zeros are written out instead */ } }
    const inp = openSync(from, 'r'); const buf = Buffer.alloc(1 << 20)
    try {
      for (let pos = 0; pos < size;) {
        const n = readSync(inp, buf, 0, buf.length, pos)
        if (!n) break
        if (!isZero(buf, n)) writeSync(out, buf, 0, n, pos)
        pos += n
      }
      ftruncateSync(out, size)
    } finally { closeSync(inp); closeSync(out) }
  }
}
function isZero(b, n) { for (let i = 0; i < n; i += 8) { if (n - i >= 8 ? b.readBigUInt64LE(i) !== 0n : b.subarray(i, n).some((x) => x)) return false } return true }
/** Bytes a folder really occupies on disk (sparse holes excluded where the OS reports blocks). */
function usedBytes(dir) {
  let t = 0
  for (const e of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, e.name); if (e.isDirectory()) t += usedBytes(p); else if (e.isFile()) { const st = statSync(p); t += st.blocks ? st.blocks * 512 : st.size } }
  return t
}
/**
 * Phone backups are versioned: ~/.desknoty-companion/backups/<avd>/<timestamp>/.
 * A restore uses the version asked for (or the newest). Backups made by older
 * companions (backups/<avd>.avd) still restore.
 */
const backupRoot = (avd) => join(HOME, 'backups', avd)
function phoneBackups(a) {
  const avd = String(a?.avd ?? ''); if (!AVD.test(avd)) throw new Error('Unknown phone profile.')
  const out = []
  if (existsSync(backupRoot(avd))) for (const v of readdirSync(backupRoot(avd)).filter((x) => /^\d{8}T\d{6}$/.test(x)).sort().reverse()) out.push({ version: v, path: join(backupRoot(avd), v), size: usedBytes(join(backupRoot(avd), v)) })
  const legacy = join(HOME, 'backups', `${avd}.avd`)
  if (existsSync(legacy)) out.push({ version: 'legacy', path: legacy, size: usedBytes(legacy) })
  return { backups: out }
}
function phoneBackup(a, restore) {
  const avd = String(a?.avd ?? ''); if (!AVD.test(avd)) throw new Error('Unknown phone profile.')
  if (running.has(avd)) throw new Error('Stop the phone first.')
  const live = join(avdHome(), `${avd}.avd`)
  if (!existsSync(live) && !restore) throw new Error('That phone profile is not on this computer.')
  let from, to, version
  if (restore) {
    const list = phoneBackups(a).backups
    const pick = a.version ? list.find((b) => b.version === String(a.version)) : list[0]
    if (!pick) throw new Error('No backup for this phone yet.')
    from = pick.path; to = live; version = pick.version
  } else {
    version = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15)
    from = live; to = join(backupRoot(avd), version)
    mkdirSync(backupRoot(avd), { recursive: true })
  }
  const need = usedBytes(from); const free = statfsSync(restore ? avdHome() : backupRoot(avd))
  if (free.bavail * free.bsize < need * 1.1) throw new Error(`Not enough free disk space: ${(need / 1e9).toFixed(1)} GB needed.`)
  // Copy to a temporary folder first, so a failed copy never leaves a half-written phone.
  const tmp = `${to}.partial`; rmSync(tmp, { recursive: true, force: true })
  copySparse(from, tmp)
  rmSync(to, { recursive: true, force: true }); renameSync(tmp, to)
  return { ok: true, avd, version, path: to, size: usedBytes(to), at: new Date().toISOString() }
}

/* ---------------- streaming ---------------- */
const streams = new Map() // `${to}|${serial}` -> { stop, quality, width, fps }
function frameMsg(header, bytes) {
  const h = Buffer.from(JSON.stringify(header)); const len = Buffer.alloc(4); len.writeUInt32BE(h.length)
  return Buffer.concat([len, h, bytes])
}
async function screencap(serial) {
  const { stdout } = await run(tool('adb'), ['-s', serial, 'exec-out', 'screencap', '-p'], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 20_000 })
  return stdout
}
function streamStart(ws, a, to) {
  const serial = serialOf(a)
  const key = `${to}|${serial}`
  streams.get(key)?.stop()
  const s = { alive: true, quality: int(a.quality ?? 60, 20, 90), width: int(a.width ?? 540, 120, 1440), fps: int(a.fps ?? 4, 1, 30), stop() { this.alive = false; streams.delete(key) } }
  streams.set(key, s)
  ;(async () => {
    while (s.alive && ws.readyState === WebSocket.OPEN) {
      const t0 = Date.now()
      try {
        // Adaptive quality: if the connection is backed up, skip this frame and lower quality.
        if (ws.bufferedAmount > 1_500_000) { s.quality = Math.max(20, s.quality - 10); await new Promise((r) => setTimeout(r, 300)); continue }
        const png = await screencap(serial)
        const img = sharp(png); const meta = await img.metadata()
        const jpg = await img.resize({ width: s.width, withoutEnlargement: true }).jpeg({ quality: s.quality }).toBuffer()
        ws.send(frameMsg({ t: 'frame', to, serial, w: meta.width, h: meta.height, q: s.quality, ms: Date.now() - t0 }, jpg))
      } catch (e) { ws.send(JSON.stringify({ t: 'stream.error', to, serial, error: e.message.split('\n')[0] })); await new Promise((r) => setTimeout(r, 2000)) }
      const wait = 1000 / s.fps - (Date.now() - t0)
      if (wait > 0) await new Promise((r) => setTimeout(r, wait))
    }
  })()
  return { streaming: true }
}

/* ---------------- recordings ---------------- */
const recordings = new Map()
async function recordStart(a) {
  const serial = serialOf(a)
  if (recordings.has(serial)) throw new Error('Already recording.')
  const child = spawn(tool('adb'), ['-s', serial, 'shell', 'screenrecord', '--time-limit', '180', '/sdcard/desknoty-recording.mp4'], { stdio: 'ignore' })
  recordings.set(serial, child)
  child.on('exit', () => recordings.delete(serial))
  return { recording: true }
}
async function recordStop(a) {
  const serial = serialOf(a)
  await adb(serial, 'shell', 'pkill', '-INT', 'screenrecord').catch(() => {})
  await new Promise((r) => setTimeout(r, 1500))
  const file = join(tmpdir(), `desknoty-${randomUUID()}.mp4`)
  await adb(serial, 'pull', '/sdcard/desknoty-recording.mp4', file)
  const bytes = readFileSync(file); rmSync(file, { force: true })
  if (bytes.length < 1000) throw new Error('The phone produced no video. Its Android version may not support screen recording.')
  return { bytes, type: 'video/mp4', name: `recording-${serial.replace(/[^\w]/g, '_')}.mp4` }
}

/* ---------------- browser profiles (separate Chrome profiles on this computer) ---------------- */
const browsers = new Map()
function chromePath() {
  const c = readConfig(); if (c.chrome && existsSync(c.chrome)) return c.chrome
  const cands = platform() === 'win32'
    ? ['PROGRAMFILES', 'PROGRAMFILES(X86)', 'LOCALAPPDATA'].map((k) => process.env[k] && join(process.env[k], 'Google', 'Chrome', 'Application', 'chrome.exe'))
    : platform() === 'darwin' ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'] : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser']
  return cands.find((p) => p && existsSync(p)) ?? null
}
function browserStart(a) {
  const id = String(a?.id ?? ''); if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('Unknown profile.')
  if (browsers.has(id)) return { started: false, note: 'Already open.' }
  const chrome = chromePath(); if (!chrome) throw new Error('Google Chrome was not found on this computer.')
  const url = /^https?:\/\/[^\s]{1,2000}$/.test(String(a?.url ?? '')) ? a.url : 'about:blank'
  const dir = join(HOME, 'browser-profiles', id); mkdirSync(dir, { recursive: true })
  const args = [`--user-data-dir=${dir}`, '--no-first-run', '--no-default-browser-check', url]
  if (a?.headless) args.unshift('--headless=new', '--remote-debugging-port=0')
  const child = spawn(chrome, args, { stdio: 'ignore' })
  browsers.set(id, child); child.on('exit', () => browsers.delete(id))
  return { started: true, profileDir: dir }
}
function browserStop(a) { const c = browsers.get(String(a?.id ?? '')); if (!c) return { stopped: false }; c.kill(); return { stopped: true } }

/* ---------------- fast mirroring (scrcpy: H.264 video, Opus audio, direct control) ---------------- */
const MIRROR_Q = { low: { maxSize: 480, bitRate: 1_000_000, maxFps: 15 }, medium: { maxSize: 720, bitRate: 3_000_000, maxFps: 30 }, high: { maxSize: 1280, bitRate: 8_000_000, maxFps: 60 } }
const mirrors = new Map() // serial -> { session, subs: Set<viewer>, quality, audio, waitKey }
async function androidOf(serial) {
  if (!info.get(serial)?.android) { const { stdout } = await adb(serial, 'shell', 'getprop ro.build.version.release; wm size'); const sizes = [...stdout.matchAll(/size:\s*(\d+)x(\d+)/g)]; info.set(serial, { android: parseInt(stdout, 10) || 0, size: sizes.length ? [Number(sizes.at(-1)[1]), Number(sizes.at(-1)[2])] : [0, 0] }) }
  return info.get(serial)
}
async function mirrorStart(ws, a, to) {
  const serial = serialOf(a)
  if (!scrcpyAvailable()) throw new Error('scrcpy-server is missing from the companion folder.')
  const quality = MIRROR_Q[a.quality] ? a.quality : 'medium'
  const wantAudio = Boolean(a.audio)
  let m = mirrors.get(serial)
  let carry = []
  if (m && (m.quality !== quality || (wantAudio && !m.audio))) { carry = [...m.subs]; m.session.stop('restart'); m = null; mirrors.delete(serial) }
  if (!m) {
    const { android } = await androidOf(serial)
    m = { subs: new Set(), quality, audio: wantAudio && android >= 11, waitKey: false }
    for (const v of carry) m.subs.add(v)
    m.subs.add(to)
    const send = (h, data) => {
      if (ws.readyState !== WebSocket.OPEN) return
      // Backpressure: when the link is full, drop frames until the next keyframe instead of queueing seconds of video.
      if (h.kind === 'delta' && (m.waitKey || ws.bufferedAmount > 4_000_000)) { m.waitKey = true; return }
      if (h.kind === 'key') m.waitKey = false
      if (h.kind === 'audio' && ws.bufferedAmount > 2_000_000) return
      for (const v of m.subs) ws.send(frameMsg({ t: 'v', to: v, serial, ...h }, data))
    }
    m.session = new ScrcpySession({ adbPath: tool('adb'), serial, android, ...MIRROR_Q[quality], audio: m.audio,
      onPacket: send,
      onClipboard: (text) => { const w = m.clipWait; m.clipWait = null; w?.(text) },
      onEnd: (reason) => { if (mirrors.get(serial) === m) mirrors.delete(serial); if (reason !== 'restart' && reason !== 'stopped') for (const v of m.subs) if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: 'mirror.end', to: v, serial, reason })) } })
    mirrors.set(serial, m)
    try { const r = await m.session.start(); return { ...r, quality } } catch (e) { m.session.stop('stopped'); mirrors.delete(serial); throw e }
  }
  m.subs.add(to)
  for (const [h, data] of m.session.backlog()) ws.send(frameMsg({ t: 'v', to, serial, ...h }, data))
  return { width: m.session.width, height: m.session.height, audio: m.audio, quality }
}
function mirrorStop(a, to) {
  const serial = serialOf(a); const m = mirrors.get(serial); if (!m) return { stopped: false }
  m.subs.delete(to); if (!m.subs.size) { m.session.stop('stopped'); mirrors.delete(serial) }
  return { stopped: true }
}
/** A browser tab closed: stop everything that was only for it. */
function viewerGone(v) {
  log('Viewer closed; stopping its live views')
  for (const [key, s] of streams) if (key.startsWith(`${v}|`)) s.stop()
  for (const [serial, m] of mirrors) { m.subs.delete(v); if (!m.subs.size) { m.session.stop('stopped'); mirrors.delete(serial) } }
}
const mirrorOf = (a) => { const m = mirrors.get(serialOf(a)); if (!m) throw new Error('The live view of this phone is not running.'); return m }
/** Normalised (0..1) coordinates → this phone's pixels, so one tap lands in the same place on every phone. */
async function at(a, nx, ny) { const { size } = await androidOf(serialOf(a)); if (!size[0]) throw new Error('Screen size unknown.'); return [Math.round(Math.min(1, Math.max(0, nx)) * size[0]), Math.round(Math.min(1, Math.max(0, ny)) * size[1])] }

/* ---------------- request handling ---------------- */
/** Input for one phone runs strictly in order, one command at a time, so fast typing is never reordered or dropped. */
const inputQueues = new Map()
function queued(serial, fn) {
  const prev = inputQueues.get(serial) ?? Promise.resolve()
  const next = prev.catch(() => {}).then(fn)
  inputQueues.set(serial, next)
  next.finally(() => { if (inputQueues.get(serial) === next) inputQueues.delete(serial) })
  return next
}
const engine = phonesEngine({ HOME, sdkRoot, tool, sdkEnv, avdHome, adb, shell, serialOf, int, running, startNow: phoneStartNow, log })
const ops = { ...engine.ops, ...manage({ adb, shell, serialOf, int, allowShell }), ...mediaOps({ config: readConfig, adb, serialOf }), ...aiOps({ config: readConfig, ...makeIO(readConfig), sharp }) }
async function handle(ws, msg, body) {
  const a = msg.args ?? {}
  if (String(msg.op).startsWith('input.')) return queued(serialOf(a), () => handleNow(ws, msg, body))
  return handleNow(ws, msg, body)
}
async function handleNow(ws, msg, body) {
  const a = msg.args ?? {}
  switch (msg.op) {
    case 'devices': return { ...(await devices()), images: await systemImages(), launched: [...running.keys()], queued: engine.queue.map((x, i) => ({ avd: x.avd, position: i + 1, why: x.why })) }
    case 'system.info': return { os: `${platform()} ${release()}`, host: hostname(), cpus: cpus().length, cpuModel: cpus()[0]?.model ?? '', totalMem: totalmem(), freeMem: freemem(), load: loadavg(), version: VERSION, sdk: sdkRoot(), shell: allowShell(), mirror: scrcpyAvailable(), chrome: Boolean(chromePath()), running: [...running.keys()], queued: engine.queue.map((x) => x.avd), acceleration: await hasAccel(), accelDetail }
    case 'adb.connect': { const h = String(a.host ?? ''); if (!/^[\w.-]{1,100}:\d{2,5}$/.test(h)) throw new Error('Use host:port.'); const { stdout } = await run(tool('adb'), ['connect', h], { timeout: 20_000 }); return { result: stdout.trim() } }
    case 'phone.create': return phoneCreate(a)
    case 'phone.start': return phoneStart(a)
    case 'phone.stop': return phoneStop(a)
    case 'phone.restart': { const s = serialOf(a); await adb(s, 'reboot'); return { restarting: true } }
    case 'phone.backup': return phoneBackup(a, false)
    case 'phone.restore': return phoneBackup(a, true)
    case 'phone.backups': return phoneBackups(a)
    case 'stream.start': return streamStart(ws, a, msg.from)
    case 'stream.stop': { streams.get(`${msg.from}|${serialOf(a)}`)?.stop(); return { streaming: false } }
    case 'stream.quality': { const s = streams.get(`${msg.from}|${serialOf(a)}`); if (s) { if (a.quality) s.quality = int(a.quality, 20, 90); if (a.width) s.width = int(a.width, 120, 1440); if (a.fps) s.fps = int(a.fps, 1, 30) } return { ok: Boolean(s) } }
    case 'input.tap': if (a.nx !== undefined) [a.x, a.y] = await at(a, Number(a.nx), Number(a.ny)); await adb(serialOf(a), 'shell', 'input', 'tap', String(int(a.x, 0, 10000)), String(int(a.y, 0, 10000))); return { ok: true }
    case 'input.swipe': if (a.nx1 !== undefined) { [a.x1, a.y1] = await at(a, Number(a.nx1), Number(a.ny1)); [a.x2, a.y2] = await at(a, Number(a.nx2), Number(a.ny2)) } await adb(serialOf(a), 'shell', 'input', 'swipe', ...[a.x1, a.y1, a.x2, a.y2].map((v) => String(int(v, 0, 10000))), String(int(a.ms ?? 300, 50, 5000))); return { ok: true }
    case 'input.text': await adb(serialOf(a), 'shell', 'input', 'text', inputText(a.text ?? '')); return { ok: true }
    case 'input.key': await adb(serialOf(a), 'shell', 'input', 'keyevent', String(int(a.code, 0, 400))); return { ok: true }
    case 'apps.list': { const { stdout } = await adb(serialOf(a), 'shell', 'pm', 'list', 'packages', a.all ? '' : '-3'); return { packages: stdout.split('\n').map((l) => l.replace('package:', '').trim()).filter(Boolean).sort() } }
    case 'app.launch': { const p = String(a.pkg ?? ''); if (!PKG.test(p)) throw new Error('Bad app id.'); await adb(serialOf(a), 'shell', 'monkey', '-p', p, '-c', 'android.intent.category.LAUNCHER', '1'); return { ok: true } }
    case 'screenshot': { const png = await screencap(serialOf(a)); return { bytes: png, type: 'image/png', name: `screenshot-${Date.now()}.png` } }
    case 'record.start': return recordStart(a)
    case 'record.stop': return recordStop(a)
    case 'apk.install':
    case 'file.push': {
      if (!body?.length) throw new Error('No file received.')
      const name = basename(String(a.name ?? 'file')).replace(/[^\w.-]/g, '_').slice(0, 120) || 'file'
      const tmp = join(tmpdir(), `desknoty-${randomUUID()}-${name}`)
      writeFileSync(tmp, body)
      try {
        if (msg.op === 'apk.install') { const { stdout } = await adb(serialOf(a), 'install', '-r', tmp); return { result: stdout.trim().split('\n').pop() } }
        await adb(serialOf(a), 'push', tmp, `/sdcard/Download/${name}`); return { path: `/sdcard/Download/${name}` }
      } finally { rmSync(tmp, { force: true }) }
    }
    case 'mirror.start': return mirrorStart(ws, a, msg.from)
    case 'mirror.stop': return mirrorStop(a, msg.from)
    case 'mirror.touch': { const m = mirrorOf(a); m.session.touch(int(a.action, 0, 2), int(a.x, 0, 10000), int(a.y, 0, 10000)); return { ok: true } }
    case 'mirror.scroll': { const m = mirrorOf(a); m.session.scroll(int(a.x, 0, 10000), int(a.y, 0, 10000), Math.max(-1, Math.min(1, Number(a.dy) || 0))); return { ok: true } }
    case 'mirror.text': { const m = mirrorOf(a); m.session.text(String(a.text ?? '')); return { ok: true } }
    case 'mirror.key': { const m = mirrorOf(a); m.session.key(int(a.code, 0, 400)); return { ok: true } }
    case 'clipboard.set': { const m = mirrorOf(a); m.session.setClipboard(String(a.text ?? ''), Boolean(a.paste)); return { ok: true } }
    case 'clipboard.get': { const m = mirrorOf(a); return { text: await new Promise((res, rej) => { m.clipWait = res; m.session.getClipboard(); setTimeout(() => rej(new Error('The phone did not answer.')), 5000) }) } }
    case 'browser.start': return browserStart(a)
    case 'browser.stop': return browserStop(a)
    case 'browser.list': return { open: [...browsers.keys()] }
    default: if (Object.hasOwn(ops, msg.op)) return ops[msg.op](a, body, {
      // Long jobs report progress; streaming ops (AI chat) send pieces as they come.
      progress: (pct, text) => { if (ws.readyState === 1) ws.send(JSON.stringify({ t: 'progress', to: msg.from, id: msg.id, pct, msg: text })) },
      event: (e) => { if (ws.readyState === 1) ws.send(JSON.stringify({ ...e, to: msg.from, id: msg.id })) },
    }); throw new Error('Not supported by this companion version. Download the latest companion from Creator.')
  }
}

function connect() {
  const c = readConfig()
  if (!c.token) { console.error('Not paired. Run: node companion.mjs pair <CODE> --server <url>'); process.exit(1) }
  const url = c.server.replace(/^http/, 'ws') + '/api/creator/ws/companion'
  let delay = 1000
  const open = () => {
    const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${c.token}` }, maxPayload: 300 * 1024 * 1024 })
    ws.on('open', () => { delay = 1000; log('Connected to', c.server) })
    ws.on('message', async (raw, isBinary) => {
      let msg, body = null
      try {
        if (isBinary) { const n = raw.readUInt32BE(0); msg = JSON.parse(raw.subarray(4, 4 + n).toString('utf8')); body = raw.subarray(4 + n) }
        else msg = JSON.parse(String(raw))
      } catch { return }
      if (msg.t === 'viewer.gone') { viewerGone(String(msg.from)); return }
      if (msg.t !== 'req') return
      try {
        const data = await handle(ws, msg, body)
        if (data?.bytes) ws.send(frameMsg({ t: 'res', id: msg.id, to: msg.from, ok: true, file: { type: data.type, name: data.name } }, data.bytes))
        else ws.send(JSON.stringify({ t: 'res', id: msg.id, to: msg.from, ok: true, data }))
      } catch (e) {
        ws.send(JSON.stringify({ t: 'res', id: msg.id, to: msg.from, ok: false, error: String(e.message ?? e).split('\n')[0].slice(0, 300) }))
      }
    })
    ws.on('close', (code) => {
      for (const s of streams.values()) s.stop()
      for (const m of mirrors.values()) m.session.stop('stopped'); mirrors.clear()
      if (code === 4001) { console.error('This computer was disconnected from Creator. Pair it again to reconnect.'); process.exit(1) }
      log(`Connection closed (${code}); retrying in ${delay / 1000}s`)
      setTimeout(open, delay); delay = Math.min(delay * 2, 30_000)
    })
    ws.on('error', (e) => log('Connection error:', e.message))
  }
  open()
}

async function pair(code, server, name) {
  if (!code) { console.error('Usage: node companion.mjs pair <CODE> --server https://desknoty.com'); process.exit(1) }
  const res = await fetch(`${server}/api/creator-companion/pair`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, name, info: { os: `${platform()} ${release()}`, cpus: cpus().length, totalMem: totalmem(), version: VERSION } }),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) { console.error(data.error ?? `Pairing failed (${res.status}).`); process.exit(1) }
  writeConfig({ ...readConfig(), server, token: data.token, computerId: data.computerId, name })
  console.log(`Paired as "${name}". Start it with: node companion.mjs run`)
}

const [cmd, ...rest] = process.argv.slice(2)
const flag = (n, d) => { const i = rest.indexOf(n); return i >= 0 && rest[i + 1] ? rest[i + 1] : d }
if (cmd === 'pair') await pair(rest[0], flag('--server', 'https://desknoty.com').replace(/\/$/, ''), flag('--name', hostname()))
else if (cmd === 'run') connect()
else if (cmd === 'status') { const c = readConfig(); console.log(c.token ? `Paired with ${c.server} as "${c.name}". SDK: ${sdkRoot() ?? 'not found'}` : 'Not paired.') }
else console.log('Desknoty Creator companion\n  pair <CODE> --server <url> [--name <name>]\n  run\n  status')
