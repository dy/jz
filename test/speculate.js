// Speculative typed-param specialization (narrow's speculateTypedParams +
// emitSpeculativeCall) — the GUARDED sibling of the bimorphic clones, for the
// fftplan/provenance shape-class: kernel params whose args flow through Map
// caches, nullable memo globals, returned-object fields, or local-arrow
// harnesses and can therefore never be statically PROVEN typed. The pass
// clones the kernel with those params typed and every static call site
// dispatches through one masked NaN-box compare per speculated arg:
//   tags-all-match? call $kernel$spec(raw offsets…) : call $kernel(boxes…)
// Soundness NEVER rests on the evidence — the runtime guard eats nullish,
// views, plain arrays, anything — so these pins prove three things: the clone
// exists where evidence lands, values are exact on the fast path, and a
// guard MISS still computes the exact JS result through the original.
import test from 'tst'
import { ok, is, throws } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { oracle, jz, compile } from './util.js'

const opts = { wat: true, optimize: { level: 'speed', watr: false } }

test('speculate: nullable typed results preserve fast and fallback calls', () => {
  const src = `
    const make = n => { if (!n) return null; const a = new Float64Array(n); for (let i=0; i<n; i++) a[i]=i+1; return a }
    const forward = n => make(n)
    const sum = (a,n) => { let s=0; for (let i=0; i<n; i++) s+=a[i]; return s }
    export const f = n => sum(forward(n),n)`
  const js = oracle(src).f
  for (const optimize of levels(0, 2, 3)) {
    const f = jz(src, {optimize}).exports.f
    for (const n of [0, 1, 8, 0, 8]) is(f(n), js(n), `O${optimize}: n=${n}`)
  }
})

// A cached plan carries its field kinds through dictionary reads and memo globals.
const PLAN_SRC = `
const cache = {}
let lastN = 0, lastPlan = null
const makePlan = (n) => {
  const tw = new Float64Array(n)
  for (let i = 0; i < n; i++) tw[i] = i * 0.5
  const perm = new Uint32Array(n)
  for (let i = 0; i < n; i++) perm[i] = (n - 1) - i
  return { perm, tw }
}
const getPlan = (n) => {
  if (n === lastN) return lastPlan
  let p = cache[n]
  if (p === undefined) { p = makePlan(n); cache[n] = p }
  lastN = n; lastPlan = p
  return p
}
const kernel = (out, perm, tw, n) => {
  let s = 0
  for (let i = 0; i < n; i++) { const v = tw[perm[i]]; out[i] = v; s += v }
  return s
}
export let go = (n) => {
  const out = new Float64Array(n)
  const plan = getPlan(n)
  return kernel(out, plan.perm, plan.tw, n)
}`

test('summary: cached plan fields prove a typed kernel directly', () => {
  const w = compile(PLAN_SRC, opts)
  const i = w.indexOf('func $kernel\n')
  ok(i >= 0, 'kernel emitted')
  const body = w.slice(i, w.indexOf('\n  (func', i + 5))
  for (const name of ['out', 'perm', 'tw'])
    ok(body.includes(`(param $${name} i32)`), `${name} is a proven typed pointer`)
  ok(!/__typed_idx|__dyn_get|__arr_idx/.test(body), 'kernel reads/writes raw')
})

test('speculate: plan-field route is value-correct (fast path)', () => {
  const { exports } = jz(PLAN_SRC)
  // perm reverses; tw[i] = i*0.5 → s = Σ i·0.5 for i in [0,64) = 1008
  is(exports.go(64), 1008)
  is(exports.go(64), 1008)  // memo hit (lastPlan) — same route, same values
})

// guard MISS: same kernel, one call site feeds a plain Array — evidence stays
// (the other site's census), but at runtime the tag check fails and the
// ORIGINAL kernel must produce the exact generic-path result.
test('speculate: guard miss falls back to the original, value-exact', () => {
  const src = `
const mk = (n) => { const tw = new Float64Array(n); for (let i = 0; i < n; i++) tw[i] = i; return { tw } }
const P = mk(16)
const sum = (tw, n) => { let s = 0; for (let i = 0; i < n; i++) s += tw[i]; return s }
export let fast = (n) => sum(P.tw, n)
export let slow = (n) => { const a = [1, 2, 3, 4]; return sum(a, n) }`
  // (the guard's own case: where a function has a copy for each kind its callers hand, test/array-kinds.js, none is guarded)
  const w = compile(src, { ...opts, optimize: { ...opts.optimize, splitArrayKinds: false } })
  ok(w.includes('$sum$spec'), 'clone exists despite the mixed site (guard handles it)')
  const { exports } = jz(src)
  is(exports.fast(16), 120)   // Σ 0..15 — typed fast path
  is(exports.slow(4), 10)     // 1+2+3+4 — plain-array miss → original path
})

