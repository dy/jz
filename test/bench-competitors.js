import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { execFileSync } from 'node:child_process'
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compile as watr } from 'watr'
import * as benchlib from '../bench/_lib/benchlib.js'
import { aotModule, bindClock } from '../bench/_lib/bloodjs.js'
import { LANE_CMDS } from '../bench/claims.mjs'

const ROOT = fileURLToPath(new URL('../', import.meta.url))

// What a stand-in compiler answers for a wasm build: a module that reads the clock by the
// import `clock` names, then prints `line`.
const wasiProgram = (line, clock) => watr(`(module
  (import "wasi_snapshot_preview1" "fd_write" (func $write (param i32 i32 i32 i32) (result i32)))
  (import ${clock} (func $clock (param i32 i64 i32) (result i32)))
  (memory (export "memory") 1)
  (data (i32.const 0) "\\10\\00\\00\\00\\${line.length.toString(16)}\\00\\00\\00")
  (data (i32.const 16) "${line.replace('\n', '\\n')}")
  (func (export "_start")
    (if (call $clock (i32.const 1) (i64.const 0) (i32.const 256)) (then (unreachable)))
    (if (i64.eqz (i64.load (i32.const 256))) (then (unreachable)))
    (drop (call $write (i32.const 1) (i32.const 0) (i32.const 1) (i32.const 8)))))`)
const WASI_CLOCK = '"wasi_snapshot_preview1" "clock_time_get"', LIBC_CLOCK = '"env" "__wasi_clock_time_get"'
const MANDELBROT = 'median_us=10 checksum=3520419621 samples=65536 stages=256 runs=21\n'

for (const id of ['scriptc', 'tslang', 'tsn']) test(`${id} bench: native artifact, source preservation, parity, failures and paired reuse`, () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz competitor '))
  try {
    const bin = join(dir, id), builds = join(dir, 'builds'), mode = join(dir, 'mode')
    // The C compiler tsn's release build would call (clang on macOS, gcc on Linux), which its version names.
    const tools = join(dir, 'tools')
    mkdirSync(tools)
    for (const cc of ['clang', 'gcc']) { writeFileSync(join(tools, cc), '#!/bin/sh\necho "cc-test 1.0"\n'); chmodSync(join(tools, cc), 0o755) }
    const json = join(dir, 'results.json')
    const hook = join(dir, 'deadline.mjs'), pid = join(dir, 'pid')
    const hang = `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(pid)}, String(process.pid)); setInterval(() => {}, 1000)`
    // Keep the real subprocess termination path, shortening only its deadline:
    // long enough for the hanging stand-in to start and write its pid on a
    // loaded machine (a second was not), short of the minute it replaces.
    writeFileSync(hook, `import cp from 'node:child_process'
import { readFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
const spawn = cp.spawnSync, exec = cp.execFileSync
const mode = readFileSync(${JSON.stringify(mode)}, 'utf8')
const deadline = (opts, ms) => {
  if (opts?.timeout !== ms || opts.killSignal !== 'SIGKILL') throw new Error('missing hard deadline')
  return mode.endsWith('-hang') ? { ...opts, timeout: 5000 } : opts
}
// A bounded build arrives wrapped in coreutils timeout(1) where the host has one:
// test the compiler call inside it, under the limit the wrapper was given.
const unwrap = (cmd, args, opts) => ['timeout', 'gtimeout'].includes(cmd.split('/').pop()) && args[0] === '-s' && args[1] === 'KILL'
  ? [args[3], args.slice(4), { ...opts, timeout: Number(args[2]) * 1000 }] : [cmd, args, opts]
cp.execFileSync = (...call) => {
  const [cmd, args, opts] = unwrap(...call)
  return exec(cmd, args, cmd === ${JSON.stringify(bin)} && !args.includes('--version') ? deadline(opts, 120_000) : opts)
}
cp.spawnSync = (cmd, args, opts) => {
  if ([cmd, ...args].some(a => a.endsWith('-${id}'))) {
    if (!cmd.endsWith('-${id}')) throw new Error('bounded executable is wrapped')
    opts = deadline(opts, 60_000)
  }
  return spawn(cmd, args, opts)
}
syncBuiltinESMExports()
`)
    writeFileSync(mode, 'ok')
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2)
if (args[0] === '--version') { console.log('${id === 'tslang' ? 'TypeScript Compiler:\\n  tslang version test' : id + ' test'}'); process.exit(0) }
const id = ${JSON.stringify(id)}
const srcPath = args.find(a => a.endsWith(id === 'tslang' ? '.ts' : '.js'))
const src = fs.readFileSync(srcPath, 'utf8')
if (/__benchGlobal|^var performance =/m.test(src) || args.includes('--dynamic')) process.exit(2)
if (id !== 'tslang' && args[0] !== 'build') process.exit(3)
// tsn: its release (C) backend, no report to its authors, its cache under the bench build directory
if (id === 'tsn' && (args[1] !== '--release' || process.env.TSN_NO_TELEMETRY !== '1' ||
  process.env.TSN_CACHE_DIR !== ${JSON.stringify(join(dir, 'build', 'tsn-cache'))})) process.exit(4)
if (id === 'tslang') {
  for (const flag of ['--emit=exe', '--opt', '--opt_level=3', '--relocation-model=pic'])
    if (!args.includes(flag)) process.exit(4)
  if (!args.some(a => a.startsWith('--obj=') && fs.existsSync(a.slice(6)))) process.exit(5)
  if (!src.includes('declare function jz_bench_now(): number;')) process.exit(6)
}
const kernel = fs.readFileSync(${JSON.stringify(join(ROOT, 'bench/alpha/alpha.js'))}, 'utf8')
const original = kernel.slice(kernel.indexOf('const W =')).replace('export let main', 'const main')
if (!src.includes(original) || !src.endsWith('main()\\n')) process.exit(7)
fs.appendFileSync(${JSON.stringify(builds)}, 'build\\n')
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8')
if (mode === 'fail') { console.error('unsupported fixture'); process.exit(8) }
if (mode === 'no-artifact') process.exit(0)
if (mode === 'compile-hang') { ${hang} }
else {
const out = args[args.indexOf('-o') + 1]
// The successful stand-in executes the actual unchanged JavaScript workload.
const body = mode === 'run-hang' ? ${JSON.stringify(hang)} : mode === 'empty' ? '' :
  mode === 'exit' ? 'console.error("runtime fixture"); process.exit(9)' :
  mode === 'wrong' ? 'console.log("median_us=10 checksum=1 samples=1 stages=1 runs=1")' :
  src.replace(/^declare function jz_bench_now[^\\n]*\\nconst performance[^\\n]*\\n/, '')
fs.writeFileSync(out, '#!/usr/bin/env node\\n' + body)
fs.chmodSync(out, 0o755)
}
`)
    chmodSync(bin, 0o755)
    const run = (args = [], compiler = bin) => execFileSync(process.execPath, [
      '--import', hook, join(ROOT, 'bench/bench.mjs'), `--targets=${id}`, '--cases=alpha', '--no-web', ...args,
    ], { cwd: ROOT, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, [id.toUpperCase() + '_BIN']: compiler,
        ...(id === 'tsn' && { PATH: `${tools}:${process.env.PATH}`, CC: '', TSN_CACHE_DIR: '' }),
        JZ_BENCH_BUILD_DIR: join(dir, 'build'), JZ_BENCH_WEB_DIR: join(dir, 'web') } })
    const read = () => JSON.parse(readFileSync(json, 'utf8'))
    run([`--json=${json}`, '--paired=1'])
    is(readFileSync(builds, 'utf8'), 'build\n', 'paired rounds compile once')
    is(existsSync(join(dir, 'web/alpha.wasm')), false, 'competitor-only data refresh needs no JZ browser build')
    is(read().cases.alpha.targets[id].parity, 'ok', 'unchanged workload matches Node oracle')
    ok(read().cases.alpha.targets[id].bytes > 0, 'artifact size is recorded')
    is(read().meta.versions[id], { tslang: 'tslang version test', tsn: 'tsn test, C compiler cc-test 1.0' }[id] ?? 'scriptc test')
    ok(read().meta.invocations[id].includes(id + ' '), 'invocation is recorded')
    const baseline = read()
    const version = baseline.meta.versions[id]
    baseline.meta.versions[id] = 'previous competitor version'
    baseline.cases.alpha.targets.v8 = { medianUs: 20, parity: 'ok' }
    baseline.meta.versions.watr = 'previous codegen version'
    baseline.meta.versions.perry = 'previous Perry version'
    for (const [state, reason] of [
      ['no-artifact', /did not produce/], ['wrong'], ['fail', /unsupported fixture/],
      ['empty', /unparseable stdout/], ['exit', /exit 9: runtime fixture/],
      ['compile-hang', /build exceeded 120s/], ['run-hang', /timeout after 60000ms/],
    ]) {
      writeFileSync(mode, state)
      writeFileSync(json, JSON.stringify(baseline))
      rmSync(pid, { force: true })
      run([`--json=${json}`, '--merge', '--allow-unanchored'])
      const result = read()
      const row = result.cases.alpha.targets[id]
      is(result.cases.alpha.targets.v8, baseline.cases.alpha.targets.v8, 'unmeasured sibling survives')
      is(result.meta.versions.watr, baseline.meta.versions.watr, 'untouched JZ keeps its actual codegen version')
      is(result.meta.versions.perry, baseline.meta.versions.perry, 'absent compiler keeps the version behind its stored rows')
      is(result.meta.versions[id], version, 'refreshed compiler records its current version')
      if (state === 'wrong') is(row.parity, 'DIFF', 'wrong answer cannot enter ratios')
      else {
        is(row.status, 'fail', `${state}: error replaces stale success`)
        ok(reason.test(row.reason), `${state}: ${row.reason}`)
        is(row.medianUs, undefined, 'failed row carries no old timing')
      }
      if (state.endsWith('-hang')) {
        const child = +readFileSync(pid, 'utf8')
        throws(() => process.kill(child, 0), /ESRCH/, `${state}: child is dead despite ignoring SIGTERM`)
      }
    }
    is(readFileSync(builds, 'utf8').trim().split('\n').length, 8, 'separate runs rebuild')
    writeFileSync(json, JSON.stringify(baseline))
    ok(run([`--json=${json}`, '--merge', '--allow-unanchored'], join(dir, 'missing')).includes(`[skip] ${id}`), 'missing compiler skips')
    is(read().cases, baseline.cases, 'missing compiler preserves all recorded cases')
    is(read().meta.versions, baseline.meta.versions, 'missing compiler preserves recorded versions')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('component bench lanes: entry deferred past build-time init, run through wasi:cli/run', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz component '))
  try {
    const json = join(dir, 'results.json'), mode = join(dir, 'mode')
    writeFileSync(mode, 'ok')
    // Stand-in builders keep the module as the "component"; the stand-in wasmtime
    // evaluates it (the WASI imports bound to node), requires that evaluation
    // alone ran nothing, then calls the exported wasi:cli/run.
    const builder = (name, check) => {
      writeFileSync(join(dir, name), `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2)
