// A filter's state where a program keeps it between two blocks of samples, the samples in typed arrays the
// filter is handed (a plugin's `process(input, output)`): a biquad, transposed direct form II, its two delays a
// record's fields, a class instance's, two variables a closure captured, two elements of a plain array, two of a
// typed array; a cascade of four over arrays of records and of delays; a one-pole's single value the same ways. One
// function called with two filters, once with one array as input and output, so nothing but what an access touches
// (src/ir/mem-alias.js) tells the state from a sample. Against the state held in locals across the loop by hand and
// written back after it. 4,096 samples a call, two calls a run (the cascade one).
const N = 4096
const biquad = (z1, z2, c = (k) => k) => `const x = xs[i], y = ${c('b0')} * x + ${z1}; ${z1} = ${c('b1')} * x - ${c('a1')} * y + ${z2}; ${z2} = ${c('b2')} * x - ${c('a2')} * y; ys[i] = y`
const loop = (body) => `for (let i = 0; i < xs.length; i++) { ${body} }`
const TWICE = (f, g) => `${f}(inp, out); ${g}(out, out); return out[N - 1]`
export default {
  n: 2 * N, reps: 1000,
  pre: `const N = ${N}
const inp = new Float64Array(N), out = new Float64Array(N)
export let init = () => { let s = 7; for (let i = 0; i < N; i++) { s = (s * 1103515245 + 12345) | 0; inp[i] = ((s >>> 8) & 1023) / 512 - 1 } }
const rec = (b0, b1, b2, a1, a2) => ({ b0, b1, b2, a1, a2, z1: 0, z2: 0 })
const fa = rec(0.2, 0.4, 0.2, -0.3, 0.1), fb = rec(0.3, 0.1, 0.3, 0.2, -0.1)
const field = (f, xs, ys) => { ${loop(biquad('f.z1', 'f.z2', k => 'f.' + k))} }
class Biquad {
  constructor(b0, b1, b2, a1, a2) { this.b0 = b0; this.b1 = b1; this.b2 = b2; this.a1 = a1; this.a2 = a2; this.z1 = 0; this.z2 = 0 }
  process(xs, ys) { ${loop(biquad('this.z1', 'this.z2', k => 'this.' + k))} }
}
const ca = new Biquad(0.2, 0.4, 0.2, -0.3, 0.1), cb = new Biquad(0.3, 0.1, 0.3, 0.2, -0.1)
const filter = (b0, b1, b2, a1, a2) => { let z1 = 0, z2 = 0; return (xs, ys) => { ${loop(biquad('z1', 'z2'))} } }
const la = filter(0.2, 0.4, 0.2, -0.3, 0.1), lb = filter(0.3, 0.1, 0.3, 0.2, -0.1)
const element = (z, b0, b1, b2, a1, a2, xs, ys) => { ${loop(biquad('z[0]', 'z[1]'))} }
const za = [0, 0], zb = [0, 0]
const typed = (t, b0, b1, b2, a1, a2, xs, ys) => { ${loop(biquad('t[0]', 't[1]'))} }
const ta = new Float64Array(2), tb = new Float64Array(2)
const held = (f, xs, ys) => { let z1 = f.z1, z2 = f.z2; const b0 = f.b0, b1 = f.b1, b2 = f.b2, a1 = f.a1, a2 = f.a2
  ${loop(biquad('z1', 'z2'))}
  f.z1 = z1; f.z2 = z2 }
const coefs = [], delays = []
for (let j = 0; j < 4; j++) { coefs.push({ b0: 0.2 + j * 0.01, b1: 0.4, b2: 0.2, a1: -0.3 + j * 0.02, a2: 0.1 }); delays.push([0, 0]) }
const cascade = (xs, cs, ds) => { for (let i = 0; i < xs.length; i++) { let v = xs[i]
  for (let j = 0; j < cs.length; j++) { const c = cs[j], s = ds[j], y = c.b0 * v + s[0]; s[0] = c.b1 * v - c.a1 * y + s[1]; s[1] = c.b2 * v - c.a2 * y; v = y }
  out[i] = v } }
const p = { g: 0.1, y: 0 }, q = { g: 0.2, y: 0 }
const smooth = (f, xs, ys) => { ${loop('f.y += f.g * (xs[i] - f.y); ys[i] = f.y')} }
const follow = (g) => { let y = 0; return (xs, ys) => { ${loop('y += g * (xs[i] - y); ys[i] = y')} } }
const s1 = follow(0.1), s2 = follow(0.2)`,
  kernels: {
    'a biquad, its delays a record\'s fields': `field(fa, inp, out); field(fb, out, out); return out[N - 1]`,
    'a biquad, its delays an instance\'s fields': `ca.process(inp, out); cb.process(out, out); return out[N - 1]`,
    'a biquad, its delays captured variables': TWICE('la', 'lb'),
    'a biquad, its delays a plain array\'s': `element(za, 0.2, 0.4, 0.2, -0.3, 0.1, inp, out); element(zb, 0.3, 0.1, 0.3, 0.2, -0.1, out, out); return out[N - 1]`,
    'a biquad, its delays a typed array\'s': `typed(ta, 0.2, 0.4, 0.2, -0.3, 0.1, inp, out); typed(tb, 0.3, 0.1, 0.3, 0.2, -0.1, out, out); return out[N - 1]`,
    'a biquad, its delays in locals by hand': `held(fa, inp, out); held(fb, out, out); return out[N - 1]`,
    'four biquads, records and plain arrays': `cascade(inp, coefs, delays); return out[N - 1]`,
    'a one-pole, its value a record\'s field': `smooth(p, inp, out); smooth(q, out, out); return out[N - 1]`,
    'a one-pole, its value a captured variable': TWICE('s1', 's2'),
  },
}
