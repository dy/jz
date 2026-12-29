// A counter bounded by a length less a loop constant (`i + k < n`, a lag or a
// tap, compile/plan/counted-loops.js offsetTest) is tested against that
// difference, taken once: the extent proofs then read every element of the
// window present, where each read had tested its index and each trip had
// added the offset in floats. Every shape agrees with the host, the ones the
// rewrite leaves alone included: an offset of no integer, a list's length a
// push can move.
import test from 'tst'
import { ok } from 'tst/assert.js'
import { belowOpt, levels, onWasi } from './_matrix.js'
import { funcWat, oracle, run, wat } from './util.js'

const src = `const x = new Float32Array(48)
for (let i = 0; i < 48; i++) x[i] = Math.sin(i * 0.4) + i * 0.01
function autocorr (v, p) { let n = v.length, R = new Float64Array(p + 1)
  for (let k = 0; k <= p; k++) { let s = 0; for (let i = 0; i + k < n; i++) s += v[i] * v[i + k]; R[k] = s } return R }
export let lag = (p, from) => { const R = autocorr(x.subarray(from, from + 32), p); let h = 0; for (let k = 0; k <= p; k++) h = h * 1.5 + R[k]; return h }
export let incl = (k) => { let s = 0; for (let i = 0; k + i <= x.length - 1; i++) s += x[i + k]; return s }
export let lit = () => { let s = 0; for (let i = 2; i + 5 < x.length; i++) s += x[i] - x[i + 5]; return s }
export let frac = (k) => { let s = 0; for (let i = 0; i + k < x.length; i++) s += i; return s }
export let grow = () => { const l = [1, 2, 3]; let s = 0; for (let i = 0; i + 1 < l.length; i++) { s += l[i]; if (l.length < 6) l.push(i) } return s + l.length }`

test('offset bound: every window agrees with the host', () => {
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const m = run(src, { optimize })
    // A float sum at level 3 may add in lanes, in another order (README, "Float results
    // at 'speed'": within n·2⁻⁵² of the terms' total magnitude): `lag`'s two reads at one
    // offset lift there since the address tees, so its sums are held to that bound and
    // to JavaScript's bits with relaxedFloat off; the other levels to the bits.
    const same = optimize === 3 ? (a, b) => Object.is(a, b) || Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b)) : Object.is
    for (const [p, from] of [[0, 0], [1, 0], [5, 7], [31, 3], [34, 0], [40, 2]]) ok(same(m.lag(p, from), host.lag(p, from)), `lag(${p}, ${from}) at ${optimize}`)
    for (const k of [0, 3, 47, 48, 60]) ok(same(m.incl(k), host.incl(k)), `incl(${k}) at ${optimize}`)
    ok(same(m.lit(), host.lit()), `lit at ${optimize}`)
    for (const k of [0.5, -2.25, 10.75, 1e20, NaN]) ok(Object.is(m.frac(k), host.frac(k)), `frac(${k}) at ${optimize}`)
    ok(Object.is(m.grow(), host.grow()), `grow at ${optimize}`)
  }
  if (!belowOpt(3)) {
    const m = run(src, { optimize: { level: 3, relaxedFloat: false } })
    for (const [p, from] of [[0, 0], [1, 0], [5, 7], [31, 3], [34, 0], [40, 2]]) ok(Object.is(m.lag(p, from), host.lag(p, from)), `lag(${p}, ${from}) at 3 with relaxedFloat off`)
    for (const k of [0, 3, 47, 48, 60]) ok(Object.is(m.incl(k), host.incl(k)), `incl(${k}) at 3 with relaxedFloat off`)
    ok(Object.is(m.lit(), host.lit()), 'lit at 3 with relaxedFloat off')
  }
})

