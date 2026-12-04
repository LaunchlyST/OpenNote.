/**
 * Cloud Phones engine on the customer's computer:
 *  - Android versions: list and download official Android Emulator system images (sdkmanager).
 *  - Resource-aware starts: a phone only starts when this computer has the memory for it;
 *    otherwise it waits in a queue and starts by itself when memory frees up.
 *  - Per-phone settings that survive restarts (DNS servers, GPU mode, sound).
 *  - Live resource use: CPU, memory, GPU and disk, per computer and per phone.
 *  - App compatibility checks that really install-check, launch, scroll and type in the app.
 * Nothing here is simulated: every value comes from this computer or the phone.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statfsSync } from 'node:fs'
import { cpus, totalmem, freemem, platform, arch } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const PKG = /^[A-Za-z0-9._]{1,200}$/
const IMAGE = /^system-images;android-(\d+)(?:-ext\d+)?;([\w.-]+);([\w.-]+)$/
/** Android API level → marketing version. */
const VERSION = { 28: '9', 29: '10', 30: '11', 31: '12', 32: '12L', 33: '13', 34: '14', 35: '15', 36: '16' }
const TAGS = { default: 'Android (no Google apps)', google_apis: 'Android + Google APIs', google_apis_playstore: 'Android + Google Play' }
const DNS = /^(\d{1,3}\.){3}\d{1,3}$/

/** Popular apps the compatibility check knows by name (package ids published by the app makers). */
export const KNOWN_APPS = {
  'com.zhiliaoapp.musically': 'TikTok', 'com.instagram.android': 'Instagram', 'com.pinterest': 'Pinterest',
  'com.google.android.youtube': 'YouTube', 'com.facebook.katana': 'Facebook', 'com.android.chrome': 'Chrome', 'com.android.vending': 'Google Play Store',
}

