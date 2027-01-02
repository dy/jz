// A count a loop steps beside its counter and reads nowhere ends where the counter's rounds take it, and a loop whose
// counter starts at a value runs the rounds JavaScript runs, `for` and `while` alike.
//
// A tally is stepped once, past its loop, by what the counter moved (src/compile/plan/counted-loops.js settleTally),
// and a counter's start is tested once, ahead of the loop's fast copy (src/compile/plan/integral-loops.js). A step
// whose value is read (`a[k++]`) is a read of the count.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import parseWat from 'watr/parse'
import { everyPair, population, sampled } from './_population.js'
import { onKernel, onWasi, belowOpt, levels } from './_matrix.js'
import { compile } from './util.js'
import { enteredLoopOps, runEntered } from './_loop-ops.js'

const LOOPS = {
  'a for': b => `for (let i = 0; i < n; i++) { ${b} }`, 'a for up to and at': b => `for (let i = 2; i <= n; i++) { ${b} }`, 'a for from below zero': b => `for (let i = -3; i < n; i++) { ${b} }`,
  'a for from a value': b => `for (let i = d; i < n; i++) { ${b} }`, 'a for down': b => `for (let i = n; i > d; i--) { ${b} }`, 'a for by two': b => `for (let i = 0; i < n; i += 2) { ${b} }`,
  'a nested for': b => `for (let y = 0; y < d; y++) for (let i = y; i < n; i++) { ${b} }`, 'a for with its bound in the head': b => `for (let i = 0, m = n - 1; i < m; i++) { ${b} }`, 'a for until it meets seven': b => `for (let i = 0; i !== 7; i++) { ${b} }`,
  'a for of words': b => `for (let i = d | 0; i < (n | 0); i++) { ${b} }`, 'a for left by a throw': b => `try { for (let i = 0; i < n; i++) { ${b}; if (a[i] === 5) throw i } } catch (e) { r += k * 100 }`,
  'a while': b => `let i = 0; while (i < n) { ${b}; i++ }`, 'a while from a value': b => `let i = d; while (i <= n) { ${b}; i++ }`, 'a while whose counter is read past it': b => `let i = 1; while (i < n) { ${b}; i++ } r += i`,
}
const ROUNDS = {
  'stepped last': 's += a[i & 15]; k++', 'stepped first': 'k++; s += a[i & 15]', 'by three': 's += a[i & 15]; k += 3', 'down by two': 's += a[i & 15]; k -= 2', 'two of them': 'k++; s += a[i & 15]; j += 5', 'stepped twice': 'k++; s += a[i & 15]; k++',
  'read by the round': 's += a[i & 15] * k; k++', 'its step read': 's += a[k++ & 15]', 'its step stored at': 'b[k++ & 15] = a[i & 15]', 'under a test': 'if (a[i & 15] > 3) k++; s += i', 'beside a break': 'k++; if (a[i & 15] === 6) break; s += i',
  'by a half': 's += a[i & 15]; k += 0.5', 'as a word by three': 's += a[i & 15]; k = (k + 3) | 0', 'in a nested loop': 'for (let q = 0; q < 3; q++) { s += a[(i + q) & 15]; k++ } j++', 'beside a store': 'b[i & 15] = a[i & 15] + 1; k++', 'nothing else': 'k++',
}
const STARTS = { 'from zero': 'let k = 0, j = 0', 'from five': 'let k = 5, j = -1', 'from below zero': 'let k = -2, j = 0', 'given later': 'let k, j = 0; k = 0', 'from a half': 'let k = 0.5, j = 0', 'from a parameter': 'let k = d, j = 0', 'where integers end': 'let k = 9007199254740987 + d, j = -4503599627370499 + d', 'from no number': 'let k = d / 0, j = -d * 0', 'given anew': 'let k = 9, j = 0; r += k; k = 0', 'given by the caller': null }
const READS = { returned: 'return r + s * 3 + k + j * 7', 'read by a closure': 'const g = () => k + 1; return g() + s + j', 'stepped again': 'for (let z = 0; z < 2; z++) { s += k; k++ } return s + k + j' }
const ARGS = [[0, 0], [1, 0], [7, 2], [16, 3], [16.5, 3], [7, 2.5], [-4, 1], [0 / 0, 1], [-0, -0], [40, -2], [5, 9]]
// (what a caller gives a count is no integer yet; a text is, README Numeric export parameters)
const GIVEN = [[0, 1], [7, 2], [5, 9]].flatMap(a => [null, true, undefined, 0.1, -3.5, 9007199254740987].map((k, j) => [...a, k, j]))
const TALLIES = Object.entries(LOOPS).flatMap(([loop, l]) => Object.entries(ROUNDS).flatMap(([round, b]) => Object.entries(STARTS).flatMap(([start, s]) => Object.entries(READS).map(([read, u]) => ({
  name: `${loop}, a count ${start}, ${round}, ${read}`, sides: [loop, round, start, read], args: s === null ? GIVEN : ARGS,
  // (README, Float results at `'speed'`: a sum of n terms within n * 2 ** -52 of their total magnitude. A count about
  // 2 ** 53 that takes 130 steps, read three times, and one about 2 ** 52 that takes 43, read seven times.)
  within: s === null || start === 'where integers end' ? 3 * 130 * 2 + 7 * 43 : 0,
  src: `const a = new Float64Array(16), b = new Float64Array(16)
export let f = (n, d${s === null ? ', k, j' : ''}) => { for (let q = 0; q < 16; q++) { a[q] = q % 7; b[q] = 0 } let s = 0, r = 0; ${s ?? ''}; ${l(b)}; s += b[1] + b[2] * 5; ${u} }` })))))

