// One fresh ordinary kernel per invocation, plus the independently built
// checkpoint overlay. Child processes release their entire Wasm working set.
// --recursive adds the recursive compiler check; --full adds it and the hosted
// suite; --recursive-only runs that check alone and --hosted=<i>/<n> only slice i of
// n of the hosted suite, each on a kernel of its own (CI's jobs:
// .github/workflows/self-compile.yml); --touched=<ref> runs the
// hosted suite's files that changed since the merge base of HEAD and <ref>, on a kernel
// of its own (the landing check: a change to a test is seen hosted before CI sees it).
//
// A run's jobs share one build: --build=<dir> builds the kernel into <dir> (jz.wasm, and
// jz.wasm.json: what it was built from, its bytes' hash) and runs nothing, and
// JZ_BOOTSTRAP_KERNEL=<dir>/jz.wasm has any other mode take that kernel for its fresh one.
// It is taken only where it was built from this tree as it stands (the commit and every
// tracked change over it) and its bytes are the ones written: never a kernel of another
// state, never dist/.
//
// The hosted suite is every file `node test/index.js --suite=all` runs on the
// kernel (JZ_TEST_TARGET=jz.wasm), each in a process of its own: every compile there
// takes a fresh kernel instance, so the compiler under test carries nothing from one
// file to the next, and a file can no longer lean on host state an earlier file left
// (a test that reads the host compiler's session compiles in-process first). The
// slices pack the files by their measured seconds (test/hosted-costs.json, _jobs.js
// slices), every file in exactly one; a slice runs its dearest files first, over the
// idle cores or JZ_TEST_JOBS. A fresh process runs the kernel's baseline-tier code,
// whose frames are larger than the optimized code a long process reaches: there
// splice.js's sum of 90 calls needs between 984 KB (V8's default stack) and 1100 KB,
// so a hosted file gets twice the default.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { privateBuild } from '../scripts/private-build.mjs'
import { kernelHash } from './_shared-kernel.js'
import { slices, measured } from './_jobs.js'
import { runTasks, legEnv, suiteJobs } from '../scripts/test-tasks.mjs'

const args = process.argv.slice(2), [mode] = args
const slice = /^--hosted=([1-9]\d*)\/([1-9]\d*)$/.exec(mode ?? '')
const touched = /^--touched=(.+)$/.exec(mode ?? '')?.[1]
const into = /^--build=(.+)$/.exec(mode ?? '')?.[1], handed = process.env.JZ_BOOTSTRAP_KERNEL
if (args.length > 1 || mode && !['--full', '--recursive', '--recursive-only'].includes(mode) && !(slice && +slice[1] <= +slice[2]) && !touched && !into)
  throw new Error('Usage: node test/bootstrap.mjs [--full|--recursive|--recursive-only|--hosted=<i>/<n>|--touched=<ref>|--build=<dir>]')
if (into && handed) throw new Error('bootstrap: --build makes a kernel, and takes none (JZ_BOOTSTRAP_KERNEL is set)')
const root = fileURLToPath(new URL('..', import.meta.url))
const git = a => { const g = spawnSync('git', a, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 }); if (g.status !== 0) throw new Error(`git ${a.join(' ')}: ${g.stderr}`); return g.stdout }
// What a kernel is built from: the commit, and every tracked change over it.
const treeState = () => kernelHash(Buffer.from(git(['rev-parse', 'HEAD']) + git(['diff', 'HEAD', '--binary'])))
// The run's kernel: built here, or the one a job before built from this tree.
function kernel() {
  if (!handed) {
    console.log('bootstrap: building a fresh compiler (no dist cache)')
    const built = privateBuild(root, 'scripts/self-compile-build.mjs', [], { label: 'bootstrap build' })
    console.log(`bootstrap: built ${built.bytes.length} bytes in ${(built.ms / 1000).toFixed(1)}s`)
    return built.bytes
  }
  const bytes = readFileSync(handed), made = JSON.parse(readFileSync(handed + '.json', 'utf8'))
  if (made.tree !== treeState()) throw new Error(`bootstrap: ${handed} was built from another state of the tree`)
  if (made.sha256 !== kernelHash(bytes)) throw new Error(`bootstrap: ${handed} is not the bytes its build wrote`)
  new WebAssembly.Module(bytes)
  console.log(`bootstrap: the kernel a job before built from this tree, ${bytes.length} bytes`)
  return bytes
}
if (into) {
  const tree = treeState(), bytes = kernel()
  mkdirSync(into, { recursive: true })
  writeFileSync(join(into, 'jz.wasm'), bytes)
  writeFileSync(join(into, 'jz.wasm.json'), JSON.stringify({ tree, sha256: kernelHash(bytes) }) + '\n')
  process.exit(0)
}
const hosted = { JZ_TEST_TARGET: 'jz.wasm' }

