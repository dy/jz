// Counted loops in the forms the canonical scaffold refuses, lifted through the one description
// of a loop (src/optimize/vectorize/scaffold.js describeLoop, stripScaffold) and the one
// legality: a test shifted by a constant (`i + 1 < n`), an inclusive test (`i <= n`), a loop
// counting down (`i >= 0`, `i > lo`), a lane local every pass writes, read after the loop, and
// two counters at 'speed'. Each lifts at the levels this leg owns and answers what Node
// answers, in its result and in the arrays it writes; the forms the scout's census found
// refused (`git show df1f0a143:.work/maps/loop-refused.md`) are named by their row. Beside them, a true dependence
// that no lift may take.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { compile, jz, jzWat, oracle, funcWat } from './util.js'
import { sample, sampled } from './_population.js'
import encodeWat from 'watr/compile'
import parseWat from 'watr/parse'
import { vectorizeLaneLocal } from '../src/optimize/vectorize/index.js'

const SIMD = /v128|[if](?:8x16|16x8|32x4|64x2)\./
// One program over three arrays of a type, its kernel `k` taking the bound from the array (the
// census's setting B: an integer the emitter knows, so the counter is a word).
const prog = (T, body, size = 64) => `const a = new ${T}(${size}), b = new ${T}(${size}), c = new ${T}(${size})
export let init = () => { for (let i = 0; i < ${size}; i++) { a[i] = (i * 37 % 23) - 11; b[i] = i % 7; c[i] = (i * 5 % 9) - 4 } }
export let k = () => { const n = a.length - 3; ${body} }
export let check = () => { let h = 0; for (let i = 0; i < ${size}; i++) h = (h * 31 + a[i] * 3 + b[i]) % 1000003; return h }`
const lifts = (name, src, at = levels(2, 3)) => {
  for (const optimize of at) {
    const at = typeof optimize === 'object' ? JSON.stringify(optimize) : optimize
    const m = jzWat(src, { optimize })
    ok(SIMD.test(funcWat(m.wat, 'k')), `${name}: lifted at ${at}`)
    const want = oracle(src), got = m.exports
    want.init(); got.init()
    is(got.k(), want.k(), `${name}: k at ${at}`)
    is(got.check(), want.check(), `${name}: memory at ${at}`)
  }
}
const stays = (name, src) => {
  for (const optimize of levels(2, 3)) {
    const m = jzWat(src, { optimize })
    ok(!SIMD.test(funcWat(m.wat, 'k')), `${name}: scalar at ${optimize}`)
    const want = oracle(src), got = m.exports
    want.init(); got.init()
    is(got.k(), want.k(), `${name}: k at ${optimize}`)
    is(got.check(), want.check(), `${name}: memory at ${optimize}`)
  }
}
const TYPES = ['Float64Array', 'Int32Array', 'Uint8Array']

test('loop forms: a test shifted by a constant (rows 1, 2)', () => {
  if (belowOpt(2)) return
  for (const T of TYPES) {
    lifts(`${T} i + 1 < n`, prog(T, 'for (let i = 0; i + 1 < n; i++) b[i] = a[i + 1] + a[i]; return 0'))
    lifts(`${T} stencil, i + 1 < n`, prog(T, 'for (let i = 1; i + 1 < n; i++) b[i] = a[i - 1] + a[i] * 2 + a[i + 1]; return 0'))
    lifts(`${T} in place, i + 2 < n`, prog(T, 'for (let i = 0; i + 2 < n; i++) a[i] = a[i + 2] - a[i]; return 0'))
  }
})

test('loop forms: an inclusive test (row 11a)', () => {
  if (belowOpt(2)) return
  for (const T of TYPES) {
    lifts(`${T} i <= n`, prog(T, 'for (let i = 0; i <= n; i++) b[i] = a[i] + 1; return 0'))
    lifts(`${T} in place, i <= n`, prog(T, 'for (let i = 0; i <= n; i++) a[i] = a[i + 1] * 2; return 0'))
  }
})

