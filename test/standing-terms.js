// The products of a sum that a loop never changes, added up ahead of it (optimize/standing-terms.js), where a float
// sum may take another order: 'speed' alone, within the README's bound of the host's answer; elsewhere bit for bit.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { gatherStanding } from '../src/optimize/standing-terms.js'
import { ownedLevels } from './_matrix.js'
import { jz, oracle } from './util.js'

const LEVELS = ownedLevels(0, 2, true, { level: 'speed', relaxedFloat: false }, 'speed')
const free = (o) => o === 'speed' || o === 3
const agree = (name, src, calls) => {
  const want = oracle(src).f
  for (const optimize of LEVELS) {
    const got = jz(src, { optimize }).exports.f
    for (const args of calls) {
      const a = got(...args), b = want(...args)
      if (!free(optimize) || Number.isNaN(b)) is(a, b, `${name} at ${JSON.stringify(optimize)}: f(${args})`)
      else ok(a === b || Math.abs(a - b) <= 1e-12 * (1 + Math.abs(b)), `${name} at speed: f(${args}) = ${a}, the host's ${b}`)
    }
  }
}
const CALLS = [[0, 1.5], [1, 0.1], [7, -0.3], [40, 1e3], [40, NaN], [5, Infinity]]

test('standing terms: a sum with products the loop never changes is the host\'s but for its order', () => {
  // three terms of four stand in the inner loops: a matrix product whose rows change in one element
  agree('a term a statement', `export let f = (n, k) => { const a = [k, 2, 3, 4], b = [0.5, k, 0.25, 7]; let t = 0
    for (let i = 0; i < n; i++) { let s = 0; s += i * b[0]; s += a[1] * b[1]; s += a[2] * b[2]; s += a[3] * b[3]; t = t * 0.5 + s } return t }`, CALLS)
  agree('one expression', `export let f = (n, k) => { const x = k * 3, y = k + 0.1; let t = 0
    for (let i = 0; i < n; i++) t = t * 0.5 + (i * 0.25 + x * y + x * 0.7 + y * y) ; return t }`, CALLS)
  agree('loops in loops', `export let f = (n, k) => { const x = k * 3; let t = 0
    for (let i = 0; i < n; i++) { const p = i * 0.1; for (let j = 0; j < 5; j++) { let s = 0; s += j * 0.5; s += x * k; s += p * x; s += p * p; t = t * 0.5 + s } } return t }`, CALLS)
})

test('standing terms: what is read, left or kept between the terms sees the sum as the source has it then', () => {
  agree('a way out between two terms', `export let f = (n, k) => { const x = k * 3, y = k + 0.1; let s = 0
    for (let i = 0; i < n; i++) { s = i; s += x * y; if (i === 3) break; s += x * x; s += y * y } return s }`, CALLS)
  agree('a pass over to the next between two terms', `export let f = (n, k) => { const x = k * 3, y = k + 0.1; let s = 0, t = 0
    for (let i = 0; i < n; i++) { s = i; s += x * y; if (i & 1) { t += s; continue } s += x * x; s += y * y; t -= s } return t + s }`, CALLS)
  agree('a term thrown past', `const chk = (i) => { if (i === 4) throw new Error('four'); return i }
    export let f = (n, k) => { const x = k * 3, y = k + 0.1; let s = 0
    try { for (let i = 0; i < n; i++) { s = i; s += x * y; s += chk(i); s += x * x; s += y * y } } catch (e) { return s } return -s }`, CALLS)
  agree('read between two terms', `export let f = (n, k) => { const x = k * 3, y = k + 0.1; let s = 0, t = 0
    for (let i = 0; i < n; i++) { s = 0; s += x * y; t = t * 0.5 + s; s += x * x; s += y * y; t += s } return t }`, CALLS)
})

const g = (n) => ['local.get', n], mul = (a, b) => ['f64.mul', a, b], add = (a, b) => ['f64.add', a, b]
const gathered = (...body) => {
  const loop = ['loop', '$l', ...body, ['local.set', '$i', add(g('$i'), ['f64.const', 1])], ['br_if', '$l', ['f64.lt', g('$i'), g('$n')]]], fn = ['func', '$f', loop]
  let k = 0
  gatherStanding(fn, (tag) => `$${tag}${k++}`)
  return { ahead: fn.slice(2, -1), loop: fn.at(-1) }
}

test('standing terms: products alone, two at least, are taken out of their loop', () => {
  const x = mul(g('$a'), g('$b')), y = mul(g('$b'), g('$c')), moves = mul(g('$i'), g('$a'))
  const out = gathered(['local.set', '$s', add(add(moves, x), y)])
  is(JSON.stringify(out.ahead), JSON.stringify([['local.set', '$stand0', add(x, y)]]))
  is(JSON.stringify(out.loop[2]), JSON.stringify(['local.set', '$s', add(moves, g('$stand0'))]))
  is(gathered(['local.set', '$s', add(moves, x)]).ahead.length, 0, 'one alone is no sum')
  // a number added and taken off again rounds, or keeps what an addition lost: the source's own order
  is(gathered(['local.set', '$s', add(add(moves, g('$a')), g('$b'))]).ahead.length, 0, 'what is no product stays')
  is(gathered(['local.set', '$s', ['f64.sub', add(moves, ['f64.const', 6755399441055744]), ['f64.const', 6755399441055744]]]).ahead.length, 0, 'the rounding constant stays')
})
