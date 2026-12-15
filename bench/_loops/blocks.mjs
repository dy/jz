// DSP loops a block processor runs, each a function given a block of 100,000 samples and an output, called 24
// times a run by a driver that makes the input with a seeded generator. The block's length and the seed are read
// from an array, so neither is a constant the compiler could fold.
export default {
  n: 100000, reps: 3,
  pre: `const P = new Float64Array(2)
export let init = () => { P[0] = 100000; P[1] = 3 }
const magnitude = (x, o, n, b) => { const y = o; for (let i = 0; i + 1 < n; i += 2) y[i] = Math.sqrt(x[i] * x[i] + x[i + 1] * x[i + 1]); let acc = 0; for (let i = 0; i < n; i += 97) acc += y[i]; return acc }
const complexMul = (x, o, n, b) => { const y = o; for (let i = 0; i + 3 < n; i += 4) { const ar = x[i], ai = x[i + 1], br = x[i + 2], bi = x[i + 3]; y[i] = ar * br - ai * bi; y[i + 1] = ar * bi + ai * br } let acc = 0; for (let i = 0; i < n; i += 97) acc += y[i]; return acc }
const histo = (x, o, n, b) => { const h = new Int32Array(64); for (let i = 0; i < n; i++) h[((x[i] + 1) * 32) | 0]++; let m = 0; for (let k = 0; k < 64; k++) if (h[k] > m) m = h[k]; return m }
const reverse = (x, o, n, b) => { for (let i = 0, j = n - 1; i < j; i++, j--) { const t = x[i]; x[i] = x[j]; x[j] = t } let acc = 0; for (let i = 0; i < n; i += 97) acc += x[i] * i; return acc }
const modTemp = (x, o, n, b) => { const y = o; let ph = 0; const inc = 0.01234; for (let i = 0; i < n; i++) { y[i] = ph; const next = (ph + inc) % 1; ph = next } let acc = 0; for (let i = 0; i < n; i += 97) acc += y[i]; return acc }
const normalize = (x, o, n, b) => { let p = 0; for (let i = 0; i < n; i++) { const v = Math.abs(x[i]); if (v > p) p = v } const g = 1 / p; for (let i = 0; i < n; i++) x[i] *= g; let acc = 0; for (let i = 0; i < n; i += 97) acc += x[i]; return acc }
const autocorr = (x, o, n, b) => { const m = n >> 6; let acc = 0; for (let lag = 0; lag < 64; lag++) { let s = 0; for (let i = 0; i + lag < m; i++) s += x[i] * x[i + lag]; acc += s } return acc }
const gainRamp = (x, o, n, b) => { const y = o; let g = 0; const d = 1 / n; for (let i = 0; i < n; i++) { y[i] = x[i] * g; g += d } let acc = 0; for (let i = 0; i < n; i += 97) acc += y[i]; return acc }
const compressor = (x, o, n, b) => { const y = o; let e = 0; for (let i = 0; i < n; i++) { const v = Math.abs(x[i]); e += (v > e ? 0.1 : 0.001) * (v - e); const g = e > 0.25 ? Math.pow(e / 0.25, -0.75) : 1; y[i] = x[i] * g } let acc = 0; for (let i = 0; i < n; i += 97) acc += y[i]; return acc }
`,
  kernels: {
    magnitude: `const n = P[0], b = P[1]; const x = new Float64Array(n); { let s = 12345 + (b | 0); for (let i = 0; i < n; i++) { s = (Math.imul(s, 1664525) + 1013904223) | 0; x[i] = s / 2147483648 } } const o = new Float64Array(n); let t = 0; for (let r = 0; r < 24; r++) t += magnitude(x, o, n, b); return t`,
    complexMul: `const n = P[0], b = P[1]; const x = new Float64Array(n); { let s = 12345 + (b | 0); for (let i = 0; i < n; i++) { s = (Math.imul(s, 1664525) + 1013904223) | 0; x[i] = s / 2147483648 } } const o = new Float64Array(n); let t = 0; for (let r = 0; r < 24; r++) t += complexMul(x, o, n, b); return t`,
    histo: `const n = P[0], b = P[1]; const x = new Float64Array(n); { let s = 12345 + (b | 0); for (let i = 0; i < n; i++) { s = (Math.imul(s, 1664525) + 1013904223) | 0; x[i] = s / 2147483648 } } const o = new Float64Array(n); let t = 0; for (let r = 0; r < 24; r++) t += histo(x, o, n, b); return t`,
    reverse: `const n = P[0], b = P[1]; const x = new Float64Array(n); { let s = 12345 + (b | 0); for (let i = 0; i < n; i++) { s = (Math.imul(s, 1664525) + 1013904223) | 0; x[i] = s / 2147483648 } } const o = new Float64Array(n); let t = 0; for (let r = 0; r < 24; r++) t += reverse(x, o, n, b); return t`,
    modTemp: `const n = P[0], b = P[1]; const x = new Float64Array(n); { let s = 12345 + (b | 0); for (let i = 0; i < n; i++) { s = (Math.imul(s, 1664525) + 1013904223) | 0; x[i] = s / 2147483648 } } const o = new Float64Array(n); let t = 0; for (let r = 0; r < 24; r++) t += modTemp(x, o, n, b); return t`,
    normalize: `const n = P[0], b = P[1]; const x = new Float64Array(n); { let s = 12345 + (b | 0); for (let i = 0; i < n; i++) { s = (Math.imul(s, 1664525) + 1013904223) | 0; x[i] = s / 2147483648 } } const o = new Float64Array(n); let t = 0; for (let r = 0; r < 24; r++) t += normalize(x, o, n, b); return t`,
    autocorr: `const n = P[0], b = P[1]; const x = new Float64Array(n); { let s = 12345 + (b | 0); for (let i = 0; i < n; i++) { s = (Math.imul(s, 1664525) + 1013904223) | 0; x[i] = s / 2147483648 } } const o = new Float64Array(n); let t = 0; for (let r = 0; r < 24; r++) t += autocorr(x, o, n, b); return t`,
    gainRamp: `const n = P[0], b = P[1]; const x = new Float64Array(n); { let s = 12345 + (b | 0); for (let i = 0; i < n; i++) { s = (Math.imul(s, 1664525) + 1013904223) | 0; x[i] = s / 2147483648 } } const o = new Float64Array(n); let t = 0; for (let r = 0; r < 24; r++) t += gainRamp(x, o, n, b); return t`,
    compressor: `const n = P[0], b = P[1]; const x = new Float64Array(n); { let s = 12345 + (b | 0); for (let i = 0; i < n; i++) { s = (Math.imul(s, 1664525) + 1013904223) | 0; x[i] = s / 2147483648 } } const o = new Float64Array(n); let t = 0; for (let r = 0; r < 24; r++) t += compressor(x, o, n, b); return t`,
  },
}
