/**
 * Desknoty Creator: boots the real API on a throwaway database and checks
 * the Pro gate, unlimited saving, privacy between accounts, the bin (nothing
 * is deleted automatically), the activity log, companion pairing and the
 * secure live relay. Run with: npm run test:creator
 */
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import WebSocket from 'ws'

const tmp = mkdtempSync(join(tmpdir(), 'creator-'))
const PORT = 4100 + Math.floor(Math.random() * 90)
const BASE = `http://127.0.0.1:${PORT}`; const ORIGIN = `http://localhost:${PORT}`
const DB = join(tmp, 'c.db')
let failures = 0
const check = (label: string, ok: boolean, detail = '') => { if (ok) console.log(`  PASS  ${label}`); else { failures++; console.log(`  FAIL  ${label} ${detail}`) } }

function start(): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
    env: { ...process.env, NODE_ENV: 'development', BETTER_AUTH_URL: ORIGIN, BETTER_AUTH_SECRET: 'e'.repeat(64), DATABASE_PATH: DB, MAILBOX_DIR: join(tmp, 'mb'), API_PORT: String(PORT), SMTP_HOST: '', ADMIN_EMAILS: '', REQUIRE_EMAIL_VERIFICATION: 'false', STRIPE_SECRET_KEY: '', STRIPE_TEST_SECRET_KEY: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''; child.stdout!.on('data', (d) => (log += d)); child.stderr!.on('data', (d) => (log += d))
  return new Promise((res, rej) => { const t = setInterval(() => { if (log.includes('listening')) { clearInterval(t); res(child) } }, 100); child.once('exit', (c) => { clearInterval(t); rej(new Error(`server exited ${c}\n${log}`)) }) })
}
let ip = 0
async function req(method: string, path: string, body?: unknown, cookie = '') {
  ip++
  const res = await fetch(`${BASE}${path}`, { method, headers: { origin: ORIGIN, 'x-forwarded-for': `10.2.${ip >> 8}.${ip & 255}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(cookie ? { cookie } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) })
  const text = await res.text(); let json: any = null; try { json = JSON.parse(text) } catch { /* */ }
  return { status: res.status, json, cookies: res.headers.getSetCookie().map((c) => c.split(';')[0]).filter((c) => !c.endsWith('=')).join('; ') }
}
const signUp = (email: string) => req('POST', '/api/auth/sign-up/email', { name: email, email, password: 'a-long-enough-password' })

const server = await start()
try {
  const a = await signUp('a@creator.test'); const b = await signUp('b@creator.test'); const free = await signUp('f@creator.test')
  new Database(DB).prepare("UPDATE \"user\" SET plan = 'pro' WHERE email IN ('a@creator.test', 'b@creator.test')").run()

  console.log('\n  Access')
  check('Free accounts cannot reach Creator', (await req('GET', '/api/creator/items/phone', undefined, free.cookies)).status === 403)
  check('signed-out requests are refused', (await req('GET', '/api/creator/items/phone')).status === 401)
  check('Pro accounts get in', (await req('GET', '/api/creator/access', undefined, a.cookies)).status === 200)

  console.log('\n  Projects and phones')
  const p = (await req('POST', '/api/creator/items/project', { name: 'Alpha' }, a.cookies)).json.items[0]
  const many = await req('POST', '/api/creator/items/phone', { name: 'P', projectId: p.id, count: 100, data: { cores: 2 } }, a.cookies)
  const more = await req('POST', '/api/creator/items/phone', { name: 'Q', projectId: p.id, count: 100 }, a.cookies)
  const all = (await req('GET', '/api/creator/items/phone', undefined, a.cookies)).json.items
  check('saving 200 phone profiles works (no limit)', many.status === 201 && more.status === 201 && all.length === 200, `got ${all.length}`)
  const ren = await req('PATCH', `/api/creator/items/project/${p.id}`, { name: 'Alpha 2' }, a.cookies)
  check('rename', ren.json?.item?.name === 'Alpha 2')
  const dup = await req('POST', `/api/creator/items/project/${p.id}/duplicate`, undefined, a.cookies)
  const dupPhones = (await req('GET', '/api/creator/items/phone', undefined, a.cookies)).json.items.filter((x: any) => x.projectId === dup.json.item.id)
  check('duplicating a project copies its phones', dupPhones.length === 200, `got ${dupPhones.length}`)
  const auto = await req('PATCH', `/api/creator/items/phone/${all[0].id}`, { data: { cores: 4, notes: 'hello' } }, a.cookies)
  check('autosave stores settings', auto.json?.item?.data?.notes === 'hello')
  check('a phone cannot be moved into someone else\'s project', (await req('POST', '/api/creator/items/phone', { name: 'X', projectId: 'nope' }, a.cookies)).status === 400)

  console.log('\n  Privacy')
  const bList = (await req('GET', '/api/creator/items/phone', undefined, b.cookies)).json.items
  check('another Pro account sees none of them', bList.length === 0)
  check('another account cannot rename them', (await req('PATCH', `/api/creator/items/phone/${all[0].id}`, { name: 'hacked' }, b.cookies)).status === 404)
  check('another account cannot delete them', (await req('DELETE', `/api/creator/items/phone/${all[0].id}`, undefined, b.cookies)).status === 404)
  check('another account cannot use their project', (await req('POST', '/api/creator/items/phone', { name: 'X', projectId: p.id }, b.cookies)).status === 400)

  console.log('\n  Bin (nothing is deleted automatically)')
  await req('DELETE', `/api/creator/items/phone/${all[1].id}`, undefined, a.cookies)
  const bin = (await req('GET', '/api/creator/items/phone?bin=1', undefined, a.cookies)).json.items
  check('delete moves to the bin', bin.length === 1 && bin[0].id === all[1].id)
  const row = new Database(DB).prepare('SELECT COUNT(*) n FROM creator_item WHERE id = ?').get(all[1].id) as { n: number }
  check('the row still exists in the database', row.n === 1)
  await req('POST', `/api/creator/items/phone/${all[1].id}/restore`, undefined, a.cookies)
  check('restore brings it back', (await req('GET', '/api/creator/items/phone', undefined, a.cookies)).json.items.some((x: any) => x.id === all[1].id))

  console.log('\n  Activity log')
  const acts = (await req('GET', '/api/creator/activity', undefined, a.cookies)).json.items.map((x: any) => x.action)
  check('actions are logged', ['phone.create', 'project.rename', 'project.duplicate', 'phone.delete', 'phone.restore'].every((x) => acts.includes(x)), acts.join(','))
  check('logs are private', (await req('GET', '/api/creator/activity', undefined, b.cookies)).json.items.length === 0)

  console.log('\n  Desktop companion')
  const code = (await req('POST', '/api/creator/computers/pairing', undefined, a.cookies)).json.code
  const paired = await req('POST', '/api/creator-companion/pair', { code, name: 'Test PC' })
  check('pairing code gives a computer key', paired.status === 200 && typeof paired.json.token === 'string')
  check('a pairing code works only once', (await req('POST', '/api/creator-companion/pair', { code })).status === 400)
  check('a made-up code is refused', (await req('POST', '/api/creator-companion/pair', { code: 'ABCDEF1234' })).status === 400)
  const stored = new Database(DB).prepare('SELECT "tokenHash" FROM creator_computer').get() as { tokenHash: string }
  check('only a hash of the key is stored', stored.tokenHash !== paired.json.token && stored.tokenHash.length === 64)
  const wsOpen = (path: string, headers: Record<string, string>) => new Promise<WebSocket | number>((res) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${path}`, { headers })
    ws.on('open', () => res(ws)); ws.on('unexpected-response', (_q, r) => res(r.statusCode ?? 0)); ws.on('error', () => res(0))
  })
  check('a wrong companion key is refused', (await wsOpen('/api/creator/ws/companion', { Authorization: 'Bearer nope' })) === 401)
  check('a Free browser cannot open the live link', (await wsOpen('/api/creator/ws/browser', { Cookie: free.cookies })) === 403)
  const comp = await wsOpen('/api/creator/ws/companion', { Authorization: `Bearer ${paired.json.token}` }) as WebSocket
  const compSeen: any[] = []
  comp.on('message', (m) => { const x = JSON.parse(String(m)); compSeen.push(x); if (x.t === 'req') comp.send(JSON.stringify({ t: 'res', id: x.id, to: x.from, ok: true, data: { echo: x.op } })) })
  const brA = await wsOpen('/api/creator/ws/browser', { Cookie: a.cookies }) as WebSocket
  const brB = await wsOpen('/api/creator/ws/browser', { Cookie: b.cookies }) as WebSocket
  const ask = (ws: WebSocket, op: string, args: Record<string, unknown> = {}) => new Promise<any>((res) => { const id = Math.random().toString(36); ws.on('message', (m) => { const x = JSON.parse(String(m)); if (x.id === id) res(x) }); ws.send(JSON.stringify({ t: 'req', id, computerId: paired.json.computerId, op, args })); setTimeout(() => res(null), 3000) })
  check('the owner reaches their computer', (await ask(brA, 'system.info'))?.data?.echo === 'system.info')
  check('another account cannot reach it', (await ask(brB, 'system.info'))?.error === 'That computer is offline.')
  check('commands outside the allowed list are dropped', (await ask(brA, 'shell.anything')) === null)
  // Phase 3 operations pass the allow-list
  const p3 = ['mirror.start', 'mirror.touch', 'apps.details', 'app.uninstall', 'files.list', 'files.upload', 'net.info', 'net.repair', 'adb.shell', 'adb.logcat', 'clipboard.get']
  const p3ok = await Promise.all(p3.map(async (op) => (await ask(brA, op, { serial: 'emulator-5554' }))?.data?.echo === op))
  check('Phase 3 operations reach the computer', p3ok.every(Boolean), p3.filter((_, i) => !p3ok[i]).join(','))
  check('another account cannot run a shell on it', (await ask(brB, 'adb.shell', { serial: 'x', command: 'id' }))?.error === 'That computer is offline.')
  await ask(brA, 'adb.shell', { serial: 'emulator-5554', command: 'pm list packages -3' })
  await new Promise((r) => setTimeout(r, 300))
  const acts2 = (await req('GET', '/api/creator/activity', undefined, a.cookies)).json.items as any[]
  check('shell commands are written to the activity log', acts2.some((x) => x.action === 'phone.adb.shell' && x.detail.includes('pm list packages -3')))
  check('touch and screen reads are not logged', !acts2.some((x) => /mirror\.touch|apps\.details|files\.list/.test(x.action)))
  brA.close(); await new Promise((r) => setTimeout(r, 400))
  check('closing a browser tab tells the computer to stop its streams', compSeen.some((x) => x.t === 'viewer.gone'))
  comp.close(); brB.close()
  await req('DELETE', `/api/creator/computers/${paired.json.computerId}`, undefined, a.cookies)
  check('a disconnected computer\'s key stops working', (await wsOpen('/api/creator/ws/companion', { Authorization: `Bearer ${paired.json.token}` })) === 401)

  console.log('\n  Pro billing (Stripe)')
  check('without a Stripe test key, checkout is refused and nobody is charged', (await req('POST', '/api/billing/checkout', undefined, free.cookies)).status === 403)
  check('billing status reports test mode', (await req('GET', '/api/billing/status', undefined, free.cookies)).json?.mode === 'test')
} finally {
  server.kill('SIGTERM'); rmSync(tmp, { recursive: true, force: true })
}
console.log(failures ? `\n${failures} check(s) failed.` : '\nAll checks passed.')
process.exit(failures ? 1 : 0)
