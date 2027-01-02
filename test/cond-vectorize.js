// i32 conditional maps over typed arrays must NARROW to i32 and VECTORIZE (i32x4),
// not round-trip through f64. Two paths:
//   • `?:` lowered to (if result f64): toI32 distributes ToInt32 through it,
//     recursively for nested chains (src/optimize/index.js).
//   • `?:` lowered to a branchless `select` with two distinct arms: the lanes take
//     the general select → v128.bitselect for EVERY lane type, not just float
//     (src/optimize/vectorize/). (Clamp/abs shapes fold to specialized i32x4 ops.) The
//     pin is bit-exactness across opt0 / noSimd / speed AND that the speed build
//     vectorizes as i32x4 (the narrowing held — an f64x2 body would be a lost
//     narrowing).
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { jz, compile, funcWat, oracle, unguardedSaturations } from './util.js'
import { ownedLevels } from './_matrix.js'
import parseWat from 'watr/parse'

const runF = (src, o) => jz(src, { optimize: o }).exports.run()
const watRun = (src) => funcWat(compile(src, { wat: true, optimize: { level: 'speed' } }), 'run')

function pin(name, src, { bitselect = false } = {}) {
  const f = watRun(src)
  ok(/i32x4/.test(f), `${name}: vectorizes as i32x4 (narrowing held)`)
  if (bitselect) ok(/v128\.bitselect/.test(f), `${name}: general select lifted to bitselect`)
  const a = runF(src, 0), b = runF(src, { level: 'speed', noSimd: true }), c = runF(src, { level: 'speed' })
  ok(a === b && a === c, `${name}: bit-exact opt0/noSimd/speed (${a})`)
}

test('cond-vectorize: a remainder by a constant holds its word, its lanes truncated with no test', () => {
  const src = `const a = new Int32Array(64), o = new Int32Array(64), b = new Uint8Array(64)
  export let init = () => { for (let i = 0; i < 64; i++) a[i] = i < 8 ? [0, -1, 1, 2147483647, -2147483648, 299, -300, 300][i] : Math.imul(i * 2654435761, i + 7) >> (i & 15) }
  export let whole = () => { for (let i = 0; i < 64; i++) o[i] = (a[i] * 13) % 300; return o.join() }
  export let byte = () => { for (let i = 0; i < 64; i++) b[i] = (a[i] * 4096) % -7; return b.join() }
  export let wide = () => { for (let i = 0; i < 64; i++) o[i] = (a[i] * 4194301) % 4294967296; return o.join() }`
  const want = oracle(src)
  want.init()
  for (const optimize of ownedLevels(0, 2, 'speed')) {
    const got = jz(src, { optimize }).exports
    got.init()
    for (const f of ['whole', 'byte', 'wide']) is(got[f](), want[f](), `${f} at ${optimize}`)
  }
  const f = funcWat(compile(src, { wat: true, optimize: 'speed' }), 'whole', 'whole$exp')
  ok(/f64x2\.trunc/.test(f), 'the remainder takes lanes')
  is(f.match(/v128\.any_true/g), null, 'no strip asks whether a lane left the word')
})

test('cond-vectorize: a remainder by a power of two of what is not below zero is the low bits of its word', () => {
  // (the first counts from a constant the code ahead of the loop sets, the last from below zero)
  const src = `const o = new Float64Array(64)
  export let made = (n) => Array.from({ length: n }, (_, i) => (i * 37 + 11) % 128).join()
  export let down = (n, p) => { o.fill(0); for (let i = p; i < n; i++) o[i + 8] = (i * 37) % 128; let h = ''; for (let i = 0; i < 64; i++) h += (Object.is(o[i], -0) ? '-0' : o[i]) + ','; return h }`
  const want = oracle(src)
  for (const optimize of ownedLevels(0, 2, 'speed')) {
    const got = jz(src, { optimize }).exports
    for (const n of [0, 1, 7, 40]) is(got.made(n), want.made(n), `made(${n}) at ${optimize}`)
    for (const p of [0, 3, -8]) is(got.down(48, p), want.down(48, p), `from ${p} at ${optimize}`)
  }
  const f = (name) => funcWat(compile(src, { wat: true, optimize: 'speed' }), name, `${name}$exp`)
  ok(/v128\.and/.test(f('made')) && !/f64x2\.(div|trunc)/.test(f('made')), 'the bits, no division')
  ok(!/v128\.and\b/.test(f('down')), 'and a dividend that may be below zero keeps its sign')
})

