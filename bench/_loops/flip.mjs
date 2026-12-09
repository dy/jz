// A prefix of an array reversed in place (fannkuch's flip): the two cells of a swap at the counter and at a
// distance read where the loop runs, over a plain array and, beside it, over an Int32Array. 64 reversals a call,
// of 16 swaps each on average: 1,024 swaps.
const flips = (arr, swap) => `let s = 0; for (let r = 0; r < 64; r++) { const k = (r * 7) % 63 + 1, h = (k + 1) >> 1; for (let i = 0; i < h; i++) { ${swap(arr)} } s += ${arr}[0] } return s`
export default {
  n: 1024, reps: 4000,
  pre: `const N = 64
let a = [], t32 = new Int32Array(N)
export let init = () => { a = []; for (let i = 0; i < N; i++) { a.push((i * 37) % N); t32[i] = (i * 37) % N } }`,
  kernels: {
    'plain: a[i] and a[k - i]': flips('a', (x) => `const t = ${x}[i]; ${x}[i] = ${x}[k - i]; ${x}[k - i] = t`),
    'plain: const j = k - i': flips('a', (x) => `const j = k - i, t = ${x}[i]; ${x}[i] = ${x}[j]; ${x}[j] = t`),
    'Int32Array: a[i] and a[k - i]': flips('t32', (x) => `const t = ${x}[i]; ${x}[i] = ${x}[k - i]; ${x}[k - i] = t`),
  },
}
