/**
 * A location a loop stores at an address it does not change, overlapped by no other access
 * of the loop, lives in a local across the loop (optimize/keep-locations.js): a filter's state
 * in a typed array's elements, in an object's fields, in a class instance's fields. Each
 * program answers what Node answers at every level, the memory read back after the calls; at
 * the speed tier a round of the loop makes no access of the location (an arm that leaves the
 * loop writes it back), and with the pass off it does. A location something else may reach
 * (the same array through another name or a moving index, a call) stays in memory, beside a
 * location of the same program the pass keeps.
 *
 * The plan holds such state already where the source names it at literal indices or through
 * one receiver (compile/loop-cells.js, plan/loop-fields.js): the programs here are those it
 * leaves, a section loop it writes out (`const b = s * 4` a section), a pass loop over a count
 * the caller gives, a loop that returns.
 */
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { onKernel, ownedLevels } from './_matrix.js'
import { run, oracle } from './util.js'
import { parse } from '../scripts/wat-probe.mjs'
import parseWat from 'watr/parse'
import encodeWat from 'watr/compile'
import { keepLocations } from '../src/optimize/keep-locations.js'
import { linear, keyOf } from '../src/optimize/address.js'
import { CARRIED_ALL, CARRIED_FIRST } from '../src/compile/fp-registers.js'

const ON = { level: 'speed' }, OFF = { level: 'speed', keepLocations: false }
const ACCESS = /^(?:i32|i64|f32|f64)\.(load|store)$/

