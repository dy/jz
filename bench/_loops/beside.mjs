// Loops that read an element beside a step of its index, over 4,096 bytes, words and doubles: the step before the
// read, after it, inside it, or the cursor's of a `for` that counts something else. The element is one and the same
// under each spelling, so each should reach the figure of the `for` at the head. The bound is read from an array: a
// number the compiler can call neither an integer nor within the arrays, as a parameter's is.
const walks = {
  'for: s += a[i]': 'for (let i = 0; i < n; i++) s += a[i]',
  's += a[i++]': 'let i = 0; while (i < n) s += a[i++]',
  'i++; s += a[i - 1]': 'let i = 0; while (i < n) { i++; s += a[i - 1] }',
  'i++; s += a[i]': 'let i = 0; while (i < n - 1) { i++; s += a[i] }',
  'y = b[i++]; s += a[i - 1] + y': 'let i = 0; while (i < n) { const y = b[i++]; s += a[i - 1] + y }',
  'i += 2; s += a[i - 2] + a[i - 1]': 'let i = 0; while (i < n) { i += 2; s += a[i - 2] + a[i - 1] }',
  'for: x = a[k++]; s += x': 'let k = 0; for (let i = 0; i < n; i++) { const x = a[k++]; s += x }',
  'for: k++; s += a[k - 1]': 'let k = 0; for (let i = 0; i < n; i++) { k++; s += a[k - 1] }',
  'x = a[i++]; if (x > 50) s += a[i - 1]': 'let i = 0; while (i < n) { const x = a[i++]; if (x > 50) s += a[i - 1] }',
  'i++; if (a[i - 1] !== 3) s++': 'let i = 0; while (i < n) { i++; if (a[i - 1] !== 3) s++ }',
  'do { i++; s += a[i - 1] } while (i < n)': 'let i = 0; do { i++; s += a[i - 1] } while (i < n)',
  'i--; s += a[i + 1]': 'let i = n - 1; while (i >= 0) { i--; s += a[i + 1] }',
  's = s * 31 + a[i++] | 0': 'let i = 0; while (i < n) s = s * 31 + a[i++] | 0',
  'c = a[i++]; s = s * 31 + c | 0': 'let i = 0; while (i < n) { const c = a[i++]; s = s * 31 + c | 0 }',
}
const names = Object.keys(walks), kernels = {}
for (const [type, p] of [['bytes', 'b'], ['words', 'w'], ['doubles', 'd']]) names.forEach((name, k) => { kernels[`${type}, ${name}`] = `return walk${k}(${p}, ${p}2, cfg[0])` })
export default {
  n: 4096, reps: 400,
  pre: `const N = 4096, b = new Uint8Array(N), b2 = new Uint8Array(N), w = new Int32Array(N), w2 = new Int32Array(N), d = new Float64Array(N), d2 = new Float64Array(N), cfg = new Float64Array(1)
export let init = () => { cfg[0] = N; for (let i = 0; i < N; i++) { b[i] = w[i] = d[i] = i * 7 % 101; b2[i] = w2[i] = d2[i] = i * 5 % 31 } }
${names.map((name, k) => `const walk${k} = (a, b, n) => { let s = 0; ${walks[name]}; return s }`).join('\n')}`,
  kernels,
}
