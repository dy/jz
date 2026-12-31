#!/usr/bin/env node
// The work each wasm build of a bench case executes: the operators one pass of its `main` runs,
// counted by an instrumented copy of the module, and apart the operators its timed runs execute.
// A tool for a cause, not a measure of time: the count of a function, or of one kind of operator
// in it, against the same in a rival's build names what jz's code does that the rival's does not
// (a test for undefined a call, a pointer narrowed at every use), once paired time on x64 has
// shown a gap. It ranks nothing: fitted to x64 medians over 409 builds the counts explain time
// with an R² of 0.71 and a median error of 32%, loads and stores carry no separable time, and jz
// leads biquad on x64 while executing twice clang's moves (2026-12-10). The claims gate's time is
// the measure.
//
// For each case (bench-bytes.mjs's discovery) and each target that builds here, jz at 'speed' and of
// the claim rivals c-wasm, c-wasm-fast, rust-wasm and as those the case has a port for and whose
// toolchain is installed (zig, rustc with its wasm32-wasip1 target, asc), the wasm is built as the
// bench builds it (bench/_lib/compile.js compileJzAt with a name section; bench/claims.mjs LANE_FLAGS),
// counted, and its `main` run once as the bench's runners run it (bench/_lib/run-jz-host.mjs,
// run-as.mjs, run-wasi.mjs). A target that does not build, a module the rewrite cannot take, a run that
// throws: a row saying so, never the end of the run.
//
// Counting. The module goes through wabt's wasm2wat; before each control instruction, and at a
// function's end, the straight run of operators just ended adds one to a counter of its own, an
// exported mutable i64 global (globals, not memory: the program's memory, its layout and its
// allocator stay as they were); wat2wasm builds it back. A run's count times its length is its
// operators. Structure (block, loop, end, else, nop, try and its kin) counts nothing, as wasmtime's
// fuel has it (dotprod's C build: 456,276,926 counted, 456,294,400 fuel, within fuel's bisection). Each run
// adds four instructions, so the counted module runs slower; what it computes does not change, and
// the checksum a counted pass prints is held to the plain module's: a difference fails the row.
//
// The free operators, counted in `ops` and left out of `paid`: those an optimizing JIT turns into no
// instruction of their own on a hot path.
//   local.get, local.set, local.tee     a local lives in a register: a read or a write is a move at
//                                       most, and the register allocator removes most of those
//   i32/i64/f32/f64/v128.const          an immediate of the instruction that reads it, or a register
//                                       the JIT sets once outside the loop
//   drop                                a value discarded: nothing
//   br to a fallthrough                 a branch to the end of the block it closes: nothing
//   global.get of a constant global     a global the module defines with a constant and never writes:
//                                       a constant by another spelling. jz keeps its float literals so;
//                                       the same modules with each such read spelled as its constant ran
//                                       slower in V8 (synth 1790 µs against 1990, noise 1411/1463,
//                                       stdlib-gamma 32966/44275, stdlib-exp 4859/5285, lorenz
//                                       15366/15551; node 25.9, Apple M4 Max, 2026-12-09)
// A move the allocator cannot remove, a float constant x64 cannot take as an immediate, are real
// work; they are left out alike on every target, so neither side gains by them.
//
// `--classes` adds, a target, its executed operators by class (`classes`, summing to `ops`; CLASSES
// below says what each holds), and `paid.lanes`, the paid count with each vector operator counted once a
// lane: f64x2 and i64x2 two, f32x4 and i32x4 four, i16x8 eight, i8x16 sixteen, and a shapeless one (an
// and, a load, a bitselect) as many as the last shaped operator of its run, two where there is none.
//
// The timed runs. A pass counts its warm-up runs, its setup and its checksum too, and a rival's
// compiler may drop a warm-up whose result the next run overwrites (rustc keeps 1 of synth's 5: its
// `render` runs 22 times to jz's 26). So every read of the clock (performance.now, AS's perfNow, WASI's
// clock_time_get) takes the counters, and the counts between the reads that open and close each timed
// run, the reads paired in order, are `timed`: { clocks, runs, ops, paid, simd, classes }, the work of
// exactly the runs the bench's median is taken over, the same number on every side. `us` and `runs`
// are the median and the run count the plain pass printed (one pass on this machine, not the bench's).
//
// What it cannot see: an imported function's work (a call into the host counts one; `host` counts
// such calls, so a case whose work is the host's reads small); time (a division and an add count one
// each; a spilled local, memory traffic, cache misses, a dependency chain's latency and mispredicted
// branches are no operators: fitted to the x64 medians of results-ci.json, 2026-12, time by class
// held to R² 0.71 and missed held-out cases by a median 34%); lanes (a vector operator counts one for
// the lanes it computes: `simd` counts them apart).
//
//   node scripts/work.mjs [--cases=a,b] [--targets=jz,c-wasm] [--classes] [--timeout=300] [--out=bench/work.json]
//   node scripts/work.mjs --case <root> <id>            one JSON line, the case's (a worker; each case one,
//                                                       killed past --timeout seconds and so reported)

