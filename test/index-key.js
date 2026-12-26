// A number key names an element only as an integer the i32 index holds
// exactly (emit/dispatch.js keyIndex). A fraction, NaN, ±Infinity, a value
// past 2^31 or a missing value names none: a typed array or a string reads
// undefined there and a typed store drops, like an index past the length,
// even where the loop proves the range (the key's own bit guards the access).
// The search of @audio/stretch-psola's peakNear, whose window starts at a
// fractional center, found every sample undefined under V8 and a truncated
// neighbour here. An integer-certain name may hold NaN (`Math.floor` of one),
// which names no element either (compile/emit/dispatch.js emitIndex).
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { agree, foldWords, funcWat, oracle, run, wat } from './util.js'

const src = `let t = new Float32Array(4); t[0] = 1; t[1] = 2; t[2] = 3; t[3] = 4
let b = [1, 2, 3, 4]
let at = (x, i) => x[i]
let put = (x, i, v) => { x[i] = v; return x[i] }
let peak = (data, center, radius) => { let s = 0, n = 0
  for (let i = Math.max(1, center - radius); i <= Math.min(data.length - 2, center + radius); i++) { let v = Math.abs(data[i]); if (v >= 0) { s += v; n++ } }
  return s * 100 + n }
export let reads = () => [t[1.5], typeof t[1.5], t[NaN], at(t, 1.5), at(t, 2), at(t, -0), at(t, NaN), at(t, Infinity), at(t, 2 ** 32 + 1),
  at(b, 1.5), at(b, 2), at(b, NaN), at(b, 2 ** 31), at('abc', 1.5), at('abc', 1)].map(String).join()
export let typedWrites = () => { let u = new Float64Array(4)
  return [put(u, 1.5, 9), put(u, NaN, 3), put(u, Infinity, 5), put(u, 2, 7), u.join()].map(String).join() }
export let arrayWrites = () => { let a = [1, 2, 3, 4]; a[1.5] = 9; a[NaN] = 8; return [a[1], a[0], a.length].join() }
export let window = (center) => peak(t, center, 1)
export let floored = (x) => { let i = Math.floor(x), j = i + 1; let u = new Float64Array(4); u[i] = 9; return [t[i], t[j], b[i], u.join()].map(String).join() }`
const calls = [['reads', []], ['typedWrites', []], ['arrayWrites', []], ['window', [1.5]], ['window', [2.5]], ['window', [2]],
  ['floored', [NaN]], ['floored', [1.5]], ['floored', [-0.5]], ['floored', [Infinity]], ['floored', [2 ** 40]]]

for (const optimize of levels(0, 2, 3, 'size'))
  test(`index key: a number that names no element reads undefined and stores nothing at ${optimize}`, () => {
    for (const [name, args] of calls) agree(src, name, args, { optimize }, `${name}(${args}) at ${optimize}`)
  })

// The key's int32 test truncates through i64: V8's arm64 code for the
// saturating i32 truncation rounds, converts, compares and branches out of
// line; the i64 one is a single instruction, and its low word converted back
// equals the key exactly when the key is an int32, as the i32 one's does.
test('index key: a key of unknown integrality tests its int32 through the i64 truncation', () => {
  if (belowOpt(2)) return
  const text = wat(`const t = new Float64Array(8); export let get = (i) => t[i]; export let put = (i, v) => { t[i] = v }`, { optimize: 2 })
  for (const name of ['get', 'put']) {
    const f = funcWat(text, name + '$exp') || funcWat(text, name)
    ok(/i64\.trunc_sat_f64_s/.test(f) && !/i32\.trunc_sat_f64_s/.test(f), `${name}: the i64 truncation, no saturating i32 one`)
  }
})

