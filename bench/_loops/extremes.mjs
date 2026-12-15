// The smaller and the larger of two elements chosen by a comparison (`a < b ? a : b`), over Float64Arrays 4,096
// long. A loop taken two elements at a time holds each choice as a lane select by the lanes' own order test; that
// choice is the pseudo-minimum or -maximum by definition (optimize/select-bits.js `pseudoLanes`): one minpd on
// x64 where the test and the select are four instructions. The last kernel is the range of three channels by
// Math.min and Math.max, whose NaN and signed-zero answers the comparisons do not ask: what a round pays for them.
// A choice with a zero arm (`a > b ? a - b : 0`) is the other arm under the mask, one `and`.
// The stores of Math.max, Math.min and Math.sqrt: a rectifier (`Math.max(x, 0)`, the pseudo-maximum's magnitude),
// a clip between two literals, the larger of two arrays' elements and a root of a magnitude, each stored into a
// float array with no canonical-NaN step (ir/sentinels.js uncanonIR).
// A limiter between two values read from memory, bounds the loop never writes (optimize/relaxed-extremes.js
// `boundsOf`: one pseudo-operator against each and the bound's mend), and a running peak, the maximum carried
// from round to round.
export default {
  n: 4096, reps: 400,
  pre: `const N = 4096
const x = new Float64Array(N), y = new Float64Array(N), w = new Float64Array(N), z = new Float64Array(N), B = new Float64Array(2)
export let init = () => {
  let s = 1
  B[0] = -0.25; B[1] = 0.25
  for (let i = 0; i < N; i++) { s = Math.imul(s, 1664525) + 1013904223 | 0; x[i] = s / 4294967296; y[i] = (s >> 7) / 16777216; w[i] = (s >> 3) / 268435456; z[i] = 0 }
}`,
  kernels: {
    'the smaller of two': 'for (let i = 0; i < N; i++) { const a = x[i], b = y[i]; z[i] = a < b ? a : b } return z[7]',
    'the larger of two, the test turned': 'for (let i = 0; i < N; i++) { const a = x[i], b = y[i]; z[i] = b < a ? a : b } return z[7]',
    'a value held between two others': 'for (let i = 0; i < N; i++) { const v = w[i], lo = x[i], hi = y[i]; const u = v < lo ? lo : v; z[i] = u > hi ? hi : u } return z[7]',
    'the range of three channels': 'for (let i = 0; i < N; i++) { const r = x[i], g = y[i], b = w[i]; const m = r < g ? r : g, M = r > g ? r : g; z[i] = (M > b ? M : b) - (m < b ? m : b) } return z[7]',
    'a difference where it is positive, else zero': 'for (let i = 0; i < N; i++) { const a = x[i], b = y[i]; z[i] = a > b ? a - b : 0 } return z[7]',
    'a rectifier, Math.max against zero': 'for (let i = 0; i < N; i++) z[i] = Math.max(x[i], 0); return z[7]',
    'a clip between two literals': 'for (let i = 0; i < N; i++) z[i] = Math.max(-0.25, Math.min(0.25, x[i])); return z[7]',
    'the larger of two by Math.max': 'for (let i = 0; i < N; i++) z[i] = Math.max(x[i], y[i]); return z[7]',
    'the root of a magnitude': 'for (let i = 0; i < N; i++) z[i] = Math.sqrt(Math.abs(x[i])); return z[7]',
    'the range of three channels by Math.min and Math.max': 'for (let i = 0; i < N; i++) { const r = x[i], g = y[i], b = w[i]; z[i] = Math.max(r, g, b) - Math.min(r, g, b) } return z[7]',
    'a limiter between two values': 'const lo = B[0], hi = B[1]; for (let i = 0; i < N; i++) z[i] = Math.min(Math.max(x[i], lo), hi); return z[7]',
    'a running peak': 'let m = 0; for (let i = 0; i < N; i++) m = Math.max(m, Math.abs(x[i])); return m',
  },
}
