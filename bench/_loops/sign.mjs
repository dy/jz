// A residual stored as a word, its sign taken from its low bit: ALAC's adaptive Golomb decode
// (bench/decode-alac, dynDecomp: `mult = -(n & 1) | 1; pc[o++] = (n + 1 >> 1) * mult`). The sign is -1 or 1
// (optimize/int-range.js: an `or` with a word that may be negative is no lower than it), so the product stays
// inside a word and stores as a word multiply (optimize/int-narrow.js) where it was a float product and its
// conversion. Then the sign as a conditional, which the intervals bounded before.
export default {
  n: 65536, reps: 200,
  pre: `const N = 65536
const w = new Int32Array(N), out = new Int32Array(N)
export let init = () => { let s = 12345; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) >>> 0; w[i] = (s >>> 12) - 524288 } }`,
  kernels: {
    'out[i] = (n + 1 >> 1) * (-(n & 1) | 1)': 'for (let i = 0; i < N; i++) { const n = w[i]; out[i] = (n + 1 >> 1) * (-(n & 1) | 1) } return out[N - 1]',
    'out[i] = (n + 1 >> 1) * (n & 1 ? -1 : 1)': 'for (let i = 0; i < N; i++) { const n = w[i]; out[i] = (n + 1 >> 1) * (n & 1 ? -1 : 1) } return out[N - 1]',
  },
}
