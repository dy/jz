// A sum taken again from a short array: a running sum over a ring refreshed once a lap (the ring's
// elements each stored a round at a time just before the sum reads them), the same sum of a table
// nothing writes, and a filter's taps over a ring a sample a round. The lengths are the run's
// (8 to 512), so each sum's trips are tested where it runs; the sum is written both ways
// (`s += v` and `s = s + v`), the ring is a typed array or an Array, and a lap's sum is the ring's
// or that of a table the lap never wrote; the taps are also words (an Int32Array, lanes of four),
// floats (a Float32Array, whose lanes are two floats in 8 bytes made doubles) and shorts (an
// Int16Array, four in 8 bytes made words).
// 4,096 rounds a call.
const add = (own, v) => own ? `s += ${v}` : `s = s + ${v}`
const lap = (r, own = true, from = r) => `const m = ${r}.length; let p = 0, s = 0
  for (let i = 0; i < N; i++) { s += x[i] - ${r}[p]; ${r}[p] = x[i]; p = (p + 1) % m; y[i] = s; if (p === 0) { s = 0; for (let j = 0; j < m; j++) ${add(own, `${from}[j]`)} } }
  return y[N - 1]`
const table = (r, own = true) => `const m = ${r}.length; let acc = 0
  for (let i = 0; i < N; i += m) { let s = 0; for (let j = 0; j < m; j++) ${add(own, `${r}[j]`)}; acc += s * x[i] }
  return acc`
const taps = (r, h) => `const m = ${r}.length; let p = 0
  for (let i = 0; i < N; i++) { ${r}[p] = x[i]; p = (p + 1) % m; let s = 0; for (let j = 0; j < m; j++) s += ${h}[j] * ${r}[j]; y[i] = s }
  return y[N - 1]`
const words = (r, h) => `const m = ${r}.length; let p = 0, acc = 0
  for (let i = 0; i < N; i++) { ${r}[p] = xi[i]; p = (p + 1) % m; let s = 0; for (let j = 0; j < m; j++) s = s + Math.imul(${h}[j], ${r}[j]) | 0; acc = acc ^ s }
  return acc`
const SIZES = [8, 16, 32, 64, 128, 512]
// (the narrower rings: a name's letter, the array, what the kernel calls its elements, its sum)
const NARROW = [['i', 'Int32Array', 'words', words], ['f', 'Float32Array', 'floats', taps], ['s', 'Int16Array', 'shorts', words]]
export default {
  n: 4096, reps: 400,
  pre: `const N = 4096
const x = new Float64Array(N), y = new Float64Array(N)
const xi = new Int32Array(N)
${NARROW.map(([c, A]) => `let r${c}16 = new ${A}(1), t${c}16 = new ${A}(1), r${c}64 = new ${A}(1), t${c}64 = new ${A}(1)`).join('\n')}
${SIZES.map(k => `let r${k} = new Float64Array(1), t${k} = new Float64Array(1)`).join('\n')}
let g16 = [0]
export let init = () => {
  let none = 0
  for (let i = 0; i < N; i++) { x[i] = (i * 7 % 13) - 6; xi[i] = (i * 7 % 13) - 6; if (x[i] > 100) none++ }
  ${NARROW.flatMap(([c, A]) => [16, 64].map(k => `r${c}${k} = new ${A}(${k} + none); t${c}${k} = new ${A}(${k} + none); for (let j = 0; j < ${k}; j++) t${c}${k}[j] = (j * 5 % 7) - 3`)).join('\n  ')}
  ${SIZES.map(k => `r${k} = new Float64Array(${k} + none); t${k} = new Float64Array(${k} + none); for (let j = 0; j < ${k}; j++) t${k}[j] = (j * 5 % 7) / 8`).join('\n  ')}
  g16 = new Array(16 + none).fill(0)
}`,
  kernels: {
    ...Object.fromEntries(SIZES.map(k => [`a ring of ${k}, its sum again once a lap`, lap(`r${k}`)])),
    ...Object.fromEntries([16, 64].map(k => [`a ring of ${k}, its sum again written out`, lap(`r${k}`, false)])),
    ...Object.fromEntries([16, 64].map(k => [`a ring of ${k}, a table's sum once a lap`, lap(`r${k}`, true, `t${k}`)])),
    'an Array ring of 16, its sum again once a lap': lap('g16'),
    'an Array ring of 16, its sum again written out': lap('g16', false),
    ...Object.fromEntries([16, 64].map(k => [`a table of ${k} summed, nothing writing it`, table(`t${k}`)])),
    ...Object.fromEntries([16, 64].map(k => [`a table of ${k} summed, written out`, table(`t${k}`, false)])),
    ...Object.fromEntries([16, 64].map(k => [`${k} taps over a ring a sample a round`, taps(`r${k}`, `t${k}`)])),
    ...Object.fromEntries(NARROW.flatMap(([c, , what, sum]) => [16, 64].map(k => [`${k} taps of ${what} over a ring a sample a round`, sum(`r${c}${k}`, `t${c}${k}`)]))),
  },
}
