// Loops that count down, over 4,096 elements, under the spellings of their start, their bound and their step: a map,
// a dot product and a copy. The start and the bound are read from an array (numbers the compiler cannot call
// integers, as a parameter's are); the loop counting up stands beside them for the figure a spelling should reach.
const map = (head, at = 'i') => `const n = cfg[0], k = cfg[1]; ${head} o[${at}] = a[${at}] * 0.5 + b[${at}]; return o[5]`
const dot = (head) => `const n = cfg[0], k = cfg[1]; let s = 0; ${head} s += a[i] * b[i]; return s`
const copy = (head) => `const n = cfg[0], k = cfg[1]; ${head} o[i] = a[i]; return o[5]`
export default {
  n: 4096, reps: 1500,
  pre: `const N = 4096
const a = new Float64Array(N), b = new Float64Array(N), o = new Float64Array(N), cfg = new Float64Array(2)
export let init = () => { cfg[0] = N; cfg[1] = 0; for (let i = 0; i < N; i++) { a[i] = (i * 7 % 13) - 6; b[i] = (i * 5 % 11) * 0.25 } }`,
  kernels: {
    'map: for (let i = k; i < n; i++)': map('for (let i = k; i < n; i++)'),
    'map: for (let i = n - 1; i >= 0; i--)': map('for (let i = n - 1; i >= 0; i--)'),
    'map: for (let i = n - 1; i >= k; i--)': map('for (let i = n - 1; i >= k; i--)'),
    'map: for (let i = n; i > k; i--) at i - 1': map('for (let i = n; i > k; i--)', 'i - 1'),
    'map: let i = n - 1; while (i >= k) { …; i-- }': `const n = cfg[0], k = cfg[1]; let i = n - 1; while (i >= k) { o[i] = a[i] * 0.5 + b[i]; i-- } return o[5]`,
    'map: let i = n; while (i-- > 0)': map('let i = n; while (i-- > 0)'),
    'map: let i = n; while (--i >= 0)': map('let i = n; while (--i >= 0)'),
    'map: let i = n; while (i--)': map('let i = n; while (i--)'),
    'map: let i = n; while (i-- > k)': map('let i = n; while (i-- > k)'),
    'dot: for (let i = k; i < n; i++)': dot('for (let i = k; i < n; i++)'),
    'dot: for (let i = n - 1; i >= k; i--)': dot('for (let i = n - 1; i >= k; i--)'),
    'dot: let i = n; while (i--)': dot('let i = n; while (i--)'),
    'copy: for (let i = k; i < n; i++)': copy('for (let i = k; i < n; i++)'),
    'copy: for (let i = n - 1; i >= k; i--)': copy('for (let i = n - 1; i >= k; i--)'),
    'copy: for (let i = n - 1; i > k - 1; i--)': `const n = cfg[0], k = cfg[1]; for (let i = n - 1; i > k - 1; i--) o[i] = a[i]; return o[5]`,
    'copy: let i = n; while (i--)': copy('let i = n; while (i--)'),
  },
}
