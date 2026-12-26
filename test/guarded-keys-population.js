// A population of keys a guard bounds, each program answering what Node answers at every level: a
// key made in twenty ways, a guard spelled in ten, a bound that is a literal, a constant or the
// array's length, over arrays of four makings, under thirteen uses of the key. The values it is
// called with stand inside the bound, on it and past it: whole, a fraction, NaN, an infinity, -0.
//
// A guard's range is a fact of an integer. A fraction inside it is no value of it and names no
// element (ECMA-262 10.4.2, 10.4.5), and a NaN passes every guard that leaves (`if (j < 0 || j >=
// n) return`). The range was taken for either (src/compile/flow-types.js): a read of a plain
// array with no test of its bounds took the word ahead of the elements, 155 of 7,480 checks of a
// sample of the wider grid (13,920 programs), which ran whole when the rule was written.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const MADE = {
  'x': 'x', 'a number of x': '+x', 'twice x': 'x * 2', 'a sum': 'x + 0.5', 'a third': 'x / 3', 'a remainder': 'x % 8', 'floor': 'Math.floor(x)', 'round': 'Math.round(x * 3)', 'ceil': 'Math.ceil(x)',
  'a word': 'x | 0', 'abs': 'Math.abs(x)', 'min': 'Math.min(x, 7)', 'min of a floor': 'Math.min(Math.floor(x), 7)', 'a difference of floors': 'Math.floor(x) - Math.floor(y)', 'twice a floor': 'Math.floor(x) * 2',
  'a choice': 'x > 3 ? Math.floor(x) : 0', 'a call': 'same(x)', 'a typed element': 'held[1]', 'an element': 'list[1]', 'a field': 'rec.k',
}
const BOUND = { 'a literal': '8', 'a constant': 'N', 'the length': 'a.length' }
const GUARD = {
  'both hold': (n, use) => `if (j >= 0 && j < ${n}) { ${use} } return -5`,
  'either leaves': (n, use) => `if (j < 0 || j >= ${n}) return -5; ${use}`,
  'not both': (n, use) => `if (!(j >= 0 && j < ${n})) return -5; ${use}`,
  'not either': (n, use) => `if (!(j < 0 || j >= ${n})) { ${use} } return -5`,
  'past both ends': (n, use) => `if (j > -1 && j <= ${n} - 1) { ${use} } return -5`,
  'nested': (n, use) => `if (j >= 0) { if (j < ${n}) { ${use} } } return -5`,
  'the bound first': (n, use) => `if (0 <= j && ${n} > j) { ${use} } return -5`,
  'each leaves': (n, use) => `if (j < 0) return -5; if (j >= ${n}) return -6; ${use}`,
  'an arm': n => `const v = j >= 0 && j < ${n} ? a[j] : -5; return v === undefined ? -1 : v`,
  'the other arm': n => `const v = j < 0 || j >= ${n} ? -5 : a[j]; return v === undefined ? -1 : v`,
}
const ARMS = /arm$/
const MIX = 'let s = 0; for (let i = 0; i < 8; i++) s = s * 3 + b[i]; return s'
const USE = {
  'read': 'const v = a[j]; return v === undefined ? -1 : v', 'read in a sum': 'return a[j] + 1', 'read with the next': 'return a[j] * 2 + (a[j + 1] === undefined ? 100 : a[j + 1])',
  'stored': `const b = MAKE; b[j] = 9; ${MIX}`, 'added to': `const b = MAKE; b[j] += 9; ${MIX}`,
  'a loop to it': 'let s = 0; for (let i = 0; i < j; i++) s += a[i]; return s', 'a loop from it': 'let s = 0; for (let i = j; i < 8; i++) s += a[i] ?? 100; return s',
  'a word': 'return (j | 0) + j', 'a divisor': 'return 17 % (j + 1)', 'a shift': 'return (j << 2) + j', 'compared': 'return j === 1 ? 10 : j === 2 ? 20 : 30', 'a square': 'return j * j - j', 'a text': "return '' + j",
}
const ARRAYS = { 'a Float64Array': 'new Float64Array(8)', 'an Int32Array': 'new Int32Array(8)', 'a filled array': 'new Array(8).fill(0)', 'a literal': '[1, 4, 7, 10, 13, 16, 19, 22]' }
const VALUES = [1, 2.5, NaN, 0.25, -0.5, 6.999999999, 7.5, 3, Infinity, -0, 0.5]

const GRID = []
for (const [made, m] of Object.entries(MADE)) for (const [guard, g] of Object.entries(GUARD)) for (const [bound, n] of Object.entries(BOUND)) for (const [array, a] of Object.entries(ARRAYS)) for (const [use, u] of Object.entries(USE)) {
  if (ARMS.test(guard) && use !== 'read') continue
  // (a fraction names a property of a plain array, which jz's hold none of: README, "Where behaviour differs")
  if (!array.endsWith('Array') && u.includes('MAKE')) continue
  // (the array is not in the program's text)
  if (!/a\[|b\[/.test(u) && (array !== 'a Float64Array' || bound === 'the length')) continue
  GRID.push({ name: `${made}, ${guard}, ${bound}, ${array}, ${use}`, sides: [made, guard, bound, array, use], args: VALUES.map(x => [x, 1]),
    src: `const N = 8, held = new Float64Array(2), list = [0, 0], rec = { k: 0, m: 1 }, A = ${a}\nconst same = (v) => v\nfor (let i = 0; i < 8; i++) A[i] = i * 3 + 1\nexport let f = (x, y) => { const a = A; held[1] = x; list[1] = x; rec.k = x; const j = ${m}; ${g(n, u.replaceAll('MAKE', a))} }` })
}

test(sampled('guarded keys: a fraction or a NaN past a guard names no element, an integer its own'), () => {
  population('guarded keys', everyPair(GRID), { configs: [0, 'size', 'speed'], own: ['N', 'held', 'list', 'rec', 'A', 'same'], chunk: 6 })
})
