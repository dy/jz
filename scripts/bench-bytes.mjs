#!/usr/bin/env node
// The bench corpus's bytes against a base tree's: each case (the self-compile left out) at
// 'size' and 'speed', its bytes and a hash of them, here and in the tree of the base commit
// (`--base=<ref>`, the merge base with main unless named). What a change does to the output
// a landing reads here, case by case, before the bench workflow times it: a byte that moves
// where the change meant none to is the first sign of a pass that does more than it says
// (land-g's plasma lost a lift that only CI's integration suite showed). The base's hashes
// are kept in the temporary directory by commit, so landings on one base compute them once:
// `--base-rows` computes them alone, the landing check's leg before this one, so that this
// one's work is the same on a base it meets first and on one it has met.
// Exits 1 when a case the base compiles fails to compile here, or a case's size tier is no
// smaller than AssemblyScript's (past its band, where it has an exception); a moved byte is a report.
// And each case of this tree is run once at the size tier, at level 2 and at the speed tier
// (bench/_lib/run-jz-host.mjs, one pass): the three answer one checksum, or it exits 1. The bench
// times the speed tier alone, and webaudio's level-2 build ended on an exception no gate ran
// (land-c90: a dictionary allocated an object, which the speed tier's inliner happened to hide).
// The memory each pass wrote is held to the base's build of the case, at 'size' and at 'speed': one that
// writes a quarter more and a megabyte is red. What a build stops releasing executes no operator more
// and moves no byte that says so (watr's runs once kept 752 KB each, 1.25 to 1.39 of its time on x64).
// So is the work of the speed build's pass (scripts/work.mjs, the operators it executes but the free ones,
// counted where wabt is installed): one that runs a tenth more is red. jessie once ran 1.23 and threescene
// 1.36 of theirs, 1.34 to 1.51 of the time on x64, for 766 and 115 bytes more.
// Both hold one program: a case whose own text is another here (jessie is subscript's parser, watr is watr:
// a pin that moves is another program) is told with what it takes over the base's, and held to nothing.
//
//   node scripts/bench-bytes.mjs [--base=<ref>] [--cases=a,b]   the report (--cases: those alone, the base not cached)
//   node scripts/bench-bytes.mjs --base-rows [--base=<ref>]     the base's hashes into the cache, nothing else
//   node scripts/bench-bytes.mjs --hash <root> <case>...        one JSON line a case (a worker)
import { readdirSync, existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { copyOfTree, runTasks } from './test-tasks.mjs'
import { workOf } from './work.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const only = args.find(a => a.startsWith('--cases='))?.slice(8).split(',')

const cases = dir => readdirSync(join(dir, 'bench')).sort().filter(id => id !== 'jz' && existsSync(join(dir, 'bench', id, `${id}.js`)) && (!only || only.includes(id)))

// A case's whole program, its modules' texts whatever directory they stand in.
const digest = s => createHash('sha1').update(s).digest('hex').slice(0, 12)
const programOf = (compileJzAt, c, dir) => compileJzAt(c, {}, (code, { modules }) => digest([code, ...Object.values(modules)].map(t => digest(t.replaceAll(dir, ''))).sort().join()))

// (each build's one pass: the memory it wrote in `row.memory`; `run`: level 2's too, and each tier's checksum in `row.answers`)
async function hash(dir, ids, run = false) {
  const { compileJzAt } = await import(pathToFileURL(join(dir, 'bench/_lib/compile.js')))
  const tmp = mkdtempSync(join(tmpdir(), 'jz-bench-run-')), counts = spawnSync('sh', ['-c', 'command -v wasm2wat wat2wasm']).status === 0
  const answer = (row, level, w) => {
    const file = join(tmp, 'case.wasm')
    writeFileSync(file, w)
    // (this tree's runner for either build: the base's own may not tell its memory)
    const r = spawnSync(process.execPath, [join(root, 'bench/_lib/run-jz-host.mjs'), file], { encoding: 'utf8', timeout: 300000, maxBuffer: 1 << 26, env: { ...process.env, JZ_BENCH_PASSES: 'first', JZ_BENCH_MEMORY: '1' } })
    const lines = (r.stdout || '').split('\n'), line = lines.filter(l => l.startsWith('median_us=')).pop()
    const ran = r.status === 0 && line
    if (ran) row.memory[level] = +(lines.filter(l => l.startsWith('memory=')).pop()?.slice(7) ?? 0)
    if (run) row.answers[level] = ran ? line.match(/checksum=(\S+)/)[1] : `ERR exit ${r.status}: ${(r.stderr || '').trim().split('\n').pop()?.slice(0, 80)}`
    return ran
  }
  for (const id of ids) {
    const row = { id, memory: {} }, c = { id, js: join(dir, 'bench', id, `${id}.js`) }
    if (run) row.answers = {}
    const failed = e => `ERR ${String(e.message).split('\n')[0].slice(0, 100)}`
    try { row.program = programOf(compileJzAt, c, dir) } catch (e) { row.program = failed(e) }
    for (const level of ['size', 'speed']) {
      let w
      try { w = compileJzAt(c, { level }) } catch (e) { row[level] = failed(e); continue }
      row[level] = `${w.length}:${digest(w)}`
      if (answer(row, level, w) && level === 'speed' && counts) try { row.work = (await workOf(w, dir, tmp)).paid } catch (e) { row.work = failed(e) }
    }
    if (run) try { answer(row, 2, compileJzAt(c, { level: 2 })) } catch (e) { row.answers[2] = failed(e) }
    console.log(JSON.stringify(row))
  }
  rmSync(tmp, { recursive: true, force: true })
}

// Every case of `dir`, over JZ_TEST_JOBS worker processes: a Map of id to row.
async function corpus(dir, label, run = false) {
  const ids = cases(dir), jobs = Math.max(1, Math.min(Number(process.env.JZ_TEST_JOBS) || 1, ids.length))
  const parts = Array.from({ length: jobs }, (_, i) => ids.filter((_, k) => k % jobs === i))
  const logDir = mkdtempSync(join(tmpdir(), `jz-bench-bytes-${label}-`))
  const results = await runTasks(parts.map((p, i) => ({ name: `${label}-${i}`, args: [fileURLToPath(import.meta.url), run ? '--hash-run' : '--hash', dir, ...p] })), { jobs, cwd: dir, logDir })
  const rows = new Map()
  for (const r of results) for (const line of readFileSync(r.log, 'utf8').split('\n')) if (line.startsWith('{')) { const row = JSON.parse(line); rows.set(row.id, row) }
  rmSync(logDir, { recursive: true, force: true })
  if (results.some(r => r.code)) throw new Error(`bench bytes: a ${label} worker failed`)
  return rows
}

const git = (...a) => {
  const r = spawnSync('git', a, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 30 })
  if (r.status !== 0) throw new Error(`git ${a.join(' ')}: ${r.stderr.trim()}`)
  return r.stdout.trim()
}

