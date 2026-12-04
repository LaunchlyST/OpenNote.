/**
 * Phase 3 device management: apps, files, network and ADB tools.
 * Every command runs on the customer's own phone through ADB; nothing is simulated.
 */
import { readFileSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, basename } from 'node:path'
import { randomUUID } from 'node:crypto'

const PKG = /^[A-Za-z0-9._]{1,200}$/
/** One argument for the phone's shell, quoted so nothing in it is interpreted. */
export const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`
function path(p) {
  const s = String(p ?? '')
  if (!s.startsWith('/') || s.length > 1000 || /[\0\n\r]/.test(s) || /(^|\/)\.\.(\/|$)/.test(s)) throw new Error('Use a full path that starts with /.')
  return s.replace(/\/+$/, '') || '/'
}
function pkg(a) { const p = String(a?.pkg ?? ''); if (!PKG.test(p)) throw new Error('Bad app id.'); return p }
const host = (h) => { const s = String(h ?? ''); if (!/^[A-Za-z0-9.-]{1,253}$/.test(s)) throw new Error('Enter a host name or IP address.'); return s }
const clip = (s, n = 256 * 1024) => (s.length > n ? `${s.slice(0, n)}\n… (output cut at ${n >> 10} KB)` : s)

export function manage({ adb, shell, serialOf, int, allowShell }) {
  const sh = async (a, cmd, timeout) => (await shell(serialOf(a), cmd, timeout)).stdout
  const tryRoot = async (a, cmd) => {
    try { return await sh(a, `su 0 sh -c ${q(cmd)}`) } catch (e) { throw new Error(`This needs root on the phone (Android Emulator images without Google Play, or rooted devices): ${e.message.split('\n')[0]}`) }
  }

  const ops = {
    /* ---------- App Manager ---------- */
    async 'apps.details'(a) {
      const [third, all, disabled] = await Promise.all([
        sh(a, 'cmd package list packages -3 --show-versioncode 2>/dev/null || pm list packages -3'),
        a.system ? sh(a, 'cmd package list packages --show-versioncode 2>/dev/null || pm list packages') : '',
        sh(a, 'pm list packages -d'),
      ])
      const parse = (t) => t.split('\n').map((l) => l.trim().match(/^package:(\S+)(?:\s+versionCode:(\d+))?/)).filter(Boolean)
      const user = new Set(parse(third).map((m) => m[1]))
      const off = new Set(parse(disabled).map((m) => m[1]))
      const rows = parse(a.system ? all : third).map((m) => ({ pkg: m[1], versionCode: m[2] ?? '', system: !user.has(m[1]), disabled: off.has(m[1]) }))
      return { apps: rows.sort((x, y) => x.pkg.localeCompare(y.pkg)) }
    },
    async 'app.info'(a) {
      const p = pkg(a)
      const out = await sh(a, `dumpsys package ${q(p)}`)
      const get = (k) => (out.match(new RegExp(`${k}=([^\\s]+)`)) ?? [])[1] ?? ''
      const granted = [...out.matchAll(/(android\.permission\.[A-Z_]+): granted=true/g)].map((m) => m[1])
      return { pkg: p, versionName: get('versionName'), versionCode: get('versionCode'), targetSdk: get('targetSdk'), firstInstall: (out.match(/firstInstallTime=(.+)/) ?? [])[1]?.trim() ?? '', lastUpdate: (out.match(/lastUpdateTime=(.+)/) ?? [])[1]?.trim() ?? '', granted: [...new Set(granted)].sort() }
    },
    async 'app.uninstall'(a) { return { result: (await adb(serialOf(a), 'uninstall', pkg(a))).stdout.trim() } },
    async 'app.clear'(a) { return { result: (await sh(a, `pm clear ${q(pkg(a))}`)).trim() } },
    async 'app.stop'(a) { await sh(a, `am force-stop ${q(pkg(a))}`); return { result: 'Stopped' } },
    async 'app.disable'(a) { return { result: (await sh(a, `pm disable-user --user 0 ${q(pkg(a))}`)).trim() } },
    async 'app.enable'(a) { return { result: (await sh(a, `pm enable ${q(pkg(a))}`)).trim() } },
    async 'app.apk'(a) {
      const p = pkg(a)
      const remote = (await sh(a, `pm path ${q(p)}`)).split('\n').map((l) => l.replace('package:', '').trim()).find((l) => l.endsWith('base.apk') || l.endsWith('.apk'))
      if (!remote) throw new Error('This app has no APK the phone will share.')
      const file = join(tmpdir(), `desknoty-${randomUUID()}.apk`)
      try { await adb(serialOf(a), 'pull', remote, file); return { bytes: readFileSync(file), type: 'application/vnd.android.package-archive', name: `${p}.apk` } } finally { rmSync(file, { force: true }) }
    },
    async 'url.open'(a) {
      const u = String(a.url ?? ''); if (!/^https?:\/\/[^\s'"]{1,2000}$/.test(u)) throw new Error('Enter a web address that starts with https://')
      return { result: (await sh(a, `am start -a android.intent.action.VIEW -d ${q(u)}`)).trim().split('\n').pop() }
    },

    /* ---------- File Manager ---------- */
    async 'files.list'(a) {
      const dir = path(a.path ?? '/sdcard')
      const out = await sh(a, `cd ${q(dir)} 2>&1 && for f in .* *; do [ "$f" = . ] || [ "$f" = .. ] || [ ! -e "$f" -a ! -L "$f" ] || stat -c '%F|%s|%Y|%n' -- "$f" 2>/dev/null; done`)
      if (/can't cd|No such file|Permission denied|Not a directory/i.test(out.split('\n')[0])) throw new Error(out.split('\n')[0].replace(/^.*?: /, '') || 'Cannot open that folder.')
      const entries = out.split('\n').map((l) => l.split('|')).filter((p) => p.length >= 4).map(([type, size, mtime, ...n]) => ({
        name: n.join('|'), dir: type === 'directory' || (type === 'symbolic link' && false), link: type === 'symbolic link', size: Number(size), mtime: Number(mtime) * 1000,
      }))
      // Resolve which links point at folders (e.g. /sdcard).
      const links = entries.filter((e) => e.link)
      if (links.length) {
        const res = await sh(a, `cd ${q(dir)} && for f in ${links.map((l) => q(l.name)).join(' ')}; do [ -d "$f" ] && echo "D|$f"; done`).catch(() => '')
        const dirs = new Set(res.split('\n').filter((l) => l.startsWith('D|')).map((l) => l.slice(2)))
        for (const l of links) l.dir = dirs.has(l.name)
      }
      return { path: dir, entries: entries.sort((x, y) => Number(y.dir) - Number(x.dir) || x.name.localeCompare(y.name)) }
    },
    async 'files.pull'(a) {
      const p = path(a.path)
      const size = Number((await sh(a, `stat -c %s ${q(p)}`)).trim())
      if (!Number.isFinite(size)) throw new Error('That file was not found.')
      if (size > 500 * 1024 * 1024) throw new Error('Files over 500 MB cannot be downloaded through the browser.')
      const file = join(tmpdir(), `desknoty-${randomUUID()}`)
      try { await adb(serialOf(a), 'pull', p, file); return { bytes: readFileSync(file), type: 'application/octet-stream', name: basename(p) } } finally { rmSync(file, { force: true }) }
    },
    async 'files.upload'(a, body) {
      if (!body?.length) throw new Error('No file received.')
      const dir = path(a.path); const name = basename(String(a.name ?? 'file')).replace(/[\0/\\]/g, '_').slice(0, 200) || 'file'
      const tmp = join(tmpdir(), `desknoty-${randomUUID()}`); writeFileSync(tmp, body)
      try { await adb(serialOf(a), 'push', tmp, `${dir}/${name}`); return { path: `${dir}/${name}`, size: statSync(tmp).size } } finally { rmSync(tmp, { force: true }) }
    },
    async 'files.mkdir'(a) { const p = path(a.path); const o = await sh(a, `mkdir -p ${q(p)} 2>&1`); if (o.trim()) throw new Error(o.trim()); return { ok: true } },
    async 'files.rename'(a) { const from = path(a.path); const to = path(a.to); const o = await sh(a, `mv -n ${q(from)} ${q(to)} 2>&1`); if (o.trim()) throw new Error(o.trim()); return { ok: true } },
    async 'files.copy'(a) { const from = path(a.path); const to = path(a.to); const o = await sh(a, `cp -r -n ${q(from)} ${q(to)} 2>&1`, 600_000); if (o.trim()) throw new Error(o.trim()); return { ok: true } },
    /** Copies a file or folder from this phone to another phone on the same computer (both are the customer's own). */
    async 'files.transfer'(a) {
      const from = path(a.path); const toDir = path(a.toDir ?? '/sdcard/Download'); const other = serialOf({ serial: a.toSerial })
      if (other === serialOf(a)) throw new Error('Pick a different phone.')
      const tmp = join(tmpdir(), `desknoty-${randomUUID()}`)
      try { await adb(serialOf(a), 'pull', from, tmp); await adb(other, 'push', tmp, `${toDir}/${basename(from)}`); return { path: `${toDir}/${basename(from)}` } } finally { rmSync(tmp, { recursive: true, force: true }) }
    },
    async 'files.delete'(a) {
      const p = path(a.path)
      if (p.split('/').filter(Boolean).length < 2) throw new Error('Top-level folders cannot be deleted from here.')
      const o = await sh(a, `rm -r ${q(p)} 2>&1`); if (o.trim()) throw new Error(o.trim()); return { ok: true }
    },
    async 'files.storage'(a) {
      const out = await sh(a, 'df -k /data /sdcard 2>/dev/null')
      return { volumes: out.split('\n').slice(1).map((l) => l.trim().split(/\s+/)).filter((p) => p.length >= 6).map((p) => ({ mount: p[5], total: Number(p[1]) * 1024, used: Number(p[2]) * 1024, free: Number(p[3]) * 1024 })) }
    },

    /* ---------- Network Manager ---------- */
    async 'net.info'(a) {
      const out = await sh(a, `echo "@ADDR"; ip -o -4 addr show 2>/dev/null; echo "@ROUTE"; ip route show table all 2>/dev/null | grep "^default"; echo "@DNS"; getprop net.dns1; getprop net.dns2; echo "@PROXY"; settings get global http_proxy; echo "@WIFI"; settings get global wifi_on; echo "@AIR"; settings get global airplane_mode_on; echo "@CONN"; dumpsys connectivity 2>/dev/null | grep -E "^ *NetworkAgentInfo|Active default network" | head -5`)
      const part = (k) => (out.split(`@${k}\n`)[1] ?? '').split('\n@')[0].split('\n').map((s) => s.trim()).filter(Boolean)
      const ifaces = part('ADDR').map((l) => l.match(/^\d+:\s+(\S+)\s+inet\s+(\S+)/)).filter(Boolean).map((m) => ({ name: m[1], address: m[2] })).filter((i) => i.name !== 'lo')
      const routes = part('ROUTE'); const def = routes.find((r) => r.startsWith('default'))
      const conn = part('CONN').join('\n')
      const proxy = part('PROXY')[0]
      return {
        interfaces: ifaces, defaultRoute: def ?? '', dns: part('DNS'), proxy: proxy && proxy !== 'null' && proxy !== ':0' ? proxy : '',
        wifi: part('WIFI')[0] === '1', airplane: part('AIR')[0] === '1',
        registered: /NetworkAgentInfo/.test(conn), validated: /VALIDATED/.test(conn), activeDefault: (conn.match(/Active default network: (\S+)/) ?? [])[1] ?? '',
      }
    },
    async 'net.test'(a) {
      const target = host(a.host ?? 'example.com')
      const run1 = async (label, cmd, ok) => { const t = Date.now(); try { const o = await sh(a, `${cmd} 2>&1`, 20_000); return { label, ok: ok(o), detail: o.trim().split('\n').filter((l) => !/^Warning: time of day/.test(l)).slice(0, 2).join(' · ').slice(0, 200), ms: Date.now() - t } } catch (e) { return { label, ok: false, detail: String(`${e.stdout ?? ''}`.split('\n').find((l) => l && !/^Warning: time of day/.test(l)) ?? 'No answer').slice(0, 200), ms: Date.now() - t } } }
      // One after another: on a busy computer, parallel checks time each other out.
      const steps = [
        () => run1('Reach the internet by IP (1.1.1.1)', `printf 'HEAD / HTTP/1.0\\r\\n\\r\\n' | nc -w 8 1.1.1.1 80 | head -1`, (o) => /^HTTP\//m.test(o)),
        () => run1(`Look up ${target} (DNS)`, `ping -c 1 -W 2 ${q(target)}`, (o) => /^PING \S+ \(\d+\.\d+\.\d+\.\d+\)/m.test(o)),
        () => run1(`Load a web page from ${target}`, `printf ${q(`HEAD / HTTP/1.0\\r\\nHost: ${target}\\r\\n\\r\\n`)} | nc -w 8 ${q(target)} 80 | head -1`, (o) => /^HTTP\//m.test(o)),
        () => run1('Android confirms internet access (its own HTTPS check)', 'dumpsys connectivity | grep -m1 -E "NetworkAgentInfo.*(VALIDATED|PARTIAL_CONNECTIVITY)" || echo NONE', (o) => /&VALIDATED|VALIDATED&|\bVALIDATED\b/.test(o)),
      ]
      const checks = []
      for (const f of steps) checks.push(await f())
      if (!checks[1].ok && checks[0].ok) checks[1].detail = `${checks[1].detail} — the phone reaches the internet but cannot look up names. Use "Fix DNS" (fixed DNS servers that stay after restarts).`
      if (checks[2].ok && !checks[3].ok) checks[3].detail = 'Android has not confirmed internet access yet: secure (HTTPS) connections may be intercepted by a proxy, VPN or antivirus on the computer, or the phone\'s clock may be wrong. Open Chrome on the phone to see the exact error.'
      for (const c of checks) if (c.label.startsWith('Android') && c.ok) c.detail = 'Validated'
      return { checks }
    },
    async 'net.proxy'(a) {
      if (a.clear) { await sh(a, 'settings put global http_proxy :0'); return { proxy: '' } }
      const h = host(a.host); const port = int(a.port, 1, 65535)
      await sh(a, `settings put global http_proxy ${q(`${h}:${port}`)}`); return { proxy: `${h}:${port}` }
    },
    async 'net.wifi'(a) { await sh(a, `svc wifi ${a.on ? 'enable' : 'disable'}`); return { wifi: Boolean(a.on) } },
    async 'net.airplane'(a) {
      const on = a.on ? 'enable' : 'disable'
      const o = await sh(a, `cmd connectivity airplane-mode ${on} 2>&1`)
      if (/Unknown command|No shell command|Error/i.test(o)) await tryRoot(a, `settings put global airplane_mode_on ${a.on ? 1 : 0}; am broadcast -a android.intent.action.AIRPLANE_MODE --ez state ${a.on ? 'true' : 'false'}`)
      return { airplane: Boolean(a.on) }
    },
    /**
     * Some x86 Android builds bring the network interface up without telling
     * Android about it, so apps have no network or DNS. This registers the
     * interface as Android's default network. Needs root on the phone.
     */
    async 'net.repair'(a) {
      // Android Emulator phones get internet through a virtual Wi-Fi network called "AndroidWifi". If Android has not joined it, join it.
      const wifi = await sh(a, 'cmd wifi status 2>/dev/null | head -4').catch(() => '')
      if (/not connected/i.test(wifi)) {
        await sh(a, 'svc wifi enable; cmd wifi start-scan').catch(() => {})
        await sh(a, `su 0 sh -c ${q('cmd wifi connect-network AndroidWifi open')}`).catch(() => {})
        for (let i = 0; i < 45 && !/^default/m.test(await sh(a, 'ip route show table all 2>/dev/null').catch(() => '')); i++) await new Promise((r) => setTimeout(r, 1000))
      }
      // Android 11+ keeps routes in per-network tables, so look in all of them.
      const routes = await sh(a, 'ip route show table all 2>/dev/null')
      let m = routes.split('\n').find((l) => l.startsWith('default via') && /\d+\.\d+\.\d+\.\d+ dev (wlan|eth|radio)/.test(l))?.match(/via (\S+) dev (\S+)/)
      // Android sometimes knows the gateway but the route never reached the kernel (seen on Android 14 emulators): put it back.
      const conn = await sh(a, 'dumpsys connectivity | grep -m1 -E "NetworkAgentInfo.*0\\.0\\.0\\.0/0"').catch(() => '')
      const known = conn.match(/0\.0\.0\.0\/0 -> (\d+\.\d+\.\d+\.\d+) (\w+)/)
      const missing = !m && known
      if (missing) m = known
      if (!m) throw new Error('The phone has no network connection at all (Wi-Fi is not connected). Restart the phone; if it persists, check the computer has internet.')
      const [, gw, dev] = m
      if (!/^[\w.-]+$/.test(dev) || !/^[\d.]+$/.test(gw)) throw new Error('Unexpected network settings on the phone.')
      const want = String(a.dns ?? '').split(',').map((x) => x.trim()).filter((x) => /^(\d{1,3}\.){3}\d{1,3}$/.test(x))
      const dns = want.length ? want : [(await sh(a, 'getprop net.dns1')).trim() || gw.replace(/\.\d+$/, '.3')]
      const netId = ((await sh(a, 'dumpsys connectivity | grep -m1 "Active default network"')).match(/network: (\d+)/) ?? [])[1]
      let out
      // (Android 10+ no longer lets ndc change DNS; there the emulator's DNS setting, saved per phone, does it on every start.)
      const subnet4 = gw.replace(/\.\d+$/, '.0/24')
      if (netId) out = await tryRoot(a, `${missing ? `ndc network route add ${netId} ${dev} ${subnet4}; ndc network route add ${netId} ${dev} 0.0.0.0/0 ${gw}; ` : ''}ndc resolver setnetdns ${netId} "" ${dns.join(' ')} 2>/dev/null; true`)
      else {
        const net = (await sh(a, 'ip -o -4 addr show dev ' + dev)).match(/inet (\S+)/)?.[1]
        const subnet = net ? net.replace(/\.\d+\//, '.0/') : ''
        out = await tryRoot(a, [`ndc network create 100`, `ndc network interface add 100 ${dev}`, `ndc network route add 100 ${dev} 0.0.0.0/0 ${gw}`, subnet ? `ndc network route add 100 ${dev} ${subnet}` : 'true', `ndc resolver setnetdns 100 localdomain ${dns.join(' ')}`, `ndc network default set 100`, `ndc network permission network set NETWORK 100`].join('; '))
      }
      const test = await ops['net.test']({ ...a, host: 'example.com' })
      return { log: out.trim().split('\n').slice(-7), checks: test.checks }
    },

    /* ---------- ADB tools ---------- */
    async 'adb.shell'(a) {
      if (!allowShell()) throw new Error('The shell is switched off on this computer (companion started with --no-shell).')
      const cmd = String(a.command ?? '').slice(0, 4000); if (!cmd.trim()) throw new Error('Type a command.')
      const t = Date.now()
      try { const { stdout, stderr } = await shell(serialOf(a), cmd, int(a.timeout ?? 60, 1, 600) * 1000); return { output: clip(stdout + (stderr ? `\n${stderr}` : '')), code: 0, ms: Date.now() - t } }
      catch (e) { return { output: clip(`${e.stdout ?? ''}${e.stderr ?? ''}` || e.message), code: e.code ?? 1, ms: Date.now() - t } }
    },
    async 'adb.logcat'(a) {
      const level = /^[VDIWEF]$/.test(String(a.level)) ? a.level : 'I'
      const lines = int(a.lines ?? 300, 10, 5000)
      const out = await sh(a, `logcat -d -v time -t ${lines} *:${level}`, 30_000)
      const f = String(a.filter ?? '').toLowerCase()
      return { lines: out.split('\n').filter((l) => l && (!f || l.toLowerCase().includes(f))).slice(-lines) }
    },
    async 'adb.logcat.clear'(a) { await sh(a, 'logcat -c'); return { ok: true } },
    async 'adb.props'(a) {
      const out = await sh(a, 'getprop')
      return { props: out.split('\n').map((l) => l.match(/^\[([^\]]+)\]: \[(.*)\]$/)).filter(Boolean).map((m) => ({ key: m[1], value: m[2] })) }
    },
    async 'adb.reboot'(a) {
      const mode = ['recovery', 'bootloader'].includes(a.mode) ? [a.mode] : []
      await adb(serialOf(a), 'reboot', ...mode); return { rebooting: a.mode ?? 'normal' }
    },
  }
  return ops
}
