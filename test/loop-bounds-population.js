// A loop's test reads its bound each round, as JavaScript does. Two bounds that are no array's length: an object's own
// `length`, `size` or `byteLength`, which may be any value (a clip's length in seconds), and the length of a view of a
// buffer the program resizes, which shrinks under the loop.
//
// Prepare wrote `i < x.length` as `i < (x.length | 0)` for every x, so a loop up to 2.5 ended at 2, one up to Infinity
// ran no round, and a clip of 0.6 s played none (src/prepare/handlers.js `for`). And a length read once stood for a
// view's to the loop's end (src/compile/emit/control-flow.js immutableLenBound, src/summary/index.js keepsLength): the
// elements past the new end were read out of the buffer's old bytes.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const NAMES = ['length', 'size', 'byteLength']
const VALUES = { 'a fraction': 'm / 2', 'past 2^31': 'm * 1e9', 'past 2^32': '4294967296 + m', 'Infinity': 'Infinity', 'below zero': '-m / 4', 'NaN': '0 / 0', 'undefined': 'undefined', 'null': 'null', 'a text': "'' + m", 'a boolean': 'm > 1', 'a word': 'm' }
const MADE = {
  'a literal': (k, v) => ['', `const o = { ${k}: ${v} }`], 'an instance': (k, v) => [`class C { constructor(x) { this.${k} = x } }\n`, `const o = new C(${v})`],
  'a getter': (k, v) => ['', `const o = { get ${k}() { return ${v} } }`], 'an argument, an array beside it': (k, v) => [`const pick = (a, b) => a.${k} === 1234 ? b : a\n`, `const o = pick({ ${k}: ${v} }, [1, 2])`],
}
const ROUND = "{ if (r++ > 6) break; s = s + i + ',' }"
const LOOPS = {
  'up to': e => `for (let i = 0; i < ${e}; i++) ${ROUND}`, 'up to and at': e => `for (let i = 0; i <= ${e}; i++) ${ROUND}`, 'from below zero': e => `for (let i = -2; i < ${e}; i++) ${ROUND}`,
  'by quarters': e => `for (let i = 0; i < ${e}; i += 0.25) ${ROUND}`, 'the bound first': e => `for (let i = 0; ${e} > i; i++) ${ROUND}`, 'in a while': e => `let i = 0; while (i < ${e}) { if (r++ > 6) break; s = s + i + ','; i++ }`,
  'by large steps': e => `for (let i = 0; i < ${e}; i += 1000000000) ${ROUND}`, 'down from': e => `for (let i = ${e}; i > 0; i--) ${ROUND}`,
}
const OWN = NAMES.flatMap(k => Object.entries(VALUES).flatMap(([value, v]) => Object.entries(MADE).flatMap(([made, make]) => Object.entries(LOOPS).map(([form, loop]) => {
  const [top, decl] = make(k, v)
  return { name: `${made}'s ${k}, ${value}, ${form}`, sides: [k, value, made, form], args: [[5], [1], [0], [8]], src: `${top}export let f = (m) => { ${decl}; let s = '', r = 0; ${loop(`o.${k}`)} return s + r }` }
}))))

test(sampled("loop bounds: an object's own length is any value"), () => {
  population("own lengths", everyPair(OWN), { configs: [0, 'size', 'speed'], own: ['C', 'pick'], chunk: 6 })
})

const VIEWS = { 'the whole buffer': c => `new ${c}(b)`, 'a count of it': c => `new ${c}(b, 0, 6)`, 'from an offset': c => `new ${c}(b, 8)` }
const USES = {
  'a text': "s = s + String(t[I]) + ',';", 'its type': "s = s + typeof t[I] + ',';", 'a sum': 'h = h + t[I];', 'a store': "t[I] = 9; s = s + t.length + ',';", 'a default': "s = s + (t[I] ?? 'gone') + ',';",
  'held': "const v = t[I]; s = s + (v === undefined ? 'gone' : v) + ',';", 'a sum of words': 'h = (h + (t[I] | 0)) | 0;',
}
const WALKS = {
  'moved ahead': (u, mv) => `for (let i = 0; i < t.length; i++) { ${mv('i')} ${u('i')} }`, 'moved after': (u, mv) => `for (let i = 0; i < t.length; i++) { ${u('i')} ${mv('i')} }`,
  'by a length held': (u, mv) => `const n = t.length; for (let i = 0; i < n; i++) { ${mv('i')} ${u('i')} }`, 'in a while': (u, mv) => `let i = 0; while (i < t.length) { ${mv('i')} ${u('i')} i++ }`,
  'a cursor beside': (u, mv) => `let p = 0; for (let i = 0; i < t.length; i++) { ${mv('i')} ${u('p')} p += 2; if (p >= t.length) p = 1 }`, 'moved in an outer round': (u, mv) => `for (let r = 0; r < 3; r++) { ${mv('r')} for (let i = 0; i < t.length; i++) { ${u('i')} } }`,
  'moved past the inner loop': (u, mv) => `for (let r = 0; r < 3; r++) { for (let i = 0; i < t.length; i++) { ${u('i')} } ${mv('r')} }`, 'to a literal': (u, mv) => `for (let i = 0; i < 6; i++) { ${mv('i')} ${u('i')} }`,
  'down': (u, mv) => `for (let i = t.length - 1; i >= 0; i--) { ${mv('(t.length - 1 - i)')} ${u('i')} }`,
}
const MOVES = {
  'here': [k => `if (${k} === m) b.resize(z);`], 'in a function': [k => `if (${k} === m) mv(b, z);`, 'const mv = (x, z) => { x.resize(z) }\n'], 'in a closure': [k => `if (${k} === m) h2();`, '', 'const h2 = () => { b.resize(z) };'], 'nowhere': [() => ''],
}
const RESIZED = ['Float64Array', 'Int32Array', 'Uint8Array'].flatMap(ctor => Object.entries(VIEWS).flatMap(([view, make]) => Object.entries(USES).flatMap(([use, u]) => Object.entries(WALKS).flatMap(([walk, w]) =>
  Object.entries(MOVES).map(([move, [mv, top = '', own = '']]) => ({ name: `${ctor}, ${view}, ${use}, ${walk}, ${move}`, sides: [ctor, view, use, walk, move], args: [[1, 24], [2, 8], [0, 0], [1, 96], [9, 8]],
    src: `${top}export let f = (m, z) => { const b = new ArrayBuffer(48, { maxByteLength: 96 }); const t = ${make(ctor)}; ${own} for (let i = 0; i < t.length; i++) t[i] = i + 1; let s = '', h = 0; ${w(i => u.replaceAll('I', i), mv)} return s + h + '|' + t.length }` }))))))

test(sampled('loop bounds: a view of a buffer that moves is as long as the buffer leaves it'), () => {
  population('resized views', everyPair(RESIZED), { configs: [0, 'size', 'speed'], own: ['mv'], chunk: 6 })
})
