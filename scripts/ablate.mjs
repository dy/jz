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
//
// And what it does to time (`--time`): a case's 'speed' build beside the build with each pass off that
// moves its bytes (`--pairs=<file>`: { case: [pass, ...] }, read off the lines above), each run as the
// bench runs a jz module (bench/_lib/run-jz-host.mjs, the pass rule), the builds in turn round after
// round, one process at a time. A line a case: the builds whose bytes are the same are one, its
// time each round, its checksum (a pass switched off that changes the answer is a fault found) and
// the median over the rounds of its time over the plain build's of the same round.
//
//   node scripts/ablate.mjs --time --pairs=<file> [--shard=<i>/<n>] [--rounds=5] [--cases=a,b]
import { readdirSync, existsSync, readFileSync, writeFileSync, mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { cpus, tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { spawn, spawnSync } from 'node:child_process'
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

if (process.argv.includes('--time')) {
  const { compileJzAt } = await import('../bench/_lib/compile.js')
  const pairs = JSON.parse(readFileSync(arg('pairs'), 'utf8')), rounds = Number(arg('rounds')) || 5
  const [ti, tn] = (arg('shard') || '1/1').split('/').map(Number), pick = arg('cases')?.split(',')
  const cases = Object.keys(pairs).sort().filter(id => !pick || pick.includes(id)).filter((_, k) => k % tn === ti - 1)
  const dir = mkdtempSync(join(tmpdir(), 'jz-ablate-')), cpu = cpus()[0]?.model ?? '?'
  const median = (a) => { const b = a.slice().sort((x, y) => x - y); return b.length ? b[b.length >> 1] : NaN }
  const run = (file) => {
    const r = spawnSync(process.execPath, [join(root, 'bench/_lib/run-jz-host.mjs'), file], { encoding: 'utf8', timeout: 180000 })
    const lines = (r.stdout || '').split('\n').filter(l => l.startsWith('median_us=')), last = lines[lines.length - 1]
    if (r.status !== 0 || !last) return { err: `exit ${r.status}: ${(r.stderr || '').trim().split('\n').pop()?.slice(0, 100)}` }
    return { us: Number(last.match(/median_us=(\S+)/)[1]), checksum: last.match(/checksum=(\S+)/)[1] }
  }
  for (const id of cases) {
    const c = { id, js: join(root, 'bench', id, `${id}.js`) }, builds = new Map()
    const add = (pass) => {
      try {
        const w = compileJzAt(c, pass === '-' ? { level: 'speed' } : { level: 'speed', [pass]: false })
        const h = createHash('sha1').update(w).digest('hex').slice(0, 12)
        if (!builds.has(h)) { const file = join(dir, `${id}.${builds.size}.wasm`); writeFileSync(file, w); builds.set(h, { passes: [], bytes: w.length, file, us: [], checksums: new Set(), errs: [] }) }
        builds.get(h).passes.push(pass)
      } catch (e) { console.log(JSON.stringify({ case: id, pass, err: String(e.message).split('\n')[0].slice(0, 120) })) }
    }
    add('-')
    for (const pass of pairs[id]) add(pass)
    const all = [...builds.values()]
    for (let r = 0; r < rounds; r++) for (let k = 0; k < all.length; k++) {
      const b = all[(k + r) % all.length], t = run(b.file)
      if (t.err) b.errs.push(t.err); else { b.us[r] = t.us; b.checksums.add(t.checksum) }
    }
    const plain = all.find(b => b.passes.includes('-'))
    const row = (b) => ({ passes: b.passes, bytes: b.bytes, us: b.us, checksum: [...b.checksums].join('|'), errs: b.errs.length ? b.errs.slice(0, 2) : undefined,
      ratio: +median(b.us.map((u, r) => u / plain.us[r]).filter(Number.isFinite)).toFixed(4) })
    console.log(JSON.stringify({ case: id, cpu, plain: row(plain), off: all.filter(b => b !== plain).map(row) }))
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
