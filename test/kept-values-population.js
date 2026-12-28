// A value kept somewhere and read back is the value that was kept: an element past an array's end, which is undefined,
// in a field, a captured variable, an element, a module's variable; and a Number of any size in a variable that
// closures share.
//
// Two readers took the storage for the value. A local's own cell bore the variable's name with a pointer's type, so
// whatever asked "is this local a present word" (src/kind/val-type-of.js isPresentNumber) read the cell's address type
// and wrote a missing element as NaN. And a declaration given an element loaded without a check was taken for a present
// number wherever the load came from (src/compile/emit/dispatch.js presentElement): `const q = o.s` of a field that held
// undefined was "number".
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const COMMON = { 'its type': q => `typeof ${q}`, 'is it undefined': q => `${q} === undefined`, 'is it missing': q => `${q} == null`, 'a test': q => `${q} ? 1 : 2` }
const TEXT = { 'a text': q => `'' + ${q}` }, NUM = { ...TEXT, 'a default': q => `${q} ?? 7`, 'a sum': q => `${q} + 1`, 'or': q => `${q} || 5`, 'a word': q => `${q} | 0`, 'a JSON text': q => `JSON.stringify([${q}])` }
const KINDS = {
  'a number': ['[1, 2, 3]', NUM], 'an element of a typed array': ['new Float64Array([4, 5, 6])', NUM], 'a byte': ['new Uint8Array([4, 5, 6])', NUM], 'a boolean': ['[true, false, true]', { ...TEXT, 'a default': q => `${q} ?? 7`, 'not': q => `!${q}` }],
  'a text': ["['a', 'bc', 'd']", { ...TEXT, 'a default': q => `${q} ?? 7`, 'its length': q => `${q}?.length`, 'a join': q => `${q} + 'x'` }], 'a record': ['[{ x: 1 }, { x: 2 }, { x: 3 }]', { 'a member': q => `${q}?.x`, 'a member behind a test': q => `${q} ? ${q}.x : 'none'`, "a default's member": q => `(${q} ?? { x: 9 }).x` }],
  'an array': ['[[1], [2, 3], [4]]', { 'its length': q => `${q}?.length`, 'its first behind a test': q => `${q} ? ${q}[0] : 'none'`, 'is it an array': q => `Array.isArray(${q})` }], 'a closure': ['[() => 1, () => 2, () => 3]', { 'a call': q => `${q}?.()`, 'a call behind a test': q => `${q} ? ${q}() : 'none'` }],
}
// where V is kept, and how it is read
const KEPT = {
  "a field of an object kept": ['const o = { s: V, t: 1 }; keep = o;', 'keep.s'], "a local object's field": ['const o = { s: V, t: 1 };', 'o.s'], "a literal's field": ['const z = V;', '({ s: z, t: 1 }).s'], "a helper's object": ['const o = mk(V); keep = o;', 'o.s'],
  "an instance's field": ['const c = new C(V); held = c;', 'c.v'], 'its method': ['const c = new C(V); held = c;', 'c.get()'], 'a captured variable': ['let s = xs[0]; const g = () => { s = V }; g();', 's'], 'an element': ['const ys = [xs[0], V, xs[1]]; held = ys;', 'ys[1]'],
  'a pushed element': ['const ys = []; ys.push(V); ys.push(xs[0]); held = ys;', 'ys[0]'], "a module's variable": ['m = V;', 'm'], 'a Map': ["const w = new Map(); w.set('k', V); held = w;", "w.get('k')"], 'a field of a field': ['const o = { p: { s: V, t: 1 } }; keep2 = o;', 'keep2.p.s'],
}
// how it comes to a name: E the read, U the use of q
const READ = {
  'a const': 'const q = E; return U', 'a let given anew later': 'let q = E; if (n > 5) q = xs[0]; return U', 'a let given later': 'let q = xs[0]; q = E; return U', 'a const of each round': "let out = ''; for (let i = 0; i < 2; i++) { const q = E; out += (U) + ',' } return out",
  'a parameter': 'const h = (q) => U; return h(E)', "a function's parameter": 'return top(E)', 'a const a closure reads': 'const q = E; const h = () => U; return h()', "a parameter's default": 'const h = (q = E) => U; return h()', 'a name of a name': 'const p = E, q = p; return U',
}
const MISSING = Object.entries(KINDS).flatMap(([kind, [made, own]]) => Object.entries({ ...COMMON, ...own }).flatMap(([use, u]) => Object.entries(KEPT).flatMap(([kept, [set, get]]) => Object.entries(READ).flatMap(([read, text]) => ['9', '1', 'n'].map(at => ({
  name: `${kind}, ${kept} read by ${read}: ${use} of xs[${at}]`, sides: [`${kind}: ${use}`, kept, read, at], args: [[1], [9]],
  src: `let keep, keep2, held, m
class C { constructor(v) { this.v = v } get() { return this.v } }
const mk = (v) => ({ s: v, t: 2 }), top = (q) => ${u('q')}
export let f = (n) => { const xs = ${made}; ${set.replace(/\bV\b/g, `xs[${at}]`)} ${text.replace(/\bE\b/g, get).replace(/\bU\b/g, `(${u('q')})`)} }` }))))))