test('loop forms: a loop counting down (row 3)', () => {
  if (belowOpt(2)) return
  for (const T of TYPES) {
    lifts(`${T} i >= 0`, prog(T, 'for (let i = n - 1; i >= 0; i--) b[i] = a[i] + 1; return 0'))
    lifts(`${T} i > lo`, prog(T, 'for (let i = n; i > 5; i--) b[i] = a[i] + 3; return 0'))
    lifts(`${T} b[i] = a[i + 1] - a[i] down`, prog(T, 'for (let i = n - 1; i >= 0; i--) b[i] = a[i + 1] - a[i]; return 0'))
  }
  // a recurrence in place, the value read stored a strip or more before (two lanes of f64,
  // four of i32), and one a strip of four lanes would read before its store: scalar. (The doubles beside work of
  // their own: alone they wait for the store in lanes as they do in the loop, in the same time.)
  lifts('Float64Array a[i] = a[i + 2] / 2 + … down', prog('Float64Array', 'for (let i = n - 3; i >= 0; i--) a[i] = a[i + 2] * 0.5 + Math.sqrt(b[i] * b[i] + 1) / (c[i] * c[i] + 2); return 0'))
  lifts('Int32Array a[i] = a[i + 4] * 2 down', prog('Int32Array', 'for (let i = n - 5; i >= 0; i--) a[i] = a[i + 4] * 2; return 0'))
  stays('Int32Array a[i] = a[i + 2] * 2 down', prog('Int32Array', 'for (let i = n - 3; i >= 0; i--) a[i] = a[i + 2] * 2; return 0'))
  // (a float sum adds in lanes where the floats are relaxed: at 'speed', or by the option)
  lifts('Float64Array a sum down', prog('Float64Array', 'let s = 0; for (let i = n - 1; i >= 0; i--) s += a[i] * c[i]; return s'), levels({ level: 2, relaxedFloat: true }, 3))
  lifts('Int32Array a maximum down', prog('Int32Array', 'let m = -100; for (let i = n - 1; i >= 0; i--) m = a[i] > m ? a[i] : m; return m'))
})

test(sampled('loop forms: the strips of a loop counting down stop at its low end'), () => {
  if (belowOpt(2)) return
  // A strip runs while its lane base, the lowest iteration it holds, is at the low end or above
  // it: to a constant end the test is against a constant, the base's interval known in the strip.
  for (const optimize of levels(2, 3)) {
    const w = funcWat(compile(prog('Float64Array', 'for (let i = n - 1; i >= 0; i--) b[i] = a[i] + 1; return 0'), { optimize, wat: true }), 'k')
    ok(/\(br_if \$__simd_brk\d+\s+\(i32\.le_s \(local\.get \$[^\s)]+\) \(i32\.const -1\)\)/.test(w), `the lane base against the end, at ${optimize}`)
  }
  // One lane base per strip W below the last: a low end within W of -2^31 would wrap the next
  // base past it, a counter within W - 1 of it has no base.
  const MIN = -(2 ** 31)
  const src = (T, body) => `const a = new ${T}(48), b = new ${T}(48)
export let f = (hiIn, loIn) => {
  const hi = hiIn | 0, lo = loIn | 0
  for (let k = 0; k < 48; k++) { a[k] = (k * 37 % 23) - 11; b[k] = k % 7 }
  let s = 0
  ${body}
  let h = 0; for (let k = 0; k < 48; k++) h = (h * 31 + a[k] * 3 + b[k]) % 1000003
  return h + s
}`
  // (nearly all of this file's time is the row below at lo = -2^31, d = -1: hi wraps to 2^31 - 1,
  // and the loop runs 2^32 - 1 rounds, a trip count past the word's, in Node and in each build:
  // 54 and 8 CPU-s for the first program at level 2, 2026-11-18; under JZ_TEST_SAMPLE a sample of
  // the six programs runs)
  const progs = TYPES.flatMap(T => ['for (let i = hi; i > lo; i--) b[i - lo] = a[i - lo] * 2', 'for (let i = hi; i > lo; i--) b[i - lo] = a[i - lo + 1] - a[i - lo]'].map(body => [T, body]))
  for (const [T, body] of sample(progs, 'strips')) {
    const p = src(T, body), want = oracle(p)
    for (const optimize of levels(2, 3)) {
      const m = jzWat(p, { optimize })
      ok(SIMD.test(funcWat(m.wat, 'f')), `${T} ${body}: lifted at ${optimize}`)
      const got = m.exports
      for (const lo of [MIN, MIN + 1, MIN + 3, -2, 0]) for (const d of [-1, 0, 1, 2, 3, 4, 5, 15, 16, 17, 33])
        is(got.f(lo + d, lo), want.f(lo + d, lo), `${T} ${body}: ${lo + d} down to ${lo} at ${optimize}`)
    }
  }
})

