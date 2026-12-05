// A number made a word each pass (`x | 0`, a shift's operand) where its range is unknown to the compiler: a float
// read from memory joined to a counter, a sample scaled and truncated, a sample rounded. The first is the perf
// fuzzer's `mixed` seed 18 (scripts/perf-corpus.mjs), its parameter read from an array so the loop has no argument.
export default {
  n: 65536, reps: 100,
  pre: `const N = 65536
const P = new Float64Array(4), x = new Float64Array(N), out = new Int32Array(N)
export let init = () => { P[0] = 3; P[1] = 5; P[2] = 7; P[3] = 0.5; let s = 12345; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) >>> 0; x[i] = (s >>> 8) / 4096 - 2048 } }`,
  kernels: {
    'acc + ((i - p) | 0)': 'const p = P[2]; let acc = 0; for (let i = 0; i < N; i++) acc = acc + ((i - p) | 0); return acc',
    'acc + (((p + i) | 0) >>> (q & 7))': 'const p = P[1], q = P[0]; let acc = 0; for (let i = 0; i < N; i++) acc = acc + (((p + i) | 0) >>> (q & 7)); return acc',
    'out[i] = (x[i] * g) | 0': 'const g = P[3]; for (let i = 0; i < N; i++) out[i] = (x[i] * g) | 0; return out[N - 1]',
    'out[i] = (x[i] + 0.5) | 0': 'for (let i = 0; i < N; i++) out[i] = (x[i] + 0.5) | 0; return out[N - 1]',
    'h = (h * 31 + (x[i] | 0)) | 0': 'let h = 0; for (let i = 0; i < N; i++) h = (h * 31 + (x[i] | 0)) | 0; return h',
  },
}