test('cond-vectorize: clamp → i32x4', () => {
  pin('clamp', `export let run = () => {
    let a = new Int32Array(64); for (let i = 0; i < 64; i++) a[i] = (i * 5) & 127
    for (let i = 0; i < 64; i++) a[i] = (a[i] > 50) ? 50 : a[i]
    let s = 0; for (let i = 0; i < 64; i++) s = (s + a[i]) | 0; return s }`)
})

test('cond-vectorize: two-arm select → i32x4 bitselect', () => {
  // P0-2 ledger (2026-08-02): the `then` arm was bare `a[i] * 2` — an Int32Array
  // element is a genuinely FULL-RANGE i32 (no narrowing load width like a
  // Uint8/16Array, and jz has no whole-program proof that every WRITE into `a`
  // stays masked), so `a[i]*2` is not actually provably i32-safe — the OLD
  // `mulFitsI32` admitted it anyway (bounding only the literal `2` side), which
  // was live-unsound (confirmed: `a[0]=2000000000; a[0]*2` wrapped to -294967296
  // instead of 4000000000 at HEAD). Re-mask `a[i]` before the multiply
  // (`(a[i]&127)*2 ≤ 254`, genuinely i32-safe) so this test again exercises its
  // OWN subject — the two-arm-select-to-bitselect lift — decoupled from the
  // (separate, now-fixed) product-safety question.
  //
  // P0-2 SIBLING (2026-08-02): same story for the `else` arm, which was bare
  // `a[i] + 1` — also not provably i32-safe (a[i] could be within 1 of
  // INT32_MAX), so the now-corrected `addFitsI32` can't admit it as a bare
  // i32.add either, and the vectorizer follows suit. Re-mask it too
  // (`(a[i]&127)+1 ≤ 128`, genuinely i32-safe) for the same reason.
  pin('two-arm', `export let run = () => {
    let a = new Int32Array(64); for (let i = 0; i < 64; i++) a[i] = (i * 5) & 127
    for (let i = 0; i < 64; i++) a[i] = (a[i] > 50) ? ((a[i] & 127) * 2) : ((a[i] & 127) + 1)
    let s = 0; for (let i = 0; i < 64; i++) s = (s + a[i]) | 0; return s }`, { bitselect: true })
})

test('cond-vectorize: nested ternary chain → i32x4 bitselect', () => {
  pin('nested', `export let run = () => {
    let a = new Int32Array(64); for (let i = 0; i < 64; i++) a[i] = (i * 7) & 63
    for (let i = 0; i < 64; i++) a[i] = ((3 < a[i]) ? (2 & a[i]) : ((7 < a[i]) ? a[i] : 1)) | 0
    let s = 0; for (let i = 0; i < 64; i++) s = (s + a[i]) | 0; return s }`, { bitselect: true })
})

