// A round that waits for the one before through an array's element: a recurrence along the array (`a[i] = a[i - 1] * x +
// c[i]`, the cell kept in a scalar from its store to the next read: src/compile/loop-recurrence.js), and a polynomial
// evaluated into one element (`v[i] = v[i] * x + c[j]`, the element held in a register through the loop:
// src/optimize/keep-locations.js), over plain and typed arrays, in one statement and in several. 4,096 elements a call.
const kernels = {}
for (const [name, a, c] of [['arrays', 'o', 'g'], ['doubles', 'p', 'e']]) {
  kernels[`${name}, along`] = `${a}[0] = 0.5; for (let i = 1; i < N; i++) ${a}[i] = ${a}[i - 1] * X + ${c}[i]
  return ${a}[N - 1]`
  kernels[`${name}, along, its value named`] = `${a}[0] = 0.5; for (let i = 1; i < N; i++) { const y = ${a}[i - 1] * X + ${c}[i]; ${a}[i] = y }
  return ${a}[N - 1]`
  for (const [len, says] of [['B', 8], ['D', 64]]) kernels[`${name}, into one, ${says}`] = `for (let i = 0; i < N / ${len}; i++) { ${a}[i] = 0
    for (let j = 0; j < ${len}; j++) ${a}[i] = ${a}[i] * X + ${c}[j] }
  return ${a}[0] + ${a}[1] * 2`
}
export default {
  n: 4096, reps: 400,
  pre: `const N = 4096
let X = 0, B = 0, D = 0
const e = new Float64Array(N), p = new Float64Array(N), g = Array(N).fill(0), o = Array(N).fill(0)
export let init = () => { X = 0.5; B = 8; D = 64; for (let i = 0; i < N; i++) { e[i] = (i % 7) * 0.01; g[i] = e[i]; p[i] = 0; o[i] = 0 } }`,
  kernels,
}