test('offset bound: the window reads its elements unchecked', () => {
  if (belowOpt(2)) return
  // autocorr kept a function of its own: its one caller splices it, and so does watr
  const body = funcWat(wat(src, { optimize: { level: 2, sourceInline: false, inlineFns: false, watr: false } }), 'autocorr')
  const loops = []
  for (let at = body.indexOf('(loop'); at >= 0; at = body.indexOf('(loop', at + 1)) {
    let depth = 0, end = at
    do { const c = body[end++]; if (c === '(') depth++; else if (c === ')') depth-- } while (depth && end < body.length)
    loops.push(body.slice(at, end))
  }
  const inner = loops.filter(l => !/\(loop/.test(l.slice(5)) && /f32\.load/.test(l))
  ok(inner.length > 0, 'found the window loop')
  // the bound's own form; a checked twin, where one is kept, is the other arm
  ok(inner.some(l => !/f64\.add\s*\(f64\.convert_i32_s/.test(l) && !/\(select/.test(l)), 'a window loop adds no offset in floats and tests no index')
})

// The same offset test over a bound of any kind (type/loop-versioning.js `offset`): the
// extents version reads `B - c` once at entry, its own test left as written in both arms,
// so its guard takes B as it is (a Number within the word, else the twin: an object's
// valueOf, a string, undefined, null, a BigInt, NaN and the infinities fail it unconverted,
// and the loop as written converts them as the source does) and c as a word. A fraction
// rounds toward the test (`i + 1 < 7.5`: the counter's most is ceil(6.5) - 1 = 6). A bound
// the body writes, a field (a read that may run code), a receiver the body replaces and an
// `!==` test take no version; a stride and a count down take their own paths.
const offsets = `const mk = (len) => { const s = new Float64Array(len); for (let i = 0; i < len; i++) s[i] = i * i + 0.5; return s }
export let next = (s, n) => { let t = 0; for (let i = 0; i + 1 < n; i++) t += s[i + 1] - s[i]; return t }
export let incl = (s, n) => { let t = 0; for (let i = 0; i + 1 <= n; i++) t += s[i + 1] === undefined ? 1000 : s[i + 1]; return t }
export let pair = (d, s, n) => { for (let i = 0; i + 1 < n; i++) d[i] = s[i + 1] + s[i]; return Array.from(d) }
export let word = (s, n, kk) => { const k = kk | 0; let t = 0; for (let i = 0; k + i < n; i++) t += s[i + k]; return t }
export let shrink = (s, n) => { let t = 0; for (let i = 0; i + 1 < n; i++) { t += s[i + 1]; n-- } return t }
export let unequal = (s, n) => { let t = 0; for (let i = 0; i + 1 !== n && i < 20; i++) t += s[i + 1] ?? 7; return t }
export let stride = (s, n) => { let t = 0; for (let i = 0; i + 1 < n; i += 2) t += s[i + 1] * s[i]; return t }
export let down = (s, n, m) => { let t = 0; for (let i = n - 1; i - 1 >= m; i--) t += s[i - 1] + s[i]; return t }
export let swap = (s, u, n) => { let t = 0; for (let i = 0; i + 1 < n; i++) { t += s[i + 1]; if (i === 2) s = u } return t }
export let field = (s, o) => { let t = 0; for (let i = 0; i + 1 < o.n; i++) { t += s[i + 1]; if (i === 1) o.n = 3 } return t }
export let shapes = () => [[8, 8], [8, 7], [7, 8], [3, 1], [0, 0], [8, 9]].map(([len, n]) => [next(mk(len), n), incl(mk(len), n), pair(new Float64Array(Math.max(len - 1, 0)), mk(len), n),
  word(mk(len), n, 2), shrink(mk(len), n), unequal(mk(len), n), stride(mk(len), n), down(mk(len), n, 0), down(mk(len), n, -2), swap(mk(len), mk(3), n), field(mk(len), { n })])
export let kinds = () => { const s = mk(8), r = []
  for (const n of ['10', '7', undefined, null, NaN, -Infinity, 7.5, 6.5, 8.5, -3, 0.5]) r.push([next(s, n), incl(s, n)])
  r.push([next(mk(7), 7.5), incl(mk(7), 6.5)])
  return r }
export let calls = () => { let c = 0; const o = { valueOf() { c++; return 6 } }, s = mk(8)
  const a = next(s, o), b = incl(s, o), d = pair(new Float64Array(8), s, o)
  let flip = 0; const p = { valueOf() { flip++; return flip > 3 ? 2 : 9 } }
  return [a, b, d, c, next(s, p), flip] }`

test('offset bound: a bound of any kind keeps the loop\'s answers and its conversions', () => {
  const host = oracle(offsets)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const m = run(offsets, { optimize })
    ok(Object.is(JSON.stringify(m.shapes()), JSON.stringify(host.shapes())), `shapes at ${optimize}`)
    // (level 0, which versions nothing, compares a Number with a string or an object's
    // valueOf otherwise than the host: `0 + 1 < '10'` false there, no valueOf run, a defect
    // of its own, before and after this form)
    if (optimize === 0) continue
    ok(Object.is(JSON.stringify(m.kinds()), JSON.stringify(host.kinds())), `kinds at ${optimize}`)
    ok(Object.is(JSON.stringify(m.calls()), JSON.stringify(host.calls())), `valueOf calls at ${optimize}`)
  }
  // the offset form versions on its bound, a Number the guard tests within the word
  // (`|B| <= 2^31` on B as it is, or, where the integral copy counts in words, its test of
  // B within the word: plan/integral-loops.js), then B less the offset against the length;
  // the forms that take none test no bound against a length (a copy in words `swap` takes,
  // and a specialized copy that assumes B an integer leaves where `|B| > 2^51` instead,
  // optimize/specialize.js)
  const text = wat(offsets, { optimize: 'speed' })
  const tests = (name, b) => { const f = funcWat(text, name); return new RegExp(`f64\\.le\\s+\\(f64\\.abs \\(local\\.get \\$${b}\\)\\)|f64\\.ge \\(local\\.get \\$${b}\\)`).test(f) && /i64\.lt_s/.test(f) }
  for (const name of ['next', 'stride']) ok(tests(name, 'n'), `${name}: versioned on n less its offset`)
  // (an offset that is a name, an int32 here: the integral copy's guard tests the bound rounded less it
  // within the word, and the copy counts in words, its sum in lanes)
  ok(/f64\.ceil \(local\.get \$n\)/.test(funcWat(text, 'word')) && /f64x2\.add/.test(funcWat(text, 'word')), 'word: the bound rounded less its offset, the sum in lanes')
  // (`incl` tests an element against undefined and `pair` hands its array on, so each export
  // takes any array and has a body a kind beside the general one: the version is the typed
  // body's, a Float64Array's here. The module's own calls go to copies typed by what they are
  // handed, whose strips take the bound as their limit.)
  for (const name of ['incl', 'pair']) ok(tests(name + '$F64$exp', 'n'), `${name}: versioned on n less its offset, in the body of its kind`)
  ok(tests('down$F64$exp', 'm'), 'down: versioned on m less its offset, in the body of its kind')
  for (const name of ['shrink', 'unequal', 'swap']) ok(!tests(name, 'n'), `${name}: no version on n`)
})

// An offset a loop around steps (`i + lag < m`, an autocorrelation's lag under `m = n >> 6`) against
// a bound that is no length, both integers the interval walk holds within 2^52: the difference is
// exact as a length's is, so the counter is tested against it, taken once, and the window's sum, a
// reduction over a counter of words, adds in lanes at the speed tier (it tested a sum each trip, in
// floats, and took no lane).
const lags = `const x = new Float64Array(4096)
for (let i = 0; i < 4096; i++) x[i] = ((i * 37) % 101) / 8 - 6
export let corr = (n) => { const m = n >> 6; let acc = 0
  for (let lag = 0; lag < 64; lag++) { let s = 0; for (let i = 0; i + lag < m; i++) s += x[i] * x[i + lag]; acc += s * (lag + 1) }
  return acc }
export let wide = (n, d) => { const m = n >> 6, k = d | 0; let s = 0; for (let i = 0; i + k < m; i++) s += x[i]; return s }`

test('offset bound: an offset a loop around steps, under an integer bound held within 2^52', () => {
  const host = oracle(lags)
  const close = (a, b) => Object.is(a, b) || Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b))
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const m = run(lags, { optimize }), same = optimize === 3 || optimize === 'speed' ? close : Object.is
    for (const n of [0, 63, 64, 640, 6400.5, 262143, 262144, 266240, 270000, -6400, NaN])
      ok(same(m.corr(n), host.corr(n)), `corr(${n}) at ${optimize}`)
    for (const [n, d] of [[6400, 3], [6400, -3], [262144, 0], [270000, 2], [640, 2147483647], [640, -2147483648], [640, 1e10]])
      ok(same(m.wide(n, d), host.wide(n, d)), `wide(${n}, ${d}) at ${optimize}`)
  }
  if (belowOpt(3)) return
  ok(/f64x2\.mul/.test(funcWat(wat(lags, { optimize: 'speed' }), 'corr')), 'the window\'s sum adds in lanes')
})

