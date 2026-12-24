// One driver for the plan's loop versions (plan/versions.js): the walk, the
// loops it admits, the copy and the form a version takes are one for every
// pass that copies a loop under a test. A loop is versioned wherever it
// stands: alone in an `if`'s arm, braced or not, as among other statements.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, onKernel } from './_matrix.js'
import { funcWat, oracle, run, wat } from './util.js'

// A loop under a label is the one its `continue` names: no test can stand in its place.
// (unswitch-loops copied it, the label then on an `if`, and the speed tier failed to compile.)
const labeled = `export let f = (n, flag) => {
  let s = 0
  outer: for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (j > i) continue outer
      s += flag ? i * j : i + j
    }
  }
  return s
}`

test('loop versions: a loop under a label is left as written, the loops in it versioned', () => {
  const host = oracle(labeled)
  for (const optimize of levels(0, 2, 3, 'speed')) {
    const m = run(labeled, { optimize })
    for (const [n, flag] of [[5, 1], [5, 0], [0, 1], [9, true]]) is(m.f(n, flag), host.f(n, flag), `f(${n}, ${flag}) at ${optimize}`)
  }
})

// A loop a version left as written runs cold, where the version's test failed: the passes
// after the plan leave it as written. (The scalar-chain pair, compile/loop-recurrence.js,
// rewrote integral-loops' loop as written and took its mark off; the emitter then versioned
// it as a hot loop, one loop more in f.)
const CHAINS = {
  xor: `export let f = (t, n) => { let c = 0; for (let i = 0; i < n; i++) c = t[(c ^ i) & 255]; return c }`,
  crc: `export let f = (t, n) => { let c = 0; for (let i = 0; i < n; i++) c = t[(c + t[i]) & 255] ^ (c >>> 8); return c }`,
}
const loopsOf = (text) => (funcWat(text, 'f').match(/\(loop/g) || []).length

test('loop versions: a loop a version left as written is not paired after the plan', () => {
  for (const [name, src] of Object.entries(CHAINS)) {
    const host = oracle(src)
    for (const optimize of levels(0, 2, 3, 'speed')) {
      const m = run(src, { optimize })
      for (const n of [0, 1, 7, 256, 1000]) {
        const t = new Int32Array(256).map((_, k) => (k * 2654435761) | 0)
        is(m.f(t, n), host.f(new Int32Array(t), n), `${name}: f(t, ${n}) at ${optimize}`)
      }
    }
    if (onKernel()) continue
    is(loopsOf(wat(src, { optimize: 'speed' })), loopsOf(wat(src, { optimize: { level: 'speed', unrollScalarChain: false } })), `${name}: the loop as written stays one loop`)
  }
})

// a division by a name the loop never writes: the reciprocal's copy (plan/reciprocal-loops.js)
const spell = (arm) => `export let f = (t, max) => { if (max > 0) ${arm}; return t[0] + t[t.length - 1] }`
const FORMS = {
  alone: spell('for (let i = 0; i < t.length; i++) t[i] /= max'),
  braced: spell('{ for (let i = 0; i < t.length; i++) t[i] /= max }'),
  listed: spell('{ let k = 1; for (let i = 0; i < t.length; i += k) t[i] /= max }'),
}
const DIVISORS = [4, 1024, 3, 0.5, -2, 0, NaN]
const show = (xs) => Array.from(xs, x => Object.is(x, -0) ? '-0' : String(x)).join()

test('loop versions: a loop alone in an arm answers as the host does, every spelling', () => {
  for (const [form, src] of Object.entries(FORMS)) {
    const host = oracle(src)
    for (const optimize of levels(0, 2, 3, 'speed')) {
      const m = run(src, { optimize })
      for (const w of DIVISORS) {
        const a = new Float64Array([1, -0, 3.5, 1e308, -7]), b = new Float64Array(a)
        is(show([m.f(a, w)]), show([host.f(b, w)]), `${form} by ${w} at ${optimize}`)
        is(show(a), show(b), `${form}'s samples by ${w} at ${optimize}`)
      }
    }
  }
})

// The loops of `f`, each with its divisions and products.
const loops = (text) => {
  const f = funcWat(text, 'f'), out = []
  for (let at = f.indexOf('(loop'); at >= 0; at = f.indexOf('(loop', at + 1)) {
    let depth = 0, end = at
    do { const c = f[end++]; if (c === '(') depth++; else if (c === ')') depth-- } while (depth && end < f.length)
    const body = f.slice(at, end)
    out.push({ div: (body.match(/f64(x2)?\.div/g) || []).length, mul: (body.match(/f64(x2)?\.mul/g) || []).length })
  }
  return out
}

test('loop versions: a loop alone in an arm takes the copy a loop among statements takes', () => {
  if (onKernel()) return
  for (const [form, src] of Object.entries(FORMS)) {
    const on = loops(wat(src, { optimize: 'speed' }))
    ok(on.some(l => l.div === 0 && l.mul > 0), `${form}: a copy multiplies by the reciprocal and divides nowhere`)
    ok(on.some(l => l.div > 0), `${form}: the loop as written divides, for the other divisors`)
  }
})

// A line of steps each reading the last twice, a cipher's rounds written out. A pass that holds a
// step's value as the expression it is, the steps before put in, doubles it a step: 17 of them took
// the nest's guards and the reductions' recognizer nine seconds, 18 the heap. Both hold a value of
// so many nodes and no more (HELD_NODES, TEMP_NODES).
const line = (n) => Array.from({ length: n }, (_, k) => k & 1 ? 'b = a + b | 0' : 'a = a + b ^ a').join('; ')
const LINES = {
  names: (n) => `const H = new Int32Array(64)
    export const f = (n) => { for (let i = 0; i < n; i++) { const c0 = i, c1 = i + 1; ${Array.from({ length: n }, (_, k) => `const c${k + 2} = c${k + 1} + c${k} ^ c${k + 1}`).join('; ')}; H[i] = c${n + 1} } return H[3] }`,
  locals: (n) => `const H = new Int32Array(64)
    export const f = (n) => { let a = 1, b = 2; for (let i = 0; i < n; i++) { a = H[i]; b = i; ${line(n)}; H[i] = a ^ b } return H[3] + a }`,
  called: (n) => `const H = new Int32Array(64)
    const mix = (i) => { let a = H[i], b = i; ${line(n)}; H[i] = a ^ b }
    export const f = (n) => { for (let i = 0; i < n; i++) mix(i); return H[3] }`,
}
test('loop versions: a line of steps each reading the last twice costs its length', () => {
  for (const steps of [17, 40]) for (const spelling in LINES) {
    const src = LINES[spelling](steps)
    for (const optimize of levels(0, 2, 'size', 'speed')) {
      const host = oracle(src), t = Date.now(), m = run(src, { optimize }), ms = Date.now() - t
      ok(ms < 5000, `${steps} steps, ${spelling}, at ${optimize}: ${ms} ms`)
      for (const n of [0, 9, 64]) is(m.f(n), host.f(n), `${steps} steps, ${spelling}: f(${n}) at ${optimize}`)
    }
  }
})
