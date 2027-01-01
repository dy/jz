// A do-while whose test holds where the loop is entered is the while of it (plan/entered-loops.js): alone where the numbers
// at the entry decide the test, beside the loop as written else.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { agree, compile, formsOf, funcWat, wat } from './util.js'

const turn = (loop, entry = 'k >= 3') => `export let f = (k) => {
  let q = [], h = 0
  for (let i = 0; i < 12; i++) q[i] = i * 5 % 12
  if (${entry}) { let i = 1, j = k - 1; ${loop} }
  for (let i = 0; i < 12; i++) h = h * 13 % 1000003 + q[i]
  return h
}`
const ROUND = 'let t = q[i]; q[i] = q[j]; q[j] = t; i++; j--', DO = `do { ${ROUND} } while (i < j)`, WHILE = `while (i < j) { ${ROUND} }`

test('entered loops: a do-while the numbers at its entry decide is the while, to the byte', () => {
  if (belowOpt(3)) return
  const bytes = (src) => Buffer.from(compile(src, { optimize: 'speed' })).toString('hex')
  is(bytes(turn(DO)), bytes(turn(WHILE)), 'two cursors that have not met: 1 is below k - 1 where k is 3 or more')
  ok(bytes(turn(DO, 'k >= 2')) !== bytes(turn(WHILE, 'k >= 2')), 'of k = 2 they have met, and the do-while still swaps once')
})

test('entered loops: a test nothing decides takes a copy beside the loop as written', () => {
  if (belowOpt(3)) return
  const src = `export let f = (n) => { let d = [], k = 0; do { d[k++] = n % 10; n = (n - n % 10) / 10 } while (n > 0); return d.join('') }`
  const loops = (enterLoops) => formsOf(funcWat(wat(src, { optimize: { level: 'speed', enterLoops, watr: false, versionIntegralLoops: false, specializeLoops: false } }), 'f'), /\(loop/g).length
  ok(loops(true) > loops(false), 'the copy')
})

test('entered loops: the first round runs whatever the test says', () => {
  const rows = [[0], [1], [2], [3], [4], [9], [12], [-3], [2.5], [NaN]]
  for (const optimize of levels(0, 2, 3)) {
    for (const args of rows.slice(2, 7)) agree(turn(DO), 'f', args, { optimize })
    for (const args of rows.slice(2, 7)) agree(turn(DO, 'k >= 2'), 'f', args, { optimize })
    for (const args of rows) {
      agree(`export let f = (n) => { let s = '', r = 0; do { s += n; n = n - 2; r++ } while (n > 0 && r < 40); return s + '/' + n + '/' + r }`, 'f', args, { optimize })
      // (left from inside, passed on, and nested)
      agree(`export let f = (n) => { let s = 0, i = n | 0; do { i--; if (i === 5) continue; if (i === 2) break; s += i } while (i > 0); return s * 100 + i }`, 'f', args, { optimize })
      agree(`export let f = (n) => { let s = 0, i = 0; do { let j = i; do { s = s * 3 % 1009 + j; j++ } while (j < n && j < 20); i++ } while (i < n && i < 20); return s }`, 'f', args, { optimize })
      // (passed on by its label from a loop inside it, its last step passed by)
      agree(`export let f = (n) => { let s = 0, i = n, g = 0; L: do { if (++g > 30) break; i++; for (let j = 0; j < 3; j++) { if (j === i) continue L; s += j } s += 5; i++ } while (i < 6); return s * 100 + i }`, 'f', args, { optimize })
    }
  }
})

test('entered loops: a test that runs code, throws or reads what is missing is asked when JavaScript asks it', () => {
  for (const optimize of levels(0, 2, 3)) {
    agree(`export let f = (n) => { let c = 0, s = 0; const more = () => { c++; return s < n }; do { s += 2 } while (more()); return c * 100 + s }`, 'f', [7], { optimize })
    agree(`export let f = (n) => { let p = null, s = 0; do { p = { v: s, last: s >= n }; s++ } while (!p.last); return s }`, 'f', [4], { optimize })
    agree(`export let f = (n) => { var c, s = 0; do { c = s + 1; s += c } while (c < n); return s + c }`, 'f', [9], { optimize })
    agree(`export let f = (n) => { let i = 3, s = 0; do { s += i } while (--i > n); return s * 10 + i }`, 'f', [0], { optimize })
  }
})