const arg = f => args[args.indexOf(f) + 1]
${check}
if (!arg('--wit').endsWith('bench.wit') || !fs.existsSync(arg('--wit'))) process.exit(3)
const src = fs.readFileSync(js, 'utf8')
if (!src.includes('export { __jzRun as run }') || /\\nmain\\(\\)\\n/.test(src)) process.exit(4)
if (fs.readFileSync(${JSON.stringify(mode)}, 'utf8') === 'fail') { console.error('unsupported fixture'); process.exit(5) }
fs.writeFileSync(arg('-o'), src)
`)
      chmodSync(join(dir, name), 0o755)
    }
    builder('componentize-qjs', `const js = arg('--js')
if (!args.includes('--sync') || !fs.readFileSync(js, 'utf8').startsWith('// console.log and performance.now for componentize-qjs')) process.exit(2)`)
    builder('jco', `const js = args[1]
if (args[0] !== 'componentize' || args.slice(args.indexOf('--disable') + 1, args.indexOf('--disable') + 3).join() !== 'http,fetch-event') process.exit(2)`)
    writeFileSync(join(dir, 'wasmtime'), `#!/usr/bin/env node
const fs = require('node:fs'), { pathToFileURL } = require('node:url'), args = process.argv.slice(2)
if (args[0] === '--version') { console.log('wasmtime test'); process.exit(0) }
if (args[0] !== 'run') process.exit(2)
const src = fs.readFileSync(args[1], 'utf8')
  .replace(/^import stdout from 'wasi:cli\\/stdout@0\\.2\\.0'$/m, 'const stdout = { getStdout: () => ({ blockingWriteAndFlush: b => process.stdout.write(Buffer.from(b)) }) }')
  .replace(/^import clock from 'wasi:clocks\\/monotonic-clock@0\\.2\\.0'$/m, 'const clock = { now: () => process.hrtime.bigint() }')
