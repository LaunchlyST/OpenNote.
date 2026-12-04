// Builds public/downloads/desknoty-companion.zip from companion/ (no node_modules).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { zipSync } from 'fflate'
const files = ['companion.mjs', 'scrcpy.mjs', 'manage.mjs', 'phones.mjs', 'media.mjs', 'render.mjs', 'ai.mjs', '.npmrc', 'scrcpy-server', 'THIRD_PARTY.md', 'package.json', 'README.md', 'start-windows.bat', 'install-windows.ps1']
const out = {}
for (const f of files) {
  const raw = readFileSync(new URL(`../companion/${f}`, import.meta.url))
  // cmd.exe needs CRLF line endings in .bat files, whatever line endings git checked out.
  out[`desknoty-companion/${f}`] = f.endsWith('.bat') ? new TextEncoder().encode(raw.toString('utf8').replace(/\r?\n/g, '\r\n')) : new Uint8Array(raw)
}
mkdirSync(new URL('../public/downloads/', import.meta.url), { recursive: true })
writeFileSync(new URL('../public/downloads/desknoty-companion.zip', import.meta.url), zipSync(out, { level: 9 }))
console.log('Wrote public/downloads/desknoty-companion.zip')
