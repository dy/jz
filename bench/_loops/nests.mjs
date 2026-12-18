// Nests whose inner loop's bound moves with the outer counter, each a function given its arrays and their length,
// as a library's is. An autocorrelation at 64 lags over a window of 2,048 samples under the spellings of its window
// (`i < n - lag`, `i + lag < n`, a bound the round names, the lags counting down): over an array exactly as long as
// the window, and over the first 32nd of a block of 65,536 (`m = n >> 5`, whose hull, 2^26, no array has). A
// convolution's triangle (`j <= i`) and a causal sum (`j < i`) over a quarter of the window. The lengths are read
// from an array, numbers the compiler cannot call integers, as a parameter's are.
const fn = (name, args, top, inner, decl, read) => `const ${name} = (${args}) => { let acc = 0; for (${top}) { ${decl}let s = 0; for (let i = 0; ${inner}; i++) s += ${read}; acc += s * (lag + 1) } return acc }`
const up = 'let lag = 0; lag < 64; lag++', down = 'let lag = 63; lag >= 0; lag--'
const tight = (name, top, inner, decl = '') => fn(name, 'x, n', top, inner, decl, 'x[i] * x[i + lag]')
const block = (name, top, inner, decl = '') => fn(name, 'x, n', top, inner, `const m = n >> 5; ${decl}`, 'x[i] * x[i + lag]')
export default {
  n: 2048, reps: 200,
  pre: `const cfg = new Float64Array(2)
let a = new Float64Array(0), w = new Float64Array(0), b = new Float64Array(0), y = new Float64Array(0)
export let init = () => { cfg[0] = 65536; cfg[1] = 2048
  a = new Float64Array(cfg[0]); w = new Float64Array(cfg[1]); b = new Float64Array(cfg[1]); y = new Float64Array(cfg[1])
  for (let i = 0; i < a.length; i++) a[i] = (i * 7 % 13) - 6
  for (let i = 0; i < w.length; i++) { w[i] = (i * 7 % 13) - 6; b[i] = (i * 5 % 11) * 0.25 } }
${tight('tSub', up, 'i < n - lag')}
${tight('tOff', up, 'i + lag < n')}
${tight('tNamed', up, 'i < e', 'const e = n - lag; ')}
${tight('tDown', down, 'i < n - lag')}
${block('bSub', up, 'i < m - lag')}
${block('bOff', up, 'i + lag < m')}
${block('bNamed', up, 'i < e', 'const e = m - lag; ')}
${block('bLet', up, 'i < e', 'let e = m - lag; ')}
${block('bDown', down, 'i + lag < m')}
const conv = (x, h, o, n) => { const m = n >> 2; for (let i = 0; i < m; i++) { let s = 0; for (let j = 0; j <= i; j++) s += x[j] * h[i - j]; o[i] = s } return o[m - 1] }
const causal = (x, o, n) => { const m = n >> 2; for (let i = 0; i < m; i++) { let s = 0; for (let j = 0; j < i; j++) s += x[i - 1 - j]; o[i] = s } return o[m - 1] }`,
  kernels: {
    'tight: i < n - lag': 'return tSub(w, cfg[1])',
    'tight: i + lag < n': 'return tOff(w, cfg[1])',
    'tight: const e = n - lag; i < e': 'return tNamed(w, cfg[1])',
    'tight: lags down, i < n - lag': 'return tDown(w, cfg[1])',
    'block: i < m - lag': 'return bSub(a, cfg[0])',
    'block: i + lag < m': 'return bOff(a, cfg[0])',
    'block: const e = m - lag; i < e': 'return bNamed(a, cfg[0])',
    'block: let e = m - lag; i < e': 'return bLet(a, cfg[0])',
    'block: lags down, i + lag < m': 'return bDown(a, cfg[0])',
    'conv: j <= i': 'return conv(w, b, y, cfg[1])',
    'causal: j < i': 'return causal(w, y, cfg[1])',
  },
}
