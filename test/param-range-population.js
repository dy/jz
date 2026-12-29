// A population of numbers a call or a test bounds, each program answering what Node answers at every
// level. The first grid is of recursions: a test that ends them, the step that hands the next argument
// on, the frame that does it (a tail call, a head call, a trip through one or two more functions, a
// tree), what the body does with the parameter where a word reads otherwise than a number, and how it is
// first called. The second is of a local a test bounds and the same path writes again: fourteen tests,
// thirty-four ways to write it, over an array the numbers past the test run out of.
//
// The hull of a parameter is what its calls hand it, a recursion's own call among them, and settles at a
// constant the function tests it against or at the word's end (src/summary/index.js settleArgs). What a
// test says of a local ends where the local is written: kept past the write, it took `a[x]` for an
// element that is there, 89 of 1,896 checks of a sample of the wider grid, while the rule was written.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

// a test ends the recursion, a step hands the next argument on
const UP = ['n + 1', 'n + 2', '1 + n', 'n + 1 | 0'], DOWN = ['n - 1', 'n - 2', 'n >> 1', 'n - 1 | 0', 'n / 2 | 0', '-(-n + 1)']
const FREE = ['n * 2', '-n', 'n + 7', 'n - 7', '3 - n - (d & 1)', 'n % 5', '-(n % 5)', 'n * 0.5', 'Math.floor(n / 2)', 'd & 1 ? n + 1 : n - 1']
const STEPS = { 'n < 9': UP, 'n <= 9': UP, 'n !== 9': UP, 'n > 0': DOWN, 'n >= 0': DOWN, 'n !== 0': DOWN, 'n': DOWN, 'd < 40': FREE, 'n > -9 && n < 60': FREE }
const USE = {
  'summed': 's + n', 'its sign': 's + (Object.is(n, -0) ? 1000 : 1)', 'an index': 's + (T[n] ?? 7)', 'an element written': '(T[n & 15] += n, s + n)',
  'shifted': 's + (n << 3) + (n >>> 1) % 97', 'a text': 's + String(n).length', 'joined to a text': "s + ('' + n + '|').length",
}
const CALL = {
  'a literal': ['go(5, 0, 0)', [3]], 'any word': ['go(k | 0, 0, 0)', [0, 1, 5, -3]], 'a mask': ['go(k & 7, 0, 0)', [0, 3, 7]], 'any number': ['go(k, 0, 0)', [0, 4, 2.5, -0]],
  'below zero': ['go(-(k & 3), 0, 0)', [0, 2]], 'a loop': ['calls()', [1]],
}
const FRAME = {
  'a tail call': (h, st, u) => `const go = (n, d, s) => { if (${h}) { if (d < 45) return go(${st}, d + 1, ${u}) } return s }`,
  'a head call': (h, st, u) => `const go = (n, d, s) => { if (d > 45 || !(${h})) return s; const r = go(${st}, d + 1, 0); return r + (${u}) }`,
  'by one more': (h, st, u) => `const go = (n, d, s) => { if (d > 45 || !(${h})) return s; return hop(${st}, d + 1, ${u}) }\nconst hop = (n, d, s) => go(n, d, s + 1)`,
  'by two more': (h, st, u) => `const go = (n, d, s) => hop(n, d, s)\nconst hop = (n, d, s) => { const m = s + 1; return end(n, d, m) }\nconst end = (n, d, s) => { if (d > 45 || !(${h})) return s; return go(${st}, d + 1, ${u}) }`,
  'a tree': (h, st, u) => `const go = (n, d, s) => { if (d > 6 || !(${h})) return s; return go(${st}, d + 1, ${u}) + go(${st}, d + 2, 1) }`,
}
const RECURSIONS = []
for (const [frame, of] of Object.entries(FRAME)) for (const [head, steps] of Object.entries(STEPS)) for (const step of steps) for (const [use, u] of Object.entries(USE)) for (const [call, [first, ks]] of Object.entries(CALL))
  RECURSIONS.push({ name: `${frame}, while ${head}, ${step}, ${use}, ${call}`, sides: [frame, `${head}; ${step}`, use, call], args: ks.map(k => [k]),
    src: `const T = [3, 1, 4, 1, 5, 9, 2, 6, 5, 3, 5, 8, 9, 7, 9, 3]\n${of(head, step, u)}\nconst calls = () => { let r = 0; for (let i = 0; i < 4; i++) r += go(i, 0, 0); return r }\nexport let f = (k) => { for (let i = 0; i < 16; i++) T[i] = i; return ${first} }` })