test(sampled('tallies: a count a loop steps beside its counter ends where the rounds take it'), () => {
  population('tallies', everyPair(TALLIES), { configs: [0, 2, 'size', 'speed'], own: ['a', 'b'], chunk: 6 })
})

// (a start, its loop's end: twice `r` rounds and one where both are whole; the ends of a word and of the integers)
const FROM = { 'a name': ['c', 'c + w'], 'a difference': ['c - r', 'c + r'], 'a held start': ['Math.max(0, c - r)', 'Math.min(15, c + r)'], 'a held name': ['lo', 'hi'], 'a word': ['c | 0', '(c | 0) + w'], 'a start below zero': ['-r', 'r'], 'an element': ['t[r]', 't[r] + w'], 'an element past the end': ['t[c + 40]', 'w'] }
const HEAD = { 'a for': (x, e, b) => `for (let i = ${x}; i <= ${e}; i++) { ${b} }`, 'a while': (x, e, b) => `let i = ${x}; while (i <= ${e}) { ${b} i++ }`, 'a for to its end': (x, e, b) => `for (let i = ${x}; i < ${e}; i++) { ${b} }`, 'a while its counter outlives': (x, e, b) => `let i = ${x}; while (i <= ${e}) { ${b} i++ } s += i;`, 'a for down': (x, e, b) => `for (let i = ${e}; i >= ${x}; i--) { ${b} }` }
const DOES = { 'an element': 's += a[i] ?? 1000;', 'an element at an offset': 's += (a[i + 1] ?? 500) * 2;', 'a store': 'b[i] = i + 1;', 'a product': 's += i * i;', 'an element of a row': 's += a[y * 4 + i] ?? 100;', 'a count beside': 'k++; s += a[i & 15];', 'under a test': 'if (i >= 0) s += a[i] ?? 7;' }
const NEST = { alone: b => b, 'in a nest': b => `for (let y = 0; y < 3; y++) { ${b} }`, 'in a nest of its own spelling': b => `let y = 0; while (y < 3) { ${b} y++ }` }
const VALUES = Object.entries(FROM).flatMap(([from, [x, e]]) => Object.entries(HEAD).flatMap(([head, h]) => Object.entries(DOES).flatMap(([does, d]) => Object.entries(NEST).map(([nest, n]) => ({
  name: `${head} from ${from}, ${does}, ${nest}`, sides: [from, head, does, nest],
  args: [[3, 2], [0, 1], [15, 3], [2.5, 1], [3, 0.5], [-2, 2], [0 / 0, 1], [-0, 0], [2147483645, 3], [-2147483650, 4], [4294967295, 2], [4503599627370496, 1]],
  src: `const a = new Float64Array(16), b = new Float64Array(16), t = [1, 2.5, 3, 4]
export let f = (c, r) => { for (let q = 0; q < 16; q++) { a[q] = q % 7 + 0.5; b[q] = 0 } const w = 3, lo = c - r > 0 ? c - r : 0, hi = c + r < 15 ? c + r : 15; let s = 0, k = 0${nest === 'alone' ? ', y = 1' : ''}; ${n(h(x, e, d))} return s + '|' + k + '|' + b.join() }` })))))

