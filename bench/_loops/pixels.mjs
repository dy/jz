// Pictures a pixel at a time, a pass long enough to be a program of its own: orbits that end on their own round
// (one test, two, a step that divides), a field summed over a few centres, a call in the arm most pixels take, the
// nearest of four spheres, tiles whose arms pick a distance, a spiral's number with a table read behind its bounds,
// a box filter's four channels, a layer of byte weights. What a strip's width is worth is told apart here: lanes
// that wait for the longest of their orbits, arms one lane in eight takes, more values than sixteen registers hold.
const W = 96, H = 32
const each = (body, head = '') => `for (let py = 0; py < ${H}; py++) { const y = py * 0.0625 - 1; for (let px = 0; px < ${W}; px++) { const x = px * 0.03125 - 2; ${body} } }`
const orbit = (update, test, max = 64) => `let u = 0, v = 0, i = 0; while (i < ${max}) { ${update} if (${test}) break; i++ } o[py * ${W} + px] = i`
export default {
  n: W * H, reps: 20,
  pre: `const o = new Uint32Array(${W * H}), t = new Uint8Array(4096), rgb = new Uint8Array(${W * H * 4}), out = new Uint8Array(${W * H * 4})
const f = new Float64Array(${W * H}), c = new Float64Array(8), wt = new Int8Array(27), im = new Int8Array(${3 * W * H})
export let init = () => {
  for (let i = 0; i < t.length; i++) t[i] = i * 7 % 5 === 0 ? 1 : 0
  for (let i = 0; i < rgb.length; i++) rgb[i] = i * 37 % 251
  for (let i = 0; i < c.length; i++) c[i] = (i * 5 % 8) * 0.25 - 1
  for (let i = 0; i < wt.length; i++) wt[i] = (i * 11 % 19) - 9
  for (let i = 0; i < im.length; i++) im[i] = (i * 13 % 201) - 100 }`,
  kernels: {
    'orbit: z² + c': each(orbit('const a = u * u, b = v * v; v = 2 * u * v + y; u = a - b + x;', 'a + b > 4')),
    'orbit: z² + k': each(`let u = x, v = y, i = 0; while (i < 64) { const a = u * u, b = v * v; if (a + b > 4) break; v = 2 * u * v + 0.27; u = a - b - 0.8; i++ } o[py * ${W} + px] = i`),
    'orbit: |z|² + c, coloured': each(`let u = 0, v = 0, i = 0; while (i < 64) { const a = u * u - v * v + x; v = 2 * Math.abs(u * v) + y; u = a; if (u * u + v * v > 256) break; i++ } let g = 0; if (i < 64) g = Math.sqrt((i + 1 - Math.log2(0.5 * Math.log(u * u + v * v))) / 64) * 255 | 0; o[py * ${W} + px] = 255 << 24 | g << 16 | g << 8 | g`),
    'orbit: z - (z³ - 1) / 3z²': each(orbit('const a = (i ? u : x + 0.01) * 1, b = i ? v : y, d = a * a + b * b, p = (a * a - b * b) / (3 * d * d), q = -2 * a * b / (3 * d * d), s = a * 2 / 3 + p, w = b * 2 / 3 + q, e = (s - a) * (s - a) + (w - b) * (w - b); u = s; v = w;', 'e < 1e-9', 24)),
    'field: six centres': each(`let s = 0; for (let k = 0; k < 6; k++) { const a = x - c[k], b = y - c[k + 2]; s += 0.04 / (a * a + b * b + 0.001) } o[py * ${W} + px] = s > 1 ? 255 : s * 255 | 0`),
    'tone: a power in one arm': each(`const a = Math.abs(Math.sin(Math.sqrt(x * x + y * y) * 4)) * 0.5, s = a <= 0.0031308 ? a * 12.92 : 1.055 * a ** (1 / 2.4) - 0.055; let g = s * 255 | 0; if (g > 255) g = 255; o[py * ${W} + px] = 255 << 24 | g << 16 | g << 8 | g`),
    'rays: the nearest of four': each(`const l = 1 / Math.sqrt(x * x + y * y + 1), a = x * l, b = y * l; let near = 1e30, hit = -1; for (let k = 0; k < 4; k++) { const cx = c[k] * 2, cy = c[k + 1], p = cx * a + cy * b + 3 * l, d = p * p - (cx * cx + cy * cy + 9) + 0.5; if (d > 0) { const z = p - Math.sqrt(d); if (z > 0.001 && z < near) { near = z; hit = k } } } f[py * ${W} + px] = hit < 0 ? 0 : near * c[hit]`),
    'tiles: arms pick a distance': each(`const gx = Math.floor(x * 4), gy = Math.floor(y * 4), a = x * 4 - gx, b = y * 4 - gy, h = (Math.imul(gx | 0, 73856093) ^ Math.imul(gy | 0, 19349663)) >>> 0; let d = 0; if (h & 1) { const p = Math.abs(Math.sqrt(a * a + b * b) - 0.5), q = Math.abs(Math.sqrt((1 - a) * (1 - a) + (1 - b) * (1 - b)) - 0.5); d = p < q ? p : q } else { const p = Math.abs(Math.sqrt((1 - a) * (1 - a) + b * b) - 0.5), q = Math.abs(Math.sqrt(a * a + (1 - b) * (1 - b)) - 0.5); d = p < q ? p : q } o[py * ${W} + px] = d < 0.1 ? 0xffffffff : d < 0.15 ? 0xff808080 : 0xff000000`),
    'spiral: arms, then a table': each(`const a = Math.floor(x * 14 + 0.5) | 0, b = Math.floor(y * 14 + 0.5) | 0; let p = a < 0 ? -a : a; const q = b < 0 ? -b : b; if (q > p) p = q; let n = (2 * p - 1) * (2 * p - 1) + 1; if (b === p) n += 6 * p + a; else if (a === p) n += p - b; else if (b === -p) n += 2 * p - a; else n += 4 * p + b; o[py * ${W} + px] = n >= 0 && n < 4096 && t[n] ? 0xffffaa33 : 0xff202010`),
    'box: four channels': `for (let py = 0; py < ${H}; py++) for (let px = 4; px < ${W - 4}; px++) { let r = 0, g = 0, b = 0, a = 0; for (let k = -4; k <= 4; k++) { const p = (py * ${W} + px + k) * 4; r += rgb[p]; g += rgb[p + 1]; b += rgb[p + 2]; a += rgb[p + 3] } const p = (py * ${W} + px) * 4; out[p] = r / 9 | 0; out[p + 1] = g / 9 | 0; out[p + 2] = b / 9 | 0; out[p + 3] = a / 9 | 0 }`,
    'layer: byte weights': `for (let y = 0; y < ${H - 2}; y++) for (let x = 0; x < ${W - 2}; x++) { let s = 64; for (let k = 0; k < 3; k++) for (let j = 0; j < 3; j++) for (let i = 0; i < 3; i++) s += im[(k * ${H} + y + j) * ${W} + x + i] * wt[(k * 3 + j) * 3 + i]; s >>= 7; if (s < 0) s = 0; if (s > 127) s = 127; out[y * ${W} + x] = s }`,
  },
}
