// A sum kept in an array's element (`v[i] += a[j] * b[j]`, over `j`), the way a matrix is multiplied where no local
// holds the sum: in lanes the element is read before the strips and stored past them, behind a test that the rows
// are not of its array (src/optimize/vectorize/folds.js cellsOf). By row length, the test and the lanes' own sum an
// entry's cost, and beside a sum in a local. A plain array's element is held where one test ahead of the loop finds the
// index inside its length (src/compile/plan/element-runs.js), in either spelling. 4,096 elements a call.
const TYPES = { doubles: ['d', 'e', 'p'], singles: ['s', 't', 'q'], words: ['w', 'x', 'r'] }
const LENGTHS = [['A', 4], ['B', 8], ['C', 16], ['D', 64], ['E', 512]]
const kernels = {}
for (const [name, [a, b, v]] of Object.entries(TYPES)) for (const [len, says] of LENGTHS)
  kernels[`${name}, ${says}`] = `for (let i = 0; i < N / ${len}; i++) { ${v}[i] = 0; const at = i * ${len}
    for (let j = 0; j < ${len}; j++) ${v}[i] += ${a}[at + j] * ${b}[j] }
  return ${v}[0] + ${v}[1] * 2`
for (const [len, says] of LENGTHS) kernels[`arrays, ${says}`] = `for (let i = 0; i < N / ${len}; i++) { o[i] = 0; const at = i * ${len}
    for (let j = 0; j < ${len}; j++) o[i] = o[i] + f[at + j] * g[j] }
  return o[0] + o[1] * 2`
kernels['arrays, 64, stepped'] = `for (let i = 0; i < N / D; i++) { o[i] = 0; const at = i * D
    for (let j = 0; j < D; j++) o[i] += f[at + j] * g[j] }
  return o[0] + o[1] * 2`
for (const [len, says] of LENGTHS) kernels[`doubles in a local, ${says}`] = `for (let i = 0; i < N / ${len}; i++) { let s = 0; const at = i * ${len}
    for (let j = 0; j < ${len}; j++) s += d[at + j] * e[j]
    p[i] = s }
  return p[0] + p[1] * 2`
kernels['doubles, 64, the largest'] = `for (let i = 0; i < N / D; i++) { p[i] = 0; const at = i * D
    for (let j = 0; j < D; j++) if (d[at + j] > p[i]) p[i] = d[at + j] }
  return p[0] + p[1] * 2`
export default {
  n: 4096, reps: 400,
  pre: `const N = 4096
let A = 0, B = 0, C = 0, D = 0, E = 0
const d = new Float64Array(N), e = new Float64Array(N), p = new Float64Array(N), s = new Float32Array(N), t = new Float32Array(N), q = new Float32Array(N)
const w = new Int32Array(N), x = new Int32Array(N), r = new Int32Array(N)
const f = Array(N).fill(0), g = Array(N).fill(0), o = Array(N).fill(0)
export let init = () => {
  A = 4; B = 8; C = 16; D = 64; E = 512
  for (let i = 0; i < N; i++) { d[i] = i & 63; e[i] = 1 + (i & 3); s[i] = i & 31; t[i] = 1 + (i & 3); w[i] = i & 127; x[i] = 1 + (i & 3); f[i] = i & 63; g[i] = 1 + (i & 3); o[i] = 0 }
}`,
  kernels,
}