test(sampled('kept values: a missing element kept and read back is undefined'), () => {
  population('kept missing', everyPair(MISSING), { configs: [0, 'size', 'speed'], own: ['keep', 'keep2', 'held', 'm', 'C', 'mk', 'top'], chunk: 6 })
})

const NUMBERS = ['0', '-0', '1', '0.5', '-7', '2147483647', '2147483648', '3000000000', '-3000000000', '4503599627370497', '9007199254740991', '0 / 0', '1 / 0', 'xs[9]', 'xs[1]', 'n', 'n * 1e9', 'n / 3']
const USES = [
  "s + ','", 's + 1', 's * 2', 's * s', 's * q', 's - q', 's | 0', '(s + 1) | 0', '(s * 3) | 0', 's >>> 0', 's << 1', 's % 7', '7 % s', 's / 2', '-s', '!s', 's && 5', 's || 5', 's ?? 5', 's === q', 's === 3000000000', 's < q', 's < 100', 'typeof s', 's == null', 's === undefined',
  'Math.floor(s)', 'Math.abs(s)', 'Math.max(s, q)', 'Math.imul(s, 3)', 'Math.sign(s)', 'Math.round(s)', 'xs[s]', 'xs.at(s)', 'ta[s]', 'String(s)', '(+s).toFixed(1)', '[s, 1].join()', '(s++, s)', '(s += 1, s -= 1, s)', 's++', 's ? 1 : 2', 'Number.isNaN(s)', 'Number.isInteger(s)', '({ s }).s', 'JSON.stringify([s])', 'id(s)', 's > 2147483647', '(s + q) / 2', 's & 255', 's ^ q',
]
const CELLS = {
  'given and read in one closure': (v, u) => `let s = 0, q = 3; const g = () => { s = ${v}; return ${u} }; return g()`, 'given in one, read in another': (v, u) => `let s = 0, q = 3; const g = () => { s = ${v} }; const h = () => ${u}; g(); return h()`,
  'read in a loop': (v, u) => `let s = 0, q = 3, r = 0; const g = () => { for (let k = 0; k <= 2; k++) { r = ${u}; s = ${v} } return ${u} }; return g()`, 'given an argument': (v, u) => `let s = 1, q = 3; const g = (z) => { s = z; return ${u} }; g(2); return g(${v})`,
  'given in a loop': (v, u) => `let s = 0, q = 3; const g = (z) => { for (let k = 0; k < 2; k++) s = z; const r = ${u}; return r }; return [g(${v}), s].join('|')`, 'read outside': (v, u) => `let s = 0, q = 3; const g = () => { s = ${v} }; g(); return ${u}`,
}
const SHARED = NUMBERS.flatMap(v => USES.flatMap(u => Object.entries(CELLS).map(([cell, text]) => ({ name: `s = ${v}, ${cell}: ${u}`, sides: [v, u, cell], args: [[0], [5]], src: `const id = (x) => x\nexport let f = (n) => { const xs = [1, 2, 3], ta = new Float64Array([4, 5, 6]); ${text(v, u)} }` }))))

test(sampled('kept values: a variable closures share holds any Number'), () => {
  population('shared numbers', everyPair(SHARED), { configs: [0, 'size', 'speed'], own: ['id'], chunk: 12 })
})