// the provenance harness shape: the kernel call sits inside a local arrow whose
// params carry the evidence through the arrow's OWN call sites (ret / field /
// Map / memo — one of each).
test('speculate: arrow-harness params meet evidence across arrow call sites', () => {
  const src = `
const mkRet = (n) => { const w = new Float64Array(n); for (let i = 0; i < n; i++) w[i] = 1; return w }
const mkPair = (n) => { const wre = new Float64Array(n); for (let i = 0; i < n; i++) wre[i] = 2; return { wre } }
const cache = new Map()
const getMap = (n) => { let p = cache.get(n); if (p === undefined) { p = mkPair(n); cache.set(n, p) } return p }
let last = null
const getMemo = (n) => { if (last === null) last = mkPair(n); return last }
const kernel = (tw, n) => { let s = 0; for (let i = 0; i < n; i++) s += tw[i]; return s }
export let go = (n) => {
  const a = mkRet(n)
  const b = mkPair(n).wre
  const c = getMap(n).wre
  const d = getMemo(n).wre
  const edge = (tw, h) => h + kernel(tw, n)
  let h = 0
  h = edge(a, h)
  h = edge(b, h)
  h = edge(c, h)
  h = edge(d, h)
  return h
}`
  const w = compile(src, opts)
  // The summary follows the arrow: every argument to `edge` is a Float64Array
  // (a call's result, a field, a Map's value, a memo), so `kernel`'s tw is
  // proven typed and takes the pointer ABI outright; no guarded clone is needed.
  ok(!w.includes('$kernel$spec'), 'no clone: the parameter is proven')
  ok(/\(func \$kernel\n\s+\(param \$tw i32\)/.test(w), 'kernel reads its typed parameter raw')
  const { exports } = jz(src)
  // n=8: ret contributes 8·1, each pair edge 8·2 → 8 + 3·16 = 56
  is(exports.go(8), 56)
})

// the write gate: one assignment to the prop anywhere kills the census — no
// clone, everything stays on the (correct) dynamic path.
test('speculate: a written field prop disables census evidence', () => {
  const src = `
const mk = (n) => { const tw = new Float64Array(n); return { tw } }
const P = mk(16)
export let poke = (x) => { P.tw = x; return 1 }
const sum = (tw, n) => { let s = 0; for (let i = 0; i < n; i++) s += tw[i]; return s }
export let go = (n) => sum(P.tw, n)`
  const w = compile(src, opts)
  ok(!w.includes('$sum$spec'), 'no clone for a rewritable field')
})

// A failed speculation guard retains the original nullish receiver check.
test('speculate: nullish table falls through the guard and throws TypeError', () => {
  const src = `
const mk = (n) => { const tw = new Float64Array(n); for (let i = 0; i < n; i++) tw[i] = i; return { tw } }
const P = mk(8)
const sum = (tw, n) => { let s = 0; for (let i = 0; i < n; i++) s += tw[i]; return s }
export let fast = (n) => sum(P.tw, n)
export let nul = (n) => sum(null, n)`
  const { exports } = jz(src)
  is(exports.fast(8), 28)               // Σ 0..7 — typed fast path
  const control = jz(src, { optimize: 0 }).exports
  is(exports.nul(0), 0, 'zero iterations never dereference the receiver')
  throws(() => exports.nul(4), TypeError)
  throws(() => control.nul(4), TypeError)
})

test('speculate: a parameter whose body stores a value of another kind in it takes no typed copy', () => {
  // The copy's parameter is the array's address: an array, a view, a string or an object stored under the name was read
  // as elements of the array it had come as, or past the memory's end. Two element types make two copies (narrow/specialize.js).
  const src = `const over = (v, w) => { if (w) v = w; let s = 0; for (let i = 0; i < v.length; i++) s += v[i]; return s }
    const made = (v) => { if (v.length > 3) v = Array.from(v, x => x + 0.5); let s = 0; for (let i = 0; i < v.length; i++) s += v[i]; return s }
    const both = (v) => { if (v.length > 3) v = Array.from(v, x => x + 0.5); let s = 0; for (let i = 0; i < v.length; i++) s += v[i]; return s }
    const views = (v) => { let n = 0; while (v.length > 0) { n += v.length; v = v.subarray(1) } return n }
    const texts = (v, w) => { if (w) v = 'abc'; let s = 0; for (let i = 0; i < v.length; i++) s += v[i]; return s }
    const turns = (v) => { if (v.mk != null) v = v.mk(); if (v.next == null) return -1; let s = 0; for (let i = 0; i < 3; i++) s += v.next(); return s }
    const same = (v, n) => { if (n > 2) v = new Float64Array(n); let s = 0; for (let i = 0; i < v.length; i++) { v[i] += i; s += v[i] } return s }
    const f = () => new Float64Array([1, 2]), u = () => new Uint8Array([3, 4]), four = [1, 2, 3, 4]
    export const main = () => {
      const o = { a: f(), b: [3, 4, 5.5], c: 'ab' }, t = u(); let n = 3
      t.mk = () => ({ next: () => n++ })
      return [over(o.a), over(o.a, o.b), over(o.a, o.c), over(u(), f()), made(f()), made(new Float64Array(four)), both(f()), both(new Float64Array(four)), both(u()), both(new Uint8Array(four)),
        views(new Float64Array(3)), views(u()), texts(f()), texts(f(), 1), texts(u(), 1), turns(t), turns(u()), same(f(), 1), same(f(), 5)]
    }`
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) is(jz(src, { optimize }).exports.main(), oracle(src).main(), `O${optimize}`)
  // (one made of the same kind keeps the copy)
  const kept = `const same = (v, n) => { if (n > 2) v = new Float64Array(n); let s = 0; for (let i = 0; i < v.length; i++) s += v[i]; return s }
    export const main = (n) => { const o = { a: new Float64Array([1, 2]), b: 1 }; return same(o.a, n) }`
  if (levels(2).length) ok(compile(kept, { wat: true, optimize: { level: 2, sourceInline: false, inlineFns: false, watr: false } }).includes('$same$spec'), 'the copy stands')
})
