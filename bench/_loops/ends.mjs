// An array exchanged end for end in place, by length: lanes of it need a test that its two halves, one walked up
// and one down, touch at no byte (src/optimize/vectorize/alias.js), an entry's cost that a short array never pays
// back, and a round that turns the same few elements again reads in lanes what the last wrote one at a time. The
// flips turn a permutation's head as often as its first element says, 2 to 9 of 9. 4,096 elements a call.
const TYPES = { doubles: 'd', words: 'w', bytes: 'b' }
const kernels = {}
for (const [name, p] of Object.entries(TYPES)) {
  for (const [len, says] of [['A', 6], ['B', 9], ['C', 16], ['D', 33], ['E', 64], ['F', 256], ['N', 4096]])
    kernels[`${name}, ${says}`] = `const last = ${len} - 1
  for (let j = 0; j < N; j += ${len}) { for (let i = 0; i < ${len} >> 1; i++) { const t = ${p}[i]; ${p}[i] = ${p}[last - i]; ${p}[last - i] = t } }
  return ${p}[0] + ${p}[1] * 2`
  kernels[`${name}, flips`] = `let s = 0
  for (let j = 0; j < 512; j++) {
    const k = h[j]
    for (let i = 0; i < (k + 1) >> 1; i++) { const t = ${p}[i]; ${p}[i] = ${p}[k - i]; ${p}[k - i] = t }
    s += ${p}[0] * (j & 7)
  }
  return s`
}
export default {
  n: 4096, reps: 400,
  pre: `const N = 4096
let A = 0, B = 0, C = 0, D = 0, E = 0, F = 0
const d = new Float64Array(N), w = new Int32Array(N), b = new Uint8Array(N), h = new Int32Array(512)
export let init = () => {
  A = 6; B = 9; C = 16; D = 33; E = 64; F = 256
  for (let i = 0; i < N; i++) { d[i] = i; w[i] = i; b[i] = i }
  for (let i = 0; i < 512; i++) h[i] = 1 + (i * 37 % 101) % 8
}`,
  kernels,
}