import { readdirSync, existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync, openSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { WASI } from 'node:wasi'
import { runTasks } from './test-tasks.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const args = process.argv.slice(2)
const opt = (k) => args.find(a => a.startsWith(`--${k}=`))?.slice(k.length + 3)
const only = opt('cases')?.split(',')

const cases = dir => readdirSync(join(dir, 'bench')).sort().filter(id => id !== 'jz' && existsSync(join(dir, 'bench', id, `${id}.js`)) && (!only || only.includes(id)))

// ---- the targets ----------------------------------------------------------------------------

const has = (tool) => spawnSync('sh', ['-c', `command -v ${tool}`]).status === 0
// (rustc builds wasm where its wasm32-wasip1 target is installed beside it)
const rustWasi = () => has('rustc') && existsSync(join(spawnSync('rustc', ['--print', 'sysroot'], { encoding: 'utf8' }).stdout.trim(), 'lib/rustlib/wasm32-wasip1'))
const tool = (cmd, a, cwd) => { const r = spawnSync(cmd, a, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 }); if (r.status !== 0) throw new Error(`${cmd}: ${(r.stderr || r.error?.message || '').trim().split('\n')[0]}`) }

/** jz's build of the source `src`, at the lane's level, its functions named. */
const jzBuild = async (dir) => {
  const { LANE_FLAGS } = await import(pathToFileURL(join(dir, 'bench/claims.mjs')))
  const { compileJzAt } = await import(pathToFileURL(join(dir, 'bench/_lib/compile.js')))
  const { compileInternal } = await import(pathToFileURL(join(dir, 'src/compiler.js')))
  const jzify = (await import(pathToFileURL(join(dir, 'jzify/index.js')))).default
  const named = (code, o) => compileInternal(code, { ...o, names: true }, jzify)
  return (id, src, out) => { const w = compileJzAt({ id, js: src }, LANE_FLAGS.jz, named); writeFileSync(out, w.wasm ?? w) }
}
/** Each target: its port's file, whether its toolchain is here, how it builds (to `out`) and how it runs. */
const targets = async (dir) => {
  const { LANE_FLAGS } = await import(pathToFileURL(join(dir, 'bench/claims.mjs')))
  const zig = has('zig'), rust = rustWasi(), asc = has('asc')
  return {
    jz: { file: id => `${id}.js`, here: true, run: 'jz', build: await jzBuild(dir) },
    'c-wasm': { file: id => `${id}.c`, here: zig, run: 'wasi', build: (id, src, out) => tool('zig', ['cc', ...LANE_FLAGS['c-wasm'], '-o', out, src], join(dir, 'bench')) },
    'c-wasm-fast': { file: id => `${id}.c`, here: zig, run: 'wasi', build: (id, src, out) => tool('zig', ['cc', ...LANE_FLAGS['c-wasm-fast'], '-o', out, src], join(dir, 'bench')) },
    'rust-wasm': { file: id => `${id}.rs`, here: rust, run: 'wasi', build: (id, src, out) => tool('rustc', [...LANE_FLAGS['rust-wasm'], '-o', out, src], join(dir, 'bench')) },
    as: { file: id => `${id}.as.ts`, here: asc, run: 'as', build: (id, src, out) => tool('asc', [src, ...LANE_FLAGS.as, '-o', out], join(dir, 'bench')) },
  }
}