// An integer comparison choosing between float64 values (a bitmap seeding a
// distance field: `d[i] = bmp[i] === 1 ? 0 : INF`): the two lanes' integers
// compare in i32x4 lanes and each answer widens to its 64-bit lane, the mask
// of an f64x2 bitselect.
test('cond-vectorize: an integer comparison selects float64 lanes', () => {
  const src = (T, cond) => `const seed = (a, d, n, k) => { for (let i = 0; i < n; i++) d[i] = ${cond} ? 0.25 : 1e20 }
  export let run = (n, k) => {
    const a = new ${T}(n), d = new Float64Array(n)
    let s = 7
    for (let i = 0; i < n; i++) { s = (s * 1103515245 + 12345) | 0; a[i] = (s >> 8) % 300 }
    seed(a, d, n, k | 0)
    let h = 0
    for (let i = 0; i < n; i++) h = (h * 31 + (d[i] === 1e20 ? 7 : 3)) % 1000000007
    return h }`
  // (`mask`: the scalar test compares integers; a u16 against `k` compares as float64 there)
  for (const [T, cond, mask] of [['Uint8Array', 'a[i] === 1', true], ['Int8Array', 'a[i] < -3', true], ['Uint16Array', 'a[i] >= k', false], ['Int32Array', 'a[i] !== k', true]]) {
    const s = src(T, cond)
    const w = compile(s, { wat: true, optimize: { level: 'speed' } })
    const f = funcWat(w, 'run')
    ok(/v128\.bitselect/.test(f), `${T} ${cond}: the map runs in f64x2 lanes`)
    if (mask) ok(/i64x2\.extend_low_i32x4_s/.test(f), `${T} ${cond}: its mask is the integer comparison widened`)
    const host = new Function(s.replace('export let run =', 'return'))()
    for (const o of ownedLevels(0, { level: 'speed', noSimd: true }, { level: 'speed' })) {
      const run = jz(s, { optimize: o }).exports.run
      for (const n of [0, 1, 2, 5, 64, 67]) for (const k of [1, 120, -2])
        is(run(n, k), host(n, k), `${T} ${cond}, ${JSON.stringify(o)}: n=${n} k=${k}`)
    }
  }
})

// The speed build's WAT of function `name` (the kernels inline into `go`: WASI reserves `run` for its void command entry), and the module run
// at every level beside the host.
const funcWatOf = (src, name, extra = {}) => funcWat(compile(src, { wat: true, optimize: { level: 'speed', ...extra } }), name)
const LEVELS = ownedLevels(0, { level: 'speed', noSimd: true }, { level: 'speed' })
const agree = (label, src, argSets, extra = {}) => {
  const host = new Function(src.replace('export let go =', 'return'))()
  for (const o of LEVELS) {
    const run = jz(src, { optimize: o && { ...o, ...extra } }).exports.go
    for (const args of argSets) is(run(...args), host(...args), `${label}, ${JSON.stringify(o)}: ${JSON.stringify(args)}`)
  }
}

// A local one path of a conditional writes and another leaves alone keeps the
// previous iteration's value there: it is carried, not lane data, and the loop
// stays scalar.
test('cond-vectorize: a conditional write some path skips is loop-carried', () => {
  // (a constant count: the loop a run-time count bounds is not vectorized to begin with)
  const carried = (T, mix, n) => `export let go = () => {
    const a = new ${T}(${n}), o = new ${T}(${n})
    for (let i = 0; i < ${n}; i++) a[i] = ((i * 37) % 11) - 5
    let t = 1
    for (let i = 0; i < ${n}; i++) { const x = a[i]; if (x > 0) t = x; o[i] = ${mix} }
    let s = 0; for (let i = 0; i < ${n}; i++) s = (s * 3 + o[i]) % 1000003; return s }`
  for (const [T, mix] of [['Float64Array', 't'], ['Int32Array', 't + x'], ['Float32Array', 't * 2']])
    for (const n of [7, 64, 67]) agree(`${T} carried, ${n} elements`, carried(T, mix, n), [[]])
  const both = `const f = (a, o, n) => { for (let i = 0; i < n; i++) { const x = a[i]; let t = 0; if (x > 0) t = x; else t = -x; o[i] = t } }
  export let go = (n) => {
    const a = new Float64Array(n), o = new Float64Array(n)
    for (let i = 0; i < n; i++) a[i] = ((i * 37) % 11) - 5.5
    f(a, o, n)
    let s = 0; for (let i = 0; i < n; i++) s = s * 3 + o[i]; return s }`
  ok(/v128\.bitselect/.test(funcWatOf(both, 'go')), 'written on both paths: f64x2 lanes')
  agree('both paths', both, [[0], [3], [64], [65]])
})

