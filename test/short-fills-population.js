// An array filled by a loop of a few rounds, with values of every kind, in every place such a loop stands.
//
// A loop of up to eight rounds is written out round by round where it is emitted (src/compile/emit/control-flow.js
// unrollSmallConstFor), each round a copy of the body. The summary told a store that builds its array with nothing but
// Numbers by the store's own node, a copy had none, and was taken for one that needs no growth: `xs[i] = 's' + i` of an
// empty array wrote past its room and left it with length 0.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const VALUES = {
  'numbers': 'i', 'fractions': 'i + 0.5', 'texts': "'s' + i", 'booleans': 'i > 1', 'records': '({ a: i })', 'arrays': '[i]', 'undefined': 'undefined', 'null': 'null', 'elements of a typed array': 't[i]', 'texts of its elements': "'t' + t[i]",
  'elements, one missing': 'u[i]', 'texts of those': "'u' + u[i]", 'a text or a number': "i > 1 ? 'x' : i", 'closures': '() => i', 'the array itself': 'xs.length',
}
const MADE = { 'none': '[]', 'two numbers': '[1, 2]', 'two texts': "['a', 'b']", 'a number and a text': "['a', 2]", 'two holes': 'new Array(2)', 'eight zeros': 'new Array(8).fill(0)' }
const LOOPS = {
  'four rounds': v => `for (let i = 0; i < 4; i++) xs[i] = ${v};`, 'up to and at': v => `for (let i = 0; i <= 3; i++) xs[i] = ${v};`, 'in a while': v => `{ let i = 0; while (i < 4) { xs[i] = ${v}; i++ } }`, 'down': v => `for (let i = 3; i >= 0; i--) xs[i] = ${v};`,
  'by two': v => `for (let i = 0; i < 6; i += 2) xs[i] = ${v};`, 'twice over': v => `for (let r = 0; r < 2; r++) for (let i = 0; i < 4; i++) xs[i] = ${v};`, 'two at a time': v => `for (let r = 0; r < 2; r++) for (let i = 0; i < 2; i++) xs[r * 2 + i] = ${v};`,
  'two loops': v => `for (let i = 0; i < 4; i++) xs[i] = ${v}; for (let i = 0; i < 6; i++) xs[i] = ${v};`, 'two stores': v => `for (let i = 0; i < 4; i++) { xs[i] = ${v}; xs[i + 1] = ${v} }`, 'in both arms': v => `for (let i = 0; i < 4; i++) { const q = t[i]; if (q > 1) xs[i] = ${v}; else xs[i] = ${v} }`,
  'under a test': v => `for (let i = 0; i < 4; i++) { const q = u[i]; if (q !== undefined) xs[i] = ${v} }`, 'of a list': v => `for (const i of [0, 1, 2, 3]) xs[i] = ${v};`, 'of a record\'s keys': v => `{ let i = 0; for (const k in { a: 1, b: 2, c: 3 }) { xs[i] = ${v}; i++ } }`,
  'up to a break': v => `for (let i = 0; i < 7; i++) { if (i > 3) break; xs[i] = ${v} }`, 'past a continue': v => `for (let i = 0; i < 5; i++) { if (i === 2) continue; xs[i] = ${v} }`, 'pushed': v => `for (let i = 0; i < 4; i++) xs.push(${v});`,
}
const SHOWN = {
  'length and an element': "xs.length + ':' + (typeof xs[3] === 'function' ? xs[3]() : String(xs[3]))", 'a JSON text': 'JSON.stringify(xs)', 'the last': 'typeof xs[xs.length - 1] + xs.length', 'each': "(() => { let s = ''; for (let k = 0; k < xs.length; k++) s += typeof xs[k] + ','; return s })()", 'by its walk': "xs.map(v => typeof v).join()",
}
const DATA = 'const t = new Float64Array([0.5, 1.5, 2.5, 3.5, 4.5, 5.5, 6.5]), u = [7, 8, 9];'
const PLACES = {
  'in a function': (lit, loop, sh) => `export let f = (n) => { ${DATA} const xs = ${lit}; ${loop} return String(${sh}) }`,
  'each round of another loop': (lit, loop, sh) => `export let f = (n) => { ${DATA} let out = ''; for (let z = 0; z < 2; z++) { const xs = ${lit}; ${loop} out += String(${sh}) } return out }`,
  'in a helper two arrays are handed to': (lit, loop, sh) => `const fill = (xs) => { ${DATA} ${loop} return xs }\nexport let f = (n) => { const xs = fill(${lit}); const ys = fill([]); return String(${sh}) + ys.length }`,
  'in a base class': (lit, loop, sh) => `class A { constructor(xs) { ${DATA} ${loop} this.s = ${sh} } }\nclass C extends A { constructor() { super(${lit}) } }\nclass B extends A { constructor() { super(${lit}) } }\nexport let f = (n) => { const c = new C(), b = new B(); return c.s + ',' + b.s }`,
  'kept past its call': (lit, loop, sh) => `let keep = null\nconst fill = (q) => { ${DATA} q.n = 1; const xs = ${lit}; ${loop} keep = xs; q.s = ${sh}; return q }\nexport let f = (n) => { const a = fill({ s: 0, n: 0 }), b = keep; fill({ s: 1, n: 1 }); return String(a.s) + '|' + b.length + '|' + keep.length }`,
  'at the module\'s level': (lit, loop, sh) => `${DATA.replace('const t', 'const TT').replace(', u', ', UU')}\nconst XS = ${lit}; ${loop.replace(/\bxs\b/g, 'XS').replace(/\bt\b/g, 'TT').replace(/\bu\b/g, 'UU')}\nexport let f = (n) => { const xs = XS; return String(${sh}) }`,
  'beside an array read in turn': (lit, loop, sh) => `export let f = (n) => { ${DATA} const xs = ${lit}, ys = [3, 1, 2]; let h = 0; ${loop} for (let i = 0; i < 3; i++) h += ys[i]; return String(${sh}) + h }`,
}
const GRID = Object.entries(VALUES).flatMap(([value, v]) => Object.entries(MADE).flatMap(([made, lit]) => Object.entries(LOOPS).flatMap(([form, loop]) => Object.entries(SHOWN).flatMap(([shown, sh]) => Object.entries(PLACES).map(([place, at]) => ({
  name: `${value} into ${made}, ${form}, ${place}: ${shown}`, sides: [value, made, form, shown, place], args: [[1]], src: at(lit, loop(v), sh) }))))))

test(sampled('short fills: an array a loop of a few rounds fills holds what it was given'), () => {
  population('short fills', everyPair(GRID), { configs: [0, 'size', 'speed'], own: ['fill', 'keep', 'A', 'B', 'C', 'TT', 'UU', 'XS'], chunk: 6 })
})
