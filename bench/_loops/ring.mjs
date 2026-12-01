// A moving sum over a ring of 16 slots (a sum carried from pass to pass beside the cursor) under the spellings of
// the cursor's wrap, the ring kernel of test/spellings.js: 4,096 elements a call.
const ring = (step, at = 'p', head = '') => `let p = 0, s = 0; for (let i = 0; i < N; i++) { ${head}s += x[i] - ring[${at}]; ring[${at}] = x[i]; y[i] = s; ${step} } return y[N - 1]`
export default {
  n: 4096, reps: 1500,
  pre: `const M = 16, N = 4096
const ring = new Float64Array(M), x = new Float64Array(N), y = new Float64Array(N)
export let init = () => { for (let i = 0; i < N; i++) x[i] = (i * 7 % 13) - 6 }`,
  kernels: {
    'p = (p + 1) % M': ring('p = (p + 1) % M'),
    'p++; if (p === M) p = 0': ring('p++; if (p === M) p = 0'),
    'if (++p >= M) p -= M': ring('if (++p >= M) p -= M'),
    'p = p + 1 === M ? 0 : p + 1': ring('p = p + 1 === M ? 0 : p + 1'),
    'p = (p + 1) & (M - 1)': ring('p = (p + 1) & (M - 1)'),
    'const q = i % M': ring('', 'q', 'const q = i % M; '),
    'const q = p; p = (p + 1) % M': ring('', 'q', 'const q = p; p = (p + 1) % M; '),
  },
}
