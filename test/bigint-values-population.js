// A BigInt beside null, undefined, a Number or a string, wherever a value may stand: each
// program answers what Node answers. jz carries a BigInt alone in a place as its raw 64 bits
// and one that may stand beside another kind as a box, so every place, and every reader of it,
// must agree which of the two it holds: a raw word read as a value prints the Number of its
// bits, a box read as a word the bits of its address.
//
// Three populations: a field, an element or a binding of every sort written from a value of two
// kinds and read every way; an expression that may be missing (a call, a read past the end, an
// empty list's `pop`, an assignment) of each primitive kind under `typeof`, String and a test;
// and the value of an assignment expression (ECMA-262 13.15.2: an assignment's value is the
// value it stored, a logical one's the operand it kept or stored). The values stay under 2^63,
// jz's BigInt (README).
//
// On the tree before the fixes this came with (main 56277f758), of the wider grids these are
// taken from: 3,072 of 49,920 answers differed through the first, 1,068 of 64,800 through the
// second and 10,877 of 63,856 through the third.
import test from 'tst'
import { levels } from './_matrix.js'
import { modules, sampled } from './_population.js'

const configs = levels(0, true, 3, 'size')
const exportsOf = (uses, form) => Object.entries(uses).map(([name, use]) => form(name, use)).join('\n')

// Held in a place, for n = 0..3.
const TWO_KINDS = {
  number: '(n & 1 ? BigInt(n) * 3n : n * 1.5)', string: `(n & 1 ? BigInt(n) * 3n : 's' + n)`, null: '(n & 1 ? BigInt(n) * 3n : null)',
  undefined: '(n & 1 ? BigInt(n) * 3n : undefined)', literal: '(n & 1 ? 5n : n * 1.5)',
}
const PLACE = {   // [setup, the read]
  field: v => [`const o = { a: n, v: ${v}, b: 2 };`, 'o.v'], stored: v => [`const o = { v: 0n }; o.v = ${v};`, 'o.v'],
  shapes: v => [`const w = ${v}; const o = n & 1 ? { v: w } : { v: w, k: 1 };`, 'o.v'],
  listed: v => [`const L = [{ v: ${v} }, { v: 1.5 }, { v: 2n }]; const o = L[n % 3];`, 'o.v'], nested: v => [`const o = { p: { v: ${v} } };`, 'o.p.v'],
  made: v => [`const o = mk(${v});`, 'o.v'], instance: v => [`const o = new C(${v});`, 'o.v'], element: v => [`const o = [${v}, 1];`, 'o[0]'],
  map: v => [`const o = new Map(); o.set('v', ${v});`, `o.get('v')`], keyed: v => [`const o = { v: ${v} }; const key = n > 9 ? 'w' : 'v';`, 'o[key]'],
  spread: v => [`const q = { v: ${v} }; const o = { ...q, z: 1 };`, 'o.v'], pattern: v => [`const { v: x0 } = { v: ${v} };`, 'x0'],
  argument: v => [`const o = { v: ${v} };`, 'rd(o)'], captured: v => [`const o = { v: ${v} }; const get = () => o.v;`, 'get()'], module: v => [`M.v = ${v};`, 'M.v'],
}
const OWN_SHAPES = {   // a layout a kind, or two of one layout
  shapes: ['const o = n & 1 ? { v: BigInt(n) } : { v: n * 1.5, k: 1 };', 'o.v'], layout: ['const o = n & 1 ? { v: BigInt(n) } : { v: n * 1.5 };', 'o.v'],
  absent: ['const o = n & 1 ? { v: BigInt(n) } : { k: 1 };', 'o.v'],
}
const READ = {
  shown: E => `const e = ${E}; return typeof e === 'bigint' ? 'g' + e : 'z'`, text: E => `const e = ${E}; return String(e)`,
  equal: E => `const e = ${E}; return (e === 5n) + ',' + (e === 3n) + ',' + (e == 3) + ',' + (e === 1.5)`,
  arithmetic: E => `const e = ${E}; return typeof e === 'bigint' ? String(e * 2n + 1n) + (e > 4n) : 'n'`, host: E => `const e = ${E}; return e`,
  store: E => `const e = ${E}; const h = { w: e, x: 0 }; return typeof h.w + String(h.w)`, pass: E => `return kindOf(${E})`,
  loop: E => `let s = ''; for (let i = 0; i < 2; i++) { const e = ${E}; s += typeof e === 'bigint' ? e + 1n : 'x' } return s`,
  nullish: E => `const e = ${E} ?? 9n; return typeof e + String(e)`, again: E => `return typeof ${E} === 'bigint' ? 'g' + ${E} : 'z'`,
}
const HOLDERS = `const M = { v: 0 }
const mk = (v) => ({ v, t: 1 })
class C { constructor(v) { this.v = v } }
const rd = (o) => o.v
const kindOf = (x) => typeof x + ':' + String(x)
`
const read = ([setup, E]) => HOLDERS + exportsOf(READ, (name, use) => `export let ${name} = (n) => { ${setup} ${use(E)} }`)
const held = [
  ...Object.entries(TWO_KINDS).flatMap(([kind, v]) => Object.entries(PLACE).map(([place, of]) => ({ name: `a BigInt or ${kind} in ${place}`, src: read(of(v)) }))),
  ...Object.entries(OWN_SHAPES).map(([name, of]) => ({ name: `a BigInt and a Number, ${name}`, src: read(of) })),
]
test(sampled(`bigint values: ${held.length} modules of a BigInt beside another kind in a place, against Node`), () => modules('bigint values, held', held, { configs, args: [[0], [1], [2], [3]] }))