// A counter tested at the offset of a name of unknown kind (`i + d < m`, a lag, a delay or a tap count
// given, plan/integral-loops.js): where the name is an int32 and the bound rounded less it a word, the
// copy counts in words against that difference, so an autocorrelation, a cross-correlation, a delay's
// mix and a FIR's outer loop run as their bound taken by hand does; a comb's feedback, a recurrence,
// stays correct. Two int32s whose difference may leave the word (`d | 0`, `m | 0`) take the same copy.
// The guard's other side is the loop as written: a fraction, -0, NaN, an infinity, 2^31 and 2^53 as the
// offset or the bound, a length that is a fraction, a string, an object's valueOf, an offset past the
// array, an empty array.
const named = `const x = new Float64Array(64), h = new Float64Array(16)
for (let i = 0; i < 64; i++) x[i] = ((i * 37) % 101) / 8 - 6.3
for (let k = 0; k < 16; k++) h[k] = 1 / (k + 1)
export let ac = (d, m) => { let s = 0; for (let i = 0; i + d < m; i++) s += x[i] * x[i + d]; return s }
export let xc = (a, b, d, m) => { let s = 0; for (let i = 0; i + d < m; i++) s += a[i] * b[i + d]; return s }
export let mix = (d, m) => { const y = new Float64Array(64); for (let i = 0; i + d < m; i++) y[i] = x[i] + 0.5 * x[i + d]; let s = 0; for (let i = 0; i < 64; i++) s += y[i] * (i + 1); return s }
export let comb = (d, m) => { const y = new Float64Array(64); y[0] = 1; for (let i = 0; i + d < m; i++) y[i + d] = x[i + d] + 0.5 * y[i]; let s = 0; for (let i = 0; i < 64; i++) s += y[i] * (i + 1); return s }
export let fir = (taps, m) => { const y = new Float64Array(64); for (let i = 0; taps + i <= m; i++) { let s = 0; for (let k = 0; k < taps; k++) s += h[k] * x[i + k]; y[i] = s } let s = 0; for (let i = 0; i < 64; i++) s += y[i] * (i + 1); return s }
export let count = (d, m) => { let c = 0; for (let i = 0; i + d < m; i++) c += i + d; return c }
export let held = (dd, mm) => { const d = dd | 0, m = mm | 0; let s = 0; for (let i = 0; i + d < m; i++) s += x[i] * x[i + d]; return s }
export let len = (d) => { let s = 0; for (let i = 0; i + d < x.length; i++) s += x[i] * x[i + d]; return s }
export let olen = (o, d) => { const m = o.length; let s = 0; for (let i = 0; i + d < m; i++) s += x[i] * x[i + d]; return s }
export let calls = () => { let n = 0; const o = { valueOf() { n++; return 3 } }; return [count(o, 9), n, count('3', 40), count(3, '9')] }`