// The files of the hosted slice, or of the change, dearest first; none unless asked.
function hostedFiles() {
  if (mode !== '--full' && !slice && !touched) return []
  const r = spawnSync(process.execPath, ['test/index.js', '--suite=all', '--list'], { cwd: root, encoding: 'utf8', env: { ...process.env, ...legEnv(hosted) } })
  if (r.error || r.status !== 0) throw new Error(`hosted suite listing failed\n${r.error?.message || r.stderr}`)
  const all = r.stdout.trim().split('\n').filter(Boolean)
  const cost = measured(all, JSON.parse(readFileSync(new URL('./hosted-costs.json', import.meta.url), 'utf8')).seconds)
  if (touched) {
    const base = git(['merge-base', 'HEAD', touched]).trim()
    const names = new Set(git(['diff', '--name-only', base, '--', 'test/']).trim().split('\n').map(p => /^test\/([^/]+)\.js$/.exec(p)?.[1]).filter(Boolean))
    const files = all.filter(f => names.has(f))
    console.log(`bootstrap: the hosted suite's files touched since ${base.slice(0, 9)} (${touched}): ${files.length} of ${all.length}${files.length ? ', ' + files.join(' ') : ''}`)
    return files.toSorted((a, b) => cost(b) - cost(a))
  }
  const [i, n] = slice ? [+slice[1], +slice[2]] : [1, 1]
  const { files, weight } = slices(all, cost, n)[i - 1]
  console.log(`bootstrap: hosted suite slice ${i}/${n}: ${files.length} of ${all.length} files, ${Math.round(weight / 60)} min of measured file time`)
  return files.toSorted((a, b) => cost(b) - cost(a))
}

const files = hostedFiles()
if (touched && !files.length) process.exit(0)
const dir = mkdtempSync(join(tmpdir(), 'jz-bootstrap-'))
let failed = false
try {
  const bytes = kernel(), path = join(dir, 'jz.wasm')
  writeFileSync(path, bytes)
  const shared = { JZ_SELF_TEST_KERNEL: path, JZ_SELF_TEST_KERNEL_SHA256: kernelHash(bytes) }
  const parity = { name: 'kernel-parity', args: ['test/index.js', 'kernel-parity', 'kernel-oracle'], env: legEnv({ ...shared, JZ_TEST_SWEEP: '1' }) }
  const recursive = { name: 'recursive', args: ['scripts/kernel-gate.mjs', '--kernel', path, '--gate', 'recursive'], env: legEnv() }
  // (--touched: the landing check's test:self does the round trip)
  const parts = slice ? [] : touched ? [parity] : mode === '--recursive-only' ? [recursive] : [
    { name: 'self-roundtrip', args: ['test/index.js', 'self-compile'], env: legEnv(shared) },
    parity,
    { name: 'checkpoint', args: ['test/index.js', 'self-checkpoint'], env: legEnv(shared) },
    ...(mode ? [recursive] : []),
  ]
  const suite = files.map(f => ({ name: `hosted-${f}`, args: ['--stack-size=1968', 'test/index.js', f], env: legEnv({ ...hosted, JZ_KERNEL: path }) }))
  const results = parts.length ? await runTasks(parts, { jobs: 1, cwd: root, timeout: 14_400_000 }) : []
  if (suite.length) results.push(...await runTasks(suite, { jobs: suiteJobs(process.env.JZ_TEST_JOBS || undefined, suite.length), cwd: root }))
  failed = results.some(r => r.code !== 0)
} finally { rmSync(dir, { recursive: true, force: true }) }
process.exitCode = failed ? 1 : 0
