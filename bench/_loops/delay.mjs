// A delay line of 441 samples (no value carried from pass to pass but the cursor) under the spellings of its
// cursor's wrap, and a table read by a stepped phase: 4,096 elements a call.
const delay = (step) => `let p = 0; for (let i = 0; i < N; i++) { y[i] = x[i] + 0.5 * buf[p]; buf[p] = x[i]; ${step} } return y[N - 1]`
export default {
  n: 4096, reps: 1500,
  pre: `const M = 441, N = 4096
const buf = new Float64Array(M), x = new Float64Array(N), y = new Float64Array(N), tab = new Float64Array(1024)
export let init = () => { for (let i = 0; i < N; i++) x[i] = (i * 7 % 13) - 6; for (let i = 0; i < 1024; i++) tab[i] = i * 0.25 }`,
  kernels: {
    'p = (p + 1) % M': delay('p = (p + 1) % M'),
    'p++; if (p >= M) p = 0': delay('p++; if (p >= M) p = 0'),
    'p++; if (p === M) p = 0': delay('p++; if (p === M) p = 0'),
    'if (++p >= M) p -= M': delay('if (++p >= M) p -= M'),
    'p = p + 1 === M ? 0 : p + 1': delay('p = p + 1 === M ? 0 : p + 1'),
    'p = p + 1 < M ? p + 1 : 0': delay('p = p + 1 < M ? p + 1 : 0'),
    'ph += 37; if (ph >= 1024) ph -= 1024': 'let ph = 0; for (let i = 0; i < N; i++) { y[i] = x[i] * tab[ph]; ph += 37; if (ph >= 1024) ph -= 1024 } return y[N - 1]',
    'if ((ph += 37) >= 1024) ph -= 1024': 'let ph = 0; for (let i = 0; i < N; i++) { y[i] = x[i] * tab[ph]; if ((ph += 37) >= 1024) ph -= 1024 } return y[N - 1]',
  },
}
