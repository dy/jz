// A population of loops over arrays that may be one array, each answering what Node answers at
// levels 0 to 3, size and speed, whichever arrays the loop is handed: two views of one buffer at
// any distance (the store of one round read by a later one, or not yet overwritten when an earlier
// one reads it), made by `subarray`, by the constructor over the buffer, or the same view twice;
// the 32 kernels of test/_vector-alias.js (copies, maps, stencils, prefix sums, reductions, those of an
// element in place, swaps, conditional stores, reversed and strided walks, a cursor, a wrap) over five element types, and
// five kernels over one array
// with the store a run-time distance from the load, a plain array among them. `off` and `n` arrive
// at run time, the trip count around a strip of lanes, and the function reads what the loop leaves
// in its locals.
import test from 'tst'
import { population, sampled } from './_population.js'
import { TYPES, KERN, VIEW, program } from './_vector-alias.js'

const CONFIGS = [0, 1, 2, 3, 'size', 'speed']

// one array, the store a run-time distance from the load
const ONE = {
  shift: 'for (let i = lo; i < hi; i++) a[i + off] = a[i] * 2 + 1; return 0',
  shiftAcc: 'for (let i = lo; i < hi; i++) a[i + off] = a[i] + a[i + off]; return 0',
  shiftSum: 'let s = 0; for (let i = lo; i < hi; i++) { s += a[i]; a[i + off] = s } return s',
  shiftRev: 'for (let i = hi - 1; i >= lo; i--) a[i + off] = a[i] + 1; return 0',
  shiftCond: 'for (let i = lo; i < hi; i++) if (a[i] > 0) a[i + off] = a[i] - 1; return 0',
}
const progOne = (make, seed, kern) => `
const N = 40
const mk = () => { ${make} }
const kern = (a, off, lo, hi) => { ${kern} }
const sum = (b) => { let h = 0; for (let i = 0; i < N; i++) h = (h * 31) % 1000003 + b[i] * (i + 1); return h }
export const f = (off, n) => {
  const w = mk()
  const r0 = kern(w, 1, 0, 3)
  const a = mk()
  const r = kern(a, off, off < 0 ? -off : 0, off > 0 ? n - off : n)
  return sum(a) + r * 7 + sum(w) + r0
}`

const OFFS = [-9, -8, -7, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 7, 8, 9], NS = [0, 1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17, 24]
const args = []
for (const off of OFFS) for (const n of NS) args.push([off, n])

const progs = []
for (const [t, [T, seed]] of Object.entries(TYPES)) {
  for (const [k, kern] of Object.entries(KERN)) for (const [v, view] of Object.entries(VIEW))
    // (words' products: README, Float results at `'speed'`, over 24 of them, the sum times 7)
    progs.push({ name: `${t} ${k} ${v}`, src: program(T, seed, kern, view), args, within: t === 'i32' && k === 'dot' ? 24 * 24 * 2 ** 10 * 7 : 0 })
  for (const [k, kern] of Object.entries(ONE))
    progs.push({ name: `${t} ${k} one`, src: progOne(`const b = new ${T}(N); for (let i = 0; i < N; i++) b[i] = ${seed}; return b`, seed, kern), args })
}
for (const [k, kern] of Object.entries(ONE))
  progs.push({ name: `arr ${k} one`, src: progOne(`const b = []; for (let i = 0; i < N; i++) b.push(i * 37 % 23 - 11 + i % 4 * 0.25); return b`, '', kern), args })

test(sampled(`vector alias population: ${progs.length} loops over two views of one buffer, ${args.length} offsets and counts, ${CONFIGS.length} configurations`), () =>
  population('vector alias', progs, { configs: CONFIGS, own: ['N', 'mk', 'kern', 'sum'] }))