// Several assignments under a mask (a rounding step behind a run-time flag, which
// lowers to three statements, and else arms that assign more than one local): each
// arm runs on every lane and every assignment keeps the old value where the mask is off.
test('cond-vectorize: several assignments per arm run under the arm\'s mask', () => {
  // (unswitching off: it copies the loop per answer of a flag it can name, and the
  // lift is what remains where it does not, a flag of record fields in pcmconvert)
  const flagged = `const conv = (src, dst, n, scale, lo, hi) => {
    const round = hi - lo > 2
    for (let i = 0; i < n; i++) {
      let v = src[i] * scale
      if (round) v = Math.round(v)
      dst[i] = v < lo ? lo : v > hi ? hi : v
    }
  }
  export let go = (n, lo, hi) => {
    const src = new Float32Array(n), dst = new Float64Array(n)
    for (let i = 0; i < n; i++) src[i] = Math.fround(((i * 37) % 23) / 9 - 1.2 + (i % 4) * 0.125)
    conv(src, dst, n, 100.5, lo, hi)
    let s = 0; for (let i = 0; i < n; i++) s = s * 1.0001 + dst[i]; return s }`
  const noUnswitch = { unswitchLoops: false }
  const f = funcWatOf(flagged, 'go', noUnswitch)
  ok(/f64x2\.nearest/.test(f) && /v128\.bitselect/.test(f), 'the flagged rounding runs in f64x2 lanes')
  agree('flagged rounding', flagged, [[0, -100, 100], [5, -100, 100], [64, -50, 70], [67, -1, 1], [33, -1e9, 1e9]], noUnswitch)

  const ladder = `const f = (a, o, n) => {
    for (let i = 0; i < n; i++) {
      let v = a[i], w = v * 2
      if (v > 0.5) { w = v - 1; v = w * w }
      else if (v < -0.5) { w = v + 1; v = -w }
      else { v = v * 3; w = w + v }
      o[i] = v + w
    }
  }
  export let go = (n) => {
    const a = new Float64Array(n), o = new Float64Array(n)
    for (let i = 0; i < n; i++) a[i] = ((i * 29) % 17) / 5.5 - 1.5
    f(a, o, n)
    let s = 0; for (let i = 0; i < n; i++) s = s * 1.0001 + o[i]; return s }`
  ok(/v128\.bitselect/.test(funcWatOf(ladder, 'go')), 'the multi-assignment else-if ladder runs in f64x2 lanes')
  agree('assignment ladder', ladder, [[0], [1], [2], [9], [64], [67]])
})

// An integer element stored from float arithmetic whose range the program decides at
// run time (clamp bounds passed in): the vector truncation where every lane lies inside
// ±2³¹, the exact conversion lane by lane otherwise (NaN, the infinities, wrapping
// magnitudes), each agreeing with the host.
test('cond-vectorize: an exact integer store truncates in lanes inside a word', () => {
  const VALUES = [0, -0, 0.5, -0.5, 1.75, -1.75, 32767.9, -32768.9, 65535.5, 2147483647.5, -2147483648.5,
    2147483648, -2147483649, 4294967296.25, -1e12, 1e15, 2 ** 53, NaN, Infinity, -Infinity, 123.456, -98765.4321]
  const src = (T) => `const enc = (x, out, n, lo, hi) => {
    for (let i = 0; i < n; i++) { const v = x[i] * 1.5; out[i] = v < lo ? lo : v > hi ? hi : v }
  }
  export let go = (n, lo, hi, seed) => {
    const x = new Float64Array(n), out = new ${T}(n)
    const vals = [${VALUES.map(v => Object.is(v, -0) ? '-0' : String(v)).join(', ')}]
    for (let i = 0; i < n; i++) x[i] = vals[(i * 7 + seed) % vals.length]
    enc(x, out, n, lo, hi)
    let h = 0; for (let i = 0; i < n; i++) h = (h * 31 + out[i]) % 1000000007; return h }`
  for (const T of ['Int16Array', 'Int32Array', 'Uint8Array']) {
    const s = src(T)
    const f = funcWatOf(s, 'go')
    // (a NaN's word is 0 or the lowest, one past the word an end of it: the relaxed truncation, cheaper on x64)
    ok(/i32x4\.relaxed_trunc_f64x2_s_zero/.test(f) && !/trunc_sat_f64x2/.test(f), `${T}: the store truncates in lanes`)
    is(unguardedSaturations(f), 0, `${T}: no word is kept unasked`)
    // (an engine without relaxed SIMD: the saturating truncation under the same test)
    const p = funcWatOf(s, 'go', { relaxedSimd: false })
    ok(/i32x4\.trunc_sat_f64x2_s_zero/.test(p) && !/relaxed_/.test(p), `${T}, relaxedSimd:false: trunc_sat in lanes`)
    is(unguardedSaturations(p), 0, `${T}, relaxedSimd:false: no word is kept unasked`)
    const args = []
    for (const [lo, hi] of [[-40000, 40000], [-1e300, 1e300], [-Infinity, Infinity], [-3, 3]])
      for (const [n, seed] of [[0, 0], [1, 3], [2, 17], [44, 0], [45, 5]]) args.push([n, lo, hi, seed])
    agree(T, s, args)
    const host = new Function(s.replace('export let go =', 'return'))(), go = jz(s, { optimize: { level: 'speed', relaxedSimd: false } }).exports.go
    for (const a of args) is(go(...a), host(...a), `${T}, relaxedSimd:false: ${JSON.stringify(a)}`)
  }
})