test('loop forms: a reduction carried in its order, the work of each element in lanes', () => {
  if (belowOpt(2)) return
  // No relaxed floats: each pass's two lanes are taken out and carried in the loop's order, so
  // the sum or product is the loop's bit for bit (test/spellings.js: every dot spelling at 2).
  const exact = levels(2, { level: 'speed', relaxedFloat: false })
  const F = (body) => prog('Float64Array', body)
  lifts('dot', F('let s = 0; for (let i = 0; i < n; i++) s += a[i] * b[i]; return s'), exact)
  lifts('dot counting down', F('let s = 0; for (let i = n - 1; i >= 0; i--) s += a[i] * b[i]; return s'), exact)
  lifts('dot through an index temp', F('let s = 0; for (let i = 0; i < n; i++) { const j = i; s += a[j] * b[j] } return s'), exact)
  // (two sums of a load and a product apiece are left to the loop, whose time they take in lanes: cost-model.js isLighter)
  lifts('two sums of one value', F('let s = 0, t = 0; for (let i = 0; i < n; i++) { const v = (a[i] - c[i]) * b[i]; s += v * v; t += Math.abs(v) } return s - t'), exact)
  lifts('sum of absolute differences', F('let s = 0; for (let i = 0; i < n; i++) s += Math.abs(a[i] - b[i]); return s'), exact)
  lifts('sum of minima', F('let s = 0; for (let i = 0; i < n; i++) s += Math.min(a[i], b[i]); return s'), exact)
  lifts('product of sums', F('let p = 1; for (let i = 0; i < n; i++) p *= (a[i] + c[i]) * 0.125 + 1; return p'), exact)
  lifts('product of sums counting down', F('let p = 1; for (let i = n - 1; i >= 0; i--) p *= (a[i] + c[i]) * 0.125 + 1; return p'), exact)
  // an integer or f32 element widened to the f64 the sum carries
  for (const T of ['Int32Array', 'Int16Array', 'Float32Array'])
    lifts(`${T} dot into an f64`, prog(T, 'let s = 0; for (let i = 0; i < n; i++) s += a[i] * c[i]; return s'), exact)
  // a math call whose mirror runs both lanes through the scalar kernel's own operations, one
  // evaluation for two: the answer is that kernel's, jz's math runtime (Node's own Math need
  // not match it to the last bit, so the reference is the build with no optimization)
  for (const [name, body] of [
    ['sum of logs', 'let s = 0; for (let i = 0; i < n; i++) s += Math.log(c[i] + 5); return s'],
    ['sum of exps', 'let s = 0; for (let i = 0; i < n; i++) s += Math.exp(a[i] * 0.25); return s'],
    ['sines times an element', 'let s = 0; for (let i = 0; i < n; i++) s += Math.sin(a[i]) * b[i]; return s'],
    ['sum of powers', 'let s = 0; for (let i = 0; i < n; i++) s += Math.pow(c[i] + 5, 1.5); return s'],
  ]) {
    const src = F(body), want = jz(src, { optimize: false }).exports
    want.init()
    for (const optimize of exact) {
      const at = JSON.stringify(optimize)
      const m = jzWat(src, { optimize })
      ok(SIMD.test(funcWat(m.wat, 'k')), `${name}: lifted at ${at}`)
      const got = m.exports
      got.init()
      is(got.k(), want.k(), `${name}: k at ${at}`)
    }
  }
  // a plain sum has no work of an element to lift: the lanes would add a read of them and of the sum a pass to save a load
  for (const optimize of exact) {
    const src = F('let s = 0; for (let i = 0; i < n; i++) s += a[i]; return s')
    ok(!SIMD.test(funcWat(compile(src, { optimize, wat: true }), 'k')), `a plain sum stays scalar at ${JSON.stringify(optimize)}`)
  }
})

test('loop forms: a copy or a fill counting down moves its bytes at once', () => {
  if (belowOpt(2)) return
  // memory.copy is memmove, which a loop counting down is wherever its source does not start
  // inside its destination's window: the overlap test keeps the loop for that case
  // (arrays past the 512 bytes a move pays from, memcpy.js: at 3 their length is known where the loop is lifted)
  for (const T of TYPES) for (const [name, body] of [
    ['copy', 'for (let i = n - 1; i >= 0; i--) b[i] = a[i]; return 0'],
    ['copy to a low end past 0', 'for (let i = n; i > 3; i--) b[i] = a[i]; return 0'],
    ['fill', 'for (let i = n - 1; i >= 2; i--) b[i] = 0; return 0'],
    ['copy, the counter read after', 'let i = n - 1; while (i >= 0) { b[i] = a[i]; i-- } return i'],
  ]) {
    const src = prog(T, body, 600), want = oracle(src)
    for (const optimize of levels(2, 3)) {
      const m = jzWat(src, { optimize })
      ok(/memory\.(copy|fill)/.test(funcWat(m.wat, 'k')), `${T} ${name}: a bulk move at ${optimize}`)
      const got = m.exports
      want.init(); got.init()
      is(got.k(), want.k(), `${T} ${name}: k at ${optimize}`)
      is(got.check(), want.check(), `${T} ${name}: memory at ${optimize}`)
    }
  }
})