// The loads and stores a round of the loops of function `$name` of `src` compiled at `optimize`
// may make: inside a loop, but in an arm that leaves it (its last statement a `return` or a `br`),
// where a kept location is written back. (A method's name holds a separator past ASCII; an export
// that takes arguments is its boundary's `$name$exp`.)
const inLoops = (src, name, optimize) => {
  const named = (n) => { const f = String(n).replace(/[^ -~]/g, ''); return f === '$' + name || f === '$' + name + '$exp' }
  const fn = parse(src, optimize).find(n => Array.isArray(n) && n[0] === 'func' && named(n[1]))
  if (!fn) throw new Error(`no function $${name}`)
  return loopAccesses(fn)
}
const loopAccesses = (fn) => {
  const out = { load: 0, store: 0 }
  const leaves = (n) => (n[0] === 'then' || n[0] === 'else') && Array.isArray(n[n.length - 1]) && (n[n.length - 1][0] === 'return' || n[n.length - 1][0] === 'br')
  const visit = (n, inLoop) => {
    if (!Array.isArray(n) || inLoop && leaves(n)) return
    const here = inLoop || n[0] === 'loop', m = here && typeof n[0] === 'string' && ACCESS.exec(n[0])
    if (m) out[m[1]]++
    for (let i = 1; i < n.length; i++) visit(n[i], here)
  }
  visit(fn, false)
  return out
}
// The same of every function whose name matches `re`, with how many loops it holds.
const fnsOf = (src, optimize, re) => parse(src, optimize).filter(n => Array.isArray(n) && n[0] === 'func' && re.test(String(n[1]).replace(/[^ -~]/g, '')))
  .map(fn => ({ ...loopAccesses(fn), loops: (JSON.stringify(fn).match(/\["loop"/g) || []).length }))
// `name`'s loops, the pass on and off
const both = (src, name) => [inLoops(src, name, ON), inLoops(src, name, OFF)]

// Node's answers and jz's, at each level this leg owns, to the calls in order (`[name, ...args]`).
const agrees = (src, calls) => {
  const host = oracle(src), want = calls.map(([f, ...a]) => host[f](...a))
  for (const optimize of ownedLevels(0, 2, true, 'speed')) {
    const got = run(src, { optimize })
    is(calls.map(([f, ...a]) => got[f](...a)), want, `O${optimize}`)
  }
}
const reads = (from, to) => Array.from({ length: to - from }, (_, k) => ['state', from + k])

// x: a deterministic input in [-1, 1); co: eight sections' coefficients; st: their state
const HEAD = `const N = 64
const x = new Float64Array(N), y = new Float64Array(N)
const co = new Float64Array(40), st = new Float64Array(48)
export let init = () => {
  let s = 7
  for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; x[i] = ((s >>> 8) & 1023) / 512 - 1 }
  for (let k = 0; k < 8; k++) { co[k * 5] = 0.2 + k * 0.01; co[k * 5 + 1] = 0.4; co[k * 5 + 2] = 0.2; co[k * 5 + 3] = -0.3 + k * 0.01; co[k * 5 + 4] = 0.1 }
}
export let state = (k) => st[k]
`
// A cascade of `ns` second-order sections over the samples, its state four elements a section of `st`
const cascade = (name, ns) => `export let ${name} = () => {
  for (let i = 0; i < N; i++) { let v = x[i]
    for (let s = 0; s < ${ns}; s++) { const c = s * 5, b = s * 4
      const x1 = st[b], x2 = st[b + 1], y1 = st[b + 2], y2 = st[b + 3]
      const o = co[c] * v + co[c + 1] * x1 + co[c + 2] * x2 - co[c + 3] * y1 - co[c + 4] * y2
      st[b] = v; st[b + 1] = x1; st[b + 2] = o; st[b + 3] = y1; v = o }
    y[i] = v }
  return y[N - 1]
}
`

test('keep: a cascade\'s state in a Float64Array, one section and four', () => {
  const src = HEAD + cascade('one', 1) + cascade('four', 4)
  agrees(src, [['init'], ['one'], ['one'], ...reads(0, 4), ['four'], ['four'], ...reads(0, 16)])
  if (onKernel()) return
  for (const [name, ns] of [['one', 1], ['four', 4]]) {
    const [on, off] = both(src, name)
    is(on.store, 1, `${name}: the loop stores the output alone`)
    is(off.store, 1 + 4 * ns, `${name}: with the pass off, the state too`)
    is(off.load - on.load, 4 * ns, `${name}: and reads it`)
  }
})

// Two sections that leave the sample loop on a value: the plan's cells take no loop that returns.
test('keep: the state written back where the loop returns, breaks, or runs no round', () => {
  const src = HEAD + `export let two = (lim) => {
  for (let i = 0; i < N; i++) { let v = x[i]
    for (let s = 0; s < 2; s++) { const c = s * 5, b = s * 4
      const x1 = st[b], x2 = st[b + 1], y1 = st[b + 2], y2 = st[b + 3]
      const o = co[c] * v + co[c + 1] * x1 + co[c + 2] * x2 - co[c + 3] * y1 - co[c + 4] * y2
      st[b] = v; st[b + 1] = x1; st[b + 2] = o; st[b + 3] = y1; v = o }
    y[i] = v
    if (v > lim) return i }
  return -1
}
export let early = (lim) => {
  let i = 0
  for (; i < N; i++) { let v = 0
    for (let s = 0; s < 1; s++) { const b = s * 4 + 8; v = st[b] = st[b] * 0.5 + x[i] }
    y[i] = v
    if (v > lim) break }
  return i
}
export let zero = (n) => {
  for (let i = 0; i < n; i++) for (let s = 0; s < 1; s++) { const b = s * 4 + 12; st[b] = st[b] * 0.5 + x[i] }
  return st[12]
}
`
  agrees(src, [['init'], ['two', 9], ['two', 0.05], ['two', -9], ...reads(0, 8), ['early', 9], ['state', 8], ['early', 0.3], ['state', 8], ['early', -9], ['state', 8],
    ['zero', 0], ['state', 12], ['zero', 5], ['state', 12], ['zero', 0], ['state', 12]])
  if (onKernel()) return
  for (const name of ['two', 'early']) {
    const [on, off] = both(src, name)
    is(on.store, 1, `${name}: a round stores the output alone`)
    ok(off.store > 1, `${name}: with the pass off, the state too (${off.store})`)
  }
  // (the copies for a count that is a word keep it; the copy for any other count reads the input
  // through its bounds' test, and keeps it in memory)
  const [on, off] = both(src, 'zero')
  ok(on.store < off.store, `zero: kept where the count is a word (${on.store} stores against ${off.store})`)
})

test('keep: a store under a condition, after a read every round makes', () => {
  const src = HEAD + `export let cond = () => {
  for (let i = 0; i < N; i++) { let v = 0
    for (let s = 0; s < 1; s++) { const b = s * 4 + 2; v = st[b]; if (x[i] > 0) st[b] = v + x[i]; if (x[i] > 0.5) st[b + 1] = x[i] }
    y[i] = v }
  return y[N - 1]
}
`
  agrees(src, [['init'], ['cond'], ['state', 2], ['state', 3], ['cond'], ['state', 2], ['state', 3]])
  if (onKernel()) return
  const [on, off] = both(src, 'cond')
  // (st[3], stored on some rounds and read on none, stays in memory: no round reaches it before it can leave)
  is([on.load, on.store], [1, 2], 'the sample read; the output and the element no round reads stored')
  ok(off.load > on.load && off.store > on.store, `with the pass off, the state read and stored too (${off.load}/${off.store})`)
})

test('keep: the state in an object\'s fields and in a class instance\'s', () => {
  const src = `const N = 64
const x = new Float64Array(N), out = new Float64Array(N)
export let init = () => { let s = 7; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; x[i] = ((s >>> 8) & 1023) / 512 - 1 } }
const fa = { b0: 0.3, a1: 0.25, z1: 0, z2: 0 }, fb = { b0: 0.6, a1: -0.15, z1: 0, z2: 0 }
const filt = (f, ns) => {
  for (let i = 0; i < N; i++) {
    let v = x[i]
    for (let k = 0; k < ns; k++) { const y = f.b0 * v + f.z1; f.z1 = y * f.a1 - f.z2; f.z2 = y; v = y }
    out[i] = v
  }
  return out[N - 1]
}
export let fields = () => filt(fa, 2) + filt(fb, 2)
export let zs = () => fa.z1 * 1000 + fa.z2 + fb.z1 * 7 + fb.z2
class Biquad {
  constructor(b0, a1) { this.b0 = b0; this.a1 = a1; this.z1 = 0; this.z2 = 0 }
  run(ns) { for (let i = 0; i < N; i++) { let v = x[i]; for (let k = 0; k < ns; k++) { const y = this.b0 * v + this.z1; this.z1 = y * this.a1 - this.z2; this.z2 = y; v = y } out[i] = v } return out[N - 1] }
}
const qa = new Biquad(0.3, 0.25), qb = new Biquad(0.5, -0.2)
export let instance = () => qa.run(2) + qb.run(2)
export let qz = () => qa.z1 * 1000 + qa.z2 + qb.z1 * 7 + qb.z2
`
  agrees(src, [['init'], ['fields'], ['fields'], ['zs'], ['instance'], ['instance'], ['qz']])
  if (onKernel()) return
  for (const name of ['filt', 'Biquadrun']) {
    const [on, off] = both(src, name)
    // (a sample read and the output stored a round; the rounds of `filt` run four to a pass)
    is(on.load, on.store, `${name}: a load and a store a round (${on.load}/${on.store})`)
    ok(off.store > on.store && off.load > on.load, `${name}: with the pass off, the fields too (${off.load}/${off.store})`)
  }
})

// One array as two arguments, as two module names: the loop runs as written; the same cascade over
// module arrays that each hold a buffer of their own runs kept.
test('keep: the state aliased with the output, the input, the coefficients', () => {
  const body = `{
  for (let i = 0; i < 16; i++) { let v = xs[i]
    for (let s = 0; s < 1; s++) { const q = s * 5, b = s * 4
      const x1 = s0[b], x2 = s0[b + 1], y1 = s0[b + 2], y2 = s0[b + 3]
      const o = c[q] * v + c[q + 1] * x1 + c[q + 2] * x2 - c[q + 3] * y1 - c[q + 4] * y2
      s0[b] = v; s0[b + 1] = x1; s0[b + 2] = o; s0[b + 3] = y1; v = o }
    ys[i] = v }
  return ys[15]
}`
  const src = HEAD + cascade('apart', 1) + `const filt = (xs, ys, c, s0) => ${body}
export let asOutput = () => filt(x, st, co, st)
export let asInput = () => filt(st, y, co, st)
export let asCoefficients = () => filt(x, y, st, st)
export let distinct = () => filt(x, y, co, st)
const other = st
export let twoNames = () => {
  for (let i = 0; i < N; i++) for (let s = 0; s < 1; s++) { const b = s * 4 + 4; st[b] = st[b] * 0.5 + x[i]; other[i & 7] += 0.25 }
  return st[4]
}
`
  agrees(src, [['init'], ['apart'], ...reads(0, 4), ['asOutput'], ...reads(0, 16), ['asInput'], ...reads(0, 16), ['asCoefficients'], ...reads(0, 16),
    ['distinct'], ...reads(0, 4), ['twoNames'], ...reads(0, 8)])
  if (onKernel()) return
  const [on, off] = both(src, 'apart')
  ok(on.store < off.store, `apart: kept (${on.store} stores against ${off.store})`)
  for (const name of ['filt', 'twoNames']) { const [a, b] = both(src, name); is(a, b, `${name}: as written`) }
})

test('keep: not past a moving index into the same array, nor a call that reads it', () => {
  const src = HEAD + `export let moving = () => {
  for (let i = 0; i < N; i++) for (let s = 0; s < 1; s++) { const b = s * 4 + 8; st[b] = st[b] * 0.5 + st[i & 15] }
  return st[8]
}
const peek = (k) => { let t = 0; for (let j = 0; j <= k; j++) t += st[j]; return t }
export let calls = () => {
  for (let i = 0; i < N; i++) for (let s = 0; s < 1; s++) { const b = s * 4 + 12; st[b] = st[b] * 0.5 + x[i] + peek(i & 3) * 0.001 }
  return st[12]
}
export let fixed = () => {
  for (let i = 0; i < N; i++) for (let s = 0; s < 1; s++) { const b = s * 4 + 16; st[b] = st[b] * 0.5 + x[i] }
  return st[16]
}
`
  agrees(src, [['init'], ['moving'], ...reads(0, 16), ['calls'], ['state', 12], ['fixed'], ['state', 16]])
  if (onKernel()) return
  for (const name of ['moving', 'calls']) { const [on, off] = both(src, name); is(on, off, `${name}: as written`) }
  const [on, off] = both(src, 'fixed')
  ok(on.store === 0 && off.store > 0, `fixed: kept (${on.store} stores against ${off.store})`)
})

test('keep: more locations than the registers hold, the first the body reaches', () => {
  const src = HEAD + cascade('eight', 8)
  agrees(src, [['init'], ['eight'], ['eight'], ...reads(0, 32)])
  if (onKernel()) return
  const [on, off] = both(src, 'eight')
  is(off.store, 1 + 32, 'with the pass off, every section\'s state stored')
  is(on.store, 1 + 32 - CARRIED_FIRST, `the first ${CARRIED_FIRST} of more than ${CARRIED_ALL} kept`)
})

// A filter's state in an object's fields, its samples in typed arrays it is handed: no buffer
// of its own (address.js roots says nothing of them), so only what an access touches tells the
// fields apart from the elements (src/ir/mem-alias.js `t`, `f`). The fields live in locals
// across the sample loop, one array passed as both input and output among the calls.
test('keep: a filter\'s state in fields, its samples in typed arrays it is handed', () => {
  const src = `const N = 64
const x = new Float64Array(N), out = new Float64Array(N), x2 = new Float64Array(N)
export let init = () => { let s = 7; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; x[i] = ((s >>> 8) & 1023) / 512 - 1; x2[i] = x[i] * 0.5 } }
const fa = { b0: 0.3, a1: 0.25, z1: 0, z2: 0 }, fb = { b0: 0.6, a1: -0.15, z1: 0, z2: 0 }
const filt = (f, xs, ys, ns) => {
  for (let i = 0; i < xs.length; i++) {
    let v = xs[i]
    for (let k = 0; k < ns; k++) { const y = f.b0 * v + f.z1; f.z1 = y * f.a1 - f.z2; f.z2 = y; v = y }
    ys[i] = v
  }
  return ys[N - 1]
}
export let one = () => filt(fa, x, out, 2)
export let two = () => filt(fb, x2, x, 3)
export let same = () => filt(fa, out, out, 1)
export let zs = () => fa.z1 * 1000 + fa.z2 + fb.z1 * 7 + fb.z2
export let at = (k) => x[k] + out[k] * 3
`
  agrees(src, [['init'], ['one'], ['two'], ['one'], ['zs'], ['same'], ['zs'], ['at', 0], ['at', 37], ['at', 63]])
  if (onKernel()) return
  const [on, off] = both(src, 'filt')
  is([on.load, on.store], [1, 1], 'a round reads its sample and stores its output alone')
  ok(off.load > on.load && off.store > on.store, `with the pass off, the fields too (${off.load}/${off.store})`)
})

// The state in what a closure captured, one filter a channel, and in a plain array at literal
// indices, the coefficients in another: a round reads its sample and stores its output, and what
// it reads of the coefficients. Two closures of one variable, called in turn.
test('keep: a filter\'s state in captured variables and in a plain array', () => {
  const src = `const N = 64
const x = new Float64Array(N), a = new Float64Array(N), b = new Float64Array(N)
export let init = () => { let s = 7; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; x[i] = ((s >>> 8) & 1023) / 512 - 1 } }
const svf = (g) => { let s1 = 0, s2 = 0
  return [(xs, ys) => { for (let i = 0; i < xs.length; i++) { const v = (xs[i] - s2) * g, bp = v + s1; s1 = bp + v; const lp = bp * g + s2; s2 = lp + bp * g; ys[i] = lp } },
    () => s1 * 3 + s2, (v) => { s1 = v; s2 = -v }] }
const [L, Ls, Lset] = svf(0.3), [R, Rs, Rset] = svf(0.4)
export let left = () => { L(x, a); return a[N - 1] }
export let right = () => { R(a, b); return b[N - 1] }
export let same = () => { L(a, a); return a[N - 1] }
export let cells = () => Ls() * 100 + Rs()
export let reset = (v) => { Lset(v); Rset(v * 0.5) }
const z = [0, 0, 0, 0], c = [0.2, 0.4, 0.2, -0.3, 0.1]
const df1 = (xs, ys) => { for (let i = 0; i < xs.length; i++) { const v = xs[i], y = c[0] * v + c[1] * z[0] + c[2] * z[1] - c[3] * z[2] - c[4] * z[3]; z[1] = z[0]; z[0] = v; z[3] = z[2]; z[2] = y; ys[i] = y } }
export let direct = () => { df1(x, a); return a[N - 1] }
export let again = () => { df1(a, b); return b[N - 1] }
export let hist = (k) => z[k]
`
  agrees(src, [['init'], ['left'], ['cells'], ['right'], ['cells'], ['reset', 0.25], ['left'], ['right'], ['cells'], ['same'], ['cells'],
    ['direct'], ['hist', 0], ['hist', 1], ['hist', 2], ['hist', 3], ['again'], ['hist', 0], ['hist', 3]])
  if (onKernel()) return
  const [on, off] = both(src, 'df1')
  is(on.store, 1, 'the plain array\'s state: a round stores its output alone')
  is(off.store, 5, 'with the pass off, the four elements too')
  is(off.load - on.load, 4, 'and reads them no more')
  // (two loops: one past the test that every index is inside the output, one that tests each against its length)
  const [held, asWritten] = [ON, OFF].map(o => fnsOf(src, { ...o, unrollRounds: false }, /^\$closure/).filter(f => f.loops > 0))
  is(held.map(f => [f.loops, f.load, f.store]), [[2, 3, 2]], 'the captured variables: a round reads its sample and stores its output')
  is(asWritten.map(f => [f.loops, f.load, f.store]), [[2, 7, 6]], 'with the pass off, it reads and stores the two variables too')
})

// A polynomial evaluated into an element of a plain array (`v[i] = v[i] * x + c[j]`): each round waits for the one
// before, 1.09 ns an element on an M4 Max with the element in a register, as a typed array's, and 3.6 through memory;
// two rounds in lanes gained nothing (the lanes hold the terms, not the chain); the one NaN an array stores is made
// once, past the loop.
test('keep: an element of a plain array a loop steps, the one NaN made past it', () => {
  const src = `const v = Array(40).fill(0), c = Array(40).fill(0)
export let set = (n) => { for (let i = 0; i < n; i++) { v[i] = 0.5; c[i] = (i % 7) * 0.01 } }
export let f = (n, x) => { for (let i = 0; i < n; i++) { v[i] = i; for (let j = 0; j < n; j++) v[i] = v[i] * x + c[j] } return v[3] }
export let at = (i) => v[i]`
  agrees(src, [['set', 40], ['f', 0, 0.5], ['f', 7, 0.5], ['at', 6], ['f', 40, 0.5], ['at', 39], ['f', 40, 1e300], ['at', 0], ['f', 40, NaN], ['at', 39]])
  if (onKernel()) return
  const LANES = /v128|[if]\d+x\d+\./
  const inner = (optimize) => parse(src, optimize).filter(n => Array.isArray(n) && n[0] === 'func' && /^\$f/.test(String(n[1])))
    .flatMap(fn => { const out = []; const visit = (n) => { if (!Array.isArray(n)) return; if (n[0] === 'loop' && !JSON.stringify(n.slice(1)).includes('["loop"')) out.push(JSON.stringify(n)); n.forEach(visit) }; visit(fn); return out })
  const best = (loops) => loops.some(l => l.includes('"f64.mul"') && !l.includes('"f64.store"') && !l.includes('"f64.ne"') && !LANES.test(l))
  ok(best(inner({ ...ON, unrollRounds: false })), 'a loop of it stores nothing and normalizes nothing')
  ok(best(inner(2)), 'at the default level too')
  ok(!best(inner({ ...OFF, unrollRounds: false })), 'with the pass off, none')
  ok(!inner(ON).some(l => LANES.test(l)), 'and no loop of it runs in lanes')
})

// Where the variables or the elements are one another's: a variable another closure writes in the
// loop, two arrays that are one, an index that moves over the state, a state array replaced.
test('keep: state something else in the loop may write', () => {
  const src = `const N = 32
const x = new Float64Array(N)
export let init = () => { for (let i = 0; i < N; i++) x[i] = ((i * 37) % 11) / 8 - 0.5 }
const pair = () => { let s = 0, t = 1; return [(v) => { s = s * 0.5 + v; return t }, (v) => { t = t * 0.25 + s; return v + t }, () => s * 10 + t] }
const [p, q, r] = pair()
export let shared = () => { let k = 0; for (let i = 0; i < N; i++) { k += p(x[i]); k = k * 0.5 + q(x[i]) } return k + r() }
const st = [0, 0, 0, 0], also = st, other = [1, 2, 3, 4]
const run = (u, w) => { for (let i = 0; i < N; i++) { u[0] = u[0] * 0.5 + x[i]; w[0] = w[0] + u[0] * 0.25; u[1] = w[0] - w[1] } return u[1] }
export let one = () => run(st, also)
export let two = () => run(st, other)
export let moving = () => { for (let i = 0; i < N; i++) { st[0] = st[0] * 0.5 + st[i & 3]; st[(i * 3) & 3] += x[i] } return st[0] }
let cur = [0, 0]
export let replaced = () => { for (let i = 0; i < N; i++) { cur[0] = cur[0] * 0.5 + x[i]; if ((i & 7) === 7) cur = [cur[1], cur[0]]; cur[1] = cur[0] - x[i] } return cur[0] * 3 + cur[1] }
export let hist = (k) => st[k] * 100 + other[k]
`
  agrees(src, [['init'], ['shared'], ['shared'], ['one'], ['hist', 0], ['hist', 1], ['two'], ['hist', 0], ['hist', 1], ['moving'], ['hist', 0], ['hist', 2], ['hist', 3], ['replaced'], ['replaced']])
})

// A bit reader (bench/decode-alac's `read`): n bits at a cursor, the three bytes of a Uint8Array
// at `cursor >> 3`, the cursor a record's field, a class instance's, a nested record's, read back
// after the calls.
test('keep: a bit reader\'s cursor in a record\'s field, an instance\'s, a nested record\'s', () => {
  const src = `const N = 512
const data = new Uint8Array(1536), widths = new Int32Array(N)
export let init = () => { let s = 12345
  for (let i = 0; i < 1536; i++) { s = (s * 1103515245 + 12345) | 0; data[i] = (s >>> 16) & 255 }
  for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; widths[i] = 1 + ((s >>> 16) & 15) } }
const bb = { data, pos: 0 }
const read = (bb, n) => { let p = bb.pos, o = p >> 3, d = bb.data
  let v = (d[o] << 16 | d[o + 1] << 8 | d[o + 2]) << (p & 7) & 16777215
  bb.pos = p + n
  return v >>> 24 - n }
export let record = (start) => { bb.pos = start; let s = 0; for (let i = 0; i < N; i++) s = (s + read(bb, widths[i])) | 0; return s }
export let recordPos = () => bb.pos
class Reader {
  constructor(d) { this.d = d; this.pos = 0 }
  read(n) { const p = this.pos, o = p >> 3, d = this.d
    const v = (d[o] << 16 | d[o + 1] << 8 | d[o + 2]) << (p & 7) & 16777215
    this.pos = p + n
    return v >>> 24 - n }
}
const rd = new Reader(data)
export let instance = (start) => { rd.pos = start; let s = 0; for (let i = 0; i < N; i++) s = (s + rd.read(widths[i])) | 0; return s }
export let instancePos = () => rd.pos
const st = { bits: { pos: 0, data } }
export let nested = (start) => { st.bits.pos = start; let s = 0
  for (let i = 0; i < N; i++) { const n = widths[i], p = st.bits.pos, o = p >> 3, d = st.bits.data
    const v = (d[o] << 16 | d[o + 1] << 8 | d[o + 2]) << (p & 7) & 16777215
    st.bits.pos = p + n; s = (s + (v >>> 24 - n)) | 0 }
  return s }
export let nestedPos = () => st.bits.pos
`
  agrees(src, [['init'], ['record', 0], ['recordPos'], ['record', 7], ['recordPos'], ['instance', 0], ['instancePos'], ['instance', 13], ['instancePos'],
    ['nested', 0], ['nestedPos'], ['nested', 100], ['nestedPos']])
})

// What JavaScript lets a field and a typed array's elements share: the field holds the typed
// array and is replaced in the loop, the field is read by a key the loop computes (through
// Object.keys), the record is replaced in the loop. Each answers what Node answers.
test('keep: a field and a typed array\'s elements related as JavaScript lets them', () => {
  const src = `const N = 32
const data = new Float64Array(N)
export let init = () => { for (let i = 0; i < N; i++) data[i] = i * 0.25 }
const rec = { buf: new Float64Array(4), pos: 0 }
export let held = (n) => { let s = 0
  for (let i = 0; i < n; i++) { rec.buf[i & 3] = rec.pos; if ((i & 7) === 7) rec.buf = new Float64Array(4); rec.pos += rec.buf[(i + 1) & 3] + data[i & 31]; s += rec.buf[i & 3] }
  return s + rec.pos }
const cur = { pos: 1, step: 2 }, keys = Object.keys(cur)
export let keyed = (n) => { let s = 0
  for (let i = 0; i < n; i++) { const k = keys[i & 1]; s += cur[k] * data[i & 31]; cur.pos = cur.pos + data[(i + 3) & 31]; data[i & 31] = cur[k] }
  return s + cur.pos }
const ra = { pos: 0 }, rb = { pos: 100 }
export let replaced = (n) => { let r = ra, s = 0
  for (let i = 0; i < n; i++) { r.pos = r.pos + data[i & 31]; data[(i + 1) & 31] = r.pos; if ((i & 3) === 3) r = r === ra ? rb : ra; s += r.pos }
  return s + ra.pos + rb.pos }
export let at = (k) => data[k]
`
  agrees(src, [['init'], ['held', 20], ['held', 9], ['keyed', 17], ['keyed', 6], ['replaced', 13], ['replaced', 4], ['at', 1], ['at', 9], ['at', 30]])
})

// A struct-inlined array's records (their fields in the array's cells) and a union's packed
// cells beside a typed array: neither's fields carry a mark (src/ir/mem-alias.js markField),
// the typed array's elements do. Each answers what Node answers. (The records stay inlined
// where nothing reads the typed array: a read of it anywhere leaves them objects.)
test('keep: a struct-inlined array\'s records and a union\'s packed cells beside a typed array', () => {
  const inlined = `const t = new Int32Array(24)
const init = () => {
  const ps = []
  let s = 0x9e3779b9 | 0
  for (let i = 0; i < 24; i++) {
    s = (s ^ (s << 7)) | 0
    s = (s ^ (s >>> 9)) | 0
    ps.push({ x: (s >>> 2) & 255, y: (s >>> 5) & 255, vx: (1 + (s & 3)) | 0, vy: (1 + ((s >>> 9) & 3)) | 0 })
  }
  return ps
}
const step = (ps) => {
  let h = 0
  for (let it = 0; it < 5; it++) {
    for (let i = 0; i < 24; i++) {
      const p = ps[i]
      const nx = (p.x + p.vx) & 1023, ny = (p.y + p.vy) & 1023
      const wx = (p.vx ^ it) | 0, wy = (p.vy + 1) | 0
      t[i] = nx
      ps[i] = { x: nx, y: ny, vx: wx, vy: wy }
      h = Math.imul(h ^ (nx + ny * 31), 16777619)
    }
  }
  return h >>> 0
}
export let main = () => { let cs = step(init()); const ps = init(); return (cs + step(ps) + ps.length) | 0 }
`
  const union = `const u = new Float64Array(64)
export let main = () => {
  const rows = []
  let s = 0x1234abcd | 0
  for (let i = 0; i < 64; i++) {
    s ^= s << 13; s ^= s >>> 17; s ^= s << 5
    const k = s & 3, a = (s >>> 3) & 255, b = (s >>> 13) & 255
    if (k === 0) rows.push({ k: k, x: a, y: b })
    else if (k === 1) rows.push({ k: k, r: a })
    else if (k === 2) rows.push({ k: k, w: a, h: b })
    else rows.push({ k: k, n: a, s: b })
  }
  let h = 0
  for (let it = 0; it < 4; it++) {
    let sum = it | 0
    for (let i = 0; i < rows.length; i++) {
      const o = rows[i], k = o.k
      let m = 0
      if (k === 0) m = (o.x + o.y) | 0
      else if (k === 1) m = Math.imul(o.r, 3)
      else if (k === 2) m = Math.imul(o.w, o.h)
      else m = Math.imul(o.n, o.s)
      u[i] = u[i] * 0.5 + m
      sum = (sum + m + (u[(i + 1) & 63] | 0)) | 0
    }
    h = (Math.imul(h, 31) + sum) | 0
  }
  return h + u[7]
}
`
  agrees(inlined, [['main'], ['main']])
  agrees(union, [['main'], ['main']])
})

// The pass on its own, over functions written in WAT: each run beside the function as written on
// a memory of its own, the answers and the memory after equal. The head test runs once more ahead
// of the loop from memory, a location it reads among them; a location only stored is read nowhere;
// a `return` and a branch out of the loop write the locations back where they leave.
test('keep: on WAT, the head test ahead of the loop, a return, a branch out, a location only stored', () => {
  const text = `(module (memory (export "m") 1)
    (func $head (export "head") (param $p i32) (param $lim f64) (result i32) (local $i i32)
      (block $B (loop $L
        (br_if $B (f64.ge (f64.load offset=8 (local.get $p)) (local.get $lim)))
        (f64.store offset=8 (local.get $p) (f64.add (f64.load offset=8 (local.get $p)) (f64.const 1)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $L)))
      (local.get $i))
    (func $leave (export "leave") (param $p i32) (param $n i32) (result i32) (local $i i32)
      (block $out (loop $L
        (f64.store (local.get $p) (f64.add (f64.load (local.get $p)) (f64.const 1.5)))
        (br_if $out (f64.gt (f64.load (local.get $p)) (f64.const 100)))
        (if (i32.eq (local.get $i) (local.get $n)) (then (return (local.get $i))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $L)))
      (i32.const -1))
    (func $only (export "only") (param $p i32) (param $n i32) (local $i i32)
      (loop $L
        (f64.store offset=16 (local.get $p) (f64.convert_i32_s (local.get $i)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br_if $L (i32.lt_s (local.get $i) (local.get $n))))))`
  const plain = parseWat(text), kept = parseWat(text)
  for (const fn of kept) if (Array.isArray(fn) && fn[0] === 'func') keepLocations(fn)
  for (const fn of kept) if (Array.isArray(fn) && fn[0] === 'func') {
    is(count(fn, 'f64.load'), 0, `${fn[1]}: no load in the loop`)
    // (a store in the loop only where an arm leaves it: the write back of a return and of a branch out)
    is(count(fn, 'f64.store'), fn[1] === '$leave' ? 2 : 0, `${fn[1]}: stores in the loop`)
  }
  // (the test ahead of the loop reads the memory, the one in the loop the local)
  const head = kept.find(n => Array.isArray(n) && n[1] === '$head'), text2 = JSON.stringify(head)
  ok(/"br_if","\$__kpb\d+",\["f64.ge",\["f64.load"/.test(text2), 'the test ahead of the loop reads the memory')
  for (const [name, args, at, v] of [['head', [8, 5], 1, 7], ['head', [8, 5], 1, 0], ['head', [8, 0.5], 1, 0.25], ['leave', [64, 10], 8, 0], ['leave', [64, 1000], 8, 3],
    ['leave', [64, 0], 8, 99.5], ['only', [0, 0], 2, 5], ['only', [0, 9], 2, 5]]) {
    is(ran(kept, name, args, at, v), ran(plain, name, args, at, v), `${name}(${args}) from ${v}`)
  }
})
// How many of `op` stand in the loops of `fn`, and what `name` of module `m` answers and leaves in its memory from one double set.
const count = (fn, op) => { let c = 0; const w = (n, inL) => { if (!Array.isArray(n)) return; const here = inL || n[0] === 'loop'; if (here && n[0] === op) c++; for (const x of n) w(x, here) }; w(fn, false); return c }
const ran = (m, name, args, at, v) => { const e = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(m))).exports, f = new Float64Array(e.m.buffer, 0, 32); f[at] = v; const r = e[name](...args); return [r, [...f]] }

// An access through a temporary the loop writes once with an address it does not change (an
// access's base, staged) is of that address where the write has run: kept, the temporary written
// still where something else reads it. Not ahead of the write: a store's address read before its
// value writes the temporary, a write in an arm, a temporary of two writes.
test('keep: on WAT, an address through a temporary the loop writes once', () => {
  const STEP = `(br_if $L (i32.lt_s (local.tee $i (i32.add (local.get $i) (i32.const 1))) (local.get $n)))`
  const text = `(module (memory (export "m") 1)
    (func $staged (export "staged") (param $p i32) (param $q i32) (param $n i32) (result i32) (local $i i32) (local $b i32) (local $s i32)
      (loop $L
        (f64.store (local.tee $b (local.get $p)) (f64.add (f64.load (local.get $b)) (f64.const 1.5)))
        (f64.store offset=8 (local.get $b) (f64.add (f64.load offset=8 (local.get $b)) (f64.load (local.get $b))))
        (local.set $s (i32.add (local.get $s) (local.get $b)))
        ${STEP})
      (i32.add (local.get $s) (local.get $b)))
    (func $late (export "late") (param $p i32) (param $q i32) (param $n i32) (result i32) (local $i i32) (local $b i32)
      (local.set $b (local.get $q))
      (loop $L
        (f64.store (local.get $b) (f64.add (f64.load (local.tee $b (local.get $p))) (f64.const 1)))
        ${STEP})
      (local.get $b))
    (func $arm (export "arm") (param $p i32) (param $q i32) (param $n i32) (result i32) (local $i i32) (local $b i32)
      (local.set $b (local.get $q))
      (loop $L
        (if (i32.and (local.get $i) (i32.const 1)) (then (local.set $b (local.get $p))))
        (f64.store (local.get $b) (f64.add (f64.load (local.get $b)) (f64.const 1)))
        ${STEP})
      (local.get $b))
    (func $two (export "two") (param $p i32) (param $q i32) (param $n i32) (result i32) (local $i i32) (local $b i32)
      (loop $L
        (local.set $b (local.get $p))
        (f64.store (local.get $b) (f64.add (f64.load (local.get $b)) (f64.const 1)))
        (local.set $b (local.get $q))
        (f64.store (local.get $b) (f64.add (f64.load (local.get $b)) (f64.const 2)))
        ${STEP})
      (local.get $b))
    (func $nest (export "nest") (param $q i32) (param $r i32) (param $n i32) (result i32) (local $i i32) (local $j i32) (local $p i32) (local $b i32)
      (loop $O
        (f64.store offset=8 (local.tee $p (local.get $q)) (f64.convert_i32_s (local.get $j)))
        (local.set $i (i32.const 0))
        (loop $L
          (f64.store (local.get $p) (f64.add (f64.load (local.get $p)) (f64.const 1)))
          (f64.store (local.tee $b (local.get $r)) (f64.convert_i32_s (local.get $i)))
          ${STEP})
        (f64.store offset=64 (i32.add (local.get $r) (i32.shl (local.get $j) (i32.const 3))) (f64.const 9))
        (br_if $O (i32.lt_s (local.tee $j (i32.add (local.get $j) (i32.const 1))) (i32.const 3))))
      (local.get $j)))`
  const plain = parseWat(text), kept = parseWat(text)
  const of = (m, name) => m.find(n => Array.isArray(n) && n[0] === 'func' && n[1] === name)
  // (the nest's three locations are three objects' fields, as the emitter would mark them: the inner
  // loop keeps two, what it reads of the first ahead of it reads $p, which the outer loop, keeping
  // the third, still writes; a store of the first's field at an index holds it in the outer's memory)
  const mark = (n) => { if (!Array.isArray(n)) return; if (n[0] === 'f64.store' || n[0] === 'f64.load') n.mem = n[1] === 'offset=8' ? 'f1:0' : JSON.stringify(n[1]).includes('$r') ? 'f0:1' : 'f0:0'; n.forEach(mark) }
  mark(of(kept, '$nest'))
  for (const fn of kept) if (Array.isArray(fn) && fn[0] === 'func') keepLocations(fn)
  for (const [name, is0] of [['$staged', true], ['$nest', true], ['$late', false], ['$arm', false], ['$two', false]])
    is(count(of(kept, name), 'f64.store') < count(of(plain, name), 'f64.store'), is0, `${name}: ${is0 ? 'kept' : 'in memory'}`)
  is([count(of(kept, '$staged'), 'f64.load'), count(of(kept, '$staged'), 'f64.store')], [0, 0], '$staged: no access in the loop')
  for (const name of ['staged', 'late', 'arm', 'two', 'nest']) for (const n of [1, 2, 5]) for (const [at, v] of [[1, 7], [4, 0.5]])
    is(ran(kept, name, [8, 32, n], at, v), ran(plain, name, [8, 32, n], at, v), `${name}(8, 32, ${n}) from ${v} at ${at}`)
})

// The address reader the pass asks (optimize/address.js): a box made of a pointer and its tag and read
// back as a word is the pointer, so a field's store through the box and its load through the pointer
// are one location. Only where the bits added and the mask leave the low word as it was.
test('keep: a box made of a word and read back is the word, to the address reader', () => {
  const p = ['local.get', '$p'], key = (n) => { const l = linear(n); return l && keyOf(l) }
  const boxed = (k, mask, ext = 'i64.extend_i32_u') => ['i32.wrap_i64', ['i64.and', ['i64.or', ['i64.const', k], [ext, p]], ['i64.const', mask]]]
  is(key(boxed('0x7FFB000100000000', '4294967295')), key(p), 'tag and low-word mask')
  is(key(boxed('0x7FFB000100000000', '0xFFFFFFFFFFFFFFFF', 'i64.extend_i32_s')), key(p), 'a mask of all ones, a signed widening')
  is(key(['i32.wrap_i64', ['i64.extend_i32_u', p]]), key(p), 'a widening alone')
  ok(key(boxed('0x7FFB000100000008', '4294967295')) !== key(p), 'bits in the low word: another word')
  ok(key(boxed('0x7FFB000100000000', '4294967280')) !== key(p), 'a mask that cuts the low word: another word')
})

// What keeps a location in memory, on WAT: a second width at its bytes, a way out by a table, a
// memory other threads write.
test('keep: on WAT, not at two widths, not past a br_table out, not in a shared memory', () => {
  const text = `(module (memory 1)
    (func $widths (param $p i32) (param $n i32) (result i32) (local $i i32) (local $w i32)
      (loop $L
        (f64.store (local.get $p) (f64.add (f64.load (local.get $p)) (f64.const 1)))
        (local.set $w (i32.add (local.get $w) (i32.load offset=4 (local.get $p))))
        (br_if $L (i32.lt_s (local.tee $i (i32.add (local.get $i) (i32.const 1))) (local.get $n))))
      (local.get $w))
    (func $table (param $p i32) (param $k i32)
      (block $a (block $b (loop $L
        (f64.store (local.get $p) (f64.add (f64.load (local.get $p)) (f64.const 1)))
        (br_table $L $a $b (local.get $k))))))
    (func $plain (param $p i32) (param $n i32) (local $i i32)
      (loop $L
        (f64.store (local.get $p) (f64.add (f64.load (local.get $p)) (f64.const 1)))
        (br_if $L (i32.lt_s (local.tee $i (i32.add (local.get $i) (i32.const 1))) (local.get $n))))))`
  const fns = (m) => m.filter(n => Array.isArray(n) && n[0] === 'func')
  const a = parseWat(text), b = parseWat(text)
  for (const fn of fns(a)) keepLocations(fn)
  for (const fn of fns(b)) keepLocations(fn, { shared: true })
  const plain = fns(parseWat(text))
  fns(a).forEach((fn, k) => is(JSON.stringify(fn) === JSON.stringify(plain[k]), fn[1] !== '$plain', `${fn[1]}: ${fn[1] === '$plain' ? 'kept' : 'as written'}`))
  fns(b).forEach((fn, k) => is(JSON.stringify(fn), JSON.stringify(plain[k]), `${fn[1]}: as written in a shared memory`))
})

// An address of the counter's truncation reads the counter, which the loop writes: no location,
// though the address reader gives the truncation an atom of its own (the store was once kept as one
// location, its last value written back at the address the counter left; test/unswitch-typed-param.js).
test('keep: not at an address of a counter the loop converts', () => {
  const src = `export function f(which, n, empty) {
  const a = which === 0 ? new Float32Array(empty ? 0 : 4) : which === 1 ? new Float64Array(empty ? 0 : 4) : new BigInt64Array(4)
  try {
    for (let i = 0; i < n; i++) a[i] = i === 0 ? -0 : i === 1 ? NaN : i === 2 ? Infinity : -Infinity
  } catch (e) { return e.name }
  return [a[0], a[1], a[2], a[3]]
}`
  const host = oracle(src).f, show = (v) => Array.isArray(v) ? v.map(x => Object.is(x, -0) ? '-0' : String(x)).join() : String(v)
  for (const optimize of [ON, ...ownedLevels(0, 2, true)]) {
    const { f } = run(src, { optimize })
    for (const which of [0, 1, 2]) for (const n of [0, 1, 4, 5]) for (const empty of [false, true])
      is(show(f(which, n, empty)), show(host(which, n, empty)), `${JSON.stringify(optimize)} which=${which} n=${n} empty=${empty}`)
  }
})
