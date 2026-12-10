#!/usr/bin/env node
// What each named pass does to the bench corpus: every case (the self-compile left out) built at
// 'speed' and 'size' with one pass of src/passes.js PASS_NAMES switched off, its bytes and a hash
// of them against the build with nothing switched off. A pass whose absence moves no byte of any
// case does nothing there: another pass covers it, or only the kernel that pins it meets it.
// Bytes, not time: a pass that moves bytes may still cost or save nothing at run time; one that
// moves none changes nothing at all.
//
//   node scripts/ablate.mjs [--shard=<i>/<n>] [--passes=a,b] [--cases=a,b] [--jobs=<n>]   a JSON line a pass
//   node scripts/ablate.mjs --one --pass=<name|-> <case>...                                a JSON line a case (a worker)
import { readdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { cpus } from 'node:os'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { PASS_NAMES } from '../src/passes.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const arg = (name) => process.argv.find(a => a.startsWith(`--${name}=`))?.slice(name.length + 3)
const LEVELS = ['speed', 'size']

if (process.argv.includes('--one')) {
  const { compileJzAt } = await import('../bench/_lib/compile.js')
  const pass = arg('pass'), ids = process.argv.slice(2).filter(a => !a.startsWith('--'))
  for (const id of ids) {
    const row = { id }
    for (const level of LEVELS) {
      try {
        const w = compileJzAt({ id, js: join(root, 'bench', id, `${id}.js`) }, pass === '-' ? { level } : { level, [pass]: false })
        row[level] = `${w.length}:${createHash('sha1').update(w).digest('hex').slice(0, 12)}`
      } catch (e) { row[level] = `ERR ${String(e.message).split('\n')[0].slice(0, 100)}` }
    }
    console.log(JSON.stringify(row))
  }
  process.exit(0)
}

const only = arg('cases')?.split(',')
const ids = readdirSync(join(root, 'bench')).sort().filter(id => id !== 'jz' && existsSync(join(root, 'bench', id, `${id}.js`)) && (!only || only.includes(id)))
const jobs = Math.max(1, Math.min(Number(arg('jobs')) || cpus().length, ids.length))
const [si, sn] = (arg('shard') || '1/1').split('/').map(Number)
const passes = (arg('passes')?.split(',') ?? PASS_NAMES).filter((_, k) => k % sn === si - 1)

const worker = (pass, part) => new Promise((done) => {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--one', `--pass=${pass}`, ...part], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] })
  let out = '', errOut = ''
  child.stdout.on('data', d => { out += d })
  child.stderr.on('data', d => { errOut += d })
  const timer = setTimeout(() => child.kill('SIGKILL'), 30 * 60 * 1000)
  child.on('close', (code) => {
    clearTimeout(timer)
    const rows = out.split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l))
    const got = new Set(rows.map(r => r.id))
    for (const id of part) if (!got.has(id)) rows.push({ id, speed: `ERR worker exit ${code}: ${errOut.trim().split('\n').pop()?.slice(0, 80)}`, size: 'ERR worker' })
    done(rows)
  })
})
const corpus = async (pass) => {
  const parts = Array.from({ length: jobs }, (_, i) => ids.filter((_, k) => k % jobs === i))
  return new Map((await Promise.all(parts.map(p => worker(pass, p)))).flat().map(r => [r.id, r]))
}

const bytes = s => Number(String(s).split(':')[0])
const base = await corpus('-')
console.log(JSON.stringify({ pass: '-', cases: ids.length, speed: [...base.values()].reduce((a, r) => a + (bytes(r.speed) || 0), 0), size: [...base.values()].reduce((a, r) => a + (bytes(r.size) || 0), 0), errs: [...base.values()].filter(r => String(r.speed).startsWith('ERR') || String(r.size).startsWith('ERR')).map(r => r.id) }))
for (const pass of passes) {
  const t0 = Date.now(), rows = await corpus(pass), line = { pass, moved: 0, speed: [], size: [], errs: [] }
  for (const [id, was] of base) {
    const now = rows.get(id)
    let moved = false
    for (const level of LEVELS) {
      if (now[level] === was[level]) continue
      moved = true
      if (String(now[level]).startsWith('ERR') || String(was[level]).startsWith('ERR')) line.errs.push(`${id}@${level}: ${now[level]}`)
      else line[level].push([id, bytes(now[level]) - bytes(was[level])])
    }
    if (moved) line.moved++
  }
  line.secs = Math.round((Date.now() - t0) / 1000)
  console.log(JSON.stringify(line))
}