const mod = args[1] + '.mjs'
fs.writeFileSync(mod, src)
let wrote = false
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = (...a) => (wrote = true, write(...a))
import(pathToFileURL(mod).href).then(m => {
  if (wrote || typeof globalThis.__jzMain !== 'function') { console.error('ran at init'); process.exit(6) }
  m.run.run()
})
`)
    chmodSync(join(dir, 'wasmtime'), 0o755)
    const run = (args = []) => execFileSync(process.execPath, [
      join(ROOT, 'bench/bench.mjs'), '--targets=componentize-qjs,componentize-js', '--cases=alpha', '--no-web', `--json=${json}`, ...args,
    ], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, CQJS_BIN: join(dir, 'componentize-qjs'),
      JCO_BIN: join(dir, 'jco'), WASMTIME_BIN: join(dir, 'wasmtime'),
      JZ_BENCH_BUILD_DIR: join(dir, 'build'), JZ_BENCH_WEB_DIR: join(dir, 'web'), JZ_BENCH_REBUILD: '1' } })
    run()
    const r = JSON.parse(readFileSync(json, 'utf8'))
    for (const id of ['componentize-qjs', 'componentize-js']) {
      is(r.cases.alpha.targets[id].parity, 'ok', `${id}: the unchanged kernel runs once, through run()`)
      ok(r.cases.alpha.targets[id].bytes > 0, `${id}: component size is recorded`)
      ok(r.meta.invocations[id].includes('wasmtime run'), `${id}: invocation is recorded`)
    }
    is(r.meta.versions.wasmtime, 'wasmtime test', 'the runner version is recorded')
    writeFileSync(mode, 'fail')
    run()
    for (const id of ['componentize-qjs', 'componentize-js']) {
      const row = JSON.parse(readFileSync(json, 'utf8')).cases.alpha.targets[id]
      is(row.status, 'fail', `${id}: a rejected build records a failure`)
      ok(/unsupported fixture/.test(row.reason), `${id}: the builder's diagnostic is kept`)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('tov bench: ported source only, checkout identity, parity and failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz tov '))
  try {
    const bin = join(dir, 'tov'), mode = join(dir, 'mode'), json = join(dir, 'results.json')
    const checkout = join(dir, 'src')
    const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim()
    execFileSync('git', ['init', '-q', checkout])
    git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'tov')
    writeFileSync(mode, 'ok')
    // Stand-in compiler: accepts only the case's own port, emits a binary that
    // prints mandelbrot's oracle checksum (or a failure, per mode).
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2)
if (args[0] === '--version') { console.log('tov 0.0.1'); process.exit(0) }
if (args[0] !== 'build' || args[1] !== ${JSON.stringify(join(ROOT, 'bench/mandelbrot/mandelbrot.tov'))}) process.exit(2)
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8')
if (mode === 'fail') { console.error('error[T0301] fixture'); process.exit(3) }
const cs = mode === 'wrong' ? 1 : 3520419621
const out = args[args.indexOf('-o') + 1]
fs.writeFileSync(out, '#!/bin/sh\\necho median_us=10 checksum=' + cs + ' samples=65536 stages=256 runs=21\\n')
fs.chmodSync(out, 0o755)
`)
    chmodSync(bin, 0o755)
    const run = (compiler = bin, src = checkout) => execFileSync(process.execPath, [
      join(ROOT, 'bench/bench.mjs'), '--targets=tov', '--cases=mandelbrot,alpha', '--no-web', `--json=${json}`,
    ], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, TOV_BIN: compiler, TOV_DIR: src,
      JZ_BENCH_BUILD_DIR: join(dir, 'build'), JZ_BENCH_WEB_DIR: join(dir, 'web') } })
    const read = () => JSON.parse(readFileSync(json, 'utf8'))
    ok(run().includes('[skip] tov'), 'a case without a .tov port is skipped')
    const r = read()
    is(r.cases.mandelbrot.targets.tov.parity, 'ok', 'port checksum matches the corpus oracle')
    ok(r.cases.mandelbrot.targets.tov.bytes > 0, 'artifact size is recorded')
    is(r.cases.alpha?.targets.tov, undefined, 'unported case has no row')
    is(r.meta.versions.tov, `tov 0.0.1 [git ${git('log', '-1', '--format=%h %cs')}]`, 'version names the checkout commit')
    ok(r.meta.invocations.tov.startsWith('tov build <case>.tov'), 'invocation is recorded')
    run(bin, join(dir, 'no-checkout'))
    is(read().meta.versions.tov, 'tov 0.0.1', 'without a checkout the version text stands alone')
    writeFileSync(mode, 'wrong')
    run()
    is(read().cases.mandelbrot.targets.tov.parity, 'DIFF', 'wrong answer is labeled')
    writeFileSync(mode, 'fail')
    run()
    const failed = read().cases.mandelbrot.targets.tov
    is(failed.status, 'fail', 'rejected port records a failure')
    ok(/T0301/.test(failed.reason), 'the compiler diagnostic is kept: ' + failed.reason)
    ok(run(join(dir, 'missing')).includes('[skip] tov'), 'missing compiler skips')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('goose bench: ported source only, release identity, cached build, parity and failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz goose '))
  try {
    const release = join(dir, 'goose-v2026.3-linux-x64'), bin = join(release, 'goose')
    const mode = join(dir, 'mode'), builds = join(dir, 'builds'), json = join(dir, 'results.json')
    const build = join(dir, 'build')
    mkdirSync(release)
    writeFileSync(mode, 'ok')
    // Stand-in compiler: its runtime hash follows the mode, so each mode is a new
    // identity; it builds only the case's own port, in the harness's GOOSE_HOME.
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2)
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8')
if (args[0] === 'version') { console.log(mode === 'named' ? 'goose v2026.4 (runtime ok)' : 'goose runtime ' + mode); process.exit(0) }
if (args[0] === 'toolchain') { console.log('C compiler:   cc-test 1.0, found on PATH\\nstyle:        cc'); process.exit(0) }
if (args[0] !== 'build' || args[1] !== ${JSON.stringify(join(ROOT, 'bench/mandelbrot/mandelbrot.goose'))}) process.exit(2)
if (process.env.GOOSE_HOME !== ${JSON.stringify(join(build, 'goose-home'))}) process.exit(4)
fs.appendFileSync(${JSON.stringify(builds)}, 'x')
if (mode === 'fail') { console.error('mandelbrot.goose:12: error: fixture'); process.exit(3) }
const cs = mode === 'wrong' ? 1 : 3520419621
const out = args[args.indexOf('-o') + 1]
fs.writeFileSync(out, '#!/bin/sh\\necho median_us=10 checksum=' + cs + ' samples=65536 stages=256 runs=21\\n')
fs.chmodSync(out, 0o755)
`)
    chmodSync(bin, 0o755)
    const env = { ...process.env, JZ_BENCH_BUILD_DIR: build, JZ_BENCH_WEB_DIR: join(dir, 'web') }
    delete env.GOOSE_HOME
    delete env.JZ_BENCH_REBUILD
    const run = (compiler = bin) => execFileSync(process.execPath, [
      join(ROOT, 'bench/bench.mjs'), '--targets=goose', '--cases=mandelbrot,dispatch', '--no-web', `--json=${json}`,
    ], { cwd: ROOT, encoding: 'utf8', env: { ...env, GOOSE_BIN: compiler } })
    const read = () => JSON.parse(readFileSync(json, 'utf8'))
    const built = () => existsSync(builds) ? readFileSync(builds, 'utf8').length : 0
    ok(run().includes('[skip] goose'), 'a case without a .goose port is skipped')
    const r = read()
    is(r.cases.mandelbrot.targets.goose.parity, 'ok', 'port checksum matches the corpus oracle')
    ok(r.cases.mandelbrot.targets.goose.bytes > 0, 'artifact size is recorded')
    is(r.cases.dispatch?.targets.goose, undefined, 'unported case has no row (dispatch: Goose has no function values)')
    is(r.meta.versions.goose, 'goose v2026.3, runtime ok, C compiler cc-test 1.0', 'version names the release, its runtime and the C compiler')
    ok(r.meta.invocations.goose.startsWith('goose build <case>.goose'), 'invocation is recorded')
    is(built(), 1, 'one build')
    run()
    is(built(), 1, 'the same compiler reuses its artifact')
    writeFileSync(mode, 'wrong')
    run()
    is(built(), 2, 'another compiler identity rebuilds')
    is(read().cases.mandelbrot.targets.goose.parity, 'DIFF', 'wrong answer is labeled')
    writeFileSync(mode, 'fail')
    run()
    const failed = read().cases.mandelbrot.targets.goose
    is(failed.status, 'fail', 'rejected port records a failure')
    ok(/error: fixture/.test(failed.reason), 'the compiler diagnostic is kept: ' + failed.reason)
    writeFileSync(mode, 'ok')
    const loose = join(dir, 'goose')
    copyFileSync(bin, loose)
    run(loose)
    is(read().meta.versions.goose, 'runtime ok, C compiler cc-test 1.0', 'outside its release directory the tag is not guessed')
    writeFileSync(mode, 'named')
    run()
    is(read().meta.versions.goose, 'goose v2026.4 (runtime ok), C compiler cc-test 1.0', 'a version that names its release is taken as it reads')
    ok(run(join(dir, 'missing')).includes('[skip] goose'), 'missing compiler skips')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('nish bench: ported source only, its own benchmark flags, resolved path, no update check, cached build, parity and failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz nish '))
  try {
    const tools = join(dir, 'tools'), bin = join(tools, 'nish'), clang = join(tools, 'clang')
    const mode = join(dir, 'mode'), builds = join(dir, 'builds'), json = join(dir, 'results.json')
    mkdirSync(tools)
    writeFileSync(mode, 'ok')
    // Stand-in compiler: its version follows the mode, so each mode is a new identity;
    // it links only the case's own port, with the flags of nish's own benchmarks, and
    // answers nothing when its update check is on.
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2)
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8')
if (process.env.NISH_NO_UPDATE_CHECK !== '1') process.exit(5)
if (args[0] === '--version') { console.log('nish 0.70.0-' + mode); process.exit(0) }
const port = ${JSON.stringify(join(ROOT, 'bench/mandelbrot/mandelbrot.nish.ts'))}
if (args.join(' ') !== [port, '--allow-panics', '--link', args[3], '--profile', 'speed'].join(' ')) process.exit(2)
fs.appendFileSync(${JSON.stringify(builds)}, 'x')
if (mode === 'fail') { console.error('mandelbrot.nish.ts:31:9: error: fixture'); process.exit(1) }
const cs = mode === 'wrong' ? 1 : 3520419621
fs.writeFileSync(args[3], '#!/bin/sh\\necho median_us=10 checksum=' + cs + ' samples=65536 stages=256 runs=21\\n')
fs.chmodSync(args[3], 0o755)
`)
    // The C compiler its link hands the IR to: $CC, else clang.
    writeFileSync(clang, '#!/bin/sh\necho "Ubuntu clang version 18.1.3 (1ubuntu1)"\n')
    chmodSync(bin, 0o755)
    chmodSync(clang, 0o755)
    const env = { ...process.env, PATH: `${tools}:${process.env.PATH}`, JZ_BENCH_BUILD_DIR: join(dir, 'build'), JZ_BENCH_WEB_DIR: join(dir, 'web') }
    delete env.CC
    delete env.JZ_BENCH_REBUILD
    delete env.NISH_NO_UPDATE_CHECK
    // By its bare name, as PATH finds it: the release finds its link script beside the path it was invoked by.
    const run = (compiler = 'nish') => execFileSync(process.execPath, [
      join(ROOT, 'bench/bench.mjs'), '--targets=nish', '--cases=mandelbrot,json', '--no-web', `--json=${json}`,
    ], { cwd: ROOT, encoding: 'utf8', env: { ...env, NISH_BIN: compiler } })
    const read = () => JSON.parse(readFileSync(json, 'utf8'))
    const built = () => existsSync(builds) ? readFileSync(builds, 'utf8').length : 0
    ok(run().includes('[skip] nish'), 'a case without a .nish.ts port is skipped')
    const r = read()
    is(r.cases.mandelbrot.targets.nish.parity, 'ok', 'port checksum matches the corpus oracle')
    ok(r.cases.mandelbrot.targets.nish.bytes > 0, 'artifact size is recorded')
    is(r.cases.json?.targets.nish, undefined, 'unported case has no row')
    is(r.meta.versions.nish, 'nish 0.70.0-ok, C compiler Ubuntu clang version 18.1.3 (1ubuntu1)', 'version names the release and the C compiler its link uses')
    ok(r.meta.invocations.nish.startsWith('nish <case>.nish.ts --allow-panics --link'), 'invocation is recorded')
    is(built(), 1, 'one build')
    run()
    is(built(), 1, 'the same compiler reuses its artifact')
    writeFileSync(mode, 'wrong')
    run()
    is(built(), 2, 'another compiler identity rebuilds')
    is(read().cases.mandelbrot.targets.nish.parity, 'DIFF', 'wrong answer is labeled')
    writeFileSync(mode, 'fail')
    run()
    const failed = read().cases.mandelbrot.targets.nish
    is(failed.status, 'fail', 'rejected port records a failure')
    ok(/error: fixture/.test(failed.reason), 'the compiler diagnostic is kept: ' + failed.reason)
    ok(run(join(dir, 'missing')).includes('[skip] nish'), 'missing compiler skips')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('blood bench: ported source only as a package, release flags, the harness\'s home, clang and wasm-ld, cached builds, parity and failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz blood '))
  try {
    const tools = join(dir, 'tools'), bin = join(tools, 'blood'), clang = join(tools, 'clang'), ld = join(tools, 'wasm-ld')
    const mode = join(dir, 'mode'), builds = join(dir, 'builds'), json = join(dir, 'results.json'), wasm = join(dir, 'ready.wasm')
    const build = join(dir, 'build')
    mkdirSync(tools)
    writeFileSync(mode, 'ok')
    // (Blood's std reads the clock through wasi-libc's wrapper, left an import)
    writeFileSync(wasm, wasiProgram(MANDELBROT, LIBC_CLOCK))
    // Stand-in compiler: its version follows the mode, so each mode is a new identity. It
    // builds the package it runs in, whose sources are the case's port and the shared
    // helpers, and answers only the lanes' flags, home and tools.
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs'), { join } = require('node:path'), args = process.argv.slice(2), env = process.env
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8')
if (env.HOME !== ${JSON.stringify(join(build, 'blood-home'))} || !env.XDG_CACHE_HOME.startsWith(env.HOME) || !env.XDG_STATE_HOME.startsWith(env.HOME)) process.exit(4)
if (env.BLOOD_CALLS !== 'off' || env.BLOOD_TOOLCHAIN !== 'local' || env.BLOOD_TOOLCHAIN_AUTO !== '0') process.exit(5)
if (env.BLOOD_CC !== ${JSON.stringify(clang)}) process.exit(6)
if (args[0] === '--version') { console.log('blood 0.0.22 (#' + mode + ')'); process.exit(0) }
const out = args.at(-1), toWasm = args[1] === '--target'
if (args.join(' ') !== (toWasm ? 'build --target wasm32-wasip1 -o ' : 'build --lto thin -o ') + out) process.exit(2)
if (toWasm ? env.BLOOD_CPU || env.BLOOD_WASM_LD !== ${JSON.stringify(ld)} : env.BLOOD_CPU !== 'native') process.exit(7)
const text = f => fs.readFileSync(f, 'utf8'), bench = ${JSON.stringify(join(ROOT, 'bench'))}
if (fs.readdirSync('.').sort().join() !== 'bench.blood,mandelbrot.blood,package.blood') process.exit(8)
if (text('mandelbrot.blood') !== text(join(bench, 'mandelbrot/mandelbrot.blood')) || text('bench.blood') !== text(join(bench, '_lib/bench.blood'))) process.exit(9)
if (!text('package.blood').includes('entry: "bench.main"') || text('package.blood').includes('--allow-undefined') !== toWasm) process.exit(10)
fs.appendFileSync(${JSON.stringify(builds)}, 'x')
if (mode === 'fail') { console.error('error[E0001]: fixture'); process.exit(1) }
if (toWasm) fs.copyFileSync(${JSON.stringify(wasm)}, out)
else {
  fs.writeFileSync(out, '#!/bin/sh\\necho median_us=10 checksum=' + (mode === 'wrong' ? 1 : 3520419621) + ' samples=65536 stages=256 runs=21\\n')
  fs.chmodSync(out, 0o755)
}
`)
    // The C compiler and the linker beside it, which it names as clang does.
    writeFileSync(clang, `#!/bin/sh\n[ "$1" = -print-prog-name=wasm-ld ] && echo ${JSON.stringify(ld)} || echo "Ubuntu clang version 18.1.3 (1ubuntu1)"\n`)
    writeFileSync(ld, '#!/bin/sh\necho "Ubuntu LLD 18.1.3"\n')
    for (const f of [bin, clang, ld]) chmodSync(f, 0o755)
    const env = { ...process.env, PATH: `${tools}:${process.env.PATH}`, JZ_BENCH_BUILD_DIR: build, JZ_BENCH_WEB_DIR: join(dir, 'web') }
    for (const k of ['BLOOD_CC', 'BLOOD_WASM_LD', 'BLOOD_CPU', 'BLOOD_CALLS', 'JZ_BENCH_REBUILD', 'JZ_BENCH_PASSES']) delete env[k]
    const run = (compiler = 'blood') => execFileSync(process.execPath, [
      join(ROOT, 'bench/bench.mjs'), '--targets=blood,blood-wasm', '--cases=mandelbrot,json', '--no-web', `--json=${json}`,
    ], { cwd: ROOT, encoding: 'utf8', env: { ...env, BLOOD_BIN: compiler } })
    const read = () => JSON.parse(readFileSync(json, 'utf8'))
    const built = () => existsSync(builds) ? readFileSync(builds, 'utf8').length : 0
    const skips = run()
    ok(skips.includes('[skip] blood ') && skips.includes('[skip] blood-wasm'), 'a case without a .blood port is skipped')
    const r = read()
    for (const lane of ['blood', 'blood-wasm']) {
      is(r.cases.mandelbrot.targets[lane].parity, 'ok', `${lane}: port checksum matches the corpus oracle`)
      ok(r.cases.mandelbrot.targets[lane].bytes > 0, `${lane}: artifact size is recorded`)
      is(r.cases.json?.targets[lane], undefined, `${lane}: unported case has no row`)
    }
    is(r.meta.versions.blood, 'blood 0.0.22 (#ok), C compiler Ubuntu clang version 18.1.3 (1ubuntu1)', 'version names the release and the C compiler')
    is(r.meta.versions['blood-wasm'], 'blood 0.0.22 (#ok), C compiler Ubuntu clang version 18.1.3 (1ubuntu1), wasm-ld Ubuntu LLD 18.1.3', 'the wasm lane\'s names the linker too')
    ok(r.meta.invocations.blood.startsWith('BLOOD_CPU=native blood build --lto thin'), 'invocation is recorded')
    is(r.meta.invocations['blood-wasm'], LANE_CMDS['blood-wasm'], 'the wasm lane\'s is the claim\'s')
    is(built(), 2, 'one build a lane')
    run()
    is(built(), 2, 'the same compiler reuses its artifacts')
    writeFileSync(mode, 'wrong')
    run()
    is(built(), 4, 'another compiler identity rebuilds')
    is(read().cases.mandelbrot.targets.blood.parity, 'DIFF', 'wrong answer is labeled')
    writeFileSync(mode, 'fail')
    run()
    const failed = read().cases.mandelbrot.targets['blood-wasm']
    is(failed.status, 'fail', 'rejected port records a failure')
    ok(/fixture/.test(failed.reason), 'the compiler diagnostic is kept: ' + failed.reason)
    ok(run(join(dir, 'missing')).includes('[skip] blood '), 'missing compiler skips')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ftlc bench: the C ports by two compilers, the lanes\' flags, a home of their own, identities, cached builds, parity and failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz ftlc '))
  try {
    const native = join(dir, 'ftlc'), toWasm = join(dir, 'ftlc-wasm32-wasi'), wasm = join(dir, 'ready.wasm')
    const mode = join(dir, 'mode'), builds = join(dir, 'builds'), json = join(dir, 'results.json'), build = join(dir, 'build')
    writeFileSync(mode, 'ok')
    writeFileSync(wasm, wasiProgram(MANDELBROT, WASI_CLOCK))
    // Stand-in compilers, one a target as FTLC's are: the version follows the mode, so each
    // mode is a new identity, and only the lane's command on the case's own port builds.
    const port = join(ROOT, 'bench/mandelbrot/mandelbrot.c')
    for (const [bin, target] of [[native, 'x64-linux'], [toWasm, 'wasm32-wasi, experimental']]) {
      writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2), toWasm = ${bin === toWasm}
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8')
if (args[0] === '--version') { console.log('ftlc 0.4.24-' + mode + ' (${target})'); console.error('experimental: a notice'); process.exit(0) }
if (process.env.HOME !== ${JSON.stringify(join(build, 'rival-home'))}) process.exit(4)
const out = args[args.indexOf('-o') + 1]
if (args.join(' ') !== (toWasm ? '-O3 -o ' + out + ' ' + ${JSON.stringify(port)} : '-O3 -march=native -o ' + out + ' ' + ${JSON.stringify(port)} + ' -lm')) process.exit(2)
fs.appendFileSync(${JSON.stringify(builds)}, 'x')
if (mode === 'fail') { console.error('mandelbrot.c:3:1: error: fixture'); process.exit(1) }
if (toWasm) fs.copyFileSync(${JSON.stringify(wasm)}, out)
else {
  fs.writeFileSync(out, '#!/bin/sh\\necho median_us=10 checksum=' + (mode === 'wrong' ? 1 : 3520419621) + ' samples=65536 stages=256 runs=21\\n')
  fs.chmodSync(out, 0o755)
}
`)
      chmodSync(bin, 0o755)
    }
    const env = { ...process.env, JZ_BENCH_BUILD_DIR: build, JZ_BENCH_WEB_DIR: join(dir, 'web') }
    for (const k of ['JZ_BENCH_REBUILD', 'JZ_BENCH_PASSES']) delete env[k]
    const run = (ftlc = native, ftlcWasm = toWasm) => execFileSync(process.execPath, [
      join(ROOT, 'bench/bench.mjs'), '--targets=ftlc,ftlc-wasm', '--cases=mandelbrot,async', '--no-web', `--json=${json}`,
    ], { cwd: ROOT, encoding: 'utf8', env: { ...env, FTLC_BIN: ftlc, FTLC_WASM_BIN: ftlcWasm } })
    const read = () => JSON.parse(readFileSync(json, 'utf8'))
    const built = () => existsSync(builds) ? readFileSync(builds, 'utf8').length : 0
    const skips = run()
    ok(skips.includes('[skip] ftlc ') && skips.includes('[skip] ftlc-wasm'), 'a case without a C port is skipped')
    const r = read()
    for (const lane of ['ftlc', 'ftlc-wasm']) {
      is(r.cases.mandelbrot.targets[lane].parity, 'ok', `${lane}: port checksum matches the corpus oracle`)
      ok(r.cases.mandelbrot.targets[lane].bytes > 0, `${lane}: artifact size is recorded`)
      is(r.cases.async?.targets[lane], undefined, `${lane}: unported case has no row`)
    }
    is(r.meta.versions.ftlc, 'ftlc 0.4.24-ok (x64-linux)', 'version names the release and the target')
    is(r.meta.versions['ftlc-wasm'], 'ftlc 0.4.24-ok (wasm32-wasi, experimental)', 'the wasm lane\'s is its own compiler\'s')
    ok(r.meta.invocations.ftlc.startsWith('ftlc -O3 -march=native <case>.c -lm'), 'invocation is recorded')
    is(r.meta.invocations['ftlc-wasm'], LANE_CMDS['ftlc-wasm'], 'the wasm lane\'s is the claim\'s')
    is(built(), 2, 'one build a lane')
    run()
    is(built(), 2, 'the same compilers reuse their artifacts')
    writeFileSync(mode, 'wrong')
    run()
    is(built(), 4, 'another compiler identity rebuilds')
    is(read().cases.mandelbrot.targets.ftlc.parity, 'DIFF', 'wrong answer is labeled')
    writeFileSync(mode, 'fail')
    run()
    const failed = read().cases.mandelbrot.targets['ftlc-wasm']
    is(failed.status, 'fail', 'rejected port records a failure')
    ok(/error: fixture/.test(failed.reason), 'the compiler diagnostic is kept: ' + failed.reason)
    const missing = run(join(dir, 'missing'))
    ok(missing.includes('[skip] ftlc ') && !missing.includes('[skip] ftlc-wasm  C'), 'a missing compiler skips its lane alone')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bloodjs bench: the case\'s own source, --aot then Blood with the README\'s flags, the interpreter unbounded, identities, cached builds and refusals', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz bloodjs '))
  try {
    const tools = join(dir, 'tools'), bin = join(tools, 'bloodjs-0.5.1'), blood = join(tools, 'blood'), clang = join(tools, 'clang'), ld = join(tools, 'wasm-ld')
    const mode = join(dir, 'mode'), builds = join(dir, 'builds'), json = join(dir, 'results.json'), wasm = join(dir, 'ready.wasm')
    const build = join(dir, 'build')
    mkdirSync(tools)
    writeFileSync(mode, 'ok')
    writeFileSync(wasm, wasiProgram(MANDELBROT, LIBC_CLOCK))
    // Stand-in bloodjs: `--aot` writes a module around the clock the harness binds, from a
    // source that holds the case's own code whole, and refuses a case as the compiler does;
    // without it, the interpreter answers, its step and memory bounds lifted.
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2), text = f => fs.readFileSync(f, 'utf8')
if (process.env.HOME !== ${JSON.stringify(join(build, 'rival-home'))}) process.exit(4)
if (args[0] === '--aot') {
  if (args.length !== 4 || args[2] !== '-o') process.exit(2)
  const src = text(args[1]), own = text(${JSON.stringify(join(ROOT, 'bench/'))} + (src.includes('JSON.parse') ? 'json/json.js' : 'mandelbrot/mandelbrot.js'))
  if (!src.includes(own.slice(own.indexOf('const '), own.indexOf('export let main')))) process.exit(3)
  if (/^import/m.test(src) || !src.includes('export const systems = [{')) process.exit(5)
  if (src.includes('JSON.parse')) { console.error("bloodjs error: JsError.Compile { msg: AOT: line 9: calling method 'parse' }"); process.exit(1) }
  fs.writeFileSync(args[3], 'namespace bloodjs_aot\\npriv fn aot_js_performance_now(mut s: AotScalars) -> f64 {\\n    s.js___jzClock = (s.js___jzClock + 0.5f64)\\n}\\n')
} else {
  if (args.join(' ') !== '--unlimited --max-mem 0 ' + args.at(-1) || !text(args.at(-1)).includes('__benchGlobal')) process.exit(6)
  console.log(${JSON.stringify(MANDELBROT.trim())})
}
`)
    // Stand-in Blood: the package holds what --aot wrote, its clock bound, beside the helpers.
    writeFileSync(blood, `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2), env = process.env, text = f => fs.readFileSync(f, 'utf8')
const mode = text(${JSON.stringify(mode)})
if (args[0] === '--version') { console.log('blood 0.0.22 (#' + mode + ')'); process.exit(0) }
if (env.HOME !== ${JSON.stringify(join(build, 'blood-home'))} || env.BLOOD_TOOLCHAIN !== 'local') process.exit(4)
const out = args.at(-1), toWasm = args[1] === '--target', port = toWasm ? 'bloodjs-aot-wasm.blood' : 'bloodjs-aot.blood'
if (args.join(' ') !== (toWasm ? 'build --target wasm32-wasip1 --opt 3 -o ' : 'build --opt 3 --lto thin -o ') + out) process.exit(2)
if (env.BLOOD_CPU !== (toWasm ? undefined : 'native')) process.exit(7)
if (fs.readdirSync('.').sort().join() !== 'bench.blood,' + port + ',bloodjs.blood,package.blood') process.exit(8)
if (!text(port).startsWith('namespace bench\\n') || !text(port).includes('std.sys.Clock.now()')) process.exit(9)
if (text('bloodjs.blood') !== text(${JSON.stringify(join(ROOT, 'bench/_lib/bloodjs.blood'))})) process.exit(10)
fs.appendFileSync(${JSON.stringify(builds)}, 'x')
if (mode === 'fail') { console.error('error[E0001]: fixture'); process.exit(1) }
if (toWasm) fs.copyFileSync(${JSON.stringify(wasm)}, out)
else {
  fs.writeFileSync(out, '#!/bin/sh\\necho median_us=10 checksum=' + (mode === 'wrong' ? 1 : 3520419621) + ' samples=65536 stages=256 runs=21\\n')
  fs.chmodSync(out, 0o755)
}
`)
    writeFileSync(clang, `#!/bin/sh\n[ "$1" = -print-prog-name=wasm-ld ] && echo ${JSON.stringify(ld)} || echo "Ubuntu clang version 18.1.3 (1ubuntu1)"\n`)
    writeFileSync(ld, '#!/bin/sh\necho "Ubuntu LLD 18.1.3"\n')
    for (const f of [bin, blood, clang, ld]) chmodSync(f, 0o755)
    const env = { ...process.env, PATH: `${tools}:${process.env.PATH}`, JZ_BENCH_BUILD_DIR: build, JZ_BENCH_WEB_DIR: join(dir, 'web'), BLOOD_BIN: blood }
    for (const k of ['BLOOD_CC', 'BLOOD_WASM_LD', 'BLOOD_CPU', 'JZ_BENCH_REBUILD', 'JZ_BENCH_PASSES']) delete env[k]
    const run = (bloodjs = bin) => execFileSync(process.execPath, [
      join(ROOT, 'bench/bench.mjs'), '--targets=bloodjs,bloodjs-aot,bloodjs-aot-wasm', '--cases=mandelbrot,json', '--no-web', `--json=${json}`,
    ], { cwd: ROOT, encoding: 'utf8', env: { ...env, BLOODJS_BIN: bloodjs } })
    const read = () => JSON.parse(readFileSync(json, 'utf8'))
    const built = () => existsSync(builds) ? readFileSync(builds, 'utf8').length : 0
    run()
    const r = read()
    for (const lane of ['bloodjs', 'bloodjs-aot', 'bloodjs-aot-wasm']) {
      is(r.cases.mandelbrot.targets[lane].parity, 'ok', `${lane}: checksum matches the corpus oracle (${r.cases.mandelbrot.targets[lane].reason ?? 'ran'})`)
      ok(r.cases.mandelbrot.targets[lane].bytes > 0, `${lane}: artifact size is recorded`)
    }
    for (const lane of ['bloodjs-aot', 'bloodjs-aot-wasm']) {
      is(r.cases.json.targets[lane].status, 'fail', `${lane}: a case --aot refuses is a failed row, never a time`)
      ok(r.cases.json.targets[lane].reason.includes("calling method 'parse'"), `${lane}: its reason is kept: ${r.cases.json.targets[lane].reason}`)
    }
    const { bloodjs, 'bloodjs-aot': aot, 'bloodjs-aot-wasm': aotWasm } = r.meta.versions
    ok(/^bloodjs 0\.5\.1 \(sha256 [0-9a-f]{12}\)$/.test(bloodjs), 'the release and its file: ' + bloodjs)
    is(aot, `${bloodjs}, blood 0.0.22 (#ok), C compiler Ubuntu clang version 18.1.3 (1ubuntu1)`, 'the native lane\'s names the Blood and the C compiler that build it')
    is(aotWasm, `${aot}, wasm-ld Ubuntu LLD 18.1.3`, 'the wasm lane\'s names the linker too')
    ok(r.meta.invocations['bloodjs-aot'].includes('blood build --opt 3 --lto thin'), 'invocation is recorded')
    is(r.meta.invocations['bloodjs-aot-wasm'], LANE_CMDS['bloodjs-aot-wasm'], 'the wasm lane\'s is the claim\'s')
    is(built(), 2, 'one build a lane')
    run()
    is(built(), 2, 'the same compilers reuse their artifacts')
    writeFileSync(mode, 'wrong')
    run()
    is(built(), 4, 'another Blood rebuilds')
    is(read().cases.mandelbrot.targets['bloodjs-aot'].parity, 'DIFF', 'wrong answer is labeled')
    writeFileSync(mode, 'fail')
    run()
    ok(/fixture/.test(read().cases.mandelbrot.targets['bloodjs-aot-wasm'].reason), 'what Blood says of the source is kept')
    ok(run(join(dir, 'missing')).includes('[skip] bloodjs-aot-wasm'), 'missing compiler skips')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// The checksums the ahead-of-time module computes by arithmetic (bench/_lib/aot-benchlib.js)