// An end one off a local (`i > lo`, `i + 1 < hi`: the strips' end, lo + 1 or hi - 1) is the loop's own exit only
// where that sum stays a word. The move is made under a test that it does (scaffold.js `fits`), and the loop as
// written runs where it does not.
test('loop forms: a copy or a fill to an end one off a local moves its bytes at once', () => {
  if (belowOpt(2)) return
  const kernel = (body) => `const a = new Float64Array(64), b = new Float64Array(64), c = new Uint8Array(64)
export let init = () => { for (let i = 0; i < 64; i++) { a[i] = (i * 37 % 23) - 11; b[i] = i % 7; c[i] = i * 5 % 9 } }
export let k = (hiIn, loIn) => { const hi = hiIn | 0, lo = loIn | 0; ${body} }
export let check = () => { let h = 0; for (let i = 0; i < 64; i++) h = (h * 31 + a[i] * 3 + b[i] + c[i] * 7) % 1000003; return h }`
  // copies, fills, and copies in place a move answers (a shift toward where the loop goes) and does not (one
  // against it: the windows meet, and the loop runs); the counter read after
  for (const body of [
    'let i = hi; for (; i > lo; i--) b[i] = a[i]; return i',
    'let i = hi; for (; i > lo; i--) b[i] = 0; return i',
    'let i = hi; for (; i > lo; i--) c[i] = 7; return i',
    'let i = hi; for (; i > lo; i--) a[i + 1] = a[i]; return i',
    'let i = hi; for (; i > lo; i--) a[i] = a[i + 1]; return i',
    'let i = 0; for (; i + 1 < hi; i++) b[i] = a[i]; return i',
    'let i = 0; for (; i + 1 < hi; i++) b[i] = 0; return i',
    'let i = 0; for (; i + 1 < hi; i++) a[i] = a[i + 1]; return i',
    'let i = 0; for (; i + 1 < hi; i++) a[i + 1] = a[i]; return i',
  ]) {
    const src = kernel(body), want = oracle(src)
    for (const optimize of levels(2, 3)) {
      const m = jzWat(src, { optimize }), got = m.exports
      ok(/memory\.(copy|fill)/.test(funcWat(m.wat, 'k')), `${body}: a bulk move at ${optimize}`)
      for (const [hi, lo] of [[40, 3], [40, 39], [40, 40], [40, 41], [5, -1], [62, 0], [0, 0], [2147483647, 2147483647], [3, 2147483647], [-2147483648, -2147483648], [40, -2147483648], [70, 3], [40, -5]]) {
        want.init(); got.init()
        is(got.k(hi, lo), want.k(hi, lo), `${body}: k(${hi}, ${lo}) at ${optimize}`)
        is(got.check(), want.check(), `${body}: memory after k(${hi}, ${lo}) at ${optimize}`)
      }
    }
  }
  // The test that the end fits, on the lift itself: a loop that reads no length (the emitter's own guard of the
  // arrays' ends holds a counter at the word's top out of the copy above). From `lo` at the word's top no pass
  // runs; a move to the end clamped there would take the element one below the arrays.
  compile('export const ready = () => 0')
  const at = (p) => `(i32.add (local.get $${p}) (i32.shl (local.get $i) (i32.const 3)))`
  {
    const source = `(module (memory (export "memory") 1)
      (func (export "f") (param $i i32) (param $lo i32) (param $d i32) (param $s i32) (result i32)
        (block $break (loop $loop
          (br_if $break (i32.eqz (i32.gt_s (local.get $i) (local.get $lo))))
          (f64.store ${at('d')} (f64.load ${at('s')}))
          (local.set $i (i32.sub (local.get $i) (i32.const 1))) (br $loop)))
        (local.get $i)))`
    const tree = parseWat(source)
    vectorizeLaneLocal(tree.find(n => n[0] === 'func'), {})
    ok(/memory\.(copy|fill)/.test(JSON.stringify(tree)), 'the loop is a bulk move')
    const build = (t) => new WebAssembly.Instance(new WebAssembly.Module(encodeWat(t))).exports
    const scalar = build(parseWat(source)), lifted = build(tree)
    const MAX = 2147483647
    for (const [i, lo] of [[20, 3], [20, 19], [20, 20], [20, 21], [0, -1], [MAX, MAX], [MAX, MAX - 1], [5, MAX], [-2147483648, -2147483648]]) {
      for (const e of [scalar, lifted]) new Float64Array(e.memory.buffer, 0, 1024).set(Float64Array.from({ length: 1024 }, (_, j) => j * 1.5 + 1))
      is(lifted.f(i, lo, 1024, 4096), scalar.f(i, lo, 1024, 4096), `the counter after f(${i}, ${lo})`)
      is(Array.from(new Float64Array(lifted.memory.buffer, 0, 1024)), Array.from(new Float64Array(scalar.memory.buffer, 0, 1024)), `memory after f(${i}, ${lo})`)
    }
  }
})

