// A value folded or clamped into a range and then read an element at (src/optimize/wrap-branches.js, an index's
// fold): a neighbourhood on a torus, a stencil held at a border, a table index held to its table, a walk held to
// its table; under data that leaves the range at the edges, never, and one read in four. 4,096 reads a call.
const taps = (fx, fy, w = 'W', h = 'H') => `let s = 0
  for (let p = 0; p < 128; p++) {
    const x = (p * 13) & 63, y = (p * 29) & 63
    let u = 0
    for (let k = 0; k < T; k++) {
      let xx = x + kx[k], yy = y + ky[k]
      ${fx}
      ${fy}
      u += kw[k] * a[yy * ${w} + xx]
    }
    s += u
  }
  return s`
const table = (src) => `let s = 0; for (let i = 0; i < N; i++) { let j = (${src}[i] * 255) | 0; if (j < 0) j = 0; else if (j > 255) j = 255; s += lut[j] } return s`
export default {
  n: 4096, reps: 1500,
  pre: `const W = 64, H = 64, T = 32, N = 4096
let GW = 0, GH = 0
const a = new Float64Array(W * H), kx = new Int32Array(T), ky = new Int32Array(T), kw = new Float64Array(T)
const v = new Float64Array(N), wild = new Float64Array(N), lut = new Float64Array(256)
export let init = () => {
  GW = 64; GH = 64
  for (let i = 0; i < W * H; i++) a[i] = (i * 7 % 13) * 0.25
  for (let k = 0; k < T; k++) { kx[k] = (k * 5 % 9) - 4; ky[k] = (k * 7 % 9) - 4; kw[k] = 1 / (k + 1) }
  let s = 12345
  for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; v[i] = ((s >>> 8) & 255) / 256; wild[i] = ((s >>> 8) & 1023) / 768 - 0.166 }
  for (let i = 0; i < 256; i++) lut[i] = i * 0.5
}`,
  kernels: {
    'a torus: xx += W below, xx -= W past': taps('if (xx < 0) xx = xx + W; else if (xx >= W) xx = xx - W', 'if (yy < 0) yy = yy + H; else if (yy >= H) yy = yy - H'),
    'a torus, its sizes the module\'s numbers': taps('if (xx < 0) xx = xx + GW; else if (xx >= GW) xx = xx - GW', 'if (yy < 0) yy = yy + GH; else if (yy >= GH) yy = yy - GH', 'GW', 'GH'),
    'a border: xx held at 0 and at W - 1': taps('if (xx < 0) xx = 0; else if (xx >= W) xx = W - 1', 'if (yy < 0) yy = 0; else if (yy >= H) yy = H - 1'),
    'a table index held to its table, every value inside': table('v'),
    'a table index held to its table, one in four outside': table('wild'),
    'a walk held to its table': `let x = 128, s = 0; for (let i = 0; i < N; i++) { x += (i * 37 & 63) - 31; if (x > 255) x = 255; if (x < 0) x = 0; s += lut[x] } return s`,
  },
}
