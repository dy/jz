// Sums and products taken in the loop's own order, two passes' work at a time and each lane carried in turn
// (src/optimize/vectorize/superword.js, what the default does with a sum of floats), over rows of 16, 256 and
// 4,096: a row's adds wait for one another either way, and what the lanes save shows where the next row starts
// while they come in. 4,096 elements a call.
const rows = (len, body, end = 's') => `let q = 0
  for (let at = 0; at < N; at += ${len}) {
    const to = at + ${len}
    let s = 1, t = 0, u = 0
    for (let i = at; i < to; i++) { ${body} }
    q += ${end}
  }
  return q`
const BODIES = {
  'a sum': 's += x[i]',
  'a sum of products': 's += x[i] * y[i]',
  'a sum of squares': 's += x[i] * x[i]',
  'a sum of distances': 's += Math.abs(x[i] - y[i])',
  'a product of sums': 's *= (x[i] + z[i]) * 0.01 + 1',
  'a sum of roots': 's += Math.sqrt(x[i])',
  'two sums of one load': 's += x[i] * y[i]; t += x[i] * z[i]',
  'three sums of three loads': 's += x[i] * y[i]; t += x[i] * z[i]; u += y[i] * z[i]',
  'a sum and its squares': 's += x[i]; t += x[i] * x[i]',
  'a complex product': 's += x[i] * y[i] - z[i] * w[i]; t += x[i] * w[i] + z[i] * y[i]',
  'a sum of floats': 's += f[i]',
  'a product of floats': 's += f[i] * g[i]',
}
const kernels = {}
for (const [name, body] of Object.entries(BODIES)) for (const [len, says] of [['A', 'rows of 16'], ['B', 'rows of 256'], ['N', 'one row']])
  kernels[`${name}, ${says}`] = rows(len, body, 's + t * 0.5 - u')
export default {
  n: 4096, reps: 400,
  pre: `const N = 4096
let A = 0, B = 0
const x = new Float64Array(N), y = new Float64Array(N), z = new Float64Array(N), w = new Float64Array(N), f = new Float32Array(N), g = new Float32Array(N)
export let init = () => {
  A = 16; B = 256
  for (let i = 0; i < N; i++) { x[i] = (i * 37 % 101) * 0.01 + 0.3; y[i] = (i * 11 % 97) * 0.02; z[i] = (i * 7 % 89) * 0.01; w[i] = (i * 3 % 31) * 0.1; f[i] = x[i]; g[i] = y[i] }
}`,
  kernels,
}