// An arm that calls runs only where a lane takes it. A remainder by a literal keeps the long
// division for a dividend past 2^53 (`x - trunc(x / m) * m` rounds there), and in lanes the
// blend ran that arm, a call a pair, for every pair of a loop none of whose dividends was:
// `y[i] = x[i] % 7` over 4096 numbers below a thousand ran 171 ms for twenty million elements
// on an Apple M4 Max, 23 behind the test of the mask. A pair with lanes on both sides blends
// as before; the test is of the mask's bytes, whole lanes of ones or zeros at any width.
test('cond-vectorize: an arm that calls runs only where a lane takes it', () => {
  const VALUES = [0, -0, 0.5, -0.5, 6.5, 7, -7, 13.25, -1e6, 123456.789, 2 ** 53 - 1, 2 ** 53, 2 ** 53 + 2, -(2 ** 60), 1e22, -1e300,
    NaN, Infinity, -Infinity, 5e-324, 999.5, -999.5]
  const src = (body) => `const map = (x, y, n) => { for (let i = 0; i < n; i++) y[i] = ${body} }
  export let go = (n, seed, step) => {
    const x = new Float64Array(n), y = new Float64Array(n)
    const vals = [${VALUES.map(v => Object.is(v, -0) ? '-0' : String(v)).join(', ')}]
    for (let i = 0; i < n; i++) x[i] = vals[(i * step + seed) % vals.length]
    map(x, y, n)
    let h = 0; for (let i = 0; i < n; i++) { const v = y[i]; h = (h * 31 + (v !== v ? 7 : v === 0 ? (1 / v > 0 ? 1 : 2) : (v % 1000003 + 1000003) % 1000003)) % 1000000007 } return h }`
  // (every lane small, every lane far, and pairs of one and the other: `step` walks the values)
  const args = []
  for (const n of [0, 1, 2, 3, 44, 45]) for (const [seed, step] of [[0, 1], [3, 7], [9, 0], [10, 0], [14, 0], [5, 11]]) args.push([n, seed, step])
  // Whether every call of `callee` in `f` stands in an arm of an `if` that tests `test`, or its opposite.
  const calledBehind = (f, callee, test) => {
    let calls = 0, guarded = 0
    const walk = (n, under) => {
      if (!Array.isArray(n)) return
      if (n[0] === 'call' && n[1] === callee) { calls++; if (under) guarded++ }
      const tests = n[0] === 'if' && n.some(c => Array.isArray(c) && (c[0] === test || c[0] === 'i32.eqz' && c[1][0] === test))
      for (const c of n) walk(c, under || (tests && Array.isArray(c) && (c[0] === 'then' || c[0] === 'else')))
    }
    walk(parseWat(f), false)
    return calls > 0 && calls === guarded
  }
  // the far arm is the else's: the fast arm alone where every lane takes it
  const rem = src('x[i] % 7'), fr = funcWatOf(rem, 'go')
  ok(/f64x2\.trunc/.test(fr) && /call \$__rem_v/.test(fr), 'a remainder by a literal: the form in lanes, the long division its far arm')
  ok(calledBehind(fr, '$__rem_v', 'i8x16.all_true'), 'the far arm is called behind the test that every lane is near')
  agree('x % 7', rem, args)
  // the calling arm is the then's: skipped where no lane takes it
  const atan = src('x[i] > 100 ? Math.atan2(x[i], 3) : x[i] * 0.5'), fs = funcWatOf(atan, 'go')
  ok(/call \$math\.atan2_2/.test(fs) && calledBehind(fs, '$math.atan2_2', 'v128.any_true'), 'an arctangent one arm takes: called behind the test that some lane takes it')
  agree('x > 100 ? atan2(x, 3) : x / 2', atan, args)
  agree('x > 100 ? sin(x) : x / 2', src('x[i] > 100 ? Math.sin(x[i]) : x[i] * 0.5'), args)
})