// Missing past some n. (A body too large to splice keeps the call a call.)
const WORK = 'let s = 0; for (let i = 0; i < n; i++) { if (i % 3 === 0) s += i; else if (i % 5 === 0) s -= i * 2; else s ^= i; for (let j = 0; j < i; j++) s += j & s } '
const KIND = {   // [a value of n and s, two literals, a typed array and its elements]
  bigint: ['BigInt(n) + BigInt(s)', '5n', '6n', 'BigInt64Array', '5n, 6n, 7n'], boolean: ['n + s > 1', 'true', 'false'],
  number: ['n * 1.5 + s', '1.5', '2', 'Float64Array', '1.5, 2, 3'], string: [`'s' + n + s`, `'a'`, `'b'`],
}
const FROM = {   // [the module's, setup, the expression]
  direct: (v, m) => [`const g = (n) => { ${WORK} if (n > 2) return ${m}; return ${v[0]} }`, '', 'g(n)'],
  closure: (v, m) => ['', `const k = n * 2; const g = (n) => { ${WORK} s += k; if (n > 2) return ${m}; return ${v[0]} };`, 'g(n)'],
  table: (v, m) => [`const T = [(n) => { ${WORK} if (n > 2) return ${m}; return ${v[0]} }, (n) => n > 1 ? ${m} : ${v[1]}]`, '', 'T[n & 1](n)'],
  method: (v, m) => [`class C { constructor(k) { this.k = k } g(n) { ${WORK} if (n > this.k) return ${m}; return ${v[0]} } }`, 'const o = new C(2);', 'o.g(n)'],
  getter: (v, m) => [`class C { constructor(n) { this.n = n } get g() { const n = this.n; ${WORK} if (n > 2) return ${m}; return ${v[0]} } }`, 'const o = new C(n);', 'o.g'],
  typed: v => v[3] && [`const A = new ${v[3]}([${v[4]}])`, '', 'A[n]'], typedAt: v => v[3] && [`const A = new ${v[3]}([${v[4]}])`, '', 'A.at(n)'],
  map: (v, m) => [`const M = new Map([[0, ${v[1]}], [1, ${m}], [2, ${v[2]}]])`, '', 'M.get(n)'],
  pop: v => ['', `const L = n > 1 ? [] : [${v[1]}, ${v[2]}];`, 'L.pop()'], shift: v => ['', `const L = n > 1 ? [] : [${v[1]}, ${v[2]}];`, 'L.shift()'],
  element: v => [`const L = [${v[1]}, ${v[2]}]`, '', 'L[n]'], find: v => [`const L = [${v[1]}, ${v[2]}]`, '', 'L.find((x, i) => i === n)'],
  optional: v => ['', `const o = n > 1 ? null : { v: ${v[1]} };`, 'o?.v'], dictionary: v => ['', `const o = {}; o['a' + n] = ${v[1]};`, `o['a' + (n > 1 ? 9 : n)]`],
  module: (v, m) => [`let q = ${v[1]}; const setQ = (n) => { ${WORK} q = n > 1 ? ${m} : ${v[2]}; return s }`, 'setQ(n);', 'q'],
  assigned: (v, m) => ['', 'let q;', `(q = n > 1 ? ${m} : ${v[2]})`], chosen: (v, m) => ['', '', `(n > 1 ? ${m} : ${v[2]})`],
}
const ASK = {
  name: E => `typeof ${E}`, bigint: E => `typeof ${E} === 'bigint' ? 1 : 0`, boolean: E => `typeof ${E} != 'boolean' ? 1 : 0`, missing: E => `typeof ${E} === 'undefined' ? 1 : 0`,
  object: E => `typeof ${E} === 'object' ? 1 : 0`, held: E => `(() => { const e = ${E}; return typeof e + String(e) })()`, nullish: E => `${E} == null ? 1 : 0`,
  text: E => `String(${E})`, truth: E => `${E} ? 1 : 0`,
  cases: E => `(() => { switch (typeof ${E}) { case 'bigint': return 1; case 'boolean': return 2; case 'undefined': return 3; case 'object': return 4; default: return 5 } })()`,
}
// (null of one pair, undefined of the next)
const absent = Object.entries(KIND).flatMap(([kind, v], k) => Object.entries(FROM).flatMap(([from, of], i) => {
  const m = (k + i) % 2 ? 'null' : 'undefined', parts = of(v, m)
  return parts ? [{ name: `a ${kind} or ${m} from ${from}`, src: `${parts[0]}\n${exportsOf(ASK, (name, use) => `export let ${name} = (n) => { ${parts[1]} return ${use(parts[2])} }`)}` }] : []
}))
test(sampled(`bigint values: ${absent.length} modules of an expression that may be missing, against Node`), () => modules('bigint values, missing', absent, { configs, args: [[0], [1], [2], [3], [4]] }))

