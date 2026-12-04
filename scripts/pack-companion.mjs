// Builds public/downloads/desknoty-companion.zip from companion/ (no node_modules).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { zipSync } from 'fflate'
const files = ['companion.mjs', 'package.json', 'README.md', 'start-windows.bat']
const out = {}
for (const f of files) out[`desknoty-companion/${f}`] = new Uint8Array(readFileSync(new URL(`../companion/${f}`, import.meta.url)))
mkdirSync(new URL('../public/downloads/', import.meta.url), { recursive: true })
writeFileSync(new URL('../public/downloads/desknoty-companion.zip', import.meta.url), zipSync(out, { level: 9 }))
console.log('Wrote public/downloads/desknoty-companion.zip')