// A choice every pass makes alike, by what no pass changes, is a branch over the strip's lanes: what an arm
// gathers from places of each pass's own is addressed in that arm, whatever reads by them past it.
test('cond-vectorize: a gather in an arm every pass takes alike', () => {
  const s = `const t = new Float64Array(16), u = new Int32Array(16), x = new Float64Array(64), k = new Int32Array(64)
  export let set = () => { for (let i = 0; i < 16; i++) { t[i] = i * 1.25 - 3; u[i] = i * 7 - 20 } for (let i = 0; i < 64; i++) { x[i] = (i * 37 % 23) * 0.5; k[i] = i * 5 & 15 } }
  const pack = (y) => { let h = 0; for (let i = 0; i < 64; i++) h = (h * 31 + y[i] * 8) % 1000003; return h }
  export let dither = (mode, row) => { const y = new Float64Array(64)
    for (let i = 0; i < 61; i++) { const thr = mode === 2 ? (t[row + (i & 3)] + 0.5) * 0.25 : mode === 3 ? u[row + (i & 7)] * 0.5 : 1; y[i] = x[i] >= thr ? x[i] * thr : thr }
    return pack(y) }
  export let before = (mode) => { const y = new Float64Array(64)
    for (let i = 0; i < 61; i++) { const j = k[i], a = mode === 1 ? t[j] * 2 : x[i]; y[i] = a * x[i] + t[j] + t[j ^ 1] }
    return pack(y) }
  export let after = (mode) => { const y = new Float64Array(64)
    for (let i = 0; i < 61; i++) { const j = k[i], b = t[j] * x[i]; y[i] = mode === 1 ? b + t[j] * 2 + u[j] : b - x[i] }
    return pack(y) }`
  const want = oracle(s)
  want.set()
  for (const optimize of [2, 'speed']) {
    const got = jz(s, { optimize }).exports
    got.set()
    for (const mode of [0, 1, 2, 3]) {
      for (const row of [0, 4, 8]) is(got.dither(mode, row), want.dither(mode, row), `a table by mode ${mode}, row ${row}, at ${optimize}`)
      is(got.before(mode), want.before(mode), `read in the arm, then by every pass: mode ${mode} at ${optimize}`)
      is(got.after(mode), want.after(mode), `read by every pass, then in the arm: mode ${mode} at ${optimize}`)
    }
  }
})