// The value of an assignment.
const STORED = {   // [what the target holds, what is assigned]
  bigint: ['5n', 'BigInt(n) + 2n'], null: ['5n', '(n > 1 ? null : 6n)'], string: ['5n', `(n > 1 ? 's' + n : 6n)`],
  overNull: ['null', '(n > 1 ? 7n : null)'], call: ['5n', 'g(n)'],
}
const TARGET = {   // [setup, the target]
  local: i => [`let q = ${i};`, 'q'], captured: i => [`let q = ${i}; const bump = () => { q = 9n };`, 'q'],
  field: i => [`const o = { v: ${i} };`, 'o.v'], element: i => [`const a = [${i}, 0];`, 'a[0]'], module: i => [`Q = ${i};`, 'Q'],
}
const ASSIGN = {
  set: (t, v) => `(${t} = ${v})`, nullish: (t, v) => `(${t} ??= ${v})`, or: (t, v) => `(${t} ||= ${v})`, and: (t, v) => `(${t} &&= ${v})`, chain: (t, v) => `(z = ${t} = ${v})`,
  add: (t, v, k) => k === 'bigint' && `(${t} += ${v})`, after: (t, v, k) => k === 'bigint' && `${t}++`, before: (t, v, k) => k === 'bigint' && `--${t}`,
}
const TAKE = {
  bound: E => `const e = ${E}; return typeof e + String(e)`, kind: E => `return typeof ${E}`, text: E => `return String(${E})`, push: E => `const h = [0]; h.push(${E}); return typeof h[1] + String(h[1])`,
  equal: E => `return ${E} === 6n ? 1 : 0`, host: E => `return ${E}`, target: (E, t) => `const e = ${E}; return typeof ${t} + String(${t}) + (e === ${t}) + (e == ${t})`, truth: E => `return ${E} ? 1 : 0`,
}
const TOP = `let Q = 0n
const g = (n) => { ${WORK} if (n > 2) return null; return BigInt(s) + 4n }
`
const assigned = Object.entries(STORED).flatMap(([kind, [i, v]]) => Object.entries(TARGET).flatMap(([target, of]) => Object.entries(ASSIGN).flatMap(([how, form]) => {
  const [setup, t] = of(i), E = form(t, v, kind)
  return E ? [{ name: `${how} of a BigInt or ${kind} to a target ${target}`, src: TOP + exportsOf(TAKE, (name, use) => `export let ${name} = (n) => { let z; ${setup} ${use(E, t)} }`) }] : []
})))
test(sampled(`bigint values: ${assigned.length} modules of an assignment's value, against Node`), () => modules('bigint values, assigned', assigned, { configs, args: [[0], [1], [2], [3]] }))