const baseRef = () => args.find(a => a.startsWith('--base='))?.slice(7) || git('merge-base', 'HEAD', 'main')
// The base commit's rows: from the cache, else hashed in a copy of its tree.
async function baseRows(ref) {
  const sha = git('rev-parse', ref), cache = join(tmpdir(), `jz-bench-rows-${sha}.jsonl`)
  if (existsSync(cache) && !only) return { sha, cached: true, rows: new Map(readFileSync(cache, 'utf8').trim().split('\n').map(l => JSON.parse(l)).map(r => [r.id, r])) }
  const dir = copyOfTree(sha, root, 'jz-bench-base-')
  try {
    const rows = await corpus(dir, 'base')
    if (!only) writeFileSync(cache, [...rows.values()].map(r => JSON.stringify(r)).join('\n') + '\n')
    return { sha, rows }
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

const bytes = s => Number(String(s).split(':')[0])
const err = s => String(s).startsWith('ERR')
const oneProgram = (was, now) => was?.program === now.program

// Two corpora's rows (id to { size, speed }, each `<bytes>:<hash>` or `ERR ...`): the cases
// that moved, those that no longer compile, the byte sums of the cases both compile, a line each.
export function compareRows(base, here) {
  let moved = 0, broken = 0
  const sum = { size: [0, 0], speed: [0, 0] }, lines = []
  for (const [id, now] of here) {
    const was = base.get(id)
    if (!was) { lines.push(`${id}: a new case, size ${now.size}, speed ${now.speed}`); continue }
    for (const level of ['size', 'speed']) if (!err(was[level]) && !err(now[level])) { sum[level][0] += bytes(was[level]); sum[level][1] += bytes(now[level]) }
    if (was.size === now.size && was.speed === now.speed) continue
    moved++
    if ((err(now.size) && !err(was.size)) || (err(now.speed) && !err(was.speed))) broken++
    const d = level => err(now[level]) || err(was[level]) ? `${was[level]} -> ${now[level]}`
      : `${bytes(now[level]) - bytes(was[level]) >= 0 ? '+' : ''}${bytes(now[level]) - bytes(was[level])}${bytes(now[level]) === bytes(was[level]) && now[level] !== was[level] ? ' (same size, other bytes)' : ''}`
    lines.push(`${id}: size ${d('size')}, speed ${d('speed')}`)
  }
  return { moved, broken, sum, lines }
}

// The size tier's bytes against AssemblyScript's, case by case: `as`, a Map of id to the bytes of
// its port's size build; `excepted`, a Map of id to a size exception (bench/claims.mjs). A case is
// smaller than AssemblyScript's or within its exception's band, as the bench workflow's gate has
// it (test/bench.js): a line for each that is not.
export function sizeBands(here, as, excepted) {
  const lines = []
  for (const [id, row] of here) {
    const a = as.get(id), e = excepted.get(id)
    if (!(a > 0) || err(row.size)) continue
    const j = bytes(row.size)
    if (e ? j / a > e.band : j >= a) lines.push(`${id}: ${j} B is ${(j / a).toFixed(3)} of AssemblyScript's ${a}${e ? `, past the ${e.band} of its exception` : ''}`)
  }
  return lines
}

/** The cases whose tiers do not answer one checksum (`row.answers`: a tier to the checksum of its one
 *  pass, or `ERR …` where the run failed), a line each; a row that was not run is none. */
export function tiersApart(here) {
  const lines = []
  for (const [id, row] of here) {
    const a = row.answers ?? {}, seen = [...new Set(Object.values(a))]
    if (seen.length > 1 || seen.some(v => String(v).startsWith('ERR'))) lines.push(`${id}: size answers ${a.size}, level 2 ${a[2]}, speed ${a.speed}`)
  }
  return lines
}

/** The cases whose pass wrote a quarter more memory than the base's build of them, and a megabyte
 *  (`row.memory`: a tier to the bytes one pass wrote), a line each; a build that did not run is none. */
export function memoryGrown(base, here) {
  const lines = [], MB = 1 << 20
  for (const [id, row] of here) if (oneProgram(base.get(id), row)) for (const level of ['size', 'speed']) {
    const was = base.get(id)?.memory?.[level], now = row.memory?.[level]
    if (was != null && now > was * 1.25 && now > was + MB) lines.push(`${id}: a pass at ${level} writes ${(now / MB).toFixed(1)} MB of memory, the base's ${(was / MB).toFixed(1)}`)
  }
  return lines
}

/** The cases whose pass executes a tenth more operators than the base's build of them, at 'speed'
 *  (`row.work`), a line each; a build that was not counted is none. */
export function workGrown(base, here) {
  const lines = []
  for (const [id, row] of here) {
    const was = base.get(id)?.work, now = row.work
    if (oneProgram(base.get(id), row) && was > 0 && now > was * 1.1) lines.push(`${id}: a pass at speed runs ${now} operators, ${(now / was).toFixed(3)} of the base's ${was}`)
  }
  return lines
}

/** The cases whose program is another than the base's (`row.program`), a line each with its operators over the base's:
 *  two programs' memory and operators say nothing of the compiler. */
export function otherPrograms(base, here) {
  const lines = []
  for (const [id, row] of here) {
    const was = base.get(id)
    if (was && !oneProgram(was, row)) lines.push(`${id}: another program than the base's${was.work > 0 && row.work > 0 ? `, ${(row.work / was.work).toFixed(3)} of its operators` : ''}`)
  }
  return lines
}

/** The cases whose operators could not be counted where the tools are installed (`row.work` an `ERR …`),
 *  a line each: the comparison above says nothing of them. */
export const uncounted = here => [...here].filter(([, row]) => err(row.work)).map(([id, row]) => `${id}: its operators were not counted: ${row.work.slice(4)}`)

if (args[0] === '--hash' || args[0] === '--hash-run') await hash(args[1], args.slice(2), args[0] === '--hash-run')
else if (process.argv[1] === fileURLToPath(import.meta.url) && args.includes('--base-rows')) {
  const ref = baseRef(), t0 = performance.now()
  const { sha, rows, cached } = await baseRows(ref)
  console.log(`bench base ${sha.slice(0, 9)} (${ref}): ${rows.size} cases, ${cached ? 'hashed before' : `hashed in ${Math.round((performance.now() - t0) / 1000)} s`}`)
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const ref = baseRef()
  const t0 = performance.now()
  const { sha, rows: base } = await baseRows(ref), here = await corpus(root, 'head', true)
  const { moved, broken, sum, lines } = compareRows(base, here)
  // The bench workflow's gate holds the size tier to AssemblyScript's bytes hours after a landing;
  // read here by the bytes the weekly dataset has for each port, a change that takes a case past
  // them is red before it lands (the size tier's release walk took arraydowngrade past its band
  // at land-c35, and the gate stood red through two more landings).
  const dataset = join(root, 'bench/results-ci.json')
  let past = [], held = ''
  if (existsSync(dataset)) {
    const { exceptionsOf } = await import(pathToFileURL(join(root, 'bench/claims.mjs')))
    const as = new Map(Object.entries(JSON.parse(readFileSync(dataset, 'utf8')).cases).map(([id, c]) => [id, c.targets?.as?.status == null ? c.targets?.as?.bytes : 0]))
    past = sizeBands(here, as, exceptionsOf('size'))
    held = `; ${[...here.keys()].filter(id => as.get(id) > 0).length} cases against AssemblyScript's size, ${past.length} not smaller or past a band`
  }
  console.log(`bench bytes against ${sha.slice(0, 9)} (${ref}): ${here.size} cases, moved ${moved}, ${broken} no longer compiling; size ${sum.size[0]} -> ${sum.size[1]} (${sum.size[1] - sum.size[0]}), speed ${sum.speed[0]} -> ${sum.speed[1]} (${sum.speed[1] - sum.speed[0]}); ${Math.round((performance.now() - t0) / 1000)} s${held}`)
  const apart = tiersApart(here), grown = memoryGrown(base, here), worked = workGrown(base, here), untold = uncounted(here)
  const ratios = [...here].map(([id, r]) => r.work / base.get(id)?.work).filter(r => r > 0)
  console.log(`  ${here.size} cases run at size, level 2 and speed: ${apart.length} with tiers apart, ${grown.length} in more memory than the base's`)
  console.log(ratios.length ? `  the operators of ${ratios.length} at speed, over the base's: ${Math.exp(ratios.reduce((s, r) => s + Math.log(r), 0) / ratios.length).toFixed(4)} (geomean), ${worked.length} past a tenth more`
    : '  no operators counted: wasm2wat and wat2wasm (wabt) are not installed')
  for (const l of [...lines, ...otherPrograms(base, here)]) console.log(`  ${l}`)
  for (const l of past) console.log(`  ${l}`)
  for (const l of apart) console.log(`  ${l}`)
  for (const l of grown) console.log(`  ${l}`)
  for (const l of worked) console.log(`  ${l}`)
  for (const l of untold) console.log(`  ${l}`)
  process.exitCode = broken || past.length || apart.length || grown.length || worked.length || untold.length ? 1 : 0
}
