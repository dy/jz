// Loops whose pass is arithmetic of its own but for what it does in the loop's order, over 2,048 elements: a bin added
// to, a whole one and a weighted, an element stored at a computed place, the elements a test takes gathered to the front
// (one in three, one in fifty, a byte in 256), a recurrence the arithmetic feeds, its value stored or not, the last pass
// a test took, a store reading the one before it.
export default {
  n: 2048, reps: 200,
  pre: `const N = 2048, a = new Float64Array(N), b = new Float64Array(N), h = new Float64Array(256), c = new Int32Array(256), o = new Float64Array(N + 8), k = new Int32Array(N), u = new Uint8Array(N)
export let init = () => { let s = 12345; for (let i = 0; i < N; i++) { s = (Math.imul(s, 1103515245) + 12345) | 0; a[i] = ((s >>> 8) & 1023) / 128 - 4; s = (Math.imul(s, 1103515245) + 12345) | 0; b[i] = ((s >>> 8) & 1023) / 256 - 1; k[i] = (s >>> 9) & 255; u[i] = s >>> 13 } }`,
  kernels: Object.fromEntries(Object.entries({
    'a histogram of roots': 'for (let i = 0; i < n; i++) { const v = (Math.sqrt(Math.abs(a[i] * b[i])) * 40) | 0; c[v & 255]++ } return 0',
    'weighted bins': 'for (let i = 0; i < n; i++) { const d = a[i] * a[i] + b[i] * b[i], w = 1 / (1 + d); h[k[i]] += w * a[i] } return 0',
    'two bins a pass, inside a range': 'for (let i = 0; i < n; i++) { const x = a[i] * 20 + 100, w = 1 / (1 + b[i] * b[i]), j = Math.floor(x), f = x - j; if (j >= 0 && j < 255) { h[j] += w * (1 - f); h[j + 1] += w * f } } return 0',
    'a permuted store': 'for (let i = 0; i < n; i++) { o[(i * 5) & 1023] = Math.sqrt(Math.abs(a[i])) * b[i] + 1 } return 0',
    'gathered, one in three': 'let m = 0; for (let i = 0; i < n; i++) { const d = a[i] * a[i] + b[i] * b[i]; if (d > 9) { o[m] = d; m++ } } return m',
    'gathered, one in fifty': 'let m = 0; for (let i = 0; i < n; i++) { const d = a[i] * a[i] + b[i] * b[i]; if (d > 22) { o[m] = d; m++ } } return m',
    'gathered, a byte in 256': 'let m = 0; for (let i = 0; i < n; i++) { if (u[i] === 7) { o[m] = i; m++ } } return m',
    'a recurrence fed and stored': 'let y = 0; for (let i = 0; i < n; i++) { const x = Math.sin(a[i] * 0.5) * b[i]; y = y * 0.9 + x * 0.1; o[i] = y } return y',
    'a recurrence beside a store': 'let s = 1; for (let i = 0; i < n; i++) { const d = Math.sqrt(a[i] * a[i] + b[i] * b[i] + 1); s = s * 0.5 + d; o[i] = d * 2 } return s',
    'a recurrence through its array': 'for (let i = 1; i < n; i++) o[i] = o[i - 1] * 0.5 + a[i] * b[i]; return o[n - 1]',
    'an element ahead of the reads': 'for (let i = 0; i < 1000; i++) o[2 * i + 3] = o[2 * i] * 0.5 + 1; return o[n - 1]',
    'the last a test took': 'let l = -1; for (let i = 0; i < n; i++) { const d = a[i] * a[i] + b[i] * b[i]; o[i] = d; if (d > 9) l = i } return l',
  }).map(([name, body]) => [name, `const n = N; ${body}`])),
}
