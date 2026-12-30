// A loop inside an arm of a pass, several passes side by side (optimize/vectorize/superword.js trips): the lanes in the
// arm run its trips, those that have left it hold what they came to, and an arm no lane takes is branched over. Its
// population over the shapes, the exits and the data: test/guarded-lanes-population.js.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { ownedLevels } from './_matrix.js'
import { jz, oracle, wat } from './util.js'

const PRE = `const W = 64, H = 32, out = new Float64Array(W * H), oi = new Int32Array(W * H)
export let at = (i) => out[i] * 8 + oi[i]\n`
const same = (src, name) => {
  for (const optimize of ownedLevels(0, 2, true, 'speed', 'size')) {
    const got = jz(src, { optimize }).exports, want = oracle(src)
    got[name](); want[name]()
    let bad = -1
    for (let i = 0; i < 64 * 32 && bad < 0; i++) if (!Object.is(got.at(i), want.at(i))) bad = i
    is(bad, -1, `${name} at ${optimize}: the element ${bad} differs`)
  }
}
// (passes two by two aside, the cheaper form of an orbit at speed: pair-iterations.js. The strips may be a function of their own)
const inLanes = (src, name) => { for (const level of ownedLevels(2, 'speed')) { const optimize = level === 2 ? 2 : { level, pairIterations: false }; ok(/f64x2\.mul/.test(wat(src, { optimize })), `${name} at ${level}: in lanes`) } }

const ARMS = {
  // an orbit inside the disc alone, its count and its last point kept
  disc: `for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const x = (i - 31.5) / 32, y = (j - 15.5) / 16; let v = 0, it = 0
    if (x * x + y * y < 1) { let zx = 0, zy = 0; while (it < 40 && zx * zx + zy * zy < 4) { const t = zx * zx - zy * zy + x; zy = 2 * zx * zy + y; zx = t; it++ } v = zx * 0.5 + it }
    out[j * W + i] = v; oi[j * W + i] = it }`,
  // a root by steps until it stands, the other arm a constant
  newton: `for (let i = 0; i < W * H; i++) {
    const a = i * 0.01 - 3; let x = 1
    if (a > 0) { x = a; for (let k = 0; k < 30; k++) { const d = (x - a / x) * 0.5; x -= d; if (d < 1e-9 && d > -1e-9) break } } else x = -1
    out[i] = x }`,
  // as many trips for every pass in the arm
  fixed: `for (let i = 0; i < W * H; i++) {
    const a = (i % 97) * 0.02; let u = 0
    if (a < 1.5) { let p = 1; for (let k = 0; k < 20; k++) { u += p; p = p * a * 0.5 + 0.001 } }
    out[i] = u }`,
  // a loop in either arm
  either: `for (let i = 0; i < W * H; i++) {
    const a = (i % 97) * 0.02 + 0.01; let u = a
    if (i % 3 > 0) { for (let k = 0; k < 12; k++) u = u * 0.5 + a / u * 0.5 } else { for (let k = 0; k < 9; k++) u = u * u * 0.25 + a }
    out[i] = u }`,
}
for (const [name, body] of Object.entries(ARMS)) test(`arm loops: ${name} answers what the host answers, in lanes`, () => {
  const src = `${PRE}export let ${name} = () => { ${body} }`
  same(src, name)
  inLanes(src, name)
})

// A loop that ends only for the passes that reach it: a pass that is a NaN or an infinity has left the loop about it,
// and must keep no other going.
test('arm loops: a pass outside a loop does not keep it running', () => {
  const pre = `const a = new Float64Array(16), out = new Float64Array(16), oi = new Int32Array(16)
const set = () => { for (let i = 0; i < 16; i++) a[i] = i === 3 ? 0 / 0 : i === 5 ? 1 / 0 : i * 1.7 - 2 }
export let at = (i) => out[i]\n`
  const ENDS = {
    halve: `for (let i = 0; i < 16; i++) { let x = a[i], k = 0
      while (k < 6) { if (!(x < 1e9 && x > -1e9)) break; while (!(x < 1)) { x *= 0.5 } x = x * 3 + 2; k++ }
      out[i] = x + k }`,
    guard: `for (let i = 0; i < 16; i++) { let x = a[i], k = 0
      if (x < 1e9 && x > -1e9) { while (!(x < 1)) { x *= 0.5; k++ } }
      out[i] = x + k }`,
  }
  for (const [name, body] of Object.entries(ENDS)) {
    const src = `${pre}export let ${name} = () => { set(); ${body} }`
    for (const optimize of ownedLevels(0, 2, true, 'speed')) {
      const got = jz(src, { optimize }).exports, want = oracle(src)
      got[name](); want[name]()
      for (let i = 0; i < 16; i++) is(got.at(i), want.at(i), `${name} at ${optimize}: ${i}`)
    }
  }
})