// ---- the counter --------------------------------------------------------------------------------

const STRUCT = /^(block|loop|end|else|nop|try|catch|catch_all|catch_ref|catch_all_ref|delegate|try_table)\b/
const CTRL = /^(block|loop|if|else|end|br|br_if|br_table|return|return_call|return_call_indirect|return_call_ref|unreachable|call|call_indirect|call_ref|throw|rethrow|throw_ref|try|try_table|catch|catch_all|delegate)\b/
const FREE = new Set(['local.get', 'local.set', 'local.tee', 'i32.const', 'i64.const', 'f32.const', 'f64.const', 'v128.const', 'drop'])
const VECTOR = /^(v128|i8x16|i16x8|i32x4|i64x2|f32x4|f64x2)\./
const OPENS = /^(block|loop|if|try|try_table)\b/
const LANES = { f64x2: 2, i64x2: 2, f32x4: 4, i32x4: 4, i16x8: 8, i8x16: 16 }

// The classes of --classes, an operator's first that holds it:
//   free                 local.get/set/tee, constants, drop
//   load.W, store.W      a memory access of W bits (a vector one's W its bytes' bits)
//   f.arith              f32/f64 add, sub, mul, neg, abs, copysign, min, max, floor, ceil, trunc, nearest
//   f.dear               f32/f64 div and sqrt
//   f.cmp                f32/f64 comparisons
//   i.arith              i32/i64 add, sub, mul, bitwise, shifts, rotates, clz, ctz, popcnt, extendN_s
//   i.div                i32/i64 div and rem
//   i.cmp                i32/i64 comparisons and eqz
//   convert              int to float, float to int (trunc, trunc_sat), promote, demote
//   repr                 reinterpret, wrap_i64, extend_i32: one value's bits moved between number types
//   select               select
//   global.const         global.get of a global the module defines with a constant and never writes
//                        (free, as a constant is: paid leaves it out)
//   global               every other global.get, and global.set
//   call.host            a call of an imported function
//   call.kernel          a call of a function whose name starts with `__` (jz's runtime, libc's internals)
//   call.user            any other direct call (return_call too)
//   call_indirect        call_indirect, call_ref and their tail forms
//   branch               br, br_if, br_table, if, return
//   mem.bulk             memory.* (copy, fill, grow, size)
//   v128                 every other vector operator (`v128.lanes` the lanes they compute)
//   other                the rest (unreachable, throw, table, ref, atomics)
const F_ARITH = new Set(['add', 'sub', 'mul', 'neg', 'abs', 'copysign', 'min', 'max', 'floor', 'ceil', 'trunc', 'nearest'])
const I_ARITH = new Set(['add', 'sub', 'mul', 'and', 'or', 'xor', 'shl', 'shr_s', 'shr_u', 'rotl', 'rotr', 'clz', 'ctz', 'popcnt', 'extend8_s', 'extend16_s', 'extend32_s'])
const CMP = /^(eqz|eq|ne|lt|gt|le|ge)(_[su])?$/
const BRANCH = new Set(['br', 'br_if', 'br_table', 'if', 'return'])
const bits = (op, ty) => { const m = op.match(/(?:load|store)(\d+)(?:x(\d+))?/); return m ? Number(m[1]) * Number(m[2] || 1) : ty === 'v128' ? 128 : ty[1] === '3' ? 32 : 64 }
/** The class of operator `t` (its text), `host` the module's imported functions, `konst` its constant globals. */
const classOf = (t, host, konst) => {
  const op = t.split(/\s/)[0], dot = op.indexOf('.'), ty = op.slice(0, dot), name = op.slice(dot + 1)
  if (FREE.has(op)) return 'free'
  if (op.includes('atomic')) return 'other'
  if (/^(i32|i64|f32|f64|v128)\.load/.test(op)) return `load.${bits(name, ty)}`
  if (/^(i32|i64|f32|f64|v128)\.store/.test(op)) return `store.${bits(name, ty)}`
  if (op === 'call' || op === 'return_call') { const c = t.split(/\s/)[1]; return host.has(c) ? 'call.host' : c.startsWith('$__') ? 'call.kernel' : 'call.user' }
  if (/^(return_)?call_(indirect|ref)$/.test(op)) return 'call_indirect'
  if (BRANCH.has(op)) return 'branch'
  if (op === 'select') return 'select'
  if (op === 'global.get' && konst.has(t.split(/\s/)[1])) return 'global.const'
  if (op.startsWith('global.')) return 'global'
  if (op.startsWith('memory.')) return 'mem.bulk'
  if (VECTOR.test(op)) return 'v128'
  if (ty === 'f32' || ty === 'f64') return F_ARITH.has(name) ? 'f.arith' : name === 'div' || name === 'sqrt' ? 'f.dear' : CMP.test(name) ? 'f.cmp'
    : name.startsWith('convert') || name === 'promote_f32' || name === 'demote_f64' ? 'convert' : name.startsWith('reinterpret') ? 'repr' : 'other'
  if (ty === 'i32' || ty === 'i64') return I_ARITH.has(name) ? 'i.arith' : /^(div|rem)_/.test(name) ? 'i.div' : CMP.test(name) ? 'i.cmp'
    : name.startsWith('trunc') ? 'convert' : name.startsWith('reinterpret') || name === 'wrap_i64' || name.startsWith('extend_i32') ? 'repr' : 'other'
  return 'other'
}