test('offset bound: a named offset of unknown kind agrees with the host on either side of its guard', () => {
  const host = oracle(named)
  const P = [[3, 40], [0, 64], [63, 64], [64, 64], [70, 64], [-5, 40], [2.5, 40], [3, 40.5], [3, 40.25], [-0, 10], [NaN, 40], [3, NaN],
    [Infinity, 40], [3, -Infinity], [2 ** 31, 2 ** 31 + 10], [2 ** 31 - 4, 2 ** 31 + 6], [2 ** 31 - 3, 2 ** 31], [-(2 ** 31), -(2 ** 31) + 10],
    [2 ** 53, 2 ** 53 + 4], [2 ** 53 - 6, 2 ** 53], [1e300, 1e300 + 5], [5, -3]]
  const close = (a, b) => Object.is(a, b) || Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b))
  const e = new Float64Array(0), y = Float64Array.from({ length: 40 }, (_, i) => i * 0.5 - 3)
  for (const optimize of levels(0, 2, 3, 'speed')) {
    const m = run(named, { optimize })
    // (a float sum may add in lanes at level 3 and at 'speed', in another order: README, "Float results at 'speed'")
    const same = optimize === 3 || optimize === 'speed' ? close : Object.is
    for (const [d, n] of P) {
      for (const f of ['ac', 'mix', 'comb', 'held']) ok(same(m[f](d, n), host[f](d, n)), `${f}(${d}, ${n}) at ${optimize}`)
      ok(Object.is(m.count(d, n), host.count(d, n)), `count(${d}, ${n}) at ${optimize}`)
      ok(same(m.xc(y, y, d, n), host.xc(y, y, d, n)), `xc(${d}, ${n}) at ${optimize}`)
      ok(same(m.xc(e, e, d, n), host.xc(e, e, d, n)), `xc over an empty array (${d}, ${n}) at ${optimize}`)
    }
    // (a FIR's inner loop runs `taps` times a trip, and `len` to the array's length less the offset: their
    // offsets and bounds keep the trips few)
    for (const [taps, n] of [[3, 40], [0, 64], [16, 64], [16, 15], [2.5, 40], [3, 40.5], [-0, 10], [NaN, 40], [3, NaN], [Infinity, 40], [3, -Infinity], [-5, 10], [3, 2.5]])
      ok(same(m.fir(taps, n), host.fir(taps, n)), `fir(${taps}, ${n}) at ${optimize}`)
    for (const d of [3, 0, 63, 64, 70, -5, 2.5, -2.5, -0, NaN, Infinity, 2 ** 31, 2 ** 31 - 4, 2 ** 53, 1e300])
      ok(same(m.len(d), host.len(d)), `len(${d}) at ${optimize}`)
    // (a length that is a fraction is no int32 as written: `{ length: 2.5 }`'s bound rounds; a plain object
    // crosses no WASI host's boundary, its fields unread there)
    const objects = onWasi() ? [] : [[{ length: 2.5 }, 0], [{ length: 10.5 }, 3], [{ length: 64 }, 2], [{ length: NaN }, 0]]
    for (const [o, d] of [...objects, [[1, 2, 3], 1], ['abcdef', 2], [new Float64Array(5), 1]])
      ok(same(m.olen(o, d), host.olen(o, d)), `olen(${JSON.stringify(o)}, ${d}) at ${optimize}`)
    ok(Object.is(JSON.stringify(m.calls()), JSON.stringify(host.calls())), `a string and an object's valueOf as the offset or the bound at ${optimize}`)
  }
})

