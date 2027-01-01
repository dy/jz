import test from 'tst'
import { is, ok, almost, throws } from 'tst/assert.js'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { belowOpt, onKernel, levels, ownedLevels } from './_matrix.js'
import { run, wat, oracle, funcWat, unguardedSaturations, jz, jzWat, compile, formsOf, innermostLoops, isSum, orbitSteps, orbits, stripsOf } from './util.js'
import parseWat from 'watr/parse'
import encodeWat from 'watr/compile'
import { vectorizeLaneLocal } from '../src/optimize/vectorize/index.js'
import { simdBound, stripBlock, matchBlockLoop } from '../src/optimize/vectorize/scaffold.js'
import { gateStrips } from '../src/optimize/vectorize/alias.js'
import { roots } from '../src/optimize/address.js'
import { solveEffects } from '../src/optimize/effects.js'
import { settledGlobal } from '../src/optimize/globals.js'
import { itemsOf } from '../src/optimize/vectorize/pair-iterations.js'
import { describeLoop } from '../src/optimize/vectorize/scaffold.js'
import { tryMap } from '../src/optimize/vectorize/superword.js'
import { foldsOf } from '../src/optimize/vectorize/folds.js'
import { ATOM, atomNanHex } from '../layout.js'
import { GATHER_MAP_KERNEL as GATHER_MAP, BOUNDED_GATHER_KERNEL } from './_optimizer-kernels.js'

const HERE = dirname(fileURLToPath(import.meta.url))


const SIMD_OPT = { optimize: { vectorizeLaneLocal: true, watr: true } }
// A float sum or product reduced in lanes adds in another order than the loop: relaxedFloat's
// alone ('speed' turns it on), so the tests of that lift ask for it.
const SIMD_RELAXED = { optimize: { vectorizeLaneLocal: true, watr: true, relaxedFloat: true } }
// The same settings at level 2, for a test that counts that level's form (the default, the speed
// tier's code, unrolls, pools and leads where level 2 does not).
const AT2 = (o) => ({ optimize: { level: 2, ...o.optimize } })
// The disjointness guard of a versioned loop: `i32.or` of its two halves, or the
// half that is left where the offset's interval decides the other.
const GUARD = /i32\.or|i32\.(ge|le)_s/
// Same pipeline with vectorization OFF — the scalar oracle for SIMD correctness checks.
const NOVEC = { optimize: { vectorizeLaneLocal: false, watr: true } }
const runVec = (code, opts) => jz(code, opts).exports
const hasV128 = (w) =>
  /v128\.load|v128\.store|i32x4\.|i64x2\.|f32x4\.|f64x2\.|v128\.(and|or|xor)/.test(w)

const GATHER_OPT = { level: 'speed', sourceInline: false }

for (const mixed of [false, true]) test(`SIMD select operand order: ${mixed ? 'mixed' : 'integer'} lanes evaluate values before the condition`, () => {
  if (onKernel()) return // Exercise the host IR lifters directly.
  const load = '(i32.load (i32.add (local.get $a) (i32.shl (local.get $i) (i32.const 2))))'
  const value = mixed ? `(i32.trunc_sat_f64_s (f64.add (f64.convert_i32_s ${load}) (f64.const 0.5)))` : load
  const tree = parseWat(`(module (memory (export "memory") 1)
    (func $f (export "f") (param $a i32) (param $b i32) (param $n i32)
      (local $i i32) (local $x i32) (local $y i32)
      (block $done (loop $loop
        (br_if $done (i32.eqz (i32.lt_s (local.get $i) (local.get $n))))
        (i32.store (i32.add (local.get $b) (i32.shl (local.get $i) (i32.const 2)))
          (select (i32.add (local.tee $x ${value}) (i32.const 0))
            (local.tee $y (i32.add (local.get $x) (i32.const 17)))
            (i32.gt_s (local.get $y) (i32.const 20))))
        (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $loop)))))`)
  const original = encodeWat(tree), fn = tree.find(n => n[0] === 'func')
  const locals = new Map(fn.filter(n => n[0] === 'local' || n[0] === 'param').map(n => [n[1], n[2]]))
  const loop = matchBlockLoop(fn.at(-1))
  const plan = tryMap(loop, locals, { next: 0 })
  ok(plan, 'the select is lifted')
  fn.splice(fn.length - 1, 1, ...plan.newLocalDecls, plan.wrapper)
  const before = new WebAssembly.Instance(new WebAssembly.Module(original)).exports
  const after = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(tree))).exports
  for (const count of [0, 1, 2, 3, 4, 7, 8, 9, 9, 0, 3]) {
    for (const e of [before, after]) {
      const data = new Int32Array(e.memory.buffer)
      data.fill(-99); data.set([-30, -17, -1, 0, 1, 3, 4, 5, 20], 8)
      e.f(32, 128, count)
    }
    is([...new Int32Array(after.memory.buffer, 128, 10)], [...new Int32Array(before.memory.buffer, 128, 10)],
      `count ${count}: both value operands run before the comparison; tail stays untouched`)
  }
})

test('SIMD clamped stores saturate at signed and byte boundaries across vector groups', () => {
  for (const base of [-260, -4, 0, 250, 255, 256, 2147483647]) {
    const src = `export function f(n) {
      const a = new Uint8ClampedArray(n & 1023)
      for (let i = 0; i < a.length; i++) a[i] = (i + ${base}) | 0
      return a
    }`
    const expected = oracle(src).f
    for (const level of levels(0, 2, 3, 'size')) {
      const f = jz(src, { optimize: { level } }).exports.f
      for (const count of [0, 1, 2, 3, 4, 15, 16, 17, 255, 256, 257, 259, 260, 511])
        is([...f(count)], [...expected(count)], `O${level}, count ${count}, base ${base}`)
    }
  }
})

test('SIMD strip bounds: signed limits preserve empty ranges and complete lane groups', () => {
  for (const lanes of [2, 4, 8, 16]) for (const overread of [0, 2]) {
    const points = [-2147483648, -2147483647, -2147483633, -1, 0, 1, 3, 31, 2147483646, 2147483647]
    for (const literal of [null, ...points, 0x80000000, 0x80000001, '0x80000000', '2147483648']) {
      const mod = encodeWat(['module', ['func', '$bound', ['export', '"bound"'],
        ['param', '$i', 'i32'], ['param', '$n', 'i32'], ['result', 'i32'],
        simdBound('$i', literal === null ? ['local.get', '$n'] : ['i32.const', literal], lanes, overread)]])
      const bound = new WebAssembly.Instance(new WebAssembly.Module(mod)).exports.bound
      for (const start of points) for (const end of literal === null ? points : [Number(literal) | 0]) {
        const groups = Math.max(0, Math.floor((end - start - overread) / lanes))
        const limit = bound(start, end)
        if (groups) is(limit, start + groups * lanes, `${lanes}+${overread}: ${start}..${end}`)
        else ok(limit <= start, `${lanes}+${overread}: empty strip ${start}..${end}`)
      }
    }
  }
})

test('SIMD gather map: nonzero entries and INT_MIN limits retain zero work', () => {
  for (const first of [0, 1, 3]) {
    const src = GATHER_MAP.replace('let i = 0; i < n', `let i = ${first}; i < n`)
      .replace('count & 31', 'Math.min(count | 0, 31)')
    const built = jzWat(src, { optimize: GATHER_OPT }), native = oracle(src).probe, compiled = built.exports.probe
    for (const n of [-2147483648, -2147483647, -1, 0, 1, 2, 3, 4, 7, 31])
      for (const pick of [-1, 0, 1, 2, 3, 30, 31])
        is(compiled(n, 0.1, 0.1, pick), native(n, 0.1, 0.1, pick), `entry ${first}, count ${n}, pick ${pick}`)
    if (!onKernel()) ok(built.wat.includes('f64x2.replace_lane'),
      'the boundary check exercises vectorized gathers')
  }
})

test('SIMD gather map: checked reads and floating recurrences retain exact lane order and tails', () => {
  // Same compilation twice, a different source shape, then the first again.
  // Counts straddle each pair boundary; picks include untouched output slots.
  for (const length of [16, 16, 1, 0, 16]) {
    const src = GATHER_MAP.replace('Float64Array(16)', `Float64Array(${length})`)
    const native = oracle(src).probe, compiled = runVec(src, { optimize: GATHER_OPT }).probe
    for (const n of [0, 1, 2, 3, 7, 31])
      for (const [start, step] of [[0.1, 0.1], [1, 0.7317314443021355], [14, -0.75],
        [-1, 0.5], [-0, -0], [15, 1], [NaN, 1], [Infinity, 0], [2 ** 32, 0.1]])
        for (const pick of [-1, 0, Math.max(0, n - 1), n])
          is(compiled(n, start, step, pick), native(n, start, step, pick),
            `length ${length}, count ${n}, start ${start}, step ${step}, pick ${pick}`)
  }
  if (onKernel()) return
  const w = compile(GATHER_MAP, { optimize: GATHER_OPT, wat: true })
  ok(w.includes('f64x2.replace_lane'), 'scalar gathered values are packed into two lanes')
  ok(w.includes('f64x2.mul'), 'the arithmetic suffix uses SIMD')
  ok(w.includes('f64.load') && w.includes('i32.lt_u'), 'checked scalar gathers remain')
})

test('SIMD gather map: aliases, views, live-out arithmetic and cheap suffixes answer as JS', () => {
  const sources = [
    GATHER_MAP.replace('b = new Float64Array(32)', 'b = a'),
    GATHER_MAP.replace('b = new Float64Array(32)', 'b = a.subarray(1)'),
    GATHER_MAP.replace('b = new Float64Array(32)', 'b = new Float64Array(a.buffer)'),
    GATHER_MAP.replace('for (let i = 0; i < n; i++)', 'let last = 0; for (let i = 0; i < n; i++)')
      .replace('b[i] = ', 'b[i] = last = ').replace('return phase\n}', 'return last\n}'),
    GATHER_MAP.replace(/b\[i\] = [\s\S]*?y \* y/, 'b[i] = x * 2'),
    GATHER_MAP.replace('for (let i = 0; i < n; i++)', 'a = b; for (let i = 0; i < n; i++)'),
  ]
  for (const [index, src] of sources.entries()) {
    const built = jzWat(src, { optimize: GATHER_OPT }), native = oracle(src).probe, compiled = built.exports.probe
    for (const n of [0, 1, 2, 3, 7, 15]) for (const pick of [-1, 0, n - 1, n])
      is(compiled(n, 0.25, 0.5, pick), native(n, 0.25, 0.5, pick), `declined ${index}: count ${n}, pick ${pick}`)
    // One array under the helper's two parameters (the first source, and the third, whose view of
    // the whole buffer is the array's own pointer): the helper's strip stands behind a test that
    // the two differ (legality.js), so the answers above are what holds it. With the gate answering
    // yes to everything, four of each source's twenty-four differ. The fourth leaves its last pass to
    // the loop as written, which lands `last`. The rest are declined outright.
    if (!onKernel() && ![0, 2, 3].includes(index)) ok(!built.wat.includes('f64x2.replace_lane'),
      `declined ${index}: no gathered vector strip`)
  }
})

test('SIMD gather map: bounded fractional motion keeps shared-address gathers vectorized', () => {
  for (const length of [16, 16, 0, 1, 8, 16]) {
    const src = BOUNDED_GATHER_KERNEL.replace('Float64Array(16)', `Float64Array(${length})`)
    const built = jzWat(src, { optimize: GATHER_OPT }), native = oracle(src).probe, compiled = built.exports.probe
    for (const n of [0, 1, 2, 3, 7, 30, 31]) for (const pick of [-1, 0, Math.max(0, n - 1), n])
      is(compiled(n, 0, 0, pick), native(n, 0, 0, pick), `bounded length ${length}, count ${n}, pick ${pick}`)
    if (!onKernel() && length === 16) {
      const w = built.wat
      ok(w.includes('f64x2.replace_lane'), 'shared unchecked addresses retain the SIMD suffix')
      const f = funcWat(w, 'probe')
      ok(f && !f.includes('f64.const nan'), 'the complete fractional hull proves every input read')
    }
  }
})

test('SIMD gather map: an address two reads share is each pass\'s own, set again or under a condition', () => {
  if (onKernel()) return // Exercise the host lifter's IR contract directly.
  const address = '(local.tee $p (i32.add (local.get $a) (i32.shl (local.get $j) (i32.const 3))))'
  for (const [first, middle, accepted] of [
    [`(f64.load ${address})`, '', true],
    [`(f64.load ${address})`, '(local.set $p (local.get $b))', false],
    [`(f64.load ${address})`, '(if (local.get $skip) (then (local.set $p (local.get $b))))', false],
    [`(if (result f64) (local.get $skip) (then (f64.load ${address})) (else (f64.load (local.get $a))))`, '', false],
  ]) {
    const tree = parseWat(`(module (memory (export "memory") 1)
      (func $f (export "f") (param $a i32) (param $b i32) (param $n i32) (param $skip i32)
        (local $i i32) (local $j i32) (local $p i32) (local $x f64) (local $y f64)
        (block $done (loop $loop
          (br_if $done (i32.eqz (i32.lt_s (local.get $i) (local.get $n))))
          (local.set $j (i32.and (local.get $i) (i32.const 7)))
          (local.set $x ${first}) ${middle}
          (local.set $y (f64.load offset=8 (local.get $p)))
          (f64.store (i32.add (local.get $b) (i32.shl (local.get $i) (i32.const 3)))
            (f64.sqrt (f64.abs (f64.add (f64.div (f64.add (f64.mul (local.get $x) (local.get $y)) (local.get $x))
              (f64.sub (local.get $y) (f64.const 7))) (f64.mul (local.get $x) (local.get $x))))))
          (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $loop)))))`)
    const fn = tree.find(n => n[0] === 'func'), block = fn.at(-1)
    const original = encodeWat(tree)
    const locals = new Map(fn.filter(n => n[0] === 'local' || n[0] === 'param').map(n => [n[1], n[2]]))
    const plan = tryMap(matchBlockLoop(block), locals, { next: 0 })
    if (accepted) ok(plan, `shared address ${middle || first}`)
    if (!plan) continue
    fn.splice(fn.length - 1, 1, ...plan.newLocalDecls, plan.wrapper)
    const optimized = encodeWat(tree)
    const before = new WebAssembly.Instance(new WebAssembly.Module(original)).exports
    const after = new WebAssembly.Instance(new WebAssembly.Module(optimized)).exports
    for (const count of [0, 1, 2, 3, 15, 16, 16, 1, 0]) {
      for (const e of [before, after]) {
        const m = new Float64Array(e.memory.buffer)
        m.fill(-9); for (let i = 0; i < 9; i++) m[4 + i] = (i - 4) * 0.125
        e.f(32, 256, count, 0)
      }
      is([...new Float64Array(after.memory.buffer, 256, 17)], [...new Float64Array(before.memory.buffer, 256, 17)],
        `count ${count}: lane results and untouched tail match`)
    }
  }
})

// A pixel's colour packed from reads at a computed index (examples/maze's render): the reads and
// their index arithmetic lane by lane, the colour arithmetic in f64x2, each `| 0` in lanes under a
// test of its range, the pack in i32x4, two pixels a store. Colours inside a byte, past a word,
// infinite and NaN; cells past the arrays (a checked read's NaN); widths odd, even, 0 and 1.
// `rows` stores at `y * W + x` (examples/maze's own), the row's offset an i64 product whose low
// word the address takes.
const PIXEL_PACK = `let th = new Float64Array(6), shade = new Int32Array(64), heat = new Float32Array(64)
let cell = new Int32Array(64), px = new Uint32Array(128), W = 0, H = 0
export let setup = (k, lo, hi) => { th[k] = lo; th[k + 3] = hi }
export let put = (i, s, h, c) => { shade[i] = s; heat[i] = h; cell[i] = c }
export let frame = (w, row) => {
  for (let i = 0; i < 64; i++) px[i] = 7
  for (let x = 0; x < w; x++) {
    const c = row + cell[x]
    let v = shade[c] / 255 + heat[c]
    if (v > 1) v = 1
    const r = (th[0] + (th[3] - th[0]) * v) | 0
    const g = (th[1] + (th[4] - th[1]) * v) | 0
    const b = (th[2] + (th[5] - th[2]) * v) | 0
    px[x] = (255 << 24) | (b << 16) | (g << 8) | r
  }
  let h = 0
  for (let i = 0; i < 64; i++) h = (Math.imul(h, 31) + px[i]) | 0
  return h
}
export let rows = (w, h) => {
  W = w; H = h
  for (let i = 0; i < 128; i++) px[i] = 7
  let y = 0
  while (y < H) {
    const row = y * 3
    let x = 0
    while (x < W) {
      const c = row + cell[x]
      let v = shade[c] / 255 + heat[c]
      if (v > 1) v = 1
      const r = (th[0] + (th[3] - th[0]) * v) | 0
      const g = (th[1] + (th[4] - th[1]) * v) | 0
      const b = (th[2] + (th[5] - th[2]) * v) | 0
      px[y * W + x] = (255 << 24) | (b << 16) | (g << 8) | r
      x++
    }
    y++
  }
  let s = 0
  for (let i = 0; i < 128; i++) s = (Math.imul(s, 31) + px[i]) | 0
  return s
}`
// (the words in lanes: the relaxed truncation at the speed tier, the saturating one elsewhere)
const WORD_LANES = /i32x4\.(?:relaxed_trunc|trunc_sat)_f64x2_s_zero/
const lanesIn = (src, fn, optimize) => WORD_LANES.test(funcWat(compile(src, { optimize, wat: true }), fn))

test('SIMD gather map: a pixel packed from gathered reads answers as JS at every level', () => {
  const want = oracle(PIXEL_PACK)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const got = jz(PIXEL_PACK, { optimize }).exports
    for (const [label, ends] of [['in a byte', [235, 215, 195]], ['past a word', [1e12, -3e9, 2147483900]]]) {
      for (const m of [want, got]) {
        for (let k = 0; k < 3; k++) m.setup(k, 10 * (k + 1), ends[k])
        for (let i = 0; i < 64; i++) m.put(i, (i * 37) & 255, ((i * 11) & 255) / 200, i === 3 ? 100 : i === 4 ? -1 : (i * 7) % 64)
        for (const [i, h] of [[5, Infinity], [7, NaN], [9, -Infinity], [11, 1e300], [13, -7.5]]) m.put(i, i, h, i)
      }
      for (const w of [0, 1, 2, 3, 7, 8, 62, 63, 64]) for (const row of [0, 1]) {
        is(got.frame(w, row), want.frame(w, row), `O${optimize}, colours ${label}, width ${w}, row ${row}`)
        is(got.rows(w, row + 1), want.rows(w, row + 1), `O${optimize}, colours ${label}, width ${w}, ${row + 1} rows`)
      }
    }
  }
  if (onKernel()) return
  ok(lanesIn(PIXEL_PACK, 'frame', 'speed'), 'the colours convert in lanes')
  ok(lanesIn(PIXEL_PACK, 'rows', 'speed'), 'and where the row offset is an i64 product')
  ok(!lanesIn(PIXEL_PACK, 'frame', { level: 'speed', vectorizeLaneLocal: false }), 'and not with the vectorizer off')
})

// The output array an input too: one array passed as both, or under a second module name, the
// strips run past a test of the two pointers and the loop as written where they are one array; a
// dependence, each pixel reading the one before it, among them.
const PIXEL_ALIAS = `let th = new Float64Array(4), cell = new Int32Array(64)
let a = new Uint32Array(64), b = new Uint32Array(64), c = a
const paint = (src, out, w) => {
  for (let x = 0; x < w; x++) {
    const v = src[cell[x]] / 65536
    const r = (th[0] + th[1] * v) | 0, g = (th[2] + th[3] * v) | 0
    out[x] = (g << 16) | (r & 65535)
  }
}
export let run = (w, how, dep) => {
  for (let i = 0; i < 64; i++) { a[i] = Math.imul(i, 40503) >>> 0; b[i] = i * 3; cell[i] = dep ? (i + 63) % 64 : (i * 5 + 3) % 64 }
  th[0] = 3; th[1] = 1.5; th[2] = -7; th[3] = 0.25
  if (how === 0) paint(a, b, w)
  else if (how === 1) paint(a, a, w)
  else if (how === 2) paint(a, c, w)
  else for (let x = 0; x < w; x++) c[x] = (a[cell[x]] * 0.5 + th[0]) | 0
  let h = 0
  for (let i = 0; i < 64; i++) h = (Math.imul(h, 31) + a[i] + b[i]) | 0
  return h
}`

test('SIMD gather map: an output array that is an input answers as JS', () => {
  const want = oracle(PIXEL_ALIAS).run
  for (const optimize of [...levels(0, 1, 2, 3, 'size', 'speed'), GATHER_OPT]) {
    const run = jz(PIXEL_ALIAS, { optimize }).exports.run
    for (const how of [0, 1, 2, 3]) for (const dep of [0, 1]) for (const w of [0, 1, 2, 5, 6, 64])
      is(run(w, how, dep), want(w, how, dep), `O${optimize.level ?? optimize}, ${['two arrays', 'one array passed as both', 'one array under two names', 'two names'][how]}${dep ? ', each pixel reading the last' : ''}, width ${w}`)
  }
  if (onKernel()) return
  ok(lanesIn(PIXEL_ALIAS, 'paint', GATHER_OPT), 'the loop over arrays that may be one is lifted, behind the test')
})

// A gathered word read straight into an i32 lane beside a float's word (`lut[c] ^ (h * 3 | 0)`),
// and the counter's own cell (`+ c`); an f64 store of gathered reads, the gather map's first shape.
const LEAF_WORD = `let lut = new Int32Array(64), cell = new Int32Array(64), heat = new Float64Array(64), px = new Int32Array(64)
export let words = (w, k) => {
  for (let i = 0; i < 64; i++) { lut[i] = Math.imul(i, -1640531535); cell[i] = (i * 13 + k) % 70; heat[i] = (i - 20) * k * 1e7; px[i] = 9 }
  heat[6] = NaN; heat[8] = k > 3 ? Infinity : -Infinity
  for (let x = 0; x < w; x++) {
    const c = cell[x]
    px[x] = (lut[c] ^ ((heat[x] * 3) | 0)) + c
  }
  let h = 0
  for (let i = 0; i < 64; i++) h = (Math.imul(h, 31) + px[i]) | 0
  return h
}
export let floats = (w, k) => {
  const src = new Float64Array(80), dst = new Float64Array(64)
  for (let i = 0; i < 80; i++) src[i] = (i - 30) * k + 0.25
  for (let i = 0; i < 64; i++) { cell[i] = (i * 29 + k) % 82; dst[i] = -1 }
  for (let x = 0; x < (w & 63); x++) {
    const j = cell[x], s = src[j], t = src[j + 1]
    dst[x] = Math.sqrt(s * s + t * t + 1) / (s - t + 0.5) - t / 3
  }
  let h = 0
  for (let i = 0; i < 64; i++) h = h * 0.75 + dst[i]
  return h
}`

test('SIMD gather map: a gathered word in an i32 lane, and an f64 store, answer as JS', () => {
  const want = oracle(LEAF_WORD)
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const got = jz(LEAF_WORD, { optimize }).exports
    for (const k of [0, 1, 3, 10, -7]) for (const w of [0, 1, 2, 3, 63, 64]) {
      is(got.words(w, k), want.words(w, k), `O${optimize}, words, k ${k}, width ${w}`)
      is(got.floats(w, k), want.floats(w, k), `O${optimize}, floats, k ${k}, width ${w}`)
    }
  }
  if (onKernel()) return
  ok(lanesIn(LEAF_WORD, 'words', 'speed'), 'the gathered word is packed beside the truncated one')
  const f = funcWat(compile(LEAF_WORD, { optimize: 'speed', wat: true }), 'floats')
  ok(f.includes('f64x2.replace_lane') && f.includes('f64x2.sqrt') && f.includes('v128.store'), 'the f64 store is lifted, its gathers packed')
})

// General map: counter gathers and joined tests
// A Newton step per point of a stroke stored as (x, y) pairs (Schneider's curve fit): the
// fields read at 2(o+i) and 2(o+i)+1 gather lane by lane, and the update lands only where
// the derivative is away from zero, a test of two comparisons joined by `||`.
const STRIDED_STEP = `
const step = (pts, u, o, n, a, b) => {
  for (let i = 1; i < n - 1; i++) {
    const t = u[i]
    const d = a * t * t + b * t - pts[(o + i) * 2]
    const den = 2 * a * t + b + pts[(o + i) * 2 + 1]
    if (den > 1e-12 || den < -1e-12) {
      let nu = t - d / den
      if (nu < 0.0) nu = 0.0
      if (nu > 1.0) nu = 1.0
      u[i] = nu
    }
  }
}
export let run = (n, o, a, b) => {
  const pts = new Float64Array(160)
  const u = new Float64Array(64)
  for (let i = 0; i < 64; i++) u[i] = i / 63
  for (let i = 0; i < 80; i++) { pts[2 * i] = (i % 7 - 3) * 0.1; pts[2 * i + 1] = i % 3 - 1 }
  pts[2 * o + 7] = NaN; pts[2 * o + 9] = -1e-13 - b; pts[2 * o + 13] = 1e-12 - b
  for (let r = 0; r < 3; r++) step(pts, u, o, n, a - r, b + r * 0.25)
  step(pts, u, o + 1, n, -a, b * 3)
  return u
}`

test('SIMD general map: strided record fields gather lane by lane beside a conditional store', () => {
  const host = oracle(STRIDED_STEP)
  const cases = [[0, 0, 0.7, 0.3], [2, 0, 0.7, 0.3], [3, 0, 0.7, 0.3], [4, 1, 0.7, 0.3], [5, 3, -0.4, 2],
    [10, 0, 0.7, 0.3], [47, 5, 0.7, 0.3], [64, 15, 1.5, -0.5], [64, 0, 0, 0], [63, 2, NaN, 1]]
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const got = jz(STRIDED_STEP, { optimize }).exports
    for (const args of cases) is([...got.run(...args)], [...host.run(...args)], `O${optimize}: ${args}`)
  }
  if (onKernel()) return
  const f = funcWat(compile(STRIDED_STEP, { optimize: GATHER_OPT, wat: true }), 'step')
  ok(f && /f64x2\.replace_lane|v128\.load64_lane|i8x16\.shuffle/.test(f), 'the x and y fields gather into lanes')
  ok(f.includes('v128.or') && f.includes('v128.bitselect'), 'the joined test masks the store')
})

test('SIMD general map: a gather over an array the loop may store runs only past the entry test', () => {
  // one array passed twice, a view of the other's buffer, a view inside it: the lanes would
  // read elements the scalar loop writes first, so the strip opens only where the test parts them
  const sources = [
    STRIDED_STEP.replace(/step\(pts, u, /g, 'step(pts, pts, '),
    STRIDED_STEP.replace('const u = new Float64Array(64)', 'const u = new Float64Array(pts.buffer)'),
    STRIDED_STEP.replace('const u = new Float64Array(64)', 'const u = pts.subarray(64)'),
  ]
  for (const [index, src] of sources.entries()) {
    const host = oracle(src)
    for (const optimize of levels(0, 2, 3, 'size')) {
      const got = jz(src, { optimize }).exports
      for (const args of [[0, 0, 0.7, 0.3], [3, 0, 0.7, 0.3], [10, 1, 0.7, 0.3], [47, 5, 0.7, 0.3], [64, 4, 1.5, -0.5], [64, 15, 1.5, -0.5]])
        is([...got.run(...args)], [...host.run(...args)], `shared ${index}, O${optimize}: ${args}`)
    }
  }
})

// The records of an array of objects stand side by side in it, and a loop reads a record's fields off
// its pointer, `p = rows + i * 24`, held in a temporary: a gather, as a typed array's strided fields are.
const RECORDS_STEP = (N, call = 'step(rows, xs, ys, zs, r)') => `
const N = ${N}
const mk = () => { const rows = []; for (let i = 0; i < N; i++) rows.push({ x: i * 0.5 - 3, y: (i % 7) - 3.25, z: (i & 7) * 0.125 }); return rows }
const step = (rows, xs, ys, zs, r) => {
  for (let i = 0; i < rows.length; i++) { const p = rows[i]; xs[i] = p.x + p.y * 0.25 + r; ys[i] = p.y - p.z * 0.5; zs[i] = p.z + p.x * 0.125 }
}
export let run = (r) => {
  const rows = mk(), xs = new Float64Array(N), ys = new Float64Array(N), zs = new Float64Array(N)
  ${call}; ${call.replace(', r)', ', r + 1)')}
  let s = 0
  for (let i = 0; i < N; i++) s = s * 1.0000001 + xs[i] - 2 * ys[i] + 3 * zs[i]
  return s
}`

test('SIMD general map: the fields of an array\'s records gather lane by lane', () => {
  // (every count's tail, and one output passed for two: the strip runs only past its entry test)
  for (const [N, call] of [[64], [63], [1], [2], [3], [0], [64, 'step(rows, xs, xs, zs, r)'], [63, 'step(rows, zs, ys, zs, r)']]) {
    const src = RECORDS_STEP(N, call), host = oracle(src)
    for (const optimize of new Set([...levels(0, 1, 2, 3, 'size'), 'speed']))
      for (const r of [0, 1.5, -2]) is(jz(src, { optimize }).exports.run(r), host.run(r), `${N} records${call ? ', ' + call : ''}, at ${JSON.stringify(optimize)}: run(${r})`)
  }
  if (onKernel()) return
  // (the kernel is inlined where it is called: the module's one loop of lane products is its strip)
  const text = compile(RECORDS_STEP(64), { optimize: 'speed', wat: true })
  ok(text.includes('f64x2.mul') && text.includes('v128.store'), 'the three fields in lanes, the outputs stored whole')
})

test('SIMD conditional store: tests joined by ||, && and ! form one lane mask', () => {
  const kernel = (cond) => `
const f = (a, b, out, n, e) => {
  for (let i = 0; i < n; i++) {
    const d = a[i] - b[i]
    if (${cond}) out[i] = d * 0.5
  }
}
export let run = (n, e) => {
  const a = new Float64Array(64)
  const b = new Float64Array(64)
  const out = new Float64Array(64)
  for (let i = 0; i < 64; i++) { a[i] = (i * 37 % 23 - 11) * 0.25; b[i] = (i * 11 % 17 - 8) * 0.125; out[i] = -i }
  a[5] = NaN; b[9] = NaN; a[12] = -0; b[12] = 0
  f(a, b, out, n, e); f(b, a, out, n >> 1, e)
  return out
}`
  // [condition, the join its mask needs]: `b[i]` past the `&&` is read by every pass above it, so in bounds.
  for (const [cond, join] of [
    ['d > e || d < -e', 'v128.or'], ['d > e && d < e * 4', 'v128.and'],
    ['!(a[i] < b[i])', 'v128.not'], ['!(d > e) || d < 0.5', 'v128.or'],
    ['a[i] > e | b[i] < e', 'v128.or'], ['a[i] > 0 && b[i] < 1', 'v128.and'],
  ]) {
    const src = kernel(cond), host = oracle(src)
    for (const optimize of levels(0, 2, 3, 'size')) {
      const got = jz(src, { optimize }).exports
      for (const n of [0, 1, 2, 3, 63, 64]) for (const e of [0.3, -1, 0, -0, NaN, Infinity])
        is([...got.run(n, e)], [...host.run(n, e)], `${cond}, O${optimize}: n ${n}, e ${e}`)
    }
    if (onKernel()) continue
    const f = funcWat(compile(src, { optimize: GATHER_OPT, wat: true }), 'f')
    ok(f && (f.includes(join) || join === 'v128.not' && f.includes('v128.andnot')) && f.includes('v128.bitselect'), `${cond}: one lane mask`)
  }
})

// Strip-invariant splats
// An int8 convolution layer (conv2d's): each output sums input bytes the strip moves over
// times weights it never moves.
const CONV_LAYER = `
const CIN = 2
const COUT = 3
const H = 12
const W = 12
const K = 3
const OH = H - K + 1
const OW = W - K + 1
const conv = (inp, wt, bias, out) => {
  for (let oc = 0; oc < COUT; oc++) {
    const b = bias[oc]
    const ocBase = oc * OH * OW
    for (let oy = 0; oy < OH; oy++) {
      for (let ox = 0; ox < OW; ox++) {
        let acc = b
        for (let ic = 0; ic < CIN; ic++) {
          const inCh = ic * H * W
          const wCh = ((oc * CIN) + ic) * K * K
          for (let ky = 0; ky < K; ky++) {
            const irow = inCh + (oy + ky) * W + ox
            const wrow = wCh + ky * K
            for (let kx = 0; kx < K; kx++) acc += inp[irow + kx] * wt[wrow + kx]
          }
        }
        let q = acc >> 6
        if (q < 0) q = 0
        if (q > 127) q = 127
        out[ocBase + oy * OW + ox] = q
      }
    }
  }
}
export let run = (seed) => {
  const inp = new Int8Array(CIN * H * W)
  const wt = new Int8Array(COUT * CIN * K * K)
  const bias = new Int32Array(COUT)
  const out = new Uint8Array(COUT * OH * OW)
  const sum = new Uint8Array(COUT * OH * OW)
  let x = seed | 0
  for (let i = 0; i < inp.length; i++) { x = (Math.imul(x, 1103515245) + 12345) | 0; inp[i] = x >> 24 }
  for (let r = 0; r < 3; r++) {
    for (let i = 0; i < wt.length; i++) { x = (Math.imul(x, 1103515245) + 12345) | 0; wt[i] = x >> 24 }
    for (let i = 0; i < COUT; i++) { x = (Math.imul(x, 1103515245) + 12345) | 0; bias[i] = (x >> 20) & 1023 }
    conv(inp, wt, bias, out)
    for (let i = 0; i < sum.length; i++) sum[i] = sum[i] * 3 + out[i]
  }
  return sum
}`

// Bytes side by side widened to halves and summed there; and their products, widened to words and summed
const windows = (w) => stripsOf(w).some(strip => /i16x8\.add\s/.test(strip) && /v128\.load8x8_u/.test(strip))
const byteProducts = (w) => stripsOf(w).filter(strip => /i32x4\.(?:extmul_low|dot)_i16x8_s/.test(strip) && /v128\.load8x8_s/.test(strip) && /i32x4\.add\s/.test(strip))
// The accumulators of the strip that sums most of them
const accumulators = (w) => Math.max(0, ...stripsOf(w).map(strip => new Set([...strip.matchAll(/\(local\.set (\$\S+)\s+\(f64x2\.add\s+\(local\.get (\$[^\s)]+)/g)].filter(m => m[1] === m[2]).map(m => m[1])).size))

test('SIMD strip: a weight the strip never moves is broadcast where the strip opens', () => {
  // the output buffer holding the weights apart, or over them (each store rewrites a weight
  // the scalar loop reads next): the second runs the scalar loop past the strip's test
  const sources = [CONV_LAYER,
    CONV_LAYER.replace(/const wt = .*\n  const bias = (.*)\n  const out = .*\n/,
      'const buf = new ArrayBuffer(COUT * OH * OW + 64)\n  const out = new Uint8Array(buf, 0, COUT * OH * OW)\n  const wt = new Int8Array(buf, COUT * OH * OW, COUT * CIN * K * K)\n  const bias = $1\n'),
    CONV_LAYER.replace(/const wt = .*\n  const bias = (.*)\n  const out = .*\n/,
      'const buf = new ArrayBuffer(COUT * OH * OW + 64)\n  const out = new Uint8Array(buf, 0, COUT * OH * OW)\n  const wt = new Int8Array(buf, 40, COUT * CIN * K * K)\n  const bias = $1\n')]
  for (const [index, src] of sources.entries()) {
    ok(index === 0 || src !== CONV_LAYER, `variant ${index} rewrites the buffers`)
    const host = oracle(src)
    for (const optimize of levels(0, 2, 3, 'size')) {
      const got = jz(src, { optimize }).exports
      for (const seed of [1, 7, 123456, -5]) is([...got.run(seed)], [...host.run(seed)], `buffers ${index}, O${optimize}: seed ${seed}`)
    }
  }
  if (onKernel()) return
  const w = compile(CONV_LAYER, { optimize: GATHER_OPT, wat: true })
  const strips = byteProducts(w)
  ok(strips.length > 0, 'the layer sums its products of bytes in lanes')
  is(strips.map(l => (l.match(/i(16x8|32x4)\.splat/g) || []).length), strips.map(() => 0), 'no weight broadcast inside a strip')
  ok(/i16x8\.splat/.test(w), 'the weights are broadcast before it')
})

// Array.from

test('Array.from - shallow copy', () => {
  is(run('export let main = () => { let a = [1,2,3]; let b = Array.from(a); return b[0]+b[1]+b[2] }').main(), 6)
})

test('Array.from - independent copy', () => {
  is(run('export let main = () => { let a = [1,2,3]; let b = Array.from(a); b[0] = 99; return a[0] }').main(), 1)
})

test('Array.from - length preserved', () => {
  is(run('export let main = () => { let a = [10,20,30,40]; return Array.from(a).length }').main(), 4)
})

// SIMD Float64Array (f64x2 — 2 elements per vector)

test('SIMD f64x2 - map multiply', () => {
  is(run(`export let main = () => {
    let buf = new Float64Array(8)
    buf[0]=1; buf[1]=2; buf[2]=3; buf[3]=4; buf[4]=5; buf[5]=6; buf[6]=7; buf[7]=8
    let r = buf.map(x => x * 2)
    return r[0] + r[3] + r[7]
  }`).main(), 26) // 2+8+16
})

test('SIMD f64x2 - map add', () => {
  is(run(`export let main = () => {
    let buf = new Float64Array(4)
    buf[0]=1; buf[1]=2; buf[2]=3; buf[3]=4
    let r = buf.map(x => x + 10)
    return r[0] + r[3]
  }`).main(), 25) // 11+14
})

test('SIMD f64x2 - map divide', () => {
  is(run(`export let main = () => {
    let buf = new Float64Array(4)
    buf[0]=2; buf[1]=4; buf[2]=6; buf[3]=8
    let r = buf.map(x => x / 2)
    return r[0] + r[1] + r[2] + r[3]
  }`).main(), 10)
})

test('SIMD f64x2 - odd length (remainder)', () => {
  is(run(`export let main = () => {
    let buf = new Float64Array(5)
    buf[0]=1; buf[1]=2; buf[2]=3; buf[3]=4; buf[4]=5
    let r = buf.map(x => x * 3)
    return r[4]
  }`).main(), 15)
})

test('SIMD f64x2 - rounding ops (floor/ceil/trunc) lift, bit-exact at edges', () => {
  // f64x2.{floor,ceil,trunc} round each lane in the SAME IEEE mode as the scalar f64.* op,
  // so the lift is bit-exact — including ±0, ±Inf, NaN, and large magnitudes.
  const src = `export let main = () => {
    const a = new Float64Array(40), o = new Float64Array(40)
    for (let i = 0; i < 40; i++) a[i] = Math.sin(i * 1.7) * 1e9 + (i - 20) * 0.5
    a[0] = -0; a[1] = 0.5; a[2] = -0.5; a[3] = 2.5
    for (let i = 0; i < 40; i++) o[i] = Math.floor(a[i] * 0.5) + Math.ceil(a[i] * 0.25) - Math.trunc(a[i] * 0.1)
    let h = 0; for (let i = 0; i < 40; i++) h = (h + (o[i] | 0)) | 0; return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'rounding map bit-exact')
  const w = wat(src, SIMD_OPT)
  ok(/f64x2\.floor/.test(w) && /f64x2\.ceil/.test(w) && /f64x2\.trunc/.test(w), 'expected f64x2 rounding ops')
})

// The Cooley-Tukey inner loop is no special shape: `j` exits, `k += step` walks the twiddles
// (a secondary counter: its reads gather, lane L at k + L·step), `a = i + j, b = a + half` are
// index temporaries, and the in-place a/b update is a same-array pair `half` elements apart,
// versioned behind one hoisted `|half| ≥ 2` check. Lanes compute the exact scalar sequence (no
// reassociation, no fusion), so the result is bit-identical; half < 2 and odd tails run scalar.

test('guarded index locals preserve Number values, cursor strides and repeated calls', () => {
  const src = `const data = new Float64Array([2,3,5,7,11,13,17,19]);
    export function run(n, base, stride) {
      const out = new Float64Array(n); let seen = 0, last = 0;
      for (let j=0,k=0; j<out.length; j++,k+=stride) {
        const a=base+j, b=a+1;
        out[j]=data[a]+data[b]+data[k]; seen=a;last=k;
      }
      return [out,seen,1/seen,last,1/last]
    }`
  const host = oracle(src)
  const cases = [[0,0,1],[1,0,1],[8,0,1],[8,0,1],[8,1,0],[8,0,1],[0,0,1],
    [1,-0,1],[8,0,-0],[8,0,0.5],[8,0,-1],[8,0,2147483648],[8,0,4294967296],
    [8,0,NaN],[8,0,Infinity],[8,0.5,1],[8,-1,1],[8,2147483648,1],
    [8,4294967296,1],[8,9007199254740992,1],[8,NaN,1],[8,Infinity,1]]
  for (const optimize of levels(0,1,2,3,'size')) {
    const got = jz(src,{optimize}).exports
    for (const args of cases) is(got.run(...args),host.run(...args),`O${optimize}: ${args}`)
  }
})

test('guarded index locals preserve signed zero, rounded intermediates and live exits', () => {
  for (const expr of ['-0','-(base+j)','(base*2147483647+j)-base*2147483647','base+j']) {
    const src = `const data=new Float64Array([2,3,5,7,11,13,17,19]);
      export function run(n,base,mode) {const out=new Float64Array(n);let seen=0;
        try {for(let j=0;j<out.length;j++){const index=${expr};out[j]=data[index];seen=1/index;
          if(mode===1&&j===1)break;if(mode===2&&j===1)return[out,seen];if(mode===3&&j===1)throw 7;
        }}catch(e){seen+=e}return[out,seen]}`
    const host=oracle(src)
    for(const optimize of levels(0,1,2,3,'size')) {
      const got=jz(src,{optimize}).exports
      for(const args of [[0,0,0],[8,0,0],[8,2147483647,0],[8,0,1],[8,0,2],[8,0,3],[8,0,0]])
        is(got.run(...args),host.run(...args),`O${optimize}: ${expr} ${args}`)
    }
  }
  const src=`const a=new Float64Array([2,3,5,7,11,13,17,19]);
    export function run(n,step){let sum=0;for(var j=0,k=0;j<n;j++,k+=step)sum+=a[k];return[sum,k,1/k]}`
  const host=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')) {
    const got=jz(src,{optimize}).exports
    for(const args of [[0,1],[1,1],[8,1],[8,0.5],[2,2147483647],[8,1]])
      is(got.run(...args),host.run(...args),`O${optimize}: live cursor ${args}`)
  }
})

test('guarded index extents use the completed loop initializer', () => {
  for (const target of ['i','k']) {
    const src=`const a=new Float64Array([2,3,5,7,11,13,17,19]);
      export function run(n,x){let s=0;for(let i=0,k=0,l=(${target}=x);i<n;i++,k+=1)s+=a[k]+a[i];return s}`
    const host=oracle(src)
    for(const optimize of levels(0,1,2,3,'size')) {
      const got=jz(src,{optimize}).exports
      for(const args of [[0,0],[4,0],[4,1],[4,-0],[4,0.5],[4,4294967296],[4,NaN],[4,0]])
        is(got.run(...args),host.run(...args),`O${optimize}: ${target} ${args}`)
    }
  }
})

test('guarded index extents retain rounding before cancellation', () => {
  const src=`const data=new Float64Array(300).fill(7);
    export function run(base){const out=new Float64Array(300);
      for(let j=0;j<out.length;j++){const index=(base*2147483647+j)-base*2147483647;out[j]=data[index]}
      return[out[0],out[255],out[256],out[257],out[299]]}`
  const host=oracle(src)
  for(const optimize of levels(0,1,2,3,'size')) {
    const got=jz(src,{optimize}).exports
    for(const base of [0,2147483647,2147483647,1,2147483647,0])
      is(got.run(base),host.run(base),`O${optimize}: rounded ${base}`)
  }
})

test('guarded index entries retain captures and per-access coercion', () => {
  for(const setup of [
    'let base=0;const advance=()=>{base++;effects++}',
    'const base={valueOf(){effects++;return effects-1}};const advance=()=>{}'
  ]) {
    const src=`const data=new Float64Array([2,3,5,7,11,13,17,19]);
      export function run(n){let effects=0;${setup};const out=new Float64Array(n);
        for(let j=0;j<out.length;j++){const index=base+j;out[j]=data[index];advance()}
        return[out,effects]}`
    const host=oracle(src)
    for(const optimize of levels(0,1,2,3,'size')) {
      const got=jz(src,{optimize:{level:optimize,sourceInline:false}}).exports
      for(const n of [0,1,8,8,1,8])is(got.run(n),host.run(n),`O${optimize}: n${n}, ${setup}`)
    }
  }
})

test('SIMD butterfly - radix-2 FFT inner loop strips 2-wide, bit-exact', () => {
  // (filled by functions of no lane form: the counts below are the kernel's alone)
  // The kernel takes typed-array PARAMS (the bench structure); N arrives as a param too — a
  // literal N constant-folds half/step and the tiny-FFT unroller takes the loop apart first.
  const src = `let fft = (re, im, wre, wim, n) => {
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1
      const step = (n / len) | 0
      for (let i = 0; i < n; i += len) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const wr = wre[k], wi = wim[k]
          const a = i + j, b = a + half
          const xr = re[b], xi = im[b]
          const tr = wr * xr - wi * xi
          const ti = wr * xi + wi * xr
          re[b] = re[a] - tr
          im[b] = im[a] - ti
          re[a] = re[a] + tr
          im[a] = im[a] + ti
        }
      }
    }
  }
  export let main = (nn) => {
    const N = nn | 0
    const re = new Float64Array(N), im = new Float64Array(N)
    const wre = new Float64Array(N >> 1), wim = new Float64Array(N >> 1)
    for (let i = 0; i < N; i++) { re[i] = Math.tanh(i * 2.3) * 5; im[i] = Math.asinh(i * 1.1) }
    for (let k = 0; k < (N >> 1); k++) { wre[k] = Math.asinh(k * 0.7); wim[k] = -Math.tanh(k * 0.7) }
    fft(re, im, wre, wim, N)
    let h = 0
    for (let i = 0; i < N; i++) { const u = (re[i] * 1e6) | 0, v = (im[i] * 1e6) | 0; h = ((h ^ u) * 16777619 + v) | 0 }
    return h
  }`
  const von = runVec(src, SIMD_OPT).main, voff = runVec(src, NOVEC).main
  for (const n of [2, 4, 8, 64]) is(von(n), voff(n), `butterfly N=${n} bit-exact`)  // n=2: half=1, the check fails
  const w = wat(src, AT2(SIMD_OPT))   // (the counts and the guard's place are level 2's)
  const count = (re) => (w.match(re) || []).length
  // (the blocks' loop steps i by a value: a copy in words, and the loop as written where i leaves them)
  is(count(/f64x2\.replace_lane|v128\.load64_lane/g), 2 * 2, 'the two twiddle reads gather through k (k, k + step)')
  is(count(/v128\.store/g), 2 * 4, 're/im at a and b store as pairs')
  is(count(/f64x2\.mul/g), 2 * 4, 'the rotation lanes')
  // the one legality's test (alias.js apart): a and b are 8 * half bytes apart, 0 or 16 (2 lanes) or more
  is(count(/i32\.ge_u\s+\(i32\.add\s+\(i32\.shl \(local\.get \$\w+\) \(i32\.const 3\)\)\s+\(i32\.const 15\)\s*\)\s+\(i32\.const 31\)/g), 2, 'one hoisted |8 * half| >= 16 test covers every a/b pair of a copy')
  // where it fails (the first stage, its pairs one element apart) the strip loop is skipped whole
  const apart = w.search(/\(i32\.or\s+\(i32\.eqz\s+\(i32\.shl \(local\.get \$\w+\) \(i32\.const 3\)\)\s*\)\s+\(i32\.ge_u/)
  ok(apart > 0 && /\(if\s*$/.test(w.slice(0, apart)), 'the strip runs behind the test, not entered for no pass')
})

test('SIMD gate - a test of two arrays closes the strip by its limit, no branch where it holds', () => {
  // two parameters the caller may make one array: the strip runs past a test of their bytes
  // apart, which fails only where it does, so the strip's limit takes it (the butterfly's test
  // of one array's own distance, above, skips its loop)
  const src = `export let scale = (d, s, n, g) => { for (let i = 0; i < n; i++) d[i] = s[i] * g; return d[0] }
  export let main = (nIn) => {
    const a = new Float64Array(64), b = new Float64Array(64)
    for (let i = 0; i < 64; i++) a[i] = i * 0.5 + 1
    return scale(b, a, nIn | 0, 3) + scale(a, a.subarray(1), (nIn | 0) - 1, 0.5)
  }`
  const on = jzWat(src, SIMD_OPT), off = jzWat(src, NOVEC)
  for (const n of [0, 1, 2, 3, 7, 8, 33]) is(on.fresh().exports.main(n), off.fresh().exports.main(n), `n=${n} as scalar`)
  const w = on.wat
  ok(/v128\.store/.test(w), 'the map lifts')
  const apart = w.search(/\(i32\.or\s+\(i32\.eqz\s+\(i32\.sub/)
  ok(apart > 0 && !/\(if\s*$/.test(w.slice(0, apart)), 'the test is the limit\'s condition, not a branch around the loop')
  // The write one element ahead of the read: every element read is the one the pass before wrote, a
  // geometric run down from a[0], which a strip of two lanes would read before its store. The values
  // tell here (the read ahead of the write, above, is the same in a strip and out of one).
  const ahead = `export let scale = (d, s, n, g) => { for (let i = 0; i < n; i++) d[i] = s[i] * g; return d[0] }
  export let main = (nIn) => {
    const a = new Float64Array(64)
    for (let i = 0; i < 64; i++) a[i] = i * 0.5 + 1
    scale(a.subarray(1), a, (nIn | 0) - 1, 0.5)
    let h = 0
    for (let i = 0; i < 64; i++) h = h * 1.000001 + a[i]
    return h
  }`
  const js = oracle(ahead), lifted = jzWat(ahead, SIMD_OPT)
  ok(/v128\.store/.test(lifted.wat), 'the map lifts where the write is ahead too')
  for (const n of [0, 1, 2, 3, 7, 8, 33, 64]) is(lifted.fresh().exports.main(n), js.main(n), `the write ahead, n=${n}: as Node`)
})

test('SIMD gate - one array\'s distance branches around the strip, two arrays\' tests are its limit\'s', () => {
  // re[j] and re[j + half] are one array `half` apart, which the first stage fails at every
  // entry; re against im, two parameters, fails only where a caller hands one array twice
  const src = `export let bf = (re, im, half) => {
    for (let j = 0; j < half; j++) { const t = re[j + half] * 0.5; re[j + half] = re[j] - t; re[j] = re[j] + t; im[j] = im[j] * 2 + re[j] }
    return re[0] + im[0]
  }
  export let main = (h) => {
    const re = new Float64Array(64), im = new Float64Array(64)
    for (let i = 0; i < 64; i++) { re[i] = i * 0.25 - 3; im[i] = 1 - i * 0.125 }
    let s = 0
    for (let half = 1; half <= 16; half *= 2) s += bf(re, im, half) + bf(re, re.subarray(h | 0), half)
    return s
  }`
  const on = jzWat(src, SIMD_OPT), off = jzWat(src, NOVEC)
  for (const h of [0, 1, 2, 3, 5, 16]) is(on.fresh().exports.main(h), off.fresh().exports.main(h), `h=${h} as scalar`)
  const w = on.wat
  ok(/\(if\s+\(i32\.or\s+\(i32\.eqz\s+\(i32\.shl[^]{0,1500}?\(then\s+\(local\.set \$\S+\s+\(select\s+\(select/.test(w),
    'the distance is the branch, the limit set inside it under the two arrays\' test')
})

test('SIMD butterfly - index temporaries and contiguous twiddles vectorize, bit-exact', () => {
  // The fftplan shape: twiddles at ti + j (no second counter). Only the index temporaries
  // stand between it and the general map.
  const src = `const transform = (re, im, twRe, twIm, n) => {
    let ti = 0
    for (let len = 2; len <= n; len <<= 1) {
      const half = len >> 1
      for (let i = 0; i < n; i += len) {
        for (let j = 0; j < half; j++) {
          const wr = twRe[ti + j], wi = twIm[ti + j]
          const a = i + j, b = a + half
          const xr = re[b], xi = im[b]
          const tr = wr * xr - wi * xi
          const t2 = wr * xi + wi * xr
          re[b] = re[a] - tr
          im[b] = im[a] - t2
          re[a] = re[a] + tr
          im[a] = im[a] + t2
        }
      }
      ti += half
    }
  }
  export let main = (nn) => {
    const N = nn | 0
    const re = new Float64Array(N), im = new Float64Array(N), twRe = new Float64Array(N), twIm = new Float64Array(N)
    for (let i = 0; i < N; i++) { re[i] = Math.tanh(i * 2.3) * 5; im[i] = Math.asinh(i * 1.1); twRe[i] = Math.asinh(i * 0.7); twIm[i] = -Math.tanh(i * 0.7) }
    transform(re, im, twRe, twIm, N)
    let h = 0
    for (let i = 0; i < N; i++) { const u = (re[i] * 1e6) | 0, v = (im[i] * 1e6) | 0; h = ((h ^ u) * 16777619 + v) | 0 }
    return h
  }`
  const von = runVec(src, SIMD_OPT).main, voff = runVec(src, NOVEC).main
  for (const n of [2, 4, 8, 64]) is(von(n), voff(n), `N=${n} bit-exact`)
  const w = wat(src, SIMD_OPT)
  is((w.match(/v128\.store/g) || []).length, 2 * 4, 're/im at a and b store as pairs, in words and as written (i steps by a value)')
})

test('secondary counter ranges reject additional step writes', () => {
  const src = `let a=new Float64Array([1,2,3,4]);
    export function f(n){let s=0;for(let i=0,k=0;i<4;i++,k++,k*=2){if(i>=n)break;s+=a[k]}return s}`
  for (const optimize of ownedLevels(2, 'speed')) {
    const f = jz(src, { optimize }).exports.f
    is(f(0), 0, 'zero body reads')
    is(f(1), 1, 'first counter value')
    is(f(2), 4, 'second counter value is 2')
    ok(Number.isNaN(f(4)), 'out-of-bounds read at k=6 stays checked')
  }
})

test('secondary counter ranges retain every entry and terminal step', () => {
  for (const entry of ['0', '-0', '0.5', '2147483646', '-2147483647'])
    for (const step of ['(s & 7) + 1', '-((s & 7) + 1)', 's']) {
      const src = `const a=new Float64Array([2,3,5,7,11,13,17,19]);
        export function f(n,s){const out=[];let last=99;
          for(let j=0,k=${entry};j<4;j++,last=(k+=${step})){
            if(j>=n)break;out.push(k,1/k,a[k])
          }return[out,last]}`
      const expected = oracle(src).f
      for (const optimize of levels(0, 1, 2, 3, 'size')) {
        const actual = jz(src, { optimize }).exports.f
        for (const [n, s] of [[0,1],[4,1],[4,1],[1,.5],[3,-.5],[4,2147483647],[4,4294967296],[2,NaN],[0,Infinity],[4,2]])
          is(actual(n,s), expected(n,s), `O${optimize}, ${entry}/${step}, ${n}/${s}`)
      }
    }
})

test('secondary counter ranges reject initializer and body writes', () => {
  const src = `const a=new Float64Array([2,3,5,7]);export function f(mode){
    const out=[];let last=99;
    for(let j=0,k=0,init=(mode===1?k=4294967296:0);j<3;j++,last=(k+=1)){
      if(mode===2)k=4294967296;out.push(k,a[k])
    }return[out,last]}`
  const expected = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const actual = jz(src, { optimize }).exports.f
    for (const mode of [0,0,1,2,0]) is(actual(mode), expected(mode), `O${optimize}, ${mode}`)
  }
})

test('secondary counter ranges retain dependent and opposing steps', () => {
  for (const step of ['k+=k', 'k+=q,q+=q', 'k+=1,k-=2', 'k+=2,k-=1']) {
    const src = `export function f(n){const out=[];let last=0;
      for(let j=0,k=1073741824,q=1073741824;j<4;j++,${step},last=k){
        if(j>=n)break;out.push(k)
      }return[out,last]}`
    const expected = oracle(src).f
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const actual = jz(src, { optimize }).exports.f
      for (const n of [0,4,4,1,3,0]) is(actual(n), expected(n), `O${optimize}, ${step}, ${n}`)
    }
  }
})

test('SIMD gather - a secondary counter strides a read, bit-exact across strides', () => {
  // `k += s` beside `j++`: the read of src[k] gathers lane by lane; its range (k0 + t·s over
  // the trip count) also proves the read in bounds, so no checked twin is emitted.
  const src = `const src = new Float64Array(4096), acc = new Float64Array(512), out = new Float64Array(512)
  export let main = (ss) => {
    const s = (ss & 7) + 1
    for (let i = 0; i < 4096; i++) src[i] = Math.cos(i * 0.37)
    for (let i = 0; i < 512; i++) acc[i] = Math.sin(i * 0.11)
    for (let j = 0, k = 0; j < 512; j++, k += s) {
      const x = src[k], a = acc[j]
      out[j] = (x * 2.5 + a) * (a - 0.5) + x * x * 0.25 - a * 3
    }
    let h = 0
    for (let i = 0; i < 512; i++) h = (h * 31 + ((out[i] * 1e6) | 0)) | 0
    return h
  }`
  const von = runVec(src, SIMD_OPT).main, voff = runVec(src, NOVEC).main
  for (const s of [0, 1, 2, 3, 7, 12]) is(von(s), voff(s), `stride ${(s & 7) + 1} bit-exact`)
  const w = wat(src, AT2(SIMD_OPT)), loops = (t) => (t.match(/\(loop/g) || []).length
  is((funcWat(w, 'main').match(/f64x2\.replace_lane|v128\.load64_lane/g) || []).length, 1, 'src[k] gathers two lanes')
  is((w.match(/i32\.lt_u/g) || []).length, 0, 'no checked read: the counter range bounds k')
  is(loops(w), loops(wat(src.replace(/for \(let j = 0[\s\S]*?\n    }/, ''), AT2(SIMD_OPT))) + 2, 'the strip and its scalar tail: no versioned twin')
})

test('SIMD gather - a lane reads through an index temporary at its own counter value', () => {
  // `t = k + 1` holds lane 0's index; lane L reads t's definition at k + L·step. Driven on IR:
  // from source such a temporary's own range is not yet proven, so its read stays checked.
  if (onKernel()) return   // drives the host vectorizer on its own IR
  compile('export let f = () => 1')   // a compile session for the vectorizer's context
  const src = `(module (memory 1)
    (func $f (export "f") (param $s i32) (param $n i32) (result f64)
      (local $i i32) (local $j i32) (local $k i32) (local $t i32) (local $x f64) (local $acc f64) (local $src i32) (local $out i32)
      (local.set $src (i32.const 0)) (local.set $out (i32.const 32768))
      (block $b0 (loop $l0 (br_if $b0 (i32.eqz (i32.lt_s (local.get $i) (i32.const 4096))))
        (f64.store (i32.add (local.get $src) (i32.shl (local.get $i) (i32.const 3))) (f64.convert_i32_s (i32.mul (local.get $i) (i32.const 7))))
        (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $l0)))
      (block $brk (loop $lp (br_if $brk (i32.eqz (i32.lt_s (local.get $j) (local.get $n))))
        (local.set $t (i32.add (local.get $k) (i32.const 1)))
        (local.set $x (f64.load (i32.add (local.get $src) (i32.shl (local.get $t) (i32.const 3)))))
        (f64.store (i32.add (local.get $out) (i32.shl (local.get $j) (i32.const 3)))
          (f64.add (f64.mul (f64.add (f64.mul (local.get $x) (f64.const 2.5)) (f64.const 1)) (f64.sub (local.get $x) (f64.const 0.5))) (f64.mul (local.get $x) (local.get $x))))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (local.set $k (i32.add (local.get $k) (local.get $s)))
        (br $lp)))
      (local.set $i (i32.const 0))
      (block $b2 (loop $l2 (br_if $b2 (i32.eqz (i32.lt_s (local.get $i) (local.get $n))))
        (local.set $acc (f64.add (f64.mul (local.get $acc) (f64.const 1.5)) (f64.load (i32.add (local.get $out) (i32.shl (local.get $i) (i32.const 3))))))
        (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $l2)))
      (local.get $acc)))`
  const instantiate = (ast) => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(ast))).exports.f
  const scalar = instantiate(parseWat(src))
  const ast = parseWat(src)
  vectorizeLaneLocal(ast.find(n => Array.isArray(n) && n[0] === 'func'), {})
  is((JSON.stringify(ast).match(/replace_lane|load64_lane/g) || []).length, 1, 'src[t] gathers two lanes')
  const lifted = instantiate(ast)
  for (const s of [1, 2, 3, 5]) for (const n of [0, 1, 7, 64, 101]) is(lifted(s, n), scalar(s, n), `stride ${s}, n=${n}`)
})

// A stride-P loop (interleaved RGB / vec3 / complex) gathers each channel's two-pixel pair into an
// f64x2, computes per-channel, scatters back. Each kernel is checked bit-exact vs the scalar oracle
// AND asserted to actually lift. Self-contained (typed arrays constructed in-module → params infer f64).

test('SIMD AoS - stride-3 RGB map vectorizes, bit-exact', () => {
  const src = `
    const N = 300
    const mk = (n) => { const o = new Float64Array(n*3); let s = 0x1234abcd|0
      for (let i=0;i<n*3;i++){ s^=s<<13; s^=s>>>17; s^=s<<5; o[i]=(s>>>0)/4294967296*2+0.001 } return o }
    const f = (src, dst, n) => { for (let i=0;i<n;i++){ const j=3*i
      dst[j]=src[j]*2+src[j+1]; dst[j+1]=src[j+1]-src[j+2]*0.5; dst[j+2]=Math.sqrt(src[j+2]) } }
    export let main = () => { const s=mk(N), d=new Float64Array(N*3); f(s,d,N)
      let h=0; for(let i=0;i<N*3;i++) h+=d[i]*(i+1); return h }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'stride-3 RGB map bit-exact')
  ok(hasV128(wat(src, SIMD_OPT)), 'stride-3 RGB map lifts to v128')
})

test('SIMD AoS - stride-3 transcendentals (cbrt/exp/pow) vectorize, bit-exact, odd N tail', () => {
  const src = `
    const N = 257
    const mk = (n) => { const o = new Float64Array(n*3); for(let i=0;i<n*3;i++) o[i]=(i%97)*0.013+0.01; return o }
    const f = (src, dst, n) => { for (let i=0;i<n;i++){ const j=3*i
      dst[j]=Math.cbrt(src[j]); dst[j+1]=Math.exp(src[j+1]); dst[j+2]=src[j+2]**0.7 } }
    export let main = () => { const s=mk(N), d=new Float64Array(N*3); f(s,d,N)
      let h=0; for(let i=0;i<N*3;i++) h+=d[i]*(i+1); return h }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'stride-3 cbrt/exp/pow bit-exact (odd N)')
  const w = wat(src, SIMD_OPT)
  ok(hasV128(w), 'transcendental map lifts to v128')
  ok(/math\.cbrt_v/.test(w), 'cbrt lifts to its f64x2 mirror')
})

test('SIMD cbrt preserves scalar bits across normal boundaries and exceptional lanes', () => {
  const src = `
    const input = new Float64Array(1024), output = new Float64Array(1024)
    export const put = (i, x) => { input[i] = x }
    export const scalar = x => Math.cbrt(x)
    export const get = i => output[i]
    export const map = n => { for (let i = 0; i < n; i++) output[i] = Math.cbrt(input[i]) }
  `
  const e = runVec(src, { optimize: { level: 3 } })
  if (!belowOpt(2) && !onKernel()) {
    const fn = funcWat(wat(src, { optimize: { level: 3 } }), 'math.cbrt_v')
    ok(fn.includes('i64x2.mul') && fn.includes('f64x2.div'), 'normal lanes run the two-wide seed and Newton step')
    ok(fn.includes('call $math.cbrt'), 'exceptional lanes retain the scalar fallback')
  }
  const normal = 2 ** -1022
  const edges = [0, -0, Number.MIN_VALUE, -Number.MIN_VALUE,
    normal - Number.MIN_VALUE, normal, normal + Number.MIN_VALUE,
    -normal + Number.MIN_VALUE, -normal, -normal - Number.MIN_VALUE,
    1 - Number.EPSILON / 2, 1, 1 + Number.EPSILON, -1, 8, -27,
    Number.MAX_VALUE, -Number.MAX_VALUE, Infinity, -Infinity, NaN]
  const values = edges.flatMap(x => [8, x, x, -27, x, x])
  const bits = new DataView(new ArrayBuffer(8))
  let seed = 0x63bf918d
  const next = () => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return seed >>> 0 }
  for (let i = 0; i < 512; i++) {
    bits.setUint32(0, next(), true)
    bits.setUint32(4, next(), true)
    const x = bits.getFloat64(0, true)
    if (Number.isFinite(x)) values.push(x)
  }
  const expected = new Float64Array(1024)
  // Empty and single-element maps, both sides of a pair boundary, an odd tail,
  // then reuse the same instance for A → A → different B → A.
  for (const [input, n] of [[values, 0], [values, 1], [values, 2], [values, 3],
    [values, values.length - 1], [values, values.length], [values, values.length],
    [values.toReversed(), values.length], [values, values.length]]) {
    for (let i = 0; i < input.length; i++) e.put(i, input[i])
    e.map(n)
    for (let i = 0; i < n; i++) expected[i] = e.scalar(input[i])
    for (let i = 0; i <= n; i++)
      ok(Object.is(e.get(i), expected[i]), `count ${n}, lane ${i}: scalar bits, including signed zero`)
  }
})

test('SIMD AoS - constant-exponent pow lifts per lane through the pow kernel (bit-exact with scalar)', () => {
  // spow's `av ** e` (constant e via inline) is the scalar $math.pow kernel (an ulp of the host);
  // the lift calls it per lane ($math.pow2), never a second algorithm (the 2-wide exp_v∘log_v it
  // used to take was ~1e-9 relative off).
  const src = `
    const N = 200
    const spow = (a, e) => { const s = a<0?-1:1, av = a<0?-a:a; return s * av ** e }
    const mk = (n) => { const o = new Float64Array(n*3); for(let i=0;i<n*3;i++) o[i]=(i%50)*0.04-1; return o }
    const f = (src, dst, n) => { for (let i=0;i<n;i++){ const j=3*i
      dst[j]=spow(src[j],0.159); dst[j+1]=spow(src[j+1],0.7); dst[j+2]=spow(src[j+2],0.3) } }
    export let main = () => { const s=mk(N), d=new Float64Array(N*3); f(s,d,N)
      let h=0; for(let i=0;i<N*3;i++) h+=d[i]*(i+1); return h }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'stride-3 signed-pow bit-exact')
  const w = wat(src, SIMD_OPT)
  ok(/math\.pow2/.test(w), 'constant-exp pow lifts per lane through $math.pow2')
  ok(!/math\.exp_v/.test(w) && !/math\.log_v/.test(w), 'no 2-wide exp∘log second algorithm')
})

// A pixel kernel's `Math.sign(b) * Math.abs(a)` (copySign), its hue wraps
// (`((h % τ) + τ) % τ`, `h % 360` under the remainder's magnitude test) and the
// transcendentals around them run two lanes a step: `$math.sign_v` selects each
// lane's own answer, `$__rem_v` takes `__rem`'s two inline answers where both lanes
// lie below twice their divisors and `__rem` a lane past them, `copysign` is the
// sign bit's select. Every lane is the scalar's bits, NaN, ±0, ±∞ and remainders
// of many quotients included.
test('SIMD AoS - Math.sign, a float remainder and copysign lift per lane, bit-exact', () => {
  const src = `
    const tau = 2 * Math.PI
    const copySign = (a, b) => Math.sign(b) * Math.abs(a)
    const hue360 = (h) => { const r = h % 360; return r < 0 ? r + 360 : r }
    const buf = new Float64Array(3 * 1024)
    export let set = (i, v) => { buf[i] = v }
    export let get = (i) => buf[i]
    export let map = (n) => { for (let i = 0; i < n; i++) { const j = 3 * i
      const a = buf[j], b = buf[j + 1], c = buf[j + 2]
      const h = ((Math.atan2(b, a) % tau) + tau) % tau
      buf[j] = copySign(c, a - b); buf[j + 1] = hue360(h * (180 / Math.PI) + c); buf[j + 2] = (a * 7) % (b + 0.5) } }
    export let scalar = (a, b, c) => { const h = ((Math.atan2(b, a) % tau) + tau) % tau
      return [copySign(c, a - b), hue360(h * (180 / Math.PI) + c), (a * 7) % (b + 0.5)] }`
  const vals = [0, -0, 1, -1, 0.5, -2.75, 3.25, 359.99, 360, -360.5, 1e9, -3e15, 2 ** 60, Infinity, -Infinity, NaN, 1e-310, 7.25]
  const input = []
  for (const a of vals) for (const b of vals) input.push(a, b, (a - b) * 0.37)
  const n = input.length / 3
  for (const optimize of ownedLevels(SIMD_OPT.optimize, NOVEC.optimize)) {
    const e = jz(src, { optimize }).exports
    for (let i = 0; i < input.length; i++) e.set(i, input[i])
    e.map(n)
    for (let i = 0; i < n; i++) {
      const want = e.scalar(input[3 * i], input[3 * i + 1], input[3 * i + 2])
      for (let k = 0; k < 3; k++) ok(Object.is(e.get(3 * i + k), want[k]), `pixel ${input.slice(3 * i, 3 * i + 3)} lane ${k}: the scalar's bits`)
    }
  }
  // the sign and the remainder as JS answers them (the hue lane rides atan2, within its documented ulps)
  const host = oracle(src), e = jz(src, SIMD_OPT).exports
  for (let i = 0; i < n; i++) {
    const got = e.scalar(input[3 * i], input[3 * i + 1], input[3 * i + 2]), want = host.scalar(input[3 * i], input[3 * i + 1], input[3 * i + 2])
    ok(Object.is(got[0], want[0]) && Object.is(got[2], want[2]), `pixel ${input.slice(3 * i, 3 * i + 3)}: copySign and % as JS`)
  }
  const body = funcWat(wat(src, SIMD_OPT), 'map')
  ok(/f64x2/.test(body) && /call \$math\.sign_v/.test(body) && /call \$__rem_v/.test(body), 'the pixel runs in lanes through the sign and remainder mirrors')
})

test('SIMD AoS - mixed stride (struct loads + array stores) bails, stays correct', () => {
  // Stride-3 object-field loads feeding stride-1 array stores can't share one gather/scatter delta
  // — the recognizer must bail to scalar rather than corrupt the odd-stride sites.
  const src = `
    const N = 512
    export let main = () => {
      const rows = []
      for (let i=0;i<N;i++) rows.push({ x:i*0.5, y:i+1, z:(i&7)-3 })
      const xs=new Float64Array(N), ys=new Float64Array(N), zs=new Float64Array(N)
      for (let i=0;i<N;i++){ const p=rows[i]; xs[i]=p.x+p.y*0.25; ys[i]=p.y-p.z*0.5; zs[i]=p.z+p.x*0.125 }
      return xs[N-1]+ys[N-1]+zs[N-1]
    }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'mixed-stride loop matches scalar')
})

test('SIMD AoS - power-of-2 strides (complex stride-2, RGBA stride-4) vectorize, bit-exact', () => {
  // `2*i` / `4*i` fold `(P*i)<<3` to a single `i<<K` (K = 3+log2 P); the excess shift is the stride.
  const complex = `
    const N = 256
    const mk = (n) => { const o = new Float64Array(n*2); for(let i=0;i<n*2;i++) o[i]=(i%40)*0.05-1; return o }
    const f = (src, dst, n) => { for (let i=0;i<n;i++){ const j=2*i
      dst[j]=src[j]*0.5-src[j+1]; dst[j+1]=src[j+1]*0.5+src[j]*2 } }   // interleaved [re,im]
    export let main = () => { const s=mk(N), d=new Float64Array(N*2); f(s,d,N)
      let h=0; for(let i=0;i<N*2;i++) h+=d[i]*(i+1); return h }`
  is(runVec(complex, SIMD_OPT).main(), runVec(complex, NOVEC).main(), 'complex stride-2 bit-exact')
  ok(hasV128(wat(complex, SIMD_OPT)), 'complex stride-2 lifts to v128')

  const rgba = `
    const N = 256
    const mk = (n) => { const o = new Float64Array(n*4); for(let i=0;i<n*4;i++) o[i]=(i%40)*0.05+0.1; return o }
    const f = (src, dst, n) => { for (let i=0;i<n;i++){ const j=4*i
      dst[j]=Math.sqrt(src[j]); dst[j+1]=src[j+1]*2; dst[j+2]=src[j+2]+src[j]; dst[j+3]=src[j+3] } }
    export let main = () => { const s=mk(N), d=new Float64Array(N*4); f(s,d,N)
      let h=0; for(let i=0;i<N*4;i++) h+=d[i]*(i+1); return h }`
  is(runVec(rgba, SIMD_OPT).main(), runVec(rgba, NOVEC).main(), 'RGBA stride-4 bit-exact')
  ok(hasV128(wat(rgba, SIMD_OPT)), 'RGBA stride-4 lifts to v128')
})

// NO onKernel guard — this (and the un-guarded shape checks throughout) runs on the kernel leg,
// pinning that the self-compile kernel vectorizes IDENTICALLY to in-process.
test('self-compile parity: the lane vectorizer runs in the jz.wasm kernel', () => {
  // Export name is `go`, NOT `run`: under the wasi host `run`/`_start` are WASI
  // command-mode entries, wrapped as `() -> ()` (the f64 return is dropped), so a
  // `.run()` value assertion reads undefined there. `go` runs identically across
  // js / wasi / jz.wasm-kernel, so this parity assertion holds on every leg.
  const SRC = `export let go = () => {
    let a = new Float64Array(64), o = new Float64Array(64)
    for (let i = 0; i < 64; i = i + 1) a[i] = i * 0.5
    for (let i = 0; i < 64; i = i + 1) o[i] = a[i] * 2.0 + 1.0
    let s = 0.0; for (let i = 0; i < 64; i = i + 1) s = s + o[i]; return s }`
  ok((wat(SRC, SIMD_OPT).match(/f64x2/g) || []).length >= 4, 'map loop lifts to f64x2 (in-process AND kernel)')
  is(runVec(SRC, SIMD_OPT).go(), 2080, 'bit-exact result')
})

// These are GENERIC shapes (not the specific kernels the recognizers were written
// for); each must keep vectorizing. A regression here means a vectorizer change
// narrowed coverage. SPEED enables relaxedFloat (f32 arithmetic precision).
test('SIMD breadth - generic f32/int DSP patterns stay vectorized', () => {
  if (onKernel()) return
  const cases = {
    'f32 gain':            `export let f=(n,k)=>{let a=new Float32Array(n);let o=new Float32Array(n);for(let i=0;i<n;i++)o[i]=a[i]*k;return o}`,
    'f32 mix a*x+b*y':     `export let f=(n,x,y)=>{let a=new Float32Array(n);let b=new Float32Array(n);let o=new Float32Array(n);for(let i=0;i<n;i++)o[i]=a[i]*x+b[i]*y;return o}`,
    'f32 clamp (nested ?)':`export let f=(n)=>{let a=new Float32Array(n);let o=new Float32Array(n);for(let i=0;i<n;i++){let v=a[i];o[i]=v>1?1:(v<-1?-1:v)}return o}`,
    'f32 clamp (Math.min/max)':`export let f=(n)=>{let a=new Float32Array(n);let o=new Float32Array(n);for(let i=0;i<n;i++)o[i]=Math.min(1,Math.max(-1,a[i]));return o}`,
    'f32 abs via cond':    `export let f=(n)=>{let a=new Float32Array(n);let o=new Float32Array(n);for(let i=0;i<n;i++){let v=a[i];o[i]=v<0?0-v:v}return o}`,
    'f32 sqrt':            `export let f=(n)=>{let a=new Float32Array(n);let o=new Float32Array(n);for(let i=0;i<n;i++)o[i]=Math.sqrt(a[i]);return o}`,
    'f32 Math.abs':        `export let f=(n)=>{let a=new Float32Array(n);let o=new Float32Array(n);for(let i=0;i<n;i++)o[i]=Math.abs(a[i]);return o}`,
    'f32 FMA a*b+c':       `export let f=(n)=>{let a=new Float32Array(n);let b=new Float32Array(n);let c=new Float32Array(n);let o=new Float32Array(n);for(let i=0;i<n;i++)o[i]=a[i]*b[i]+c[i];return o}`,
    'f32 Horner poly':     `export let f=(n,c0,c1,c2)=>{let a=new Float32Array(n);let o=new Float32Array(n);for(let i=0;i<n;i++){let x=a[i];o[i]=c0+x*(c1+x*c2)}return o}`,
    'f32 dot reduction':   `export let f=(n)=>{let a=new Float32Array(n);let b=new Float32Array(n);let s=0;for(let i=0;i<n;i++)s+=a[i]*b[i];return s}`,
    'f32 RMS reduction':   `export let f=(n)=>{let a=new Float32Array(n);let s=0;for(let i=0;i<n;i++)s+=a[i]*a[i];return s}`,
    'i32 bitwise & const': `export let f=(n)=>{let a=new Int32Array(n);let o=new Int32Array(n);for(let i=0;i<n;i++)o[i]=(a[i]&255)>>1;return o}`,
    'i32 add arrays':      `export let f=(n)=>{let a=new Int32Array(n);let b=new Int32Array(n);let o=new Int32Array(n);for(let i=0;i<n;i++)o[i]=a[i]+b[i];return o}`,
    'i32 mask by param':   `export let f=(n,m)=>{let a=new Int32Array(n);let o=new Int32Array(n);for(let i=0;i<n;i++)o[i]=a[i]&m;return o}`,
    'f32 scale by 1/param':`export let f=(n,k)=>{let a=new Float32Array(n);let o=new Float32Array(n);for(let i=0;i<n;i++)o[i]=a[i]*(1/k);return o}`,
    'f32 FIR stencil':     `export let f=(n,b0,b1)=>{let x=new Float32Array(n);let o=new Float32Array(n);for(let i=1;i<n;i++)o[i]=b0*x[i]+b1*x[i-1];return o}`,
    'f32 sum (widening)':  `export let f=(n)=>{let a=new Float32Array(n);let s=0;for(let i=0;i<n;i++)s+=a[i];return s}`,
    'u8 normalize':        `export let f=(n)=>{let a=new Uint8Array(n);let o=new Float32Array(n);for(let i=0;i<n;i++)o[i]=a[i]*0.5;return o}`,
    'i16 normalize':       `export let f=(n)=>{let a=new Int16Array(n);let o=new Float32Array(n);for(let i=0;i<n;i++)o[i]=a[i]*0.5;return o}`,
    'f64→f32 narrow':      `export let f=(n,k)=>{let a=new Float64Array(n);let o=new Float32Array(n);for(let i=0;i<n;i++)o[i]=a[i]*k;return o}`,
    'f32→i16 encode':      `export let f=(n)=>{let a=new Float32Array(n);let o=new Int16Array(n);for(let i=0;i<n;i++)o[i]=a[i]*32767;return o}`,
    'f32→i8 narrow':       `export let f=(n)=>{let a=new Float32Array(n);let o=new Int8Array(n);for(let i=0;i<n;i++)o[i]=a[i]*127;return o}`,
    'f64 still vectorizes':`export let f=(n,k)=>{let a=new Float64Array(n);let o=new Float64Array(n);for(let i=0;i<n;i++)o[i]=a[i]*k;return o}`,
  }
  for (const [name, src] of Object.entries(cases)) {
    const w = wat(src, SPEED)
    // Fail WITH the emitted body — the f32→i16 row failed on CI-linux only
    // (2026-07-26; local green on every leg/platform/node): the next red run
    // must carry its own WAT evidence instead of a bare boolean.
    ok(hasV128(w), `${name} vectorizes${hasV128(w) ? '' : ` — emitted (no v128):\n${w.split('\n  (func ').find(c => /^\$f\b/.test(c))?.slice(0, 1200)}`}`)
  }
})

test('SIMD narrowing - encode/downsample bit-identical to scalar (incl. clipping)', () => {
  // f32→i16 encode must WRAP exactly like scalar Int16Array store, even past ±1
  // (the SIMD packs low bytes via shuffle, never saturates). Compare O3 SIMD to O2 scalar.
  const enc = `export let f = (n) => { let a = new Float32Array(n); for (let i=0;i<n;i++) a[i] = Math.sin(i)*1.5; let o = new Int16Array(n); for (let i=0;i<n;i++) o[i] = a[i]*32767; let s=0; for (let i=0;i<n;i++) s += o[i]; return s }`
  is(jz(enc, { optimize: 'speed' }).exports.f(64), jz(enc, { optimize: 2 }).exports.f(64))
  // f64→f32 downsample is a plain demote — bit-exact at any level.
  const ds = `export let f = (n) => { let a = new Float64Array(n); for (let i=0;i<n;i++) a[i] = i*0.1; let o = new Float32Array(n); for (let i=0;i<n;i++) o[i] = a[i]*0.5; let s=0; for (let i=0;i<n;i++) s += o[i]; return s }`
  is(jz(ds, { optimize: 'speed' }).exports.f(40), jz(ds, { optimize: 2 }).exports.f(40))
})

test('SIMD narrowing - f64→i32 retains the scalar word conversion', () => {
  const src = `export let f = (n) => {
    let a = new Float64Array(n); for (let i=0;i<n;i++) a[i] = Math.sin(i*1.3)*1e6 + (i-32)*0.5
    let o = new Int32Array(n); for (let i=0;i<n;i++) o[i] = (a[i]*0.5 + 1000.0) | 0
    let s = 0; for (let i=0;i<n;i++) s = (s + o[i]) | 0; return s
  }`
  is(jz(src, { optimize: 'speed' }).exports.f(64), jz(src, { optimize: 'speed', noSimd: true }).exports.f(64), 'in-range bit-exact')
  for (const opt of [SPEED, SIMD_OPT]) {
    const w = wat(src, opt)
    ok(hasV128(w), 'the arithmetic remains vectorized')
    is(unguardedSaturations(w), 0, 'unbounded word conversion saturates only where every lane lies inside a word')
  }
})

test('SIMD narrowing - integer stores retain wrapping, infinities and scalar tails', () => {
  for (const input of ['Float64Array', 'Float32Array']) for (const output of ['Int32Array', 'Int16Array', 'Uint8Array'])
    for (const cast of ['', '| 0']) {
      const src = `export function f(n) {
        const values = new ${input}([2147483648, -2147483649, 4294967296, 1e30, Infinity, -Infinity, NaN, 255.75, -255.75])
        const out = new ${output}(n)
        for (let i = 0; i < n; i++) out[i] = values[i] ${cast}
        let s = 0; for (let i = 0; i < n; i++) s += out[i]
        return s
      }`
      const scalar = jz(src, { optimize: 'speed', noSimd: true }).exports.f
      const vector = jz(src, { optimize: 'speed' }).exports.f
      for (const n of [0, 1, 2, 3, 4, 5, 8, 9, 0, 9])
        is(vector(n), scalar(n), `${input} → ${output} ${cast}, n=${n}`)
    }
})

// SIMD Float32Array (f32x4 — 4 elements per vector)

test('SIMD f32x4 - map multiply', () => {
  is(run(`export let main = () => {
    let buf = new Float32Array(8)
    buf[0]=1; buf[1]=2; buf[2]=3; buf[3]=4; buf[4]=5; buf[5]=6; buf[6]=7; buf[7]=8
    let r = buf.map(x => x * 2)
    return r[0]+r[1]+r[2]+r[3]+r[4]+r[5]+r[6]+r[7]
  }`).main(), 72) // 2+4+6+8+10+12+14+16
})

test('SIMD f32x4 - map with remainder', () => {
  is(run(`export let main = () => {
    let buf = new Float32Array(6)
    buf[0]=1; buf[1]=2; buf[2]=3; buf[3]=4; buf[4]=5; buf[5]=6
    let r = buf.map(x => x + 10)
    return r[0]+r[1]+r[2]+r[3]+r[4]+r[5]
  }`).main(), 81) // 11+12+13+14+15+16
})

// f32 arithmetic loops: jz computes Float32Array math in f64 (promote→f64 op→ demote).
// A pure copy has no arithmetic; promote(load)+demote round-trips losslessly →
// vectorizes always.

test('SIMD Float32 storage - contiguous scale retains f64 arithmetic at both tiers', () => {
  const src = `export let s = (n, k) => { let a = new Float32Array(n); let o = new Float32Array(n); for (let i = 0; i < n; i++) o[i] = a[i] * k; return o }`
  for (const opts of [SPEED, SIMD_OPT]) {
    const w = wat(src, opts)
    ok(/f64x2\.mul/.test(w) && /f32x4\.demote_f64x2_zero/.test(w), 'multiply in f64, round at the store')
    ok(!/f32x4\.mul/.test(w), 'no intermediate f32 rounding')
  }
})

test('SIMD f32x4 - pure copy vectorizes bit-exactly without relaxedFloat', () => {
  const src = `export let c = (n) => { let a = new Float32Array(n); let o = new Float32Array(n); for (let i = 0; i < n; i++) o[i] = a[i]; return o }`
  ok(hasV128(wat(src, SIMD_OPT)), 'f32 copy lifts to v128 (promote/demote round-trip is lossless)')
})

test('SIMD f32x4 - a fill with a word splats the float the store writes', () => {
  // `a[i] = v`, v an int32 the loop leaves alone: the scalar store writes the word made a float,
  // demoted. The lane peeled the demotion as it does a copy's and splat the f64 as it stood, a
  // module no engine takes (`f32x4.splat[0] expected type f32`): at the default level, in 1.0.4.
  const H = `const a = new Float32Array(32)
    let k = 3
    export let set = (y) => { k = y | 0 }
    export let sum = () => { let t = 0; for (let i = 0; i < 32; i++) t += a[i] * (i + 1); return t }
    `
  const fills = {
    'a word': 'const v = (n | 0) & 255; for (let i = 0; i < n; i++) a[i] = v',
    'a negated word': 'const v = n | 0; for (let i = 0; i < n; i++) a[i] = -v',
    'an unsigned word': 'const v = n >>> 1; for (let i = 0; i < n; i++) a[i] = v',
    'a module word': 'for (let i = 0; i < n; i++) a[i] = k',
    'the array\'s length': 'for (let i = 0; i < n; i++) a[i] = a.length',
    // (past 2^24 a word is no f32: the one rounding is the store's)
    'a word past f32\'s integers': 'const v = ((n | 0) + 16777217) | 0; for (let i = 0; i < n; i++) a[i] = v',
  }
  for (const [label, body] of Object.entries(fills)) {
    const src = H + `export let put = (n) => { ${body} }`
    for (const optimize of levels(0, 2, 'speed', 'size')) {
      const m = jz(src, { optimize }).exports, js = oracle(src)
      for (const [n, y] of [[7, 3], [32, -2], [0, 7], [19, 16777217], [31, 0]]) { m.set(y); js.set(y); m.put(n); js.put(n); is(m.sum(), js.sum(), `${label}: put(${n}) with ${y} at ${optimize}`) }
    }
    if (belowOpt(2) || onKernel()) continue
    ok(/f32x4\.splat/.test(funcWat(wat(src, { optimize: 2 }), 'put')), `${label}: the fill is lanes at the default level`)
  }
})

test('SIMD f32x4 - conditional (ternary/select) vectorizes + correct', () => {
  // `v < 0 ? a : b` lowers to a `select` (cheap arms) or `if`; both lift to
  // v128.bitselect. The f64 comparison maps to f32x4 (operands are exact promotions).
  const src = `export let f = (n) => { let a = new Float32Array(n); let o = new Float32Array(n); for (let i = 0; i < n; i++) { let v = a[i]; o[i] = v < 0 ? v * 0.5 : v * 0.25 } return o }`
  ok(/v128\.bitselect/.test(wat(src, SPEED)), 'f32 conditional → bitselect at speed')
  is(jz(`export let m = () => {
    let a = new Float32Array(4); a[0]=-2; a[1]=4; a[2]=-8; a[3]=16
    let o = new Float32Array(4); for (let i=0;i<4;i++){ let v=a[i]; o[i]= v<0 ? v*0.5 : v*0.25 }
    return o[0]*1000 + o[1]*100 + o[2]*10 + o[3]
  }`, { optimize: 'speed' }).exports.m(), (-1)*1000 + 1*100 + (-4)*10 + 4) // -1,1,-4,4
})

test('SIMD numeric arms preserve present values and normalize actual missing values', () => {
  for (const input of ['new Float64Array([-0, 0, -2, 3, NaN, Infinity, -Infinity])',
    'new Float32Array([-0, 0, -2, 3, NaN, Infinity, -Infinity])',
    '[, -0, undefined, NaN, -2, 3, Infinity]']) {
    const src = `export function map(n, choose) {
      const a = ${input}; a[2] = a[0]
      const out = new Float64Array(n)
      for (let i = 0; i < n; i++) {
        const first = a[i], v = first
        out[i] = choose ? (v > 0 ? v : 0) : v
      }
      return out
    }`
    const expected = oracle(src).map
    for (const level of levels(0, 1, 2, 3, 'size')) {
      const actual = jz(src, { optimize: { level } }).exports.map
      for (const [n, choose] of [[0, 0], [0, 1], [1, 0], [2, 1], [7, 0], [7, 0], [9, 0], [9, 1], [3, 0], [7, 0]]) {
        const got = actual(n, choose), want = expected(n, choose)
        is(got.length, want.length, `O${level}: length ${n}, arm ${choose}`)
        for (let i = 0; i < n; i++) ok(Object.is(got[i], want[i]), `O${level}: ${input}, ${n}/${choose}, lane ${i}`)
      }
    }
  }
})

test('SIMD f64x2 - general conditional select vectorizes (bit-exact)', () => {
  // relu `v>0?v:0` — a general value-select, lifts to bitselect with no precision
  // change (f64 lane needs no relaxedFloat).
  const src = `export let f = (n) => { let a = new Float64Array(n); let o = new Float64Array(n); for (let i = 0; i < n; i++) { let v = a[i]; o[i] = v > 0 ? v : 0 } return o }`
  ok(hasV128(wat(src, SIMD_OPT)), 'f64 relu conditional vectorizes (no relaxedFloat needed)')
})

test('SIMD f32x4 - scaled result correct at speed', () => {
  is(jz(`export let m = () => {
    let a = new Float32Array(8)
    for (let i = 0; i < 8; i++) a[i] = i + 1
    let o = new Float32Array(8)
    for (let i = 0; i < 8; i++) o[i] = a[i] * 2
    let s = 0; for (let i = 0; i < 8; i++) s += o[i]
    return s
  }`, { optimize: 'speed' }).exports.m(), 72) // 2*(1+2+…+8)
})

test('SIMD - int→f32 widening map (Int16Array → Float32Array normalize)', () => {
  // `o[i] = i16[i] * k` — decode/normalize. Widen: load 4 i16, extend to i32x4,
  // f32x4.convert, f32x4.mul. i8/i16/u8 are exact in f32 → bit-identical to scalar.
  const src = `export let f = (n) => { let s = new Int16Array(n); let o = new Float32Array(n); for (let i = 0; i < n; i++) o[i] = s[i] * 0.5; return o }`
  const w = wat(src, SPEED)
  ok(/f32x4\.convert_i32x4_s/.test(w) && !/f64x2/.test(w), 'i16→f32 widening chain, four lanes')
  // correctness: i16 values exact in f32, *0.5 exact → identical to scalar
  is(jz(`export let m = () => {
    let s = new Int16Array(8); for (let i=0;i<8;i++) s[i] = (i-4) * 1000
    let o = new Float32Array(8); for (let i=0;i<8;i++) o[i] = s[i] * 0.5
    let t = 0; for (let i=0;i<8;i++) t += o[i]
    return t
  }`, { optimize: 'speed' }).exports.m(), -2000) // sum((i-4)*1000*0.5), i=0..7 = -2000
})

test('SIMD - f32 reduction widens to f64x2 accumulate, bit-identical', () => {
  // `s += f32arr[i]` accumulates in f64; vectorize as f64x2 over promote_low_f32x4
  // (2 f32 per chunk). Single-accumulator (half-width loads don't fit multi-acc).
  const src = `export let f = (n) => { let a = new Float32Array(n); let s = 0; for (let i = 0; i < n; i++) s += a[i]; return s }`
  ok(/f64x2\.add/.test(wat(src, SPEED)) && /promote_low_f32x4/.test(wat(src, SPEED)), 'f32 sum → f64x2 widening reduction')
  // sum 1..16 over a Float32Array == 136, exact in f64 accumulation
  is(jz(`export let m = () => { let a = new Float32Array(16); for (let i=0;i<16;i++) a[i]=i+1; let s=0; for (let i=0;i<16;i++) s+=a[i]; return s }`, { optimize: 'speed' }).exports.m(), 136)
})

// A lag or a tap (`a[i] * b[i + 3]`, an autocorrelation `x[i] * x[i + k]`): a
// constant offset rides the load's memarg, `offset=12`, and a counter bounded by a
// length less the lag reads every element present, so the sum is a lane reduction.
test('SIMD - a reduction over elements at an offset from the counter', () => {
  const src = `const x = new Float32Array(64), h = new Float32Array(64)
    for (let i = 0; i < 64; i++) { x[i] = Math.sin(i * 0.3); h[i] = Math.cos(i * 0.7) }
    export let tap = (n) => { let s = 0; for (let i = 0; i < n; i++) s += x[i] * h[i + 3]; return s }
    function lag (v, k) { let n = v.length, s = 0; for (let i = 0; i + k < n; i++) s += v[i] * v[i + k]; return s }
    export let ac = (k, from) => lag(x.subarray(from, from + 40), k)`
  ok(/f64x2\.add/.test(funcWat(wat(src, { optimize: { level: 2, relaxedFloat: true } }), 'tap')), 'the tap sum runs in lanes')
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize }).exports
    for (const n of [0, 1, 7, 60]) almost(m.tap(n), js.tap(n), 1e-12, `tap(${n}) at ${optimize}`)
    for (const [k, from] of [[0, 0], [3, 5], [39, 2], [40, 0], [45, 1]]) almost(m.ac(k, from), js.ac(k, from), 1e-12, `ac(${k}, ${from}) at ${optimize}`)
  }
})

// A read one element back a trip (`x[i - k]`, an FIR's or an LPC predictor's signal under taps
// read forward) is one vector load of the pass's lowest address and its lanes reversed by one
// shuffle (superword.js), in a reduction and in a map; a term all of whose reads step back
// keeps its lanes as loaded, a reduction folding them in any order. A narrower integer read into
// an i32 lane (Int16Array or Int8Array taps) widens as the scalar load extends it, and a word an
// f64 local holds, taken from a converted read (`out[pb - k] - top`), is the words' wrapping
// subtraction. Every answer is Node's: taps 0 to 9 and 17, the reads starting at index 0 and
// ending at the last element, the words at ±2^31 and each width's extremes, every float term a
// multiple of 1/8 (a sum exact in any order).
const BACK_READS = `const X = new Int32Array(48), Y = new Int32Array(48), H = new Int32Array(24), G = new Int16Array(24), B = new Int8Array(24), U = new Uint8Array(48)
const F = new Float64Array(48), FH = new Float64Array(24), S = new Float32Array(48), SH = new Float32Array(24)
const WORDS = [-2147483648, 2147483647, -1, 0, 1, 40503, -65536, 1073741824]
export let fill = (seed) => {
  for (let q = 0; q < 48; q++) {
    X[q] = q % 5 === 0 ? WORDS[(q + seed) % 8] : Math.imul(q + seed, -1640531535) >> (q % 3) * 8
    U[q] = q % 7 === 0 ? 255 * (q & 1) : (q * 37 + seed) % 256
    F[q] = (q * 7 + seed) % 23 - 11 + (q % 4) * 0.25; S[q] = (q * 5 + seed) % 19 - 9 + (q % 2) * 0.5
  }
  for (let k = 0; k < 24; k++) {
    H[k] = k % 6 === 0 ? WORDS[(k + seed) % 8] : (k * 2654435761 + seed) | 0
    G[k] = k % 4 === 0 ? (k & 4 ? 32767 : -32768) : (k * 7919 + seed) % 65536 - 32768
    B[k] = k % 3 === 0 ? (k & 1 ? 127 : -128) : (k * 31 + seed) % 256 - 128
    FH[k] = (k * 3 + seed) % 9 - 4 + (k % 2) * 0.5; SH[k] = (k + seed) % 7 - 3
  }
}
// the integer FIR: taps forward, signal back
export let fir = (i, m) => { let s = 0; for (let k = 0; k < m; k++) s = s + Math.imul(H[k], X[i - k]) | 0; return s }
// narrow taps, Int16Array and Int8Array
export let firg = (i, m) => { let s = 0; for (let k = 0; k < m; k++) s = s + Math.imul(G[k], X[i - k]) | 0; return s }
export let firb = (i, m) => { let s = 0; for (let k = 0; k < m; k++) s = s + Math.imul(B[k], X[i - k]) | 0; return s }
// the LPC predictor: a word taken from every read, out[pb - k] - top
export let lpc = (i, m) => { let t = 0; for (let j = m; j <= i; j++) { let s = 0, pb = j - 1; const top = X[j - m]; for (let k = 0; k < m; k++) s = s + Math.imul(G[k], X[pb - k] - top) | 0; t = t + s | 0 } return t }
// bytes back by bytes forward, and a plain sum back
export let bytes = (i, m) => { let s = 0; for (let k = 0; k < m; k++) s = s + U[k] * U[i - k] | 0; return s }
export let sumu = (i, m) => { let s = 0; for (let k = 0; k < m; k++) s = s + U[i - k] | 0; return s }
export let sumw = (i, m) => { let s = 0; for (let k = 0; k < m; k++) s = s + X[i - k] | 0; return s }
// an extreme back
export let most = (i, m) => { let r = -2147483648; for (let k = 0; k < m; k++) if (X[i - k] > r) r = X[i - k]; return r }
// floats: every term a multiple of 1/8, so any order sums exactly
export let ff = (i, m) => { let s = 0; for (let k = 0; k < m; k++) s += FH[k] * F[i - k]; return s }
export let fs = (i, m) => { let s = 0; for (let k = 0; k < m; k++) s += SH[k] * S[i - k]; return s }
// a map back, into another array and in place
const hash = (a, n) => { let h = 0; for (let q = 0; q < n; q++) h = Math.imul(h, 31) + a[q] | 0; return h }
export let rev = (i, m) => { const n = i + 1; for (let k = 0; k < n; k++) Y[k] = X[n - 1 - k] ^ m; return hash(Y, n) }
export let mirror = (i, m) => { const n = i + 1; for (let k = 0; k < n; k++) X[k] = X[n - 1 - k] ^ m; return hash(X, 48) }
export let revf = (i, m) => { const n = i + 1; for (let k = 0; k < n; k++) F[k] = F[n - 1 - k] * 2 + m; let h = 0; for (let q = 0; q < 48; q++) h = h * 3 + F[q] | 0; return h }`
test('SIMD - a read stepping back a trip is one load, its lanes reversed', () => {
  const js = oracle(BACK_READS)
  const at = (taps) => [...new Set([Math.max(taps - 1, 0), taps, taps + 3, 23, 47])]
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(BACK_READS, { optimize }).exports
    for (const f of ['fir', 'firg', 'firb', 'lpc', 'bytes', 'sumu', 'sumw', 'most', 'ff', 'fs', 'rev', 'mirror', 'revf'])
      for (const taps of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 17]) for (const i of at(taps)) for (const seed of [0, 3]) {
        m.fill(seed); js.fill(seed)
        is(m[f](i, taps), js[f](i, taps), `${f}(${i}, ${taps}) seed ${seed} at ${optimize}`)
      }
  }
  if (onKernel()) return
  const w = wat(BACK_READS, { optimize: 'speed' }), has = (f, op) => funcWat(w, f).includes(op)
  for (const f of ['fir', 'firg', 'firb', 'bytes', 'lpc', 'rev', 'mirror', 'revf', 'ff'])
    ok(has(f, 'i8x16.shuffle'), `${f}: the lanes of the read back are reversed`)
  ok(has('fir', 'i32x4.mul') && !/load\d+_lane|replace_lane/.test(funcWat(w, 'fir')), 'fir: one load a pass, no lane packed by hand')
  ok(has('firg', 'v128.load16x4_s'), 'firg: Int16Array taps widen as they load')
  ok(has('firb', 'i32x4.extend_low_i16x8_s'), 'firb: Int8Array taps widen by their sign')
  ok(has('lpc', 'i32x4.sub') && has('lpc', 'v128.load16x4_s'), 'lpc: the word taken from each read is a lane subtraction')
  for (const f of ['sumw', 'sumu']) ok(has(f, 'v128.load') && !has(f, 'i8x16.shuffle'), `${f}: a sum of reads all back folds its lanes as loaded`)
})

// A float sum whose term reads at an index the data gives (`val[k] * x[col[k]]`, a sparse row's
// dot product) runs in lanes where a float sum may add in another order: each gathered element
// loads into its lane, the rest of the term lifts as it does (superword.js). A read whose
// index may miss is the emitter's checked read: a pass tests every lane's index before it adds,
// and where one misses, the loop as written runs from that pass's first trip (`checked`).
test('SIMD - a float sum of reads at an index the data gives runs in lanes', () => {
  // (the row bounds and the columns lie in their arrays: every read is proved)
  const proved = `const dot = (ptr, col, val, x, y, rows) => { for (let r = 0; r < rows; r++) { let s = 0; const end = ptr[r + 1]; for (let k = ptr[r]; k < end; k++) s += val[k] * x[col[k]]; y[r] = s } }
    export let run = (n) => { const rows = 9, ptr = new Int32Array(rows + 1), col = new Int32Array(256), val = new Float64Array(256), x = new Float64Array(16), y = new Float64Array(rows)
      for (let r = 0; r <= rows; r++) ptr[r] = (r * n) & 255
      for (let k = 0; k < 256; k++) { col[k] = (k * 7) & 15; val[k] = (k % 9) - 4 + 0.25 } for (let i = 0; i < 16; i++) x[i] = i * 0.5 - 3
      dot(ptr, col, val, x, y, rows); let t = 0; for (let r = 0; r < rows; r++) t = t * 1.5 + y[r]; return t }`
  // (x shorter than a column the caller writes: a row that reads past it sums to NaN; the rows count from bit 0)
  const checked = `const dot = (ptr, col, val, x, y, rows) => { for (let r = 0; r < rows; r++) { let s = 0; const end = ptr[r + 1]; for (let k = ptr[r]; k < end; k++) s += val[k] * x[col[k]]; y[r] = s } }
    export let run = (n, m, miss) => { const rows = 7, ptr = new Int32Array(rows + 1), col = new Int32Array(n), val = new Float64Array(n), x = new Float64Array(m), y = new Float64Array(rows)
      for (let r = 0; r <= rows; r++) ptr[r] = (r * n / rows) | 0
      for (let k = 0; k < n; k++) { col[k] = (k * 7) % m; val[k] = (k % 9) - 4 + 0.25 } for (let i = 0; i < m; i++) x[i] = i * 0.5 - 3
      if (miss >= 0 && miss < n) col[miss] = m + (miss & 3) * 1000
      if (miss < 0 && -miss < n) col[-miss] = -5
      dot(ptr, col, val, x, y, rows); let t = 0, nans = 0; for (let r = 0; r < rows; r++) { if (y[r] !== y[r]) nans += 1 << r; else t = t * 1.5 + y[r] } return t + nans * 1e6 }`
  // (a Float32Array's elements under a sum of doubles, three apart and where the data says: a lane
  // is an element wide, the pair promoted; every term is a multiple of 1/16, so the order shows nothing)
  const wide = `export let run = (n) => { const a = new Float32Array(64), col = new Int32Array(64)
      for (let i = 0; i < 64; i++) { a[i] = (i % 11) * 0.25 - 1; col[i] = (i * 5) & 63 }
      let s = 0, t = 0
      for (let j = 0; j < 21; j++) s += a[j * 3] * a[n & 63]
      for (let k = 0; k < 63; k++) t += a[col[k] & 63] * n
      return s * 4 + t }`
  const want = [oracle(proved).run, oracle(checked).run, oracle(wide).run]
  for (const optimize of new Set([...levels(0, 2, 3), 'speed', ...levels({ level: 'speed', relaxedFloat: false })])) {
    const [p, c, w] = [proved, checked, wide].map(src => jz(src, { optimize }).exports.run)
    for (let n = 0; n <= 21; n++) is(p(n), want[0](n), `proved, run(${n}) at ${JSON.stringify(optimize)}`)
    for (let n = 0; n <= 21; n++) is(w(n), want[2](n), `a Float32Array's, run(${n}) at ${JSON.stringify(optimize)}`)
    for (const n of [0, 5, 16, 17, 40, 100]) for (const m of [1, 3, 16]) for (const miss of [-3, -20, 0, 1, 7, 8, 9, 15, 30, 99, 1000])
      is(c(n, m, miss), want[1](n, m, miss), `checked, run(${n}, ${m}, ${miss}) at ${JSON.stringify(optimize)}`)
  }
  if (onKernel()) return
  // (two sums, of the products' lanes: a sum of products in the loop's order may take its products in lanes, not its adds)
  const summed = (src, optimize) => /\(local\.(?:set|tee) (\$\S+)\s*\(f64x2\.add\s*\(local\.get \1\)/.test(compile(src, { optimize, wat: true }))
  for (const [name, src] of [['proved', proved], ['checked', checked]]) {
    ok(summed(src, 'speed'), `${name}: the gathered elements add up in lanes at speed`)
    ok(!summed(src, { level: 'speed', relaxedFloat: false }), `${name}: not where a float result is JavaScript's`)
    ok(!summed(src, 2), `${name}: not at the default level`)
  }
  ok(summed(wide, 'speed'), `a Float32Array's elements add up in lanes at speed`)
})

// ECMAScript ToInt32 has no SIMD-lane form (WASM SIMD's only float→int lanes —
// i32x4.trunc_sat_f32x4_*/f64x2_*_zero — SATURATE out-of-range magnitudes,
// they don't wrap mod 2^32 like ToInt32), so a Float32Array/Float64Array
// `.map(x => x & c)` (& | ^ << >> >>>) converts each element by the operator's
// own ToInt32 (src/ir/numeric.js toI32): `x & 1` of 1.5 is 1, of NaN 0.
// Differential against the host's own Float32Array/Float64Array (the
// authoritative oracle for TypedArray.prototype.map + ToInt32) at O0/O2/O3,
// element-by-element (not summed, so a compensating-error pair can't hide).
const BW_VALUES = [
  1.5, -2.5, 3, 4, 0, -0, -7, NaN, 0.4, 0.9999999,
  2147483647, 2147483648, -2147483648, -2147483649, // INT32 boundary ±1
  4294967296, 3e9, -3e9, 1e15, -1e15, Infinity, -Infinity, // beyond UINT32, well within toI32's ±2^63 wrap range
]
const bwLit = v => Number.isNaN(v) ? 'NaN' : v === Infinity ? 'Infinity' : v === -Infinity ? '-Infinity'
  : Object.is(v, -0) ? '-0' : String(v)
const BW_JS_OPS = { '&': x => x & 1, '|': x => x | 1, '^': x => x ^ 1, '<<': x => x << 1, '>>': x => x >> 1, '>>>': x => x >>> 1 }

for (const Kind of ['Float64Array', 'Float32Array']) {
  for (const [jsOp, fn] of Object.entries(BW_JS_OPS)) {
    test(`typed map, bitwise - ${Kind} x ${jsOp} 1 matches native ToInt32 semantics, O0/O2/O3`, () => {
      const assigns = BW_VALUES.map((v, i) => `a[${i}]=${bwLit(v)}`).join('; ')
      const src = `export let main = () => { let a = new ${Kind}(${BW_VALUES.length}); ${assigns}; return a.map(x => x ${jsOp} 1) }`
      const want = Array.from(new globalThis[Kind](BW_VALUES).map(fn))
      for (const optimize of levels(0, 2, 3)) {
        const got = Array.from(jz(src, { optimize }).exports.main())
        for (let i = 0; i < BW_VALUES.length; i++)
          is(got[i], want[i], `${Kind} x${jsOp}1 O${optimize} elem[${i}] (src=${BW_VALUES[i]})`)
      }
    })
  }
}

// SIMD Int32Array (i32x4 — 4 elements per vector)

test('SIMD i32x4 - map multiply', () => {
  is(run(`export let main = () => {
    let buf = new Int32Array(8)
    buf[0]=1; buf[1]=2; buf[2]=3; buf[3]=4; buf[4]=5; buf[5]=6; buf[6]=7; buf[7]=8
    let r = buf.map(x => x * 3)
    return r[0]+r[1]+r[2]+r[3]+r[4]+r[5]+r[6]+r[7]
  }`).main(), 108)
})

test('SIMD i32x4 - map add', () => {
  is(run(`export let main = () => {
    let buf = new Int32Array(4)
    buf[0]=10; buf[1]=20; buf[2]=30; buf[3]=40
    let r = buf.map(x => x + 5)
    return r[0]+r[1]+r[2]+r[3]
  }`).main(), 120)
})

test('SIMD i32x4 - map bitwise', () => {
  is(run(`export let main = () => {
    let buf = new Int32Array(4)
    buf[0]=5; buf[1]=-6; buf[2]=255; buf[3]=-1
    let r = buf.map(x => x & 15)
    return r[0]+r[1]+r[2]+r[3]
  }`).main(), (5 & 15) + (-6 & 15) + (255 & 15) + (-1 & 15))
})

// A bitwise operator takes ToInt32 of its constant: `x & 1.5` is `x & 1`, and no
// fraction or infinity reaches an `i32.const`. Against the host's own
// TypedArray.prototype.map (the authoritative oracle) at O0/O2/O3, element by element.
const INT_BW_CONSTS = [1.5, -0, 33, 0.9, 2147483648.7, NaN, Infinity, -1.5]
const INT_BW_ELEMS = {
  Int32Array: [0, 1, -1, 5, -6, 255, -255, 2147483647, -2147483648, 1000000],
  Uint32Array: [0, 1, 5, 255, 2147483647, 2147483648, 4294967295, 3000000000],
  Int16Array: [0, 1, -1, 5, -6, 255, -255, 32767, -32768],
  Uint8Array: [0, 1, 5, 255, 128, 254],
}
const INT_BW_JS_OPS = { '&': (x, c) => x & c, '|': (x, c) => x | c, '^': (x, c) => x ^ c, '<<': (x, c) => x << c, '>>': (x, c) => x >> c, '>>>': (x, c) => x >>> c }

// Two typed maps in one module that differ only in their constant, or only in
// their operator, keep their own helpers.
test('SIMD map bitwise constant - sibling maps differing only in a constant or an operator keep their own helper', () => {
  const vals = [0, 1, -1, 5, -6, 255, -255]
  const map = (name, expr) => `export let ${name} = () => { let a = new Int32Array([${vals}]); return a.map(x => ${expr}) }`
  const src = [map('and15', 'x & 1.5'), map('and33', 'x & 33'), map('or15', 'x | 1.5'), map('and2', 'x & 2'), map('and3', 'x & 3'),
    // a negative-zero constant keeps its sign in the emitted WAT (String(-0) is '0')
    `export let negz = () => { let a = new Float64Array([1, -2]); return a.map(x => x * -0) }`].join('\n')
  const want = { and15: vals.map(x => x & 1.5), and33: vals.map(x => x & 33), or15: vals.map(x => x | 1.5), and2: vals.map(x => x & 2), and3: vals.map(x => x & 3), negz: [-0, 0] }
  for (const optimize of levels(0, 2, 3)) {
    const ex = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(Array.from(ex[name]()), want[name], `${name} O${optimize}`)
  }
})

// Every (operator, constant) map of one kind in one module: one compile per kind and level covers the grid.
for (const [Kind, vals] of Object.entries(INT_BW_ELEMS)) {
  test(`SIMD map bitwise constant - ${Kind} x {&,|,^,<<,>>,>>>} c matches native ToInt32/shift-mask for c in {1.5,-0,33,0.9,2147483648.7,NaN,Infinity,-1.5}, O0/O2/O3`, () => {
    const assigns = vals.map((v, i) => `a[${i}]=${v}`).join('; ')
    const ops = Object.entries(INT_BW_JS_OPS)
    const src = ops.flatMap(([jsOp], o) => INT_BW_CONSTS.map((c, k) =>
      `export let m${o}_${k} = () => { let a = new ${Kind}(${vals.length}); ${assigns}; return a.map(x => x ${jsOp} ${bwLit(c)}) }`)).join('\n')
    for (const optimize of levels(0, 2, 3)) {
      const ex = jz(src, { optimize }).exports
      ops.forEach(([jsOp, fn], o) => INT_BW_CONSTS.forEach((c, k) => {
        const want = Array.from(new globalThis[Kind](vals).map(x => fn(x, c)))
        const got = Array.from(ex[`m${o}_${k}`]())
        for (let i = 0; i < vals.length; i++)
          is(got[i], want[i], `${Kind} x${jsOp}${bwLit(c)} O${optimize} elem[${i}] (src=${vals[i]})`)
      }))
    }
  })
}

// Arithmetic (mul/add/sub) on an INTEGER element (Int32Array/Uint32Array) with
// a FRACTIONAL constant: JS computes `x OP c` in f64 (the loaded int32 value
// promoted to double) and applies ToInt32/ToUint32 only once, when STORING
// the result — `x * 1.5` on an Int32Array is NOT `x * 1` (x=3 → f64 4.5 →
// ToInt32 4, not 3). An integer constant (`x * 3`) needs no double: exact f64
// arithmetic and wrapping word arithmetic agree bit for bit (the lanes below).
test('typed map, arithmetic - Int32Array/Uint32Array fractional constant (x*1.5, x+0.5, x-1.5) matches native ToInt32/ToUint32-on-store, O0/O2/O3', () => {
  const ARITH_JS_OPS = { '*': (x, c) => x * c, '+': (x, c) => x + c, '-': (x, c) => x - c }
  const cases = [['*', 1.5], ['+', 0.5], ['-', 1.5]]
  for (const Kind of ['Int32Array', 'Uint32Array']) {
    const vals = INT_BW_ELEMS[Kind]
    const assigns = vals.map((v, i) => `a[${i}]=${v}`).join('; ')
    for (const [jsOp, c] of cases) {
      const src = `export let main = () => { let a = new ${Kind}(${vals.length}); ${assigns}; return a.map(x => x ${jsOp} ${c}) }`
      const want = Array.from(new globalThis[Kind](vals).map(x => ARITH_JS_OPS[jsOp](x, c)))
      for (const optimize of levels(0, 2, 3)) {
        const got = Array.from(jz(src, { optimize }).exports.main())
        for (let i = 0; i < vals.length; i++)
          is(got[i], want[i], `${Kind} x${jsOp}${c} O${optimize} elem[${i}] (src=${vals[i]})`)
      }
    }
  }
})

// The lanes a map takes at the default level are the lanes its loop takes (module/array/callback.js walks both).
const mapWat = (Kind, expr) => wat(`export let f = (n) => { let a = new ${Kind}(n); return a.map(x => ${expr}) }`, { optimize: 2 })

test('a typed map by a word operator takes a lane operation', () => {
  for (const Kind of ['Int32Array', 'Uint32Array'])
    for (const [expr, op] of [['x & 255', 'v128.and'], ['x * 3', 'i32x4.mul'], ['x + 3', 'i32x4.add'], ['-x', 'i32x4.sub']])
      ok(mapWat(Kind, expr).includes(op), `${Kind} ${expr}: ${op}`)
  for (const [jsOp, op] of [['<<', 'i32x4.shl'], ['>>', 'i32x4.shr_s'], ['>>>', 'i32x4.shr_u']])
    for (const by of [1, 33]) ok(mapWat('Int32Array', `x ${jsOp} ${by}`).includes(op), `Int32Array x ${jsOp} ${by}: ${op}`)
  ok(mapWat('Int32Array', 'Math.abs(x)').includes('i32x4.abs'), 'Int32Array Math.abs(x): i32x4.abs')
  // an unsigned word is its own magnitude
  ok(!mapWat('Uint32Array', 'Math.abs(x)').includes('i32x4.abs'), 'Uint32Array Math.abs(x): the word itself')
})

// A word's magnitude and its negation are words, -2^31 its own (ToInt32 of 2^31).
test('a word\'s magnitude and negation, however spelled, are taken in its lanes', () => {
  const V = [0, 1, -1, 5, -6, 255, 32767, -32768, 2147483647, -2147483647, -2147483648, 1e9, -1e9]
  const FORMS = { 'Math.abs(x)': 'i32x4.abs', 'x < 0 ? -x : x': 'i32x4.abs', 'x >= 0 ? x : 0 - x': 'i32x4.abs', '-x': 'i32x4.sub', 'Math.abs(x) - 7': 'i32x4.abs', '-Math.abs(x)': 'i32x4.abs',
    'Math.abs(x) >> 1': null, 'Math.abs(x) % 7': null, 'Math.abs(x - 1)': null, 'Math.abs(x) * 0.5': null, 'x > 0 ? -x : x': null, 'Math.abs(x) >>> 0': null, 'Math.abs(x & 255)': null }
  for (const Kind of ['Int32Array', 'Uint32Array', 'Int16Array']) for (const To of ['Int32Array', 'Uint32Array', 'Float64Array']) {
    const forms = Object.keys(FORMS), src = `const u = ${Kind}.from([${V}])\n` + forms.map((e, k) =>
      `export let f${k} = () => { const o = new ${To}(${V.length}); for (let i = 0; i < ${V.length}; i++) { const x = u[i]; o[i] = ${e} } return o }`).join('\n')
    const want = oracle(src)
    for (const optimize of levels(0, 2, 3, 'speed')) {
      const got = jz(src, { optimize }).exports
      forms.forEach((e, k) => is([...got[`f${k}`]()], [...want[`f${k}`]()], `${To} of ${e} over ${Kind} at ${optimize}`))
    }
  }
  for (const [e, op] of Object.entries(FORMS)) if (op)
    ok(wat(`const u = Int32Array.from({ length: 64 }, (_, i) => i * 7 - 300), o = new Int32Array(64)\nexport let f = () => { for (let i = 0; i < 64; i++) { const x = u[i]; o[i] = ${e} } }`, { optimize: 2 }).includes(op), `${e}: ${op}`)
})

test('a typed map by a fraction computes in doubles, not in words', () => {
  // (the words `x + 1.5` would leave, in a lane of words: 1 for the 1.5, a wrap past 2^31 - 1 where the double keeps the half)
  const V = '0, 1, -1, -2, -3, 7, 2147483647, -2147483648, 1431655765, -1431655766, 65536, -65537'
  for (const [expr, op] of [['x * 1.5', 'f64x2.mul'], ['x + 1.5', 'f64x2.add'], ['x - 0.5', 'f64x2.sub']]) {
    const src = `const u = Int32Array.from([${V}])\nexport let f = () => u.map(x => ${expr})`
    ok(mapWat('Int32Array', expr).includes(op), `Int32Array ${expr}: ${op}`)
    for (const optimize of [0, 2, 'speed']) is([...jz(src, { optimize }).exports.f()], [...oracle(src).f()], `${expr} at ${optimize}`)
  }
})

test('a map of floats takes a lane operation of its own width', () => {
  for (const [Kind, lane] of [['Float32Array', 'f32x4'], ['Float64Array', 'f64x2']])
    for (const [expr, op] of [['x * 3', 'mul'], ['x + 1.5', 'add'], ['x / 3', 'div'], ['Math.sqrt(x)', 'sqrt'], ['Math.ceil(x)', 'ceil'], ['Math.floor(x)', 'floor'], ['Math.abs(x)', 'abs']])
      ok(mapWat(Kind, expr).includes(`${lane}.${op}`), `${Kind} ${expr}: ${lane}.${op}`)
})

// An operator is asked of the element's Number, whatever the element's words have
// an instruction for: a quotient or a root of integers is a double, truncated once
// by the store, and an unsigned word's magnitude is the word.
const DIV_CONSTS = [3, 4, -1, 0, 7, -7, 1.5] // non-exact, pow2, overflow-trap risk, div-by-zero-trap risk, ..., fractional
for (const Kind of ['Int32Array', 'Uint32Array']) {
  test(`typed map, quotient - ${Kind} x/c for c in {3,4,-1,0,7,-7,1.5} matches native TypedArray.map, O0/O2/O3`, () => {
    const vals = INT_BW_ELEMS[Kind]
    const assigns = vals.map((v, i) => `a[${i}]=${v}`).join('; ')
    for (const c of DIV_CONSTS) {
      const src = `export let main = () => { let a = new ${Kind}(${vals.length}); ${assigns}; return a.map(x => x / ${c}) }`
      const want = Array.from(new globalThis[Kind](vals).map(x => x / c))
      for (const optimize of levels(0, 2, 3)) {
        const got = Array.from(jz(src, { optimize }).exports.main())
        for (let i = 0; i < vals.length; i++)
          is(got[i], want[i], `${Kind} x/${c} O${optimize} elem[${i}] (src=${vals[i]})`)
      }
    }
  })
}

for (const method of ['sqrt', 'ceil', 'floor']) {
  for (const Kind of ['Int32Array', 'Uint32Array']) {
    test(`typed map, Math.${method} - ${Kind} matches native TypedArray.map, O0/O2/O3`, () => {
      const vals = INT_BW_ELEMS[Kind]
      const assigns = vals.map((v, i) => `a[${i}]=${v}`).join('; ')
      const src = `export let main = () => { let a = new ${Kind}(${vals.length}); ${assigns}; return a.map(x => Math.${method}(x)) }`
      const want = Array.from(new globalThis[Kind](vals).map(x => Math[method](x)))
      for (const optimize of levels(0, 2, 3)) {
        const got = Array.from(jz(src, { optimize }).exports.main())
        for (let i = 0; i < vals.length; i++)
          is(got[i], want[i], `${Kind} Math.${method} O${optimize} elem[${i}] (src=${vals[i]})`)
      }
    })
  }
}

test('typed map, Math.abs - Uint32Array elements past 2^31 are their own magnitude, O0/O2/O3', () => {
  const vals = [0, 1, 5, 255, 2147483647, 2147483648, 3000000000, 4294967295]
  const assigns = vals.map((v, i) => `a[${i}]=${v}`).join('; ')
  const src = `export let main = () => { let a = new Uint32Array(${vals.length}); ${assigns}; return a.map(x => Math.abs(x)) }`
  const want = Array.from(new Uint32Array(vals).map(x => Math.abs(x)))
  for (const optimize of levels(0, 2, 3)) {
    const got = Array.from(jz(src, { optimize }).exports.main())
    for (let i = 0; i < vals.length; i++)
      is(got[i], want[i], `Uint32Array Math.abs O${optimize} elem[${i}] (src=${vals[i]})`)
  }
})

test('typed map, Math.abs - Int32Array, -2^31 among its elements, O0/O2/O3', () => {
  const vals = INT_BW_ELEMS.Int32Array
  const assigns = vals.map((v, i) => `a[${i}]=${v}`).join('; ')
  const src = `export let main = () => { let a = new Int32Array(${vals.length}); ${assigns}; return a.map(x => Math.abs(x)) }`
  const want = Array.from(new Int32Array(vals).map(x => Math.abs(x)))
  for (const optimize of levels(0, 2, 3)) {
    const got = Array.from(jz(src, { optimize }).exports.main())
    for (let i = 0; i < vals.length; i++)
      is(got[i], want[i], `Int32Array Math.abs O${optimize} elem[${i}] (src=${vals[i]})`)
  }
})

// No input load: the IV becomes an i32x4 ramp [i, i+1, i+2, i+3]. SIMD result is
// checked bit-for-bit against the scalar (NOVEC) oracle.

test('SIMD ramp-map - u8 bytebeat-shaped store (16-wide pack)', () => {
  const src = `export let main = () => {
    const out = new Uint8Array(1024)
    for (let i = 0; i < 1024; i++) out[i] = (i * 5 & i >> 3 | i * 3) & 255
    let h = 0
    for (let i = 0; i < 1024; i++) h = (h + out[i]) | 0
    return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  // sixteen passes a strip, their bytes in one v128.store. The value is masked to a byte, so the
  // products run in half words, whose low bytes are the words' own.
  const w = wat(src, SIMD_OPT)
  ok(/v128\.store/.test(w) && /i8x16\.shuffle/.test(w), 'sixteen bytes stored at once')
  ok(/i16x8\.mul/.test(w) && !/i32x4\.mul/.test(w), 'the products in half words')
})

test('SIMD ramp-map - u8 store of lane temps (an inlined sample function) packs 16-wide', () => {
  // The body sets lane temps before the store, the shape inlining `sample(t)` leaves
  // (bytebeat): each of the four offset ramps runs the whole body.
  const src = `const sample = (t) => {
    const v1 = (t * 5 & t >> 7) | (t * 3 & t >> 10)
    const v2 = t * (((t >> 12) | (t >> 8)) & (63 & (t >> 4)))
    return (v1 + v2) & 255
  }
  export let main = () => {
    const out = new Uint8Array(4099)
    for (let t = 0; t < 4099; t++) out[t] = sample(t)
    let h = 0
    for (let i = 0; i < 4099; i++) h = (h * 31 + out[i]) | 0
    return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  const w = wat(src, SIMD_OPT)
  ok(/v128\.store\b/.test(w) && /i8x16\.shuffle/.test(w), 'sixteen bytes stored at once')
  ok(!/i32x4\.extract_lane/.test(w), 'no 4-wide extract-and-store')
})

test('SIMD ramp-map - u8 store of an unmasked lane temp packs 16-wide by shuffles', () => {
  // A value not proven a byte (here up to 9·4096) keeps its low bytes by shuffles:
  // a saturating narrow would clamp it where store8 truncates.
  const src = `export let main = () => {
    const out = new Uint8Array(4096)
    for (let i = 0; i < 4096; i++) { const v = i * 9 + (i >> 3); out[i] = v }
    let h = 0
    for (let i = 0; i < 4096; i++) h = (h * 31 + out[i]) | 0
    return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  const w = wat(src, SIMD_OPT)
  ok(/v128\.store\b/.test(w), 'expected 16-wide packed v128.store')
  ok(!/narrow_i/.test(w) && (w.match(/i8x16\.shuffle/g) || []).length >= 3, 'expected 3-shuffle pack, no saturating narrow')
})

test('SIMD ramp-map - u8 narrowing is truncation-exact (values > 255)', () => {
  // i32.store8 keeps each lane's low byte; the i8x16.shuffle pack must truncate
  // identically (never saturate). Values reach 6993 here, well past a byte.
  const src = `export let main = () => {
    const out = new Uint8Array(1000)
    for (let i = 0; i < 1000; i++) out[i] = (i * 7) | 0
    let h = 0
    for (let i = 0; i < 1000; i++) h = (h + out[i]) | 0
    return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  ok(hasV128(wat(src, SIMD_OPT)), 'expected v128 ops')
})

test('SIMD ramp-map - i32 full-width store', () => {
  const src = `export let main = () => {
    const out = new Int32Array(512)
    for (let i = 0; i < 512; i++) out[i] = (i * i + (i << 1)) | 0
    let h = 0
    for (let i = 0; i < 512; i++) h = (h ^ out[i]) | 0
    return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  ok(hasV128(wat(src, SIMD_OPT)), 'expected v128 ops')
})

test('SIMD ramp-map - tail (length not a multiple of 4) stays correct', () => {
  const src = `export let main = () => {
    const out = new Uint8Array(1003)
    for (let i = 0; i < 1003; i++) out[i] = (i * 9) & 255
    let h = 0
    for (let i = 0; i < 1003; i++) h = (h + out[i]) | 0
    return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  ok(hasV128(wat(src, SIMD_OPT)), 'expected v128 ops')
})

// u8 loads feeding i32 arithmetic that overflows a byte — a byte lane can't (no
// i8x16.mul), a wider one does. Checked against the scalar
// (NOVEC) oracle.

test('SIMD widening byte-map - alpha blend (mul exceeds byte)', () => {
  const src = `export let main = () => {
    const a = new Uint8Array(2048), b = new Uint8Array(2048), out = new Uint8Array(2048)
    for (let i = 0; i < 2048; i++) { a[i] = (i * 7) & 255; b[i] = (i * 13) & 255 }
    for (let i = 0; i < 2048; i++) out[i] = (Math.imul(a[i], 160) + Math.imul(b[i], 95) + 127) >> 8
    let h = 0
    for (let i = 0; i < 2048; i++) h = (h + out[i]) | 0
    return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  const w = wat(src, SIMD_OPT)
  // sixteen passes a strip in half words (every intermediate fits u16, 255*160+255*95+127 =
  // 65152 < 65536, and the result a byte): the bytes' products widened as they are made, the high
  // bytes of the sums packed, one v128.store
  ok(/i16x8\.extmul_low_i8x16_u/.test(w) && /i8x16\.shuffle/.test(w) && /v128\.load\b/.test(w), 'sixteen bytes a strip, their products in half words')

  const tail = `export let main = () => {
    const a = new Uint8Array(67), b = new Uint8Array(67), out = new Uint8Array(67)
    for (let i = 0; i < 67; i++) { a[i] = (i * 7) & 255; b[i] = (i * 13) & 255 }
    for (let i = 0; i < 67; i++) out[i] = (Math.imul(a[i], 160) + Math.imul(b[i], 95) + 127) >> 8
    let h = 0; for (let i = 0; i < 67; i++) h = (h + out[i]) | 0; return h
  }`
  is(runVec(tail, SIMD_OPT).main(), runVec(tail, NOVEC).main(), 'the strips keep the scalar tail exact')

  // An intermediate past u16 runs in words: `*200 + *200` peaks at 255*200+255*200 =
  // 102000 > 65535, a sum half words would wrap ahead of the shift.
  const wide = `export let main = () => {
    const a = new Uint8Array(2048), b = new Uint8Array(2048), out = new Uint8Array(2048)
    for (let i = 0; i < 2048; i++) { a[i] = (i * 7) & 255; b[i] = (i * 13) & 255 }
    for (let i = 0; i < 2048; i++) out[i] = (Math.imul(a[i], 200) + Math.imul(b[i], 200)) >> 8 & 255
    let h = 0; for (let i = 0; i < 2048; i++) h = (h + out[i]) | 0; return h
  }`
  is(runVec(wide, SIMD_OPT).main(), runVec(wide, NOVEC).main(), 'u16-overflow map stays bit-exact')
  ok(/i32x4\.shr_[su]/.test(wat(wide, SIMD_OPT)), 'the sums and their shift in words')
})

test('SIMD widening byte-map - IN-PLACE fixed-point fade (a[i] = (a[i]*k)>>8)', () => {
  // The universal trail-fade: a single Uint8Array read AND written in place. The shared
  // address is CSE'd to one `(local.tee $A (base + i))` in the load, reused as `(local.get
  // $A)` in the store — one address to the lift, so the in-place map
  // lifts 16-wide just like the separate-array alpha blend. (a[i]*234)>>8 ∈ [0,233] ⇒ exact.
  const src = `export let main = () => {
    const a = new Uint8Array(2048)
    for (let i = 0; i < 2048; i++) a[i] = (i * 7) & 255
    for (let pass = 0; pass < 4; pass++) for (let i = 0; i < 2048; i++) a[i] = (a[i] * 234) >> 8
    let h = 0; for (let i = 0; i < 2048; i++) h = (h + a[i]) | 0; return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'in-place fade bit-exact')
  const w = wat(src, SIMD_OPT)
  ok(/i16x8\.mul/.test(w) && /i8x16\.shuffle/.test(w) && /v128\.load\b/.test(w), 'in-place fade lifts 16-wide')
})

test('SIMD widening byte-map - MULTI-CHANNEL in-place fade (boids 4-channel u8 trail)', () => {
  // four stores of bytes in one loop, each of its own array
  const src = `export let main = () => {
    const a = new Uint8Array(2048), b = new Uint8Array(2048), c = new Uint8Array(2048), d = new Uint8Array(2048)
    for (let i = 0; i < 2048; i++) { a[i] = (i*7)&255; b[i] = (i*11)&255; c[i] = (i*13)&255; d[i] = (i*17)&255 }
    for (let p = 0; p < 4; p++) for (let i = 0; i < 2048; i++) {
      a[i] = (a[i]*210)>>8; b[i] = (b[i]*210)>>8; c[i] = (c[i]*210)>>8; d[i] = (d[i]*210)>>8
    }
    let h = 0; for (let i = 0; i < 2048; i++) h = (h + a[i] + b[i] + c[i] + d[i]) | 0; return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'multi-channel fade bit-exact')
  // each channel's strip: its sixteen bytes loaded, multiplied in half words, their high bytes packed
  const w = wat(src, SIMD_OPT), ops = (re) => (w.match(re) || []).length
  ok(ops(/i16x8\.extmul_low_i8x16_u/g) >= 4 && ops(/i16x8\.extmul_low_i8x16_u/g) === ops(/i16x8\.extmul_high_i8x16_u/g), 'every channel in lanes')
  ok(!/x\d+\.extract_lane/.test(w.replace(/i32x4\.extract_lane/g, '')), 'no byte stored on its own')
})

test('SIMD channel-reduce - RGBA box-filter accumulation', () => {
  // 4 adjacent-byte accumulators summed over a window → i32x4 (integer-exact),
  // extracted back; the edge clamp + divide stay scalar. Checked vs NOVEC.
  const src = `export let main = () => {
    const src = new Uint8Array(256), dst = new Uint8Array(256)
    for (let i = 0; i < 256; i++) src[i] = (i * 7) & 255
    for (let x = 0; x < 64; x++) {
      let sr = 0, sg = 0, sb = 0, sa = 0
      for (let k = -2; k <= 2; k++) {
        let xi = x + k
        if (xi < 0) xi = 0; else if (xi >= 64) xi = 63
        const p = xi << 2
        sr += src[p]; sg += src[p + 1]; sb += src[p + 2]; sa += src[p + 3]
      }
      const o = x << 2
      dst[o] = (sr / 5) | 0; dst[o + 1] = (sg / 5) | 0; dst[o + 2] = (sb / 5) | 0; dst[o + 3] = (sa / 5) | 0
    }
    let h = 0
    for (let i = 0; i < 256; i++) h = (h + dst[i]) | 0
    return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  const w = wat(src, SIMD_OPT)
  ok(/v128\.load32_zero/.test(w) && /i32x4\.add/.test(w), 'expected widening channel accumulation')
})

test('SIMD channel-reduce - real 2D box blur (row loop nesting)', () => {
  // The actual separable-blur shape: an outer row loop wraps the pixel loop, so
  // LICM hoists the invariant edge bound (w-1) into the pixel-loop block ahead of
  // the loop. The channel recognizer must tolerate that preamble (it previously
  // bailed, so the vectorizer never fired on a real 2D blur — only the 1D test).
  const src = `export let main = () => {
    const src = new Uint8Array(64 * 48 * 4), dst = new Uint8Array(64 * 48 * 4)
    for (let i = 0; i < 64 * 48 * 4; i++) src[i] = (i * 7) & 255
    const w = 64, h = 48, r = 2, win = 2 * r + 1
    for (let y = 0; y < h; y++) {
      const row = y * w
      for (let x = 0; x < w; x++) {
        let sr = 0, sg = 0, sb = 0, sa = 0
        for (let k = -r; k <= r; k++) {
          let xi = x + k
          if (xi < 0) xi = 0; else if (xi >= w) xi = w - 1
          const p = (row + xi) << 2
          sr += src[p]; sg += src[p + 1]; sb += src[p + 2]; sa += src[p + 3]
        }
        const o = (row + x) << 2
        dst[o] = (sr / win) | 0; dst[o + 1] = (sg / win) | 0; dst[o + 2] = (sb / win) | 0; dst[o + 3] = (sa / win) | 0
      }
    }
    let acc = 0
    for (let i = 0; i < 64 * 48 * 4; i++) acc = (acc + dst[i]) | 0
    return acc
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  ok(/v128\.load32_zero/.test(wat(src, SIMD_OPT)), 'channel-reduce must fire through the hoisted preamble')
})

test('SIMD widening byte-map - store8 truncation matches (value > 255)', () => {
  // i32 product reaches 76500; the store8 keeps the low byte. The narrow pack
  // must truncate identically, not saturate.
  const src = `export let main = () => {
    const a = new Uint8Array(1000), out = new Uint8Array(1000)
    for (let i = 0; i < 1000; i++) a[i] = (i * 11) & 255
    for (let i = 0; i < 1000; i++) out[i] = Math.imul(a[i], 300)
    let h = 0
    for (let i = 0; i < 1000; i++) h = (h ^ out[i]) | 0
    return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  ok(hasV128(wat(src, SIMD_OPT)), 'expected v128 widening ops')
})

test('SIMD i32x4 - bitwise AND', () => {
  is(run(`export let main = () => {
    let buf = new Int32Array(4)
    buf[0]=255; buf[1]=170; buf[2]=85; buf[3]=65280
    let r = buf.map(x => x & 240)
    return r[0]+r[1]+r[2]+r[3]
  }`).main(), 480)
})

test('SIMD i32x4 - shift left', () => {
  is(run(`export let main = () => {
    let buf = new Int32Array(4)
    buf[0]=1; buf[1]=2; buf[2]=3; buf[3]=4
    let r = buf.map(x => x << 2)
    return r[0]+r[1]+r[2]+r[3]
  }`).main(), 40)
})

test('SIMD i32x4 - with remainder', () => {
  is(run(`export let main = () => {
    let buf = new Int32Array(6)
    buf[0]=1; buf[1]=2; buf[2]=3; buf[3]=4; buf[4]=5; buf[5]=6
    let r = buf.map(x => x * 10)
    return r[0]+r[1]+r[2]+r[3]+r[4]+r[5]
  }`).main(), 210)
})

// SIMD Uint32Array

test('SIMD u32x4 - map multiply', () => {
  is(run(`export let main = () => {
    let buf = new Uint32Array(8)
    buf[0]=1; buf[1]=2; buf[2]=3; buf[3]=4; buf[4]=5; buf[5]=6; buf[6]=7; buf[7]=8
    let r = buf.map(x => x * 2)
    return r[0]+r[1]+r[2]+r[3]+r[4]+r[5]+r[6]+r[7]
  }`).main(), 72)
})

// Mixed-lane log-tonemap
//
// The fern/bifurcation/attractors tail: i32 dens[i] → f64 log → i32 pack → px[i], an i32 loop with an f64
// island. Must be BIT-EXACT vs the scalar oracle — incl. the odd-width scalar tail, the clamp saturation
// (log·S > 255), and the v==0 lanes (both the conditional-value and if-store forms).

// (a) conditional VALUE form (attractors-shaped): `g=0; if(v>0) g=trunc(min(log(v+1)·S,255)); px=pack(g)`
const TONE_VALUE = (n) => `
  let dens = new Uint32Array(${n}), px = new Uint32Array(${n})
  export let main = () => {
    let i = 0
    while (i < ${n}) { dens[i] = (i * 53) % 600; i++ }   // 0..599 — some saturate the 255 clamp, some 0
    i = 0
    while (i < ${n}) {
      let v = dens[i], g = 0
      if (v > 0) { let L = Math.log(v + 1.0) * 44.0; g = (L > 255.0 ? 255.0 : L) | 0 }
      px[i] = (255 << 24) | (g << 16) | (g << 8) | g
      i++
    }
    let s = 0; i = 0; while (i < ${n}) { s = (s + px[i]) | 0; i++ }
    return s
  }`

// (b) conditional STORE form (bifurcation/fern-shaped): if(v>0) px=pack(...) else px=bg
const TONE_STORE = (n) => `
  let dens = new Uint32Array(${n}), px = new Uint32Array(${n})
  export let main = () => {
    let i = 0
    while (i < ${n}) { dens[i] = (i * 53) % 600; i++ }
    i = 0
    while (i < ${n}) {
      let v = dens[i]
      if (v > 0) { let L = Math.log(v + 1.0) * 44.0; if (L > 255.0) L = 255.0; let g = L | 0; px[i] = (255 << 24) | (g << 16) | (g << 8) | g }
      else { px[i] = (255 << 24) }
      i++
    }
    let s = 0; i = 0; while (i < ${n}) { s = (s + px[i]) | 0; i++ }
    return s
  }`

// optimize:'speed' (not SIMD_OPT) so SIMD_PROTECTED keeps Math.log un-inlined → the f64x2 mirror fires
// (as in the real examples); plain SIMD_OPT inlines the log poly and the tonemap shape never forms.
const SPEED = { optimize: 'speed' }, SPEED_SCALAR = { optimize: 'speed', noSimd: true }
for (const [label, mk] of [['value-form', TONE_VALUE], ['store-form', TONE_STORE]]) {
  test(`SIMD tonemap ${label} - vectorizes mixed-lane and is bit-exact (even + odd width)`, () => {
    const w64 = wat(mk(64), SPEED)
    ok(/f64x2\.convert_low_i32x4/.test(w64), `tonemap ${label} lifts the i32→f64 island (convert_low_i32x4)`)
    ok(/call \$math\.log_v/.test(w64), `tonemap ${label} lifts Math.log → $math.log_v`)
    for (const n of [64, 63, 1, 2, 3]) {   // even, odd tail, and the smallest widths
      const simd = runVec(mk(n), SPEED).main()
      const scal = runVec(mk(n), SPEED_SCALAR).main()
      is(simd, scal, `tonemap ${label} n=${n}: SIMD checksum === scalar`)
    }
  })
}

// (c) NARROW-input affine form (the dwa floor-composite / F-B-T `dist` term): a Uint8/Uint16 buffer
// widened to the f64 island for a linear lerp, then packed to ARGB and stored u32. Must stay bit-exact
// incl. bytes ≥128 (the widen signedness must match the load) and the odd/tiny tail (where the
// bound-shrink leaves it all scalar).
const TONE_DIST = (n, arr, max) => `
  let trail = new ${arr}(${n}), px = new Uint32Array(${n})
  export let main = () => {
    let i = 0
    while (i < ${n}) { trail[i] = (i * 37 + 11) & ${max}; i++ }   // 0..${max} incl 0, ${max}, and ≥128
    let pr = 12.0, pg = 18.0, pb = 27.0, ir = 235.0, ig = 240.0, ib = 250.0
    i = 0
    while (i < ${n}) {
      let v = trail[i] / ${max}.0 * 0.5
      let r = (pr + (ir - pr) * v) | 0, g = (pg + (ig - pg) * v) | 0, b = (pb + (ib - pb) * v) | 0
      px[i] = (255 << 24) | (b << 16) | (g << 8) | r
      i++
    }
    let s = 0; i = 0; while (i < ${n}) { s = (s + px[i]) | 0; i++ }
    return s
  }`
for (const [arr, max] of [['Uint8Array', 255], ['Uint16Array', 65535]]) {
  test(`SIMD tonemap narrow-input (${arr}) - widens the load to the f64 island, bit-exact`, () => {
    const w = wat(TONE_DIST(64, arr, max), SPEED)
    ok(/f64x2\.convert_low_i32x4/.test(w), `${arr} tonemap lifts the narrow→f64 island (convert_low_i32x4)`)
    ok(/f64x2\.mul/.test(w), `${arr} tonemap lifts the lerp to f64x2`)
    ok(/extend_low_i(8x16|16x8)|v128\.load16x4_u/.test(w), `${arr} tonemap widens the narrow load`)
    for (const n of [64, 63, 1, 2, 3, 5]) {   // even, odd tail, and the tiny widths at the bound-shrink edge
      const simd = runVec(TONE_DIST(n, arr, max), SPEED).main()
      const scal = runVec(TONE_DIST(n, arr, max), SPEED_SCALAR).main()
      is(simd, scal, `${arr} tonemap n=${n}: SIMD checksum === scalar`)
    }
  })
}

// (c') The test of a conditional VALUE update runs once, before its arm: an arm that updates a lane
// its own test reads, then another from it (`if (g > 200) { g = g - 150; h = g }`), selects both by
// the test as it read before the arm (as int lanes and as float lanes).
const TONE_RETEST = (n, arm) => `
  let dens = new Uint32Array(${n}), px = new Uint32Array(${n})
  export let main = () => {
    let i = 0
    while (i < ${n}) { dens[i] = (i * 53) % 600; i++ }
    i = 0
    while (i < ${n}) {
      let v = dens[i], g = 0, h = 3
      ${arm}
      px[i] = (255 << 24) | (g << 16) | (h << 8)
      i++
    }
    let s = 0; i = 0; while (i < ${n}) { s = (s + px[i]) | 0; i++ }
    return s
  }`
for (const [label, arm] of [
  ['int lanes', 'g = (Math.log(v + 1.0) * 44.0) | 0; if (g > 200) { g = g - 150; h = g }'],
  ['float lanes', 'let L = Math.log(v + 1.0) * 44.0, M = 3.0; if (L > 200.0) { L = L - 150.0; M = L }; g = L | 0; h = M | 0'],
]) test(`SIMD tonemap - an arm updating the lane its test reads selects by the test as first read (${label})`, () => {
  ok(/f64x2\.convert_low_i32x4/.test(wat(TONE_RETEST(64, arm), SPEED)), 'lifts')
  for (const n of [64, 63, 7, 1]) is(runVec(TONE_RETEST(n, arm), SPEED).main(), oracle(TONE_RETEST(n, arm)).main(), `n=${n}: SIMD === host`)
})

// (d) A pass's three truncations ask one question of their lanes (the swarm exposure): the words
// are made first, and where any of them is one of the word's ends, which a value past the word
// leaves, every channel takes the scalar ToInt32 lane by lane.
const TONE_THEME = (n) => `
  let ink = new Float32Array(${n}), px = new Uint32Array(${n}), th = new Float64Array(6)
  export let theme = (a, b, c, d, e, f) => { th[0] = a; th[1] = b; th[2] = c; th[3] = d; th[4] = e; th[5] = f }
  export let main = () => {
    let i = 0
    while (i < ${n}) { ink[i] = (i * 37 % 101) * 0.03 - 0.5; i++ }
    ink[${n} >> 1] = 0 / 0
    let pr = th[0], pg = th[1], pb = th[2], ir = th[3], ig = th[4], ib = th[5]
    i = 0
    while (i < ${n}) {
      let e = ink[i] * 0.996
      ink[i] = e
      let v = e < 1.0 ? e * 0.55 : 0.55
      let r = (pr + (ir - pr) * v) | 0, g = (pg + (ig - pg) * v) | 0, b = (pb + (ib - pb) * v) | 0
      px[i] = (255 << 24) | (b << 16) | (g << 8) | r
      i++
    }
    let s = 0; i = 0; while (i < ${n}) { s = (s + px[i] * (i + 1)) | 0; i++ }
    return s
  }`
test('SIMD tonemap - a pass\'s truncations test their words with one branch, bit-exact', () => {
  const built = new Map([64, 63, 2, 1].map(n => [n, [jzWat(TONE_THEME(n), SPEED), jzWat(TONE_THEME(n), SPEED_SCALAR)]]))
  const w = built.get(64)[0].wat
  is((funcWat(w, 'main').match(/v128\.any_true/g) || []).length, 1, 'the channels\' ends meet in one test')
  // (a NaN's word is 0 or the lowest, one past the word an end of it: the relaxed truncation, cheaper on x64)
  ok(/i32x4\.relaxed_trunc_f64x2_s_zero/.test(w) && !/trunc_sat_f64x2/.test(w), 'the lanes truncate relaxed')
  is(unguardedSaturations(w), 0, 'and no word is kept unasked')
  for (const th of [[0, 0, 0, 235, 235, 235], [12, 18, 27, 1e10, -3e9, 240], [NaN, 0, 0, 5, 5, 5], [2147483647, -2147483648, 0, 1, 1, 1], [33554432, 16777216, 7, 33554432, 16777216, 7]])
    for (const n of [64, 63, 2, 1]) {
      const host = oracle(TONE_THEME(n)), simd = built.get(n)[0].fresh().exports, scal = built.get(n)[1].fresh().exports
      host.theme(...th); simd.theme(...th); scal.theme(...th)
      const want = host.main()
      is(simd.main(), want, `n=${n} theme ${th}: SIMD === host`)
      is(scal.main(), want, `n=${n} theme ${th}: scalar === host`)
    }
})
// An engine without relaxed SIMD: the same compare admits the lanes, the saturating truncation takes them
const SPEED_STRICT = { optimize: { level: 'speed', relaxedSimd: false } }
test('SIMD tonemap - relaxedSimd:false truncates the lanes saturating, bit-exact', () => {
  const built = new Map([64, 63, 1].map(n => [n, jzWat(TONE_THEME(n), SPEED_STRICT)]))
  const w = built.get(64).wat
  ok(/i32x4\.trunc_sat_f64x2_s_zero/.test(w) && !/relaxed_/.test(w), 'trunc_sat: no relaxed opcode')
  is((funcWat(w, 'main').match(/v128\.any_true/g) || []).length, 1, 'one test of the words')
  is(unguardedSaturations(w), 0, 'and no word is kept unasked')
  for (const th of [[12, 18, 27, 1e10, -3e9, 240], [NaN, 0, 0, 5, 5, 5], [2147483647, -2147483648, 0, 1, 1, 1]])
    for (const n of [64, 63, 1]) {
      const host = oracle(TONE_THEME(n)), strict = built.get(n).fresh().exports
      host.theme(...th); strict.theme(...th)
      is(strict.main(), host.main(), `n=${n} theme ${th}: SIMD === host`)
    }
})

// A local set under a condition (`let fx = 0; if (cond) { fx = … }`) and read after it by a call that answers for two
// lanes (hypot, atan2): the read is of what the arm left, not of the zero ahead of it, which once drew domain-color
// solid black. Mirrors the exact four-Math field (hypot+atan2+|sin|) over domain-color's nested pixel-loop shape.
const COMPLEX_FIELD = (d, guarded) => `
  let W = ${d}, H = ${d}, px = new Uint32Array(${d * d})
  export let main = () => {
    let invW = 1.0/W, invH = 1.0/H, aspect = W*invH, j = 0, py = 0
    while (py < H) {
      let zy = (0.5 - py*invH) * 2.0
      let qx = 0
      while (qx < W) {
        let zx = (qx*invW - 0.5) * 2.0 * aspect
        let dr = zx*zx - zy*zy + 1.0, di = 2.0*zx*zy
        let denom = dr*dr + di*di${guarded ? '' : ' + 1e-300'}
        ${guarded
          ? 'let fx = 0.0, fy = 0.0\n        if (denom > 1e-18) { fx = (zx*dr)/denom; fy = (zy*di)/denom }'
          : 'let fx = (zx*dr)/denom, fy = (zy*di)/denom'}
        let mag = Math.hypot(fx, fy), arg = Math.atan2(fy, fx)
        let v = mag/(mag+1.0)
        let g = (v * (0.55 + 0.45*Math.abs(Math.sin(2.0*arg))) * 255.0) | 0
        px[j] = (255 << 24) | (g << 16) | (g << 8) | g
        j++; qx++
      }
      py++
    }
    let s = 0, i = 0; while (i < ${d * d}) { s = (s + (px[i] & 255)) | 0; i++ }
    return s
  }`
test('SIMD - a guarded assign into a transcendental stays bit-exact (domain-color)', () => {
  if (onKernel()) return  // the SIMD-mirror shape is a host-codegen assertion (kernel ignores the optimize level); value parity is the fuzz gate's job
  // Positive control: the UNCONDITIONAL field lifts to f64x2 through the hypot/atan2 mirrors, so the
  // guarded variant below is a loop the vectorizer reads.
  const wu = wat(COMPLEX_FIELD(8, false), SPEED)
  ok(/\$math\.hypot_2/.test(wu) && /\$math\.atan2_2/.test(wu), 'unconditional field lifts hypot/atan2 mirrors')
  for (const d of [8, 7, 3]) {     // even, odd-width tail, tiny
    is(runVec(COMPLEX_FIELD(d, false), SPEED).main(), runVec(COMPLEX_FIELD(d, false), SPEED_SCALAR).main(), `unconditional d=${d}: SIMD === scalar`)
    // Regression: pre-fix the SIMD frame was all-zero here (stale fx/fy shadow) ≠ scalar.
    is(runVec(COMPLEX_FIELD(d, true), SPEED).main(), runVec(COMPLEX_FIELD(d, true), SPEED_SCALAR).main(), `guarded-assign + hypot d=${d}: SIMD === scalar`)
  }
})

// TypedArray type-aware indexing

test('Int32Array - type-aware read/write', () => {
  is(run(`export let main = () => {
    let buf = new Int32Array(3)
    buf[0] = 100; buf[1] = 200; buf[2] = 300
    return buf[0] + buf[1] + buf[2]
  }`).main(), 600)
})

test('Float32Array - type-aware read/write', () => {
  const r = run(`export let main = () => {
    let buf = new Float32Array(2)
    buf[0] = 1.5; buf[1] = 2.5
    return buf[0] + buf[1]
  }`).main()
  ok(Math.abs(r - 4) < 0.01, `Expected ~4, got ${r}`)
})

test('TypedArray - polymorphic indexed write dispatches by runtime element type', () => {
  is(run(`export let main = (wide) => {
    let arr = wide ? new Uint32Array(1) : new Uint8Array(4)
    arr[0] = wide ? 0xffffffff : -128
    let bytes = new Uint8Array(arr.buffer)
    return bytes[0] + bytes[1] + bytes[2] + bytes[3]
  }`).main(1), 1020)
  is(run(`export let main = (wide) => {
    let arr = wide ? new Uint32Array(1) : new Uint8Array(4)
    arr[0] = wide ? 0xffffffff : -128
    let bytes = new Uint8Array(arr.buffer)
    return bytes[0]
  }`).main(0), 128)
})

// TypedArray.from

test('Uint8Array.from: basic', () => {
  is(run(`export let main = () => {
    let a = Uint8Array.from([65, 66, 67])
    return a[0] + a[1] + a[2]
  }`).main(), 198)
})

test('Uint8Array constructor: array source', () => {
  const { main } = run(`export let main = () => {
    let a = new Uint8Array([65, 66, 67])
    return [a.length, a[0], a[2]]
  }`)
  is(main()[0], 3)
  is(main()[1], 65)
  is(main()[2], 67)
})

test('spread: .push(...typedArray)', () => {
  const { main } = run(`export let main = () => {
    let out = []
    let bytes = new Uint8Array([1, 2, 3])
    out.push(...bytes)
    return [out.length, out[0], out[2]]
  }`)
  is(main()[0], 3)
  is(main()[1], 1)
  is(main()[2], 3)
})

test('Uint8Array.set: omitted offset defaults to 0', () => {
  is(run(`export let main = () => {
    let src = new Uint8Array([5, 6, 7])
    let dst = new Uint8Array(5)
    dst.set(src)
    return dst[0] * 100 + dst[1] * 10 + dst[2]
  }`).main(), 567)
})

test('Uint8Array.set: explicit offset', () => {
  is(run(`export let main = () => {
    let src = new Uint8Array([8, 9])
    let dst = new Uint8Array(5)
    dst.set(src, 2)
    return dst[1] * 100 + dst[2] * 10 + dst[3]
  }`).main(), 89)
})

test('Int32Array.from: basic', () => {
  is(run(`export let main = () => {
    let a = Int32Array.from([10, 20, 30])
    return a.length
  }`).main(), 3)
})

test('Float64Array.from: preserves values', () => {
  const r = run(`export let main = () => {
    let a = Float64Array.from([1.5, 2.5, 3.5])
    return a[0] + a[2]
  }`).main()
  ok(Math.abs(r - 5) < 0.01)
})

// Uint32Array full range

test('Uint32Array - large values (> 2^31)', () => {
  is(run(`export let main = () => {
    let buf = new Uint32Array(2)
    buf[0] = 3000000000
    buf[1] = 4000000000
    return buf[0]
  }`).main(), 3000000000)
})

// TypedArray.map scalar fallback (non-SIMD types)

test('Int16Array.map scalar fallback', () => {
  is(run(`export let main = () => {
    let buf = new Int16Array(3)
    buf[0] = 1; buf[1] = 2; buf[2] = 3
    let r = buf.map(x => x + 5)
    return r[0] + r[1] + r[2]
  }`).main(), 21)  // 6+7+8
})

test('Uint8Array.map scalar fallback', () => {
  is(run(`export let main = () => {
    let buf = new Uint8Array(4)
    buf[0] = 10; buf[1] = 20; buf[2] = 30; buf[3] = 40
    let r = buf.map(x => x * 2)
    return r[0] + r[3]
  }`).main(), 100)  // 20+80
})

// Chained typed-array indexing (expression, not named var)

test('Int16Array.map chained index', () => {
  is(run(`export let main = () => {
    let buf = new Int16Array(3)
    buf[0] = 8; buf[1] = 9; buf[2] = 10
    return buf.map(x => x + 1)[1]
  }`).main(), 10)
})

test('SIMD - generates v128 instructions', () => {
  const w = compile(`export let main = () => {
    let buf = new Float64Array(4)
    buf[0]=1; buf[1]=2; buf[2]=3; buf[3]=4
    let r = buf.map(x => x * 3)
    return r[0]
  }`, { wat: true, optimize: 2 })
  ok(w.includes('v128.load'), 'should contain v128.load')
  ok(w.includes('f64x2.mul'), 'should contain f64x2.mul')
  ok(w.includes('v128.store'), 'should contain v128.store')
})

// SIMD-128 lane-local vectorizer (vectorizeLaneLocal pass).
//
// Tests pin:
//   • Positive: pure-lane bodies lift to v128 ops, checksum stays identical.
//   • Negative: cross-iter dataflow (reductions, loop-carried scalars,
//     stencils, varying bound) must NOT lift.
//   • Tail correctness: lengths that aren't a multiple of LANES still work.

// positive cases

test('vectorize: bitwise lane-local matches and produces identical checksum', () => {
  const src = `
    export const main = () => {
      const N = 4096
      const a = new Int32Array(N)
      let s = 0x1234abcd | 0
      for (let i = 0; i < N; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; a[i] = s }
      for (let r = 0; r < 4; r++) {
        for (let i = 0; i < N; i++) {
          let x = a[i] | 0
          x ^= x << 7
          x ^= x >>> 9
          x = (x ^ (x * 1103515245 + 12345)) | 0
          a[i] = x ^ (x >>> 16)
        }
      }
      let h = 0 | 0
      for (let i = 0; i < N; i++) h = (h ^ a[i]) | 0
      return h | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  ok(hasV128(wat(src, SIMD_OPT)), 'expected v128 ops in SIMD output')
})

test('vectorize: i32 shift lane-local lifts (a[i] = a[i] << 1)', () => {
  // Pure-i32 path: bitwise shift narrows cleanly.
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Int32Array(N)
      for (let i = 0; i < N; i++) a[i] = i
      for (let i = 0; i < N; i++) a[i] = (a[i] << 1) | 0
      let h = 0 | 0
      for (let i = 0; i < N; i++) h = (h ^ a[i]) | 0
      return h | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  ok(hasV128(wat(src, SIMD_OPT)), 'expected v128 ops')
})

test('vectorize: f64 map loop across two arrays lifts (b[i] = f(a[i]))', () => {
  // Map between DISTINCT base pointers: the `i << 3` offset is CSE'd into one
  // local shared by the load and store address. Recognizer must see through
  // that offset-tee, not just the same-array in-place form.
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N)
      const b = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = i * 1.5 - 3.0
      for (let i = 0; i < N; i++) b[i] = a[i] * 2.0 + 1.0
      let s = 0.0
      for (let i = 0; i < N; i++) s = s + b[i]
      return s
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  ok(/v128\.load|f64x2\./.test(wat(src, SIMD_OPT)), 'expected f64x2 ops for the cross-array map')
})

test('vectorize: f64 cross-array map tail correctness (N not a multiple of LANES)', () => {
  // N=1023 — odd, exercises the f64x2 (2-lane) remainder via the scalar tail.
  const src = `
    export const main = () => {
      const N = 1023
      const a = new Float64Array(N)
      const b = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = i * 0.5 + 1.0
      for (let i = 0; i < N; i++) b[i] = a[i] * a[i] - 2.0
      let s = 0.0
      for (let i = 0; i < N; i++) s = s + b[i]
      return s
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
})

test('vectorize: tail correctness when N is not a multiple of LANES', () => {
  // N=1023 (i32x4 → 4 lanes; 1023 % 4 = 3 → tail of 3 elems)
  const src = `
    export const main = () => {
      const N = 1023
      const a = new Int32Array(N)
      for (let i = 0; i < N; i++) a[i] = (i * 17) | 0
      for (let i = 0; i < N; i++) a[i] = (a[i] ^ 0x5a5a5a5a) | 0
      let h = 0 | 0
      for (let i = 0; i < N; i++) h = (h ^ a[i]) | 0
      return h | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
})

test('vectorize: i32x4 small-N boundary sweep (0,1,LANES,LANES±1) vs JS oracle', () => {
  // Sweep N around the lane boundary to flush prologue/epilogue off-by-ones. The map
  // (`a[i] ^= mask`) vectorizes; the reduction stays scalar, so a sequential JS oracle
  // is an exact comparator. Empty N=0 must be a clean no-op.
  for (const N of [0, 1, 2, 3, 4, 5, 7, 8, 9, 16]) {
    const src = `
      export const main = () => {
        const a = new Int32Array(${N})
        for (let i = 0; i < ${N}; i++) a[i] = (i * 17) | 0
        for (let i = 0; i < ${N}; i++) a[i] = (a[i] ^ 0x5a5a5a5a) | 0
        let h = 0
        for (let i = 0; i < ${N}; i++) h = (h ^ a[i]) | 0
        return h | 0
      }`
    let h = 0
    for (let i = 0; i < N; i++) h = (h ^ (((i * 17) | 0) ^ 0x5a5a5a5a)) | 0
    is(runVec(src, SIMD_OPT).main(), h | 0, `N=${N}`)
  }
})

test('vectorize: f64x2 small-N boundary sweep (0,1,2,3) vs JS oracle', () => {
  // f64x2 → 2 lanes. Values are exact in f64 at this scale, so `is` holds.
  for (const N of [0, 1, 2, 3, 5]) {
    const src = `
      export const main = () => {
        const a = new Float64Array(${N})
        const b = new Float64Array(${N})
        for (let i = 0; i < ${N}; i++) a[i] = i * 0.5 + 1.0
        for (let i = 0; i < ${N}; i++) b[i] = a[i] * 2.0 + 1.0
        let s = 0.0
        for (let i = 0; i < ${N}; i++) s = s + b[i]
        return s
      }`
    let s = 0
    for (let i = 0; i < N; i++) s = s + ((i * 0.5 + 1.0) * 2.0 + 1.0)
    is(runVec(src, SIMD_OPT).main(), s, `N=${N}`)
  }
})

// hand-written SoA shape (3+ arrays, same induction var)
// Documents the supported migration path: code that already separates fields
// into distinct typed arrays (xs / ys / zs … rather than one interleaved
// AoS buffer) vectorizes today without any compiler-side struct splitting.

test('vectorize: SoA-3 fused map zs[i] = xs[i]*a + ys[i]*b', () => {
  // Three distinct bases, one CSE'd `i << 3` offset shared across all
  // load/store addresses — the offset-tee path lifts cleanly.
  const src = `
    export const main = () => {
      const N = 1024
      const xs = new Float64Array(N)
      const ys = new Float64Array(N)
      const zs = new Float64Array(N)
      for (let i = 0; i < N; i++) { xs[i] = i * 0.25; ys[i] = i * 0.5 + 1.0 }
      for (let i = 0; i < N; i++) zs[i] = xs[i] * 3.0 + ys[i] * 2.0
      let s = 0.0
      for (let i = 0; i < N; i++) s = s + zs[i]
      return s
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  ok(/f64x2\./.test(wat(src, SIMD_OPT)), 'expected f64x2 ops for the SoA-3 fused map')
})

test('vectorize: SoA-4 channel blend (rgba luminance)', () => {
  // Compares the vectorized build against the env-level baseline. The map is lane-local
  // (bit-exact), but the trailing float sum REORDERS: at level 3 the baseline lifts it to
  // 4 independent accumulators (reduceUnroll), a wider reassociation than SIMD_OPT's single
  // accumulator — so the results differ in the last ULP. `almost`, not `is`. (Below opt 2
  // the baseline doesn't vectorize at all, so there's nothing to compare.)
  if (belowOpt(2)) return
  // Four base pointers in the inner loop — common image-processing shape.
  const src = `
    export const main = () => {
      const N = 1024
      const r = new Float64Array(N)
      const g = new Float64Array(N)
      const b = new Float64Array(N)
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) { r[i] = i * 0.01; g[i] = i * 0.02; b[i] = i * 0.03 }
      for (let i = 0; i < N; i++) a[i] = r[i] * 0.299 + g[i] * 0.587 + b[i] * 0.114
      let s = 0.0
      for (let i = 0; i < N; i++) s = s + a[i]
      return s
    }
  `
  almost(runVec(src, SIMD_OPT).main(), runVec(src).main())
  ok(/f64x2\./.test(wat(src, SIMD_OPT)), 'expected f64x2 ops for the SoA-4 blend')
})

// AoS counterpart documents the boundary
// Interleaved {x,y,…} in one buffer reads as `a[i*stride + offset]` —
// strided, not contiguous, so the recognizer can't lift to v128.load. This
// negative test pins the boundary so future changes don't accidentally
// promise AoS support without a real struct-splitting carrier.

// A power-of-2 AoS stride (`a[i*2]`) strength-reduces `(2*i)<<3` to a single `i<<4` shift; the
// recognizer reads the excess shift over the f64 element (3) as the pixel stride and lifts it.
test('vectorize: power-of-2 AoS stride (a[i*2]) lifts, bit-exact', () => {
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N * 2)
      for (let i = 0; i < N; i++) { a[i*2] = i; a[i*2+1] = i + 1 }
      for (let i = 0; i < N; i++) a[i*2] = a[i*2] * 2.0
      let s = 0.0
      for (let i = 0; i < N; i++) s = s + a[i*2]
      return s
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  ok(hasV128(wat(src, SIMD_OPT)), 'power-of-2 stride-2 access lifts to SIMD')
})

// Regression: sibling loops that each lift the SAME source local to a v128
// scratch named `$<name>__v` used to emit that `local` decl twice → invalid wasm
// ("Duplicate local").
test('vectorize: sibling lifts dedupe lane locals (fft kernel @ speed)', () => {
  if (onKernel()) return  // compiles a real bench file via the host `modules` map; the kernel owns compilation and has no module resolver
  const ROOT = join(HERE, '..')
  const src = readFileSync(join(ROOT, 'bench/fft/fft.js'), 'utf8')
  const benchlib = readFileSync(join(ROOT, 'bench/_lib/benchlib.js'), 'utf8')
  let err = null
  try { compile(src, { modules: { '../_lib/benchlib.js': benchlib }, optimize: { level: 'speed' } }) }
  catch (e) { err = e.message }
  ok(err === null, `fft must compile at the speed preset (no duplicate lane locals); got: ${err}`)
})

// negative cases

test('vectorize: loop-carried scalar (s ^= s << 13) must NOT lift', () => {
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Int32Array(N)
      let s = 0x1234abcd | 0
      for (let i = 0; i < N; i++) { s ^= s << 13; s ^= s >>> 17; a[i] = s }
      let h = 0 | 0
      for (let i = 0; i < N; i++) h = (h ^ a[i]) | 0
      return h | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  // Hash loop below is a legitimate xor reduction and IS expected to lift —
  // assert specifically that lift did NOT happen on $s.
  const w = wat(src, SIMD_OPT)
  ok(!/\$s__v/.test(w), 'expected no lane-local lift of loop-carried $s')
})

test('vectorize: i32 sum reduction lifts to i32x4.add', () => {
  // `(sum + a[i]) | 0` over an Int32Array compiles the `+` in f64 then ToInt32s; the
  // optimizer folds that back to a clean i32.add (NOVEC oracle, vectorize off), which
  // the reduction recognizer then lifts to i32x4.add. Integer sum is exact ⇒ no drift.
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Int32Array(N)
      for (let i = 0; i < N; i++) a[i] = (i * 7 + 3) | 0
      let sum = 0 | 0
      for (let i = 0; i < N; i++) sum = (sum + a[i]) | 0
      return sum | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  ok(/i32x4\.add/.test(wat(src, SIMD_OPT)), 'i32 sum reduction → i32x4.add')
})

// A plain array is read through its NaN-boxed pointer: the loop's block stages the decode of its
// base, and at a parameter its forward and its length, ahead of the loop, as it stages a typed
// array's held by `this` or a closure. The strips run that preamble cloned ahead of them.
test('vectorize: a reduction lifts past the bases its block stages', () => {
  const lifted = (src, optimize, op) => (wat(src, { optimize }).match(new RegExp(op.replace('.', '\\.'), 'g')) || []).length
  const pushed = (n, v) => `const ${n} = []; for (let i = 0; i < N; i++) ${n}.push(${v})`
  const module = `const N = 256\n${pushed('a', 'i * 0.5')}\n${pushed('b', 'i + 1')}
export let dot = () => { let s = 0; for (let i = 0; i < N; i++) s += (a[i] + 1) * (b[i] - 1); return s }`
  const param = `const N = 256\n${pushed('a', 'i * 0.5')}\n${pushed('b', 'i + 1')}
const dotOf = (p, q) => { let s = 0; for (let i = 0; i < N; i++) s += (p[i] + 1) * (q[i] - 1); return s }
export let dot = () => dotOf(a, b)`
  const held = `const N = 256
class K { constructor() { this.a = new Float64Array(N); this.b = new Float64Array(N); for (let i = 0; i < N; i++) { this.a[i] = i * 0.5; this.b[i] = i + 1 } }
  dot() { let s = 0; for (let i = 0; i < N; i++) s += (this.a[i] + 1) * (this.b[i] - 1); return s } }
const k = new K()
export let dot = () => k.dot()`
  for (const [name, src] of [['a plain array at module level', module], ['plain arrays as parameters', param], ['typed arrays held by this', held]]) {
    for (const optimize of ownedLevels(2, 'speed')) ok(lifted(src, optimize, 'f64x2.mul') >= 1, `${name} at ${optimize}: the products in lanes`)
    is(jz(src, { optimize: 2 }).exports.dot(), oracle(src).dot(), `${name}: the loop's sum`)
  }
})

// An i32 reduction of a plain array's integers, each read by the exact conversion of its f64:
// two lanes a pass converted into an i32x4's low lanes (lane-tables.js NARROW_LANES). The sum in
// the strict tiers, and the xor at any level (at the speed tier the sum's accumulator is a float
// and its lanes are floats, the test below).
test('vectorize: an integer sum of converted f64 lanes lifts', () => {
  const program = (op) => `const c = [${Array.from({ length: 64 }, (_, i) => (i * 37 + 11) % 64).join(', ')}]
export let isum = () => { let s = 0; for (let i = 0; i < 64; i++) s ${op} c[i]; return s }`
  for (const optimize of ownedLevels(2)) ok(/i32x4\.trunc_sat_f64x2_s_zero/.test(wat(program('+='), { optimize })), `the sum at ${optimize}: two conversions a pass`)
  for (const optimize of ownedLevels(2, 'speed')) ok(/i32x4\.trunc_sat_f64x2_s_zero/.test(wat(program('^='), { optimize })), `the xor at ${optimize}: two conversions a pass`)
  for (const op of ['+=', '^=']) is(jz(program(op), { optimize: 2 }).exports.isum(), oracle(program(op)).isum(), `the reduction by ${op}`)
})

// Four accumulators a round at the speed tier, as a float sum takes them (reduceUnroll): a
// round's conversions are independent of one another and a wrapping integer sum, or an xor,
// is the same in any order, so every count answers as the loop written does, what is left
// under eight cells in the scalar loop. With one accumulator the sum over 256 cells ran at
// 36 to 38 ns where the float sum beside it, four to the round, ran at 15 (raw exports, Node
// 25, an M4); with four it runs at 23.
test('vectorize: an integer sum of converted f64 lanes takes four accumulators at the speed tier', () => {
  const cells = (n) => Array.from({ length: n }, (_, i) => (i * 37 + 11) % 64 - 20)
  const program = (n, op) => `const c = [${cells(n).join(', ')}]
export let isum = () => { let s = 0; for (let i = 0; i < ${n}; i++) s ${op} c[i]; return s }`
  // (the xor: an accumulator that must be a word. The sum's is a float at this tier, the test below)
  // (each a local xored with a pair of cells the conversion made words)
  const accumulators = (text) => new Set([...text.matchAll(/\(local\.set (\S+)\s*\(v128\.xor\s*\(local\.get (\S+)\)\s*\(i32x4\.trunc_sat_f64x2_s_zero/g)].map(m => m[1] === m[2] ? m[1] : null)).size
  // (over more cells than are written out)
  is(accumulators(wat(program(256, '^='), { optimize: 'speed' })), 4, 'four accumulators at speed')
  for (const optimize of ownedLevels(2)) is(accumulators(wat(program(64, '^='), { optimize })), 1, 'one at level 2, which unrolls no reduction')
  for (const op of ['+=', '^='])
    for (const n of [1, 2, 7, 8, 9, 15, 16, 17, 31, 32, 33, 64, 67]) {
      const src = program(n, op)
      for (const optimize of ownedLevels(2, 'speed')) is(jz(src, { optimize }).exports.isum(), oracle(src).isum(), `${n} cells, ${op} at ${optimize}`)
    }
})

// At the speed tier an accumulator a loop adds f64 cells read as words to, or takes them from,
// at its counter or a constant from it, is held as a float (compile/analyze-scans.js
// collectCellSums): no round converts its cell, and the sum lifts to float lanes, four accumulators
// to the round (17 ns over 256 cells where the word's lanes took 37 with one accumulator and 24
// with four; raw exports, Node 25, an M4). Not where anything else writes the accumulator or a
// loop reads it (an index or a word operand would convert the float each round); not for a form
// of sum no lane takes, where the float is the slower (a cell at a computed index, a stride of
// two); and not in the strict tiers, where a float sum runs in the loop's order, one add a cell.
// A float by this rule is a sum in float lanes: the rule holds no form the lanes refuse.
// Each program: its accumulator's register, and its answer.
test('vectorize: a sum of a plain array\'s words is a float sum at the speed tier', () => {
  const cells = Array.from({ length: 67 }, (_, i) => (i * 37 + 11) % 64 - 20)
  const program = (body) => `const c = [${cells.join(', ')}]\nexport let f = () => { ${body} }`
  const LOOP = 'for (let i = 0; i < 67; i++)'
  const sums = [
    ['added to', `let s = 0; ${LOOP} s += c[i]; return s`, 'f64'],
    ['added to as an assignment', `let s = 0; ${LOOP} s = s + c[i]; return s`, 'f64'],
    ['taken from', `let s = 500; ${LOOP} s -= c[i]; return s`, 'f64'],
    ['taken from as an assignment', `let s = 500; ${LOOP} s = s - c[i]; return s`, 'f64'],
    ['added to and taken from', `let s = 0; ${LOOP} s += c[i]; for (let i = 0; i < 30; i++) s -= c[i]; return s`, 'f64'],
    ['read as an index after its loop', `let s = 0; ${LOOP} s += c[i]; return c[s & 63] * 1000 + s`, 'f64'],
    // (its register is another rule's at this tier, a float before this one: the answer alone)
    ['read as an index in its loop', `let s = 0, t = 0; ${LOOP} { s += c[i]; t += c[s & 63] } return t * 1000 + s`, null],
    ['read as a word operand in its loop', `let s = 0, t = 0; ${LOOP} { s += c[i]; t ^= s } return t * 1000 + s`, 'i32'],
    ['set again in its loop', `let s = 0; ${LOOP} { s += c[i]; if (i === 40) s = 3 } return s`, null],
    ['stepped beside its sum', `let s = 0; ${LOOP} { s += c[i]; s++ } return s`, 'i32'],
    ['stepped ahead of its sum', `let s = 0; ${LOOP} { s++; s += c[i] } return s`, 'i32'],
    ['named by a closure', `let s = 0; const read = () => s; ${LOOP} s += c[i]; return read()`, null],
    ['fed a product of two cells', `let s = 0; ${LOOP} s += c[i] * c[66 - i]; return s`, null],
    // (a cell at a computed index is read one a round: no lanes, and a float sum's round would wait on the one before it)
    ['fed a cell at a computed index', `let s = 0; ${LOOP} s += c[(i * 5) & 63]; return s`, 'i32'],
    ['fed a cell at a name a round computes', `let s = 0; ${LOOP} { const k = (i * 5) & 63; s += c[k] } return s`, 'i32'],
    ['fed the cell after its counter', `let s = 0; for (let i = 0; i < 66; i++) s += c[i + 1]; return s`, 'f64'],
    ['fed the cell before its counter', `let s = 0; for (let i = 1; i < 67; i++) s += c[i - 1]; return s`, 'f64'],
    ['fed the cell three before its counter, counting down', `let s = 0; for (let i = 66; i >= 3; i--) s += c[i - 3]; return s`, 'f64'],
    ['fed the cell a computed count before its counter', `let s = 0; for (let i = 1; i < 67; i++) s += c[i - (c[0] & 1)]; return s`, 'i32'],
    ['at a counter stepped by two', `let s = 0; for (let i = 0; i < 66; i += 2) s += c[i]; return s`, 'i32'],
    ['fed the cell at twice its counter', `let s = 0; for (let i = 0; i < 33; i++) s += c[i * 2]; return s`, 'i32'],
    ['at a counter stepped by an added one', `let s = 0; for (let i = 0; i < 67; i += 1) s += c[i]; return s`, 'f64'],
    ['at a counter stepped down', `let s = 0; for (let i = 66; i >= 0; i--) s += c[i]; return s`, 'f64'],
  ]
  // the accumulator's register in `f`: the type of the local the source's `s` became
  // (`$s`, or `$__inl1_s` where the function was spliced into its export)
  const register = (src, optimize) => funcWat(wat(src, { optimize }), 'f').match(/\(local \$(?:\S*_)?s (i32|f64)\)/)?.[1] ?? null
  for (const [name, body, kept] of sums) {
    const src = program(body)
    if (kept !== null && ownedLevels('speed').length) is(register(src, 'speed'), kept, `${name}: its register at speed`)
    if (kept !== null && ownedLevels(2).length) is(register(src, 2), 'i32', `${name}: a word at level 2`)
    for (const optimize of ownedLevels(2, 'speed')) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `${name} at ${optimize}`)
    if (kept === 'f64' && ownedLevels('speed').length) ok(/f64x2\.add/.test(funcWat(wat(src, { optimize: 'speed' }), 'f')), `${name}: in float lanes`)
  }
  if (!ownedLevels('speed').length) return
  const text = funcWat(wat(program(sums[0][1]), { optimize: 'speed' }), 'f')
  ok(/f64x2\.add/.test(text) && /\$__simd_acc\d+_3/.test(text) && !/trunc_sat/.test(text), 'float lanes, four accumulators, no conversion')
})

// An extreme of integer elements kept in a word, from the first element: `let m = t[0]; … if (t[i]
// > m) m = t[i]`. The emitter compares the element and the word as floats, and the integer pass
// makes it the words' order after the lanes have run: the folds' reader takes it so
// already (folds.js `word`), where an unsigned word, which may pass 2^31, keeps its floats.
test('vectorize: an order between two words compared as floats is the words\' own to the lanes', () => {
  const head = `const N = 67
const ua = new Uint8Array(N), sa = new Int16Array(N), ia = new Int32Array(N), wa = new Uint32Array(N)
for (let i = 0; i < N; i++) { ua[i] = (i * 53 + 7) % 251; sa[i] = (i * 3737 + 11) % 60000 - 30000; ia[i] = (i * 2654435761) | 0; wa[i] = (i * 2654435761) >>> 0 }
`
  const FROM = 'for (let i = 1; i < N; i++)'
  // [name, body, the lanes' op at 'speed' (null: none asked)]
  const rows = [
    ['a maximum of bytes from the first', `let m = ua[0]; ${FROM} if (ua[i] > m) m = ua[i]; return m`, 'i8x16.max_u'],
    ['a minimum of shorts from the first', `let m = sa[0]; ${FROM} if (sa[i] < m) m = sa[i]; return m`, 'i16x8.min_s'],
    ['a maximum of whole words from the first', `let m = ia[0]; ${FROM} if (ia[i] > m) m = ia[i]; return m`, null],
    ['a maximum of unsigned words from the first', `let m = wa[0]; ${FROM} if (wa[i] > m) m = wa[i]; return m`, null],
    ['a minimum of unsigned words from the first', `let m = wa[0]; ${FROM} if (wa[i] < m) m = wa[i]; return m`, null],
  ]
  for (const [name, body, op] of rows) {
    const src = head + `export let f = () => { ${body} }`
    for (const optimize of ownedLevels(2, 'speed')) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `${name} at ${optimize}`)
    if (op && ownedLevels('speed').length) ok(funcWat(wat(src, { optimize: 'speed' }), 'f').includes(op), `${name}: ${op} at speed`)
  }
})

// A reduction over a Float32Array: an extreme of singles in their own lanes, a sum in f64 lanes, which read half a
// vector a round and widen it. (With four accumulators that each read the same half, a maximum of 67 elements
// answered 11.75 for 12.75 at level 3 and at 'speed', for a day, 45369ce1f.)
test('vectorize: a reduction over a Float32Array reads each element once', () => {
  const head = (n) => `const N = ${n}
const a = new Float32Array(N), b = new Float32Array(N)
for (let i = 0; i < N; i++) { a[i] = ((i * 37 + 11) % 64) * 0.25 - 3; b[i] = ((i * 29 + 5) % 64) * 0.5 - 7 }
`
  const ALL = 'for (let i = 0; i < N; i++)'
  const rows = [
    ['a maximum by a test', `let m = -1e9; ${ALL} if (a[i] > m) m = a[i]; return m`],
    ['a minimum by a test', `let m = 1e9; ${ALL} if (a[i] < m) m = a[i]; return m`],
    ['a minimum and a maximum', `let lo = 1e9, hi = -1e9; ${ALL} { if (a[i] < lo) lo = a[i]; if (a[i] > hi) hi = a[i] } return hi * 1000 + lo`],
    ['a maximum of a difference', `let m = -1e9; ${ALL} if (a[i] - b[i] > m) m = a[i] - b[i]; return m`],
    ['a maximum beside a sum', `let m = -1e9, s = 0; ${ALL} { if (a[i] > m) m = a[i]; s += b[i] } return m * 1000 + s`],
    ['a sum', `let s = 0; ${ALL} s += a[i]; return s`],
    ['a sum where', `let s = 0; ${ALL} if (a[i] > 2) s += a[i]; return s`],
    ['a count where', `let n = 0; ${ALL} if (a[i] > 2) n++; return n`],
    ['a wrapping integer sum', `let s = 0; ${ALL} s = (s + a[i]) | 0; return s`],
  ]
  // (every count of elements against the strips: none, under one strip, strips and a remainder)
  for (const n of [0, 1, 2, 3, 5, 8, 9, 16, 17, 33, 67]) {
    const src = head(n) + rows.map(([, body], i) => `export let f${i} = () => { ${body} }`).join('\n')
    for (const optimize of ownedLevels(2, 3, 'speed')) {
      const got = jz(src, { optimize }).exports, want = oracle(src)
      rows.forEach(([name], i) => is(got[`f${i}`](), want[`f${i}`](), `${name} of ${n} at ${optimize}`))
    }
  }
  if (!ownedLevels('speed').length) return
  const text = funcWat(wat(head(67) + `export let f = () => { ${rows[0][1]} }`, { optimize: 'speed' }), 'f')
  ok(/f32x4\.pmax/.test(text), 'the maximum in lanes at speed, of singles')
})

// An extreme of a plain array of integers. Its cells are floats, each a word exactly, and the
// emitter reads them as words: kept in a word (`let m = a[0]; … if (a[i] > m) m = a[i]`) the
// extreme had word lanes to ask for and float cells to load, and kept in a float from an infinity
// each read went to a word and back. The lanes read the cell for the word
// (values.js asCells): the extreme of the cells is the words', in a word's lanes or in the cells' own.
test('vectorize: an extreme of integer cells is the extreme of the words they hold', () => {
  const head = (n) => `const N = ${n}
const wd = []; for (let i = 0; i < N; i++) wd.push((i * 37 + 11) % 251 - 90)
const ex = []; for (let i = 0; i < N; i++) ex.push(i === 3 ? 2147483647 : i === 40 ? -2147483648 : (i * 37 + 11) % 251 - 90)
`
  const FROM = 'for (let i = 1; i < N; i++)', ALL = 'for (let i = 0; i < N; i++)'
  // [name, body, the lanes' ops at 'speed' (null: none asked)]
  const rows = [
    ['a maximum kept in a word', `let m = wd[0]; ${FROM} if (wd[i] > m) m = wd[i]; return m`, ['f64x2.pmax']],
    ['a minimum kept in a word', `let m = wd[0]; ${FROM} if (wd[i] < m) m = wd[i]; return m`, ['f64x2.pmin']],
    ['a maximum kept where the cell is no less', `let m = wd[0]; ${FROM} if (wd[i] >= m) m = wd[i]; return m`, ['f64x2.pmax']],
    ['a maximum by a ternary', `let m = wd[0]; ${FROM} m = wd[i] > m ? wd[i] : m; return m`, ['f64x2.pmax']],
    ['a maximum of a named cell', `let m = wd[0]; ${FROM} { const v = wd[i]; if (v > m) m = v } return m`, ['f64x2.pmax']],
    ['a minimum counting down', `let m = wd[N - 1]; for (let i = N - 2; i >= 0; i--) if (wd[i] < m) m = wd[i]; return m`, ['f64x2.pmin']],
    ['a maximum among the greatest word', `let m = ex[0]; ${FROM} if (ex[i] > m) m = ex[i]; return m`, ['f64x2.pmax']],
    ['a minimum among the least word', `let m = ex[0]; ${FROM} if (ex[i] < m) m = ex[i]; return m`, ['f64x2.pmin']],
    ['a maximum from above every cell', `let m = 2147483647; ${ALL} if (wd[i] > m) m = wd[i]; return m`, ['f64x2.pmax']],
    ['a minimum from above every cell', `let m = 2147483647; ${ALL} if (wd[i] < m) m = wd[i]; return m`, ['f64x2.pmin']],
    ['a maximum from below every cell', `let m = -2147483648; ${ALL} if (wd[i] > m) m = wd[i]; return m`, ['f64x2.pmax']],
    ['a maximum beside a sum', `let m = wd[0], s = 0; ${FROM} { if (wd[i] > m) m = wd[i]; s += wd[i] } return m * 1000 + s`, ['f64x2.pmax']],
    ['a minimum and a maximum kept in words', `let lo = wd[0], hi = wd[0]; ${FROM} { if (wd[i] < lo) lo = wd[i]; if (wd[i] > hi) hi = wd[i] } return hi * 1000 + lo`, ['f64x2.pmin', 'f64x2.pmax']],
    ['a minimum and a maximum from the infinities', `let lo = Infinity, hi = -Infinity; ${ALL} { if (wd[i] < lo) lo = wd[i]; if (wd[i] > hi) hi = wd[i] } return hi * 1000 + lo`, ['f64x2.pmin', 'f64x2.pmax']],
    ['a maximum from minus infinity', `let m = -Infinity; ${ALL} if (wd[i] > m) m = wd[i]; return m`, ['f64x2.pmax']],
  ]
  for (const [name, body, ops] of rows) {
    const src = head(67) + `export let f = () => { ${body} }`
    for (const optimize of ownedLevels(2, 'speed')) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `${name} at ${optimize}`)
    if (!ownedLevels('speed').length) continue
    const text = funcWat(wat(src, { optimize: 'speed' }), 'f')
    for (const op of ops) ok(text.includes(op) || text.includes(op.replace('f64x2.p', 'i32x4.') + '_s'), `${name}: ${op}, or the words', at speed`)
  }
  // (every count of cells against the strips: none past the first, under one strip, one strip and a remainder)
  for (const n of [1, 2, 5, 8, 9, 17]) {
    const src = head(n) + `export let f = () => { ${rows[0][1]} }\nexport let g = () => { ${rows[12][1]} }`
    for (const optimize of ownedLevels(2, 'speed')) {
      const got = jz(src, { optimize }).exports, want = oracle(src)
      is(got.f(), want.f(), `a maximum of ${n} at ${optimize}`)
      is(got.g(), want.g(), `a minimum and a maximum of ${n} at ${optimize}`)
    }
  }
})

// Strips of a count known here, sixteen at most, are written out at the speed tier (scaffold.js `writeOut`), each
// access past the first strip's at a displacement from it: every start, length and step answers as the loop does.
test('vectorize: a few strips are written out', () => {
  const KINDS = {
    sum: ['let s = 0', 's = (s + I[AT]) | 0', 's'],
    map: ['', 'O[i + 8] = A[AT] * 0.5 + B[i + 8]', 'O[FROM + 8] + O[TO + 7] * 3 + O[FROM + 11]'],
    gather: ['let m = -Infinity', 'if (A[I[AT] & 63] > m) m = A[I[AT] & 63]', 'm'],
    bytes: ['', 'U[i + 8] = V[AT] + 3', 'U[FROM + 8] + U[TO + 7] * 256 + U[FROM + 9] * 65536'],
    back: ['let s = 0', 's = (s ^ I[90 - i]) | 0', 's'],
    gain: ['const g = q + 0.5', 'O[i + 8] = A[AT] * g + g', 'O[FROM + 8] + O[TO + 7] * 3 + O[FROM + 11]'],
  }
  const fns = []
  for (const k in KINDS) for (const [from, len] of [[0, 8], [0, 9], [-3, 16], [5, 31], [0, 64], [-8, 67]]) for (const at of ['i + 8', 'q + i + 8']) {
    if (k === 'back' && at !== 'i + 8') continue
    const [pre, body, out] = KINDS[k].map(t => t.replaceAll('AT', at).replaceAll('FROM', from).replaceAll('TO', from + len))
    fns.push(`(q) => { ${pre}; for (let i = ${from}; i < ${from + len}; i++) ${body}; return ${out} }`)
  }
  const src = `const A = new Float64Array(128), B = new Float64Array(128), O = new Float64Array(128), I = new Int32Array(128), U = new Uint8Array(128), V = new Uint8Array(128)
for (let i = 0; i < 128; i++) { A[i] = (i * 37 % 101) * 0.25 - 9; B[i] = i * 0.5; I[i] = i * 2654435761; V[i] = i * 53 }
${fns.map((f, i) => `export let f${i} = ${f}`).join('\n')}`
  const want = oracle(src)
  for (const optimize of ownedLevels(2, 'speed')) { const got = jz(src, { optimize }).exports; fns.forEach((f, i) => { for (const q of [0, 1, 7]) is(got[`f${i}`](q), want[`f${i}`](q), `${f} of ${q} at ${optimize}`) }) }
  if (!ownedLevels('speed').length || onKernel()) return
  const text = (n) => funcWat(wat(`const I = new Int32Array(1024)\nfor (let i = 0; i < 1024; i++) I[i] = i\nexport let f = (q) => { let s = 0; for (let i = 0; i < ${n}; i++) s = (s + I[(q & 7) + i]) | 0; return s }`, { optimize: 'speed' }), 'f')
  ok(!/\(loop/.test(text(32)) && /v128\.load offset=\d/.test(text(32)), 'thirty-two passes: no loop, one address')
  ok(/\(loop/.test(text(1000)), 'a thousand: a loop')
  const gain = funcWat(wat('const A = new Float64Array(64), O = new Float64Array(64)\nexport let f = (q) => { const g = q + 0.5; for (let i = 0; i < 16; i++) O[i] = A[i] * g; return O[3] }', { optimize: 'speed' }), 'f')
  is((gain.match(/f64x2\.splat/g) ?? []).length, 1, 'the row\'s gain is set in lanes once')
  ok(!/\(loop|f64\.mul/.test(gain), 'strips over every pass: the loop as written goes')
})

// A comparison keeps the zero it met first and passes a NaN by. Lanes meet the elements in another order, which
// shows in the sign of a zero alone: where the extreme comes out as one that may carry either, the loop runs
// again as written (superword.js `again`), at the levels that keep every bit (README, "Float results at 'speed'").
// (The default, `true`: more accumulators than one. At level 2 one of two Numbers waits for itself longer than the
// loop's branch takes, and the loop is left.)
test('vectorize: a float extreme kept by a test answers bit for bit at the default level', () => {
  const own = ownedLevels(2, true)
  const RISE = ['if (V > m) m = V', 'if (V >= m) m = V', 'm = V > m ? V : m', 'if (m < V) m = V'], FALL = ['if (V < m) m = V', 'm = m > V ? V : m']
  const body = (n, from, step) => `let m = ${from}; for (let i = 0; i < ${n}; i++) { ${step.replaceAll('V', 'D[i]')} } return Object.is(m, -0) ? 'minus zero' : String(m)`
  const D = [[-1, -0, 0, -2, 0, -0, -3, -0, 0], [-1, 0, -0, -2, -0, 0, -3, 0, -0], [1, 0, -0, 2, -0, 0, 3, 0, -0], [NaN, -0, 0, NaN, 1, -1, 0, NaN, -0],
    [-5, -4, -3, -2, NaN, -7, -0, 0, -8], [5, 4, 3, 2, NaN, 7, 0, -0, 8], [-0, -0, -0, -0, 0, 0, 0, 0, 0], [NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN], [1, 2, 3, 4, 5, 6, 7, 8, 9]]
  for (const T of ['Float64Array', 'Float32Array', 'plain']) for (const [k, cells] of D.entries()) {
    const text = '[' + cells.map(x => Object.is(x, -0) ? '-0' : String(x)).join(', ') + ']'
    const head = T === 'plain' ? `const D = ${text}; D.push(-0.5)\n` : `const D = new ${T}(${text})\n`, fns = []
    for (const n of [1, 2, 3, 8, 9]) for (const [steps, starts] of [[RISE, ['-Infinity', '-0', '0', '-2', 'NaN', 'D[0]']], [FALL, ['Infinity', '-0', '0', '2', 'NaN', 'D[0]']]])
      for (const step of steps) for (const from of starts) fns.push(body(n, from, step))
    const src = head + fns.map((b, i) => `export let f${i} = () => { ${b} }`).join('\n'), want = oracle(src)
    for (const optimize of own) { const got = jz(src, { optimize }).exports; for (let i = 0; i < fns.length; i++) if (got[`f${i}`]() !== want[`f${i}`]()) is(got[`f${i}`](), want[`f${i}`](), `${T} ${k}: ${fns[i]} at ${optimize}`) }
  }
  ok(true, 'every form over every row')
  // (beside other folds, and a counter of its own: all go back to where the strips began)
  const more = `const A = new Float64Array(67), B = new Float64Array(67)
for (let i = 0; i < 67; i++) { A[i] = i % 7 ? -i : i % 2 ? 0 : -0; B[i] = i * 0.5 }
export let f = (n) => { let m = -Infinity, s = 0, c = 0, j = 5; for (let i = 0; i < n; i++) { if (A[i] > m) m = A[i]; s += B[i]; if (B[i] > 3) c++; j += 3 } return [1 / m, s, c, j].join() }
export let g = (n) => { let lo = Infinity, hi = -Infinity; for (let i = n; i-- > 0;) { const v = A[i]; if (v < lo) lo = v; if (v > hi) hi = v } return [1 / lo, 1 / hi].join() }`
  const host = oracle(more)
  for (const optimize of own) { const x = jz(more, { optimize }).exports; for (const n of [0, 1, 2, 6, 7, 8, 14, 15, 33, 67]) { is(x.f(n), host.f(n), `folds beside, ${n}`); is(x.g(n), host.g(n), `down, ${n}`) } }
  if (!own.length || onKernel()) return
  const lifted = (b, pre = '') => funcWat(wat(`const D = new Float64Array(64)\nexport let set = (i, v) => { D[i] = v }\n${pre}export let f = () => { ${b} }`, { optimize: true }), 'f')
  const loop = (from, step) => `let m = ${from}; for (let i = 0; i < 64; i++) { ${step} } return m`
  ok(/f64x2\.pmax/.test(lifted(loop('-Infinity', RISE[0].replaceAll('V', 'D[i]')))), 'a maximum in lanes at the default level')
  const again = (t) => /f64\.eq/.test(t)
  is(again(lifted(loop('-Infinity', 'if (D[i] > m) m = D[i]'))), true, 'and a second run where it is a zero')
  is(again(lifted(loop('0', 'if (D[i] > m) m = D[i]'))), false, 'none from zero up: no element that is one is taken')
  is(again(lifted(loop('Infinity', '{ const d = D[i] - 1, q = d * d + 0.5; if (q < m) m = q }'))), false, 'none for a square: it is no minus zero')
})

// An integer element's sum into a Number, `s += t[i]` over an Int32Array or a narrower integer
// array where no range holds `s` a word: kept in 64-bit lanes, where no sum of elements overflows,
// and merged into the float once (superword.js, `exactly`). Several accumulators
// at the speed tier. The merge is the loop's sum only where each of the loop's adds is exact: from
// a fraction, a NaN, or a start near 2^53 the loop runs as written and rounds where it rounds.
test('vectorize: an integer element\'s sum into a Number is kept in 64-bit lanes and merged once', () => {
  const head = `const N = 67
const ia = new Int32Array(N), wa = new Uint32Array(N), sa = new Int16Array(N), ba = new Int8Array(N), ua = new Uint8Array(N), ones = new Int32Array(N), zeros = new Int32Array(N)
for (let i = 0; i < N; i++) { ia[i] = (i * 2654435761) | 0; wa[i] = (i * 2654435761) >>> 0; sa[i] = (i * 3737 + 11) % 60000 - 30000; ba[i] = (i * 53 + 7) % 251 - 125; ua[i] = (i * 53 + 7) % 251; ones[i] = 1 }
`
  const LOOP = 'for (let i = 0; i < N; i++)'
  const WHILE = (t) => `let i = 0; while (i < N) { s += ${t}[i]; i++ } return s`
  // [name, body, in lanes at 'speed' (null: either), calls]
  const rows = [
    ['whole words', `let s = 0; ${LOOP} s += ia[i]; return s`, true],
    ['whole words taken from', `let s = 1000; ${LOOP} s -= ia[i]; return s`, true],
    ['whole words, the accumulator on the right', `let s = 7; ${LOOP} s = ia[i] + s; return s`, true],
    ['unsigned words', `let s = 0; ${LOOP} s += wa[i]; return s`, true],
    ['whole words, the cell before the counter', `let s = 0; for (let i = 1; i < N; i++) s += ia[i - 1]; return s`, true],
    // (from 0 the count holds a narrow element's sum a word, and its lanes are the word's)
    ['shorts by a while', `let s = 2147483647; ${WHILE('sa')}`, true],
    ['signed bytes by a while', `let s = 2147483647; ${WHILE('ba')}`, true],
    ['bytes by a while', `let s = 2147483647; ${WHILE('ua')}`, true],
    ['from a fraction', `let s = 0.5; ${LOOP} s += ia[i]; return s`, null],
    ['from a NaN', `let s = NaN; ${LOOP} s += ia[i]; return s`, null],
    // (each add of 1 to 2^53 rounds back to it; their sum added once would not)
    ['from 2^53, of ones', `let s = 9007199254740992; ${LOOP} s += ones[i]; return s`, null],
    // (2^52 - 0.5 plus 1 is a tie, and rounds to even at each add: added once, the ones' sum rounds once)
    ['from a fraction under 2^52, of ones', `let s = 4503599627370495.5; ${LOOP} s += ones[i]; return s`, 'near'],
    ['from minus zero, of zeros', `let s = -0; ${LOOP} s += zeros[i]; return 1 / s`, null],
    ['over a count the caller gives', `let s = 0.5; for (let i = 0; i < n; i++) s += ia[i]; return s`, null, [0], [3], [67]],
    // (two sums in one loop, the second's start the one that must refuse the merge)
    ['two sums, the second from 2^53, of ones', `let s = 0, t = 9007199254740992; ${LOOP} { s += ia[i]; t += ones[i] } return (t - 9007199254740992) * 1000000 + s % 1000`, null],
  ]
  for (const [name, body, lanes, ...calls] of rows) {
    const src = head + `export let f = (n) => { ${body} }`
    for (const optimize of ownedLevels(2, 'speed')) for (const args of calls.length ? calls : [[]]) {
      const got = jz(src, { optimize }).exports.f(...args), want = oracle(src).f(...args), says = `${name} at ${optimize}${args.length ? ` over ${args[0]}` : ''}`
      // (a sum of n terms at 'speed': README, "Float results at 'speed'")
      if (lanes === 'near' && optimize === 'speed') ok(Math.abs(got - want) <= 67 * 2 ** -52 * want, `${says}: ${got} for ${want}`)
      else is(got, want, says)
    }
    if (lanes === true && ownedLevels('speed').length) {
      const text = funcWat(wat(src, { optimize: 'speed' }), 'f')
      ok(/i64x2\.add/.test(text), `${name}: 64-bit lanes at speed`)
    }
  }
})

// `Math.max(m, t[i])` over an integer typed array keeps its extreme in a float and folds at the
// elements' own width (superword.js furthest): sixteen bytes or eight shorts a vector, and four
// whole signed words, each exact in an f64. With its NaN canon and bare, where only arithmetic
// reads the extreme and the canon is gone (optimize/nan-canon.js): bare, the lift had no lanes.
test('vectorize: a float extreme of integer elements folds at their width, with its canon or bare', () => {
  const head = `const N = 67
const ia = new Int32Array(N), ua = new Uint8Array(N), sa = new Int16Array(N), wa = new Uint32Array(N)
for (let i = 0; i < N; i++) { ia[i] = (i * 2654435761) | 0; ua[i] = (i * 53 + 7) % 251; sa[i] = (i * 3737 + 11) % 60000 - 30000; wa[i] = (i * 2654435761) >>> 0 }
`
  const LOOP = 'for (let i = 0; i < N; i++)'
  // [name, body, the lanes' op at 'speed' (null: no lanes asked)]
  const rows = [
    ['a maximum of whole words', `let m = -Infinity; ${LOOP} m = Math.max(m, ia[i]); return m`, 'i32x4.max_s'],
    ['a minimum of whole words', `let m = Infinity; ${LOOP} m = Math.min(m, ia[i]); return m`, 'i32x4.min_s'],
    ['a maximum of bytes', `let m = -Infinity; ${LOOP} m = Math.max(m, ua[i]); return m`, 'i8x16.max_u'],
    ['a minimum of shorts', `let m = Infinity; ${LOOP} m = Math.min(m, sa[i]); return m`, 'i16x8.min_s'],
    ['a maximum of whole words kept by a test', `let m = -Infinity; ${LOOP} if (ia[i] > m) m = ia[i]; return m`, 'i32x4.max_s'],
    ['a minimum of bytes kept by a test', `let m = Infinity; ${LOOP} if (ua[i] < m) m = ua[i]; return m`, 'i8x16.min_u'],
    ['a maximum of whole words kept by a test, from a NaN', `let m = NaN; ${LOOP} if (ia[i] > m) m = ia[i]; return m`, null],
    ['a maximum of whole words from a NaN', `let m = NaN; ${LOOP} m = Math.max(m, ia[i]); return m`, null],
    ['a maximum of whole words that leaves the function as it is', `let m = -Infinity; ${LOOP} m = Math.max(m, ia[i]); return [m][0]`, null],
    ['a maximum of unsigned words', `let m = -Infinity; ${LOOP} m = Math.max(m, wa[i]); return m`, null],
    ['a maximum over no element', `let m = -Infinity; for (let i = 0; i < n; i++) m = Math.max(m, ia[i]); return m`, null, [0], [3], [67]],
  ]
  for (const [name, body, op, ...calls] of rows) {
    const src = head + `export let f = (n) => { ${body} }`
    for (const optimize of ownedLevels(2, 'speed')) for (const args of calls.length ? calls : [[]])
      is(jz(src, { optimize }).exports.f(...args), oracle(src).f(...args), `${name} at ${optimize}${args.length ? ` over ${args[0]}` : ''}`)
    if (op && ownedLevels('speed').length) ok(funcWat(wat(src, { optimize: 'speed' }), 'f').includes(op), `${name}: ${op} at speed`)
  }
})

// A reduction under a condition, `if (c) acc = acc OP x`, is the reduction of `c ? x : N`, N the
// op's neutral (folds.js taken, NEUTRAL): the lanes blend the operand with it by the test's mask.
// A count under a test of f64 elements (`if (a[i] > t) n++`) has an integer accumulator and a
// test in f64 lanes: its choice of two small integers is kept as floats, the count their float
// sum, exact in any order, and taken back to a word at the merge, at any level.
test('vectorize: a reduction under a condition lifts as the reduction of its masked operand', () => {
  const head = `const N = 67
const pa = [], wd = [], ta = new Float64Array(N), ia = new Int32Array(N)
for (let i = 0; i < N; i++) { pa.push(((i * 37 + 11) % 64) * 0.25 - 3); wd.push((i * 37 + 11) % 64 - 20); ta[i] = ((i * 29 + 5) % 64) * 0.5 - 7; ia[i] = (i * 37 + 11) % 64 - 20 }
`
  const LOOP = 'for (let i = 0; i < N; i++)'
  // [name, body, in lanes at 'speed', in lanes at level 2 (null: either)]
  const rows = [
    ['a sum where', `let s = 0.5; ${LOOP} if (pa[i] > 1) s += pa[i]; return s`, true, null],
    // (a plain array of integers: its cells are floats read as words, and a word order between them is the
    // cells' float order to the lanes, values.js asCells)
    ['a sum where over integer cells', `let s = 0; ${LOOP} if (wd[i] > 1) s += wd[i]; return s`, true, null],
    ['a count where over integer cells', `let n = 0; ${LOOP} if (wd[i] >= 3) n++; return n`, true, true],
    ['a count where two integer cells order', `let n = 0; for (let i = 0; i < N - 1; i++) if (wd[i] < wd[i + 1]) n++; return n`, null, null],
    ['a sum where the integer part of a fraction passes', `let s = 0.5; ${LOOP} if ((pa[i] | 0) > 1) s += pa[i]; return s`, null, null],
    ['a count where the integer part of a fraction passes', `let n = 0; ${LOOP} if ((pa[i] | 0) >= 1) n++; return n`, null, null],
    ['a sum where, a typed array', `let s = 0.5; ${LOOP} if (ta[i] < 3) s += ta[i] * 0.5; return s`, true, null],
    ['a sum taken where', `let s = 100; ${LOOP} if (pa[i] > 1) s -= pa[i]; return s`, true, null],
    ['a sum where not, by a ternary', `let s = 0.5; ${LOOP} s = pa[i] > 1 ? s : s + pa[i]; return s`, null, null],
    // (halved, so the product is exact in any order)
    ['a product where', `let p = 1; ${LOOP} if (pa[i] > 9) p *= 0.5; return p`, true, null],
    ['an integer xor where', `let x = 5; ${LOOP} if (ia[i] > 3) x ^= ia[i]; return x`, true, true],
    ['a count where', `let n = 0; ${LOOP} if (pa[i] > 1) n++; return n`, true, true],
    ['a count by three where, a typed array', `let n = 7; ${LOOP} if (ta[i] <= 2.5) n += 3; return n`, true, true],
    ['a count down where', `let n = 1000; ${LOOP} if (pa[i] > 1) n--; return n`, true, true],
    ['a count whose test reads the count', `let n = 0; ${LOOP} if (pa[i] > n) n++; return n`, false, false],
    ['a count by two million where', `let n = 0; ${LOOP} if (pa[i] > 1) n += 2000000; return n`, null, null],
    ['a count where an integer element as a float passes', `let n = 0; ${LOOP} if (ia[i] > 0.5) n++; return n`, null, null],
    ['a sum where between two bounds', `let s = 0.5; ${LOOP} if (pa[i] > 1 && pa[i] < 9) s += pa[i]; return s`, null, null],
  ]
  for (const [name, body, atSpeed, at2] of rows) {
    const src = head + `export let f = () => { ${body} }`
    for (const optimize of ownedLevels(2, 'speed')) {
      is(jz(src, { optimize }).exports.f(), oracle(src).f(), `${name} at ${optimize}`)
      const lanes = optimize === 2 ? at2 : atSpeed
      if (lanes !== null) is(/\$__simd_acc/.test(funcWat(wat(src, { optimize }), 'f')), lanes, `${name}: ${lanes ? 'in lanes' : 'no reduction in lanes'} at ${optimize}`)
    }
  }
})

// Several reductions in one loop lift side by side, each with its accumulators, a round of each
// a pass (superword.js gather): a sum beside a sum of squares, a minimum
// beside a maximum. An element the statements share arrives as a temp (`const x = a[i]`, or the
// load cache's: the first read tees it, the statements after read the local), which is the load
// where each reads it. They lift together or not at all: not where one reads another's
// accumulator, reads a local a later statement writes (the value of the pass before), is fed
// the counter alone, or takes another count of elements a round.
test('vectorize: several reductions in one loop lift side by side', () => {
  const head = `const N = 67
const pa = [], ta = new Float64Array(N), ia = new Int32Array(N), sa = new Int16Array(N)
for (let i = 0; i < N; i++) { pa.push(((i * 37 + 11) % 64) * 0.25 - 3); ta[i] = ((i * 29 + 5) % 64) * 0.5 - 7; ia[i] = (i * 37 + 11) % 64 - 20; sa[i] = (i * 53 + 7) % 3001 - 1500 }
let calls = 0
const bump = (v) => { calls++; return v }
`
  const LOOP = 'for (let i = 0; i < N; i++)'
  // [name, body, the loop's reductions in lanes at 'speed']
  const rows = [
    ['a sum and a sum of squares', `let s = 0, q = 0; ${LOOP} { s += pa[i]; q += pa[i] * pa[i] } return s * 3 + q`, true],
    ['a minimum and a maximum, the element read at each test', `let lo = Infinity, hi = -Infinity; ${LOOP} { if (pa[i] < lo) lo = pa[i]; if (pa[i] > hi) hi = pa[i] } return hi * 1000 + lo`, true],
    ['a minimum and a maximum of a temp', `let lo = Infinity, hi = -Infinity; ${LOOP} { const x = ta[i]; if (x < lo) lo = x; if (x > hi) hi = x } return hi * 1000 + lo`, true],
    ['Math.min and Math.max', `let lo = Infinity, hi = -Infinity; ${LOOP} { lo = Math.min(lo, pa[i]); hi = Math.max(hi, pa[i]) } return hi * 1000 + lo`, true],
    ['a sum, a sum of squares and a maximum', `let s = 0, q = 0, m = -Infinity; ${LOOP} { const x = pa[i]; s += x; q += x * x; if (x > m) m = x } return s * 3 + q + m * 1000`, true],
    ['two sums over two arrays', `let s = 0, t = 0; ${LOOP} { s += pa[i]; t += ta[i] * 0.5 } return s * 3 + t`, true],
    ['one that reads the other\'s accumulator', `let s = 0, q = 0; ${LOOP} { s += pa[i]; q += s * pa[i] } return q`, false],
    ['one that reads what a later statement writes', `let q = 0, prev = 1; ${LOOP} { q += prev * pa[i]; prev = pa[i] } return q`, false],
    ['a temp that reads an accumulator', `let s = 0, q = 0; ${LOOP} { const x = pa[i] + s * 0.5; s += x; q += x } return s * 3 + q`, false],
    // (the count is the module's, stepped by this function alone: its local while the loop runs,
    // plan/module-scalars.js, so the call spliced is a step of a local and the sums lift beside it)
    ['a temp made by a call that counts', `let s = 0, q = 0; ${LOOP} { const x = bump(pa[i]); s += x; q += x * x } return s * 3 + q + calls`, true],
    ['a call that counts beside a sum, its value kept', `let s = 0, last = 0; ${LOOP} { last = bump(pa[i]); s += pa[i] } return s * 3 + calls + last`, true],
    ['a float sum and a wrapping integer xor, eight elements a round and four', `let s = 0, x = 0; ${LOOP} { s += ta[i]; x ^= ia[i] } return s * 3 + x`, true],
    // (a maximum over short elements starts its lanes at the shorts' least: its prefix is skipped whole where no
    // strip runs, and the sum's with it, the two being one loop. Both take eight elements a round.)
    ['a short maximum from below its range beside a sum', `let m = -100000, s = 0; for (let i = 0; i < n; i++) { if (sa[i] > m) m = sa[i]; s += ta[i] } return m * 1000 + s`, true, [0], [5], [67]],
    ['a sum beside a short maximum from below its range', `let m = -100000, s = 0; for (let i = 0; i < n; i++) { s += ta[i]; if (sa[i] > m) m = sa[i] } return m * 1000 + s`, true, [0], [5], [67]],
  ]
  for (const [name, body, lanes, ...calls] of rows) {
    const src = head + `export let f = (n) => { ${body} }`
    for (const optimize of ownedLevels(2, 'speed')) for (const args of calls.length ? calls : [[]])
      is(jz(src, { optimize }).exports.f(...args), oracle(src).f(...args), `${name} at ${optimize}${args.length ? ` over ${args[0]}` : ''}`)
    if (ownedLevels('speed').length) is(/\$__simd_acc/.test(funcWat(wat(src, { optimize: 'speed' }), 'f')), lanes, `${name}: ${lanes ? 'in lanes' : 'no reduction in lanes'} at speed`)
  }
})

// A sum of whole Numbers rounds in no order while it stays within 2^53, so its lanes need no relaxed floats: elements
// the summary bounds (an array one map fills), from a start that is whole, else the loop as written. And a function
// inlined into a strip finds the locals it never sets at zero, as its call did.
test('vectorize: a sum of whole Numbers runs in lanes at the levels of exact floats', () => {
  const src = `const idx = Array.from({ length: 512 }, (_, i) => (i * 3 + 1) % 67)
export let around = (n) => { let s = 0; for (let i = 0; i < n; i++) s += idx[i & 511]; return s }
export let less = (n, s) => { const m = Math.min(n | 0, 512); for (let i = 0; i < m; i++) s -= idx[i]; return s }`
  const want = oracle(src), laned = (optimize, name) => /f64x2\.(?:add|sub)/.test(funcWat(wat(src, { optimize }), name))
  for (const optimize of ownedLevels(0, 2, 'speed')) {
    const got = jz(src, { optimize }).exports
    for (const n of [0, 1, 7, 64, 511]) {
      is(got.around(n), want.around(n), `around(${n}) at ${optimize}`)
      for (const s of [0, -0, 0.5, 1e15, 2 ** 53, NaN, -Infinity]) is(got.less(n, s), want.less(n, s), `less(${n}, ${s}) at ${optimize}`)
    }
  }
  for (const name of ['around', 'less']) is(laned(2, name), true, `${name} in lanes at level 2`)
})

// Whole terms are a word's sum only where every sum of the loop's is exact: beside a term that rounds they take
// their place in the loop's order, and several of a pass count together against 2^53.
test('vectorize: a sum of whole terms and others is the loop\'s, bit for bit', () => {
  const src = `const p = new Int32Array(64), q = new Uint8Array(64), a = new Float64Array(64)
for (let i = 0; i < 64; i++) { p[i] = Math.imul(i + 1, 0x9e3779b1); q[i] = i * 57; a[i] = (i * 37 % 23 - 11) * 0.1 }
export let after = (n, s) => { for (let i = 0; i < n; i++) { s += p[i]; s += a[i] } return s }
export let ahead = (n, s) => { for (let i = 0; i < n; i++) { s += a[i]; s += p[i] >>> 0 } return s }
export let under = (n, s) => { for (let i = 0; i < n; i++) { if (q[i] > 90) s += a[i]; s -= q[i] } return s }
export let two = (n, s) => { for (let i = 0; i < n; i++) { s += p[i] >>> 0; s += p[63 - i] >>> 0; s += q[i] } return s }`
  const want = oracle(src)
  for (const optimize of ownedLevels(0, 2, true, { level: 'speed', relaxedFloat: false })) {
    const got = jz(src, { optimize }).exports
    for (const name of ['after', 'ahead', 'under', 'two']) for (const n of [0, 1, 7, 8, 40, 64]) for (const s of [0, -0, 0.3, 1e15 + 0.5, 2 ** 53 - 2 ** 32 * n, 2 ** 53 - 2 ** 32 * n * 1.6, -(2 ** 53)])
      is(got[name](n, s), want[name](n, s), `${name}(${n}, ${s}) at ${JSON.stringify(optimize)}`)
  }
})

// A pass that does one thing to several elements side by side is as many passes of one (reroll.js): its strips read and
// store whole vectors, no lane sorted from another, whatever each copy's locals are named; a pass whose elements stand
// at an index of its own is a strip by itself. Copies unlike in one thing stay a pass.
test('vectorize: copies side by side in a pass run as passes of one', () => {
  const src = `const q = new Uint8Array(4096), r = new Uint8Array(4096), a = new Float64Array(4096), b = new Float64Array(4096)
export let init = () => { for (let i = 0; i < 4096; i++) { q[i] = i * 57; a[i] = (i * 37 % 23 - 11) * 0.375 } }
export let sum = () => { let h = 0; for (let i = 0; i < 4096; i++) h = Math.imul(h, 31) + r[i] + b[i] * 8 | 0; return h }
export let shade = () => { for (let i = 0; i < 1024; i++) { const o = i * 4; r[o] = q[o] >> 1; r[o + 1] = q[o + 1] >> 1; r[o + 2] = q[o + 2] >> 1; r[o + 3] = q[o + 3] >> 1 } }
export let lens = () => { for (let i = 0; i < 1024; i++) { const o = i * 4, s = (i * 37 & 1023) * 4; let x = q[s], y = q[s + 1], z = q[s + 2], w = q[s + 3]; if (x > 99) x = 99; if (y > 99) y = 99; if (z > 99) z = 99; if (w > 99) w = 99; r[o] = x; r[o + 1] = y; r[o + 2] = z; r[o + 3] = w } }
export let point = (g) => { for (let i = 0; i < 2048; i++) { const x = a[2 * i], y = a[2 * i + 1]; b[2 * i] = x * x - g; b[2 * i + 1] = y * y - g } }
export let swap = () => { for (let i = 0; i < 1024; i++) { const o = i * 4; r[o] = q[o + 2]; r[o + 1] = q[o + 1]; r[o + 2] = q[o]; r[o + 3] = q[o + 3] } }`
  const names = ['shade', 'lens', 'point', 'swap']
  for (const optimize of ownedLevels(0, 2, 'speed')) {
    const got = jz(src, { optimize }).exports, want = oracle(src)
    for (const name of names) { for (const m of [got, want]) { m.init(); m[name](0.3) } is(got.sum(), want.sum(), `${name} at ${optimize}`) }
  }
  for (const optimize of ownedLevels(2, 'speed')) for (const name of ['shade', 'lens', 'point']) {
    const body = funcWat(wat(src, { optimize }), name)
    ok(/v128\.load/.test(body) && !/i8x16\.shuffle|load8|store8/.test(body.slice(body.indexOf('v128'), body.lastIndexOf('v128'))), `${name} at ${optimize}: whole vectors, none sorted`)
  }
})

// A word a counted loop inside the pass sums is held in halves where all its trips' terms stay within them, signed or
// not, and in words one term past: rows of the greatest and the least elements, over counts on both sides of the ends.
test('vectorize: a sum a counted loop of the pass takes is held in the lanes it fits', () => {
  const EL = { Uint8Array: [255, 0], Int8Array: [127, -128], Int16Array: [32767, -32768], Uint16Array: [65535, 0] }
  const counts = { Uint8Array: [3, 128, 129, 257, 258], Int8Array: [3, 256, 257, 258], Int16Array: [1, 2, 3], Uint16Array: [1, 2, 3] }
  for (const T in EL) for (const k of counts[T]) for (const op of ['+=', '-=']) {
    const src = `const a = new ${T}(${k + 64}), o = new Int32Array(64), b = new Uint8Array(64), h = new Int16Array(64)
export let f = (n, v, j) => { for (let i = 0; i < a.length; i++) a[i] = v; a[j] = 5
  for (let i = 0; i < n; i++) { let s = 1; for (let k = 0; k < ${k}; k++) s ${op} a[i + k]; b[i] = s / 3; h[i] = s >> 1 }
  for (let i = 0; i < n; i++) { let s = 0; for (let k = ${k}; k > 0; k--) { s ${op} a[i + k - 1]; if (k & 1) s ${op} a[i] } o[i] = s; b[i] ^= s }
  let r = 0; for (let i = 0; i < 64; i++) r = Math.imul(r, 31) + o[i] + b[i] * 3 + h[i] | 0
  return r }`
    for (const optimize of ownedLevels(0, 2, 'speed')) {
      const got = jz(src, { optimize }).exports.f, want = oracle(src).f
      for (const n of [7, 16, 64]) for (const v of EL[T]) for (const j of [0, 40]) is(got(n, v, j), want(n, v, j), `${T} by ${k}, ${op}: f(${n}, ${v}, ${j}) at ${optimize}`)
    }
  }
  if (!ownedLevels('speed').length) return
  const sums = (k) => { const w = wat(`const a = new Uint8Array(4096), b = new Uint8Array(2048); export let f = () => { for (let i = 0; i < 2048; i++) { let s = 0; for (let k = 0; k < ${k}; k++) s += a[i + k]; b[i] = s >> 4 } return b[3] }`, { optimize: 'speed' }); return /i16x8\.add/.test(w) && !/i32x4\.add/.test(w) }
  is(sums(20), true, 'twenty bytes in halves')
  is(sums(300), false, 'three hundred in words')
})

// A run known to be short is weighed whole (cost-model.js runCost): what is set ahead of its strips and landed past
// them, and the passes they leave. Three rows of three neighbours stay as written, where one strip of two rows and the
// third alone took 1.11 of the time; a sum of eleven is taken two at a time, 0.64 of it where eight took 1.09.
test('vectorize: a short run is weighed with its ends and the passes its strips leave', () => {
  const head = `const A = new Float64Array(256), I = new Int32Array(256), U = new Uint8Array(256)
for (let i = 0; i < 256; i++) { A[i] = ((i * 37 + 11) % 64) * 0.25 - 3; I[i] = (i * 29 + 5) % 200; U[i] = i * 53 }
`
  const bodies = {
    sum: (T) => `let s = 0; for (let i = 0; i < ${T}; i++) s += A[o + i]; return s`,
    words: (T) => `let s = 0; for (let i = 0; i < ${T}; i++) s += I[o + i]; return s`,
    bytes: (T) => `let s = 0.5; for (let i = 0; i < ${T}; i++) s += U[o + i]; return s`,
    gathered: (T) => `let s = 0; for (let i = 0; i < ${T}; i++) s += A[I[o + i]] * 0.5; return s`,
    most: (T) => `let m = -100; for (let i = 0; i < ${T}; i++) if (A[o + i] > m) m = A[o + i]; return m`,
    near: (T) => `const x = o * 0.37, y = o * 0.73, ix = Math.floor(x), iy = Math.floor(y); let m = Infinity
      for (let j = -1; j < ${T} - 1; j++) for (let i = -1; i <= 1; i++) {
        const cx = ix + i, cy = iy + j, k = ((cx & 15) * 8 + (cy & 7)) * 2, d = cx + A[k] - x, e = cy + A[k + 1] - y, q = d * d + e * e; if (q < m) m = q } return m`,
  }
  const source = (name, T) => head + `export let f = (o) => { ${bodies[name](T)} }`
  for (const optimize of ownedLevels(2, 'speed')) for (const name in bodies) for (const T of [1, 3, 5, 9, 11, 16, 23, 40, 41]) {
    const src = source(name, T), got = jz(src, { optimize }).exports.f, want = oracle(src).f
    for (const o of [0, 3, 77]) is(got(o), want(o), `${name} of ${T} from ${o} at ${optimize}`)
  }
  if (!ownedLevels('speed').length) return
  const body = (name, T) => funcWat(wat(source(name, T), { optimize: 'speed' }), 'f')
  is(/v128\.load/.test(body('near', 3)), false, 'three rows of three as written')
  is(/v128\.load/.test(body('near', 24)), true, 'and in lanes where there are more of them')
  // (a sum in another order than the loop's has a quarter of the time to save: eleven terms run alike either way)
  is([11, 16].map(T => /f64x2\.add/.test(body('sum', T))), [false, true], 'a sum of sixteen in lanes, of eleven as written')
})

test('vectorize: a function in a strip starts from locals at zero', () => {
  const src = `const at = (a, x) => { let h = 0; for (let g = 0; g < 3; g++) h += a[(x + g) & 7] * (g + 1); return h }
const pick = (x) => { let h = 0; return x > 3 ? (h = x * 2) + h : h - 1 }
export let f = (n) => {
  const a = new Uint8Array(8), out = new Float64Array(n)
  for (let i = 0; i < 8; i++) a[i] = i * 31
  let s = 0
  for (let i = 0; i < n; i++) s += at(a, i * 5)
  for (let i = 0; i < n; i++) out[i] = pick((i * 7) % 6)
  for (let i = 0; i < n; i++) s = s * 3 % 1009 + out[i]
  return s
}`
  const want = oracle(src).f
  for (const optimize of ownedLevels(0, 2, 'speed', 'size')) for (const n of [0, 1, 5, 40]) is(jz(src, { optimize }).exports.f(n), want(n), `f(${n}) at ${optimize}`)
})

// A row the pass around the loop reads, its block found behind its forward word in every pass of the loop
// (`rows.forEach(r => r.forEach(…))`): the loop stores nothing, so the block is one, found once ahead of the
// strips and where a pass is known to run. Rows empty, short, and moved by their growth after they were put
// into `rows`.
test('vectorize: a fold over a row whose block each pass finds again lifts', () => {
  const head = `const rows = []
export let init = () => {
  for (let j = 0; j < 9; j++) { const r = []; rows.push(r); for (let i = 0; i < j * 5; i++) r.push(((i * 37 + j) % 64) * 0.25 - 3) }
}
`
  // [name, body, in lanes at level 2 (null: either)]
  const rows = [
    ['a sum', 'let s = 0; rows.forEach(r => { r.forEach(x => { s += x }) }); return s', null],
    ['a sum by reduce', 'return rows.reduce((s, r) => r.reduce((t, x) => t + x, s), 0)', null],
    ['a maximum', 'let m = -100; rows.forEach(r => { r.forEach(x => { if (x > m) m = x }) }); return m', null],
    ['a count', 'let n = 0; rows.forEach(r => { r.forEach(x => { if (x > 7) n++ }) }); return n', true],
    ['a sum and the last element', 'let s = 0, l = 0; rows.forEach(r => { r.forEach(x => { s += x; l = x }) }); return s * 100 + l', null],
    ['a sum by the counter', 'let s = 0; rows.forEach(r => { r.forEach((x, i) => { s += x * i }) }); return s', null],
  ]
  for (const [name, body, lanes] of rows) {
    const src = head + `export let f = () => { ${body} }`, want = oracle(src)
    want.init()
    for (const optimize of ownedLevels(2, 'speed')) {
      const got = jz(src, { optimize }).exports
      got.init()
      is(got.f(), want.f(), `${name} at ${optimize}`)
      if (lanes != null || optimize === 'speed') is(/\$__simd_loop/.test(funcWat(wat(src, { optimize }), 'f')), true, `${name}: in lanes at ${optimize}`)
    }
  }
})

// A float extreme kept by a test (`if (a[i] > m) m = a[i]`, its ternary, the element read once
// into a temp) is the pseudo-maximum of its lanes (f64x2.pmax, superword.js furthest): four accumulators to
// the round at the speed tier, since one carries a compare and a select from round to round where
// the loop as written carries a branch that predicts (79 ns over 256 elements with one, the loop
// 73, four 25). Over a plain array as over a typed one: a plain array's read stages its base in
// a temp of its own, which made the test's read and the store's two reads, and the temp is
// dissolved ahead of the recognizers where nothing reads it (vectorize/access.js dissolveDeadTees).
test('vectorize: a float extreme kept by a test lifts over a plain array, four accumulators at the speed tier', () => {
  const head = `const N = 67
const pa = [], ta = new Float64Array(N)
for (let i = 0; i < N; i++) { pa.push(((i * 37 + 11) % 64) * 0.25 - 3); ta[i] = ((i * 29 + 5) % 64) * 0.5 - 7 }
`
  const LOOP = 'for (let i = 0; i < N; i++)'
  const rows = [
    ['a plain array\'s maximum, the element read twice', `let m = -Infinity; ${LOOP} if (pa[i] > m) m = pa[i]; return m`],
    ['a plain array\'s maximum, the element read once', `let m = -Infinity; ${LOOP} { const x = pa[i]; if (x > m) m = x } return m`],
    ['a plain array\'s maximum by a ternary', `let m = -Infinity; ${LOOP} m = pa[i] > m ? pa[i] : m; return m`],
    ['a plain array\'s minimum from its first element', `let m = pa[0]; for (let i = 1; i < N; i++) if (pa[i] < m) m = pa[i]; return m`],
    ['a typed array\'s maximum', `let m = -Infinity; ${LOOP} if (ta[i] > m) m = ta[i]; return m`],
  ]
  for (const [name, body] of rows) {
    const src = head + `export let f = () => { ${body} }`
    for (const optimize of ownedLevels(2, 'speed')) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `${name} at ${optimize}`)
    if (!ownedLevels('speed').length) continue
    const text = funcWat(wat(src, { optimize: 'speed' }), 'f')
    ok(/f64x2\.pm(ax|in)/.test(text) && /v128\.load/.test(text), `${name}: in lanes at speed`)
    ok(/\$__simd_acc\d+_3/.test(text), `${name}: four accumulators`)
  }
})

// An integer element's sum into a Number that starts at a fraction converts its elements in lanes and
// adds them in the loop's order, beside whatever else the pass sums: no sum of it is a word's, as one
// from a whole Number is (superword.js `exact`). Below the speed tier too: two converted at once are one op,
// where one alone is two on x64 (cost-model.js isLighter).
test('vectorize: an integer element\'s sum from a fraction converts in lanes', () => {
  const head = `const N = 67
const ia = new Int32Array(N), ib = new Int32Array(N), ua = new Uint16Array(N), fa = new Float32Array(N)
for (let i = 0; i < N; i++) { ia[i] = (i * 37 + 11) % 64 - 20; ib[i] = (i * 29 + 5) % 32 - 9; ua[i] = (i * 53 + 7) % 60000; fa[i] = ((i * 37 + 11) % 64) * 0.25 - 3 }
`
  const LOOP = 'for (let i = 0; i < N; i++)'
  // [name, body, whether level 2 leaves the loop as written: an element narrower than a word is widened first]
  const rows = [
    ['an Int32Array\'s sum', `let s = 0.5; ${LOOP} s += ia[i]; return s`],
    ['a Uint16Array\'s sum into a fraction', `let s = 0.5; ${LOOP} s += ua[i]; return s`, true],
    ['two sums of integer elements', `let s = 0.5, t = 0.25; ${LOOP} { s += ia[i]; t += ib[i] } return s * 3 + t`],
    ['a sum of products of integer elements', `let s = 0.5; ${LOOP} s += ia[i] * ib[i]; return s`],
    ['a sum of an integer element and a float', `let s = 0.5, t = 0.25; ${LOOP} { s += ia[i]; t += fa[i] * 0.5 } return s * 3 + t`],
    ['an f32 element\'s sum', `let s = 0.5; ${LOOP} s += fa[i]; return s`],
  ]
  for (const [name, body, scalar = false] of rows) {
    const src = head + `export let f = () => { ${body} }`
    for (const optimize of ownedLevels(2, 'speed')) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `${name} at ${optimize}`)
    if (ownedLevels(2).length) is(/f64x2\.(convert_low|promote_low)/.test(funcWat(wat(src, { optimize: 2 }), 'f')), !scalar, `${name}: ${scalar ? 'left as written' : 'converted in lanes'} at level 2`)
  }
})

// A reduction read whichever side holds its accumulator, and a sum taken from it: `s = a[i] + s`
// is `s += a[i]`, every op of the table commuting, and `s -= a[i]` is the sum of the cells taken
// from `s` once, so the lanes subtract from zero and the merge adds (optimize/vectorize/folds.js
// taken). `s = a[i] - s` is neither: each round negates what the rounds before it made.
// And over a plain array the general address proof reads through the temp a read stages its base
// in: the cell before the counter lifts as over a typed array.
// The floats are quarters, whose sums are exact in any order.
test('vectorize: a reduction lifts with its accumulator on either side, and as a sum taken from it', () => {
  const head = `const N = 67
const fa = new Float64Array(N), ia = new Int32Array(N), ua = new Uint8Array(N), pa = []
for (let i = 0; i < N; i++) { fa[i] = ((i * 37 + 11) % 64) * 0.25 - 3; ia[i] = (i * 37 + 11) % 64 - 20; ua[i] = (i * 53 + 7) % 251; pa.push(((i * 29 + 5) % 64) * 0.5 - 7) }
`
  const LOOP = 'for (let i = 0; i < N; i++)'
  // [name, body, in lanes at 'speed', in lanes at level 2 (null: either)]
  const rows = [
    ['a float sum taken from', `let s = 100; ${LOOP} s -= fa[i]; return s`, true, null],
    ['a wrapping integer sum taken from', `let s = 100; ${LOOP} s = (s - ia[i]) | 0; return s`, true, true],
    ['a byte sum taken from', `let s = 100; ${LOOP} s -= ua[i]; return s`, true, null],
    ['a plain array\'s float sum taken from', `let s = 100; ${LOOP} s -= pa[i]; return s`, true, null],
    ['a float sum, the accumulator on the right', `let s = 0.5; ${LOOP} s = fa[i] + s; return s`, true, null],
    ['an integer xor, the accumulator on the right', `let x = 5; ${LOOP} x = ia[i] ^ x; return x`, true, true],
    ['a difference from the accumulator on the right', `let s = 0.5; ${LOOP} s = fa[i] - s; return s`, false, false],
    ['a plain array\'s cell before the counter', `let s = 0; for (let i = 1; i < N; i++) s += pa[i - 1]; return s`, true, null],
    // (the reductions' own address fold takes the cell a constant before the counter, shifted or, over bytes, not)
    ['a byte sum of the cell before the counter', `let s = 0; for (let i = 1; i < N; i++) s += ua[i - 1]; return s`, true, true],
    ['a byte sum of the cell after the counter', `let s = 0; for (let i = 0; i < N - 1; i++) s += ua[i + 1]; return s`, true, true],
    ['a wrapping integer sum of the cell three before the counter', `let s = 0; for (let i = 3; i < N; i++) s = (s + ia[i - 3]) | 0; return s`, true, true],
    ['a byte sum from the far end', `let s = 0; ${LOOP} s += ua[N - 1 - i]; return s`, null, null],
    ['a plain array\'s cell two before the counter, counting down', `let s = 0; for (let i = N - 1; i >= 2; i--) s += pa[i - 2]; return s`, true, null],
  ]
  for (const [name, body, atSpeed, at2] of rows) {
    const src = head + `export let f = () => { ${body} }`
    for (const optimize of ownedLevels(2, 'speed')) {
      is(jz(src, { optimize }).exports.f(), oracle(src).f(), `${name} at ${optimize}`)
      const lanes = optimize === 2 ? at2 : atSpeed
      if (lanes !== null) is(/v128|[if]\d+x\d+\./.test(funcWat(wat(src, { optimize }), 'f')), lanes, `${name}: ${lanes ? 'in lanes' : 'no lanes'} at ${optimize}`)
    }
  }
})

// The preamble runs twice, cloned ahead of the strips and again by the block as written: a set
// the loop writes, or one that reads a local the loop writes, computes another value the second
// time, and the block is no scaffold (scaffold.js preambleOf).
test('vectorize: a preamble that sets or reads a local the loop writes is no scaffold', () => {
  const block = (pre) => ['block', '$b',
    pre,
    ['loop', '$l',
      ['br_if', '$b', ['i32.eqz', ['i32.lt_s', ['local.get', '$i'], ['local.get', '$n']]]],
      ['local.set', '$s', ['f64.add', ['local.get', '$s'], ['f64.load', ['i32.add', ['local.get', '$p'], ['i32.shl', ['local.get', '$i'], ['i32.const', 3]]]]]],
      ['local.set', '$i', ['i32.add', ['local.get', '$i'], ['i32.const', 1]]],
      ['br', '$l']]]
  const opts = { allowPreamble: true, allowInlinedLi: true }
  ok(matchBlockLoop(block(['local.set', '$p', ['i32.wrap_i64', ['i64.reinterpret_f64', ['local.get', '$x']]]]), opts), 'an invariant base: a scaffold')
  is(matchBlockLoop(block(['local.set', '$i', ['i32.const', 0]]), opts), null, 'the counter set')
  is(matchBlockLoop(block(['local.set', '$q', ['local.tee', '$s', ['f64.const', 0]]]), opts), null, 'the accumulator teed')
  is(matchBlockLoop(block(['local.set', '$p', ['i32.add', ['local.get', '$i'], ['i32.const', 8]]]), opts), null, 'a base read off the counter')
  is(matchBlockLoop(block(['local.set', '$n', ['i32.trunc_sat_f64_s', ['local.get', '$s']]]), opts), null, 'a bound read off the accumulator')
})

test('vectorize: f64 reduction unrolls to N accumulators under reduceUnroll', () => {
  // A reduction's accumulator is a latency chain (each add waits on the prior).
  // reduceUnroll lifts it to 4 INDEPENDENT f64x2 accumulators (ILP / latency hiding),
  // combined before the horizontal fold — a size↔speed trade enabled at level 3 /
  // 'speed'. It is deterministic (just wider reassociation), and with integer-valued
  // data the sum is exact regardless of order ⇒ still matches the scalar oracle.
  const src = `
    export const main = () => {
      const N = 1000
      const a = new Float64Array(N), b = new Float64Array(N)
      for (let i = 0; i < N; i++) { a[i] = i % 7; b[i] = i % 5 }
      let s = 0
      for (let i = 0; i < N; i++) s += a[i] * b[i]
      return s
    }
  `
  const UNROLL = { optimize: { vectorizeLaneLocal: true, watr: true, reduceUnroll: true, relaxedFloat: true } }
  is(runVec(src, UNROLL).main(), runVec(src, NOVEC).main())   // correct despite reassociation
  is(runVec(src, SIMD_RELAXED).main(), runVec(src, NOVEC).main()) // single-acc oracle also matches
  is(accumulators(wat(src, UNROLL)), 4, 'reduceUnroll → independent accumulators')
  is(accumulators(wat(src, AT2(SIMD_RELAXED))), 1, "level 2's reduce stays single-accumulator")
})

test('vectorize: unrolled accumulators shift a load whose element offset rides its memarg', () => {
  // `a[i + 1]` folds its constant to `offset=8`: accumulator k reads offset=8+16k, never an
  // address built from the memarg text (the wasm then fails validation).
  const src = `
    export const main = (n) => {
      const a = new Float64Array(64)
      for (let i = 0; i < 64; i++) a[i] = (i * 37) % 23
      let s = 0, i = 0
      while (i < n - 1) { s += (a[i + 1] - a[i]) * (a[i + 1] - a[i]); i++ }
      return s
    }
  `
  const UNROLL = { optimize: { vectorizeLaneLocal: true, watr: true, reduceUnroll: true, relaxedFloat: true } }
  for (const n of [0, 2, 9, 33, 64]) is(runVec(src, UNROLL).main(n), runVec(src, NOVEC).main(n))
  is(accumulators(wat(src, UNROLL)), 4, 'reduceUnroll → independent accumulators')
})

test('vectorize: stencil (a[i] depends on a[i-1]) must NOT lift', () => {
  const src = `
    export const main = () => {
      const N = 256
      const a = new Int32Array(N)
      for (let i = 0; i < N; i++) a[i] = (i * 3 + 1) | 0
      for (let i = 1; i < N; i++) a[i] = (a[i] + a[i - 1]) | 0
      let h = 0 | 0
      for (let i = 0; i < N; i++) h = (h ^ a[i]) | 0
      return h | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
})

test('vectorize: Uint8Array bitwise XOR lifts to i8x16 / v128.xor', () => {
  const src = `
    export const main = () => {
      const N = 256
      const a = new Uint8Array(N)
      for (let i = 0; i < N; i++) a[i] = (i + 1) & 0xff
      for (let i = 0; i < N; i++) a[i] = (a[i] ^ 0x5a) | 0
      let h = 0; for (let i = 0; i < N; i++) h = (h * 31 + a[i]) | 0
      return h | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  { const w = wat(src, SIMD_OPT); ok(/v128\.load/.test(w) && /v128\.xor/.test(w), 'expected v128.load + v128.xor') }
})

test('vectorize: Uint8Array shl lifts to i8x16.shl', () => {
  const src = `
    export const main = () => {
      const N = 256
      const a = new Uint8Array(N)
      for (let i = 0; i < N; i++) a[i] = i
      for (let i = 0; i < N; i++) a[i] = (a[i] << 2) | 0
      let h = 0; for (let i = 0; i < N; i++) h = (h ^ a[i]) | 0
      return h | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  ok(/i8x16\.shl/.test(wat(src, SIMD_OPT)), 'expected i8x16.shl')
})

test('vectorize: Uint16Array mul lifts to i16x8.mul', () => {
  const src = `
    export const main = () => {
      const N = 512
      const a = new Uint16Array(N)
      for (let i = 0; i < N; i++) a[i] = i
      for (let i = 0; i < N; i++) a[i] = Math.imul(a[i], 17) & 0xffff
      let h = 0; for (let i = 0; i < N; i++) h = (h + a[i]) | 0
      return h | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  ok(/i16x8\.mul/.test(wat(src, SIMD_OPT)), 'expected i16x8.mul')
})

test('vectorize: Uint8Array right shift lifts as a shift of bytes (bit-exact)', () => {
  // The shifted word is a byte zero-extended, so the byte's own logical shift is it.
  const src = `
    export const main = () => {
      const N = 256
      const a = new Uint8Array(N)
      for (let i = 0; i < N; i++) a[i] = i
      for (let i = 0; i < N; i++) a[i] = (a[i] >>> 1) | 0
      let h = 0; for (let i = 0; i < N; i++) h = (h ^ a[i]) | 0
      return h | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  ok(/i8x16\.shr_u/.test(wat(src, SIMD_OPT)), 'sixteen bytes shifted at once')
})

// reduction (horizontal fold) cases

test('vectorize: i32 xor reduction lifts to v128.xor + lane extracts', () => {
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Int32Array(N)
      for (let i = 0; i < N; i++) a[i] = (i * 31) | 0
      let s = 0
      for (let i = 0; i < N; i++) s = (s ^ a[i]) | 0
      return s | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  const w = wat(src, SIMD_OPT)
  ok(/v128\.xor/.test(w) && /i32x4\.extract_lane/.test(w),
    'expected v128.xor and lane extracts')
})

test('vectorize: i32 or / and reductions both lift', () => {
  const orSrc = `
    export const main = () => {
      const a = new Int32Array(1024)
      for (let i = 0; i < 1024; i++) a[i] = i & 0xff
      let s = 0
      for (let i = 0; i < 1024; i++) s = (s | a[i]) | 0
      return s | 0
    }
  `
  const andSrc = `
    export const main = () => {
      const a = new Int32Array(1024)
      for (let i = 0; i < 1024; i++) a[i] = ~i
      let s = -1 | 0
      for (let i = 0; i < 1024; i++) s = (s & a[i]) | 0
      return s | 0
    }
  `
  is(runVec(orSrc, SIMD_OPT).main(), runVec(orSrc).main())
  is(runVec(andSrc, SIMD_OPT).main(), runVec(andSrc).main())
  ok(/v128\.or/.test(wat(orSrc, SIMD_OPT)), 'or reduction → v128.or')
  ok(/v128\.and/.test(wat(andSrc, SIMD_OPT)), 'and reduction → v128.and')
})

test('vectorize: f64 sum reduction lifts (associativity tolerated)', () => {
  // Inputs where reorder of f64 add is exact (small integers stored as doubles
  // add associatively up to N * max < 2^53).
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = i
      let s = 0
      for (let i = 0; i < N; i++) s += a[i]
      return s | 0
    }
  `
  is(runVec(src, SIMD_RELAXED).main(), runVec(src).main())
  ok(/f64x2\.add/.test(wat(src, SIMD_RELAXED)), 'expected f64x2.add')
  ok(!/f64x2\.add/.test(wat(src, SIMD_OPT)), 'not without relaxedFloat')
})

test('vectorize: i32 product (Math.imul) reduction lifts to i32x4.mul (exact mod 2^32)', () => {
  // Integer mul is associative+commutative mod 2^32, so the vectorized product
  // equals the scalar product bit-for-bit even as it wraps.
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Int32Array(N)
      for (let i = 0; i < N; i++) a[i] = (i % 6) + 1
      let p = 1
      for (let i = 0; i < N; i++) p = Math.imul(p, a[i])
      return p | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  ok(/i32x4\.mul/.test(wat(src, SIMD_OPT)), 'expected i32x4.mul')
})

test('vectorize: f64 product reduction lifts to f64x2.mul', () => {
  // Powers of two multiply exactly in any order ⇒ no ulp drift between the
  // vectorized and scalar fold; product is exactly 1.0.
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = (i & 1) ? 2 : 0.5
      let p = 1
      for (let i = 0; i < N; i++) p *= a[i]
      return (p * 1024) | 0
    }
  `
  is(runVec(src, SIMD_RELAXED).main(), runVec(src).main())
  is(runVec(src, SIMD_RELAXED).main(), 1024)
  ok(/f64x2\.mul/.test(wat(src, SIMD_RELAXED)), 'expected f64x2.mul')
})

test('vectorize: a shared lane temporary needs one dominating assignment', () => {
  compile('export const ready = () => 0')
  const load = base => `(f64.load (i32.add (i32.const ${base}) (i32.shl (local.get $i) (i32.const 3))))`
  for (const mode of ['shared', 'reassigned', 'read-before-write', 'live-out']) {
    const condition = mode === 'read-before-write' ? '(local.get $t)' : `(local.tee $t ${load(1024)})`
    const value = mode === 'reassigned' ? `(local.tee $t ${load(2048)})`
      : mode === 'read-before-write' ? `(local.tee $t ${load(1024)})` : '(local.get $t)'
    const source = `(module (memory (export "memory") 1)
      (func (export "f") (param $n i32) (result f64) (local $i i32) (local $m f64) (local $t f64)
        (local.set $m (f64.const 1))
        (block $break (loop $loop
          (br_if $break (i32.eqz (i32.lt_s (local.get $i) (local.get $n))))
          (local.set $m (if (result f64) (f64.gt ${condition} (local.get $m))
            (then ${value}) (else (local.get $m))))
          (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $loop)))
        ${mode === 'live-out' ? '(f64.add (local.get $m) (local.get $t))' : '(local.get $m)'}))`
    const scalar = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(parseWat(source)))).exports
    const tree = parseWat(source)
    vectorizeLaneLocal(tree.find(n => n[0] === 'func'), { relaxedFloat: true, multiAcc: true })
    const lifted = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(tree))).exports
    for (const values of [Array(8).fill(0), [2, 3, 4, 5, NaN, 7, 8, 9], Array(8).fill(0)]) {
      for (const e of [scalar, lifted]) {
        new Float64Array(e.memory.buffer, 1024, 8).set(values)
        new Float64Array(e.memory.buffer, 2048, 8).set([2, 3, 4, 5, 6, 7, 8, 9])
      }
      for (const n of [0, 1, 2, 3, 4, 7, 8, 8, 0]) is(lifted.f(n), scalar.f(n), `${mode}, count ${n}`)
    }
    if (mode === 'shared') ok(JSON.stringify(tree).includes('f64x2.pmax'), 'a shared dominating load still vectorizes')
  }
})

// relaxedSimd:false takes the opcodes alone: the speed tier's precision trade (relaxedFloat,
// the lift's relaxF32) stays, a pmax reduction emitted as at 'speed'.
test('vectorize: relaxedSimd:false keeps the speed tier\'s pmax reduction', () => {
  if (onKernel()) return
  const peak = `export const main = () => { const a = new Float64Array(999); for (let i = 0; i < 999; i++) a[i] = Math.sin(i * 1.3) * 1000; let m = a[0]; for (let i = 1; i < 999; i++) m = a[i] > m ? a[i] : m; return m }`
  // (without the trade a maximum that comes out a zero is found again by the loop as written)
  const twice = (o) => /f64\.eq/.test(funcWat(wat(peak, o), 'main'))
  is([twice({ optimize: { level: 'speed', relaxedFloat: false } }), twice(SPEED)], [true, false], 'the sign of a zero is the precision trade')
  is(wat(peak, SPEED_STRICT), wat(peak, SPEED), 'the max reduction as at speed')
  ok(/f64x2\.pmax/.test(wat(peak, SPEED_STRICT)), 'f64x2.pmax')
  is(runVec(peak, SPEED_STRICT).main(), oracle(peak).main(), 'and answers as the host')
})

test('vectorize: reduction recognition only removes the missing-element sentinel check', () => {
  const x = ['local.get', '$x'], acc = ['local.get', '$m'], hole = atomNanHex(ATOM.UNDEF)
  for (const bits of [hole, '0x3FF0000000000000', '0x7FF0000000000000', '0']) {
    const value = ['select', ['f64.const', 'nan'], x, ['i64.eq', ['i64.reinterpret_f64', x], ['i64.const', bits]]]
    const reduction = ['select', value, acc, ['f64.gt', x, acc]]
    const { folds } = foldsOf([['local.set', '$m', reduction]], ['$m'], new Map([['$x', 'f64'], ['$m', 'f64']]))
    is(folds.get('$m')?.op === 'max', bits === hole, `${bits}: only a missing slot is normalization`)
  }
})

test('vectorize: a conditional-store max lifts through the load cache\'s tee and a value read\'s hole test', () => {
  // `if (a[i] > m) m = a[i]` reaches the recognizer in two more shapes: the load cache
  // shares the element between the compare and the store as one tee'd temp (declared
  // `(local.set $t 0)`, filled `(local.tee $t LOAD)`, read `(local.get $t)`), and an
  // element read as a value carries its hole test, `select(nan, x, x is hole)`, while the
  // compare read it bare.
  const shared = `const a = new Float64Array(1000)
    export const main = () => { for (let i = 0; i < 1000; i++) a[i] = Math.sin(i * 1.3) * 1000
      a[500] = NaN; let i = 0, m = 1; while (i < 1000) { if (a[i] > m) m = a[i]; i++ } return (m * 1000) | 0 }`
  const resized = `let a
    export let resize = (n) => { a = new Float64Array(n); for (let i = 0; i < n; i++) a[i] = Math.cos(i * 0.9) * 500; a[70] = NaN }
    export let main = (n) => { let i = 0, m = 1; while (i < n) { if (a[i] > m) m = a[i]; i++ } return (m * 1000) | 0 }`
  const peak = (src, opt) => { const e = runVec(src, opt); e.resize?.(777); return e.main(777) }
  for (const [name, src] of [['the shared read', shared], ['the value read of a resized array', resized]]) {
    is(peak(src, SPEED), peak(src, SPEED_SCALAR), `${name}: bit-exact (NaN ignored)`)
    ok(/f64x2\.pmax/.test(wat(src, SPEED)), `${name}: → f64x2.pmax`)
  }
  for (const opts of [SPEED, SPEED_SCALAR]) {
    const native = oracle(resized), compiled = runVec(resized, opts)
    for (const size of [0, 1, 2, 3, 71, 777, 777, 0, 7, 7]) {
      native.resize(size); compiled.resize(size)
      for (const n of [0, 1, Math.max(0, size - 1), size, size + 1])
        is(compiled.main(n), native.main(n), `size ${size}, bound ${n}: empty work, lane tails, holes and reused storage`)
    }
  }
})

test('vectorize: f64 comparison min/max reduction lifts to f64x2.pmax/pmin (NaN-exact)', () => {
  // `m = a[i] > m ? a[i] : m` and `if (a[i] > m) m = a[i]` are the same reduction. f64x2.pmax
  // replicates `(a>m)?a:m` EXACTLY per element — pmax(m,a)=(m<a)?a:m keeps the accumulator on a
  // NaN element (m<NaN is false), never NaN-poisoning the way f64x2.max would. The only theoretical
  // divergence is the sign of a zero RESULT across lanes → relaxedFloat tier (speed); strict finds a
  // zero again by the loop as written.
  const maxTern = `export const main = () => {
    const N = 999, a = new Float64Array(N)
    for (let i = 0; i < N; i++) a[i] = Math.sin(i * 1.3) * 1000
    a[500] = NaN              // a NaN in the data must be IGNORED (scalar keeps m), not propagated
    let m = a[0]
    for (let i = 1; i < N; i++) m = a[i] > m ? a[i] : m
    return (m * 1000) | 0
  }`
  is(runVec(maxTern, SPEED).main(), runVec(maxTern, SPEED_SCALAR).main(), 'max ternary bit-exact (NaN ignored)')
  ok(/f64x2\.pmax/.test(wat(maxTern, SPEED)), 'max reduction → f64x2.pmax under relaxedFloat')
  ok(/f64x2\.pmax/.test(wat(maxTern, SIMD_OPT)), 'and without it')
  is(runVec(maxTern, SIMD_OPT).main(), runVec(maxTern, SPEED_SCALAR).main(), 'bit-exact without it')

  const minIf = `export const main = () => {
    const N = 777, a = new Float64Array(N)
    for (let i = 0; i < N; i++) a[i] = Math.cos(i * 0.9) * 500
    let m = a[0]
    for (let i = 1; i < N; i++) if (a[i] < m) m = a[i]
    return (m * 1000) | 0
  }`
  is(runVec(minIf, SPEED).main(), runVec(minIf, SPEED_SCALAR).main(), 'min if-statement bit-exact')
  ok(/f64x2\.pmin/.test(wat(minIf, SPEED)), 'min conditional-store reduction → f64x2.pmin')
})

test('vectorize: reduction tail correctness when N is not a multiple of LANES', () => {
  const src = `
    export const main = () => {
      const N = 1023
      const a = new Int32Array(N)
      for (let i = 0; i < N; i++) a[i] = (i * 7) | 0
      let s = 0
      for (let i = 0; i < N; i++) s = (s ^ a[i]) | 0
      return s | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
})

// `s += u8[i]` has an i32 accumulator over i8/i16 lanes — lifted via the
// extadd_pairwise chain into i32x4 partials. Value-exact mod 2^32 (wrap-add
// is associative+commutative; pairwise intermediates can't overflow).

const widenSum = (ctor, fill, N = 1003, seed = 0) => `
    export const main = () => {
      const N = ${N}
      const a = new ${ctor}(N)
      for (let i = 0; i < N; i++) a[i] = ${fill}
      let s = ${seed} | 0
      for (let i = 0; i < N; i++) s = (s + a[i]) | 0
      return s | 0
    }
  `

test('vectorize: u8 sum reduction widens via extadd_pairwise chain', () => {
  const src = widenSum('Uint8Array', '(i * 37) & 0xff')
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  const w = wat(src, SIMD_OPT)
  ok(/i16x8\.extadd_pairwise_i8x16_u/.test(w) && /i32x4\.extadd_pairwise_i16x8_u/.test(w),
    'expected unsigned extadd chain i8x16 → i16x8 → i32x4')
})

test('vectorize: s8 sum reduction widens sign-extended', () => {
  const src = widenSum('Int8Array', '(i * 37) - 128')
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  const w = wat(src, SIMD_OPT)
  ok(/i16x8\.extadd_pairwise_i8x16_s/.test(w) && /i32x4\.extadd_pairwise_i16x8_s/.test(w),
    'expected signed extadd chain')
})

test('vectorize: u16 sum reduction widens with one extadd step (wraps exactly)', () => {
  // Seed near INT32_MAX so the running sum wraps — vectorized partials must
  // match the scalar wrap bit-for-bit (mod 2^32 exactness).
  const src = widenSum('Uint16Array', '(i * 2654) & 0xffff', 1003, 2147480000)
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  ok(/i32x4\.extadd_pairwise_i16x8_u/.test(wat(src, SIMD_OPT)), 'expected one unsigned i16x8→i32x4 extadd')
})

test('vectorize: s16 sum reduction widens sign-extended', () => {
  const src = widenSum('Int16Array', '(i * 997) - 32768')
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  ok(/i32x4\.extadd_pairwise_i16x8_s/.test(wat(src, SIMD_OPT)), 'expected signed i16x8→i32x4 extadd')
})

test('vectorize: a narrow sum with lane arithmetic widens at the width its values fit', () => {
  // (`a[i] ^ 3` is a byte and adds up from byte lanes; `a[i] + 3` passes a byte and `a[i] * 300` a short, which
  // lanes of their width would wrap)
  for (const [term, lanes] of [['a[i] ^ 3', /i16x8\.extadd_pairwise_i8x16_u/], ['a[i] + 3', /i32x4\.extadd_pairwise_i16x8/], ['a[i] * 300', /i32x4\.add/]]) {
    const src = `
    export const main = () => {
      const N = 256
      const a = new Uint8Array(N)
      for (let i = 0; i < N; i++) a[i] = (i * 37) & 0xff
      let s = 0
      for (let i = 0; i < N; i++) s = (s + (${term})) | 0
      return s | 0
    }
  `
    is(runVec(src, SIMD_OPT).main(), oracle(src).main(), term)
    ok(lanes.test(wat(src, SIMD_OPT)), `${term}: in lanes its value fits`)
  }
})

test('vectorize: multi-stmt reduction body must NOT lift', () => {
  const src = `
    export const main = () => {
      const a = new Int32Array(1024)
      for (let i = 0; i < 1024; i++) a[i] = i
      let s = 0, t = 0
      for (let i = 0; i < 1024; i++) { s = (s ^ a[i]) | 0; t = (t + 1) | 0 }
      return (s ^ t) | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
})

// WASM has no scalar i32.min/max, so the peak-find idiom arrives as a select/if
// (after the ToInt32-through-`?:` fold) — a fold of the loop's (folds.js extreme). Selection
// is value-exact (no arithmetic), so vectorized == scalar bit-for-bit. All four
// comparison directions × two branch orderings reduce to the same max/min.
// (Generative coverage: `node test/fuzz.js --typed-int-minmax`.)

const minmaxReduce = (form, seed, start = 0) => `
  export const main = () => {
    const N = 1024
    const a = new Int32Array(N)
    for (let i = 0; i < N; i++) a[i] = ((i * 73 + 13) % 4001 - 2000) | 0
    let m = ${seed}
    for (let i = ${start}; i < N; i++) m = ${form} | 0
    return m | 0
  }
`

test('vectorize: i32 max reduction lifts to i32x4.max_s (all orderings, exact)', () => {
  for (const form of ['(a[i] > m ? a[i] : m)', '(m > a[i] ? m : a[i])', '(a[i] >= m ? a[i] : m)']) {
    const src = minmaxReduce(form, '-2147483648')
    is(runVec(src, SIMD_OPT).main(), runVec(src).main())
    ok(/i32x4\.max_s/.test(wat(src, SIMD_OPT)), `expected i32x4.max_s for ${form}`)
  }
})

test('vectorize: i32 min reduction lifts to i32x4.min_s (all orderings, exact)', () => {
  for (const form of ['(a[i] < m ? a[i] : m)', '(m < a[i] ? m : a[i])', '(a[i] <= m ? a[i] : m)']) {
    const src = minmaxReduce(form, '2147483647')
    is(runVec(src, SIMD_OPT).main(), runVec(src).main())
    ok(/i32x4\.min_s/.test(wat(src, SIMD_OPT)), `expected i32x4.min_s for ${form}`)
  }
})

test('vectorize: conditional-STORE min/max (if(a[i]>m)m=a[i]) lifts like the ternary', () => {
  // `if (a[i] > m) m = a[i]` is the same reduction as the ternary; asSelectAssign rewrites the
  // conditional store so one recognizer handles both.
  const int = `export const main = () => {
    const N = 1024, a = new Int32Array(N)
    for (let i = 0; i < N; i++) a[i] = ((i * 73 + 13) % 4001 - 2000) | 0
    let m = a[0]; for (let i = 1; i < N; i++) if (a[i] > m) m = a[i]
    return m | 0
  }`
  is(runVec(int, SIMD_OPT).main(), runVec(int).main(), 'int conditional-store max exact')
  ok(/i32x4\.max_s/.test(wat(int, SIMD_OPT)), 'int if-store max → i32x4.max_s')

  const flo = `export const main = () => {
    const N = 999, a = new Float64Array(N)
    for (let i = 0; i < N; i++) a[i] = Math.sin(i * 1.1) * 1000
    let m = a[0]; for (let i = 1; i < N; i++) if (a[i] > m) m = a[i]
    return (m * 1000) | 0
  }`
  is(runVec(flo, SPEED).main(), runVec(flo, SPEED_SCALAR).main(), 'f64 conditional-store max exact')
  ok(/f64x2\.pmax/.test(wat(flo, SPEED)), 'f64 if-store max → f64x2.pmax')
})

test('vectorize: an if-store arm whose intermediate statement calls stays scalar and agrees', () => {
  // The arm's `t = Math.sin(...)` runs before its store: the lift declines (it would run on every lane).
  const src = `let out = new Float64Array(64), src = new Float64Array(64)
    for (let i = 0; i < 64; i++) src[i] = (i * 37 % 64) / 64
    export let f = (c) => { for (let i = 0; i < 64; i++) { if (src[i] > c) { const t = Math.sin(src[i]); out[i] = t * 2 } } let h = 0; for (let i = 0; i < 64; i++) h += out[i]; return h }`
  const want = oracle(src).f(0.5)
  for (const optimize of levels(2, 'speed')) almost(jz(src, { optimize }).exports.f(0.5), want, 1e-12, `at ${optimize}`)
})

test('vectorize: min/max reduction with m=a[0] start-at-1 idiom + non-LANES-multiple N', () => {
  // Seeds the accumulator from the first element and starts at i=1 — the overshoot-safe
  // SIMD bound must not run a lane past the end; the scalar tail cleans up N % 4 != 0.
  const src = `
    export const main = () => {
      const N = 1021
      const a = new Int32Array(N)
      for (let i = 0; i < N; i++) a[i] = ((i * 31 + 5) % 2003 - 1000) | 0
      let m = a[0]
      for (let i = 1; i < N; i++) m = (a[i] > m ? a[i] : m) | 0
      return m | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  ok(/i32x4\.max_s/.test(wat(src, SIMD_OPT)), 'expected i32x4.max_s')
})

test('vectorize: Math.max(m, a[i]) int reduction stays scalar (computes in f64)', () => {
  // Documents the boundary: Math.min/max lower through f64 (NaN-canonicalized), so the
  // int form is f64.max-then-truncate, not the i32 select idiom — correct, just not lifted.
  const src = minmaxReduce('Math.max(m, a[i])', '-2147483648')
  is(runVec(src, SIMD_OPT).main(), runVec(src).main())
  ok(!/i32x4\.max_s/.test(wat(src, SIMD_OPT)), 'Math.max int reduction not lifted to i32x4 (f64 path)')
})

// conditional (ternary) maps → v128.bitselect
// jz lowers `cond ? X : Y` to `(if (result f64) COND (then X)(else Y))`; the
// vectorizer lifts it to `v128.bitselect(X, Y, mask)`, mask = COND as a lane
// comparison. NOVEC (defined up top) re-runs the same source with vectorization OFF
// as the scalar oracle. (Generative coverage: `node test/fuzz.js --typed-map`.)

test('vectorize: conditional map (distinct arms) lifts to v128.bitselect, matches scalar', () => {
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = (i % 9) - 4
      for (let i = 0; i < N; i++) a[i] = a[i] < 1.0 ? (a[i] * 2.0) : (a[i] - 3.0)
      let s = 0
      for (let i = 0; i < N; i++) s += a[i]
      return s | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  ok(/v128\.bitselect/.test(wat(src, SIMD_OPT)), 'conditional map → v128.bitselect')
})

test('vectorize: conditional map matches scalar across all comparison ops', () => {
  for (const cmp of ['<', '>', '<=', '>=', '===', '!==']) {
    const src = `
      export const main = () => {
        const N = 256
        const a = new Float64Array(N)
        for (let i = 0; i < N; i++) a[i] = (i % 7) - 3
        for (let i = 0; i < N; i++) a[i] = (a[i] ${cmp} 0.0) ? (a[i] * 2.0) : (a[i] - 1.0)
        let s = 0
        for (let i = 0; i < N; i++) s += a[i]
        return s | 0
      }
    `
    is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  }
})

test('opt: identical-arm conditional store keeps the element address (select-fold regression)', () => {
  // `cond ? K : K` folds the value to K, but COND holds the element's address
  // `local.tee`; the old `(select x x cond)→x` dropped it, leaving the store stale
  // (the element kept its init). Both arms = 2.0 ⇒ every element must become 2.0.
  const src = `
    export const main = () => {
      const N = 65
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = (i - 30) * 0.5
      for (let i = 0; i < N; i++) a[i] = (a[i] > 0.5) ? 2.0 : (1.0 + 1.0)
      let s = 0
      for (let i = 0; i < N; i++) s += a[i]
      return s | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), 130)        // 65 elements × 2.0
  is(runVec(src, NOVEC).main(), 130)
})

test('vectorize: conditional map with a pooled constant (global.get) still lifts', () => {
  // `0.0` recurs (the compare, a branch, and the `!= 0` booleanization), so
  // hoistConstantPool lifts it to a global. The vectorizer splats the invariant
  // global.get instead of bailing — so the loop still reaches v128.bitselect.
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = (i % 9) - 4
      for (let i = 0; i < N; i++) a[i] = a[i] < 0.0 ? (0.0 - a[i]) : (a[i] + 10.0)
      let s = 0
      for (let i = 0; i < N; i++) s += a[i]
      return s | 0
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  ok(/v128\.bitselect/.test(wat(src, SIMD_OPT)), 'pooled-const conditional vectorizes via global.get splat')
})

// jz wraps every NaN-producing float builtin in a per-element canonicalizing
// `select(C, x, x≠x)`, which lifts faithfully to `v128.bitselect(splat(C), v, v≠v)`
// for any C. A store into a float array takes the value without it (module/typedarray.js rawFloat,
// ir/sentinels.js uncanonIR): the slot holds any NaN, and a read folds it where it escapes.
// Oracle is the exact JS result (integer-valued ⇒ no ulp drift).

test('vectorize: Math.sqrt map lifts to f64x2.sqrt, stored without its canonical-NaN step', () => {
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = i * i
      for (let i = 0; i < N; i++) a[i] = Math.sqrt(a[i])
      let s = 0
      for (let i = 0; i < N; i++) s += a[i]
      return s | 0
    }
  `
  // sqrt of perfect squares is exact ⇒ Σ_{0}^{1023} i
  is(runVec(src, SIMD_OPT).main(), (1023 * 1024 / 2) | 0)
  { const w = wat(src, SIMD_OPT); ok(/f64x2\.sqrt/.test(w) && !/v128\.bitselect|f64x2\.ne/.test(w), 'sqrt map → f64x2.sqrt, no NaN test on the store') }
})

test('vectorize: vectorized Math.sqrt stores NaN lanes (sqrt of negatives)', () => {
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = i - 3
      for (let i = 0; i < N; i++) a[i] = Math.sqrt(a[i])
      let nans = 0
      for (let i = 0; i < N; i++) nans += (a[i] !== a[i])
      return nans | 0
    }
  `
  // a[0..2] = -3,-2,-1 ⇒ sqrt → NaN on exactly 3 lanes (rest finite)
  is(runVec(src, SIMD_OPT).main(), 3)
  ok(/f64x2\.sqrt/.test(wat(src, SIMD_OPT)), 'sqrt lane op present')
})

test('vectorize: Math.min / Math.max map with a scalar bound lift', () => {
  const minSrc = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = i
      for (let i = 0; i < N; i++) a[i] = Math.min(a[i], 500)
      let s = 0
      for (let i = 0; i < N; i++) s += a[i]
      return s | 0
    }
  `
  const maxSrc = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = i
      for (let i = 0; i < N; i++) a[i] = Math.max(a[i], 500)
      let s = 0
      for (let i = 0; i < N; i++) s += a[i]
      return s | 0
    }
  `
  // Σ min(i,500): Σ_{0}^{500} i + 523·500 ; Σ max(i,500): 500·500 + Σ_{500}^{1023} i
  is(runVec(minSrc, SIMD_OPT).main(), (500 * 501 / 2 + 523 * 500) | 0)
  is(runVec(maxSrc, SIMD_OPT).main(), (500 * 500 + (1023 * 1024 / 2 - 499 * 500 / 2)) | 0)
  ok(/f64x2\.pmin/.test(wat(minSrc, SIMD_OPT)), 'min map against a literal → f64x2.pmin')
  ok(/f64x2\.pmax/.test(wat(maxSrc, SIMD_OPT)), 'max map against a literal → f64x2.pmax')
})

// A minimum against a literal that is no NaN is the pseudo-minimum, the literal second
// (vectorize/superword.js): Math.min's NaN and -0 rules hold lane for lane,
// except against the literal -0, which keeps the full operator. The maximum against +0 (a
// rectifier's `Math.max(x, 0)`) is the pseudo-maximum's magnitude: of a -0
// the pseudo-maximum keeps the -0, and every other lane of it has no sign to lose.
test('vectorize: a lane min/max against a literal is the pseudo-operator, exact at NaN, ±0 and ±Infinity', () => {
  const xs = [NaN, -0, 0, 1, -1, 0.5, 6, -6, Infinity, -Infinity, 1e-320, -1e-320, 2, 3]
  const map = (expr) => `export const main = (xs) => {
      const n = xs.length, a = new Float64Array(n), o = new Float64Array(n)
      for (let i = 0; i < n; i++) a[i] = xs[i]
      for (let i = 0; i < n; i++) o[i] = ${expr}
      return o
    }`
  const rows = [
    ['Math.min(a[i], 1)', 'pmin'], ['Math.min(1, a[i])', 'pmin'], ['Math.min(a[i] / 6, 1)', 'pmin'],
    ['Math.max(a[i], -1)', 'pmax'], ['Math.max(-Infinity, a[i])', 'pmax'], ['Math.min(a[i], 0)', 'pmin'],
    ['Math.max(a[i], -0)', 'pmax'], ['Math.min(a[i], -0)', 'min'], ['Math.max(a[i], 0)', 'pmax'],
    ['Math.max(0, a[i])', 'pmax'], ['Math.max(a[i] * 0.5 - 1, 0)', 'pmax'],
  ]
  for (const [expr, op] of rows) {
    const src = map(expr), want = oracle(src).main(xs), speedy = jzWat(src, SPEED)
    for (const opts of [SIMD_OPT, NOVEC, SPEED]) {
      const got = (opts === SPEED ? speedy : jzWat(src, opts)).exports.main(xs)
      ok(want.every((v, i) => Object.is(v, got[i])), `${expr} ${JSON.stringify(opts)}: ${[...got].join(', ')}`)
    }
    if (onKernel()) continue
    const w = speedy.wat
    if (op.startsWith('p')) ok(new RegExp(`f64x2\\.${op}\\b`).test(w) && !/f64x2\.(min|max)\b/.test(w), `${expr} → f64x2.${op}`)
    else {
      // the full operator where no pseudo-operator is exact alone (level 2); past it both pseudo-minima
      // in the copy for a processor whose own minimum is the long one (optimize/relaxed-extremes.js)
      const plain = jzWat(src, { optimize: 2 }).wat
      ok(new RegExp(`f64x2\\.${op}\\b`).test(plain) && !/f64x2\.p(min|max)/.test(plain), `${expr} → f64x2.${op}`)
      for (const [level, text] of [['the default', jzWat(src, { optimize: true }).wat], ['the speed tier', w]])
        ok(/v128\.or\s*\(f64x2\.pmin/.test(text), `${expr} at ${level} → both pseudo-minima`)
    }
    if (/Math\.max\(.*\b0\b/.test(expr) && !expr.includes('-0')) ok(/f64x2\.abs\s*\(f64x2\.pmax/.test(w), `${expr}: the magnitude of the pseudo-maximum`)
  }
})

test('vectorize: clamp map Math.max(0, Math.min(255, a[i])) lifts both lane ops', () => {
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = i
      for (let i = 0; i < N; i++) a[i] = Math.max(0, Math.min(255, a[i]))
      let s = 0
      for (let i = 0; i < N; i++) s += a[i]
      return s | 0
    }
  `
  // clamp i∈[0,1023] to [0,255]: Σ_{0}^{255} i + 768·255
  is(runVec(src, SIMD_OPT).main(), (255 * 256 / 2 + 768 * 255) | 0)
  { const w = wat(src, SIMD_OPT); ok(/f64x2\.pmin/.test(w) && /f64x2\.abs\s*\(f64x2\.pmax/.test(w) && !/f64x2\.max\b|v128\.bitselect|f64x2\.ne/.test(w), 'clamp → f64x2.pmin (255 is no NaN) under the magnitude of f64x2.pmax (the +0 the pseudo-maximum alone would drop), no NaN test on the store') }
})

// The idiom `m=a[0]; for(i=1;…) m=Math.max(m,a[i])` starts induction at 1, so the
// SIMD bound is `bound-(lanes-1)` (overshoot-safe for any start), not the i=0-only
// mask. min/max are exactly associative incl. NaN propagation ⇒ bit-exact oracle.

test('vectorize: Math.max reduction lifts to f64x2.max + horizontal extract', () => {
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = (i * 31) & 1023
      let m = a[0]
      for (let i = 1; i < N; i++) m = Math.max(m, a[i])
      return m | 0
    }
  `
  const N = 1024, a = new Float64Array(N)
  for (let i = 0; i < N; i++) a[i] = (i * 31) & 1023
  let m = a[0]; for (let i = 1; i < N; i++) m = Math.max(m, a[i])
  is(runVec(src, SIMD_OPT).main(), m | 0)
  const w = wat(src, SIMD_OPT)
  ok(/f64x2\.max/.test(w) && /f64x2\.extract_lane/.test(w),
    'max reduction → f64x2.max + horizontal extract')
})

test('vectorize: Math.min reduction lifts to f64x2.min + horizontal extract', () => {
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = ((i * 31) & 1023) + 1
      let m = a[0]
      for (let i = 1; i < N; i++) m = Math.min(m, a[i])
      return m | 0
    }
  `
  const N = 1024, a = new Float64Array(N)
  for (let i = 0; i < N; i++) a[i] = ((i * 31) & 1023) + 1
  let m = a[0]; for (let i = 1; i < N; i++) m = Math.min(m, a[i])
  is(runVec(src, SIMD_OPT).main(), m | 0)
  ok(/f64x2\.min/.test(wat(src, SIMD_OPT)), 'min reduction → f64x2.min')
})

test('vectorize: min/max reduction tail correct for non-multiple N (no overshoot read)', () => {
  const mk = (n) => `
    export const main = () => {
      const N = ${n}
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = (i * 7) & 511
      let m = a[0]
      for (let i = 1; i < N; i++) m = Math.max(m, a[i])
      return m | 0
    }
  `
  for (const n of [2, 3, 4, 5, 101, 1023, 1025]) {
    const a = new Float64Array(n)
    for (let i = 0; i < n; i++) a[i] = (i * 7) & 511
    let m = a[0]; for (let i = 1; i < n; i++) m = Math.max(m, a[i])
    is(runVec(mk(n), SIMD_OPT).main(), m | 0)
  }
})

// A NaN stays one through every sum after it, so a fold writes the one NaN past its strips. Another constant put in
// a NaN's place is no such step: the passes after it add to that constant.
test('vectorize: a fold that starts again where it meets a NaN answers as the loop written does', () => {
  const FORMS = {
    'by a conditional': 's = s + a[j]; s = s !== s ? 0 : s', 'by a name of the round': 'const t = s + a[j]; s = t !== t ? 0 : t', 'by an if': 's += a[j]; if (s !== s) s = 0',
    'by isNaN': 's += a[j]; if (isNaN(s)) s = 0', 'a product': 'const t = s * a[j]; s = t !== t ? 1 : t', 'in an element': 'const t = v[1] + a[j]; v[1] = t !== t ? 0 : t', 'to the one NaN': 'const t = s + a[j]; s = t !== t ? NaN : t' }
  for (const [name, body] of Object.entries(FORMS)) for (const make of ['new Float64Array(n)', 'new Float32Array(n)', 'Array(n).fill(0)']) {
    const src = `const mk = (n) => ${make}
export let f = (n, at) => { const a = mk(n), v = mk(4); for (let i = 0; i < n; i++) a[i] = i % 5 + 1; if (at < n) a[at] = NaN; let s = 1; for (let j = 0; j < n; j++) { ${body} } return s + v[1] * 1000 }`
    const want = oracle(src).f
    for (const optimize of levels(2, 'speed')) {
      const got = jz(src, { optimize }).exports.f
      for (const [n, at] of [[20, 7], [33, 0], [33, 32], [40, 100], [64, 30]]) is(got(n, at), want(n, at), `${name}, ${make}, a NaN at ${at} of ${n}, at ${optimize}`)
    }
  }
})

// (u and v are one array or two, k an index each pass takes anew: a place no pass moves past, one two passes may share, one
// moved by a step the caller gives, 0 among them)
test('vectorize: an element read by one name and written by another is the one element of every pass that comes to it', () => {
  const FORMS = {
    still: 'v[i] = Math.sqrt(u[i] * u[i] + w[j] * w[j] + 1)', doubled: 'v[i] = u[i] << 1', shift: 'v[i] <<= 1', square: 'v[i] **= 2', formula: 'v[i] = u[i] * 0.5 + w[j] * w[j] + w[j] * 3', copied: 'v[i] = u[i] * 0.5 + w[j] * w[j]; w[j] = u[i]',
    scattered: 'const h = x[j]; v[h] = u[h] * 0.5 + w[j] * w[j] + 1', masked: 'v[j & 3] = u[j & 3] * 0.5 + w[j] * w[j] + 1', halved: 'v[j >> 1] = u[j >> 1] * 0.5 + w[j] * w[j] + 1',
    stepped: 'v[k] = u[k] * 0.5 + w[j] * w[j] + 1; k += i', 'stepped sum': 'v[k] += w[j] * w[j]; k += i' }
  const names = Object.keys(FORMS)
  for (const [made, T] of [['Array(99).fill(0)', 'Array'], ['new Float64Array(99)', 'Float64Array'], ['new Int32Array(99)', 'Int32Array']]) {
    const src = `${names.map((name, f) => `const run${f} = (u, v, w, x, n, i) => { let k = 0; for (let j = 0; j < n; j++) { ${FORMS[name]} } }`).join('\n')}
      ${names.map((name, f) => `export let f${f} = (one, n, i) => { const a = ${made}, b = ${made}, w = ${made}, x = new Int32Array(99); for (let k = 0; k < 99; k++) { a[k] = k % 7 + 1; b[k] = k % 5; w[k] = k % 3; x[k] = k * 7 % 5 }
        if (one) run${f}(a, a, w, x, n, i); else run${f}(a, b, w, x, n, i)
        return a.join() + '|' + b.join() + '|' + w.join() }`).join('\n')}`
    const want = oracle(src)
    for (const optimize of levels(2, 'speed')) {
      const got = run(src, { optimize })
      for (const [f, name] of names.entries()) for (const one of [0, 1]) for (const n of [1, 4, 17, 33]) for (const i of [0, 1, 2])
        is(got['f' + f](one, n, i), want['f' + f](one, n, i), `${name}, ${T}, ${one ? 'one array' : 'two'}, ${n} passes, i ${i}, at ${optimize}`)
    }
  }
})

test('vectorize: Math.max reduction propagates a NaN element through the canon merge', () => {
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Float64Array(N)
      for (let i = 0; i < N; i++) a[i] = i + 1
      a[613] = Math.sqrt(-1)
      let m = a[0]
      for (let i = 1; i < N; i++) m = Math.max(m, a[i])
      return (m !== m) | 0
    }
  `
  // a single NaN forces the running max to NaN in both scalar and SIMD folds
  is(runVec(src, SIMD_OPT).main(), 1)
  ok(/f64x2\.max/.test(wat(src, SIMD_OPT)), 'max reduction vectorized')
})

test('vectorize: default level 2 emits SIMD for obvious lane-local loops', () => {
  if (belowOpt(2)) return  // asserts SIMD emission — requires the vectorizer (optimize >= 2)
  // At default optimize:true (level 2), the stable SIMD pass is enabled.
  const src = `
    export const main = () => {
      const N = 1024
      const a = new Int32Array(N)
      for (let i = 0; i < N; i++) a[i] = i | 0
      for (let i = 0; i < N; i++) a[i] = (a[i] ^ 0x5a5a5a5a) | 0
      let h = 0 | 0
      for (let i = 0; i < N; i++) h = (h ^ a[i]) | 0
      return h | 0
    }
  `
  ok(hasV128(wat(src)), 'expected v128 ops at default optimization')
})

// Whole copy/fill loops become bulk-memory ops (memmove/memset in the engine):
// for(i<N) a[i]=b[i] → overlap-guarded memory.copy; a[i]=0 / u8[i]=C →
// memory.fill.

test('memop: f64 copy loop lifts to memory.copy with overlap guard', () => {
  const src = `
    export const main = () => {
      const a = new Float64Array(64)
      const b = new Float64Array(64)
      for (let i = 0; i < 64; i++) a[i] = i * 1.25
      for (let i = 0; i < 64; i++) b[i] = a[i]
      let s = 0
      for (let i = 0; i < 64; i++) s += b[i]
      return s
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
  ok(/memory\.copy/.test(wat(src, SIMD_OPT)), 'expected memory.copy')
})

test('memop: zero-fill and byte-fill loops lift to memory.fill', () => {
  const srcZ = `
    export const main = () => {
      const a = new Float64Array(64)
      for (let i = 0; i < 64; i++) a[i] = i
      for (let i = 0; i < 64; i++) a[i] = 0
      let s = 1
      for (let i = 0; i < 64; i++) s += a[i]
      return s
    }
  `
  const srcB = `
    export const main = () => {
      const a = new Uint8Array(64)
      for (let i = 0; i < 64; i++) a[i] = 42
      let s = 0
      for (let i = 0; i < 64; i++) s = (s + a[i]) | 0
      return s
    }
  `
  is(runVec(srcZ, SIMD_OPT).main(), 1)
  is(runVec(srcB, SIMD_OPT).main(), 42 * 64)
  ok(/memory\.fill/.test(wat(srcZ, SIMD_OPT)), 'zero fill → memory.fill')
  ok(/memory\.fill/.test(wat(srcB, SIMD_OPT)), 'byte fill → memory.fill')
})

test('memop: a fill takes any constant whose stored bytes are one, a table emptied with -1', () => {
  // (a module's array has its zeros in the module: no fill of its own)
  const fill = (Type, v) => `const a = new ${Type}(520)
    export const main = () => {
      for (let i = 3; i < 517; i++) a[i] = ${v}
      let s = 1
      for (let i = 0; i < 520; i++) s = (Math.imul(s, 31) + a[i]) | 0
      return s
    }`
  for (const [type, v, one] of [['Int32Array', -1, true], ['Uint32Array', 0xffffffff, true], ['Int32Array', 0x7f7f7f7f, true], ['Int16Array', -1, true], ['Uint16Array', 0x0202, true], ['Uint16Array', 65535, true],
    ['Int8Array', -1, true], ['Uint8Array', 300, true], ['Int32Array', 1, false], ['Uint16Array', 255, false], ['Int32Array', 0x7f7f7f7e, false], ['Float32Array', -1, false], ['Float64Array', -0, false]]) {
    const src = fill(type, Object.is(v, -0) ? '-0' : v), at = `${Object.is(v, -0) ? '-0' : v} in ${type}`
    is(runVec(src, SIMD_OPT).main(), oracle(src).main(), `${at}: as Node`)
    is(/memory\.fill/.test(wat(src, SIMD_OPT)), one, one ? `${at}: memory.fill` : `${at}: lanes`)
  }
})

test('memop: overlapping same-buffer copy keeps exact forward-loop semantics', () => {
  // dst strictly inside (src, src+len): forward loop re-reads bytes it already
  // wrote — memmove would differ, so the guard must take the loop fallback.
  const src = `
    export const main = () => {
      const a = new Float64Array(16)
      for (let i = 0; i < 16; i++) a[i] = i
      for (let i = 0; i < 8; i++) a[4 + i] = a[2 + i]
      let h = 0
      for (let i = 0; i < 16; i++) h = (h * 31 + a[i]) | 0
      return h
    }
  `
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main())
})

test('memop: a copy whose index adds a constant or an invariant lifts to memory.copy', () => {
  // `out[5 + k] = src[s + k]` (a framed message's body copy): the 5 folds into the
  // store's memarg, `s` is a term of the load's index.
  const cases = {
    frame: `export const main = () => {
      const src = new Uint8Array(900)
      for (let i = 0; i < 900; i++) src[i] = i * 7
      let h = 0
      for (let s = 0; s < 40; s += 13) {
        const n = 800 - s
        const out = new Uint8Array(n + 6)
        out[4] = 91
        let k = 0
        while (k < n) { out[5 + k] = src[s + k]; k = k + 1 }
        out[5 + n] = 93
        for (let i = 0; i < out.length; i++) h = (h * 31 + out[i]) | 0
      }
      return h
    }`,
    f64: `export const main = () => {
      const a = new Float64Array(164), b = new Float64Array(164)
      for (let i = 0; i < 164; i++) a[i] = i * 1.25
      for (let i = 0; i < 150; i++) b[2 + i] = a[3 + i]
      let s = 0
      for (let i = 0; i < 164; i++) s = s * 0.5 + b[i]
      return s
    }`,
    forward: `export const main = () => {
      const a = new Uint8Array(900)
      for (let i = 0; i < 900; i++) a[i] = i
      for (let i = 0; i < 800; i++) a[3 + i] = a[1 + i]
      let h = 0
      for (let i = 0; i < 900; i++) h = (h * 31 + a[i]) | 0
      return h
    }`,
    backward: `export const main = () => {
      const a = new Uint8Array(900)
      for (let i = 0; i < 900; i++) a[i] = i
      for (let i = 0; i < 800; i++) a[1 + i] = a[3 + i]
      let h = 0
      for (let i = 0; i < 900; i++) h = (h * 31 + a[i]) | 0
      return h
    }`,
  }
  for (const [name, src] of Object.entries(cases)) {
    const want = new Function(src.replace('export const main =', 'return'))()()
    is(runVec(src, SIMD_OPT).main(), want, `${name}: lifted = JS`)
    is(runVec(src, NOVEC).main(), want, `${name}: scalar = JS`)
    // (`forward` writes ahead of what it reads, two bytes on: the test of the two ranges is settled, and the loop alone is left)
    is(/memory\.copy/.test(wat(src, SIMD_OPT)), name !== 'forward', `${name}: memory.copy`)
  }
})

// The call of memmove or memset takes longer to enter than a short run takes in lanes or as written
// (optimize/vectorize/memcpy.js): the lift asks the run's length where it runs, and settles a count it knows.
test('memop: a run shorter than the call pays is moved by lanes or by the loop as written', () => {
  const program = (Type, loop) => `const a = new ${Type}(600), b = new ${Type}(600)
    export const main = (n, k) => {
      for (let i = 0; i < 600; i++) { a[i] = (i * 7 + 1) % 113; b[i] = 5 }
      ${loop}
      let h = 0
      for (let i = 0; i < 600; i++) h = (Math.imul(h, 31) + a[i] * 3 + b[i]) | 0
      return h
    }`
  const loops = {
    copy: 'for (let i = 0; i < n; i++) b[i] = a[i]', down: 'for (let i = 0; i < n; i++) a[i] = a[i + 1]', up: 'for (let i = n; i > 0; i--) a[i] = a[i - 1]',
    'copy from the end': 'for (let i = n - 1; i >= 0; i--) b[i] = a[i]', 'shift by k': 'for (let i = 0; i < n; i++) a[i + k] = a[i]', clear: 'for (let i = 0; i < n; i++) b[i] = 0',
    'copy from k': 'let i = k; for (; i < n; i++) b[i] = a[i]; b[0] = i',
  }
  const lengths = [-3, 0, 1, 2, 3, 5, 8, 15, 16, 17, 23, 24, 25, 31, 47, 63, 64, 65, 127, 128, 129, 255, 256, 257, 511, 512, 513, 590]
  for (const Type of ['Float64Array', 'Int32Array', 'Int16Array', 'Uint8Array']) for (const [name, loop] of Object.entries(loops)) {
    const src = program(Type, loop), want = oracle(src).main, got = runVec(src, SIMD_OPT).main
    const wrong = lengths.flatMap(n => [0, 1, 2, 7].map(k => [n, k])).filter(([n, k]) => got(n, k) !== want(n, k))
    is(wrong, [], `${name}, ${Type}: as Node at every length`)
    const text = wat(src, SIMD_OPT)
    ok(/v128\.store/.test(text) && (name === 'up' || /memory\.(copy|fill)/.test(text)), `${name}, ${Type}: the lanes, and the bulk move but for a row shifted up`)
  }
  for (const [n, bulk] of [[8, false], [40, false], [64, true], [500, true]]) {
    const src = program('Float64Array', `for (let i = 0; i < ${n}; i++) b[i] = a[i]`)
    is(runVec(src, SIMD_OPT).main(0, 0), oracle(src).main(0, 0), `${n} doubles: as Node`)
    is(/memory\.copy/.test(wat(src, SIMD_OPT)), bulk, `${n} doubles: ${bulk ? 'the bulk move alone' : 'none'}`)
  }
})

// Two pointers that may be one array, their elements a constant apart (optimize/vectorize/alias.js `kept`): a strip that
// keeps the order of that distance asks nothing of the pointers, any other runs where they differ.
test('SIMD alias: a row shifted along itself, by any distance either way, under one name and under two', () => {
  const shifts = [-9, -4, -3, -2, -1, 1, 2, 3, 4, 9]
  const at = (d) => d < 0 ? `i - ${-d}` : `i + ${d}`, name = (d) => (d < 0 ? 'm' : 'p') + Math.abs(d)
  const program = (make) => `const fill = (a) => { for (let i = 0; i < 80; i++) a[i] = (i * 7 + 3) % 101; return a }
    const sum = (a, b) => { let h = 0; for (let i = 0; i < 80; i++) h = (h * 31 + a[i] * 3 + b[i]) % 1000003; return h }
    ${shifts.map(d => `const up_${name(d)} = (a, b, n) => { for (let i = 10; i < n; i++) b[i] = a[${at(d)}] }
    const down_${name(d)} = (a, b, n) => { for (let i = n; i >= 10; i--) b[i] = a[${at(d)}] }
    const both_${name(d)} = (a, b, n) => { for (let i = 10; i < n; i++) { const t = a[${at(d)}]; a[i] = b[i] + 1; b[i] = t } }`).join('\n')}
    export const f = (n) => { let h = 0; const x = ${make}, y = ${make}
      ${shifts.flatMap(d => ['up', 'down', 'both'].map(k => `fill(x); fill(y); ${k}_${name(d)}(x, x, n); h = (h * 7 + sum(x, y)) % 1000003; ${k}_${name(d)}(x, y, n); h = (h * 7 + sum(x, y)) % 1000003`)).join('\n      ')}
      return h }`
  const lengths = [9, 10, 11, 12, 13, 17, 26, 27, 33, 34, 35, 47, 66]
  for (const make of ['new Array(80).fill(0)', 'new Float64Array(80)', 'new Int32Array(80)', 'new Uint8Array(80)']) {
    const src = program(make), want = oracle(src).f, got = runVec(src, SIMD_OPT).f
    is(lengths.filter(n => got(n) !== want(n)), [], `${make}: as Node at every length`)
  }
  // no strip shut for good: a plain array shifted by one in either direction, its two reads of the one name two pointers
  for (const loop of ['for (let i = 0; i < n; i++) a[i] = a[i + 1]', 'for (let i = n; i > 0; i--) a[i] = a[i - 1]']) {
    const text = wat(`const a = new Array(80).fill(0)\nexport const f = (m) => { const n = m | 0; ${loop}; return a[1] }`, SIMD_OPT)
    ok(/v128\.store/.test(text) && !/__simd_bound\d+ \(i32\.const (2147483647|-2147483648)\)/.test(text), `lanes that run: ${loop}`)
  }
})

test('memop: induction variable and bound state exact after the lift', () => {
  // i is read after the loop — the lift must leave it == bound.
  const src = `
    export const main = () => {
      const a = new Float64Array(32)
      const b = new Float64Array(32)
      for (let i = 0; i < 32; i++) a[i] = i
      let i = 0
      for (; i < 32; i++) b[i] = a[i]
      return i + b[31]
    }
  `
  is(runVec(src, SIMD_OPT).main(), 32 + 31)
})

// `m = Math.max(m, u8[i])` (acc f64, narrow lanes) folds at the LOAD's own
// width/sign — i8x16.max_u etc., 16/8 lanes per op — exact because min/max never
// rounds and narrow values are exact in f64.

test('widen minmax: u8/s16 fold at lane width, all seeds exact', () => {
  const src = `
    export let mx = (seed, n) => {
      let a = new Uint8Array(64)
      for (let i = 0; i < 64; i++) a[i] = (i * 37 + 11) % 256
      let m = +seed
      for (let i = 0; i < n; i++) m = Math.max(m, a[i])
      return m
    }
    export let mn = (seed, n) => {
      let a = new Int16Array(64)
      for (let i = 0; i < 64; i++) a[i] = (i * 379 - 9000) % 32768
      let m = +seed
      for (let i = 0; i < n; i++) m = Math.min(m, a[i])
      return m
    }
  `
  // `+seed` unboxes the param once so the accumulator is a plain f64 local —
  // an unconverted param stays NaN-boxed (per-iteration __to_num) and the
  // canon shape never forms. Vector side at optimize:3; scalar oracle NOVEC.
  const v = runVec(src, { optimize: 3 }), s = runVec(src, NOVEC)
  for (const seed of [NaN, -0.5, 1e9, -1e9, -0, Infinity, -Infinity])
    for (const n of [0, 1, 15, 16, 17, 64])
      for (const f of ['mx', 'mn'])
        ok(Object.is(v[f](seed, n), s[f](seed, n)), `${f}(${seed}, ${n})`)
  const w = wat(src, { optimize: 3 })
  ok(/i8x16\.max_u/.test(w), 'u8 max folds as i8x16.max_u')
  ok(/i16x8\.min_s/.test(w), 's16 min folds as i16x8.min_s')
})

test('widen minmax: zero-iteration SIMD range cannot clamp the accumulator', () => {
  // n=3 < lanes: the SIMD prefix must not run its merge — identity 0 would
  // otherwise lift a negative seed to 0.
  const src = `
    export let go = (n) => {
      let a = new Uint8Array(32)
      for (let i = 0; i < 32; i++) a[i] = i + 1
      let m = -7.5
      for (let i = 0; i < n; i++) m = Math.max(m, a[i])
      return m
    }
  `
  is(runVec(src, SIMD_OPT).go(0), -7.5)
  is(runVec(src, SIMD_OPT).go(3), 3)
  is(runVec(src, SIMD_OPT).go(32), 32)
})

// Two adjacent pixels run in f64x2 lockstep; a lane is frozen via v128.bitselect
// the instant it escapes or hits MAXIT, so it/zx/zy stay bit-identical to scalar.
// The differential fuzzer never generates escape-time loops, so these hand-written
// oracle checks (SIMD == NOVEC scalar, every regime) are the correctness gate.

// Build an escape-time kernel over a parametric grid + iteration map.
const escKern = (W, H, MAXIT, x0, dx, y0, dy, map) => `
  const W=${W}, H=${H}, MAXIT=${MAXIT}, X0=${x0}, DX=${dx}, Y0=${y0}, DY=${dy}
  let out = new Uint32Array(W*H)
  export let render = () => {
    for (let py=0; py<H; py++) {
      let cy = Y0 + py*DY
      for (let px=0; px<W; px++) {
        let cx = X0 + px*DX
        let zx=0.0, zy=0.0, i=0
        while (i < MAXIT) {
          let x2=zx*zx, y2=zy*zy
          if (x2+y2 > 4.0) break
          ${map}
          i++
        }
        out[py*W+px] = i
      }
    }
  }
  export let cs = () => { let h=0x811c9dc5|0; for(let i=0;i<W*H;i++) h=((h^out[i])*0x01000193)|0; return h>>>0 }
`
const MANDEL = `zy = 2.0*zx*zy + cy; zx = x2 - y2 + cx`
const JULIA  = `zy = 2.0*zx*zy + 0.27015; zx = x2 - y2 + (-0.8)`
// Vectorization is the only difference between the two builds.
const ESC_VEC = { optimize: 'speed' }
const ESC_SCALAR = { optimize: { level: 'speed', vectorizeLaneLocal: false } }
// Run both pipelines, return [scalarChecksum, simdChecksum, whether its orbits run in lanes (`orbits`)].
const escRun = (src) => {
  const s = runVec(src, ESC_SCALAR), d = runVec(src, ESC_VEC)
  s.render(); d.render()
  return [s.cs() >>> 0, d.cs() >>> 0, orbits(wat(src, ESC_VEC))]
}

test('escape-time f64x2 - mandelbrot bit-exact + vectorized', () => {
  const src = escKern(64,64,256,-2.0,2.5/64,-1.25,2.5/64, MANDEL)
  const [sc, dc, vec] = escRun(src)
  is(dc, sc); ok(vec, 'orbits in lanes, none of them frozen a step at a time')
  ok(orbitSteps(wat(src, ESC_VEC)).every(step => (step.match(/v128\.any_true/g) || []).length === 1), 'one test a step')
})

test('escape-time f64x2 - odd width falls to scalar tail (bit-exact)', () => {
  const [sc, dc, vec] = escRun(escKern(63,64,256,-2.0,2.5/63,-1.25,2.5/64, MANDEL))
  is(dc, sc); ok(vec, 'even pixels still vectorized')
})

test('escape-time f64x2 - all-escape@0 (far field)', () => {
  const [sc, dc] = escRun(escKern(32,32,64,10.0,1.0,10.0,1.0, MANDEL))
  is(dc, sc)
})

test('escape-time f64x2 - never-escape interior (it=MAXIT)', () => {
  const [sc, dc] = escRun(escKern(32,32,128,-0.5,0.001,0.0,0.001, MANDEL))
  is(dc, sc)
})

test('escape-time f64x2 - MAXIT edges (1, 2, 3)', () => {
  for (const m of [1, 2, 3]) {
    const [sc, dc] = escRun(escKern(32,16,m,-2.0,2.5/32,-1.25,2.5/16, MANDEL))
    is(dc, sc, `MAXIT=${m}`)
  }
})

test('escape-time f64x2 - high MAXIT=1000', () => {
  const [sc, dc] = escRun(escKern(48,48,1000,-2.0,2.5/48,-1.25,2.5/48, MANDEL))
  is(dc, sc)
})

test('escape-time f64x2 - julia (fixed c, invariant lanes) + odd width', () => {
  const [sc1, dc1, vec1] = escRun(escKern(64,64,256,-1.5,3.0/64,-1.5,3.0/64, JULIA))
  is(dc1, sc1); ok(vec1, 'julia vectorized')
  const [sc2, dc2] = escRun(escKern(65,40,256,-1.5,3.0/65,-1.5,3.0/40, JULIA))
  is(dc2, sc2)
})

// A pixel whose inner loop carries a float recurrence, under a condition, with a rare
// arm that calls and leaves: no lane lift takes a way out in an arm.
const pairKern = (body = '') => `
  let W = 64, H = 48
  let out = new Uint32Array(64 * 48)
  let seed = new Float64Array(2)
  seed[0] = 0.25; seed[1] = 1.5
  export let render = (k, w, h) => {
    W = w; H = h
    let j = 0
    for (let py = 0; py < H; py++) {
      for (let px = 0; px < W; px++) {
        let a = (px - W * 0.5) / W, b = (py - H * 0.5) / H
        let v = 0.0
        if (a * a + b * b < 0.2 + k) {
          let x = a, y = b, n = 0, glow = 0.0
          while (n < 40) {
            let nx = x * x - y * y + seed[0] * a
            let ny = 2.0 * x * y + seed[1] * b
            if (nx * ny < 0.0) { glow += Math.sin(nx * 3.0 + ny); if (glow > 3.0) break }
            if (nx * nx + ny * ny > 4.0) break
            x = nx; y = ny; n++
          }
          v = n + glow * 0.25
        }
        ${body}
        out[j] = (v * 7.0) | 0
        j++
      }
    }
  }
  export let cs = () => { let h = 0x811c9dc5 | 0; for (let i = 0; i < W * H; i++) h = ((h ^ out[i]) * 0x01000193) | 0; return h >>> 0 }
`
const PAIR_ON = { optimize: 'speed' }, PAIR_OFF = { optimize: { level: 'speed', pairIterations: false } }
// A void export's body inlines into its boundary entry, under that inline's prefix.
const paired = (src) => /\$(__inl\d+L?_)?__pi\d+_jl/.test(wat(src, PAIR_ON))

test('paired items - a float recurrence under a condition runs two pixels side by side, as written', () => {
  const src = pairKern()
  ok(paired(src), 'the pixel loop is paired')
  const want = oracle(src), on = runVec(src, PAIR_ON), off = runVec(src, PAIR_OFF)
  // no pair, one pair, odd tails, every lane skipping the condition, every lane taking it
  for (const [w, h, k] of [[1, 3, 0], [2, 3, 0], [3, 2, 0.1], [5, 7, -1], [63, 9, 0.3], [64, 48, 0]]) {
    want.render(k, w, h); on.render(k, w, h); off.render(k, w, h)
    is(on.cs(), want.cs(), `${w}×${h} k=${k} paired = JS`)
    is(off.cs(), want.cs(), `${w}×${h} k=${k} unpaired = JS`)
  }
})

test('paired items - two names for one array run one pixel after the other', () => {
  // (lane B reads ahead of lane A's store: the pair opens past a test of the two bases)
  const src = pairKern().replace('let out = new Uint32Array(64 * 48)', 'let out = new Float64Array(64 * 48)')
    .replace('W = w; H = h', 'W = w; H = h; const sd = pick > 0 ? out : seed; sd[0] = 0.25; sd[1] = 1.5')
    .replace('seed[0] * a', 'sd[0] * a').replace('seed[1] * b', 'sd[1] * b')
    .replace('render = (k, w, h)', 'render = (k, w, h, pick)')
  ok(paired(src), 'the pixel loop is paired')
  const want = oracle(src), on = runVec(src, PAIR_ON)
  for (const [w, h, k] of [[63, 9, 0.3], [64, 48, 0], [5, 7, -1]]) for (const pick of [0, 1]) {
    want.render(k, w, h, pick); on.render(k, w, h, pick)
    is(on.cs(), want.cs(), `${w}×${h} k=${k} pick=${pick}`)
  }
})

test('paired items - declines where one item could see another', () => {
  // state carried from pixel to pixel through a module global
  ok(!paired(pairKern().replace('let v = 0.0', 'let v = 0.0; acc = acc * 0.5 + 1.0').replace('let out =', 'let acc = 0.0\n  let out =')), 'module-global write')
  // a stateful call
  ok(!paired(pairKern().replace('glow += Math.sin(nx * 3.0 + ny)', 'glow += Math.random()')), 'Math.random')
  // a store in the inner loop: the two items' steps alternate
  ok(!paired(pairKern().replace('let v = 0.0', 'let v = 0.0, e = 0').replace('glow +=', 'out[j] = e; e++; glow +=')), 'store in the loop')
})

test('paired items - reads and stores of one array at any distance, ahead of the inner loop and after it', () => {
  // (the one legality's to say, as of any strip of two: an element of the item's own pairs, one the item before stores does not)
  const src = (read, early, late) => `const N = 40
    let a = new Float64Array(N + 8)
    export let f = (n) => {
      for (let i = 0; i < a.length; i++) a[i] = i % 5 * 0.3
      for (let i = 4; i < n + 4; i++) {
        ${early == null ? '' : `a[i + ${early}] = i * 0.25`}
        let x = a[i + ${read}] + 0.1, v = 0, k = 0
        if (x < 1.2) {
          while (k < 40) {
            let y = x * 1.5 - 0.2
            if (y * x < 0.3) { v += Math.sin(y * 3.0); if (v > 3.0) break }
            if (y > 30) break
            x = y; k++
          }
          v += k
        }
        a[i + ${late}] = x * 0.01 + v
      }
      let h = 0
      for (let i = 0; i < a.length; i++) h = h * 1.25 % 1009 + a[i]
      return h
    }`
  const pairs = (...at) => paired(src(...at))
  ok(pairs(0, null, 0), 'its own element')
  ok(pairs(2, null, 2), 'and one beside, its own again')
  ok(pairs(0, 0, 0), 'stored ahead of the loop as well')
  ok(!pairs(-1, null, 0), 'the element the item before stored')
  ok(!pairs(0, null, 1), 'or stores ahead')
  for (const read of [-1, 0, 1]) for (const early of [null, 1]) for (const late of [0, 1]) {
    const text = src(read, early, late), want = oracle(text).f, got = run(text, PAIR_ON).f
    for (const n of [0, 1, 2, 5, 40]) is(got(n), want(n), `read ${read}, stores ${early} and ${late}, ${n} items`)
  }
})

test('paired items - a loop in a condition is no inner loop; one in an else arm is', () => {
  // an inlined scan in an `if` test, the pixel loop's only loop (the compiler's own source has it)
  const src = `const ys = [1, 2, 3]
    export let f = (out) => { for (let i = 0; i < out.length; i++) if (ys.includes(i)) out[i] = i * 2 }`
  const on = run(src, PAIR_ON), js = oracle(src)
  for (const n of [0, 1, 4, 9]) {
    const a = new Float64Array(n).fill(-1), b = new Float64Array(n).fill(-1)
    on.f(a); js.f(b)
    is([...a], [...b], `${n} items, as JS`)
  }
  if (onKernel()) return // Exercise the host IR pass directly.
  // the same shape as the pass meets it: the loop in the test, with and without an else
  const scan = `(block (result i32) (local.set $j (i32.const 0))
    (block $sb (loop $sl (br_if $sb (i32.ge_s (local.get $j) (i32.const 3)))
      (local.set $j (i32.add (local.get $j) (i32.const 1))) (br $sl)))
    (i32.eq (local.get $j) (i32.and (local.get $i) (i32.const 3))))`
  const recurrence = `(local.set $x (f64.convert_i32_s (local.get $i))) (local.set $v (f64.const 0))
    (block $ib (loop $il (br_if $ib (f64.gt (local.get $x) (f64.const 100)))
      (local.set $x (f64.add (f64.mul (local.get $x) (f64.const 1.5)) (f64.const 1)))
      (local.set $v (f64.add (local.get $v) (f64.const 1))) (br $il)))`
  const kernel = (stmt) => `(module (memory (export "memory") 1)
    (func (export "f") (param $n i32) (local $i i32) (local $j i32) (local $x f64) (local $v f64)
      (block $ob (loop $ol (br_if $ob (i32.eqz (i32.lt_s (local.get $i) (local.get $n))))
        ${stmt}
        (f64.store (i32.shl (local.get $i) (i32.const 3)) (local.get $v))
        (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $ol)))))`
  for (const [label, stmt, pairs] of [
    ['a scan in the test, no else', `(local.set $v (f64.const 2)) (if ${scan} (then (local.set $v (f64.const 1))))`, false],
    ['a scan in the test, an else', `(if ${scan} (then (local.set $v (f64.const 1))) (else (local.set $v (f64.const 2))))`, false],
    ['a recurrence in the else arm', `(if (i32.and (local.get $i) (i32.const 1)) (then (local.set $v (f64.const -1))) (else ${recurrence}))`, true],
  ]) {
    const scalar = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(parseWat(kernel(stmt))))).exports
    const tree = parseWat(kernel(stmt))
    vectorizeLaneLocal(tree.find(n => Array.isArray(n) && n[0] === 'func'), { pairIterations: true })
    is(/\$__pi\d+_jl/.test(JSON.stringify(tree)), pairs, `${label}: ${pairs ? 'paired' : 'declined'}`)
    const lifted = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(tree))).exports
    for (const n of [0, 1, 2, 5, 8, 13]) {
      new Float64Array(scalar.memory.buffer).fill(7); new Float64Array(lifted.memory.buffer).fill(7)
      scalar.f(n); lifted.f(n)
      is([...new Float64Array(lifted.memory.buffer, 0, 14)], [...new Float64Array(scalar.memory.buffer, 0, 14)], `${label}, ${n} items`)
    }
  }
})

test('paired items - a local written on both arms of a test, then read, is the item\'s own', () => {
  // (each item writes `s` before it reads it: the next row's items do not read this one's. An
  // inlined helper's early return is this shape, its result local set on both arms)
  const src = pairKern(`let s
        if (v > 3.0) s = 0.5; else s = Math.sin(v)
        v += s`)
  ok(paired(src), 'the pixel loop is paired')
  const want = oracle(src)
  for (const optimize of new Set([...levels(0, 1, 2, 3, 'size'), 'speed'])) {
    const got = runVec(src, { optimize })
    for (const [w, h, k] of [[1, 3, 0], [2, 3, 0], [5, 7, -1], [63, 9, 0.3], [64, 48, 0]]) {
      want.render(k, w, h); got.render(k, w, h)
      is(got.cs(), want.cs(), `${optimize}: ${w}×${h} k=${k} = JS`)
    }
  }
})

test('paired items - over Number counters, a fixed element of another array opens the pair past one test', () => {
  // A pixel loop too large for an integral copy keeps its counters Numbers (the store's index a
  // truncated f64 cursor, `px[j]`), and reads an element of another array at a fixed index
  // (`seed[1]`, its address set ahead of the loop). The two arrays are two pointers: the pair
  // opens where they differ, and the loop as written runs where they are one.
  if (onKernel()) return // Exercise the host IR pass directly.
  const kernel = `(module (memory (export "memory") 1)
    (func (export "f") (param $pb f64) (param $qb f64) (param $w f64) (param $h i32)
      (local $p i32) (local $q i32) (local $e i32) (local $t i32) (local $py i32)
      (local $qx f64) (local $j f64) (local $x f64) (local $v f64) (local $s f64)
      (local.set $p (i32.wrap_i64 (i64.reinterpret_f64 (local.get $pb))))
      (local.set $q (i32.wrap_i64 (i64.reinterpret_f64 (local.get $qb))))
      (block $yb (loop $yl (br_if $yb (i32.eqz (i32.lt_s (local.get $py) (local.get $h))))
        (local.set $qx (f64.const 0))
        (block $ob
          (local.set $e (i32.add (local.get $q) (i32.const 8)))
          (loop $ol (br_if $ob (i32.eqz (f64.lt (local.get $qx) (local.get $w))))
            (local.set $t (local.get $e))
            (local.set $x (f64.add (local.get $qx) (f64.convert_i32_s (local.get $py))))
            (local.set $v (f64.const 0))
            (block $ib (loop $il (br_if $ib (f64.gt (local.get $x) (f64.const 100)))
              (local.set $x (f64.add (f64.mul (local.get $x) (f64.const 1.5)) (f64.load (local.get $t))))
              (local.set $v (f64.add (local.get $v) (f64.const 1))) (br $il)))
            (if (f64.gt (local.get $v) (f64.const 3)) (then (local.set $s (f64.const 0.5))) (else (local.set $s (f64.load (local.get $q)))))
            (f64.store (i32.add (local.get $p) (i32.shl (i32.wrap_i64 (i64.trunc_sat_f64_s (local.get $j))) (i32.const 3)))
              (f64.add (local.get $v) (local.get $s)))
            (local.set $j (f64.add (local.get $j) (f64.const 1)))
            (local.set $qx (f64.add (local.get $qx) (f64.const 1)))
            (br $ol)))
        (local.set $py (i32.add (local.get $py) (i32.const 1)))
        (br $yl)))))`
  const scalar = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(parseWat(kernel)))).exports
  const tree = parseWat(kernel)
  vectorizeLaneLocal(tree.find(n => Array.isArray(n) && n[0] === 'func'), { pairIterations: true })
  const text = JSON.stringify(tree)
  ok(/\$__pi\d+_jl/.test(text), 'paired')
  ok(/\["i32\.ne",\["local\.get","\$[pq]"\],\["local\.get","\$[pq]"\]\]/.test(text), 'behind the test of the two pointers')
  const lifted = new WebAssembly.Instance(new WebAssembly.Module(encodeWat(tree))).exports
  // (a pointer's word in the low half of a Number, as a box carries it)
  const box = (at) => { const d = new DataView(new ArrayBuffer(8)); d.setUint32(0, at, true); d.setUint32(4, 0x40000000, true); return d.getFloat64(0, true) }
  for (const [P, Q] of [[0, 4096], [4096, 0], [0, 0]]) for (const [w, h] of [[0, 2], [1, 1], [2, 3], [7, 3], [8, 4]]) {
    for (const m of [scalar, lifted]) { const f = new Float64Array(m.memory.buffer); f.fill(0); f[Q / 8] = 0.75; f[Q / 8 + 1] = 0.125 }
    scalar.f(box(P), box(Q), w, h); lifted.f(box(P), box(Q), w, h)
    is([...new Float64Array(lifted.memory.buffer, 0, 1024)], [...new Float64Array(scalar.memory.buffer, 0, 1024)], `${P === Q ? 'one array' : 'two arrays'}, ${w}×${h}`)
  }
  // the element read from the array the loop stores into: one array, whose distance no test of
  // a Number index decides
  const own = parseWat(kernel.replace('(i32.add (local.get $q) (i32.const 8))', '(i32.add (local.get $p) (i32.const 8))'))
  vectorizeLaneLocal(own.find(n => Array.isArray(n) && n[0] === 'func'), { pairIterations: true })
  ok(!/\$__pi\d+_jl/.test(JSON.stringify(own)), 'one array: not paired')
})

// Compound-top guard `while (escape && i < MAXIT)` — BOTH conditions in the while head, the ESCAPE
// FIRST (the natural way to write a mandelbrot).
const escKernCompound = (W, H, MAXIT, x0, dx, y0, dy) => `
  const W=${W}, H=${H}, MAXIT=${MAXIT}, X0=${x0}, DX=${dx}, Y0=${y0}, DY=${dy}
  let out = new Uint32Array(W*H)
  export let render = () => {
    for (let py=0; py<H; py++) {
      let cy = Y0 + py*DY
      for (let px=0; px<W; px++) {
        let cx = X0 + px*DX
        let zx=0.0, zy=0.0, i=0
        while (zx*zx + zy*zy <= 4.0 && i < MAXIT) { let nx = zx*zx - zy*zy + cx; zy = 2.0*zx*zy + cy; zx = nx; i = i + 1 }
        out[py*W+px] = i
      }
    }
  }
  export let cs = () => { let h=0x811c9dc5|0; for(let i=0;i<W*H;i++) h=((h^out[i])*0x01000193)|0; return h>>>0 }
`
test('escape-time f64x2 - compound-top guard, ESCAPE first (mandelbrot) bit-exact + vectorized', () => {
  const src = escKernCompound(64,64,256,-2.0,2.5/64,-1.25,2.5/64)
  const [sc, dc] = escRun(src)
  is(dc, sc)
  ok(orbits(wat(src, ESC_VEC)), 'compound-top escape-first in lanes, none frozen')
  // odd width (scalar tail) + a tiny MAXIT edge stay bit-exact
  const [sc2, dc2] = escRun(escKernCompound(63,40,256,-2.0,2.5/63,-1.25,2.5/40))
  is(dc2, sc2)
  const [sc3, dc3] = escRun(escKernCompound(32,16,2,-2.0,2.5/32,-1.25,2.5/16))
  is(dc3, sc3)
})

test('escape-time f64x2 - pure compound guard survives a call-bearing epilogue', () => {
  const src = `
    const out = new Float64Array(8)
    export function render(n, c) {
      for (let x = 0; x < n; x++) {
        let z = x * 0.25, i = 0
        while (i < 8 && z * z < 100) { z = z * z + c; i++ }
        out[x] = Math.sqrt(z)
      }
    }
    export function read(i) { return out[i] }
  `
  const scalar = runVec(src, ESC_SCALAR), vector = runVec(src, ESC_VEC), js = oracle(src)
  const w = wat(src, ESC_VEC)
  ok(orbits(w) && /f64x2\.sqrt/.test(w), 'the orbits and the root past them in lanes, no lane frozen a step at a time')
  for (const [n, c] of [[0, 0], [1, 0], [2, 0.1], [3, 0.1], [4, -0.25], [7, 0.5], [8, 0.5], [8, 0.5], [8, NaN], [0, 1], [8, 0.5]]) {
    scalar.render(n, c); vector.render(n, c); js.render(n, c)
    for (let i = 0; i < 8; i++) {
      is(vector.read(i), js.read(i), `Node parity at ${n}, ${c}, ${i}`)
      is(vector.read(i), scalar.read(i), `scalar parity at ${n}, ${c}, ${i}`)
    }
  }
})

// Burning-ship structure: escape break is AFTER the z-update (not before), the
// squares are inlined (no x2/y2 temps), the update uses Math.abs, the output is a
// smooth colour read from the post-loop z, and the store uses a parallel `j`
// counter (j++ alongside qx++).
const SHIP = (W, H, MAXIT, colour) => `
  let W=${W}, H=${H}, MAXIT=${MAXIT}
  let out = new Uint32Array(W*H)
  export let render = (cx, cy, scale) => {
    let j = 0, py = 0
    while (py < H) {
      let ry = py*scale + cy
      let qx = 0
      while (qx < W) {
        let rx = qx*scale + cx
        let x=0.0, y=0.0, it=0
        while (it < MAXIT) {
          let xt = x*x - y*y + rx
          y = 2.0*Math.abs(x*y) + ry
          x = xt
          if (x*x + y*y > 256.0) break
          it++
        }
        ${colour}
        j++; qx++
      }
      py++
    }
  }
  export let cs = () => { let h=0x811c9dc5|0; for(let i=0;i<W*H;i++) h=((h^out[i])*0x01000193)|0; return h>>>0 }
`
const SHIP_SMOOTH = `
  let gv = 0
  if (it < MAXIT) {
    let sqd = x*x + y*y
    let v = (it + 1.0 - Math.log2(0.5*Math.log(sqd))) / MAXIT
    if (v < 0.0) v = 0.0
    if (v > 1.0) v = 1.0
    gv = (Math.sqrt(v)*255.0)|0
  }
  out[j] = (255<<24)|(gv<<16)|(gv<<8)|gv`
const SHIP_INT = `out[j] = it`   // integer output through the parallel-counter store
const shipRun = (src, ...a) => {
  const sx = runVec(src, ESC_SCALAR), dx = runVec(src, ESC_VEC)
  sx.render(...a); dx.render(...a)
  // (a lane that is through frozen by a select a step was as slow as V8's loop: `orbits` holds the steps free of it)
  return [sx.cs() >>> 0, dx.cs() >>> 0, orbits(wat(src, ESC_VEC))]
}

test('escape-time f64x2 - burning-ship (escape-after-update, abs, colour epilogue)', () => {
  const [sc, dc, vec] = shipRun(SHIP(96, 96, 200, SHIP_SMOOTH), -0.5, -0.5, 0.02)
  is(dc, sc); ok(vec, 'ship vectorized')
})

test('escape-time f64x2 - burning-ship odd width + zoom regimes', () => {
  for (const [w, h, cx, cy, sc] of [[97,64,-0.5,-0.5,0.03],[80,80,-1.75,-0.03,0.001],[128,72,0.0,0.0,0.05]]) {
    const [a, b] = shipRun(SHIP(w, h, 200, SHIP_SMOOTH), cx, cy, sc)
    is(b, a, `ship ${w}x${h}`)
  }
})

test('escape-time f64x2 - parallel-counter store (j++) integer output', () => {
  const [sc, dc, vec] = shipRun(SHIP(64, 48, 256, SHIP_INT), -1.8, -0.08, 0.04)
  is(dc, sc); ok(vec, 'parallel-counter store vectorized')
})

test('escape-time f64x2 - burning-ship tiny widths (1,2,3 → tail)', () => {
  for (const w of [1, 2, 3]) {
    const [a, b] = shipRun(SHIP(w, 32, 200, SHIP_SMOOTH), -1.0, -0.5, 0.05)
    is(b, a, `ship width=${w}`)
  }
})

// Dual-exit structure (example-mandelbrot): the ESCAPE is the while-condition (with
// squares tee'd in the guard and reused in the body), the it-LIMIT is a mid-break, the
// pixel IV is f64 (param-bound `while (x < width)`), and the colour reads post-loop z.
// Exercises: symmetric top/mid keep matching (escape-at-top), tee extraction, the
// f64-converted limit compare (iter kept as f64x2), and f64 pixel-IV stepping.
const DUAL = (limit, colour) => `
  let mem = new Uint32Array(1<<18)
  const BAILOUT = 4.0, MAXIT = ${limit}
  export let render = (width, height, scale, cx, cy) => {
    let y = 0
    while (y < height) {
      let imag = y*scale + cy
      let x = 0
      while (x < width) {
        let real = x*scale + cx
        let ix = 0.0, iy = 0.0, ixSq = 0.0, iySq = 0.0, it = 0
        while ((ixSq = ix*ix) + (iySq = iy*iy) <= BAILOUT) {
          iy = 2.0*ix*iy + imag
          ix = ixSq - iySq + real
          if (it >= MAXIT) break
          it++
        }
        ${colour}
        x++
      }
      y++
    }
  }
  export let cs = (n) => { let h=0x811c9dc5|0; for(let i=0;i<n;i++) h=((h^mem[i])*0x01000193)|0; return h>>>0 }
`
const DUAL_SMOOTH = `
  let col = 0
  let sqd = ix*ix + iy*iy
  if (sqd > BAILOUT) {
    let v = (it + 1.0 - Math.log2(0.5*Math.log(sqd))) / MAXIT
    if (v < 0.0) v = 0.0
    if (v > 1.0) v = 1.0
    col = (v*255.0)|0
  }
  mem[(y*width + x)|0] = col`
const DUAL_INT = `mem[(y*width + x)|0] = it`
const dualRun = (src, ...a) => {
  const s = runVec(src, ESC_SCALAR), d = runVec(src, ESC_VEC)
  s.render(...a); d.render(...a)
  return [s.cs(4096) >>> 0, d.cs(4096) >>> 0, orbits(wat(src, ESC_VEC))]
}

test('escape-time f64x2 - Number counters preserve fractional and unordered limits', () => {
  const source = body => `export function f(width,limit,delta){
    width=width|0;limit=+limit;delta=+delta;const out=new Float64Array(width*2);
    for(let px=0;px<width;px++){const step=px*delta+delta;let x=0.0,y=0.0,it=0;
      ${body}
      out[px]=it;out[width+px]=x+y;
    }return out
  }`
  for (const loop of [
    'while(x*x<=4){x+=step;if(it>=limit)break;it++}',
    'while(!(it>=limit)){x+=step;if(x>4)break;y+=x;it++}',
  ]) {
    const src=source(loop), expected=oracle(src).f
    // (pixels two by two in one round are the cheaper where the lanes hold as few: pair-iterations.js)
    const LANES={optimize:{level:'speed',pairIterations:false}}
    const simd=runVec(src,LANES), pairs=runVec(src,ESC_VEC), scalar=runVec(src,ESC_SCALAR)
    ok(/f64x2\./.test(wat(src,LANES)), 'Number iterator keeps the vectorized escape loop')
    for(const [width,limit,delta] of [[0,0,1],[1,0,1],[2,-0,1],[3,2.5,0.5],[7,3,0.5],
      [8,NaN,3],[3,Infinity,3],[3,2147483648,3],[3,-1,3],[3,3,NaN],[7,3,0.5],[0,0,1]]) {
      const want=expected(width,limit,delta)
      is(scalar.f(width,limit,delta),want, `scalar ${width}/${limit}/${delta}`)
      is(simd.f(width,limit,delta),want, `SIMD ${width}/${limit}/${delta}`)
      is(pairs.f(width,limit,delta),want, `as built ${width}/${limit}/${delta}`)
    }
  }
})

test('escape-time f64x2 - counters read by updates and negative-zero seeds', () => {
  for(const [seed,update] of [['0','x+=it+step'],['-0','x+=step']]) {
    const src=`export function f(width){const out=new Float64Array(width*2);
      for(let px=0;px<width;px++){const step=px+3.0;let x=0.0,it=${seed};
        while(x*x<=4){${update};if(it>=0)break;it++}
        out[px]=1/it;out[width+px]=x;
      }return out}`
    const expected=oracle(src).f, got=runVec(src,ESC_VEC)
    for(const width of [0,1,2,3,7,7,0])is(got.f(width),expected(width), `${seed}: ${update}, width=${width}`)
  }
})

test('escape-time f64x2 - a counter carried between pixels is not reset', () => {
  const src=`export function f(width,limit){width=width|0;limit=+limit;
    const out=new Float64Array(width*2);let it=0;
    for(let px=0;px<width;px++){const step=px*0.25+0.25;let x=0.0;
      while(x*x<=4){x+=step;if(it>=limit)break;it++}
      out[px]=it;out[width+px]=x;
    }return out}`
  const expected=oracle(src).f, got=runVec(src,ESC_VEC)
  for(const [width,limit] of [[0,0],[1,2.5],[2,2.5],[3,2.5],[7,2.5],[8,3],[3,NaN],[0,0],[7,2.5]])
    is(got.f(width,limit),expected(width,limit), `${width}/${limit}`)
  ok(!/f64x2\./.test(wat(src,ESC_VEC)), 'per-pixel vectorization needs a per-pixel counter seed')
})

test('escape-time f64x2 - dual-exit smooth colour (escape=while-cond, f64 IV)', () => {
  const [sc, dc, vec] = dualRun(DUAL(256, DUAL_SMOOTH), 64, 48, 0.05, -2.0, -1.2)
  is(dc, sc); ok(vec, 'dual-exit vectorized')
})

test('escape-time f64x2 - dual-exit integer + odd width + low limit', () => {
  let r = dualRun(DUAL(256, DUAL_INT), 64, 48, 0.05, -2.0, -1.2); is(r[1], r[0]); ok(r[2])
  r = dualRun(DUAL(256, DUAL_SMOOTH), 63, 40, 0.06, -2.0, -1.2); is(r[1], r[0])
  r = dualRun(DUAL(3, DUAL_SMOOTH), 48, 32, 0.08, -2.0, -1.2); is(r[1], r[0])
})

// CLASS A — NaN masking. A single-component escape (`zx > 2`) lets the orbit overflow to
// Inf→NaN WITHOUT escaping; scalar `NOT(NaN > 2)` is true (keeps iterating to MAXIT), so the
// SIMD keep must also be true on NaN. Lowering ¬(a>b) as `a<=b` is false on NaN and would
// wrongly deactivate the lane — the keep must be v128.not(direct compare).
test('escape-time f64x2 - NaN keep: single-component escape (zx>2 / zy>2)', () => {
  const mk = (comp) => `
    const W=64, H=64, MAXIT=64, X0=-2.0, DX=4.0/64, Y0=-2.0, DY=4.0/64
    let out = new Uint32Array(W*H)
    export let render = () => {
      for (let py=0; py<H; py++) { let cy=Y0+py*DY
        for (let px=0; px<W; px++) { let cx=X0+px*DX
          let zx=0.0, zy=0.0, i=0
          while (i<MAXIT) { let x2=zx*zx, y2=zy*zy; zy=2.0*zx*zy+cy; if (${comp})break; zx=x2-y2+cx; i++ }
          out[py*W+px]=i } } }
    export let cs = () => { let h=0x811c9dc5|0; for(let i=0;i<W*H;i++) h=((h^out[i])*0x01000193)|0; return h>>>0 }`
  for (const comp of ['zx>2.0', 'zy>2.0']) {
    const src = mk(comp)
    const s = runVec(src, ESC_SCALAR), d = runVec(src, ESC_VEC)
    s.render(); d.render()
    is(d.cs() >>> 0, s.cs() >>> 0, `escape ${comp}`)
    ok(/v128\.bitselect/.test(wat(src, ESC_VEC)), `${comp} vectorized`)
  }
})

// CLASS B — per-pixel c-var derived from another per-pixel c-var. `bail = 4 + cx*cx` (cx
// itself derived from the pixel IV) must give lane 1 the cx(px+1)-based threshold; a px-only
// substitution can't follow the cx chain, so lanes are built by lifting the init through each
// dependency's already-built lane.
test('escape-time f64x2 - per-pixel threshold derived from a c-var', () => {
  const mk = (bail) => `
    const W=64, H=64, MAXIT=64, X0=-2.0, DX=4.0/64, Y0=-2.0, DY=4.0/64
    let out = new Uint32Array(W*H)
    export let render = () => {
      for (let py=0; py<H; py++) { let cy=Y0+py*DY
        for (let px=0; px<W; px++) { let cx=X0+px*DX
          let zx=0.0, zy=0.0, i=0
          let bail = ${bail}
          while (i<MAXIT) { let x2=zx*zx, y2=zy*zy; if (x2+y2>bail)break; zy=2.0*zx*zy+cy; zx=x2-y2+cx; i++ }
          out[py*W+px]=i } } }
    export let cs = () => { let h=0x811c9dc5|0; for(let i=0;i<W*H;i++) h=((h^out[i])*0x01000193)|0; return h>>>0 }`
  for (const bail of ['4.0+cx*cx', '4.0+cx*cy', '4.0+cx*cx+cy*cy']) {
    const src = mk(bail)
    const s = runVec(src, ESC_SCALAR), d = runVec(src, ESC_VEC)
    s.render(); d.render()
    is(d.cs() >>> 0, s.cs() >>> 0, `bail=${bail}`)
    const w = wat(src, ESC_VEC)
    ok(orbits(w), `bail=${bail}: orbits in lanes, none frozen`)
  }
})

// What a break assigns (`if (esc) { found = 1; break }`) is each lane's own: lanes no break
// converges keep the value the pixel set before the loop, and one not set there is the last
// pixel's.
test('escape-time f64x2 - a break\'s assignments are each lane\'s, seeded as the pixel sets them', () => {
  const mk = (decl, init, breaks) => `
    let out = new Float64Array(64 * 16)
    export let render = (W, H, cx0, cy0, s) => {
      ${decl}
      for (let py = 0; py < H; py++) for (let px = 0; px < W; px++) {
        let cx = cx0 + px * s, cy = cy0 + py * s
        let x = 0.0, y = 0.0, it = 0${init}
        while (it < 50) {
          let nx = x * x - y * y + cx
          y = 2.0 * x * y + cy
          x = nx
          ${breaks}
          it++
        }
        out[py * W + px] = it + root * 1000
      }
    }
    export let get = (i) => out[i]`
  const two = 'if (x * x + y * y > 4.0) { root = 1; break }\n if (x * x + y * y < 0.0001) { root = 2; break }'
  for (const [label, src, lifts] of [
    ['one break assigns', mk('', ', root = 0', 'if (x * x + y * y > 4.0) { root = 1; break }'), true],
    ['two breaks, an outcome set to -1', mk('', ', root = -1', two), true],
    ['two breaks, an outcome set to 0', mk('', ', root = 0', two), true],
    ['two breaks, an outcome the last pixel set', mk('let root = 0', '', two), false],
  ]) {
    is(/f64x2\./.test(wat(src, ESC_VEC)), lifts, `${label}: ${lifts ? 'lifts' : 'stays scalar'}`)
    const d = runVec(src, ESC_VEC), js = oracle(src)
    for (const [W, H, a, b, s] of [[64, 16, -2, -1, 0.05], [7, 3, -1.5, -0.5, 0.1], [9, 4, -0.1, -0.1, 0.02]]) {
      d.render(W, H, a, b, s); js.render(W, H, a, b, s)
      const at = []
      for (let i = 0; i < W * H; i++) if (!Object.is(d.get(i), js.get(i))) at.push(i)
      is(at.length, 0, `${label}, ${W}x${H}: as JS`)
    }
  }
})

test('SIMD multi-pixel - 4-pixel RGBA box blur (the Zig-matcher)', () => {
  // Pixels side by side, their channels' windows summed in halves (`windows`), past the peel of the clamps: bit for
  // bit the loop as written across dims, radii, odd widths and the pixels the strips leave.
  const blur = (w, h, r) => `export let main = () => {
    const src = new Uint8Array(${w * h * 4}), dst = new Uint8Array(${w * h * 4})
    let s = 0x1234abcd|0
    for (let i = 0; i < ${w * h * 4}; i++) { s ^= s<<13; s ^= s>>>17; s ^= s<<5; src[i] = (s>>>0)&255 }
    const ww = ${w}|0, hh = ${h}|0, rr = ${r}|0, win = 2*rr+1
    for (let y = 0; y < hh; y++) { const row = y*ww
      for (let x = 0; x < ww; x++) {
        let sr=0,sg=0,sb=0,sa=0
        for (let k=-rr; k<=rr; k++) { let xi=x+k; if(xi<0)xi=0; else if(xi>=ww)xi=ww-1; const p=(row+xi)<<2; sr+=src[p];sg+=src[p+1];sb+=src[p+2];sa+=src[p+3] }
        const o=(row+x)<<2; dst[o]=(sr/win)|0; dst[o+1]=(sg/win)|0; dst[o+2]=(sb/win)|0; dst[o+3]=(sa/win)|0
      } }
    let acc = 0; for (let i = 0; i < ${w * h * 4}; i++) acc = (acc + dst[i])|0
    return acc
  }`
  const ON = { optimize: 'speed' }, OFF = { optimize: { level: 'speed', vectorizeLaneLocal: false } }
  for (const [w, h, r] of [[64, 8, 4], [63, 5, 4], [17, 3, 2], [15, 4, 1], [14, 4, 2], [8, 8, 3], [7, 7, 2], [6, 3, 1], [5, 5, 1], [4, 4, 0], [3, 3, 1], [9, 9, 3]])
    is(runVec(blur(w, h, r), ON).main(), runVec(blur(w, h, r), OFF).main(), `blur ${w}x${h} r=${r}`)
  ok(windows(wat(blur(64, 8, 4), ON)), 'windows of channels in halves')
})

test('SIMD multi-pixel - vertical box blur (outer-loop peel + 4-pixel SIMD)', () => {
  // The vertical pass taps the OUTER y-loop (yi=y+k, index (yi*w+x)<<2). clamp-peel
  // must peel that outer loop (its body is a single inner loop, not a `;` sequence),
  // and the pixels of a row run side by side. Bit-exact vs the loop as written.
  const vblur = (w, h, r) => `export let main = () => {
    const src = new Uint8Array(${w * h * 4}), dst = new Uint8Array(${w * h * 4})
    let s = 0x1234abcd|0
    for (let i = 0; i < ${w * h * 4}; i++) { s ^= s<<13; s ^= s>>>17; s ^= s<<5; src[i] = (s>>>0)&255 }
    const ww = ${w}|0, hh = ${h}|0, rr = ${r}|0, win = 2*rr+1
    for (let y = 0; y < hh; y++)
      for (let x = 0; x < ww; x++) {
        let sr=0,sg=0,sb=0,sa=0
        for (let k=-rr; k<=rr; k++) { let yi=y+k; if(yi<0)yi=0; else if(yi>=hh)yi=hh-1; const p=(yi*ww+x)<<2; sr+=src[p];sg+=src[p+1];sb+=src[p+2];sa+=src[p+3] }
        const o=(y*ww+x)<<2; dst[o]=(sr/win)|0; dst[o+1]=(sg/win)|0; dst[o+2]=(sb/win)|0; dst[o+3]=(sa/win)|0
      }
    let acc = 0; for (let i = 0; i < ${w * h * 4}; i++) acc = (acc + dst[i])|0
    return acc
  }`
  const ON = { optimize: 'speed' }, OFF = { optimize: { level: 'speed', vectorizeLaneLocal: false } }
  for (const [w, h, r] of [[64, 8, 4], [63, 7, 3], [17, 9, 2], [15, 5, 1], [8, 8, 3], [7, 7, 2], [5, 5, 1], [9, 9, 4], [4, 4, 1]])
    is(runVec(vblur(w, h, r), ON).main(), runVec(vblur(w, h, r), OFF).main(), `vblur ${w}x${h} r=${r}`)
  // (rows 4..11 are the interior: at 8 rows and a radius of 4 there is none, and the
  // intervals drop the loop that would run it)
  ok(windows(wat(vblur(64, 16, 4), ON)), 'windows of channels in halves on the vertical pass')
})

test('SIMD channel order - permuted RGBA channels stay positionally correct', () => {
  // Lane c of a pixel holds the accumulator that summed source byte c, whichever the program calls it. The two
  // orders coincide for an identity-order blur, and a sum of all bytes cannot tell them apart: this program permutes
  // which channel each accumulator reads and stores, and checks a rolling hash by position. Oracle = the
  // unoptimized (no-SIMD) compile. rp[off] = accumulator (0..3) fed by source offset `off`;
  // sp[m] = accumulator stored at output offset m. acc names a0..a3.
  const rd = (acc, off) => `${acc}+=src[${off === 0 ? 'p' : 'p+' + off}]`
  const wr = (off, acc) => `dst[${off === 0 ? 'o' : 'o+' + off}]=(${acc}/win)|0`
  const blur = (w, r, rp, sp) => `export let main = () => {
    const W=${w}|0, R=${r}|0, N=W*4, src=new Uint8Array(N), dst=new Uint8Array(N)
    let s = 0x1234abcd|0
    for (let i=0;i<N;i++){ s^=s<<13; s^=s>>>17; s^=s<<5; src[i]=(s>>>0)&255 }
    const win=2*R+1
    for (let x=0;x<W;x++){ let a0=0,a1=0,a2=0,a3=0
      for (let k=-R;k<=R;k++){ let xi=x+k; if(xi<0)xi=0; else if(xi>=W)xi=W-1; const p=xi<<2
        ${[0, 1, 2, 3].map(off => rd('a' + rp[off], off)).join('; ')} }
      const o=x<<2; ${[0, 1, 2, 3].map(m => wr(m, 'a' + sp[m])).join('; ')} }
    let h=0; for (let i=0;i<N;i++) h=(h*31+dst[i])|0; return h
  }`
  const ON = { optimize: 'speed' }, NO = { optimize: { vectorizeLaneLocal: false } }   // SIMD vs scalar oracle
  const id = [0, 1, 2, 3]
  // an identity store (sp=id) lets the lanes fire; varied read perms exercise the map.
  const perms = [[0, 1, 2, 3], [3, 0, 2, 1], [1, 0, 3, 2], [2, 3, 0, 1], [3, 2, 1, 0]]
  let firedB = false
  for (const w of [20, 67]) for (const r of [2, 4]) for (const rp of perms) {
    const src = blur(w, r, rp, id), m = jzWat(src, ON)
    is(m.exports.main(), runVec(src, NO).main(), `chan-perm w=${w} r=${r} rp=${rp}`)
    if (windows(m.wat)) firedB = true
  }
  ok(firedB, 'a permuted-channel blur in lanes (else the test is hollow)')
  // a non-identity read perm in a row narrower than its windows
  is(runVec(blur(6, 1, [3, 0, 2, 1], id), ON).main(), runVec(blur(6, 1, [3, 0, 2, 1], id), NO).main(), 'permuted, a narrow row')
})

test('SIMD multi-pixel - blurs whose pixels read apart, or whose stores read the pixel', () => {
  // Pixels side by side read their windows by one load only where the next pixel's is the next in memory; and what a
  // pixel stores of its own counter is each lane's. A hash by position shows a lane that takes another's.
  // Oracle = no-SIMD compile.
  const ON = { optimize: 'speed' }, NO = { optimize: { vectorizeLaneLocal: false } }
  const wrap = (w, body) => `export let main = () => {
    const W=${w}|0, H=8|0, R=4|0, N=W*H*4, src=new Uint8Array(N*4), dst=new Uint8Array(N)
    let s = 0x1234abcd|0
    for (let i=0;i<N*4;i++){ s^=s<<13; s^=s>>>17; s^=s<<5; src[i]=(s>>>0)&255 }
    const win=2*R+1
    for (let y=0;y<H;y++){ const row=y*W
      for (let x=0;x<W;x++){ let sr=0,sg=0,sb=0,sa=0
        ${body}
        const o=(row+x)<<2; dst[o]=(sr/win)|0; dst[o+1]=(sg/win)|0; dst[o+2]=(sb/win)|0; dst[o+3]=(sa/win)|0 } }
    let h=0; for (let i=0;i<N;i++) h=(h*31+dst[i])|0; return h
  }`
  // a source two columns apart
  const stride2 = wrap(64, `for (let k=-R;k<=R;k++){ const xi=x+k, p=(xi*2+row)<<2; sr+=src[p];sg+=src[p+1];sb+=src[p+2];sa+=src[p+3] }`)
  // a source whose stride is the tap's: column x*(1+k)
  const varstride = wrap(64, `for (let k=-R;k<=R;k++){ const p=(row + x + k*x)<<2; sr+=src[p];sg+=src[p+1];sb+=src[p+2];sa+=src[p+3] }`)
  // the pixel in the store's value: (sr+x) is each lane's own
  const pivotStore = `export let main = () => {
    const W=64|0,H=8|0,R=4|0,N=W*H*4,src=new Uint8Array(N),dst=new Uint8Array(N)
    let s=0x1234abcd|0; for (let i=0;i<N;i++){ s^=s<<13; s^=s>>>17; s^=s<<5; src[i]=(s>>>0)&255 }
    for (let y=0;y<H;y++){ const row=y*W
      for (let x=0;x<W;x++){ let sr=0,sg=0,sb=0,sa=0
        for (let k=-R;k<=R;k++){ let xi=x+k; if(xi<0)xi=0; else if(xi>=W)xi=W-1; const p=(row+xi)<<2; sr+=src[p];sg+=src[p+1];sb+=src[p+2];sa+=src[p+3] }
        const o=(row+x)<<2; dst[o]=(sr+x)&255; dst[o+1]=(sg+x)&255; dst[o+2]=(sb+x)&255; dst[o+3]=(sa+x)&255 } }
    let h=0; for (let i=0;i<N;i++) h=(h*31+dst[i])|0; return h }`
  for (const [name, src] of [['stride-2 source', stride2], ['non-constant stride', varstride], ['pivot in store value', pivotStore]]) {
    is(runVec(src, ON).main(), runVec(src, NO).main(), `${name}: bit-exact`)
  }
})

test('SIMD vectorize - LICM preamble before the loop: pure lifts, impure bails', () => {
  // The map accepts a PURE LICM-hoisted invariant `(local.set $__liN …)` ahead of
  // the inner loop (the particle integrator's G*DT) — cloning it before the SIMD block —
  // and f64x2-lifts the SoA update, bit-exact. It must NOT be lured into vectorizing a
  // loop whose block preamble carries a SIDE EFFECT (a for-in's `$__inl_ptr = (call
  // $__alloc …)`): cloning that would allocate twice and miscompile.
  const ON = { optimize: 'speed' }, NO = { optimize: { level: 'speed', vectorizeLaneLocal: false } }
  const integ = `export let main = () => {
    const N=1024, vx=new Float64Array(N), x=new Float64Array(N)
    let s=0x1234abcd|0
    for (let i=0;i<N;i++){ s^=s<<13; s^=s>>>17; s^=s<<5; vx[i]=(s>>>0)/4294967296-0.5; x[i]=i*0.25 }
    const step = (vx, x, n, dvy) => { for (let i=0;i<n;i++){ vx[i]=vx[i]+dvy; x[i]=x[i]+vx[i]*0.5 } }
    for (let f=0;f<128;f++) step(vx, x, N, -0.153125)
    let acc=0; for (let i=0;i<N;i++) acc+=x[i]; return (acc*1000)|0
  }`
  is(runVec(integ, ON).main(), runVec(integ, NO).main(), 'SoA f64 integrator bit-exact')
  ok(/f64x2/.test(wat(integ, ON)), 'SoA f64 integrator must f64x2-vectorize')
  // a for-in over an object literal compiles the object to an alloc'd buffer, so its
  // block preamble is the impure `$__inl_ptr = (call $__alloc …)`. The cover-paren LHS
  // assigns the key into a scalar `x` each step — must stay scalar (no v128) and correct.
  const forin = `export let main = () => { let x=0; let n=0; for ((x) in {a:1,b:2,c:3}) n=n+1; return n }`
  is(runVec(forin, ON).main(), runVec(forin, NO).main(), 'impure-setup for-in bit-exact')
  ok(!/v128|f64x2|i32x4\./.test(wat(forin, ON)), 'impure-setup for-in must NOT vectorize')
})

test('SIMD map-reduce - bit-exact f64 reduction (the n-body force loop)', () => {
  // A loop with MULTIPLE f64 accumulators whose per-iteration contributions are
  // independent of the accumulators (direct-summation gravity). It vectorizes 2
  // interactions per step in f64x2 then accumulates each lane IN SCALAR ORDER, so the
  // reduction is BIT-EXACT vs the unoptimized scalar truth (every f64x2 op is IEEE-754-
  // identical per lane; the per-accumulator addition order is preserved). Odd N exercises
  // the ≤1-element scalar remainder.
  const nb = (N) => `export let main = () => {
    const N=${N}, px=new Float64Array(N), py=new Float64Array(N), pz=new Float64Array(N), mm=new Float64Array(N)
    let s=0x1234abcd|0
    for(let i=0;i<N;i++){ s^=s<<13;s^=s>>>17;s^=s<<5; px[i]=(s>>>0)/4294967296*2-1; py[i]=i*0.013-3; pz[i]=i*0.007; mm[i]=1+(i&7)*0.1 }
    let acc=0
    for(let it=0;it<4;it++) for(let i=0;i<N;i++){
      const xi=px[i],yi=py[i],zi=pz[i]; let ax=0,ay=0,az=0
      for(let j=0;j<N;j++){ const dx=px[j]-xi,dy=py[j]-yi,dz=pz[j]-zi
        const r2=dx*dx+dy*dy+dz*dz+0.05; const inv=1/(r2*Math.sqrt(r2)); const f=mm[j]*inv
        ax+=dx*f; ay+=dy*f; az+=dz*f }
      acc += ax*0.013 + ay*0.017 + az*0.019 }
    return (acc*1e6)|0 }`
  const ON = { optimize: 'speed' }, O0 = { optimize: false }   // O0 = scalar ground truth
  for (const N of [9, 16, 17, 64, 65, 128, 256, 257])
    is(runVec(nb(N), ON).main(), runVec(nb(N), O0).main(), `n-body N=${N} bit-exact`)
  ok(/f64x2\.sqrt/.test(wat(nb(64), ON)), 'f64x2 map-reduce must fire on the n-body force loop')
})

test('SIMD reduce - offset-indexed dot (matmul A[off+i]*B[off+i]) folds the invariant into the base', () => {
  // The index `off+i` lowers to (i32.shl (i32.add off i) 3): the address is read as a sum
  // (optimize/address.js), the loop-invariant `off` a part of its base ⇒ bit-exact. Small-int
  // data keeps the product-sum exact in f64.
  const mm = (N) => `export let main = () => {
    const N=${N}, A=new Float64Array(N*N), B=new Float64Array(N*N), C=new Float64Array(N*N)
    for(let i=0;i<N*N;i++){ A[i]=(i%13)-6; B[i]=((i*7)%11)-5 }
    for(let i=0;i<N;i++){ const ai=i*N
      for(let j=0;j<N;j++){ const bj=j*N
        let s=0; for(let k=0;k<N;k++) s+=A[ai+k]*B[bj+k]; C[i*N+j]=s } }
    let h=0; for(let i=0;i<N*N;i++) h=(h+(C[i]|0))|0; return h }`
  const ON = { optimize: 'speed' }, O0 = { optimize: false }   // O0 = scalar ground truth
  // N≥8 so the inner k-loop actually reaches the SIMD width; N≤4 is left to a
  // separate, pre-existing watOptimize miscompile of tiny matmuls (unrelated to the
  // fold — it reproduces with vectorizeLaneLocal:false).
  for (const N of [8, 9, 16, 17, 32, 64])
    is(runVec(mm(N), ON).main(), runVec(mm(N), O0).main(), `matmul N=${N} offset-dot bit-exact`)
  ok(hasV128(wat(mm(16), ON)), 'offset-indexed dot must vectorize (INV folded into base)')
})

// Neighbour reads: `a[i±1]`, 2-D `a[c±1]`, a[rn+x] (c = rc+x a derived counter). Each lane
// computes what its pass does (a map reorders nothing within a pass), so the store is the host's
// own: held to the JS oracle, the checksum's sum in the loop's order.
const STENCIL = { optimize: { level: 'speed', relaxedFloat: false } }

test('SIMD stencil - 3-point bit-exact + vectorized (incl. odd-width tail)', () => {
  if (belowOpt(2)) return
  const src = (k) => `
    let a = new Float64Array(320), b = new Float64Array(320)
    export let main = () => {
      let i = 0; while (i < 320) { a[i] = ((i * 37) % 101) * 0.13 + i*0.001; i++ }
      for (let j = 1; j < ${k}; j++) b[j] = a[j-1] + a[j] + a[j+1]
      let s = 0.0, t = 0; while (t < ${k}) { s += b[t]; t++ }
      return s
    }`
  for (const k of [301, 300, 200, 17, 16, 3])
    is(runVec(src(k), STENCIL).main(), oracle(src(k)).main(), `3-point k=${k} bit-exact`)
  const w = wat(src(301), STENCIL)
  ok(hasV128(w), 'stencil vectorized')
  ok(/v128\.load offset/.test(w), 'a[j+1] folds onto a[j] tee via memarg offset')
})

test('SIMD stencil - 5-point with derived IV (c = rc + x) bit-exact', () => {
  if (belowOpt(2)) return
  // 2-D laplacian-ish sweep over distinct read/write buffers — the waves shape.
  const src = (n) => `
    let a = new Float64Array(${n*n}), b = new Float64Array(${n*n})
    export let main = () => {
      let i = 0; while (i < ${n*n}) { a[i] = ((i * 37) % 101) * 0.07 - 3.0 + (i&15)*0.01; i++ }
      let w = ${n}, y = 1
      while (y < ${n-1}) {
        let rc = y * w, rn = rc - w, rs = rc + w, x = 1
        while (x < w - 1) {
          let c = rc + x
          b[c] = a[rn+x] + a[rs+x] + a[c-1] + a[c+1] - 4.0 * a[c]
          x++
        }
        y++
      }
      let s = 0.0, t = 0; while (t < ${n*n}) { s += b[t]; t++ }
      return s
    }`
  for (const n of [24, 25, 16])
    is(runVec(src(n), STENCIL).main(), oracle(src(n)).main(), `5-point n=${n} bit-exact`)
  ok(hasV128(wat(src(24), STENCIL)), '5-point stencil with derived IV vectorized')
})

test('SIMD stencil - inline row base (idx = y*w + x) bit-exact', () => {
  if (belowOpt(2)) return
  // No precomputed row-base local: the index is `y*w + x` inline. ivCoeff treats the
  // invariant×invariant `y*w` as coeff 0, so `idx` is still a stride-1 derived IV.
  const src = (n) => `
    let a = new Float64Array(${n*n}), b = new Float64Array(${n*n})
    export let main = () => {
      let i = 0; while (i < ${n*n}) { a[i] = ((i * 37) % 101) * 0.07 - 3.0; i++ }
      let w = ${n}, h = ${n}, y = 1
      while (y < h-1) { let x = 1; while (x < w-1) { let idx = y*w + x; b[idx] = a[idx-1] + a[idx+1] - 2.0*a[idx]; x++ } y++ }
      let s = 0.0, t = 0; while (t < ${n*n}) { s += b[t]; t++ }
      return s
    }`
  for (const n of [24, 25])
    is(runVec(src(n), STENCIL).main(), oracle(src(n)).main(), `inline-row n=${n} bit-exact`)
  ok(hasV128(wat(src(24), STENCIL)), 'inline y*w+x stencil vectorized')
})

test('SIMD stencil - in-place (a[i]=a[i-1]+a[i]) is loop-carried: bails, stays correct', () => {
  if (belowOpt(2)) return
  // Reading the WRITTEN array at a shifted index is loop-carried — SIMD would read
  // stale data: the loop stays scalar.
  const src = `
    let a = new Float64Array(128)
    export let main = () => {
      let i = 0; while (i < 128) { a[i] = (i % 7) * 0.5 + 1.0; i++ }
      for (let j = 1; j < 120; j++) a[j] = a[j-1] + a[j]
      let s = 0.0, t = 0; while (t < 128) { s += a[t]; t++ }
      return s
    }`
  is(runVec(src, STENCIL).main(), oracle(src).main(), 'the dependent updates match native JS')
  // (the loop alone in its function: no lane of it is stored back)
  const alone = `let a = new Float64Array(128)\nexport let f = () => { for (let j = 1; j < 120; j++) a[j] = a[j-1] + a[j] }`
  ok(!/v128\.store/.test(wat(alone, STENCIL)), 'in-place stencil not vectorized (no v128 store-back)')
})

// A pixel loop that computes a double from its index (cos, sin, sqrt), packs it to a colour and stores it: pixels
// side by side in lanes, a library call by the one that answers for two bit for bit ($math.*2), the pack in words.
// Bit for bit the build with the vectorizer off; odd widths leave pixels to the loop as written.
const PPC_ON = { optimize: 'speed' }, PPC_NO = { optimize: { level: 'speed', vectorizeLaneLocal: false } }
const PPC_TRIG = (W, H) => `
  let W=${W}, H=${H}
  let out = new Uint32Array(W*H)
  export let render = (t) => {
    let j=0, py=0
    while (py < H) {
      let cyn = Math.cos(py*0.05 + t)            // hoisted per row
      let qx = 0
      while (qx < W) {
        let x = qx*0.05
        let f = Math.cos(x*3.0)*cyn - Math.cos(x*2.0)
        let g = (Math.abs(f)*127.0)|0
        if (g > 255) g = 255
        out[j] = (255<<24)|(g<<16)|(g<<8)|g
        j++; qx++
      }
      py++
    }
  }
  export let cs = () => { let h=0x811c9dc5|0; for(let i=0;i<W*H;i++) h=((h^out[i])*0x01000193)|0; return h>>>0 }`

// Two cosines and little else a pixel are 0.90 to 0.96 of the loop's time on the M4, inside the price's own error:
// the loop stays. A square root and a division beside them, and it is taken.
test('per-pixel-color f64x2 - trig kernel (chladni shape: cos→u32, bit-exact + vectorized)', () => {
  const src = PPC_TRIG(64, 48)
  const on = runVec(src, PPC_ON), no = runVec(src, PPC_NO)
  on.render(0.7); no.render(0.7)
  is(on.cs() >>> 0, no.cs() >>> 0, 'trig per-pixel-color bit-exact vs scalar')
  const more = src.replace('Math.abs(f)*127.0', 'Math.sqrt(Math.abs(f) / (1 + x * x))*127.0')
  ok(more !== src, 'the root is in')
  const lifted = runVec(more, PPC_ON), plain = runVec(more, PPC_NO)
  lifted.render(0.7); plain.render(0.7)
  is(lifted.cs() >>> 0, plain.cs() >>> 0, 'with a root bit-exact vs scalar')
  ok(/call \$math\.cos2/.test(wat(more, PPC_ON)), 'per-pixel Math.cos by the $math.cos2 that answers for two')
})

test('per-pixel-color f64x2 - odd widths exercise the scalar tail (bit-exact)', () => {
  for (const W of [1, 2, 3, 7, 31, 65]) {
    const src = PPC_TRIG(W, 5)
    const on = runVec(src, PPC_ON), no = runVec(src, PPC_NO)
    on.render(0.3); no.render(0.3)
    is(on.cs() >>> 0, no.cs() >>> 0, `trig per-pixel-color width=${W} bit-exact`)
  }
})

// Phase 2: a sin+sqrt heavy pixel with an `a ** γ` sRGB pack. sin/sqrt go 2-wide; the constant-γ pow
// lowers at emit-time to exp(γ·log a) (module/math.js emitPow — bit-identical to $math.pow for finite
// x), which the lift then carries as TRUE 2-wide $math.log_v / $math.exp_v (both lanes one poly), so
// the whole pixel is vectorized — better than the old per-lane-scalar $math.pow2 mirror. Both the
// conditional (→ v128.bitselect) and the |0 pack must stay bit-exact.
const PPC_POW = `
  let W=64, H=48
  let mem = new Uint32Array(W*H)
  export let render = (t) => {
    let py=0
    while (py < H) {
      let qx=0
      while (qx < W) {
        let off = py*W + qx
        let x = qx*0.04, y = py*0.04
        let a = Math.abs(Math.sin(Math.sqrt(x*x + y*y)*4.0 - t)) * 0.5
        let s = a <= 0.0031308 ? a*12.92 : 1.055*(a**(1.0/2.4)) - 0.055
        let vi = (s*255.0)|0
        if (vi > 255) vi = 255
        mem[off] = (255<<24)|(vi<<16)|(vi<<8)|vi
        qx++
      }
      py++
    }
  }
  export let cs = () => { let h=0x811c9dc5|0; for(let i=0;i<W*H;i++) h=((h^mem[i])*0x01000193)|0; return h>>>0 }`

test('per-pixel-color f64x2 - sin+sqrt+pow kernel (interference shape: bit-exact + pow2)', () => {
  if (onKernel()) return  // 2-wide trig/pow lowering is a host-codegen assertion (kernel ignores the optimize level); value parity is the fuzz gate's job
  const on = runVec(PPC_POW, PPC_ON), no = runVec(PPC_POW, PPC_NO)
  on.render(0.5); no.render(0.5)
  is(on.cs() >>> 0, no.cs() >>> 0, 'sin+sqrt+pow per-pixel-color bit-exact vs scalar')
  const w = wat(PPC_POW, PPC_ON)
  ok(/call \$math\.sin2/.test(w) && /f64x2\.sqrt/.test(w), 'sin + sqrt vectorized 2-wide')
  ok(/call \$math\.pow2/.test(w), 'a**γ → per-lane $math.pow2: the scalar pow kernel on both lanes, bit-exact with the scalar loop')
  ok(!/call \$math\.log_v/.test(w) && !/call \$math\.exp_v/.test(w), 'no 2-wide exp∘log second algorithm')
})

// Multi-caller SIMD-helper inlining
// A hand-vectorized hot loop's per-step helper (e.g. a raymarcher's SDF) is called every
// iteration but never inlined by V8's wasm JIT, so the call overhead is pure tax.
const INLINE_SRC = `
let len = (x, y, z) => f32x4.sqrt(f32x4.add(f32x4.add(f32x4.mul(x, x), f32x4.mul(y, y)), f32x4.mul(z, z)))
let sdf = (x, y, z) => f32x4.sub(len(x, y, z), f32x4.splat(0.55))
export let main = (a, b, c) => {
  let p = f32x4.splat(a), q = f32x4.splat(b), r = f32x4.splat(c)
  let s = f32x4.add(f32x4.add(sdf(p, q, r), sdf(q, r, p)), sdf(r, p, q))
  return f32x4.lane(s, 0)
}`
test('SIMD inline - small v128 helpers fold into every caller at speed, bit-exact', () => {
  // Bit-exact: inlining is pure substitution, so the speed result must equal the level-2 (called) one.
  const base = runVec(INLINE_SRC, { optimize: 2 }), fast = runVec(INLINE_SRC, { optimize: 'speed' })
  for (const [a, b, c] of [[1.1, 2.2, 3.3], [0.5, -7.0, 4.25], [100.0, 1e-3, 1.5]])
    is(fast.main(a, b, c), base.main(a, b, c), `inlined SIMD helper bit-exact @ (${a},${b},${c})`)
  if (onKernel()) return  // call-shape is a host-codegen assertion; bit-exactness above is the portable gate
  // The chain collapses at level 2 and at speed: no $len/$sdf call remains.
  is((wat(INLINE_SRC, { optimize: 2 }).match(/call \$(len|sdf)/g) || []).length, 0, 'level 2 inlines the whole SIMD helper chain → 0 calls')
  is((wat(INLINE_SRC, { optimize: 'speed' }).match(/call \$(len|sdf)/g) || []).length, 0, 'speed inlines the whole SIMD helper chain → 0 calls')
})

// jz semantic inliner is OPT-IN (optimize.inlinePureFns) — the architectural home for purity+type-driven
// inlining, exercised here even though it's off in the default corpus build.
const INLINE_OPT = { optimize: { vectorizeLaneLocal: true, watr: true, inlinePureFns: true, relaxedFloat: true } }   // (its sums lift in lanes)
test('jz semantic inliner - small single-caller pure helper inlines pre-watr, exposing vectorization', () => {
  // A pure single-caller helper called in a map loop is opaque to the vectorizer as a `call`. jz
  // inlines it as LOWERING (pre-watr, purity+size-gated) so the arithmetic is visible → the loop lifts
  // to f64x2.
  const src = `const g = (x) => x*x + 2.0*x - 1.0
    export let f = (n) => { const a = new Float64Array(n); for (let i=0;i<n;i++) a[i] = g(i*0.5)
      let s = 0.0; for (let i=0;i<n;i++) s += a[i]; return s }`
  is(runVec(src, INLINE_OPT).f(64), runVec(src, NOVEC).f(64), 'inlined-helper map bit-exact vs scalar')
  const w = wat(src, INLINE_OPT)
  ok(!/call \$g/.test(w), 'single-caller pure helper $g is inlined (no residual call)')
  ok(hasV128(w), 'the map lifts to v128 once the helper arithmetic is exposed')
})

test('jz semantic inliner - tee-heavy helper stays correct (leak guard, no undeclared local)', () => {
  // `av` is read twice → jz CSEs it to a `local.tee`. Splicing the callee verbatim would leak `av`
  // as an undeclared caller local ("$av not in scope"); the general inliner's leak guard bails (keeps
  // the call) rather than emit invalid IR. Either way the result must be bit-exact vs the scalar oracle.
  const src = `const q = (a) => { const av = a < 0.0 ? -a : a; return av * av }
    export let f = (n) => { const o = new Float64Array(n); for (let i=0;i<n;i++) o[i] = q(i - 30.0)
      let s = 0.0; for (let i=0;i<n;i++) s += o[i]; return s }`
  is(runVec(src, INLINE_OPT).f(64), runVec(src, NOVEC).f(64), 'tee-helper map bit-exact (leak guard safe)')
})

// An integer convolution, conv2d's and a dense layer's: every product is of two bytes, so a sum of them is a whole
// number however it is ordered. Eight columns run side by side, the bytes widened to halves, their products by a
// broadcast weight to words. OW = 13 runs a strip and the columns it leaves.
const CONV_SRC = `
  const CIN=3, COUT=2, H=9, W=13, K=3, OH=7, OW=11, SHIFT=6
  let inp=new Int8Array(CIN*H*W), wt=new Int8Array(COUT*CIN*K*K), bias=new Int32Array(COUT), out=new Uint8Array(COUT*OH*OW)
  export let fill=()=>{ let x=0x1234abcd|0,i=0
    while(i<inp.length){x=(Math.imul(x,1103515245)+12345)|0; inp[i]=x>>24; i++}
    i=0; while(i<wt.length){x=(Math.imul(x,1103515245)+12345)|0; wt[i]=x>>24; i++}
    i=0; while(i<bias.length){x=(Math.imul(x,1103515245)+12345)|0; bias[i]=(x>>20)&255; i++} }
  export let conv=()=>{
    for(let oc=0;oc<COUT;oc++){ const b=bias[oc]; const ocBase=oc*OH*OW
      for(let oy=0;oy<OH;oy++){ for(let ox=0;ox<OW;ox++){ let acc=b
        for(let ic=0;ic<CIN;ic++){ const inCh=ic*H*W; const wCh=((oc*CIN)+ic)*K*K
          for(let ky=0;ky<K;ky++){ const irow=inCh+(oy+ky)*W+ox; const wrow=wCh+ky*K
            for(let kx=0;kx<K;kx++){ acc += inp[irow+kx]*wt[wrow+kx] } } }
        let q=acc>>SHIFT; if(q<0)q=0; if(q>127)q=127; out[ocBase+oy*OW+ox]=q } } } }
  export let cs=()=>{ let h=0x811c9dc5|0; for(let i=0;i<out.length;i++) h=((h^out[i])*0x01000193)|0; return h>>>0 }`
const CV_ON = { optimize: 'speed' }, CV_NO = { optimize: { level: 'speed', vectorizeLaneLocal: false } }

test('conv-column i16x8 - int8 conv2d strip-mines the output column, bit-exact + vectorized', () => {
  const on = runVec(CONV_SRC, CV_ON), no = runVec(CONV_SRC, CV_NO)
  on.fill(); no.fill(); on.conv(); no.conv()
  is(on.cs() >>> 0, no.cs() >>> 0, 'int8 conv2d column strip-mine bit-exact vs scalar (8-wide body + scalar tail)')
  if (onKernel()) return  // op-shape is a host-codegen assertion; bit-exactness above is the portable gate
  const w = wat(CONV_SRC, CV_ON)
  ok(byteProducts(w).length > 0, 'columns side by side, their products of bytes in lanes')
  ok(!byteProducts(wat(CONV_SRC, CV_NO)).length, 'and none with the vectorizer off')
})

// The same conv over arrays its caller passes: an element read off a parameter
// may be a box, so the emitter follows each sum with its canonical-NaN steps
// (`t = acc + p; u = select(nan, t, t != t); acc = select(nan, u, u != u)`).
const CONV_PARAM_SRC = `const CIN=3, COUT=2, H=9, W=13, K=3, OH=7, OW=11, SHIFT=6
  const conv = (inp, wt, bias, out) => {
    for (let oc = 0; oc < COUT; oc++) { const b = bias[oc]; const ocBase = oc * OH * OW
      for (let oy = 0; oy < OH; oy++) { for (let ox = 0; ox < OW; ox++) { let acc = b
        for (let ic = 0; ic < CIN; ic++) { const inCh = ic * H * W; const wCh = ((oc * CIN) + ic) * K * K
          for (let ky = 0; ky < K; ky++) { const irow = inCh + (oy + ky) * W + ox; const wrow = wCh + ky * K
            for (let kx = 0; kx < K; kx++) acc += inp[irow + kx] * wt[wrow + kx] } }
        let q = acc >> SHIFT; if (q < 0) q = 0; if (q > 127) q = 127; out[ocBase + oy * OW + ox] = q } } } }
  export let run = (n) => {
    const inp = new Int8Array(CIN * H * W), wt = new Int8Array(COUT * CIN * K * K), bias = new Int32Array(COUT), out = new Uint8Array(COUT * OH * OW)
    let x = 0x1234abcd | 0
    for (let i = 0; i < inp.length; i++) { x = (Math.imul(x, 1103515245) + 12345) | 0; inp[i] = x >> 24 }
    for (let i = 0; i < wt.length; i++) { x = (Math.imul(x, 1103515245) + 12345) | 0; wt[i] = x >> 24 }
    for (let i = 0; i < bias.length; i++) { x = (Math.imul(x, 1103515245) + 12345) | 0; bias[i] = (x >> 20) & 255 }
    let h = 0x811c9dc5 | 0
    for (let it = 0; it < n; it++) { conv(inp, wt, bias, out); for (let i = 0; i < out.length; i++) h = ((h ^ out[i]) * 0x01000193) | 0; inp[it % inp.length] = inp[it % inp.length] + 1 }
    return h >>> 0
  }`

test('conv-column i16x8 - a conv over parameter arrays strip-mines through the sums\' canonical-NaN steps', () => {
  const on = runVec(CONV_PARAM_SRC, CV_ON), no = runVec(CONV_PARAM_SRC, CV_NO)
  for (const n of [1, 3, 7]) is(on.run(n) >>> 0, no.run(n) >>> 0, `${n} passes bit-exact vs scalar`)
  if (onKernel()) return
  const w = wat(CONV_PARAM_SRC, CV_ON)
  ok(byteProducts(w).length > 0, 'columns side by side, their products of bytes in lanes')
})

// Mirror-lane store: `inp[N−k] = lm` inside a lane-mapped loop targets
// contiguous DESCENDING addresses — one v128 store at N−k−1 with the f64
// lanes swapped (i8x16.shuffle).
test('guarded module index snapshots preserve Number edges and module effects', () => {
  const source = effect => `let offset=0,stop=0,calls=0;
    function change(){calls++;offset=3;stop=2;return 0}
    ${effect === 'class getter' ? 'class Box {get x(){return change()}}' : ''}
    export function f(base,start,count,skip){
      offset=+base;stop=+count;calls=0;let k=+start;
      const a=new Float64Array(16),obj=${effect === 'class getter' ? 'new Box()' : '{get x(){return change()},valueOf(){return change()}}'};
      const fn=skip?null:change;
      while(k<stop){const value=Math.log(k+2);a[k]=value;a[offset-k]=value;${effect === 'class getter' ? 'obj.x' : effect};k++}
      return [a,offset,k,1/offset,calls,stop]
    }`
  for (const effect of ['0', 'change()', 'fn?.()', 'obj.x', '+obj', 'class getter']) {
    const src=source(effect), expected=oracle(src).f
    for (const optimize of levels(0,1,2,3,'size')) {
      const f=jz(src,{optimize:{level:optimize,sourceInline:false}}).exports.f
      for (const args of [[8,1,4,false],[8,1,4,false],[8.5,1,4,false],[-0,0,3,false],
        [4294967296,0,3,false],[-2147483649,0,3,false],[NaN,0,3,false],[Infinity,0,3,false],
        [8,-0,3,false],[8,0.5,3,false],[8,0,0,false],[8,1,4,true],[8,1,4,false]])
        is(f(...args),expected(...args), `${effect}, O${optimize}, ${args}`)
    }
  }
})

test('SIMD mirror store - symmetric log fill vectorizes with swapped lanes, bit-exact', () => {
  const src = `
    let N = 0, half = 0
    let spec, inp
    export let init = (n) => {
      N = n; half = n >> 1
      spec = new Float64Array(half)
      inp = new Float64Array(n)
      let i = 0
      while (i < half) { spec[i] = i * 0.37 + 0.001; i++ }
      return 0
    }
    export let fill = () => {
      let k = 1
      while (k < half) {
        let lm = Math.log(spec[k] + 1e-6)
        inp[k] = lm
        inp[N - k] = lm
        k++
      }
      let h = 0.0, i = 0
      while (i < N) { h = h * 0.75 + inp[i] * (i + 1); i++ }  // (no sum, which 'speed' adds in lanes)
      return h
    }`
  const w = wat(src, { optimize: 'speed' })
  ok(/call \$math\.log_v/.test(w), 'log_v twin lifted')
  ok(/i8x16\.shuffle 8 9 10 11 12 13 14 15 0 1 2 3 4 5 6 7/.test(w.replace(/\s+/g, ' ')), 'swapped-lane mirror store emitted')
  const von = runVec(src, { optimize: 'speed' })
  const voff = runVec(src, { optimize: { level: 'speed', vectorizeLaneLocal: false } })
  von.init(64); voff.init(64)
  is(von.fill(), voff.fill(), 'mirror fill bit-exact vs scalar (even trip)')
  von.init(62); voff.init(62)
  is(von.fill(), voff.fill(), 'odd-tail trip bit-exact')
})

// Each case below asserts BOTH that the loop actually vectorizes (`hasV128`, scoped by op
// signature so it can't be satisfied by an unrelated fill/ramp loop elsewhere in the program)
// and that the result is bit-exact against the same source compiled with vectorization off —
// the differential correctness floor, not just "some v128 instruction appears somewhere".

test('SIMD general-map i32 - runtime index shift (a[i+off]) vectorizes, bit-exact', () => {
  const src = `export let main = (offIn) => {
    const off = offIn | 0, n = 40
    const a = new Int32Array(48), out = new Int32Array(n)
    for (let i = 0; i < 48; i++) a[i] = i * 7 - 100
    for (let i = 0; i < n; i++) out[i] = a[i + off]
    let h = 0; for (let i = 0; i < n; i++) h = (h + out[i] * (i + 1)) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(hasV128(w), 'v128 present')
  for (const off of [0, 1, 3, 8]) {
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} bit-exact vs scalar`)
  }
})

test('SIMD general-map i32 - flipped operand order (a[off+i]) vectorizes, bit-exact', () => {
  const src = `export let main = (offIn) => {
    const off = offIn | 0, n = 40
    const a = new Int32Array(48), out = new Int32Array(n)
    for (let i = 0; i < 48; i++) a[i] = i * 3 + 5
    for (let i = 0; i < n; i++) out[i] = a[off + i]
    let h = 0; for (let i = 0; i < n; i++) h = (h + out[i]) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(hasV128(w), 'v128 present')
  for (const off of [0, 2, 5]) {
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} bit-exact vs scalar`)
  }
})

test('SIMD general-map i16 - runtime index shift vectorizes, bit-exact', () => {
  const src = `export let main = (offIn) => {
    const off = offIn | 0, n = 40
    const a = new Int16Array(48), out = new Int16Array(n)
    for (let i = 0; i < 48; i++) a[i] = (i * 9 - 50) & 0x7fff
    for (let i = 0; i < n; i++) out[i] = a[i + off]
    let h = 0; for (let i = 0; i < n; i++) h = (h + out[i]) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(hasV128(w), 'v128 present (a bare offset-shifted copy needs only v128.load/store, no i16x8 arithmetic op)')
  for (const off of [0, 4, 8]) {
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} bit-exact vs scalar`)
  }
})

test('SIMD general-map i8 - runtime index shift vectorizes, bit-exact (byte-stride offset, no shl wrapper)', () => {
  const src = `export let main = (offIn) => {
    const off = offIn | 0, n = 40
    const a = new Uint8Array(48), out = new Uint8Array(n)
    for (let i = 0; i < 48; i++) a[i] = (i * 11) & 0xff
    for (let i = 0; i < n; i++) out[i] = a[i + off]
    let h = 0; for (let i = 0; i < n; i++) h = (h + out[i]) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(/i8x16\./.test(w), 'i8x16 lane op present')
  for (const off of [0, 1, 7]) {
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} bit-exact vs scalar`)
  }
})

test('SIMD general-map i32 - write-side runtime index shift (out[i+off] = a[i]) vectorizes, bit-exact', () => {
  const src = `export let main = (offIn) => {
    const off = offIn | 0, n = 40
    const a = new Int32Array(n), out = new Int32Array(48)
    for (let i = 0; i < n; i++) a[i] = i * 5 - 30
    for (let i = 0; i < n; i++) out[i + off] = a[i]
    let h = 0; for (let i = 0; i < 48; i++) h = (h + out[i]) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(hasV128(w), 'v128 present')
  for (const off of [0, 2, 8]) {
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} bit-exact vs scalar`)
  }
})

test('SIMD general-map i32 - two-array combine, one array at runtime shift (out[i]=a[i+off]&b[i]) vectorizes, bit-exact', () => {
  const src = `export let main = (offIn) => {
    const off = offIn | 0, n = 40
    const a = new Int32Array(48), b = new Int32Array(n), out = new Int32Array(n)
    for (let i = 0; i < 48; i++) a[i] = i * 13
    for (let i = 0; i < n; i++) b[i] = (i | 1) & 0xff
    for (let i = 0; i < n; i++) out[i] = a[i + off] & b[i]
    let h = 0; for (let i = 0; i < n; i++) h = (h + out[i]) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(hasV128(w), 'v128 present')
  for (const off of [0, 3, 6]) {
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} bit-exact vs scalar`)
  }
})

// Negative/safety cases: a genuine same-array cross-iteration dependence must NEVER vectorize
// (the alias gate must decline these — a false-positive here would be
// a real miscompile, not a missed-optimization). Scoped v128 check: only the memset-shaped fill
// loop (`a[i]=1`, unrelated to the recurrence) is allowed to show i32x4.splat; the recurrence
// loop itself must show no v128 lane op at all.
test('SIMD general-map safety - same-array recurrence (a[i]=a[i-1]+a[i]) never vectorizes', () => {
  const src = `export let main = () => {
    const n = 24
    const a = new Int32Array(n)
    for (let i = 0; i < n; i++) a[i] = 1
    for (let i = 1; i < n; i++) a[i] = a[i - 1] + a[i]
    return a[n - 1]
  }`
  const scalarSum = runVec(src, NOVEC).main()
  is(runVec(src, SIMD_OPT).main(), scalarSum, 'result unaffected by vectorizer (declines cleanly)')
  is(scalarSum, 24, 'sanity: a[i]=a[i-1]+1 recurrence gives a[n-1]=n')
  const w = wat(src, SIMD_OPT)
  ok(!/i32x4\.add/.test(w), 'no i32x4.add lift of the recurrence (only the unrelated i32x4.splat fill, if any, may vectorize)')
})

// The store of `a[i - off] + a[i]` is an i32 word (the sum of two element reads,
// ir/numeric.js i32Narrowed), so the loop is one the vectorizer versions: SIMD
// under a hoisted `off >= lanes` guard (the reads then lie before every write of
// the vector), the untouched scalar loop otherwise.
test('SIMD general-map safety - same-array recurrence at a RUNTIME offset vectorizes only under a distance guard', () => {
  const src = `export let main = (offIn) => {
    const off = (offIn | 0) || 1, n = 24
    const a = new Int32Array(n)
    for (let i = 0; i < n; i++) a[i] = 1
    for (let i = off; i < n; i++) a[i] = a[i - off] + a[i]
    return a[n - 1]
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  for (const off of [1, 2, 3, 4, 5, 7, 8])
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} result unaffected by vectorizer`)
  const w = laned.wat
  ok(/i32x4\.add/.test(w), 'the recurrence lifts to i32x4.add')
  // the one legality's test (alias.js apart): the bytes apart, 4 * off, are 0 or 16 (4 lanes) or more
  ok(/i32\.ge_u\s+\(i32\.add \(local\.get \$[^\s)]+\) \(i32\.const 15\)\)\s+\(i32\.const 31\)/.test(w),'under the distance guard (|4 * off| >= 16 bytes)')
  ok(/i32\.store[\s\S]*i32x4\.add|i32x4\.add[\s\S]*i32\.store/.test(w), 'the scalar loop stays beside it')
})

// The `elemKey` same-array dependence gate above used to be an unconditional decline on any
// mismatch. It now tries LLVM's own answer first: when the mismatched pair's element distance is a
// LOOP-INVARIANT but compile-time-UNKNOWN value (a runtime param, not a literal), version the loop
// — a hoisted `|distance| ≥ lanes` disjointness guard picks the unchanged SIMD codegen when true,
// the UNTOUCHED original scalar loop (byte-identical, same store order) when false. Every case
// below is a loop that declines on unmodified main (confirmed via a disposable instrumented
// dispatch trace, reverted before landing) and now versions — swept across a runtime parameter that
// ranges both BELOW and AT/ABOVE the lane count, so each test proves BOTH regimes in one sweep:
// small values exercise the "overlapping → scalar fallback, still correct" branch, values ≥ lanes
// exercise the "disjoint → SIMD, bit-exact" branch.

test('SIMD alias-version i32 - same-array read shifted AHEAD of the write (a[i]=a[i+k+1]), pointer-param array, versions: SIMD when disjoint, scalar fallback when overlapping', () => {
  const src = `
    let f = (a, kIn) => {
      const k = kIn | 0, n = 40
      for (let i = 0; i < n; i++) a[i] = a[i + k + 1]
    }
    export let main = (kIn) => {
      const a = new Int32Array(56)
      for (let i = 0; i < 56; i++) a[i] = i - 20
      f(a, kIn)
      let h = 0; for (let i = 0; i < 56; i++) h = (h + a[i] * (i + 1)) | 0
      return h
    }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(hasV128(w), 'v128 present')
  ok(/i32\.or/.test(w), 'disjointness guard present (i32.or of the two i32.le_s/i32.ge_s halves)')
  for (let k = 0; k <= 15; k++)   // lanes=4 for i32: k=0..2 overlap (delta 1..3 < 4), k≥3 disjoint
    is(laned.fresh().exports.main(k), unlaned.fresh().exports.main(k), `k=${k} bit-exact vs scalar`)
})

test('SIMD alias-version i32 - same-array write shifted AHEAD of the read (a[i+k]=a[i]) versions, both directions bit-exact', () => {
  const src = `export let main = (kIn) => {
    const k = ((kIn | 0) & 7) + 1, n = 40
    const a = new Int32Array(56)
    for (let i = 0; i < 56; i++) a[i] = i - 20
    for (let i = 0; i < n; i++) a[i + k] = a[i]
    let h = 0; for (let i = 0; i < 56; i++) h = (h + a[i] * (i + 1)) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(hasV128(w), 'v128 present')
  ok(GUARD.test(w), 'disjointness guard present')
  for (let k = 0; k <= 15; k++)
    is(laned.fresh().exports.main(k), unlaned.fresh().exports.main(k), `k=${k} bit-exact vs scalar`)
})

test('SIMD alias-version f64 - same-array runtime-offset window (3-term affine index, offset=N memarg constant-delta fold) versions, bit-exact', () => {
  const src = `export let main = (kIn) => {
    const k = (kIn | 0) & 7, n = 40
    const a = new Float64Array(64)
    for (let i = 0; i < 64; i++) a[i] = i * 1.5 - 10
    for (let i = 0; i < n; i++) a[i] = a[i + k + 5] * 2.0
    let s = 0.0; for (let i = 0; i < 64; i++) s += a[i]
    return s
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(/f64x2\./.test(w), 'f64x2 present')
  ok(GUARD.test(w), 'disjointness guard present')
  for (let k = 0; k <= 15; k++)   // lanes=2 for f64: delta = k+5 ranges 5..20, always ≥ 2 —
    is(laned.fresh().exports.main(k), unlaned.fresh().exports.main(k), `k=${k} bit-exact vs scalar`)
  // swept for guard-shape coverage even though this window never overlaps; the recurrence-style
  // negative tests above already cover the "genuinely overlapping" regime for a constant delta.
})

test('SIMD alias-version i16 - same-array runtime-offset shift versions, bit-exact', () => {
  const src = `export let main = (kIn) => {
    const k = ((kIn | 0) & 7) + 1, n = 40
    const a = new Int16Array(56)
    for (let i = 0; i < 56; i++) a[i] = (i * 9 - 50) & 0x7fff
    for (let i = 0; i < n; i++) a[i] = a[i + k]
    let h = 0; for (let i = 0; i < 56; i++) h = (h + a[i]) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(hasV128(w), 'v128 present')
  ok(GUARD.test(w), 'disjointness guard present')
  for (let k = 0; k <= 15; k++)   // lanes=8 for i16: k=1..7 overlap, k≥8 disjoint
    is(laned.fresh().exports.main(k), unlaned.fresh().exports.main(k), `k=${k} bit-exact vs scalar`)
})

test('SIMD alias-version i8 - byte-stride same-array runtime-offset shift versions, bit-exact', () => {
  const src = `export let main = (kIn) => {
    const k = (kIn | 0) & 15, n = 40
    const a = new Uint8Array(80)
    for (let i = 0; i < 80; i++) a[i] = (i * 3) & 0xff
    for (let i = 0; i < n; i++) a[i] = a[i + k + 1]
    let h = 0; for (let i = 0; i < 80; i++) h = (h + a[i]) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(/i8x16\./.test(w) || hasV128(w), 'v128 present')
  ok(GUARD.test(w), 'disjointness guard present')
  for (let k = 0; k <= 20; k++)   // lanes=16 for i8: delta = k+16 ranges 16..36, always ≥ 16 —
    is(laned.fresh().exports.main(k), unlaned.fresh().exports.main(k), `k=${k} bit-exact vs scalar`)
  // swept for guard-shape coverage; k+16 never overlaps at this stride (byte lanes need a huge
  // window to straddle 16 bytes) — the i32/i16 tests above already cover a straddling sweep.
})

// Versioning adds no copy of the loop: a failed disjointness guard skips the SIMD strip and the
// kept scalar loop, the strip's tail, runs every iteration. So a large body versions like a small
// one, stays exact on both sides of the guard, and emits its scalar loop once.
test('SIMD alias-version - a large body versions without a second copy of its loop, exact', () => {
  let pad = ''
  for (let n = 0; n < 22; n++) pad += `    c[i] = ((c[i] + ${n + 1}) ^ (a[i] << ${n % 5})) & 0x7fffffff\n`
  const src = `export let main = (kIn) => {
    const k = ((kIn | 0) & 7) + 1, n = 40
    const a = new Int32Array(56), c = new Int32Array(56)
    for (let i = 0; i < 56; i++) { a[i] = i - 20; c[i] = 0 }
    for (let i = 0; i < n; i++) {
      a[i + k] = a[i]
${pad}    }
    let h = 0; for (let i = 0; i < 56; i++) h = (h + a[i] * (i + 1) + c[i]) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  for (let k = 0; k <= 15; k++)
    is(laned.fresh().exports.main(k), unlaned.fresh().exports.main(k), `k=${k} bit-exact vs scalar`)
  const w = jzWat(src, AT2(SIMD_OPT)).wat, loops = (t) => (t.match(/\(loop/g) || []).length
  ok(hasV128(w), 'the large body vectorizes behind its guard')
  is(loops(w), loops(wat(src.replace(/for \(let i = 0; i < n; i\+\+\)[\s\S]*?\n    }/, ''), AT2(SIMD_OPT))) + 2, 'the strip and its scalar tail: the loop is not copied')
})

// A recognizer reads two base expressions as two arrays, and they need not be: two parameters a
// call gives one array (`up(x, x)`), a binding chosen at run time, a view inside another. Each
// body lifts, and answers what the host answers with the arrays apart, the same, and swapped.
const twoNames = (ctor, start, bound, body) => `
  const up = (a, b, c) => { const n = ${bound}; for (let i = ${start}; i < n; i++) { ${body} } return a[a.length - 1] }
  const fill = (a) => { for (let i = 0; i < a.length; i++) a[i] = (i * i + 3 * i + 1) % 251 }
  export let go = (n, flag) => {
    const x = new ${ctor}(n), y = new ${ctor}(n)
    fill(x); fill(y)
    let s = 0
    for (let k = 0; k < 3; k++) { s += up(x, flag > 0 ? x : y, k); s += up(y, flag > 1 ? y : x, k) }
    let h = 0
    for (let i = 0; i < n; i++) h = (h * 31 + x[i] + 7 * y[i]) % 1000003
    return h + s
  }`
test('SIMD two names for one array - a lift over bases that may be one array tests them first, bit-exact', () => {
  const cases = [
    ['Float64Array', 1, 'a.length', 'a[i] = b[i - 1] + 1'],
    ['Float64Array', 2, 'a.length', 'a[i] = b[i - 2] * 2 - b[i - 1]'],
    ['Float64Array', 1, 'a.length', 'a[i] = b[i - 1]'],
    ['Float64Array', 1, 'a.length - 1', 'a[i] = (b[i - 1] + b[i + 1]) * 0.5'],
    ['Float64Array', 0, 'a.length - 1', 'a[i] = b[i + 1] + 1'],
    ['Float64Array', 1, 'a.length', 'a[i] = Math.sqrt(b[i - 1]) + c'],
    ['Float64Array', 1, 'a.length', 'a[i] = b[i - 1] > 50 ? b[i - 1] : 50'],
    ['Float64Array', 1, 'a.length', 'a[i] = b[i - 1] + 1; b[i - 1] = a[i] * 2'],
    ['Float32Array', 1, 'a.length', 'a[i] = b[i - 1] + 1'],
    ['Int32Array', 1, 'a.length', 'a[i] = b[i - 1] + 1'],
    ['Int32Array', 3, 'a.length', 'a[i] = b[i - 3] ^ 5'],
    ['Uint8Array', 1, 'a.length', 'a[i] = b[i - 1] + 1'],
    ['Uint8Array', 1, 'a.length', 'a[i] = b[i - 1]'],
  ]
  for (const [ctor, start, bound, body] of cases) {
    const src = twoNames(ctor, start, bound, body), native = oracle(src).go, built = jzWat(src, SIMD_OPT), compiled = built.exports.go
    for (const n of [64, 13, 2]) for (const flag of [0, 1, 2])
      is(compiled(n, flag), native(n, flag), `${ctor} ${body}: n=${n}, flag=${flag}`)
    if (!onKernel()) ok(hasV128(built.wat), `${ctor} ${body}: lifts`)
  }
})

test('SIMD two names for one array - a view is one array with its parent: the strip tests the bytes', () => {
  const sources = [
    // a parameter that is a view of the other
    `const up = (a, b) => { const n = a.length - 1; for (let i = 0; i < n; i++) a[i] = b[i] + 1; return a[0] }
    export let go = (n, flag) => {
      const x = new Float64Array(n), y = new Float64Array(n + 1)
      for (let i = 0; i < n; i++) { x[i] = i * i; y[i] = i * i }
      let s = 0
      for (let k = 0; k < 3; k++) s += up(flag > 1 ? y : flag > 0 ? x.subarray(1) : x, x)
      let h = 0
      for (let i = 0; i < n; i++) h = (h * 31 + x[i]) % 1000003
      return h + s
    }`,
    // two views of one buffer, at a distance chosen at run time
    `export let go = (n, flag) => {
      const b = new ArrayBuffer(n * 16)
      const x = new Float64Array(b), y = new Float64Array(b, flag * 8, n)
      for (let i = 0; i < n; i++) x[i] = i * i
      for (let i = 0; i < n - 1; i++) y[i] = x[i] + 1
      let h = 0
      for (let i = 0; i < n * 2; i++) h = (h * 31 + x[i]) % 1000003
      return h
    }`,
  ]
  for (const [index, src] of sources.entries()) {
    const native = oracle(src).go, compiled = runVec(src, SIMD_OPT).go
    for (const n of [40, 9, 3]) for (const flag of [0, 1, 2]) is(compiled(n, flag), native(n, flag), `view ${index}: n=${n}, flag=${flag}`)
    if (!onKernel()) ok(hasV128(wat(src, SIMD_OPT)), `view ${index}: lifts`)
  }
})

test('SIMD two names for one array - two pointers are tested as pointers, views elsewhere or not', () => {
  // (a pointer is where an allocation starts: the views beside them are reached through descriptors)
  const src = `
    const up = (a, b) => { const n = a.length; for (let i = 1; i < n; i++) a[i] = b[i - 1] + 1; return a[n - 1] }
    export let go = (n, flag) => {
      const x = new Float64Array(n), y = new Float64Array(n), z = new Float64Array(8), u = new Float64Array(z.buffer, 16, 4)
      u[1] = flag
      for (let i = 0; i < n; i++) { x[i] = i * i; y[i] = i * i }
      let s = 0
      for (let k = 0; k < 3; k++) s += up(x, flag > 0 ? x : y)
      let h = 0
      for (let i = 0; i < n; i++) h = (h * 31 + x[i]) % 1000003
      return h + s + z[3]
    }`
  const native = oracle(src).go, compiled = runVec(src, SIMD_OPT).go
  for (const n of [40, 9, 3]) for (const flag of [0, 1]) is(compiled(n, flag), native(n, flag), `n=${n}, flag=${flag}`)
  if (onKernel()) return
  const f = funcWat(wat(src, AT2(SIMD_OPT)), 'up')   // (level 2 keeps `up` a function of its own)
  ok(f && hasV128(f), 'lifts')
  ok(/i32\.ne \(local\.get \$[^\s)]+\) \(local\.get \$[^\s)]+\)\)/.test(f), 'the strip opens where the two pointers differ')
  ok(!/i32\.le_u/.test(f), 'no window of bytes is tested')
})

test('SIMD two names for one array - a parameter every call hands one array is a pointer still', () => {
  // (an array of a fixed length made once is at a fixed address, and its parameter is written with
  // that pointer: provenance's `re` and `im`, whose strip then opened on windows of bytes read at
  // every entry of a short loop, where two pointers are tested once ahead of the loops)
  const ptr = () => ['i32.wrap_i64', ['i64.reinterpret_f64', ['f64.const', 'nan:0x7FF9800700000EC0']]]
  const fn = Object.assign(['func', '$f', ['param', '$a', 'i32'], ['param', '$b', 'i32'], ['param', '$c', 'i32'], ['param', '$n', 'i32'], ['local', '$p', 'i32'], ['local', '$q', 'i32'],
    ['local.set', '$a', ptr()], ['local.set', '$p', ['local.get', '$a']], ['local.set', '$q', ptr()],
    ['local.set', '$c', ['i32.add', ['local.get', '$c'], ['i32.const', 8]]], ['local.set', '$n', ptr()]], { arrayParams: new Set(['$a', '$b', '$c']) })
  const pointer = roots(fn).pointer
  ok(pointer('$a'), 'an array\'s parameter written with a pointer')
  ok(pointer('$b'), 'one never written')
  ok(pointer('$p') && pointer('$q'), 'a local every write of which decodes one, a copy of such a parameter among them')
  ok(!pointer('$c'), 'not one moved past its start')
  ok(!pointer('$n'), 'nor a parameter that arrives as a number, whatever it is written with')
})

test('SIMD two names for one array - two copies of one hop are one array, at the distance between them', () => {
  // (a recognizer reads $p and $q as two bases; they compute one value before the loop)
  const hop = () => ['call', '$__ptr_offset', ['local.get', '$a']]
  const at = (base, k) => ['i32.add', ['local.get', base], ['i32.shl', k ? ['i32.sub', ['local.get', '$i'], ['i32.const', k]] : ['local.get', '$i'], ['i32.const', 3]]]
  const scalar = (k) => ['block', '$brk',
    ['local.set', '$p', hop()], ['local.set', '$q', hop()],
    ['loop', '$l', ['br_if', '$brk', ['i32.eqz', ['i32.lt_s', ['local.get', '$i'], ['local.get', '$n']]]],
      ['f64.store', at('$q', 0), ['f64.add', ['f64.load', at('$p', k)], ['f64.const', 1]]],
      ['local.set', '$i', ['i32.add', ['local.get', '$i'], ['i32.const', 1]]], ['br', '$l']]]
  const lifted = () => ['block', ['local.set', '$end', simdBound('$i', ['local.get', '$n'], 2)]]
  const locals = new Map([['$p', 'i32'], ['$q', 'i32'], ['$i', 'i32'], ['$n', 'i32'], ['$end', 'i32']])
  for (const [k, lifts] of [[0, true], [1, false], [2, true], [-1, false], [-3, true]])
    is(!!gateStrips({ wrapper: lifted() }, scalar(k), locals, null, () => true), lifts, `a[i] = a[i - ${k}] + 1 through two hops: ${lifts ? 'lifts' : 'stays scalar'}`)
})

test('SIMD two names for one array - one jz buffer at two slots of an export is one array', () => {
  // (a buffer of the slot's kind is the storage itself: the same pointer reaches both parameters)
  const sum = `export let sum = (a) => { let s = 0; for (let i = 0; i < a.length; i++) s = (s * 31 + a[i]) % 1000003; return s }`
  const seed = n => Float64Array.from({ length: n }, (_, i) => (i * i + 3 * i + 1) % 251)
  const bodies = ['for (let i = 1; i < n; i++) a[i] = b[i - 1] + 1',
    'for (let i = 2; i < n; i++) a[i] = b[i - 2] * 2 - b[i - 1]',
    'for (let i = 1; i < n; i++) { const j = i - 1; a[i] = b[j] * 3 + 1 }']
  for (const body of bodies) for (const opts of [{ optimize: { level: 'speed' } }, {}]) {
    const src = `${sum}\n export let f = (a, b, n) => { ${body}; return a[n - 1] }`, js = oracle(src)
    const built = jzWat(src, opts), { exports, memory } = built
    for (const n of [64, 17]) {
      const h = memory.Float64Array(seed(n)), g = seed(n)
      is(exports.f(h, h, n), js.f(g, g, n), `${body}: result at n=${n}`)
      ok(memory.read(h).every((v, i) => Object.is(v, g[i])), `${body}: the buffer after the call at n=${n}`)
      const x = memory.Float64Array(seed(n)), y = memory.Float64Array(seed(n)), p = seed(n), q = seed(n)
      is(exports.f(x, y, n), js.f(p, q, n), `${body}: two buffers at n=${n}`)
    }
    if (!onKernel() && opts.optimize) ok(hasV128(funcWat(built.wat, 'f') ?? ''), `${body}: lifts`)
  }
})

test('SIMD two names for one array - a strip whose passes hold loops opens past the same test', () => {
  // pixels side by side read their windows ahead of any pixel's store: in place, the next pixel reads the stored one
  const blur = `export let go = (flag) => {
    const w = 64, h = 8, r = 4, N = w * h * 4
    const src = new Uint8Array(N), other = new Uint8Array(N)
    const dst = flag > 0 ? src : other
    let s = 0x1234abcd|0
    for (let i = 0; i < N; i++) { s ^= s<<13; s ^= s>>>17; s ^= s<<5; src[i] = (s>>>0)&255 }
    const ww = w|0, hh = h|0, rr = r|0, win = 2*rr+1
    for (let y = 0; y < hh; y++) { const row = y*ww
      for (let x = 0; x < ww; x++) {
        let sr=0,sg=0,sb=0,sa=0
        for (let k=-rr; k<=rr; k++) { let xi=x+k; if(xi<0)xi=0; else if(xi>=ww)xi=ww-1; const p=(row+xi)<<2; sr+=src[p];sg+=src[p+1];sb+=src[p+2];sa+=src[p+3] }
        const o=(row+x)<<2; dst[o]=(sr/win)|0; dst[o+1]=(sg/win)|0; dst[o+2]=(sb/win)|0; dst[o+3]=(sa/win)|0
      } }
    let acc = 0; for (let i = 0; i < N; i++) acc = (acc + dst[i])|0
    return acc
  }`
  const speed = { optimize: 'speed' }
  const blurred = jzWat(blur, speed)
  for (const flag of [0, 1]) is(blurred.fresh().exports.go(flag), oracle(blur).go(flag), `blur, in place ${flag}`)
  if (!onKernel()) ok(windows(blurred.wat), 'pixels side by side stand behind the test')
  // an output column strip-mined over an input the output may be
  const conv = CONV_PARAM_SRC.replace('out = new Uint8Array(COUT * OH * OW)', 'out = pick > 0 ? inp : new Int8Array(COUT * OH * OW)')
    .replace('export let run = (n) =>', 'export let run = (n, pick) =>')
  const convolved = jzWat(conv, CV_ON)
  for (const pick of [0, 1]) is(convolved.fresh().exports.run(3, pick), oracle(conv).run(3, pick), `conv, in place ${pick}`)
  if (!onKernel()) ok(byteProducts(convolved.wat).length > 0, 'the columns side by side stand behind their test')
})

test('SIMD two names for one array - a lift with no strip to close stays scalar unless it keeps the order', () => {
  const scalar = ['block', '$brk',
    ['loop', '$l', ['br_if', '$brk', ['i32.eqz', ['i32.lt_s', ['local.get', '$i'], ['local.get', '$n']]]],
      ['f64.store', ['i32.add', ['local.get', '$p'], ['i32.shl', ['local.get', '$i'], ['i32.const', 3]]],
        ['f64.load', ['i32.add', ['local.get', '$q'], ['i32.shl', ['i32.sub', ['local.get', '$i'], ['i32.const', 1]], ['i32.const', 3]]]]],
      ['local.set', '$i', ['i32.add', ['local.get', '$i'], ['i32.const', 1]]], ['br', '$l']]]
  const locals = new Map([['$p', 'i32'], ['$q', 'i32'], ['$i', 'i32'], ['$n', 'i32']])
  is(gateStrips({ wrapper: ['block', ['nop']] }, scalar, locals, null, () => true), null, 'nothing to close')
  ok(gateStrips({ wrapper: ['block', ['nop']], ordered: true }, scalar, locals, null, () => true), 'in order, nothing to close')
  const strip = stripBlock(['block', '$s'], '$i', ['local.get', '$n'], 2), r = { wrapper: ['block', strip] }
  ok(gateStrips(r, scalar, locals, null, () => true), 'a statement strip is closed')
  is(r.wrapper[1][0], 'if', 'behind its test')
})

// A local that copies a global no code writes after start (optimize/promoteGlobals' copy of a
// global the function reads three times or more) is that global to the strip's test: two module
// arrays are two constants once the assembly declares them, and their distance folds where a
// copy of one, an address no small literal, kept the test as the loop ran.
test('SIMD two names for one array - a copy of a global no code writes after start is that global to the strip\'s test', () => {
  if (belowOpt(2)) return
  const pre = `const a = new Float64Array(64), b = new Float64Array(64)
export let init = () => { for (let i = 0; i < 64; i++) { a[i] = (i * 37 % 23) - 11; b[i] = i % 7 } }
export let k = () => { `
  const bodies = [
    'for (let i = 60; i >= 0; i--) b[i] = a[i] + 1; return b[0] + b[1] + b[2]',
    'for (let i = 0; i < 60; i++) b[i] = a[i] + 1; return b[0] + b[1] + b[2]',
    'for (let i = 0; i < 60; i++) b[i] = a[i] + 1; return a[0] + a[1] + b[0] + b[1] + b[2]',
  ]
  for (const body of bodies) for (const optimize of levels(2, 3)) {
    const src = pre + body + ' }\n', want = oracle(src), got = jz(src, { optimize }).exports
    want.init(); got.init()
    is(got.k(), want.k(), `${body}: k at ${optimize}`)
    if (onKernel()) continue
    const w = funcWat(compile(src, { optimize, wat: true }), 'k')
    ok(hasV128(w) && !/\(select/.test(w), `${body}: lifted with no test at ${optimize}`)
  }
})

test('SIMD two names for one array - the copies of a settled global, and what settles one', () => {
  const fn = ['func', '$f', ['param', '$p', 'i32'], ['local', '$a', 'i32'], ['local', '$b', 'i32'], ['local', '$c', 'i32'], ['local', '$d', 'i32'],
    ['local.set', '$a', ['global.get', '$x']], ['local.set', '$b', ['global.get', '$x']], ['local.set', '$b', ['global.get', '$y']],
    ['local.set', '$c', ['global.get', '$x']], ['local.set', '$c', ['i32.const', 0]], ['local.set', '$p', ['global.get', '$x']],
    ['drop', ['local.tee', '$d', ['global.get', '$x']]], ['local.set', '$d', ['global.get', '$x']]]
  is([...roots(fn, null, () => true).copies].map(([l, g]) => l + '=' + g[1]).join(), '$a=$x,$d=$x', 'every write the one global, never a parameter')
  is(roots(fn, null, (g) => g !== '$x').copies.size, 0, 'nor a global that may be written')
  const fx = solveEffects([['func', '$__start', ['global.set', '$x', ['i32.const', 16]]], ['func', '$f', ['global.set', '$y', ['i32.const', 1]]]])
  ok(!fx.setAfterStart('$x') && fx.setAfterStart('$y'), 'the start function\'s writes are before every other')
  const globals = new Map([['x', { mut: true }], ['y', { mut: true }], ['z', { mut: false }], ['h', { mut: true, export: '__h' }]])
  const settled = (g, exports = {}) => settledGlobal(g, { effects: fx, globals, exports })
  is([settled('$x'), settled('$y'), settled('$z'), settled('$h'), settled('$w'), settled('$x', { x: true }), settled('$x', { e: 'x' })].join(),
    'true,false,true,false,false,false,false', 'set by start alone, immutable; never one set later, the host\'s, an import, or exported')
})

test('SIMD two names for one array - a settled global is no constant in the function that sets it', () => {
  const start = parseWat('(func $__start (local $c i32) (local.set $c (global.get $G)) (global.set $G (i32.const 16)) (drop (local.get $c)))')
  const plain = parseWat('(func $__start (local $c i32) (local.set $c (global.get $G)) (drop (local.get $c)))')
  const other = parseWat('(func $f (local $c i32) (local.set $c (global.get $G)) (drop (local.get $c)))')
  const globals = new Map([['G', { mut: true }]])
  const settledIn = (funcs) => { const effects = solveEffects(funcs); return (g) => settledGlobal(g, { effects, globals, exports: {} }) }
  const settled = settledIn([start, other])
  ok(settled('$G'), 'set by start alone: settled once start has run')
  is(roots(start, null, settled).copies.size, 0, 'start\'s copy taken before its own set is none')
  is(roots(plain, null, settledIn([plain])).copies.get('$c')?.[1], '$G', 'a start that never sets it copies it')
  is(roots(other, null, settled).copies.get('$c')?.[1], '$G', 'another function copies a global only start writes')
})

test('SIMD map over a plain array of Numbers - the hop hoisted ahead of the loop runs ahead of the strip too, bit-exact', () => {
  // (a pushed array of Numbers is raw: the hop to its elements, a read-only call, is the loop's
  // preamble, and the in-bounds store addresses its element from the hop)
  const src = `
    const build = (n) => { const a = []; for (let i = 0; i < n; i++) a.push(i * 0.5); return a }
    const bump = (a) => { for (let i = 0; i < a.length; i++) a[i] = a[i] + 1; return a[0] }
    export let go = (n) => {
      const a = build(n)
      let s = bump(a) + bump(a)
      for (let i = 0; i < n; i++) s = (s * 31 + a[i]) % 1000003
      return s
    }`
  const native = oracle(src).go, compiled = runVec(src, SIMD_OPT).go
  for (const n of [0, 1, 2, 3, 16, 33]) is(compiled(n), native(n), `n=${n}`)
  if (onKernel()) return
  ok(/f64x2\.add/.test(funcWat(wat(src, SIMD_OPT), 'bump') ?? ''), 'the map lifts to f64x2.add')
})

// Each case sums/xors/maxes over a RUNTIME-offset window (`off = (offIn|0) & 7`, masked so the
// compiler's own range analysis proves the whole affine access range in-bounds WITHOUT a runtime
// guard — an unmasked/unbounded runtime offset instead triggers jz's bounds-check-safety pass,
// which rewrites the loop into a per-element NaN-canonicalized guarded form upstream of the
// vectorizer entirely — a different, correct, and untouched safety mechanism, not this pass's
// concern).
//
// Each test asserts BOTH that the specific reduce-lane SIMD op fires (scoped patterns, not a bare
// `hasV128`, so an unrelated fill-loop's own incidental vectorization can't false-pass the check)
// and bit-exact differential correctness against the same source vectorized OFF, swept across
// off=0..15 (masked mod 8, so this covers the full [0,7] window twice over).

test('SIMD general-reduce i32 - sum over a runtime-offset window (3-term affine index, offset=N memarg) vectorizes, bit-exact', () => {
  const src = `export let main = (offIn) => {
    const off = (offIn | 0) & 7, n = 40
    const a = new Int32Array(56)
    for (let i = 0; i < 56; i++) a[i] = i - 20
    let s = 0
    for (let i = 0; i < n; i++) s = (s + a[i + off + 5]) | 0
    return s
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(/i32x4\.add/.test(w), 'i32x4.add reduce lift present')
  for (let off = 0; off < 16; off++) {
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} bit-exact vs scalar`)
  }
})

test('SIMD general-reduce i32 - xor over a runtime-offset window vectorizes, bit-exact', () => {
  const src = `export let main = (offIn) => {
    const off = (offIn | 0) & 7, n = 40
    const a = new Int32Array(56)
    for (let i = 0; i < 56; i++) a[i] = (i * 2654435761) | 0
    let x = 0
    for (let i = 0; i < n; i++) x = (x ^ a[i + off + 5]) | 0
    return x
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(/v128\.xor/.test(w), 'v128.xor reduce lift present')
  for (let off = 0; off < 16; off++) {
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} bit-exact vs scalar`)
  }
})

test('SIMD general-reduce i32 - max (ternary idiom) over a runtime-offset window vectorizes, bit-exact', () => {
  const src = `export let main = (offIn) => {
    const off = (offIn | 0) & 7, n = 40
    const a = new Int32Array(56)
    for (let i = 0; i < 56; i++) a[i] = ((i * 37) & 63) - 32
    let m = -2147483648
    for (let i = 0; i < n; i++) m = a[i + off + 5] > m ? a[i + off + 5] : m
    return m
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(/i32x4\.max_s/.test(w), 'i32x4.max_s reduce lift present')
  for (let off = 0; off < 16; off++) {
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} bit-exact vs scalar`)
  }
})

test('SIMD general-reduce f64 - sum over a runtime-offset window vectorizes, bit-exact (fold-order: reassociating, same ULP convention as the existing f64 sum reduce)', () => {
  const src = `export let main = (offIn) => {
    const off = (offIn | 0) & 7, n = 40
    const a = new Float64Array(56)
    for (let i = 0; i < 56; i++) a[i] = i * 0.5 - 3
    let s = 0
    for (let i = 0; i < n; i++) s = s + a[i + off + 5]
    return s
  }`
  const laned = jzWat(src, SIMD_RELAXED), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(/f64x2\.add/.test(w), 'f64x2.add reduce lift present')
  for (let off = 0; off < 16; off++) {
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} bit-exact vs scalar`)
  }
})

test('SIMD general-reduce f64 - dot-style two-array combine, one array at a runtime-offset window, vectorizes, bit-exact', () => {
  const src = `export let main = (offIn) => {
    const off = (offIn | 0) & 7, n = 40
    const a = new Float64Array(56), b = new Float64Array(n)
    for (let i = 0; i < 56; i++) a[i] = i * 0.25
    for (let i = 0; i < n; i++) b[i] = i * 0.5 - 1
    let s = 0
    for (let i = 0; i < n; i++) s = s + a[i + off + 5] * b[i]
    return s
  }`
  const laned = jzWat(src, SIMD_RELAXED), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(/f64x2\.mul/.test(w) && /f64x2\.add/.test(w), 'f64x2.mul + f64x2.add reduce lift present')
  for (let off = 0; off < 16; off++) {
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} bit-exact vs scalar`)
  }
})

// A difference is the sum of what it takes away (folds.js FOLD), exact for a wrapping integer: the
// accumulator's lanes start at zero and are added to the running value past the strips.
// A second accumulator in the same body lifts beside the first where it is a reduction over
// elements too (the test of several reductions below); one fed the counter is none, and the
// loop declines whole. Both are compared against the same source compiled without the
// vectorizer, since a false-positive precondition here would be a real mis-vectorization risk,
// not a missed optimization.
test('SIMD general-reduce - a sum taken from its accumulator (s -= a[i+off+5]) lifts as the sum, taken once', () => {
  const src = `export let main = (offIn) => {
    const off = (offIn | 0) & 7, n = 40
    const a = new Int32Array(56)
    for (let i = 0; i < 56; i++) a[i] = (i * 2654435761) | 0
    let s = 0
    for (let i = 0; i < n; i++) s = (s - a[i + off + 5]) | 0
    return s
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  for (let off = 0; off < 16; off++) {
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} bit-exact vs scalar`)
  }
  const w = laned.wat
  ok(/\(i32x4\.sub\s*\(local\.get \$__simd_acc/.test(w), 'each lane takes its elements from an accumulator of its own, which the sum adds once')
})

test('SIMD general-reduce safety - a second accumulator fed the counter lifts beside the first, the passes its lanes', () => {
  const src = `export let main = (offIn) => {
    const off = (offIn | 0) & 7, n = 40
    const a = new Int32Array(56)
    for (let i = 0; i < 56; i++) a[i] = (i * 2654435761) | 0
    let s = 0, t = 0
    for (let i = 0; i < n; i++) {
      s = (s + a[i + off + 5]) | 0
      t = (t ^ i) | 0
    }
    return (s * 1000003 + t) | 0
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  for (let off = 0; off < 16; off++) {
    is(laned.fresh().exports.main(off), unlaned.fresh().exports.main(off), `off=${off} as the loop written`)
  }
  const w = laned.wat
  ok(/\(i32x4\.add\s*\(local\.get \$__simd_acc/.test(w) && /\(v128\.xor\s*\(local\.get \$__simd_acc/.test(w), 'the sum of the elements and the xor of the passes, each in lanes')
})

// Every positive case below uses `^` (XOR) rather than `+` for the neighbour combine: jz's own
// overflow-safe integer-arithmetic idiom computes an unprovable-range i32 SUM as a chain of
// `f64.add(convert_i32_s(...))` internally, and `liftAddSubOfConverts` only fuses a single 2-term
// f64.add — a genuinely separate, pre-existing lift-machinery gap in the SHARED lifter (not this
// recognizer's address proof), confirmed identical on both the base tree and this branch via
// `--why-not-simd` ("f64.add: no lane-pure SIMD mapping for i32") — out of this session's scope.
// XOR has no overflow concern (native i32 domain always), isolating the address-proof reach this
// session actually adds. Each case is verified via a disposable `--why-not-simd` trace (not
// committed) to decline under EVERY existing recognizer on unmodified main tip (`f2012e2c`)
// before this session, and to vectorize + bit-exact-match after; `v128.xor`-count checks are
// scoped (unrelated fill/checksum loops in the same program use `&`/`+`, never `^`) so a stray
// incidental vectorization elsewhere can't false-pass the check.

test('SIMD general-stencil: guarded row arithmetic preserves boundary values and reuse', () => {
  const src = `export function f(width, row, start, empty) {
    const a = new Int32Array(empty ? 0 : 8), out = new Int32Array(empty ? 0 : 8)
    for(let k=0;k<a.length;k++)a[k]=k*7-11
    const w=+width, y=+row
    let x=+start, count=0, sum=0
    while(x<w-1) {
      const c=y*w+x
      out[c]=a[c-1]^a[c]^a[c+1]
      sum=(sum^out[c])|0
      x++
      if(++count===4)break
    }
    return [sum,x,count,out[0],out[1],out[7]]
  }
  export function fractional(width) {
    const n=+width, a=new Int32Array(16), out=new Int32Array(16)
    for(let k=0;k<16;k++)a[k]=k*7-11
    let x=0, sum=0
    if(n>=0 && n<=16) while(x<n-1) {
      out[x]=a[x]^a[x+1]
      sum=(sum+out[x])|0
      x++
    }
    return [x,sum,out[0],out[1],out[14]]
  }`
  const expected = oracle(src)
  const cases = [[8,0,1],[8,0,1],[3,1,0],[8,0,1],
    [0,0,0],[1,0,-0],[2,0,0],[8,-0,0],[8,.5,1],[8,0,.5],
    [2147483647,0,2147483643],[2147483648,0,2147483644],
    [4294967296,0,4294967292],[-2147483648,1,-2147483652],
    [Infinity,0,0],[NaN,0,0],[8,NaN,0],[8,Infinity,0]]
  for (const optimize of levels(0,1,2,3,'size')) {
    const actual=run(src,{optimize})
    for (const args of cases) for(const empty of [0,1])
      is(actual.f(...args,empty),expected.f(...args,empty),`O${optimize}: ${args}, empty=${empty}`)
    for(const n of [0,-0,.5,1,1.5,2.5,2.5,15.5,16,16.5,NaN,Infinity,2.5])
      is(actual.fractional(n),expected.fractional(n),`O${optimize}: a bounded ${n} need not be integral`)
  }
})

test('SIMD general-stencil i32 - 2-D 5-point row-base (out[c]=a[c-W]^a[c+W]^a[c-1]^a[c+1]^a[c]), separate arrays, vectorizes, bit-exact', () => {
  const src = `export let main = (WIn) => {
    const W = WIn | 0, H = 16, N = W * H
    const a = new Int32Array(N), out = new Int32Array(N)
    for (let i = 0; i < N; i++) a[i] = (i * 7) & 0xff
    let y = 1
    while (y < H - 1) {
      let x = 1
      while (x < W - 1) {
        let c = y * W + x
        out[c] = a[c - W] ^ a[c + W] ^ a[c - 1] ^ a[c + 1] ^ a[c]
        x++
      }
      y++
    }
    let h = 0; for (let i = 0; i < N; i++) h = (h + out[i]) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = jzWat(src, AT2(SIMD_OPT)).wat
  is((w.match(/v128\.xor/g) || []).length, 4, '2-D row-base 5-term xor chain vectorizes (4 v128.xor)')
  for (const W of [16, 17, 8, 5, 3])
    is(laned.fresh().exports.main(W), unlaned.fresh().exports.main(W), `W=${W} bit-exact vs scalar`)
})

test('SIMD general-stencil i32 - toroidal wrap boundary (xw=x>0?x-1:n-1 / xe=x<n-1?x+1:0), 1-D periodic, vectorizes, bit-exact', () => {
  const src = `export let main = (nIn) => {
    const n = nIn | 0
    const a = new Int32Array(n), out = new Int32Array(n)
    for (let i = 0; i < n; i++) a[i] = i - 10
    let x = 0
    while (x < n) {
      let xw = x > 0 ? x - 1 : n - 1
      let xe = x < n - 1 ? x + 1 : 0
      out[x] = a[xw] ^ a[x] ^ a[xe]
      x++
    }
    let h = 0; for (let i = 0; i < n; i++) h = (h + out[i]) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(/v128\.xor/.test(w), 'wrap-select stencil vectorizes (v128.xor present)')
  for (const n of [32, 33, 17, 9, 5, 4, 3, 1])
    is(laned.fresh().exports.main(n), unlaned.fresh().exports.main(n), `n=${n} bit-exact vs scalar (incl. the peeled x=0 wrap column and sub-lanes-width n)`)
})

// The same stencil under `for` loops with its index in a name (`const c = y * W + x`): the nest's one
// guard proves every level's reads, and the name is a word of the fast arm as an index written where
// it is read is (emit/control-flow.js, a nest converting its Numbers to words). Held wide, each address
// took its low word and no row was read as one: no lanes, 1.2 ns a cell where 0.24.
test('SIMD general-stencil i32 - 2-D row-base under for loops with the index in a name, vectorizes, bit-exact', () => {
  const body = `out[c] = a[c - W] ^ a[c + W] ^ a[c - 1] ^ a[c + 1] ^ a[c]`
  const forms = {
    'two for loops': `for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) { const c = y * W + x; ${body} }`,
    'a for over a while': `for (let y = 1; y < H - 1; y++) { let x = 1; while (x < W - 1) { let c = y * W + x; ${body}; x++ } }`,
    'a row base in a name of the outer body': `for (let y = 1; y < H - 1; y++) { const row = y * W; for (let x = 1; x < W - 1; x++) { const c = row + x; ${body} } }`,
  }
  for (const [label, loops] of Object.entries(forms)) {
    const src = `export let main = (WIn) => {
      const W = WIn | 0, H = 16, N = W * H
      const a = new Int32Array(N), out = new Int32Array(N)
      for (let i = 0; i < N; i++) a[i] = (i * 7) & 0xff
      ${loops}
      let h = 0; for (let i = 0; i < N; i++) h = (h + out[i]) | 0
      return h
    }`
    const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC), host = oracle(src)
    is((jzWat(src, AT2(SIMD_OPT)).wat.match(/v128\.xor/g) || []).length, 4, `${label}: the 5-term xor chain vectorizes (4 v128.xor)`)
    for (const W of [16, 17, 8, 5, 3, 2, 1, 0]) {
      is(laned.fresh().exports.main(W), unlaned.fresh().exports.main(W), `${label}: W=${W} bit-exact vs scalar`)
      is(laned.fresh().exports.main(W), host.main(W), `${label}: W=${W} as the host`)
    }
  }
})

test('SIMD general-stencil i16 - 2-D 4-neighbour row-base, separate arrays, vectorizes, bit-exact', () => {
  const src = `export let main = (WIn) => {
    const W = WIn | 0, H = 16, N = W * H
    const a = new Int16Array(N), out = new Int16Array(N)
    for (let i = 0; i < N; i++) a[i] = (i * 3 - 50) & 0x7fff
    let y = 1
    while (y < H - 1) {
      let x = 1
      while (x < W - 1) {
        let c = y * W + x
        out[c] = a[c - W] ^ a[c + W] ^ a[c - 1] ^ a[c + 1]
        x++
      }
      y++
    }
    let h = 0; for (let i = 0; i < N; i++) h = (h + out[i]) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(/v128\.xor/.test(w), 'i16 2-D row-base stencil vectorizes')
  for (const W of [16, 10, 9, 5, 3])
    is(laned.fresh().exports.main(W), unlaned.fresh().exports.main(W), `W=${W} bit-exact vs scalar`)
})

test('SIMD general-stencil i32 - multiple input arrays (2-D row-base combine + a third, non-neighbour array), vectorizes, bit-exact', () => {
  const src = `export let main = (WIn) => {
    const W = WIn | 0, H = 16, N = W * H
    const a = new Int32Array(N), b = new Int32Array(N), out = new Int32Array(N)
    for (let i = 0; i < N; i++) { a[i] = (i * 7) & 0xff; b[i] = (i * 13) & 0xff }
    let y = 1
    while (y < H - 1) {
      let x = 1
      while (x < W - 1) {
        let c = y * W + x
        out[c] = a[c - W] ^ a[c + W] ^ a[c - 1] ^ a[c + 1] ^ b[c]
        x++
      }
      y++
    }
    let h = 0; for (let i = 0; i < N; i++) h = (h + out[i]) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = jzWat(src, AT2(SIMD_OPT)).wat
  is((w.match(/v128\.xor/g) || []).length, 4, 'multi-array (a,b→out) 2-D stencil vectorizes (4 v128.xor)')
  for (const W of [16, 9, 5, 3])
    is(laned.fresh().exports.main(W), unlaned.fresh().exports.main(W), `W=${W} bit-exact vs scalar`)
})

test('SIMD general-stencil i32 - in-place 2-D row window at a RUNTIME row width, versions: SIMD when W ≥ lanes, scalar fallback when W < lanes', () => {
  // Reuses layer 3's (f2012e2c) runtime alias-versioning for the in-place
  // hazard: a[c]=a[c-W]^a[c+W]^a[c] writes and reads the SAME array at a row-stride delta of ±W.
  // W is a genuine function-parameter (not a compile-time literal), so the delta can't fold — it
  // versions: the hoisted `i32.or` disjointness guard picks the unchanged SIMD path when W ≥
  // lanes (4, for i32), the untouched original scalar loop when W < lanes (the window genuinely
  // overlaps within one SIMD step).
  const src = `
    let f = (a, WIn, H) => {
      const W = WIn | 0
      let y = 1
      while (y < H - 1) {
        let x = 1
        while (x < W - 1) { let c = y * W + x; a[c] = a[c - W] ^ a[c + W] ^ a[c]; x++ }
        y++
      }
    }
    export let main = (WIn) => {
      const W = WIn | 0, H = 16, N = W * H
      const a = new Int32Array(N > 0 ? N : 1)
      for (let i = 0; i < N; i++) a[i] = (i * 7) & 0xff
      f(a, W, H)
      let h = 0; for (let i = 0; i < N; i++) h = (h + a[i]) | 0
      return h
    }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  const w = laned.wat
  ok(/v128\.xor/.test(w), 'in-place row-window stencil versions (v128.xor present)')
  ok(/i32\.or/.test(w), 'disjointness guard present (row-stride delta W is a runtime param, not compile-time-foldable)')
  for (const W of [16, 9, 8, 5, 4, 3, 2, 1])   // lanes=4: W<4 overlaps → scalar fallback, W≥4 disjoint → SIMD
    is(laned.fresh().exports.main(W), unlaned.fresh().exports.main(W), `W=${W} bit-exact vs scalar (both regimes)`)
})

// Negative/safety: a genuine cross-iteration dependence must NEVER vectorize, in EITHER of the
// two shapes this generalization specifically has to get right — an in-place OVERLAPPING window
// (adjacent-column, |D|=1 < lanes) inside 2-D row-base indexing (proving the row-base address
// generalization doesn't accidentally blunt the existing hazard check), and a TRUE loop-carried
// recurrence ACROSS rows (the row stride W ITSELF is small enough — a compile-time literal 2, for
// i32 lanes=4 — to genuinely overlap within one SIMD step, the row-direction analogue of the
// classic `a[i]=a[i-1]+a[i]` column recurrence). Both must decline cleanly (bit-exact vs scalar,
// no `v128.xor` lift of the hazardous loop itself).

test('SIMD general-stencil safety - in-place SAME-ROW overlapping window (a[c]=a[c-1]^a[c]) inside 2-D row-base indexing never vectorizes', () => {
  const src = `export let main = (WIn) => {
    const W = WIn | 0, H = 16, N = W * H
    const a = new Int32Array(N)
    for (let i = 0; i < N; i++) a[i] = (i * 7) & 0xff
    let y = 1
    while (y < H - 1) {
      let x = 1
      while (x < W - 1) { let c = y * W + x; a[c] = a[c - 1] ^ a[c]; x++ }
      y++
    }
    let h = 0; for (let i = 0; i < N; i++) h = (h + a[i]) | 0
    return h
  }`
  const laned = jzWat(src, SIMD_OPT), unlaned = jzWat(src, NOVEC)
  for (const W of [16, 8, 5])
    is(laned.fresh().exports.main(W), unlaned.fresh().exports.main(W), `W=${W} result unaffected by vectorizer (declines cleanly)`)
  const w = laned.wat
  ok(!/v128\.xor/.test(w), 'no v128.xor lift of the same-row recurrence (a compile-time-provable |D|=1 < lanes must decline, not version — the dead-versioning regression this session\'s own foldDeltaExpr fix catches)')
})

test('SIMD general-stencil safety - a recurrence across rows of W=2 takes no lanes past a row', () => {
  const src = `export let main = () => {
    const W = 2, H = 20, N = W * H
    const a = new Int32Array(N)
    for (let i = 0; i < N; i++) a[i] = (i * 7) & 0xff
    let y = 1
    while (y < H) {
      let x = 0
      while (x < W) { let c = y * W + x; a[c] = a[c - W] ^ a[c]; x++ }
      y++
    }
    let h = 0; for (let i = 0; i < N; i++) h = (h + a[i]) | 0
    return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'result unaffected by vectorizer (declines cleanly)')
  // (a row's two elements side by side are the most: v128.load64_zero)
  ok(!/\(v128\.xor\s+\(v128\.load[ )]/.test(wat(src, SIMD_OPT)), 'no xor of four: W=2 < lanes=4 is unsafe as compiled, not a case to version')
})

// Neighbour stencils of whole numbers, a condition choosing what each pass stores. Lanes run both
// arms, and an integer division traps by a zero: a loop with one in an arm stays as written.

const ifConvStencil = (body, arr = 'Int32Array', ctor = '') => `export const main = (${ctor}) => {
    const n = 64
    const a = new ${arr}(n), out = new ${arr}(n)
    for (let i = 0; i < n; i++) a[i] = (i * 13 - 30) | 0
    for (let i = 1; i < n - 1; i++) {
      ${body}
    }
    let h = 0
    for (let i = 0; i < n; i++) h = (h ^ out[i]) | 0
    return h
  }`

test('SIMD if-conversion general-stencil - both-arms i32 neighbor combine, condition on loaded value', () => {
  const src = ifConvStencil('if (a[i] > 0) { out[i] = a[i - 1] ^ a[i + 1] } else { out[i] = a[i] }')
  const w = wat(src, SIMD_OPT)
  ok(/v128\.bitselect/.test(w), 'bitselect present')
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'bit-exact vs scalar')
})

test('SIMD if-conversion general-stencil - masked store (no else) keeps current value where COND is false', () => {
  const src = ifConvStencil('if (a[i] > 0) { out[i] = a[i - 1] ^ a[i + 1] }')
  const w = wat(src, SIMD_OPT)
  ok(/v128\.bitselect/.test(w), 'bitselect present')
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'bit-exact vs scalar')
})

test('SIMD if-conversion general-stencil - both-arms i16 lane', () => {
  const src = ifConvStencil('if (a[i] > 0) { out[i] = a[i - 1] ^ a[i + 1] } else { out[i] = a[i] ^ 1 }', 'Int16Array')
  const w = wat(src, SIMD_OPT)
  ok(/v128\.bitselect/.test(w), 'bitselect present')
  ok(/i16x8\./.test(w), 'i16x8 lane op present')
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'bit-exact vs scalar')
})

test('SIMD if-conversion general-stencil - both-arms i8 lane', () => {
  const src = ifConvStencil('if (a[i] > 0) { out[i] = a[i - 1] } else { out[i] = a[i + 1] }', 'Int8Array')
  const w = wat(src, SIMD_OPT)
  ok(/v128\.bitselect/.test(w), 'bitselect present')
  ok(/i8x16\./.test(w), 'i8x16 lane op present')
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'bit-exact vs scalar')
})

test('SIMD if-conversion general-stencil - condition on a DIFFERENT array than the stored value', () => {
  const src = `export const main = () => {
    const n = 64
    const a = new Int32Array(n), m = new Int32Array(n), out = new Int32Array(n)
    for (let i = 0; i < n; i++) { a[i] = (i * 13 - 30) | 0; m[i] = (i * 7) % 5 }
    for (let i = 1; i < n - 1; i++) {
      if (m[i] > 2) { out[i] = a[i - 1] ^ a[i + 1] } else { out[i] = a[i] }
    }
    let h = 0
    for (let i = 0; i < n; i++) h = (h ^ out[i]) | 0
    return h
  }`
  const w = wat(src, SIMD_OPT)
  ok(/v128\.bitselect/.test(w), 'bitselect present')
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'bit-exact vs scalar')
})

test('SIMD if-conversion safety - integer division in a speculated arm declines (trap safety), never mis-speculates', () => {
  // `a[i+1]` can be 0 (i*13-30 crosses zero near i≈2), so `a[i-1]/a[i+1]` would trap on a
  // genuine zero divisor if ever speculatively evaluated for a masked-off lane.
  const src = ifConvStencil('if (a[i] > 0) { out[i] = (a[i - 1] / a[i + 1]) | 0 } else { out[i] = a[i] }')
  const w = wat(src, SIMD_OPT)
  ok(!/v128\.bitselect/.test(w), 'no bitselect — division correctly declines speculation')
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'bit-exact vs scalar (scalar div, safe)')
})

test('SIMD if-conversion safety - a second store hiding in an arm never runs unconditionally', () => {
  // `out2[i]=...` sits BEFORE the arm's own tail store (`out[i]=...`) — if lifted as an
  // ordinary unconditional STORE_OPS statement (the bug this session's own negative-test
  // sweep caught), `out2` would be written on EVERY lane regardless of `a[i] > 0`, not just
  // the lanes where the source's `if` actually took the then-branch.
  const src = `export const main = () => {
    const n = 64
    const a = new Int32Array(n), out = new Int32Array(n), out2 = new Int32Array(n)
    for (let i = 0; i < n; i++) a[i] = (i * 13 - 30) | 0
    for (let i = 1; i < n - 1; i++) {
      if (a[i] > 0) { out2[i] = a[i] * 2; out[i] = a[i - 1] ^ a[i + 1] } else { out[i] = a[i] }
    }
    let h = 0
    for (let i = 0; i < n; i++) h = (h ^ out[i] ^ out2[i]) | 0
    return h
  }`
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'bit-exact vs scalar (out2 only set where a[i] > 0)')
})

test('SIMD cost model - a masked store of a constant and two remainders of the counter lift, a lone hypotenuse declines', () => {
  // `out[i] = 7` behind a condition on another array's neighbour: four compares and a select of
  // what `out` held against four tested stores.
  const src = `export const main = () => {
    const n = 64
    const a = new Int32Array(n), out = new Int32Array(n)
    for (let i = 0; i < n; i++) a[i] = (i * 13 - 30) | 0
    for (let i = 1; i < n - 1; i++) {
      if (a[i - 1] > 100000) { out[i] = 7 }
    }
    let h = 0
    for (let i = 0; i < n; i++) h = (h ^ out[i]) | 0
    return h
  }`
  const built = (code) => { const warnings = []; return [compile(code, { optimize: { vectorizeLaneLocal: true, watr: true, whyNotSimd: true }, warnings: w => warnings.push(w), wat: true }), warnings] }
  ok(/v128\.bitselect/.test(built(src)[0]), 'the store keeps by lane what its test leaves')
  is(runVec(src, SIMD_OPT).main(), oracle(src).main(), 'bit-exact vs the host')

  // `i % 13` and `(i * 7) % 11`: remainders of words by a constant, a product and a shift a lane
  const copy = `export const main = () => {
    const n = 64, a = new Float64Array(n), out = new Float64Array(n)
    for (let i = 0; i < n; i++) { a[i] = (i % 13) - 6; out[i] = ((i * 7) % 11) - 5 }
    let h = 0
    for (let i = 0; i < n; i++) h = (h * 31 + out[i]) | 0
    return h
  }`
  is(stripsOf(built(copy)[0]).length, 1, 'both remainders in lanes')
  is(runVec(copy, SIMD_OPT).main(), oracle(copy).main(), 'as the host')

  // the hypotenuse that answers for two takes three times the one: the loop stays, and is told why
  const alone = copy.replace(/a\[i\] = .*- 5/, 'out[i] = Math.hypot(i, 3)')
  ok(alone !== copy && built(alone)[1].some(e => e.code === 'simd-why-not' && /not profitable/.test(e.message)),
    '--why-not-simd reports the profitability decline, not a generic precondition failure')
  is(runVec(alone, SIMD_OPT).main(), oracle(alone).main(), 'the declined loop as the host')
})

test('SIMD widths - a value is made in the lanes that regroup least, words into doubles four at a time, and passes share the counter\'s product', () => {
  const kernel = (A, value, decl = '') => `${decl}
    const o = new ${A}(300), ix = new Int32Array(300), t = new Float64Array(1024), f = new Float32Array(1024)
    for (let i = 0; i < 300; i++) ix[i] = Math.imul(i, 40503) >> 3
    for (let i = 0; i < 1024; i++) { t[i] = i * 0.37 - 150; f[i] = i * 0.31 - 100 }
    export const run = (n) => { for (let i = 0; i < n; i++) o[i] = ${value}; let h = 0; for (let i = 0; i < 300; i++) h = Math.imul(h ^ o[i] * 64, 16777619); return h }`
  const kernels = {
    'shifts masked and summed into bytes': kernel('Uint8Array', '((i * 5 & i >> 7) | (i * 3 & i >> 10)) + i * (((i >> 12) | (i >> 8)) & (63 & (i >> 4))) & 255'),
    'three shifts into bytes': kernel('Uint8Array', '(i >> 3) + (i >> 5) + (i >> 9)'),
    'words into doubles': kernel('Float64Array', '(i * 37 + 11) % 256'),
    'words of an array into doubles': kernel('Float64Array', '(ix[i] * 5 & 63) * 0.25'),
    'a copy through a product of the counter': kernel('Float64Array', 't[(i * 7 + 3) & 1023]'),
    'one of singles': kernel('Float32Array', 'f[(i * 7 + 3 << 1) & 1023]'),
    'one through an index': kernel('Float64Array', 't[(ix[i] * 3 + 5) & 1023]'),
    // (a comparison no lanes make, each pass's own read at an index an element gives)
    'one past the end told from one through an index': kernel('Float64Array', '(f[(i + 2) << 2] > f[(ix[i] * 6) & 127] ? t[(i + 20) & 127] : 2)'),
  }
  for (const [why, src] of Object.entries(kernels)) for (const optimize of levels(0, 2, 3, 'speed')) {
    const host = oracle(src), mod = run(src, { optimize })
    for (const n of [0, 1, 2, 3, 4, 7, 15, 16, 17, 33, 255, 300]) is(mod.run(n), host.run(n), `${why}, run(${n}) at ${JSON.stringify(optimize)}`)
  }
  if (belowOpt('speed')) return
  const body = (why) => funcWat(compile(kernels[why], { wat: true, optimize: 'speed' }), 'run')
  const count = (w, what) => w.split(what).length - 1
  const beat = body('shifts masked and summed into bytes')
  ok(count(beat, 'i16x8.mul') >= 3, 'products that end in bytes are made in halves')
  // (a byte of every fourth, picked from two vectors at once: no instruction of x64 or arm64, two table lookups)
  ok(!/i8x16\.shuffle 0 4 8 12/.test(beat), 'words are packed a half at a time')
  ok(count(body('three shifts into bytes'), 'i8x16.shuffle') <= 3, 'words summed before they are packed')
  ok(/f64x2\.convert_low_i32x4_s\s*\(i8x16\.shuffle 8 9 10 11 12 13 14 15/.test(body('words into doubles')), 'one vector of words makes two of doubles, its upper half the second')
  const copy = body('a copy through a product of the counter')
  ok(/v128\.load64_lane/.test(copy) && 2 * count(copy, 'i32.mul') <= ['f64.load', 'v128.load64_zero', 'v128.load64_lane'].reduce((n, op) => n + count(copy, op), 0) + 2, 'the passes of a strip take their product from one of the counter')
})

test('SIMD cost model - a real if-converted stencil (enough per-lane work) still vectorizes', () => {
  // Same masked-store SHAPE as the decline case above, but the stored value is real neighbour
  // data (`a[i-1]`, not a bare constant) — the scalar side now pays for that load too, tipping
  // the ratio back to profitable. Proves the gate isn't declining EVERYTHING reaching it, only
  // the genuinely unprofitable degenerate shape.
  const src = `export const main = () => {
    const n = 64
    const a = new Int32Array(n), out = new Int32Array(n)
    for (let i = 0; i < n; i++) a[i] = (i * 13 - 30) | 0
    for (let i = 1; i < n - 1; i++) {
      if (a[i] > 0) { out[i] = a[i - 1] }
    }
    let h = 0
    for (let i = 0; i < n; i++) h = (h ^ out[i]) | 0
    return h
  }`
  const w = wat(src, SIMD_OPT)
  ok(/v128\.bitselect/.test(w), 'bitselect present — profitable, still vectorizes')
  is(runVec(src, SIMD_OPT).main(), runVec(src, NOVEC).main(), 'bit-exact vs scalar')
})

test('vectorizer pass names: canonical keys switch their passes, retired experimental* keys are refused', () => {
  // The vectorizer's passes dropped their experimental* names, and the lifts of neighbour reads
  // and tone maps their keys (one rule lifts a map): an old key is an unknown optimize key now.
  const src = `export const main = (n=64) => {
    const a = new Float64Array(n), out = new Float64Array(n)
    for (let i = 0; i < n; i++) a[i] = i * 0.5
    for (let i = 1; i < n - 1; i++) out[i] = (a[i-1] + a[i+1]) * 0.5
    let s = 0
    for (let i = 0; i < n; i++) s += out[i]
    return s
  }`
  const on = compile(src, { optimize: { level: 3 }, wat: true })
  const canon = compile(src, { optimize: { level: 3, vectorizeLaneLocal: false, slp: false }, wat: true })
  for (const key of ['stencil', 'toneMap', 'experimentalStencil', 'experimentalOuterStrip', 'experimentalToneMap', 'experimentalSlp'])
    throws(() => compile(src, { optimize: { level: 3, [key]: false } }), /Unknown optimize key/, key)
  ok(canon !== on, 'the canonical keys switch the passes off')
  // Liveness proof for the plumbing itself: noSimd (which clears slp via the same
  // normalized cfg) must differ from the default build on this SIMD-heavy source.
  const scalar = compile(src, { optimize: { level: 3 }, noSimd: true, wat: true })
  ok(on !== scalar, 'cfg plumbing is live (noSimd changes output)')
})

test('SIMD flag landing: `if (a[i] !== b[i]) ok = C` lifts, and the scalar lands the vector part', () => {
  // The verify idiom of the lz and base64 kernels. Its lane shadow starts as
  // the scalar's splat and lands after the vector loop (C when any lane took
  // it): a mismatch inside the vector part once vanished (the shadow started
  // at zero and never landed), so the lift was declined for the whole loop.
  const src = `
export let verify = (n, at) => {
  const a = new Uint8Array(n), b = new Uint8Array(n)
  for (let i = 0; i < n; i++) { a[i] = i & 7; b[i] = i & 7 }
  if (at >= 0) b[at] = 200
  let ok = 1
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) ok = 0
  return ok
}
export let count = (n, at) => {
  const a = new Float64Array(n), b = new Float64Array(n)
  for (let i = 0; i < n; i++) { a[i] = i * 0.5; b[i] = i * 0.5 }
  if (at >= 0) b[at] = -1
  let bad = 0
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) bad = 7
  return bad
}`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 'speed')) {
    const ex = run(src, { optimize })
    for (const n of [0, 1, 15, 16, 17, 33, 100])
      for (const at of [-1, 0, 1, 5, 15, 16, 17, 31, 32, n - 1]) {
        if (at >= n) continue
        is(ex.verify(n, at), js.verify(n, at), `O${optimize}: verify n=${n} mismatch at ${at}`)
        is(ex.count(n, at), js.count(n, at), `O${optimize}: count n=${n} mismatch at ${at}`)
      }
  }
  if (belowOpt(1) || onKernel()) return
  const text = compile(src, { wat: true, optimize: 'speed' })
  const fn = funcWat(text, 'verify')
  ok(/i8x16\.ne|v128\.bitselect/.test(fn), 'the byte compare loop vectorizes')
  ok(fn.includes('v128.any_true'), 'the flag lands from its lane shadow')
})

test('SIMD live-out lane-locals: a NaN flag lands nothing, and a value carried out of a map is not vectorized', () => {
  // Two ways a lane-local's v128 shadow can fail to reach its scalar. A flag
  // whose entry value is NaN: the landing once asked a float `ne` whether any
  // lane changed, and NaN != NaN said yes with no mismatch at all, even at zero
  // trips — it asks the bits now.
  const src = `
export let nanFlag = (n) => { const a = new Float64Array(n), b = new Float64Array(n); for (let i = 0; i < n; i++) { a[i] = i; b[i] = i } let bad = NaN; for (let i = 0; i < n; i++) if (a[i] !== b[i]) bad = 7; return bad }
export let last = (n) => { const a = new Float64Array(n), out = new Float64Array(n); for (let i = 0; i < n; i++) a[i] = i * 1.5; let last = -1; for (let i = 0; i < n; i++) { out[i] = a[i] * 2; last = a[i] } return last + out[n - 1] }`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 'speed')) {
    const ex = run(src, { optimize })
    for (const n of [0, 1, 2, 4, 8, 9, 16, 100]) {
      ok(Object.is(ex.nanFlag(n), js.nanFlag(n)), `O${optimize}: NaN flag n=${n}: ${ex.nanFlag(n)} vs ${js.nanFlag(n)}`)
      if (n > 0) is(ex.last(n), js.last(n), `O${optimize}: live-out last n=${n}`)
    }
  }
})

test('per-pixel scaffold: a body that leaves its loop is not per-pixel work', () => {
  // Every outer-pixel consumer copies the body ahead of the block its exit
  // names (the SIMD strip, the per-lane epilogue), so a `break` in it (an
  // overflow bail, a found pixel) would branch to a label that no longer
  // encloses the copy: watr rejected the ocean example's sea loop so.
  const pixelLoop = (inBody) => {
    const tree = parseWat(`(module (memory 1)
      (func $f (param $w i32) (param $t f64) (local $x i32) (local $v f64) (local $c i32)
        (block $o (loop $l
          (br_if $o (i32.eqz (i32.lt_s (local.get $x) (local.get $w))))
          (local.set $v (f64.mul (f64.sqrt (f64.add (f64.convert_i32_s (local.get $x)) (local.get $t))) (f64.const 127)))
          ${inBody}
          (local.set $c (i32.trunc_sat_f64_s (local.get $v)))
          (i32.store (i32.shl (local.get $x) (i32.const 2)) (i32.or (i32.const 0xff000000) (local.get $c)))
          (local.set $x (i32.add (local.get $x) (i32.const 1))) (br $l)))))`)
    return itemsOf(describeLoop(tree.find(n => n[0] === 'func').at(-1)))
  }
  ok(pixelLoop(''), 'a straight-line body matches')
  ok(pixelLoop('(block $inner (br_if $inner (f64.gt (local.get $v) (f64.const 100))) (local.set $v (f64.const 100)))'), 'a branch to a label the body declares is the body\'s own')
  is(pixelLoop('(if (f64.gt (local.get $v) (f64.const 100)) (then (br $o)))'), null, 'a break leaves the loop: not per-pixel')
  is(pixelLoop('(br_if $o (f64.gt (local.get $v) (f64.const 100)))'), null, 'a conditional break leaves the loop: not per-pixel')
  is(pixelLoop('(if (f64.gt (local.get $v) (f64.const 100)) (then (br $l)))'), null, 'a continue skips the pixel step: not per-pixel')
})

test('strips in an arm of a round, which wait for what the rounds store, run at 32 trips or more', () => {
  // A processor hands a load the bytes of a store on its way to the cache only where one store
  // holds them all: a lane load over elements the rounds stored one at a time waits for those
  // stores to retire, once an entry of the strips (optimize/vectorize/alias.js gateWaits).
  // The elements are whole numbers, so a sum in lanes is the loop's to the bit.
  const head = `const x = new Float64Array(4096)
    let ring = new Float64Array(1), taps = new Float64Array(1)
    export const init = (m) => {
      ring = new Float64Array(m); taps = new Float64Array(m)
      for (let i = 0; i < 4096; i++) x[i] = (i * 7 % 13) - 6
      for (let j = 0; j < m; j++) taps[j] = (j * 5 % 7) - 3
    }`
  // a ring's running sum taken again once a lap, from the ring (the lap just stored it) or from a table
  const lap = (from, size = 'ring.length') => `${head}
    export const run = (n) => {
      const m = ${size}; let p = 0, s = 0, h = 0
      for (let i = 0; i < n; i++) {
        s += x[i] - ring[p]; ring[p] = x[i]; p = (p + 1) % m; h += s
        if (p === 0) { s = 0; for (let j = 0; j < m; j++) s += ${from}[j] }
      }
      return h + s
    }`
  // a filter's taps over the sample its round just wrote: every round enters them
  const fir = `${head}
    export const run = (n) => {
      const m = ring.length; let p = 0, h = 0
      for (let i = 0; i < n; i++) {
        ring[p] = x[i]; p = (p + 1) % m
        let s = 0
        for (let j = 0; j < m; j++) s += taps[j] * ring[j]
        h += s
      }
      return h
    }`
  // the ring's sum taken ahead of the round's store: the store is a round away when the strips next read it
  const behind = `${head}
    export const run = (n) => {
      const m = ring.length; let p = 0, s = 0, h = 0
      for (let i = 0; i < n; i++) {
        if (p === 0) { s = 0; for (let j = 0; j < m; j++) s += ring[j] }
        s += x[i] - ring[p]; ring[p] = x[i]; p = (p + 1) % m; h += s
      }
      return h + s
    }`
  const kernels = { 'a ring\'s sum': lap('ring'), 'a table\'s sum': lap('taps'), 'a sum ahead of the store': behind,
    'a filter\'s taps': fir, 'a ring of 16': lap('ring', '16'), 'a ring of 64': lap('ring', '64') }
  for (const [why, src] of Object.entries(kernels)) {
    for (const optimize of levels(0, 2, 3, 'speed')) for (const m of [16, 31, 32, 33, 64, 100]) {
      if (why === 'a ring of 16' && m !== 16 || why === 'a ring of 64' && m !== 64) continue
      const host = oracle(src), mod = run(src, { optimize })
      host.init(m); mod.init(m)
      for (const n of [0, 1, m, m + 1, 1000, 4096]) is(mod.run(n), host.run(n), `${why}, ${m} long, run(${n}) at ${JSON.stringify(optimize)}`)
    }
  }
  if (belowOpt('speed')) return
  const body = (why) => funcWat(compile(kernels[why], { wat: true, optimize: 'speed' }), 'run')
  const lanes = (w) => /v128\.load/.test(w), tested = (w) => /\(i32\.ge_s\s*\(local\.get [^)]*\)\s*\(i32\.const 32\)\)/.test(w)
  ok(lanes(body('a ring\'s sum')) && tested(body('a ring\'s sum')), 'the ring\'s sum runs in lanes under a test of its trips')
  ok(lanes(body('a table\'s sum')) && !tested(body('a table\'s sum')), 'a table the rounds never store is summed in lanes at any trips')
  ok(lanes(body('a sum ahead of the store')) && !tested(body('a sum ahead of the store')), 'a sum that stands ahead of the round\'s store runs in lanes at any trips')
  ok(lanes(body('a filter\'s taps')) && !tested(body('a filter\'s taps')), 'strips every round enters keep their lanes')
  ok(!lanes(body('a ring of 16')), 'a ring of 16 is summed as written: no lanes are made')
  ok(lanes(body('a ring of 64')) && !tested(body('a ring of 64')), 'a ring of 64 is summed in lanes, no test')
})

test('an element stored ahead of strips every round enters is stored as the vector it stands in', () => {
  // The round's own work cannot wait for its trips (the test above), so the store is changed:
  // the element's vector read, the element put in its lane, the vector stored, which a lane load
  // of that vector takes whole (optimize/vectorize/alias.js widenWaits). Past the loop's limit,
  // below zero, where the loop takes no trip and where the lanes do not stand at multiples of a
  // vector the store is as written.
  const head = (A) => `const x = new ${A}(4096)
    let r = new ${A}(1), t = new ${A}(1)
    export const init = (m) => {
      r = new ${A}(m); t = new ${A}(m)
      for (let i = 0; i < 4096; i++) x[i] = (i * 7 % 13) - 6
      for (let j = 0; j < m; j++) t[j] = (j * 5 % 7) - 3
    }`
  const sum = (A) => A.startsWith('Float') ? 's += t[j] * r[j]' : 's = s + Math.imul(t[j], r[j]) | 0'
  // `put`: the round's stores and the ring's step; `from`: where the taps start
  const taps = (A, put, from = 0) => `${head(A)}
    export const run = (n) => {
      const m = r.length; let p = 0, v = 12345, h = 0
      for (let i = 0; i < n; i++) {
        ${put}
        let s = 0
        for (let j = ${from}; j < m; j++) ${sum(A)}
        h += s
      }
      return h
    }`
  const step = 'r[p] = x[i]; p = (p + 1) % m'
  const kernels = {
    'a ring of doubles': taps('Float64Array', step),
    'a ring of words': taps('Int32Array', step),
    // (lanes of 8 bytes and of 4: two floats made doubles, four shorts or bytes made words)
    'a ring of floats': taps('Float32Array', step),
    'a ring of shorts': taps('Int16Array', step),
    'a ring of bytes stepped back': taps('Uint8Array', 'r[p] = x[i]; p = p === 0 ? m - 1 : p - 1'),
    'a ring stepped down': taps('Float64Array', 'r[m - 1 - p] = x[i]; p = (p + 1) % m'),
    'scattered stores': taps('Int32Array', 'v = (Math.imul(v, 1103515245) + 12345) | 0; r[(v >>> 8) % m] = x[i]; r[(v >>> 16) % m] = x[i] + 1'),
    'stores past the ends': taps('Float64Array', `r[p] = x[i]; r[p - 3] = 2; r[p + m - 2] = 3; p = (p + 1) % m`),
    'a store in an arm': taps('Float64Array', `if (x[i] > 0) r[p] = x[i]; p = (p + 1) % m`),
    'taps from the third word': taps('Int32Array', step, 2),
    'taps from the sixteenth double': taps('Float64Array', step, 16),
    'a store behind the taps': `${head('Float64Array')}
    export const run = (n) => {
      const m = r.length; let p = 0, h = 0
      for (let i = 0; i < n; i++) {
        let s = 0
        for (let j = 0; j < m; j++) s += t[j] * r[j]
        r[p] = x[i]; p = (p + 1) % m; h += s
      }
      return h
    }`,
  }
  for (const [why, src] of Object.entries(kernels)) for (const optimize of levels(0, 2, 3, 'speed')) {
    const host = oracle(src), mod = run(src, { optimize })
    for (const m of [1, 2, 3, 15, 16, 17, 33]) {
      host.init(m); mod.init(m)
      for (const n of [0, 1, m, 100, 1000]) is(mod.run(n), host.run(n), `${why}, ${m} long, run(${n}) at ${JSON.stringify(optimize)}`)
    }
  }
  if (belowOpt('speed')) return
  const body = (why) => funcWat(compile(kernels[why], { wat: true, optimize: 'speed' }), 'run')
  const whole = (w) => /v128\.store/.test(w)
  ok(whole(body('a ring of doubles')) && /f64x2\.replace_lane/.test(body('a ring of doubles')), 'a double is put in its lane of two and the vector stored')
  ok(whole(body('a ring of words')) && /v128\.bitselect/.test(body('a ring of words')) && /i32x4\.eq/.test(body('a ring of words')), 'a word is put in its lane of four by a mask and the vector stored')
  // (lanes of singles made doubles, of shorts and of bytes made words, a whole vector of the elements loaded)
  for (const why of ['a ring of floats', 'a ring of shorts', 'a ring of bytes stepped back']) ok(whole(body(why)) && /v128\.bitselect/.test(body(why)), `${why}: an element is put in its lane by a mask and the vector stored`)
  for (const why of ['a ring stepped down', 'scattered stores', 'stores past the ends', 'a store in an arm']) ok(whole(body(why)), `${why}: stored as vectors`)
  ok(/i32\.gt_s\s*\(local\.get [^)]+\)\s*\(i32\.const 16\)/.test(body('taps from the sixteenth double')), 'taps that start sixteen in: a vector is stored only where the limit is past sixteen')
  ok(!whole(body('taps from the third word')), 'lanes that start two words in stand at no multiple of a vector: the store is as written')
  ok(!whole(body('a store behind the taps')), 'a store behind the taps is as written')
})

// ---- What a pass does in the loop's order, past its lanes ----
// (superword.js tailOf: test/serial-ends-population.js holds the rule against JavaScript)

const ENDS = `const a = new Float64Array(200), b = new Float64Array(200), k = new Int32Array(200), q = new Uint8Array(200), o = new Float64Array(200), bin = new Float64Array(16)
export let init = () => { for (let i = 0; i < 200; i++) { a[i] = ((i * 37) % 23 - 11) * 0.375; b[i] = ((i * 29) % 19 - 9) * 0.5; k[i] = (i * 41) % 16; q[i] = i * 57; o[i] = 0 } bin.fill(0) }
export let sum = () => { let r = 0; for (let i = 0; i < 200; i++) r = r * 1.0001 + o[i]; for (let i = 0; i < 16; i++) r = r * 1.5 + bin[i]; return r }`
const ENDING = {
  'a bin added to': ['for (let i = 0; i < n; i++) { const d = a[i] * a[i] + b[i] * b[i], w = 1 / (1 + d); bin[k[i]] += w * a[i] } return 0', /f64x2\.div/],
  'a scattered store': ['for (let i = 0; i < n; i++) o[(i * 5) & 127] = Math.sqrt(Math.abs(a[i])) * b[i] + 1; return 0', /f64x2\.sqrt/],
  'the last pass a test took': ['let l = -1; for (let i = 0; i < n; i++) { const d = Math.sqrt(a[i] * a[i] + b[i] * b[i]) + 1 / (1 + b[i] * b[i]); o[i] = d; if (d > 3) l = i } return l', /f64x2\.sqrt/],
  'the elements a test took': ['let m = 0; for (let i = 0; i < n; i++) { const d = Math.sqrt(a[i] * a[i] + b[i] * b[i]) / (1 + Math.abs(a[i])); if (d > 0.7) { o[m] = d; m++ } } return m', /f64x2\.sqrt/],
}
test('vectorize: a store at a place of its own, a bin or a count of what a test took leaves the pass its lanes', () => {
  for (const [name, [body, op]] of Object.entries(ENDING)) {
    const src = `${ENDS}\nexport let f = (n) => { ${body} }`, js = oracle(src)
    for (const optimize of levels(0, 2, 'speed')) {
      const m = run(src, { optimize })
      for (const n of [0, 1, 7, 64, 199, 200]) { js.init(); m.init(); is([m.f(n), m.sum()], [js.f(n), js.sum()], `${name}, ${n} passes at ${optimize}`) }
    }
    for (const optimize of ownedLevels(2)) ok(stripsOf(funcWat(wat(src, { optimize }), 'f')).some(strip => op.test(strip)), `${name}: the arithmetic in lanes`)
  }
})

test('vectorize: a pass that does nothing but under a test of its elements runs where the test holds alone', () => {
  const src = `${ENDS}\nexport let f = (n) => { let m = 0; for (let i = 0; i < n; i++) { if (q[i] === 7) { o[m] = i; m++ } } return m }`, js = oracle(src)
  for (const optimize of levels(0, 2, 'speed')) {
    const m = run(src, { optimize })
    for (const n of [0, 1, 15, 16, 17, 199, 200]) { js.init(); m.init(); is([m.f(n), m.sum()], [js.f(n), js.sum()], `${n} passes at ${optimize}`) }
  }
  for (const optimize of ownedLevels(2)) {
    const strips = stripsOf(funcWat(wat(src, { optimize }), 'f'))
    is(strips.length, 1, 'one strip')
    is([strips[0].match(/i8x16\.bitmask/g)?.length, formsOf(strips[0], /\(loop/g).length - 1, /i32\.load8_u/.test(strips[0])], [1, 1, false], 'sixteen passes asked at once, a round of one loop for each the test takes')
  }
})

test('vectorize: a place an arm steps is no counter: elements gathered into a view of the array they are read from', () => {
  // (the place, which steps where the test holds, once passed for one that moves with the passes: the stores of a strip
  // were taken to lie as far ahead of its reads as they do where the loop opens)
  const src = `${ENDS}
const pick = (n, z) => { let m = 0; for (let i = 0; i < n; i++) { const u = a[i], d = Math.sqrt(Math.abs(u * b[i])); if (d > 1) { z[m] = u; m++ } } return m }
export let f = (n, way) => way === 0 ? pick(n, o) : way === 1 ? pick(n, a) : way === 2 ? pick(n, a.subarray(1)) : pick(n, a.subarray(2))
export let at = (i) => a[i]`, js = oracle(src)
  for (const optimize of levels(0, 2, 'speed')) {
    const m = run(src, { optimize })
    for (const n of [1, 5, 60, 198]) for (const way of [0, 1, 2, 3]) {
      js.init(); m.init()
      is(m.f(n, way), js.f(n, way), `${n} passes, way ${way} at ${optimize}`)
      is(Array.from({ length: 200 }, (_, i) => m.at(i)), Array.from({ length: 200 }, (_, i) => js.at(i)), 'the array they came from')
    }
  }
})

test('vectorize: an element every pass stores and one reads back wait for the pass before', () => {
  // `one place`: a store that steps with no counter is no element of each pass's own: a strip that read it ahead of its
  // stores took the place's first value for every pass. `just ahead`: the lanes read back two elements at a time what
  // was stored one at a time, 13 times the loop's time on an Apple M4: priced, not refused (cost-model.js `chain`).
  const kernels = {
    'one place': ['let s = 0; for (let i = 0; i < n; i++) { s += k[3]; k[3] = i } return s'],
    'one place of two': ['let s = 0; for (let i = 0; i < n; i++) { const d = Math.sqrt(Math.abs(a[i] * b[i])); s += o[5]; o[5] = d; o[4] = s } return s'],
    'just ahead': ['for (let i = 0; i < n >> 2; i++) o[2 * i + 3] = o[2 * i] + a[i]; return 0', true],
    'far ahead': ['for (let i = 0; i < n >> 2; i++) o[2 * i + 63] = o[2 * i] + a[i]; return 0', false],
  }
  for (const [name, [body, stays]] of Object.entries(kernels)) {
    const src = `${ENDS}\nexport let f = (n) => { ${body} }`, js = oracle(src)
    for (const optimize of levels(0, 2, 'speed')) {
      const m = run(src, { optimize })
      for (const n of [0, 1, 7, 64, 199]) { js.init(); m.init(); isSum(m.f(n), js.f(n), optimize, `${name}, ${n} passes at ${optimize}`); is(m.sum(), js.sum(), `${name}: memory`) }
    }
    if (stays != null) for (const optimize of ownedLevels(2)) is(stripsOf(funcWat(wat(src, { optimize }), 'f')).length === 0, stays, `${name}: ${stays ? 'the loop as written' : 'lanes'}`)
  }
})
