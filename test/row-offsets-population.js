// Loops over arrays at an offset only the run knows whole, and loops that store one element of a plain array a round,
// each answering what Node answers. The offset is a module's variable, a parameter, a field or an element, and among
// its values are a fraction, NaN, -0 and integers past 2^31, 2^32 and 2^53; beside it stand words that wrap. A copy
// of such a loop that its values prove whole tests its ends once ahead of itself (src/optimize/guards.js) and runs in
// lanes (src/optimize/driver.js liftCopies). A store stays in its array, grows it, or meets a hole or a value of
// another kind (src/compile/plan/element-runs.js).
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const CONFIGS = [2, 'speed']

const LOOPS = {
  'a sum': 'for (let j = 0; j < n; j++) s += x[at + j] * w[j]',
  'a read': 'for (let j = 0; j < n; j++) o[j] = x[at + j]',
  'a map': 'for (let j = 0; j < n; j++) o[j] = x[at + j] * 2 + 1',
  'a store': 'for (let j = 0; j < n; j++) o[at + j] = x[j] + 1',
  'two neighbours': 'for (let j = 0; j < n; j++) o[j] = x[at + j + 1] - x[at + j]',
  'counting back': 'for (let j = 0; j < n; j++) o[j] = x[at - j] + 1',
  'rows': 'for (let r = 0; r < 3; r++) for (let j = 0; j < n; j++) o[j] = o[j] + x[r * at + j]',
  'a cell a row': 'for (let r = 0; r < 3; r++) for (let j = 0; j < n; j++) o[r] = o[r] + x[r * at + j] * w[j]',
  'a sum that wraps': 'const k = p | 0; for (let j = 0; j < n; j++) o[j] = x[at + ((k + k) | 0) + j]',
  'a counter that wraps': 'const k = p | 0; for (let j = 0; j < n; j++) o[j] = x[at + ((j + k) | 0)] + 1',
  'a counter that wraps, summed': 'const k = p | 0; for (let j = 0; j < n; j++) s += x[at + ((j + k) | 0)] * w[j]',
  'a counter that wraps, brought back': 'const k = p | 0; for (let j = 0; j < n; j++) o[j] = x[((j + k) | 0) - 2147483647] + at',
  'a row that wraps': 'const k = p | 0; for (let r = 0; r < 3; r++) { const b = (r + k) | 0; for (let j = 0; j < n; j++) o[j] = o[j] + x[at + b + j] }',
  'a product that wraps': 'for (let j = 0; j < n; j++) o[j] = x[at + Math.imul(j, p)] + 1',
  'a shift in place': 'for (let j = 0; j < n; j++) x[at + j] = x[at + j + 1] + 0.5',
  'two loops in one': 'for (let j = 0; j < n; j++) { o[j] = x[at + j] + 1; s += w[j] }',
  'a last value': 'let y = 0; for (let j = 0; j < n; j++) { y = x[at + j] * 2; o[j] = y } s = y',
  'an extreme': 'for (let j = 0; j < n; j++) if (x[at + j] > s) s = x[at + j]',
}
const ARRAYS = { plain: 'Array(64).fill(0)', doubles: 'new Float64Array(64)', words: 'new Int32Array(64)' }
const OFFSETS = { module: 'at0 = a; const at = at0;', parameter: 'let at = a;', field: 'st.at = a; const at = st.at;', element: 'xs[1] = a; const at = xs[1];' }
const AT = [0, 5, 37, 61, -3, 0.5, NaN, -0, -(2 ** 31), 2 ** 32 + 1, 2 ** 53, Infinity], COUNTS = [0, 3, 10, 40], WORDS = [0, 1, 2 ** 30, -1]
const OFFSET_ARGS = AT.flatMap((a, i) => COUNTS.map((n, k) => [a, n, WORDS[(i + k) % 4]])).concat([[-(2 ** 31), 40, 2 ** 30], [0, 10, 2 ** 30], [2 ** 31, 3, 2 ** 30],
  // (inside the array as a sum, past it as the words it is made of)
  [5 - 2 ** 31, 10, 2 ** 31 - 1], [5 - 2 ** 31, 40, 2 ** 31 - 1], [20 - 2 ** 31, 10, 2 ** 31 - 8]])