test('offset bound: a named offset of unknown kind counts in words and adds in lanes', () => {
  if (belowOpt(3)) return
  const text = wat(named, { optimize: 'speed' })
  // the guard rounds the bound and takes the offset from it; the copy's window sum adds in lanes
  for (const f of ['ac', 'xc', 'len']) ok(/f64x2\.mul/.test(funcWat(text, f)), `${f}: the window's sum adds in lanes`)
  ok(/f64\.ceil \(local\.get \$m\)/.test(funcWat(text, 'ac')), 'ac: the guard rounds the bound up')
  ok(/f64x2\.add/.test(funcWat(text, 'mix')), 'mix: the delay\'s mix runs in lanes')
  ok(/f64x2\.mul/.test(funcWat(text, 'held')), 'held: two int32s whose difference may leave the word take the copy and its lanes')
})

// A nest whose inner bound reads its outer counter as a sum (`i + lag < m`, `i < m - lag`, `j <= i`: an
// autocorrelation at every lag, a convolution's triangle) takes one guard at the nest's entry
// (type/loop-versioning-nest.js `tdep`). It reads the bound with the counter's part taken out and puts the
// part back into each access's own term of the counter (compile/emit/control-flow.js withTop): `x[i + lag]`
// under `i < m - lag` reaches m - 1 in every round, `x[i - j]` under `j <= i` stays at 0 or above, so the
// guard holds of the tightest array either reads, which the window's hull (`n >> 6`'s, 2^25) never does.
// A bound the round names (`const e = m - lag`, `let e`) is the sum it names. An outer counter its body
// writes too keeps a guard per inner loop. The other side is the loop as written: a window past the array,
// negative, a fraction, NaN, an infinity, 2^31 and 2^53, an empty array.
const nests = `const mk = (len) => { const x = new Float64Array(len); for (let i = 0; i < len; i++) x[i] = ((i * 37) % 101) / 8 - 6.3; return x }
export let ac = (len, n) => { const x = mk(len), m = n >> 6; let acc = 0
  for (let lag = 0; lag < 64; lag++) { let s = 0; for (let i = 0; i + lag < m; i++) s += x[i] * x[i + lag]; acc += s * (lag + 1) } return acc }
export let tri = (len, n) => { const x = mk(len), m = n >> 6; let acc = 0
  for (let lag = 0; lag < 16; lag++) { let s = 0; for (let i = 0; i < m - 2 * lag; i++) s += x[i] * x[i + 2 * lag]; acc += s * (lag + 1) } return acc }
export let named = (len, n) => { const x = mk(len), m = n >> 6; let acc = 0
  for (let lag = 0; lag < 64; lag++) { const e = m - lag; let s = 0; for (let i = 0; i < e; i++) s += x[i] * x[i + lag]; acc += s * (lag + 1) } return acc }
export let held = (len, n) => { const x = mk(len), m = n >> 6; let acc = 0
  for (let lag = 0; lag < 64; lag++) { let e = m - lag, s = 0; for (let i = 0; i < e; i++) s += x[i] * x[i + lag]; acc += s * (lag + 2) } return acc }
export let grow = (len, n) => { const x = mk(len), m = n >> 6; let acc = 0
  for (let lag = 0; lag < 16; lag++) { let s = 0; for (let i = 0; i < m + lag; i++) s += x[i]; acc += s * (lag + 1) } return acc }
export let down = (len, n) => { const x = mk(len), m = n >> 6; let acc = 0
  for (let lag = 15; lag >= 0; lag--) { let s = 0; for (let i = 0; i + lag < m; i++) s += x[i] * x[i + lag]; acc += s * (lag + 1) } return acc }
export let conv = (len, n) => { const x = mk(len), m = n >> 6; let acc = 0
  for (let i = 0; i < m; i++) { let s = 0; for (let j = 0; j <= i; j++) s += x[j] * x[i - j]; acc += s * (i % 7 + 1) } return acc }
export let causal = (len, n) => { const x = mk(len), m = n >> 6; let acc = 0
  for (let i = 0; i < m; i++) { let s = 0; for (let j = 0; j < i; j++) s += x[i - 1 - j]; acc += s * (i % 7 + 1) } return acc }
export let wrote = (len, k) => { const x = mk(len); let s = 0
  for (let lag = 0; lag < 4; lag++) { if (lag === k) lag = 60; for (let i = 0; i < 8; i++) s += x[i + lag] } return s }`