// A nest's inner loop whose bound moves each round (`i <= m - lag`) has the bound staged ahead of it, a
// preamble the strips clone first (`$__li0 = m - lag`): their end, set from the bound, is set after it
// (scaffold.js stripScaffold). Set ahead of it, it read the bound the round before left, and a round whose
// bound fell ran the strips past its end.
test('loop forms: the strips of a nest\'s inner loop end where the round\'s bound does', () => {
  if (belowOpt(2)) return
  const nest = (loop, body) => `const x = new Float64Array(64), y = new Float64Array(64)
export let init = () => { for (let i = 0; i < 64; i++) { x[i] = (i * 37 % 23) - 11; y[i] = 0 } }
export let k = (n) => { const m = n >> 0; let acc = 0
  for (let lag = 3; lag < 12; lag += 2) { let s = 0; ${loop} ${body}; acc = acc * 3 + s } return acc }
export let check = () => { let h = 0; for (let i = 0; i < 64; i++) h = (h * 31 + y[i] * 3) % 1000003; return h }`
  for (const loop of ['for (let i = 0; i <= m - lag; i++)', 'for (let i = 0; i + 1 < m - lag; i++)', 'for (let i = 50; i > m - lag; i--)'])
    for (const body of ['s += x[i] * x[i + 2]', 'y[i] = x[i] + lag']) {
      const src = nest(loop, body), want = oracle(src)
      for (const optimize of levels(2, 3, 'speed')) {
        const m = jzWat(src, { optimize }), got = m.exports
        ok(SIMD.test(funcWat(m.wat, 'k')), `${loop} ${body}: lifted at ${optimize}`)
        for (const n of [5, 13, 20, 40, 52]) {
          want.init(); got.init()
          is(got.k(n), want.k(n), `${loop} ${body}: k(${n}) at ${optimize}`)
          is(got.check(), want.check(), `${loop} ${body}: memory after k(${n}) at ${optimize}`)
        }
      }
    }
})

test('loop forms: a lane local every pass writes, read after the loop (row 6)', () => {
  if (belowOpt(2)) return
  lifts('t read after', prog('Float64Array', 'let t = 0; for (let i = 0; i < n; i++) { t = a[i] * 2; b[i] = t + 1 } return t'))
  lifts('t read after, counting down', prog('Float64Array', 'let t = 0; for (let i = n - 1; i >= 0; i--) { t = a[i] * 2; b[i] = t + 1 } return t'))
  lifts('t read after, i <= n', prog('Float64Array', 'let t = 0; for (let i = 0; i <= n; i++) { t = a[i] - 1; b[i] = t } return t + n'))
})

test('loop forms: two counters at speed (row 12)', () => {
  if (belowOpt(3)) return
  lifts('i++, k++', prog('Float64Array', 'let s = 0; for (let i = 0, k = 0; i < n; i++, k++) s += a[i] * c[k]; return s'), levels(3))
})

test('loop forms: a true dependence (row 7b)', () => {
  if (belowOpt(2)) return
  // iteration 0 stores b[0]; every later one reads the new b[0]: the first pass runs as written, and past it
  // no store meets the read
  // (an Int32Array's product is a double's, truncated: the cost declines it, wherever its factor is read)
  lifts(`Float64Array b[i] = a[i] * b[0]`, prog('Float64Array', 'for (let i = 0; i < n; i++) b[i] = a[i] * b[0]; return 0'))
  lifts(`Uint8Array b[i] = a[i] * b[0]`, prog('Uint8Array', 'for (let i = 0; i < n; i++) b[i] = a[i] * b[0]; return 0'))
  // each pass reads what the last one stored: no pass is apart from the one before
  for (const T of TYPES) stays(`${T} b[i + 1] = b[i] * 3 + a[i]`, prog(T, 'for (let i = 0; i < n; i++) b[i + 1] = b[i] * 3 + a[i]; return 0'))
})
