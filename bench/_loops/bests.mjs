// The best of a row kept by a test, `if (x > m) m = x`: at the default level one accumulator in lanes waits for itself
// (the pseudo-maximum: 1 cycle on Zen, 4 on Intel's cores and an Apple M4), where the loop as written branches, and
// takes the branch some ln n times in a row of n in any order. By how the row is ordered, its length, its element and
// its spelling; over a parameter, whose reads may miss (the Number beside the local, optimize/vectorize/twins.js), and
// over a view a module binding holds.
const N = 1024
const over = (a, n, body = 'if (A[i] > m) m = A[i]', start = '-1e9') => `let m = ${start}; for (let i = 0; i < ${n}; i++) ${body.replaceAll('A[', a + '[')}; return m`
const kernels = {}
for (const n of [16, 64, 1024]) for (const [order, a] of [['any order', 'A'], ['rising', 'R'], ['falling', 'D']]) kernels[`Numbers, ${n}, ${order}`] = over(a, n)
Object.assign(kernels, {
  'Numbers, a sawtooth of seven': over('S', N), 'Numbers, the ternary': over('A', N, 'm = A[i] > m ? A[i] : m'), 'Numbers, Math.max': over('A', N, 'm = Math.max(m, A[i])'),
  'Numbers, from the first': 'return from(A, N)', 'Numbers, over a parameter': 'return most(A, N)', 'Numbers, both ends': 'let lo = 1e9, hi = -1e9; for (let i = 0; i < N; i++) { if (A[i] < lo) lo = A[i]; if (A[i] > hi) hi = A[i] } return hi - lo',
  'singles, any order': over('F', N), 'singles, rising': over('G', N), 'singles, 16': over('F', 16), 'singles, over a parameter': 'return mostf(F, N)',
  'words, any order': over('I', N), 'words, over a parameter': 'return mosti(I, N)', 'words, a view': over('V', N),
  'where the best is': 'return where(A, N)', 'a view copied': 'for (let i = 0; i < N; i++) W[i] = Q[i] * 0.5 + 1; return W[9]', 'a view in place': 'for (let i = 0; i < N; i++) Q[i] = Q[i] * 0.5 + 1; return Q[9]', 'a view added up': over('V', N, 'm += A[i]', '0'),
  'a sum over a parameter': 'return total(A, N)',
})
export default {
  pre: `const N = ${N}, A = new Float64Array(N), R = new Float64Array(N), D = new Float64Array(N), S = new Float64Array(N), F = new Float32Array(N), G = new Float32Array(N), I = new Int32Array(N)
let V = new Int32Array(2 * N).subarray(512, 512 + N), Q = new Float64Array(2 * N).subarray(512, 512 + N), W = new Float64Array(2 * N).subarray(8, 8 + N)
const most = (a, n) => { let m = -1e9; for (let i = 0; i < n; i++) if (a[i] > m) m = a[i]; return m }
const mostf = (a, n) => { let m = -1e9; for (let i = 0; i < n; i++) if (a[i] > m) m = a[i]; return m }
const mosti = (a, n) => { let m = -1e9; for (let i = 0; i < n; i++) if (a[i] > m) m = a[i]; return m }
const from = (a, n) => { let m = a[0]; for (let i = 1; i < n; i++) if (a[i] > m) m = a[i]; return m }
const total = (a, n) => { let s = a[0]; for (let i = 1; i < n; i++) s += a[i]; return s }
const where = (a, n) => { let m = a[0], k = 0; for (let i = 1; i < n; i++) if (a[i] > m) { m = a[i]; k = i } return k }
export let init = () => { let x = 12345; for (let i = 0; i < N; i++) { x = (x * 1103515245 + 12345) % 2147483648; A[i] = x / 1048576; R[i] = i * 0.5; D[i] = -i * 0.5; S[i] = i % 7 + i * 1e-6; F[i] = A[i]; G[i] = R[i]; I[i] = x >> 8; V[i] = I[i]; Q[i] = A[i] } }`,
  n: N, reps: 200, kernels,
}