test('index key: signed integer offsets keep word arithmetic without wrapping into an element', () => {
  const src = `const a = new Float64Array([10, 20, 30, 40])
    export function plus(n) { const i = n | 0; return a[i + 1] }
    export function minus(n) { const i = n | 0; return a[i - 1] }
    export function product(n) { const i = n | 0; return a[i * 65536] }
    export function unsigned(n) { const i = n >>> 0; return a[i + 1] }
    export function rounded(n) { const i = n | 0; if (i === 2147483647) return a[(i * i + 1) - i * i]; return -1 }
    export function put(n, v) { const i = n | 0; a[i + 1] = v; return a[0] + a[1] * 10 + a[2] * 100 + a[3] * 1000 }`
  for (const optimize of levels(0, 2, 3, 'size')) {
    const host = oracle(src), actual = run(src, { optimize })
    for (const n of [0, 0, 1, 2, 3, -1, -2, 65536, -65536, 2147483647, -2147483648, 4294967295, 4294967296, NaN, Infinity]) {
      for (const name of ['plus', 'minus', 'product', 'unsigned', 'rounded']) is(actual[name](n), host[name](n), `${name}(${n}), ${optimize}`)
      is(actual.put(n, n & 255), host.put(n, n & 255), `put(${n}), ${optimize}`)
    }
    if (optimize >= 2 && !belowOpt(2)) {
      const text = foldWords(wat(src, { optimize })), f = funcWat(text, 'plus$exp') || funcWat(text, 'plus')
      ok(!/i64\.add|f64\.add|i32\.trunc_sat/.test(f), `plus: the input and offset stay in word arithmetic, ${optimize}`)
    }
  }
})

// A key that is a sum is the double it rounds to (ECMA-262 6.1.6.1.7): 2^-54 + 1 is 1, and
// 28.999999999999996 + 4 is 33, though neither first term is whole. The key was tested by its
// name alone (`a[x + 1]` by x), and those reads and stores missed the element.
test('index key: a sum or a product rounding makes whole names its element', () => {
  const src = ['Float64Array(64)', 'Int32Array(64)', 'Array(64).fill(0)'].map((make, i) => `const a${i} = new ${make}; for (let i = 0; i < 64; i++) a${i}[i] = i * 3 + 1
    export let read${i} = (x, k) => [a${i}[x + 1], a${i}[x + 4], a${i}[1 + x], a${i}[x - 1], a${i}[x + k], a${i}[k - x], a${i}[x * k], a${i}[x * 100 + 4]].map(String).join()
    export let walk${i} = (x, k) => { const at = new Float64Array(2); at[1] = x; const o = at[1]; let s = 0; for (let i = 0; i < 6; i++) s = s * 3 + (a${i}[o + i] ?? 1000) + (a${i}[i + x + k] ?? 500); return s }`).join('\n') + `
    export let store = (x, k) => { const t = new Float64Array(64); for (let i = 0; i < 6; i++) t[x + i] = i + 1; t[x * k] += 9; return t.join() }`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const m = run(src, { optimize })
    for (const name of Object.keys(js)) for (const x of [2 ** -54, -(2 ** -54), 0.29, 28.999999999999996, 2.9999999999999996, 4.000000000000001, 1.1, 3, 0, -0, 2.5, NaN, 1e300]) for (const k of [1, 4, 10])
      is(m[name](x, k), js[name](x, k), `${name}(${x}, ${k}) at ${optimize}`)
  }
})

// A key a guard bounds is no integer for it: a fraction passes `j >= 0 && j < n`, and NaN a guard
// that leaves (`if (j < 0 || j >= n) return`). Neither names an element, and a read of a plain
// array took the word ahead of its elements (1.36e-312 for undefined).
test('index key: a fraction or a NaN past a guard names no element', () => {
  const src = `const made = new Array(64).fill(0), typed = new Float64Array(64), list = [1, 2, 3, 4, 5, 6, 7, 8]
    for (let i = 0; i < 64; i++) { made[i] = i * 3 + 1; typed[i] = i * 3 + 1 }
    export let inside = (x) => { const j = x * 2; if (j >= 0 && j < 64) return [made[j], typed[j]].map(String).join(); return 'out' }
    export let literal = (x) => { if (x >= 0 && x < 8) return String(list[x]); return 'out' }
    export let nested = (x) => { if (x >= 0) { if (x < list.length) return String(list[x]) } return 'out' }
    export let leaves = (x) => { const j = Math.floor(x); if (j < 0 || j >= 64) return 'out'; return [made[j], typed[j]].map(String).join() }
    export let chosen = (x) => { const v = x < 0 || x >= 8 ? -5 : list[x]; return String(v) }
    export let stored = (x) => { const u = new Float64Array(8); if (!(x < 0 || x >= 8)) { u[x] = 9 } return u.join() }
    export let whole = (x) => { const j = Math.floor(x); if (j >= 0 && j < 64) return made[j] + typed[j]; return -1 }`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const m = run(src, { optimize })
    for (const name of Object.keys(js)) for (const x of [2.5, 0.5, 1.0000000000000002, 0.25, 1, 7, 7.999999999999999, 8, 70, -0.5, -0, NaN, Infinity]) is(m[name](x), js[name](x), `${name}(${x}) at ${optimize}`)
  }
})