// Loops over three arrays that may be one another: the same array under two names, a view one, two or three elements on, a view of
// the bytes at another width, a row of a table, a field of a record. A loop that is right where its arrays are apart is run in
// lanes, its loads carried, its stores kept back, its elements held in locals, and each of these claims that no other name
// reaches the memory in between. Every loop meets every way two of its arrays may be one, its element type (a plain array
// among them) and the way it gets them (parameters, names of the frame) in turn.
// `x` is read, `y` and `z` are written; `p` holds indices, `n` counts the rounds, `k` is an index within.
const LOOPS = {
  'a copy': 'for (let i = 0; i < n; i++) y[i] = x[i]',
  'a copy down': 'for (let i = n - 1; i >= 0; i--) y[i] = x[i]',
  'a shift up': 'for (let i = 0; i < n; i++) y[i + 1] = x[i]',
  'a shift down': 'for (let i = 0; i < n; i++) y[i] = x[i + 1]',
  'a reversal': 'for (let i = 0; i < n; i++) y[n - 1 - i] = x[i]',
  'a scale': 'for (let i = 0; i < n; i++) y[i] = x[i] * 2 + 1',
  'a sum into': 'for (let i = 0; i < n; i++) y[i] += x[i]',
  'a sum of the one behind': 'for (let i = 1; i < n; i++) y[i] += x[i - 1]',
  'a stencil': 'for (let i = 1; i < n; i++) y[i] = x[i - 1] + x[i] - x[i + 1]',
  'two outputs': 'for (let i = 0; i < n; i++) { y[i] = x[i] + 1; z[i] = x[i] * 2 }',
  'two outputs of two inputs': 'for (let i = 0; i < n; i++) { const a = x[i], b = z[i]; y[i] = a + b; z[i] = a - b }',
  'a running sum': 'for (let i = 0; i < n; i++) { s += x[i]; y[i] = s }',
  'a load at a literal': 'for (let i = 0; i < n; i++) y[i] = x[2] + i',
  'a load at a name': 'for (let i = 0; i < n; i++) y[i] = x[k] + 1',
  'a sum in memory': 'for (let i = 0; i < n; i++) y[0] += x[i]',
  'the last value in memory': 'for (let i = 0; i < n; i++) { y[1] = x[i]; s += x[1] }',
  'a state in memory': 'for (let i = 0; i < n; i++) { y[3] = y[3] - x[i]; z[i] = y[3] }',
  'a row of a table': 'for (let i = 1; i < n; i++) y[i] = Math.min(x[i - 1], x[i], y[i - 1]) + 1',
  'one pole': 'for (let i = 1; i < n; i++) y[i] = x[i] - y[i - 1]',
  'two poles': 'for (let i = 2; i < n; i++) y[i] = x[i] + x[i - 1] - y[i - 1] + y[i - 2]',
  'an exchange': 'for (let i = 0; i < n; i++) { const t = x[i]; x[i] = y[i]; y[i] = t }',
  'a store under a test': 'for (let i = 0; i < n; i++) if (x[i] > 3) y[i] = 0',
  'a clamp': 'for (let i = 0; i < n; i++) y[i] = x[i] > 3 ? 3 : x[i]',
  'a gather': 'for (let i = 0; i < n; i++) y[i] = x[p[i]]',
  'a scatter': 'for (let i = 0; i < n; i++) y[p[i]] = x[i]',
  'a histogram': 'for (let i = 0; i < n; i++) y[x[i] & 7]++',
  'a gather past a store': 'for (let i = 0; i < n; i++) { y[i] = 1; s += x[p[i]] }',
  'a product of matrices': 'for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { let a = 0; for (let q = 0; q < 3; q++) a += x[i * 3 + q] * z[q * 3 + j]; y[i * 3 + j] = a & 63 }',
  'a product summed in place': 'for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { y[i * 3 + j] = 0; for (let q = 0; q < 3; q++) y[i * 3 + j] += x[i * 3 + q] & 3 }',
  'taps': 'for (let i = 3; i < n; i++) { let a = 0; for (let q = 0; q < 4; q++) a += x[i - q] * z[q]; y[i] = a & 127 }',
  'a ring': 'let w = 0; for (let i = 0; i < n; i++) { y[w] = x[i]; w = (w + 1) & 7; s += y[w] }',
  'every other stored': 'for (let i = 0; i < n >> 1; i++) y[i * 2] = x[i]',
  'every other read': 'for (let i = 0; i < n >> 1; i++) y[i] = x[i * 2]',
  'an interleave': 'for (let i = 0; i < n >> 1; i++) { y[i * 2] = x[i]; y[i * 2 + 1] = z[i] }',
  'the largest in memory': 'for (let i = 0; i < n; i++) if (x[i] > y[0]) y[0] = x[i]',
  'a load past a store': 'for (let i = 0; i < n; i++) { s += x[i]; y[i] = 5; s += x[i] }',
  'a load ahead past a store': 'for (let i = 0; i < n; i++) { s += x[i + 1]; y[i] = 5; s += x[i + 1] }',
  'four by hand': 'for (let i = 0; i + 3 < n; i += 4) { y[i] = x[i] + 1; y[i + 1] = x[i + 1] + 1; y[i + 2] = x[i + 2] + 1; y[i + 3] = x[i + 3] + 1 }',
  'two by hand, crossed': 'for (let i = 0; i + 1 < n; i += 2) { y[i] = x[i + 1]; y[i + 1] = x[i] }',
  'a fill': 'for (let i = 0; i < n; i++) y[i] = x[1]',
  'two cursors': 'let i = 0, j = 0; while (i < n) { y[j++] = x[i++]; if (i & 1) y[j - 1] += x[i] }',
  'two cursors that meet': 'for (let i = 0, j = n - 1; i < j; i++, j--) { const t = x[i]; y[i] = x[j]; y[j] = t }',
  'a store read back': 'for (let i = 0; i < n; i++) { y[i] = x[i] + 1; s += y[i] * z[i] }',
  'a butterfly': 'for (let i = 0; i < 4; i++) { const a = x[i], b = x[i + 4]; y[i] = a + b; y[i + 4] = a - b; z[i] = y[i] }',
}
// What `x`, `y` and `z` are. (`V1` to `V3` start that many elements into `A`; `W` is its bytes at another width.)
const NAMES = {
  'apart': ['A', 'B', 'C'],
  'x is y': ['A', 'A', 'B'],
  'y is z': ['A', 'B', 'B'],
  'x is z': ['A', 'B', 'A'],
  'all one': ['A', 'A', 'A'],
  'y one on': ['A', 'V1', 'B'],
  'x one on': ['V1', 'A', 'B'],
  'y three on': ['A', 'V3', 'B'],
  'x two on': ['V2', 'A', 'B'],
  'y the bytes': ['A', 'W', 'B'],
  'x the bytes': ['W', 'A', 'B'],
  'y a row': ['A', 'R[0]', 'B'],
  'x a field': ['H.a', 'A', 'B'],
}
const KINDS = ['Float64Array', 'Float32Array', 'Int32Array', 'Uint8Array', 'Int16Array', 'plain']
const three = Object.entries(LOOPS).flatMap(([loop, body], l) => Object.entries(NAMES).map(([one, [x, y, z]], o) => {
  const seen = l * 5 + o, viewed = /V\d|W/.test(x + y), type = KINDS[seen % (viewed ? 5 : 6)], params = (l + o >> 1 & 1) === 0
  const made = type === 'plain' ? `const A = [], B = [], C = []\nfor (let i = 0; i < 32; i++) { A.push(i); B.push(i); C.push(i) }`
    : `const A = new ${type}(32), B = new ${type}(32), C = new ${type}(32)\nconst V1 = A.subarray(1), V2 = A.subarray(2), V3 = A.subarray(3), W = new ${type === 'Uint8Array' ? 'Int16Array' : 'Uint8Array'}(A.buffer)`
  return { name: `${loop} | ${one} | ${type}, ${params ? 'parameters' : 'names'}`, args: [[17, 4]], src: `${made}
const p = new Int32Array(32), R = [A, B], H = { a: A, b: B }
let s = 0
${params ? `const run = (x, y, z, n, k, d) => { if (d > 0) return run(x, y, z, n, k, d - 1); ${body}; return s }` : `const run = (n, k) => { const x = ${x}, y = ${y}, z = ${z}; ${body}; return s }`}
export let f = (n, k) => { for (let i = 0; i < 32; i++) { A[i] = (i * 7 + 3) & 15; B[i] = (i * 5 + 1) & 15; C[i] = (i * 3 + 2) & 15; p[i] = (i * 11 + 5) & 15 }
  s = 0; run(${params ? `${x}, ${y}, ${z}, n, k, 2` : 'n, k'}); let h = s; for (let i = 0; i < 32; i++) h = (h * 31 + A[i] * 7 + B[i] * 3 + C[i]) % 1000003; return h }` }
}))

test(sampled('a loop over arrays that may be one another'), () => population('three names', three, { configs: [0, 2, 'size', 'speed'], chunk: 1 }))
