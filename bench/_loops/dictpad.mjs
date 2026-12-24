// dict's kernel (bench/dict: a table of 16,384 slots emptied, 8,192 keys put in and looked up, sixty passes over
// one sequence of keys) behind a number of stores that shift its loops' places in the code and change nothing else:
// how far its time is the place's. The last column repeats the first: the noise of the run.
const PADS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 0]
const body = (k) => `let h = 0x811c9dc5 | 0
  ${Array.from({ length: k }, (_, i) => `p${i} = none + ${i * 3 + 1}`).join('; ')}
  for (let it = 0; it < N_ITERS; it++) {
    for (let i = 0; i < CAP; i++) keys[i] = EMPTY
    for (let i = 0; i < NKEYS; i++) insert(keys, vals, src[i], (src[i] + it) | 0)
    for (let i = 0; i < NKEYS; i++) { const v = lookup(keys, vals, src[(i * 7) & (NKEYS - 1)]); h = mix(h, v | 0) }
  }
  return h >>> 0`
export default {
  n: 60 * 16384, reps: 3,
  pre: `const CAP = 1 << 14, MASK = CAP - 1, NKEYS = CAP >> 1, EMPTY = -1, N_ITERS = 60
${Array.from({ length: 12 }, (_, i) => `export let p${i} = 0`).join('\n')}
let none = 0
const mix = (h, x) => Math.imul(h ^ (x | 0), 0x01000193)
const hash = (k) => (Math.imul(k, 0x9e3779b1) >>> 0) & MASK
const insert = (keys, vals, k, v) => {
  let h = hash(k)
  while (keys[h] !== EMPTY) {
    if (keys[h] === k) { vals[h] = v; return }
    h = (h + 1) & MASK
  }
  keys[h] = k
  vals[h] = v
}
const lookup = (keys, vals, k) => {
  let h = hash(k)
  while (keys[h] !== EMPTY) {
    if (keys[h] === k) return vals[h]
    h = (h + 1) & MASK
  }
  return -1
}
const keys = new Int32Array(CAP), vals = new Int32Array(CAP), src = new Int32Array(NKEYS)
export let init = () => {
  for (let i = 0; i < 8; i++) if (Math.sin(i) > 2) none++
  let s = 0x1234abcd | 0
  for (let i = 0; i < NKEYS; i++) { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; src[i] = (s >>> 0) & 0x7fffffff }
}`,
  kernels: Object.fromEntries(PADS.map((k, at) => [`${k} stores ahead${at === PADS.length - 1 ? ', again' : ''}`, body(k)])),
}
