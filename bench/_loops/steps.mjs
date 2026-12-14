// A recurrence with a rarely taken conditional update (src/optimize/wrap-branches.js, a test the loop's own steps
// decide): an oscillator's phase under the spellings of its wrap (the one-armed `if`, the ternary; the phase read
// in the next statement and stored before its step), a counter's reset, a triangle, a bounce, two phases in one
// loop; and beside them the controls, whose tests are the data's and keep their selects: a clamp of what the data
// adds, a least of the data, a checksum's bit, an LCG's sign, and a counter put through two rounds of a mixer (a
// coin: as branches these ran six to nine times the selects' time on an Apple M4 Max). One round, a product's bit
// or its low bits, is a rotation's coding and a branch. 4,096 passes a call.
export default {
  n: 4096, reps: 1500,
  pre: `const N = 4096
const y = new Float64Array(N), d = new Float64Array(N), q = new Int32Array(N)
let base = 0
export let init = () => { for (let i = 0; i < N; i++) { d[i] = ((i * 7) % 13) - 6; q[i] = (i * 40503) % 977 - 400 } }`,
  kernels: {
    'ph += k; if (ph >= 1) ph -= 1; s += ph': 'let ph = 0, s = 0; for (let i = 0; i < N; i++) { ph += 0.0137; if (ph >= 1) ph -= 1; s += ph } return s',
    'ph = ph + k >= 1 ? ph + k - 1 : ph + k': 'let ph = 0, s = 0; for (let i = 0; i < N; i++) { ph = ph + 0.0137 >= 1 ? ph + 0.0137 - 1 : ph + 0.0137; s += ph } return s',
    'y[i] = ph; ph += k; if (ph >= 1) ph -= 1': 'let ph = 0; for (let i = 0; i < N; i++) { y[i] = ph; ph += 0.0137; if (ph >= 1) ph -= 1 } return y[N - 1]',
    'c++; if (c === 100) c = 0; s += c': 'let c = 0, s = 0; for (let i = 0; i < N; i++) { c++; if (c === 100) c = 0; s += c } return s',
    'triangle: x += d; if (x > 1) d = -d; else if …': 'let x = 0, dx = 0.0137, s = 0; for (let i = 0; i < N; i++) { x += dx; if (x > 1) dx = -dx; else if (x < -1) dx = -dx; s += x } return s',
    'bounce: x += vx * 0.01; if (x > 1 || x < 0) …': 'let x = 0.1, z = 0.2, vx = 0.3, vz = 0.7, s = 0; for (let i = 0; i < N; i++) { x += vx * 0.01; z += vz * 0.01; if (x > 1 || x < 0) vx = -vx; if (z > 1 || z < 0) vz = -vz; s += x + z } return s',
    'two phases': 'let p = 0, r = 0.5, s = 0; for (let i = 0; i < N; i++) { p += 0.0137; if (p >= 1) p -= 1; r += 0.0071; if (r >= 1) r -= 1; s += p * r } return s',
    'control: x += d[i]; if (x > 20) x = 20': 'let x = 0, s = 0; for (let i = 0; i < N; i++) { x += d[i]; if (x > 20) x = 20; s += x } return s',
    'control: if (q[i] < m) m = q[i]': 'let m = 1 << 30, s = 0; for (let i = 0; i < N; i++) { const v = q[i]; if (v < m) m = v; s += m & 255 } return s',
    'control: c = c & 1 ? (c >>> 1) ^ P : c >>> 1': 'let c = 12345, s = 0; for (let i = 0; i < N; i++) { c = c & 1 ? (c >>> 1) ^ 0xEDB88320 : c >>> 1; s += c & 255 } return s',
    'control: an LCG\'s sign flips x': 'let seed = 7, x = 0.5, s = 0; for (let i = 0; i < N; i++) { seed = (seed * 1103515245 + 12345) | 0; if (seed < 0) x = -x; s += x } return s',
    'a product\'s bit flips x': 'const b = base; base = (base + N) | 0; let x = 0.5, s = 0; for (let i = 0; i < N; i++) { if (Math.imul(i + b, 0x9E3779B1) >>> 30 & 1) x = -x; s += x } return s',
    'x += (i * 37 & 63) - 31, held at 20 and -20': 'let x = 0, s = 0; for (let i = 0; i < N; i++) { x += ((i * 37) & 63) - 31; if (x > 20) x = 20; if (x < -20) x = -20; s += x } return s',
    'control: a mixed counter flips x': 'const b = base; base = (base + N) | 0; let x = 0.5, s = 0; for (let i = 0; i < N; i++) { const t = Math.imul(i + b, 0x9E3779B1), h = Math.imul(t ^ t >>> 15, 0x2c1b3c6d); if (h < 0) x = -x; s += x } return s',
    'control: a mixed counter counts': 'const b = base; base = (base + N) | 0; let c = 0; for (let i = 0; i < N; i++) { const t = Math.imul(i + b, 0x9E3779B1), h = Math.imul(t ^ t >>> 15, 0x2c1b3c6d); if (h < 0) c++ } return c',
    'control: a mixed counter chooses a value': 'const b = base; base = (base + N) | 0; let s = 0; for (let i = 0; i < N; i++) { const t = Math.imul(i + b, 0x9E3779B1), h = Math.imul(t ^ t >>> 15, 0x2c1b3c6d); s += h < 0 ? 0.5 : 1.25 } return s',
  },
}