const NESTED = ['ac', 'tri', 'named', 'held', 'grow', 'down', 'conv', 'causal']

test('offset bound: a nest whose window moves with its outer counter agrees with the host on either side of its guard', () => {
  const host = oracle(nests)
  const close = (a, b) => Object.is(a, b) || Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b))
  for (const optimize of levels(0, 2, 3, 'speed')) {
    // (a float sum may add in lanes at level 3 and at 'speed', in another order)
    const m = run(nests, { optimize }), same = optimize === 3 || optimize === 'speed' ? close : Object.is
    for (const len of [4096, 64, 0])
      for (const n of [0, 63, 64, 640, 4096, 64 * 70, 6400.5, -6400, NaN, Infinity, 2 ** 31 + 640, 2 ** 32 + 1280, 2 ** 53, -0, 262144])
        for (const f of NESTED) ok(same(m[f](len, n), host[f](len, n)), `${f}(${len}, ${n}) at ${optimize}`)
    // (an outer counter its body writes as well is past the bound inside the round that wrote it)
    for (const len of [4096, 64, 0]) for (const k of [0, 1, 3, 9]) ok(Object.is(m.wrote(len, k), host.wrote(len, k)), `wrote(${len}, ${k}) at ${optimize}`)
  }
})

test('offset bound: a nest whose window moves with its outer counter guards the window, not its hull', () => {
  if (belowOpt(3)) return
  const text = wat(nests, { optimize: 'speed' })
  // (the hull of `n >> 6` is 2^25: a guard asking a length past it fails for every block of real length)
  for (const f of ['ac', 'tri', 'named', 'held', 'down']) ok(!/i64\.const \d{7,}/.test(funcWat(text, f)), `${f}: the guard reads the window at the nest's entry`)
  ok(/f64x2\.mul/.test(text), 'the window\'s sum adds in lanes')
})

// A level's invariant that is arithmetic of the outer counter is the nest's sum of it, the counter's part
// bounded by its extents (`a[p - j - 1]` under a loop that leaves both alone). One that is no sum of the
// counter (a remainder, a product, a shift, a function of it) holds, where the nest begins, the value of the
// first round alone: it lifts no guard. Read there, `a[(p - j) % n]` took the first round's index for every
// round's, and a later round read past the array unchecked: 0 for the NaN a miss gives.
const terms = (idx) => `export let f = (n, p, q) => { const a = new Float64Array(n); for (let k = 0; k < n; k++) a[k] = k * 1.5 + 1
  let s = 0
  for (let j = 0; j < n; j++) { for (let t = 0; t < q; t++) s += a[${idx}] * (t + 1) }
  return s }`
const TERMS = ['(p - j) % n', '(p - j + n) % n', '(j + p) % n', 'j * j - p', 'j * p', '(p - j) >> 1', '(p - j) & 7', 'Math.abs(p - j)', 'p - j - 1', 'j + p', 'p - 2 * j', 'n - 1 - j']

test('offset bound: a level\'s invariant that is no sum of the outer counter lifts no guard', () => {
  for (const idx of TERMS) {
    const src = terms(idx), host = oracle(src)
    // (with the loops of a remainder as written too: the copies of compile/loop-divmod.js take some of these)
    for (const optimize of [...levels(0, 2, 3, 'speed'), { level: 2, loopIVDivMod: false }, { level: 'speed', loopIVDivMod: false }]) {
      const m = run(src, { optimize })
      let bad = null
      for (const n of [0, 1, 2, 3, 8, 17]) for (const p of [0, 1, 2, n - 1, n, n + 3, -1, -2, -n, 2 * n, 0.5, NaN, -0]) for (const q of [3, 1, 0, 5]) {
        const got = m.f(n, p, q), want = host.f(n, p, q)
        if (!Object.is(got, want)) bad ??= `f(${n}, ${p}, ${q}): ${got} for ${want}`
      }
      ok(bad == null, `a[${idx}] at ${typeof optimize === 'object' ? JSON.stringify(optimize) : optimize}${bad ? ': ' + bad : ''}`)
    }
  }
})