const offsets = Object.entries(LOOPS).flatMap(([loop, body]) => Object.entries(ARRAYS).flatMap(([kind, make]) => Object.entries(OFFSETS).map(([where, set]) => ({
  name: `${loop}, ${kind}, ${where}`, sides: [loop, kind, where],
  // (a store past 2^31 elements throws a RangeError, README)
  args: kind === 'plain' && /\[at \+ j\] =/.test(body) ? OFFSET_ARGS.filter(([a]) => a !== 2 ** 31) : OFFSET_ARGS,
  src: `let at0 = 0; const st = { at: 0 }, xs = [0, 1], x = ${make}, w = ${make}, o = ${make}
export let f = (a, n, p) => { for (let i = 0; i < 64; i++) { x[i] = i * 3 + 1; w[i] = 2 + (i & 3); o[i] = 0 }
  ${set} let s = 0; ${body}
  let h = s; for (let i = 0; i < 64; i++) h = h * 0.5 + o[i] + x[i] * 0.25; return h + o.length }`,
}))))

const STORES = {
  'one value': 'for (let j = 0; j < n; j++) o[j] = 7',
  'a map': 'for (let j = 0; j < n; j++) o[j] = v[j] * 2',
  'at an offset': 'for (let j = 0; j < n; j++) o[at + j] = j',
  'counting down': 'for (let j = n; j > 0; j--) o[j - 1] = j + at',
  'from a start given': 'for (let j = at; j < n; j++) o[j] = j',
  'at a cursor': 'let k = 0; for (let j = 0; j < n; j++) { o[k] = j; k++ }',
  'of its own elements': 'for (let j = 0; j < n; j++) o[j] = o[j + at] + 1',
  'of texts': 'for (let j = 0; j < n; j++) o[j] = "x" + j',
  'of two kinds': 'for (let j = 0; j < n; j++) o[j] = j & 1 ? v[j] : "s"',
  'under a second name': 'const p = o; for (let j = 0; j < n; j++) { p[j] = o.length }',
  'to its length': 'for (let j = 0; j < o.length && j < n; j++) o[j] = o.length - j',
  'into two arrays': 'for (let j = 0; j < n; j++) { o[j] = j; v[j] = o[j] + 1 }',
  'by rows': 'for (let i = 0; i < 3; i++) for (let j = 0; j < n; j++) o[i * at + j] = i + j',
  'under a test': 'for (let j = 0; j < n; j++) if (v[j] > 4) o[j] = v[j]',
  'in a while': 'let j = 0; while (j < n) { o[j] = j * at; j++ }',
}
const MADE = { empty: '[]', short: '[1, 2, 3]', long: 'Array(12).fill(1)', 'of holes': 'Array(6)', 'of texts': '["a", "b", "c", "d"]' }
const HELD = {
  local: (m, b) => ['', `const o = ${m}; ${b}; return show(o) + show(v)`],
  parameter: (m, b) => [`const run = (o, v, n, at) => { ${b} }`, `const o = ${m}; run(o, v, n, at); return show(o) + show(v)`],
  module: (m, b) => [`let o = ${m}`, `o = ${m}; ${b}; return show(o) + show(v)`],
  field: (m, b) => [`const box = { o: ${m} }`, `box.o = ${m}; ${b.replace(/\bo\b/g, 'box.o')}; return show(box.o) + show(v)`],
}
const STORE_ARGS = [[3, 0], [4, 1], [12, 2], [15, 0], [15, 3], [0, 0], [5, -1], [6, 0.5], [2.5, 0]]
const stores = Object.entries(STORES).flatMap(([store, body]) => Object.entries(MADE).flatMap(([made, m]) => Object.entries(HELD).map(([held, of]) => {
  const [head, run] = of(m, body)
  return { name: `${store}, ${made}, ${held}`, sides: [store, made, held], args: STORE_ARGS,
    src: `const show = (a) => { let s = a.length + ':'; for (let i = 0; i < a.length; i++) s += String(a[i]) + ','; return s }
${head}
export let f = (n, at) => { const v = [5, 2, 8, 1, 9, 3, 7, 4, 6, 0, 11, 12, 13, 14, 15]; ${run} }` }
})))

const own = ['at0', 'st', 'xs', 'x', 'w', 'o', 'show', 'run', 'box']
test(sampled(`row offsets population: ${offsets.length} loops at an offset the run gives, by pairs of their sides`), () => population('row offsets', everyPair(offsets), { configs: CONFIGS, own, chunk: 6 }))
test(sampled(`row offsets population: ${stores.length} loops that store an element a round, by pairs of their sides`), () => population('stores a round', everyPair(stores), { configs: CONFIGS, own, chunk: 6 }))