// A name of another kind than Number converts before a key steps from it: `null + 1` is 1,
// `'3' - 1` is 2 and `true - 1` is 0, where the raw box is no integer and the access missed.
test('index key: a name a key steps from converts first where it may hold no Number', () => {
  const src = ['Int32Array', 'Float64Array', 'Array'].flatMap((ta, i) => [
    // a counter entered as a string or a boolean and stepped down: the store and the read of its first round
    `export let store${i} = (n) => { const a = new ${ta}(64); let r = n, k = 0; while (r !== 1) { a[r - 1] = 7; r--; if (++k > 3) break } let s = 0; for (let i = 0; i < 64; i++) s += a[i] * (i + 1); return [r, s] }`,
    `export let read${i} = (n) => { const a = new ${ta}(64); for (let i = 0; i < 64; i++) a[i] = i; let r = n, k = 0, s = 0; while (r !== 1) { s += a[r - 1] ?? -100; r--; if (++k > 3) break } return [r, s] }`,
    // a name that holds a number, or null, false or a string where a test failed
    `export let either${i} = (n) => { const a = new ${ta}(8); for (let i = 0; i < 8; i++) a[i] = i * 10; const r = n > 2 ? 3 : n < 0 ? '2' : n < 1 ? false : null; let s = 0; for (let i = 0; i < 2; i++) s += a[r + i] ?? -1; return s }`,
  ]).join('\n')
  const host = oracle(src)
  for (const optimize of levels(0, 2, 'size')) {
    const actual = run(src, { optimize })
    for (const name of Object.keys(host)) for (const v of ['3', '10', true, false, null, '2.5', '', 4, 2.5, -1, 0.5, undefined])
      is(JSON.stringify(actual[name](v)), JSON.stringify(host[name](v)), `${name}(${JSON.stringify(v)}), ${optimize}`)
  }
})

// A module array the program also gives a non-index numeric key (`t[1.5]`): a
// key of unknown integrality reads the element as an integer and the property
// otherwise. The summary types the binding an array that is always present,
// so the element arm reads the array alone, with no test of the other kinds.
test('index key: a module array read by an unknown number reads its element as an array', () => {
  const src = `export let table = []
    table[1.5] = 'half'; table[3] = 'three'; table[0] = 'zero'
    export function f(k) { return table[k * 1] }`
  for (const optimize of levels(0, 2, 'speed', 'size')) {
    const host = oracle(src), actual = run(src, { optimize })
    for (const k of [0, 1.5, 3, 2, -1, NaN, 4, '3']) is(actual.f(k), host.f(k), `f(${k}), ${optimize}`)
  }
  if (belowOpt(2)) return
  ok(!/__typed_idx/.test(funcWat(wat(src, { optimize: 2 }), 'f')), 'no arm for the other kinds')
})

// A choice between integral keys (`i + 1 < n ? i + 1 : 0`, a ring's next
// index) is an integral key: the read takes the element path, with no string
// key's arm, where the array may also hold a property under a number.
test('index key: a ring\'s next index reads the element as a counter does', () => {
  const src = `export function f(n, k) {
  const a = []
  for (let i = 0; i < n; i++) a.push(i * 3)
  a[k] = 7
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i + 1 < a.length ? i + 1 : 0]
  return s
}`
  const host = oracle(src)
  for (const optimize of levels(0, 2, 'speed')) {
    const actual = run(src, { optimize })
    for (const [n, k] of [[0, 0], [1, 0], [4, 2], [4, 6], [5, 1.5], [3, -1], [6, NaN]]) is(actual.f(n, k), host.f(n, k), `f(${n}, ${k}), ${optimize}`)
  }
  if (belowOpt(2)) return
  ok(!/__str_idx|__hash_get_local_hm/.test(funcWat(wat(src, { optimize: 'speed' }), 'f')), 'no string key arm')
})