// are the ones benchlib.js reads off the bytes: the module's own text is run by Node on
// arrays of random bits, of magnitudes a case computes, and of every kind of double.
test('bloodjs bench: the ahead-of-time module\'s checksums and result are benchlib\'s', () => {
  const module = aotModule('const run = () => printResult(medianUs(SAMPLES), CS(OUT), 65536, 4294967295, 21)', 'run')
  const sums = ['checksumF64', 'checksumF64Near', 'checksumF64Near16']
  const evaluate = Function('SAMPLES', 'OUT', 'name', `${module.replace('export const systems', 'const systems')
    .replace('CS(OUT)', `({ ${sums.join(', ')} })[name](OUT)`)}
  const transforms = new Float32Array(10)
  systems[0].run({ transforms })
  return Array.from({ length: 5 }, (_, i) => transforms[2 * i] + transforms[2 * i + 1] * 65536)`)
  let seed = 1
  const word = () => (seed = Math.imul(seed, 1664525) + 1013904223 | 0) >>> 0
  const bits = new Uint32Array(1024), any = new Float64Array(bits.buffer)
  const edges = [0, -0, NaN, Infinity, -Infinity, 5e-324, -5e-324, 2.2250738585072009e-308, 2.2250738585072014e-308, 1.7976931348623157e308,
    1.1754943508222875e-38, 1.1754942807573643e-38, 1.401298464324817e-45, 7.006492321624085e-46, 3.4028234663852886e38, 3.4028235677973366e38, 1, -1, 1 / 3, 0.1, 16777217, 4294967295.5]
  let differ = 0, compared = 0
  for (let round = 0; round < 60; round++) {
    for (let i = 0; i < bits.length; i++) bits[i] = word()
    // (a NaN's payload is no result: every engine's own)
    const random = Array.from(any, x => x === x ? x : 0)
    for (const out of [random, random.map((x, i) => (word() / 2 ** 32 - 0.5) * 10 ** (i % 40 - 20)), edges.map((_, i) => edges[(i + round) % edges.length])])
      for (const name of sums) {
        const samples = Float64Array.from({ length: 21 }, () => word() / 2 ** 25)
        const data = Float64Array.from(name === 'checksumF64' ? out.map(x => x === x ? x : 1) : out)
        const got = evaluate(samples.slice(), data, name)
        const want = [benchlib.medianUs(samples), benchlib[name](data), 65536, 4294967295, 21]
        compared++
        if (got.join() !== want.join()) differ++
      }
  }
  is([compared, differ], [540, 0], 'median, checksum, samples, stages and runs')
})