const INIT = { 'a mask': 'let x = n & 7', 'a mask on one path': 'let x = 0; if (n & 1) x = n & 7', 'written twice': 'let x = 7; x = n & 7', 'a loop': 'let x = 0; for (let j = 0; j < (n & 7); j++) x = j' }
const TEST = ['x < 3', 'x <= 2', '3 > x', 'x === 2', 'x !== 7', '!(x > 2)', 'x > 4', 'x >= 5', '!(x < 5)', 'x', '!x', 'x === 0', 'x < 3 && x > 0', '!(x < 3 || x > 5)']
const WRITE = [
  '', 'x = 7', 'x = x + 1', 'x++', '--x', 'x += 4', 'x ^= 5', '{ x = m & 7 }', 'if (m & 1) x = 6', 'for (let k = 0; k < 2; k++) x = k + 5', 'while (x < 6) x++',
  '[x] = [7]', '({ x } = { x: 6 })', 'x ||= 7', 'x &&= 7', 'x ??= 7', 'const y = (x = 6)', 'm = (x = 5, 1)', 'try { x = 6; if (m > 100) throw 1 } catch (e) { x = 5 }',
  'do { x = (x + 3) & 7 } while (x & 4)', 'switch (m & 1) { case 0: x = 6; break; default: x = 7 }', 'const h = () => { x = 6 }; h()', 'const h = () => { x = 6 }; [1].forEach(h)',
  'const o = { h() { x = 6 } }; o.h()', 'const o = { get h() { x = 6; return 1 } }; m = o.h', 'if (m & 1) { const h = () => { x = 6 }; h() }', 'm = (x = 6) && x < 3 ? 1 : 2',
  'if (x < 2 && (x = 6)) m = 1', 'if ((x = 6) < 2 || x > 100) m = 1', 'let q = x; q = 7; x = q', 'for (x = 3; x < 6; x++) m++', 'for (const v of [4, 5, 6]) x = v', 'for (x of [4, 5, 6]) m++', 'x = a[x] - 6',
]
const PLACE = {
  'an arm': (init, t, w) => `${init}; if (${t}) { ${w}; return a[x] * 100 + x } return a[x] * 1000 - x`,
  'past a guard': (init, t, w) => `${init}; let s = 0; if (!(${t})) return -1; ${w}; s = a[x]; return s * 10 + x`,
  'a round': (init, t, w) => `${init}; let s = 0; for (let r = 0; r < 3; r++) { if (${t}) { s = s * 31 + a[x]; ${w} } s += a[x] ?? 5; } return s * 10 + x`,
}
const WRITTEN = []
for (const [made, init] of Object.entries(INIT)) for (const t of TEST) for (const w of WRITE) for (const [place, of] of Object.entries(PLACE))
  WRITTEN.push({ name: `${made}, ${t}, ${w || 'nothing'}, ${place}`, sides: [made, t, w, place], args: [[0, 0], [1, 1], [2, 0], [3, 5], [5, 2], [7, 7]], src: `const a = [10, 11, 12]\nexport let f = (n, m) => { ${of(init, t, w)} }` })

test(sampled('param range: a recursion answers what Node answers whatever its test, its step, its frame and its first call'), () => {
  population('recursions', everyPair(RECURSIONS), { configs: [0, 'size', 'speed'], own: ['T', 'go', 'hop', 'end', 'calls'], chunk: 6 })
})
test(sampled('param range: what a test says of a local ends where the local is written'), () => {
  population('written past a test', everyPair(WRITTEN), { configs: [0, 'size', 'speed'], own: ['a'], chunk: 6 })
})