test(sampled('loop starts: a counter that starts at a value runs the rounds of its spelling'), () => {
  population('starts', everyPair(VALUES), { configs: [0, 2, 'size', 'speed'], own: ['a', 'b', 't'], chunk: 6 })
})

test('tallies: the loop holds no step of a count nothing reads, and a window is as large in a `for` as in a `while`', () => {
  if (onKernel() || onWasi()) return
  for (const optimize of levels(2, 'speed')) {
    if (belowOpt(2)) return
    const src = (step) => `export let f = (n) => { const a = new Float64Array(n); let s = 0, k = 0, i = 0; while (i < n) { s += a[i]; ${step} i++ } return s + k }`
    const [counted, plain] = ['k++;', ''].map(step => enteredLoopOps(parseWat(compile(src(step), { optimize, wat: true })), [[64]]))
    is(counted, plain, `the operators of the loops entered at ${optimize}, with the count and without it`)
    // rounds that only count are none: the nest runs its outer loop alone
    // (a count of no known value: the module's)
    const given = (step) => `let calls = 0
      export let f = (n) => { const a = new Float64Array(n); let s = 0; for (let i = 0; i < n; i++) { ${step} s += a[i] } return s + calls }`
    const [seen, bare] = ['calls++;', ''].map(step => enteredLoopOps(parseWat(compile(given(step), { optimize, wat: true })), [[64]]))
    is(seen, bare, `the operators of the loops entered at ${optimize}, with a count of the module's and without it`)
    const nest = 'export let f = (n, m) => { let k = 0; for (let i = 0; i < n; i++) for (let j = 0; j < m; j++) k = (k + 3) | 0; return k }'
    const { runs: [{ ret, loops }] } = runEntered(parseWat(compile(nest, { optimize, wat: true })), [['f', [5, 1000]]])
    const rounds = [...loops.values()].reduce((a, k) => a + k, 0)
    ok(ret === 15000 && rounds <= 5, `a nest that only counts at ${optimize}: ${ret} in ${rounds} rounds of any loop, its outer loop's five at most`)
    const win = (loops) => `export let f = (src, dst, w, h, r) => { for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { let s = 0, c = 0; ${loops} dst[y * w + x] = s / c } return dst[0] }
      export let make = (n) => new Float64Array(n)`
    const inFor = win('for (let j = y - r; j <= y + r; j++) for (let i = x - r; i <= x + r; i++) { if (j >= 0 && j < h && i >= 0 && i < w) { s += src[j * w + i]; c++ } }')
    const inWhile = win('let j = y - r; while (j <= y + r) { let i = x - r; while (i <= x + r) { if (j >= 0 && j < h && i >= 0 && i < w) { s += src[j * w + i]; c++ } i++ } j++ }')
    const [f, w] = [inFor, inWhile].map(text => compile(text, { optimize }).length)
    ok(Math.abs(f - w) <= w * 0.15, `a window at ${optimize}: ${f} bytes in a for, ${w} in a while`)
  }
})
