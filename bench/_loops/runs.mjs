// Folds by the passes a run has: short runs, weighed with the ends of their strips and the passes those leave
// (optimize/vectorize/cost-model.js runCost), rows of three neighbours, a sum of integers from a fraction, elements an
// index gathers, and a double truncated to a word each pass.
const L = (T, body, start = 's = 0', out = 's') => `let t = 0; for (let r = 0; r < 512; r++) { const o = (r * 37) & 255; let ${start}; for (let i = 0; i < ${T}; i++) ${body}; t += ${out} } return t`
const near = (T) => `let t = 0; for (let r = 0; r < 512; r++) { const x = r * 0.37 % 16, y = r * 0.73 % 16, ix = Math.floor(x), iy = Math.floor(y); let m = Infinity
  for (let j = -1; j < ${T} - 1; j++) for (let i = -1; i <= 1; i++) {
    const cx = ix + i, cy = iy + j, k = ((cx & 15) * 16 + (cy & 15)) * 2, d = cx + A[k] - x, e = cy + A[k + 1] - y, q = d * d + e * e; if (q < m) m = q }
  t += m } return t`
const kernels = { 'near 3': near(3), 'near 4': near(4), 'near 8': near(8) }
for (const T of [9, 11, 16, 24, 40, 200]) Object.assign(kernels, {
  [`sum ${T}`]: L(T, 's += A[o + i]'),
  [`dot ${T}`]: L(T, 's += A[o + i] * B[i]'),
  [`words ${T}`]: L(T, 's += I[o + i]'),
  [`from a half ${T}`]: L(T, 's += I[o + i]', 's = 0.5'),
  [`singles ${T}`]: L(T, 's += F[o + i]'),
  [`gathered ${T}`]: L(T, 's += A[I[o + i]] * B[i]'),
  [`gathered singles ${T}`]: L(T, 's += F[I[o + i]] * 1.5'),
  [`by a byte ${T}`]: L(T, 's += A[U[o + i]]'),
  [`three apart ${T}`]: L(T, 's += A[o + i * 3] * B[i]'),
  [`greatest ${T}`]: L(T, 'if (A[o + i] > m) m = A[o + i]', 'm = -100', 'm'),
  [`least distance ${T}`]: L(T, '{ const d = A[o + i] - 1, e = B[o + i] + 2, q = d * d + e * e; if (q < m) m = q }', 'm = Infinity', 'm'),
  [`count ${T}`]: L(T, 'if (A[o + i] > 1) c++', 'c = 0', 'c'),
  [`truncated ${T}`]: L(T, 'h = (h + ((o * 0.5 - i) | 0)) | 0', 'h = 0', 'h'),
})
export default {
  pre: `const A = new Float64Array(1024), B = new Float64Array(1024), F = new Float32Array(1024), I = new Int32Array(1024), U = new Uint8Array(1024)
export let init = () => { for (let i = 0; i < 1024; i++) { A[i] = ((i * 7919) % 1009) / 126 - 4; B[i] = ((i * 6101) % 997) / 124 - 4; F[i] = A[i]; I[i] = (i * 389) & 1023; U[i] = i * 53 } }`,
  n: 512, reps: 40, kernels,
}