export function phonesEngine({ HOME, sdkRoot, tool, sdkEnv, avdHome, adb, shell, serialOf, int, running, startNow, log }) {
  const profDir = join(HOME, 'profiles'); mkdirSync(profDir, { recursive: true })
  const profFile = (avd) => join(profDir, `${avd}.json`)
  const settingsOf = (avd) => { try { return JSON.parse(readFileSync(profFile(avd), 'utf8')) } catch { return {} } }
  const saveSettings = (avd, s) => writeFileSync(profFile(avd), JSON.stringify(s, null, 2))
  const cfgOf = (avd) => { try { return Object.fromEntries(readFileSync(join(avdHome(), `${avd}.avd`, 'config.ini'), 'utf8').split(/\r?\n/).map((l) => l.split('=')).filter((p) => p.length >= 2).map(([k, ...v]) => [k.trim(), v.join('=').trim()])) } catch { return {} } }
  const ramOf = (avd) => parseInt(cfgOf(avd)['hw.ramSize'] ?? '2048', 10) || 2048

  /* ---------- Android versions (system images) ---------- */
  const sdkmanager = () => { const r = sdkRoot(); const p = r && join(r, 'cmdline-tools', 'latest', 'bin', platform() === 'win32' ? 'sdkmanager.bat' : 'sdkmanager'); return p && existsSync(p) ? p : null }
  const hostAbi = arch() === 'arm64' ? 'arm64-v8a' : 'x86_64'
  let catalog = null, catalogAt = 0
  function installedImages() {
    const root = sdkRoot(); const base = root && join(root, 'system-images'); if (!base || !existsSync(base)) return []
    const out = []
    for (const api of readdirSync(base)) for (const tag of readdirSync(join(base, api))) for (const abi of readdirSync(join(base, api, tag))) out.push(`system-images;${api};${tag};${abi}`)
    return out
  }
  const describe = (id, installed) => {
    const m = id.match(IMAGE); if (!m) return null
    const api = Number(m[1])
    return { id, api, android: VERSION[api] ?? `API ${api}`, tag: m[2], abi: m[3], label: `Android ${VERSION[api] ?? api} · ${TAGS[m[2]] ?? m[2]} · ${m[3]}`, playStore: m[2].includes('playstore'), installed,
      runsHere: m[3] === hostAbi || (hostAbi === 'x86_64' && m[3] === 'x86'), recommended: api >= 33 && api <= 35 && m[3] === hostAbi && m[2] === 'google_apis_playstore' }
  }
  async function images(a) {
    const have = new Set(installedImages())
    const mgr = sdkmanager()
    if (mgr && (a?.refresh || !catalog || Date.now() - catalogAt > 6 * 3600_000)) {
      try {
        const { stdout } = await run(mgr, ['--list', `--sdk_root=${sdkRoot()}`], { timeout: 180_000, maxBuffer: 32 << 20, env: sdkEnv(), shell: platform() === 'win32' })
        catalog = [...new Set([...stdout.matchAll(/^\s*(system-images;android-\d+;[\w.-]+;[\w.-]+)\s/gm)].map((m) => m[1]))]; catalogAt = Date.now()
      } catch (e) { log('sdkmanager --list failed:', e.message.split('\n')[0]) }
    }
    const ids = new Set([...have, ...(catalog ?? [])])
    const list = [...ids].map((id) => describe(id, have.has(id))).filter(Boolean)
      .filter((x) => x.installed || (x.api >= 28 && Object.hasOwn(TAGS, x.tag) && x.runsHere))
      .sort((x, y) => y.api - x.api || Number(y.playStore) - Number(x.playStore))
    return { images: list, canDownload: Boolean(mgr), hostAbi, note: mgr ? '' : 'Android command-line tools are not installed, so new Android versions cannot be downloaded from here. Run the companion installer again, or install them from Android Studio > SDK Manager.' }
  }
  const installs = new Map()
  async function install(a, _b, ctx) {
    const id = String(a?.image ?? '')
    if (!IMAGE.test(id)) throw new Error('Pick an Android version from the list.')
    if (!a.acceptLicense) throw new Error('Accept the Android SDK License to download this Android version.')
    const mgr = sdkmanager(); if (!mgr) throw new Error('Android command-line tools are not installed on this computer.')
    if (installs.has(id)) throw new Error('This Android version is already downloading.')
    const pkgs = [id]; if (!existsSync(join(sdkRoot(), 'emulator'))) pkgs.push('emulator')
    return new Promise((resolve, reject) => {
      // The person accepted the licence in Creator; sdkmanager asks for each licence on stdin.
      const child = spawn(mgr, [`--sdk_root=${sdkRoot()}`, ...pkgs], { env: sdkEnv(), shell: platform() === 'win32' })
      installs.set(id, child)
      const yes = setInterval(() => { try { child.stdin.write('y\n') } catch { /* closed */ } }, 1000)
      let tail = '', last = -1
      const onData = (d) => { tail = (tail + d).slice(-4000); const m = [...String(d).matchAll(/(\d{1,3})%/g)].pop(); if (m && +m[1] !== last) { last = +m[1]; ctx?.progress?.(last / 100, `Downloading ${describe(id, false)?.label ?? id}`) } }
      child.stdout.on('data', onData); child.stderr.on('data', onData)
      child.on('exit', (code) => {
        clearInterval(yes); installs.delete(id)
        if (code === 0 && installedImages().includes(id)) { catalogAt = 0; resolve({ installed: id }) }
        else reject(new Error(`Download failed: ${tail.trim().split('\n').filter(Boolean).pop()?.slice(0, 200) ?? `exit ${code}`}`))
      })
    })
  }

  /* ---------- resource-aware start queue ---------- */
  const queue = [] // { avd, args, at }
  const needMb = (avd) => ramOf(avd) + 768 // the emulator itself needs memory beyond the phone's RAM
  const limits = () => { const c = settingsOf('_computer'); return { maxPhones: int(c.maxPhones ?? 0, 0, 64), reserveMb: int(c.reserveMb ?? 1024, 0, 65536) } }
  /** Every emulator running on this computer, including ones started outside Creator. */
  async function runningCount() {
    try { const { stdout } = await run(tool('adb'), ['devices'], { timeout: 15_000 }); return Math.max(running.size, stdout.split('\n').filter((l) => /^emulator-\d+\s/.test(l)).length) } catch { return running.size }
  }
  async function canStart(avd) {
    const { maxPhones, reserveMb } = limits()
    const n = await runningCount()
    if (maxPhones && n >= maxPhones) return `${n} of ${maxPhones} phones are running (your limit in Computer Resources).`
    const free = freemem() / 1048576
    if (free - needMb(avd) < reserveMb) return `This computer has ${Math.round(free)} MB of memory free; this phone needs about ${needMb(avd)} MB plus ${reserveMb} MB kept free for Windows.`
    return null
  }
  async function start(a) {
    const avd = String(a?.avd ?? '')
    if (running.has(avd)) return { started: false, note: 'Already running.' }
    if (queue.some((x) => x.avd === avd)) return { queued: true, position: queue.findIndex((x) => x.avd === avd) + 1, note: 'Already waiting for resources.' }
    const why = a.force ? null : await canStart(avd)
    if (!why) return startNow(a, settingsOf(avd))
    queue.push({ avd, args: a, at: Date.now(), why })
    return { queued: true, position: queue.length, note: `Queued: ${why} It starts by itself when there is room.` }
  }
  let lastStart = 0
  let ticking = false
  setInterval(async () => {
    // One start at a time, 20 s apart: a booting emulator's memory use only settles after a while.
    if (ticking || !queue.length || Date.now() - lastStart < 20_000) return
    ticking = true
    const next = queue[0]; const why = await canStart(next.avd).finally(() => { ticking = false })
    if (why) { next.why = why; return }
    queue.shift(); lastStart = Date.now()
    startNow(next.args, settingsOf(next.avd)).then(() => log(`Started queued phone ${next.avd}`), (e) => log(`Queued phone ${next.avd} failed: ${e.message}`))
  }, 5000).unref()

  /* ---------- live resource use ---------- */
  let prevCpu = null, prevProc = new Map(), gpuCache = { at: 0, value: null }
  function cpuPct() {
    const now = cpus().map((c) => c.times); const tot = (t) => t.user + t.nice + t.sys + t.idle + t.irq
    if (!prevCpu) { prevCpu = now; return null }
    let busy = 0, all = 0
    now.forEach((t, i) => { const p = prevCpu[i] ?? t; const d = tot(t) - tot(p); all += d; busy += d - (t.idle - p.idle) })
    prevCpu = now; return all ? Math.round((busy / all) * 100) : null
  }
  async function gpu() {
    if (Date.now() - gpuCache.at < 10_000) return gpuCache.value
    gpuCache.at = Date.now()
    try {
      const { stdout } = await run('nvidia-smi', ['--query-gpu=name,utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'], { timeout: 5000 })
      const [name, util, used, total] = stdout.split('\n')[0].split(',').map((s) => s.trim())
      gpuCache.value = { name, util: +util, memUsedMb: +used, memTotalMb: +total }
    } catch {
      if (platform() === 'win32') {
        try {
          const ps = "$s=(Get-Counter '\\GPU Engine(*engtype_3D)\\Utilization Percentage' -ErrorAction SilentlyContinue).CounterSamples | Measure-Object CookedValue -Sum; $n=(Get-CimInstance Win32_VideoController | Select-Object -First 1).Name; \"$n|$([math]::Round($s.Sum))\""
          const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 8000 })
          const [name, util] = stdout.trim().split('|'); gpuCache.value = { name, util: Math.min(100, Number(util) || 0) }
        } catch { gpuCache.value = null }
      } else gpuCache.value = null
    }
    return gpuCache.value
  }
  /** Emulator processes on this computer with the phone profile each one runs. */
  async function emulatorProcs() {
    const out = []
    if (platform() === 'win32') {
      const ps = "Get-CimInstance Win32_Process -Filter \"Name like 'qemu-system%'\" | ForEach-Object { \"$($_.ProcessId)`t$($_.WorkingSetSize)`t$(($_.KernelModeTime+$_.UserModeTime)/1e7)`t$($_.CommandLine)\" }"
      try { const { stdout } = await run('powershell.exe', ['-NoProfile', '-Command', ps], { timeout: 8000, maxBuffer: 8 << 20 }); for (const l of stdout.split(/\r?\n/)) { const [pid, ws, cpu, cmd] = l.split('\t'); if (cmd) out.push({ pid: +pid, rss: +ws, cpuSec: +cpu, cmd }) } } catch { /* none */ }
    } else {
      try {
        const { stdout } = await run('ps', ['-axo', 'pid=,rss=,time=,args='], { timeout: 5000, maxBuffer: 8 << 20 })
        for (const l of stdout.split('\n')) {
          const m = l.trim().match(/^(\d+)\s+(\d+)\s+(?:(\d+)-)?(\d+):(\d+):(\d+)\s+(.*)$/); if (!m || !/qemu-system/.test(m[7])) continue
          out.push({ pid: +m[1], rss: +m[2] * 1024, cpuSec: (+(m[3] ?? 0)) * 86400 + +m[4] * 3600 + +m[5] * 60 + +m[6], cmd: m[7] })
        }
      } catch { /* none */ }
    }
    const t = Date.now(); const next = new Map()
    const res = out.map((p) => {
      const avd = (p.cmd.match(/-avd\s+"?([\w.-]+)/) ?? [])[1] ?? ''
      const prev = prevProc.get(p.pid); next.set(p.pid, { cpuSec: p.cpuSec, t })
      const cpu = prev ? Math.max(0, Math.round(((p.cpuSec - prev.cpuSec) / ((t - prev.t) / 1000) / cpus().length) * 100)) : null
      return { avd, pid: p.pid, memMb: Math.round(p.rss / 1048576), cpu }
    })
    prevProc = next
    return res
  }
  async function stats() {
    let disk = null
    try { const s = statfsSync(existsSync(avdHome()) ? avdHome() : HOME); disk = { free: s.bavail * s.bsize, total: s.blocks * s.bsize } } catch { /* unknown */ }
    const [procs, g] = await Promise.all([emulatorProcs(), gpu()])
    return {
      at: new Date().toISOString(), cpu: cpuPct(), cores: cpus().length, memTotal: totalmem(), memFree: freemem(), disk, gpu: g,
      phones: procs, queue: queue.map((x, i) => ({ avd: x.avd, position: i + 1, since: new Date(x.at).toISOString(), why: x.why })),
      limits: limits(), suggestedMax: Math.max(1, Math.floor((totalmem() / 1048576 - limits().reserveMb - 2048) / (2048 + 768))),
    }
  }

  /* ---------- app compatibility check ---------- */
  const sh = async (serial, cmd, t = 30_000) => (await shell(serial, cmd, t)).stdout
  const pause = (ms) => new Promise((r) => setTimeout(r, ms))
  async function appCheck(a) {
    const serial = serialOf(a); const pkg = String(a.pkg ?? ''); if (!PKG.test(pkg)) throw new Error('Bad app id.')
    const steps = []
    const step = async (name, fn) => { const t = Date.now(); try { const detail = await fn(); steps.push({ name, ok: true, detail: detail ?? '', ms: Date.now() - t }); return true } catch (e) { steps.push({ name, ok: false, detail: String(e.message).split('\n')[0].slice(0, 240), ms: Date.now() - t }); return false } }
    const abis = (await sh(serial, 'getprop ro.product.cpu.abilist')).trim()
    const up = await sh(serial, 'service check package; service check activity').catch(() => '')
    if (/not found/.test(up) || !up.trim()) throw new Error('Android on this phone is not responding (its system is restarting or overloaded). Wait for it to finish starting, or stop other phones, then check again.')
    const user = await sh(serial, 'am get-started-user-state 0').catch(() => '')
    if (user.trim() && !/RUNNING_UNLOCKED/.test(user)) throw new Error(`Android has not finished starting (user state ${user.trim().split(/\s+/).pop()}), so apps cannot open yet. Wait for the home screen, then check again. On a slow computer, turn on hardware virtualisation.`)
    const installed = await step('Installed', async () => {
      const where = (await sh(serial, `pm path ${pkg}`, 60_000).catch(() => '')).trim()
      if (!where) {
        const svc = await sh(serial, 'service check package').catch(() => '')
        if (!/found/.test(svc) || /not found/.test(svc)) throw new Error('Android on this phone stopped responding during the check. Wait a minute and check again.')
        throw new Error('Not installed on this phone. Install it from Google Play (Play Store images) or upload its APK.')
      }
      const p = await sh(serial, `dumpsys package ${pkg} | grep -E "versionName|primaryCpuAbi" | head -3`, 60_000)
      const ver = (p.match(/versionName=(\S+)/) ?? [])[1] ?? '?'; const abi = (p.match(/primaryCpuAbi=(\S+)/) ?? [])[1] ?? 'none'
      if (abi !== 'null' && abi !== 'none' && !abis.split(',').includes(abi)) throw new Error(`Version ${ver} is built for ${abi}; this phone supports ${abis}.`)
      return `Version ${ver} · code for ${abi === 'null' ? 'any CPU' : abi}${/arm/.test(abi) && !/^arm/.test(abis) ? ' (runs through ARM translation)' : ''}`
    })
    if (installed) {
      await sh(serial, 'logcat -b crash -c').catch(() => {})
      await sh(serial, `am force-stop ${pkg}`)
      const t0 = Date.now()
      const launched = await step('Starts', async () => {
        // Busy phones can take a while to accept the launch; try twice.
        await sh(serial, `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`, 90_000).catch(async () => { await pause(5000); await sh(serial, `monkey -p ${pkg} -c android.intent.category.LAUNCHER 1`, 90_000) })
        for (let i = 0; i < 30; i++) { await pause(1000); const top = await sh(serial, 'dumpsys activity activities | grep -E "mResumedActivity|topResumedActivity" | head -1'); if (top.includes(pkg)) return `On screen after ${((Date.now() - t0) / 1000).toFixed(1)} s` }
        throw new Error('Did not come to the front within 30 s.')
      })
      if (launched) {
        const [w, h] = ((await sh(serial, 'wm size')).match(/(\d+)x(\d+)\s*$/m) ?? []).slice(1).map(Number)
        await pause(3000)
        await step('Scrolls and swipes', async () => { await sh(serial, `input swipe ${w / 2} ${h * 0.75} ${w / 2} ${h * 0.3} 300`); await pause(1200); await sh(serial, `input swipe ${w / 2} ${h * 0.3} ${w / 2} ${h * 0.75} 300`); return 'Swipes sent while the app was open' })
        await step('Still running', async () => { const pid = (await sh(serial, `pidof ${pkg}`).catch(() => '')).trim(); if (!pid) throw new Error('The app closed itself.'); return `Process ${pid}` })
        await step('No crash reported', async () => { const c = (await sh(serial, 'logcat -b crash -d')).split('\n').filter((l) => l.includes(pkg)); if (c.length) throw new Error(c.slice(0, 2).join(' ').slice(0, 240)); return 'Android logged no crash for this app' })
        await step('Has internet', async () => { const uid = ((await sh(serial, `dumpsys package ${pkg} | grep -m1 userId=`)).match(/userId=(\d+)/) ?? [])[1]; const n = uid ? (await sh(serial, `cat /proc/net/tcp6 /proc/net/tcp 2>/dev/null | awk '$8==${uid} && $4=="01"' | wc -l`)).trim() : '0'; if (!(+n > 0)) throw new Error('The app has no open internet connection right now (it may need sign-in first).'); return `${n} open connection(s)` })
      }
    }
    return { pkg, name: KNOWN_APPS[pkg] ?? pkg, abis, steps, ok: steps.every((s) => s.ok), at: new Date().toISOString() }
  }

  return {
    ops: {
      'sdk.images': images,
      'sdk.install': install,
      'system.stats': stats,
      'phone.settings': (a) => {
        const avd = String(a?.avd ?? ''); if (!/^[\w.-]{1,64}$/.test(avd)) throw new Error('Unknown phone profile.')
        if (a.set) {
          const s = { ...settingsOf(avd) }
          if ('dns' in a.set) { const list = String(a.set.dns ?? '').split(/[,\s]+/).filter(Boolean); if (list.some((x) => !DNS.test(x)) || list.length > 4) throw new Error('DNS servers must be IPv4 addresses, e.g. 8.8.8.8, 1.1.1.1.'); s.dns = list.join(',') }
          if ('gpu' in a.set) { if (!['auto', 'host', 'swiftshader_indirect'].includes(a.set.gpu)) throw new Error('Unknown graphics mode.'); s.gpu = a.set.gpu }
          if (avd === '_computer') { if ('maxPhones' in a.set) s.maxPhones = int(a.set.maxPhones, 0, 64); if ('reserveMb' in a.set) s.reserveMb = int(a.set.reserveMb, 0, 65536) }
          saveSettings(avd, s)
        }
        return { settings: settingsOf(avd), config: avd === '_computer' ? {} : { ramMb: ramOf(avd), cores: cfgOf(avd)['hw.cpu.ncore'], image: cfgOf(avd)['image.sysdir.1'], playStore: cfgOf(avd)['PlayStore.enabled'] === 'true' } }
      },
      'phone.queue.cancel': (a) => { const i = queue.findIndex((x) => x.avd === String(a?.avd)); if (i >= 0) queue.splice(i, 1); return { cancelled: i >= 0 } },
      'phone.pause': async (a) => { const s = serialOf(a); if (!s.startsWith('emulator-')) throw new Error('Only Android Emulator phones can be paused.'); await adb(s, 'emu', 'avd', 'pause'); return { paused: true } },
      'phone.resume': async (a) => { const s = serialOf(a); if (!s.startsWith('emulator-')) throw new Error('Only Android Emulator phones can be paused.'); await adb(s, 'emu', 'avd', 'resume'); return { paused: false } },
      'app.check': appCheck,
      'app.store': async (a) => { const s = serialOf(a); const pkg = String(a.pkg ?? ''); if (!PKG.test(pkg)) throw new Error('Bad app id.'); await sh(s, `am start -a android.intent.action.VIEW -d 'market://details?id=${pkg}'`); return { opened: true } },
    },
    start, queue, settingsOf,
  }
}
