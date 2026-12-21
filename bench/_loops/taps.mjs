// A filter's taps over a ring in the order of time: the newest sample at the cursor, the
// taps behind it, the ring's wrap between two runs (`for (j <= p) … r[p - j]`, then
// `r[p - j + m]`), or a remainder a tap (`r[(p - j + m) % m]`), as an FIR or an adaptive
// filter is written. The cursor steps once a sample under a round the block's length
// bounds, and the taps' loops read it as a bound, a start and an index. Beside the sum, the
// taps' update an adaptive filter makes over the same two runs or by a remainder each (an
// LMS filter as it is written), and the runs up from the cursor (the oldest sample first).
// The lengths are the run's (16 to 512).
// 4,096 samples a call.
const back = (r, h) => `const m = ${h}.length; let p = 0
  for (let i = 0; i < N; i++) {
    ${r}[p] = x[i]
    let s = 0
    for (let j = 0; j <= p; j++) s += ${h}[j] * ${r}[p - j]
    for (let j = p + 1; j < m; j++) s += ${h}[j] * ${r}[p - j + m]
    y[i] = s
    p = (p + 1) % m
  }
  return y[N - 1]`
const up = (r, h) => `const m = ${h}.length; let p = 0
  for (let i = 0; i < N; i++) {
    ${r}[p] = x[i]
    p = (p + 1) % m
    let s = 0
    for (let j = p; j < m; j++) s += ${h}[j - p] * ${r}[j]
    for (let j = 0; j < p; j++) s += ${h}[m - p + j] * ${r}[j]
    y[i] = s
  }
  return y[N - 1]`
const each = (r, h) => `const m = ${h}.length; let p = 0
  for (let i = 0; i < N; i++) {
    ${r}[p] = x[i]
    let s = 0
    for (let j = 0; j < m; j++) s += ${h}[j] * ${r}[(p - j + m) % m]
    y[i] = s
    p = (p + 1) % m
  }
  return y[N - 1]`
const adapt = (r, h) => `const m = ${h}.length; let p = 0
  for (let i = 0; i < N; i++) {
    ${r}[p] = x[i]
    let s = 0
    for (let j = 0; j <= p; j++) s += ${h}[j] * ${r}[p - j]
    for (let j = p + 1; j < m; j++) s += ${h}[j] * ${r}[p - j + m]
    const g = (x[i] * 0.5 - s) * 0.001
    for (let j = 0; j <= p; j++) ${h}[j] += g * ${r}[p - j]
    for (let j = p + 1; j < m; j++) ${h}[j] += g * ${r}[p - j + m]
    y[i] = s
    p = (p + 1) % m
  }
  return y[N - 1]`
const adaptEach = (r, h) => `const m = ${h}.length; let p = 0
  for (let i = 0; i < N; i++) {
    ${r}[p] = x[i]
    let s = 0
    for (let j = 0; j < m; j++) s += ${h}[j] * ${r}[(p - j + m) % m]
    const g = (x[i] * 0.5 - s) * 0.001
    for (let j = 0; j < m; j++) ${h}[j] += g * ${r}[(p - j + m) % m]
    y[i] = s
    p = (p + 1) % m
  }
  return y[N - 1]`
const SIZES = [16, 64, 512]
export default {
  n: 4096, reps: 200,
  pre: `const N = 4096
const x = new Float64Array(N), y = new Float64Array(N)
${SIZES.map(k => `let r${k} = new Float64Array(1), t${k} = new Float64Array(1), a${k} = new Float64Array(1)`).join('\n')}
export let init = () => {
  let none = 0
  for (let i = 0; i < N; i++) { x[i] = (i * 7 % 13) - 6; if (x[i] > 100) none++ }
  ${SIZES.map(k => `r${k} = new Float64Array(${k} + none); t${k} = new Float64Array(${k} + none); a${k} = new Float64Array(${k} + none); for (let j = 0; j < ${k}; j++) t${k}[j] = (j * 5 % 7) / 8`).join('\n  ')}
}`,
  kernels: {
    ...Object.fromEntries(SIZES.map(k => [`${k} taps in two runs back from the cursor`, back(`r${k}`, `t${k}`)])),
    ...Object.fromEntries(SIZES.map(k => [`${k} taps in two runs up from the cursor`, up(`r${k}`, `t${k}`)])),
    ...Object.fromEntries([16, 64].map(k => [`${k} taps by a remainder each`, each(`r${k}`, `t${k}`)])),
    ...Object.fromEntries([16, 64].map(k => [`${k} taps summed and adapted in two runs`, adapt(`r${k}`, `a${k}`)])),
    ...Object.fromEntries([16, 64].map(k => [`${k} taps summed and adapted by a remainder each`, adaptEach(`r${k}`, `a${k}`)])),
  },
}