// `d === 0` over an element of words, `d` a double wherever else it is read: the words are compared,
// signed or unsigned as both are read, in the lanes the elements are loaded in.
test('cond-vectorize: a comparison of numbers that are words is a comparison of words', () => {
  const V = { Uint32Array: '0, 1, 2, 255, 256, 65535, 65536, 2147483647, 2147483648, 4294967295, 4294967294, 7',
    Int32Array: '0, 1, -1, 2, -2, 255, 65536, 2147483647, -2147483648, -2147483647, 7, -7',
    Uint8Array: '0, 1, 2, 127, 128, 129, 254, 255, 7, 9, 30, 200', Int16Array: '0, 1, -1, 32767, -32768, -32767, 255, 256, -256, 7, -7, 9' }
  // (the bounds of each reading, past them, and what is no word)
  const K = ['0', '-0', '1', '-1', '255', '2147483647', '2147483648', '4294967295', '-2147483648', '4294967296', '-2147483649', '1.5', 'NaN', 'b[i]', '(b[i] + 1)']
  for (const [T, U] of [['Uint32Array', 'Uint32Array'], ['Uint32Array', 'Int32Array'], ['Int32Array', 'Int32Array'], ['Uint8Array', 'Uint8Array'], ['Uint8Array', 'Int16Array'], ['Int16Array', 'Int16Array']])
    for (const rel of T === U ? ['===', '!==', '<', '<=', '>', '>='] : ['===', '<']) {
      const s = `const a = ${T}.from([${V[T]}, ${V[T]}]), b = ${U}.from([${V[U].split(', ').reverse()}, ${V[U]}]), N = 24\n` + K.map((k, j) =>
        `export let f${j} = () => { const o = new Float64Array(N); for (let i = 0; i < N; i++) { const d = a[i]; o[i] = d ${rel} ${k} ? d * 0.5 : d + 0.25 } return o }`).join('\n')
      const want = oracle(s), got = jz(s, { optimize: 'speed' }).exports
      K.forEach((k, j) => is([...got[`f${j}`]()], [...want[`f${j}`]()], `${T} element ${rel} ${k === 'b[i]' ? U + ' element' : k}`))
    }
  const f = funcWatOf(`const a = new Uint32Array(64), o = new Float64Array(64)
  export let go = () => { for (let i = 0; i < 64; i++) { const d = a[i]; o[i] = d === 0 ? 1 : d * 0.5 } }`, 'go')
  ok(/i32x4\.eq/.test(f) && !/f64x2\.eq/.test(f), 'one comparison of four words')
})

// Two arms that end in a store to one place store once, after them, at the place as it reads there: an index the arm
// wrote again in an `if` of its own, or read before it wrote it, named another, and one stepped in both arms never
// came to an end (a stack overflow as it compiled).
test('cond-vectorize: both arms store where each names the place', () => {
  const bodies = {
    'an index of its own in each arm': 'if (a[i] > 2) { const k = i ^ 1; o[k] = a[i] } else { const k = i ^ 1; o[k] = -1 }',
    'an index both step': 'if (a[i] > 2) { j = j + 1 | 0; o[j & 31] = a[i] } else { j = j + 1 | 0; o[j & 31] = -a[i] }',
    'an index given itself': 'let k = i; if (a[i] > 2) { k = k; o[k] = a[i] } else { o[k] = 2 }',
    'an index written again in an arm of the arm': 'let k = i; if (a[i] > 1) { k = i; if (a[i] > 3) k = i ^ 1; o[k] = a[i] } else { o[i] = 2 }',
    'an index read before it is written': 'let k = i ^ 1, m = 0; if (a[i] > 2) { m = k; k = i; o[m] = a[i] } else { o[i] = 2 } t += k + m',
    'an index the other arm writes': 'let k = i; if (a[i] > 2) { k = i ^ 1; o[k] = 1 } else { o[k] = 2 } t += k',
  }
  const s = Object.values(bodies).map((b, n) => `export const f${n} = (m) => { const a = new Float64Array(16), o = new Float64Array(32); let j = 0, t = 0
    for (let i = 0; i < 16; i++) a[i] = (i * 7 + m) % 5
    for (let i = 0; i < 16; i++) { ${b} }
    return o.join() + ' ' + j + ' ' + t }`).join('\n')
  const want = oracle(s)
  for (const optimize of ownedLevels(0, 2, 3, 'size')) {
    const got = jz(s, { optimize }).exports
    Object.keys(bodies).forEach((name, n) => { for (const m of [0, 1, 3]) is(got['f' + n](m), want['f' + n](m), `${name}, ${m} at ${optimize}`) })
  }
})