// The ends that follow line `k` of `lines`, how many in a row.
const endsAfter = (lines, k) => { let n = 0; for (let j = k + 1; j < lines.length && /^end\)*$/.test(lines[j].trim()); j++) n++; return n }

// (what a counted module may use beside wabt's defaults, by name, its custom sections among them (`annotations`): jz's
// say what the host's glue reads. `--enable-all` takes in what an engine cannot read yet: wabt 1.0.41 writes the
// imports in the compact form under it, and Node 24 refuses every module with several)
const FEATURES = ['--enable-exceptions', '--enable-tail-call', '--enable-relaxed-simd', '--enable-extended-const', '--enable-annotations']

/** `wasm` with a counter for each straight run of code: { wasm, names, segs }, `segs[k]` the run's
 *  function and its operators, paid ones, host calls and vector ones. Throws where wabt refuses it. */
export function instrument(wasm, scratch) {
  writeFileSync(join(scratch, 'in.wasm'), wasm)
  const wat = spawnSync('wasm2wat', [...FEATURES, join(scratch, 'in.wasm')], { encoding: 'utf8', maxBuffer: 1 << 30 })
  if (wat.status !== 0) throw new Error(`wasm2wat: ${wat.stderr.trim().split('\n')[0]}`)
  const lines = wat.stdout.split('\n'), out = [], names = [], segs = [], host = new Set()
  let nimp = 0, gi = 0
  const konst = new Set()
  for (const L of lines) {
    // (a global's index counts the imported ones first; an immutable one with a constant initializer is a constant)
    if (/^\s*\(import .*\(global\b/.test(L)) { gi++; continue }
    const g = L.match(/^\s*\(global (?:(\$[^\s()]+) )?(?:\(;\d+;\) )?(i32|i64|f32|f64|v128) \((i32|i64|f32|f64|v128)\.const\b/)
    if (g) { konst.add(String(gi)); if (g[1]) konst.add(g[1]) }
    if (/^\s*\(global\b/.test(L)) gi++
    if (!/^\s*\(import .*\(func\b/.test(L)) continue
    const m = L.match(/\(func (\$[^\s()]+)/)
    host.add(String(nimp)); if (m) host.add(m[1]); nimp++
  }
  let inFunc = false, fi = -1, ndef = 0, indent = '', run = null, stack = []
  const fresh = () => ({ f: fi, ops: 0, paid: 0, host: 0, simd: 0, cls: {}, lanes: 0, extra: 0, loose: 0, looseExtra: 0, hint: 0, calls: null })
  const flush = (ind) => {
    if (!run.ops) return
    const k = segs.length, w = run.hint || 2
    // (a shapeless vector operator takes the lanes of the run's shaped ones)
    run.lanes += run.loose * w
    run.lpaid = run.paid + run.extra + run.looseExtra * (w - 1)
    segs.push(run)
    out.push(`${ind}global.get $__s${k}`, `${ind}i64.const 1`, `${ind}i64.add`, `${ind}global.set $__s${k}`)
    run = fresh()
  }
  const count = (t, k) => {
    if (STRUCT.test(t)) return
    const op = t.split(/\s/)[0]
    run.ops++
    const fallthrough = op === 'br' && (() => { const d = Number(t.split(/\s/)[1]); return d < endsAfter(lines, k) && stack.slice(stack.length - d - 1).every(s => s !== 'loop') })()
    const cls = classOf(t, host, konst), paid = !FREE.has(op) && !fallthrough && cls !== 'global.const'
    if (paid) run.paid++
    if (op === 'call' && host.has(t.split(/\s/)[1])) run.host++
    run.cls[cls] = (run.cls[cls] || 0) + 1
    // (a call ends its run, so a run has one at the most)
    if (cls === 'call.kernel') { const f = t.split(/\s/)[1].slice(1); run.calls = f.includes('__dispatch__') ? 'dispatch' : f }
    if (!VECTOR.test(op)) return
    run.simd++
    const w = LANES[op.slice(0, op.indexOf('.'))], mem = cls.startsWith('load') || cls.startsWith('store')
    if (w) { run.hint = w; if (!mem) run.lanes += w; if (paid) run.extra += w - 1 }
    else { if (!mem && cls === 'v128') run.loose++; if (paid) run.looseExtra++ }
  }
  const step = (t, k, ind) => {
    count(t, k)
    if (CTRL.test(t)) flush(ind)
    if (OPENS.test(t)) stack.push(t.split(/\s/)[0])
    else if (/^end\b/.test(t)) stack.pop()
  }
  for (let k = 0; k < lines.length; k++) {
    const L = lines[k]
    const m = /^  \(func\b/.test(L) && L.match(/^(\s*)\(func\b(?: (\$[^\s()]+))?/)
    if (m) { inFunc = true; fi = nimp + ndef++; names[fi] = m[2]?.slice(1) ?? `f${fi}`; indent = m[1]; run = fresh(); stack = []; out.push(L); continue }
    if (!inFunc) { out.push(L); continue }
    const t = L.trim(), ind = L.match(/^\s*/)[0]
    // the function's closing paren rides on its last instruction line
    const bare = L.replace(/\(;[^;]*;\)/g, '').replace(/"(?:[^"\\]|\\.)*"/g, '')
    if ((bare.match(/\)/g) || []).length > (bare.match(/\(/g) || []).length && !t.startsWith('(')) {
      const body = L.replace(/\)\s*$/, ''), t0 = body.trim()
      if (t0) { count(t0, k); if (CTRL.test(t0)) flush(body.match(/^\s*/)[0]); out.push(body) }
      flush(indent + '  '); inFunc = false; out.push(indent + ')'); continue
    }
    if (t === ')') { flush(indent + '  '); inFunc = false; out.push(L); continue }
    if (t === '' || /^\((local|param|result|type)\b/.test(t)) { out.push(L); continue }
    if (CTRL.test(t)) { step(t, k, ind); out.push(L); continue }
    count(t, k); out.push(L)
  }
  let text = out.join('\n')
  const close = text.lastIndexOf(')')
  text = text.slice(0, close) + segs.map((_, k) => `  (global $__s${k} (export "__s${k}") (mut i64) (i64.const 0))`).join('\n') + '\n' + text.slice(close)
  writeFileSync(join(scratch, 'out.wat'), text)
  const back = spawnSync('wat2wasm', [...FEATURES, '--debug-names', join(scratch, 'out.wat'), '-o', join(scratch, 'out.wasm')], { encoding: 'utf8' })
  if (back.status !== 0) throw new Error(`wat2wasm: ${back.stderr.trim().split('\n')[0]}`)
  return { wasm: readFileSync(join(scratch, 'out.wasm')), names, segs }
}

// ---- the run ------------------------------------------------------------------------------------

const CHECKSUM = /checksum=(\d+)/, MEDIAN = /median_us=(\d+)/, RUNS = /runs=(\d+)/

/** One pass of `main` of `wasm`, run as the bench's `kind` runner runs it: { checksum, us, runs, exports,
 *  snaps }, `snaps` the `nseg` counters as each read of the clock found them (none without `nseg`). */
async function pass(kind, wasm, dir, scratch, nseg) {
  const mod = new WebAssembly.Module(wasm), snaps = [], live = {}
  const snap = () => { if (nseg && live.exports && snaps.length < 4096) snaps.push(Array.from({ length: nseg }, (_, k) => live.exports['__s' + k].value)) }
  const now = () => { snap(); return performance.now() }
  const said = (m, c, s, st, r) => { line = `median_us=${m} checksum=${c >>> 0} runs=${r}` }
  let line = '', exports
  if (kind === 'jz') {
    const { instantiate } = await import(pathToFileURL(join(dir, 'interop.js')))
    const imports = { env: { logResult: said }, performance: { now } }
    for (const { module: m, name, kind: k } of WebAssembly.Module.imports(mod)) {
      if (k !== 'function' || imports[m]?.[name] || m === 'env' && /^(?:__ext_|parseInt$|parseFloat$|print$)/.test(name)) continue
      ;(imports[m] ??= {})[name] = () => undefined
    }
    const r = instantiate(mod, { imports })
    exports = live.exports = (r.instance ?? r).exports
    ;(r.exports ?? r.instance.exports).main()
  } else if (kind === 'as') {
    const inst = new WebAssembly.Instance(mod, { env: { perfNow: now, logLine: said,
      abort: (msg, file, l, col) => { throw new Error(`AS abort at ${l}:${col}`) }, seed: () => 1 } })
    exports = live.exports = inst.exports
    inst.exports.main()
  } else {
    const file = join(scratch, 'stdout'), fd = openSync(file, 'w')
    try {
      const wasi = new WASI({ version: 'preview1', returnOnExit: true, stdout: fd }), io = wasi.getImportObject()
      const p1 = io.wasi_snapshot_preview1, clock = p1.clock_time_get
      p1.clock_time_get = (...a) => { snap(); return clock(...a) }
      const inst = new WebAssembly.Instance(mod, io)
      exports = live.exports = inst.exports
      wasi.start(inst)
    } finally { closeSync(fd) }
    line = readFileSync(file, 'utf8')
  }
  const cs = line.match(CHECKSUM)
  if (!cs) throw new Error('the pass printed no checksum')
  return { checksum: Number(cs[1]), us: Number(line.match(MEDIAN)?.[1]), runs: Number(line.match(RUNS)?.[1]), exports, snaps }
}

/** The count of the counter `k` over the timed runs: the reads of the clock pair in order, each run opening on one and closing on the next. */
const timedOf = (snaps, k) => { let n = 0; for (let i = 0; i + 1 < snaps.length; i += 2) n += Number(snaps[i + 1][k] - snaps[i][k]); return n }

/** One target of a case counted: { ops, paid, host, simd, checksum, top } or { error }. */
async function measure(t, id, dir, scratch) {
  const src = join(dir, 'bench', id, t.file(id)), plain = join(scratch, `${id}.wasm`)
  try { t.build(id, src, plain) } catch (e) { return { error: `build: ${e.message}`.slice(0, 160) } }
  let counted
  try { counted = instrument(readFileSync(plain), scratch) } catch (e) { return { error: `instrument: ${e.message}`.slice(0, 160) } }
  try {
    const before = await pass(t.run, readFileSync(plain), dir, scratch)
    const { segs, names } = counted, after = await pass(t.run, counted.wasm, dir, scratch, segs.length)
    if (after.checksum !== before.checksum) return { error: `the counted module computes another checksum: ${after.checksum}, plain ${before.checksum}` }
    const whole = segs.map((_, k) => Number(after.exports['__s' + k].value)), byFn = new Map()
    segs.forEach((s, k) => {
      const n = whole[k]
      if (!n) return
      const name = names[s.f], f = byFn.get(name) ?? [0, 0]
      f[0] += n * s.paid; f[1] += n * s.ops; byFn.set(name, f)
    })
    const top = [...byFn].sort((a, b) => b[1][0] - a[1][0]).slice(0, 10).map(([name, [paid, ops]]) => [name, paid, ops])
    const classes = args.includes('--classes')
    const sn = after.snaps, timed = segs.map((_, k) => timedOf(sn, k))
    return { ...tally(segs, whole), checksum: before.checksum, us: before.us, runs: before.runs, top, ...(classes ? { classes: classesOf(segs, whole) } : {}),
      timed: { clocks: sn.length, runs: sn.length >> 1, ...tally(segs, timed), ...(classes ? { classes: classesOf(segs, timed) } : {}) } }
  } catch (e) { return { error: `run: ${String(e.message).split('\n')[0]}`.slice(0, 160) } }
}

/** The operators, paid ones, host calls and vector ones of `segs` run `counts[k]` times each. */
const tally = (segs, counts) => {
  const sum = { ops: 0, paid: 0, host: 0, simd: 0 }
  segs.forEach((s, k) => { if (counts[k]) for (const key in sum) sum[key] += counts[k] * s[key] })
  return sum
}

/** The executed operators of `segs` by class, with the vector lanes and the lane-weighted paid count. */
const classesOf = (segs, counts) => {
  const out = {}
  segs.forEach((s, k) => {
    const n = counts[k]
    if (!n) return
    for (const c in s.cls) out[c] = (out[c] || 0) + n * s.cls[c]
    out['v128.lanes'] = (out['v128.lanes'] || 0) + n * s.lanes
    out['paid.lanes'] = (out['paid.lanes'] || 0) + n * s.lpaid
  })
  return out
}

/** The paid operators one pass of a jz build runs, and the checksum it prints. */
export async function workOf(wasm, dir, scratch) {
  const { wasm: counted, segs } = instrument(wasm, scratch), { checksum, exports } = await pass('jz', counted, dir, scratch, segs.length)
  return { checksum, paid: tally(segs, segs.map((_, k) => Number(exports['__s' + k].value))).paid }
}

/** What a timed run of the program `src` (in the bench's shape) is made of in jz's build: { checksum, runs, classes, calls },
 *  its operators by class and the calls of each function of jz's runtime, a run's share of each, the most first (`runs` 0:
 *  the clock's reads do not pair, and the figures are the whole pass's). Nothing of it names what the program does: a
 *  method's dispatcher, whose name holds the method's, counts as `dispatch`. */
export async function makeupOf(id, src, dir, scratch) {
  const plain = join(scratch, `${id}.wasm`)
  ;(await jzBuild(dir))(id, src, plain)
  const { wasm, segs } = instrument(readFileSync(plain), scratch), { checksum, exports, snaps } = await pass('jz', wasm, dir, scratch, segs.length)
  const paired = snaps.length > 0 && !(snaps.length & 1), n = paired ? snaps.length >> 1 : 1
  const counts = segs.map((_, k) => paired ? timedOf(snaps, k) : Number(exports['__s' + k].value))
  const calls = {}
  segs.forEach((s, k) => { if (s.calls && counts[k]) calls[s.calls] = (calls[s.calls] || 0) + counts[k] })
  const share = (o) => Object.fromEntries(Object.entries(o).map(([k, c]) => [k, Math.round(c / n)]).filter(([, c]) => c).sort((a, b) => b[1] - a[1]))
  return { checksum, runs: paired ? n : 0, classes: share(classesOf(segs, counts)), calls: share(calls) }
}

async function work(dir, ids) {
  const all = await targets(dir), pick = opt('targets')?.split(',')
  for (const id of ids) {
    const row = { id }, scratch = mkdtempSync(join(tmpdir(), 'jz-work-'))
    try {
      for (const [name, t] of Object.entries(all)) {
        if (pick && !pick.includes(name) || !existsSync(join(dir, 'bench', id, t.file(id)))) continue
        row[name] = t.here ? await measure(t, id, dir, scratch) : { error: 'no toolchain here' }
      }
    } finally { rmSync(scratch, { recursive: true, force: true }) }
    console.log(JSON.stringify(row))
  }
}

// ---- the table ----------------------------------------------------------------------------------

const RIVALS = ['c-wasm', 'c-wasm-fast', 'rust-wasm', 'as']

/** A target's paid operators a timed run where its clock reads pair up, else a pass's. */
export const paidOf = (t) => t.timed?.runs && !(t.timed.clocks & 1) ? t.timed.paid / t.timed.runs : t.paid

/** The rival of `row` that pays least for jz's own answer (a port whose checksum differs computed
 *  something else, and is passed over): [name, paid], or null. */
export const bestRival = (row) => {
  const jz = row.jz?.checksum
  let best = null
  for (const r of RIVALS) { const t = row[r]; if (t && !t.error && t.checksum === jz && (!best || paidOf(t) < best[1])) best = [r, paidOf(t)] }
  return best
}

// Every case, a worker process each over JZ_TEST_JOBS at a time (one by default), each killed past
// --timeout seconds (300 by default): the rows, by case, a killed or failed worker's case a row saying so.
async function corpus() {
  const ids = cases(root), jobs = Math.max(1, Math.min(Number(process.env.JZ_TEST_JOBS) || 1, ids.length))
  const timeout = 1000 * (Number(opt('timeout')) || 300), pass = args.filter(a => a.startsWith('--targets=') || a === '--classes')
  const logDir = mkdtempSync(join(tmpdir(), 'jz-work-log-'))
  const results = await runTasks(ids.map(id => ({ name: `work-${id}`, timeout, args: [fileURLToPath(import.meta.url), '--case', root, id, ...pass] })), { jobs, cwd: root, logDir })
  const rows = {}
  results.forEach((r, i) => {
    const line = readFileSync(r.log, 'utf8').split('\n').find(l => l.startsWith('{'))
    if (line) { const { id, ...row } = JSON.parse(line); rows[id] = row } else rows[ids[i]] = { error: r.code ? `the worker ended with ${r.code}${r.timedOut ? ', past the timeout' : ''}` : 'the worker printed no row' }
  })
  rmSync(logDir, { recursive: true, force: true })
  return rows
}

if (args[0] === '--case') await work(args[1], args.slice(2).filter(a => !a.startsWith('--')))
else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const t0 = performance.now(), rows = await corpus(), out = opt('out') || join(root, 'bench/work.json')
  const slim = (t) => t.error ? { error: t.error } : { ops: t.ops, paid: t.paid, host: t.host, simd: t.simd, checksum: t.checksum, top: t.top, ...(t.classes ? { classes: t.classes } : {}), us: t.us, runs: t.runs, timed: t.timed }
  writeFileSync(out, JSON.stringify(Object.fromEntries(Object.entries(rows).map(([id, row]) => [id, row.error ? { error: row.error } : Object.fromEntries(Object.entries(row).map(([k, t]) => [k, slim(t)]))])), null, 1) + '\n')
  const table = Object.entries(rows).map(([id, row]) => ({ id, jz: row.jz && !row.jz.error ? Math.round(paidOf(row.jz)) : undefined, best: row.error ? null : bestRival(row), err: row.error ?? row.jz?.error }))
    .map(r => ({ ...r, ratio: r.best && r.jz ? r.jz / r.best[1] : null })).sort((a, b) => (b.ratio ?? -1) - (a.ratio ?? -1))
  console.log(`work over ${table.length} cases in ${Math.round((performance.now() - t0) / 1000)} s -> ${out}`)
  console.log('  paid operators a timed run (a pass\'s where the clock reads do not pair)')
  for (const r of table) console.log(`  ${r.id.padEnd(16)} ${r.err ? `jz ${r.err}` : `jz ${r.jz}`}${r.best ? `  ${r.best[0]} ${Math.round(r.best[1])}  ${r.ratio.toFixed(3)}` : '  no rival'}`)
}