// The tightest arrays: each nest reads every element of its array and none past it, so its guard holds,
// and with the checked arms made traps (`checkedTrap`, a diagnostic) every call runs the fast arm. Read each term at its
// own most, the guard asked `x[i + lag]` for m - 1 + 63 and `x[i - j]` for -(m - 1), and failed.
const tight = `export let ac = (x) => { const n = x.length; let acc = 0
  for (let lag = 0; lag < 64; lag++) { let s = 0; for (let i = 0; i < n - lag; i++) s += x[i] * x[i + lag]; acc += s * (lag + 1) } return acc }
export let offset = (x) => { const n = x.length; let acc = 0
  for (let lag = 0; lag < 64; lag++) { let s = 0; for (let i = 0; i + lag < n; i++) s += x[i] * x[i + lag]; acc += s * (lag + 1) } return acc }
export let down = (x) => { const n = x.length; let acc = 0
  for (let lag = 63; lag >= 0; lag--) { let s = 0; for (let i = 0; i < n - lag; i++) s += x[i] * x[i + lag]; acc += s * (lag + 1) } return acc }
export let conv = (a, b, y) => { const n = y.length
  for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j <= i; j++) s += a[j] * b[i - j]; y[i] = s } return y[n - 1] }
export let causal = (a, y) => { const n = y.length
  for (let i = 0; i < n; i++) { let s = 0; for (let j = 0; j < i; j++) s += a[i - 1 - j]; y[i] = s } return y[n - 1] }`

test('offset bound: a nest whose window moves with its outer counter takes its fast arm over the tightest arrays', () => {
  if (belowOpt(2)) return
  const host = oracle(tight)
  const close = (a, b) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b))
  const mk = (n, k) => Float64Array.from({ length: n }, (_, i) => ((i * k) % 101) / 8 - 6.3)
  for (const level of [2, 'speed']) {
    const m = run(tight, { optimize: { level, checkedTrap: true } })
    for (const n of [64, 100, 1000]) {
      for (const f of ['ac', 'offset', 'down']) ok(close(m[f](mk(n, 37)), host[f](mk(n, 37))), `${f}(${n}) at ${level} runs its fast arm`)
      ok(close(m.conv(mk(n, 37), mk(n, 11), new Float64Array(n)), host.conv(mk(n, 37), mk(n, 11), new Float64Array(n))), `conv(${n}) at ${level} runs its fast arm`)
      ok(close(m.causal(mk(n, 37), new Float64Array(n)), host.causal(mk(n, 37), new Float64Array(n))), `causal(${n}) at ${level} runs its fast arm`)
    }
  }
})

// An access the inner loop bounds by its own counter takes no static hull of the loops around it. A transform's
// twiddle, stepped `N / len` over `len >> 1` rounds, ends at `N / 2 - step` in every stage; the range walk cannot tell
// that the two move against each other, and bounds it by the most of each, their product. The nest's guard asked the
// table for that many elements, failed for every table there is, and ran each stage checked.
const stages = `const N = 256
export let fft = (re, im, wr, wi) => {
  for (let len = 2; len <= N; len <<= 1) {
    const half = len >> 1, step = (N / len) | 0
    for (let i = 0; i < N; i += len) {
      for (let j = 0, k = 0; j < half; j++, k += step) {
        const a = i + j, b = a + half
        const tr = wr[k] * re[b] - wi[k] * im[b], ti = wr[k] * im[b] + wi[k] * re[b]
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] = re[a] + tr; im[a] = im[a] + ti
      }
    }
  }
  let h = 0
  for (let i = 0; i < N; i++) h += re[i] * (i + 1) - im[i]
  return h }`

test('offset bound: a transform\'s stages take their fast arm over tables of the length they read', () => {
  if (belowOpt(2)) return
  const mk = (n, k) => Float64Array.from({ length: n }, (_, i) => ((i * k) % 101) / 8 - 6.3), host = oracle(stages)
  const args = (tw) => [mk(256, 37), mk(256, 11), mk(tw, 7), mk(tw, 5)]
  for (const level of [2, 'speed']) {
    // (`h` may add in lanes at 'speed', in another order: README, "Float results at 'speed'")
    const same = level === 'speed' ? (a, b) => Object.is(a, b) || Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b)) : Object.is
    ok(same(run(stages, { optimize: { level, checkedTrap: true } }).fft(...args(128)), host.fft(...args(128))), `at ${level}, every stage`)
    // (a table a cell short: a stage reads past it, and answers NaN as the host does)
    for (const tw of [128, 127, 64, 0]) ok(same(run(stages, { optimize: level }).fft(...args(tw)), host.fft(...args(tw))), `at ${level}, a table of ${tw}`)
  }
})

