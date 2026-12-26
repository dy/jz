// A population of calls whose arguments hold a spread, each answering what Node answers at every
// level (ECMA-262 13.3.8.1): every way to call a function, over lists with a spread at each place
// and an argument after it (an array's, a string's, a literal's own items, one of them a hole),
// over bodies that read a parameter as a word, an index, a bound, a type, a text, over arrays of
// none to four values.
//
// How many values stand before an argument after a spread is known only as the call runs. The
// compiler pairs an argument's place with the parameter of that place (its kind, its range, a
// constant, its presence), so prepare leaves no argument after a spread (src/ast.js placedArgs).
// It was taken for the parameter at its own place in the written list: `f(...[x, 700], 3)` of
// `(a, b) => (b | 0) + a` answered 4 for 701, by every way to call a function of the program.
//
// Every pair of the grid's sides is met by one program at least; a wider grid (19,710 programs) was
// run whole when the rule was written.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const BODIES = {
  'a word': '(b | 0) + a * 7 + c', 'compared': '(b > 10 ? a : b)', 'an index': '(t[b] === undefined ? -1 : t[b])', 'told apart': '(b === 3 ? 1 : b === undefined ? 2 : c === 3 ? 4 : 5)',
  'a type': "typeof b + typeof c", 'a sum': 'a + b + c', 'a text': '`${a},${b},${c}`', 'in a range': '(b >= 0 && b < 8 ? b : -c)', 'a length': '(b == null ? -1 : b.length)',
  'a bound': '(() => { let s = 0; for (let i = 0; i < b && i < 1000; i++) s += c; return s })()',
}
const LISTS = ['...xs, 3', 'x, ...xs, 3', '...xs', '...xs, ...ys', '...xs, 3, ...ys', '...[], 3', '...[, x], 3', 'x, ...[x,, 4], 3', '1, ...xs, 2.5', "...'ab', 3", '...ta, 3', "...xs, 'q'"]
const ARRAYS = ['[x, 700]', '[x, 0.5]', '[x]', '[]', "[x, 'pq']", '[x, undefined, 5]', '[x, 4, 5, 6]']

// [what stands before the export, the call], `ARGS` the list
const plain = b => `const F = (a, b, c) => ${b}`
const two = b => `${plain(b)}\nconst G = (a, b, c) => c`
const CALLS = {
  'a function': b => [plain(b), 'F(ARGS)'],
  'defaults': b => [`const F = (a, b = 5, c = 6) => ${b}`, 'F(ARGS)'],
  'a rest parameter': b => [`const F = (a, b, ...r) => { const c = r.length; return ${b} }`, 'F(ARGS)'],
  'two calls': b => [plain(b), "[F(ARGS), F(1, 4, 5)].join('|')"],
  'a closure': b => [`const make = (k) => (a, b, c) => [k, ${b}].join('|')\nconst F = make(1)`, 'F(ARGS)'],
  'a local closure': b => ['', `(() => { const F = (a, b, c) => [x, ${b}].join('|'); return F(ARGS) })()`],
  'a table of arrows': b => [`const T = { one: (a, b, c) => ${b}, two: (a, b, c) => c }`, "T[x > 1 ? 'two' : 'one'](ARGS)"],
  'a table of functions': b => [`${two(b)}\nconst T = { one: F, two: G }`, "T[x > 1 ? 'two' : 'one'](ARGS)"],
  'a table of arrows by a name': b => [`const T = { one: (a, b, c) => ${b}, two: (a, b, c) => c }`, "(() => { let k = x > 1 ? 'two' : 'one'; return T[k](ARGS) })()"],
  "an object's method": b => [`const O = { k: 1, m(a, b, c) { return ${b} } }`, 'O.m(ARGS)'],
  "a class's method": b => [`class K { constructor() { this.k = 1 } m(a, b, c) { return ${b} } }`, 'new K().m(ARGS)'],
  'a static method': b => [`class K { static m(a, b, c) { return ${b} } }`, 'K.m(ARGS)'],
  'a constructor': b => [`class K { constructor(a, b, c) { this.v = ${b} } }`, 'new K(ARGS).v'],
  'super': b => [`class B { constructor(a, b, c) { this.v = ${b} } }\nclass K extends B { constructor(xs, ys, ta, x) { super(ARGS) } }`, 'new K(xs, ys, ta, x).v'],
  "a function's property": b => [`const F = () => 0\nF.m = (a, b, c) => ${b}`, 'F.m(ARGS)'],
  'call': b => [plain(b), 'F.call(null, ARGS)'],
  'apply': b => [plain(b), 'F.apply(null, [ARGS])'],
  'bind': b => [plain(b), 'F.bind(null, 9)(ARGS)'],
  'an optional call': b => [plain(b), 'F?.(ARGS)'],
  'an optional member': b => [`const O = { k: 1, m(a, b, c) { return ${b} } }`, '(x > 1 ? O : undefined)?.m(ARGS)'],
  'a generator': b => [`function* F(a, b, c) { yield ${b} }`, 'F(ARGS).next().value'],
  'an array returned': b => [`const F = (a, b, c) => [${b}, a]`, 'F(ARGS)[0]'],
  'a recursion': b => [`const F = (n, a, b, c) => n ? F(n - 1, a, b, c) : ${b}`, 'F(2, ARGS)'],
  'an argument ahead': b => [`const F = (n, a, b, c) => ${b}`, 'F(x, ARGS)'],
  'a function chosen': b => [two(b), '(x > 1 ? F : G)(ARGS)'],
}

const GRID = []
for (const [by, make] of Object.entries(CALLS)) for (const [body, b] of Object.entries(BODIES)) for (const list of LISTS) for (const xs of ARRAYS) {
  if (!/xs|ys/.test(list) && xs !== ARRAYS[0]) continue
  const [ahead, call] = make(b).map(s => s.replace('ARGS', list))
  GRID.push({ name: `${by}, ${body}, (${list}), xs = ${xs}`, sides: [by, body, list, xs], args: [[1], [2.5]],
    src: `const t = new Uint8Array([9, 8, 7, 6, 5, 4, 3, 2])\n${ahead}\nexport let f = (x) => { const xs = ${xs}, ys = [x, 9], ta = Float64Array.of(x, 0.5); return ${call} }` })
}

test(sampled('spread arguments: each argument is the parameter its place in the whole list names'), () => {
  population('spread arguments', everyPair(GRID), { configs: [0, 'size', 'speed'], own: ['t', 'F', 'G', 'T', 'K', 'B', 'O', 'make'], chunk: 6 })
})