// Blood asks a function that reads the clock, and every caller of it, to say so.
test('bloodjs bench: the host\'s clock is declared on the path that reads it and nowhere else', () => {
  const source = `namespace bloodjs_aot
priv fn aot_js_performance_now(mut s: AotScalars) -> f64 {
    s.js___jzClock = (s.js___jzClock + 0.5f64)
    return s.js___jzClock
}
priv fn aot_js_kernel(n: i64) -> i64 {
    return n
}
priv fn aot_js_main(mut s: AotScalars) {
    let t: f64 = aot_js_performance_now(mut s)
    let n: i64 = aot_js_kernel(1i64)
}
pub fn aot_step(mut st: AotState) {
    aot_js_main(mut st.s)
}
`
  const bound = bindClock(source)
  is([...bound.matchAll(/fn (\w+)\(.*needs \{ std\.sys\.Clock \} \{$/gm)].map(m => m[1]), ['aot_js_performance_now', 'aot_js_main', 'aot_step'], 'the clock and its callers, not the kernel')
  is(bound.replaceAll(' needs { std.sys.Clock }', '').replace('std.sys.Clock.now().to_f64() / 1000000.0', '(s.js___jzClock + 0.5f64)').replace('namespace bench', 'namespace bloodjs_aot'), source, 'no other line changes')
  throws(() => bindClock('namespace bloodjs_aot\n'), /clock/, 'a source whose clock went missing is no row')
})

test('bend bench: ported source only, release and clang identity, one core, cached build, parity and failures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jz bend '))
  try {
    const tools = join(dir, 'tools'), bin = join(tools, 'bend'), clang = join(tools, 'clang')
    const mode = join(dir, 'mode'), builds = join(dir, 'builds'), json = join(dir, 'results.json')
    mkdirSync(tools)
    writeFileSync(mode, 'ok')
    // Stand-in compiler: its version follows the mode, so each mode is a new
    // identity; it builds only the case's own port into a binary that answers
    // only under the one-core flags (+RTS --threads 1 --gpu off -RTS).
    writeFileSync(bin, `#!/usr/bin/env node
const fs = require('node:fs'), args = process.argv.slice(2)
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8')
if (args[0] === 'version') { console.log('bend 2.0.39-' + mode); process.exit(0) }
if (args[0] !== ${JSON.stringify(join(ROOT, 'bench/nqueens/nqueens.bend'))} || args[1] !== '-o') process.exit(2)
fs.appendFileSync(${JSON.stringify(builds)}, 'x')
if (mode === 'fail') { console.error('nqueens.bend:31: SOME PROOFS FAIL'); process.exit(1) }
const cs = mode === 'wrong' ? 1 : 1121018765
fs.writeFileSync(args[2], '#!/bin/sh\\n[ "$*" = "+RTS --threads 1 --gpu off -RTS" ] || exit 9\\necho median_us=10 checksum=' + cs + ' samples=16072 stages=11 runs=21\\n')
fs.chmodSync(args[2], 0o755)
`)
    // The C compiler bend would pick: the first clang 14 or newer on PATH.
    writeFileSync(clang, '#!/bin/sh\necho "Ubuntu clang version 18.1.3 (1ubuntu1)"\n')
    chmodSync(bin, 0o755)
    chmodSync(clang, 0o755)
    const env = { ...process.env, PATH: `${tools}:${process.env.PATH}`, JZ_BENCH_BUILD_DIR: join(dir, 'build'), JZ_BENCH_WEB_DIR: join(dir, 'web') }
    delete env.CC
    delete env.JZ_BENCH_REBUILD
    const run = (compiler = bin) => execFileSync(process.execPath, [
      join(ROOT, 'bench/bench.mjs'), '--targets=bend', '--cases=nqueens,mandelbrot', '--no-web', `--json=${json}`,
    ], { cwd: ROOT, encoding: 'utf8', env: { ...env, BEND_BIN: compiler } })
    const read = () => JSON.parse(readFileSync(json, 'utf8'))
    const built = () => existsSync(builds) ? readFileSync(builds, 'utf8').length : 0
    ok(run().includes('[skip] bend'), 'a case without a .bend port is skipped')
    const r = read()
    is(r.cases.nqueens.targets.bend.parity, 'ok', 'port checksum matches the corpus oracle, run on one core')
    ok(r.cases.nqueens.targets.bend.bytes > 0, 'artifact size is recorded')
    is(r.cases.mandelbrot?.targets.bend, undefined, 'unported case has no row')
    is(r.meta.versions.bend, 'bend 2.0.39-ok, C compiler clang 18.1.3', 'version names the release and the clang that builds it')
    ok(r.meta.invocations.bend.includes('+RTS --threads 1 --gpu off -RTS'), 'invocation records the one-core flags')
    is(built(), 1, 'one build')
    run()
    is(built(), 1, 'the same compiler reuses its artifact')
    writeFileSync(mode, 'wrong')
    run()
    is(built(), 2, 'another compiler identity rebuilds')
    is(read().cases.nqueens.targets.bend.parity, 'DIFF', 'wrong answer is labeled')
    writeFileSync(mode, 'fail')
    run()
    const failed = read().cases.nqueens.targets.bend
    is(failed.status, 'fail', 'rejected port records a failure')
    ok(/SOME PROOFS FAIL/.test(failed.reason), 'the compiler diagnostic is kept: ' + failed.reason)
    ok(run(join(dir, 'missing')).includes('[skip] bend'), 'missing compiler skips')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