// An index that sums its counter with any count of names the loop does not write (`x[p - (q + i) + r]`, the
// second run of a ring's taps once its start is taken out of the counter) is one sum to the guard
// (type/loop-versioning.js affineIdxOfIV): each name read once at entry, the sum held to the array at the
// counter's two ends. Past two names with the counter among them it had been no candidate, each read testing
// its index, and at 'speed' the lanes gathered element by element. The other side is the loop as written:
// a window past the array, a fraction, NaN, an infinity, names that cancel past 2^31 and 2^53.
const sums = `const x = new Float64Array(64); for (let i = 0; i < 64; i++) x[i] = ((i * 37) % 101) / 8 - 6.3
export let up = (n, p, q, r) => { let s = 0; for (let i = 0; i < n; i++) s += x[i + p + q + r] * (i + 1); return s }
export let back = (n, p, q, r) => { let s = 0; for (let i = 0; i < n; i++) s += x[p - (q + i) + r] * (i + 1); return s }
export let twice = (n, p, q, r) => { const t = q + 1; let s = 0; for (let i = 0; i < n; i++) s += x[p + q - (r - i) + t] * (i + 2); return s }
export let scaled = (n, p, q, r) => { let s = 0; for (let i = 0; i < n; i++) s += x[2 * p + i - q + 3 * r] * (i + 1); return s }
export let put = (n, p, q, r) => { const y = new Float64Array(64); for (let i = 0; i < n; i++) y[p - (q + i) + r] = x[i] * 2
  let s = 0; for (let i = 0; i < 64; i++) s += y[i] * (i + 1); return s }`
const SUMS = ['up', 'back', 'twice', 'scaled', 'put']

test('offset bound: an index summing three names and the counter agrees with the host on either side of its guard', () => {
  const host = oracle(sums)
  const P = [[16, 3, 4, 5], [16, 20, 4, 0], [8, 60, -30, 2], [16, 40, 4, 20], [16, 0, 0, 0], [16, -3, 1, 1], [16, 2.5, 4, 5], [16, 3, 4.5, 5],
    [16, 3, 4, NaN], [16, Infinity, 4, 5], [16, 2 ** 31, -(2 ** 31), 20], [16, 2 ** 31 - 1, 2 ** 31 - 1, 20], [16, 2 ** 53, 2 ** 53, 20],
    [16, 2 ** 53, -(2 ** 53), 20], [0, 3, 4, 5], [64, 0, 0, 0], [65, 0, 0, 0], [16, 1e300, 1e300, 5], [16, 30, 2, 3], [-0, 1, 1, 1], [2.5, 20, 4, 0]]
  const close = (a, b) => Object.is(a, b) || Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b))
  for (const optimize of levels(0, 2, 3, 'speed')) {
    const m = run(sums, { optimize })
    // (a float sum may add in lanes at level 3 and at 'speed', in another order: README, "Float results at 'speed'")
    const same = optimize === 3 || optimize === 'speed' ? close : Object.is
    for (const f of SUMS) for (const a of P) ok(same(m[f](...a), host[f](...a)), `${f}(${a}) at ${optimize}`)
  }
})

test('offset bound: an index summing three names and the counter takes its fast arm', () => {
  if (belowOpt(2)) return
  const host = oracle(sums)
  const close = (a, b) => Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b))
  // (windows within the array: with the checked arms made traps, `checkedTrap`, each call runs the fast arm)
  const IN = { up: [[16, 3, 4, 5], [64, 2, -1, -1], [1, 60, 2, 1]], back: [[16, 20, 4, 0], [16, 40, 4, 20], [64, 60, 2, 5]],
    twice: [[16, 3, 4, 5], [8, 60, -30, -2]], scaled: [[16, 3, 4, 5], [16, 2 ** 30, 2 ** 29 - 5, -(2 ** 29)]], put: [[16, 20, 4, 0], [64, 70, 9, 2]] }
  for (const level of [2, 'speed']) {
    const m = run(sums, { optimize: { level, checkedTrap: true } })
    for (const f of SUMS) for (const a of IN[f]) ok(close(m[f](...a), host[f](...a)), `${f}(${a}) at ${level} runs its fast arm`)
  }
  // (the arm they ran: an innermost loop whose element access compares no index with a length)
  const text = wat(sums, { optimize: 2 })
  const inner = (f) => { const out = [], w = funcWat(text, f)
    for (let at = w.indexOf('(loop'); at >= 0; at = w.indexOf('(loop', at + 1)) {
      let d = 0, e = at
      do { const c = w[e++]; if (c === '(') d++; else if (c === ')') d-- } while (d && e < w.length)
      if (!w.slice(at + 5, e).includes('(loop')) out.push(w.slice(at, e))
    }
    return out }
  const bare = (op) => (l) => l.includes(op) && !/i(32|64)\.(lt|le|gt|ge)_u/.test(l)
  for (const f of SUMS) ok(inner(f).some(bare(f === 'put' ? 'f64.store' : 'f64.load')), `${f}: a loop reads its elements with no test`)
})
