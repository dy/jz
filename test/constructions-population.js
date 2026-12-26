// A class's constructor is one body, and each `new` may hand it another kind: a string and an array, a Map and an
// object with methods of its own. What the body does with it, by a method they share or a spread, answers for each
// construction what that kind answers.
//
// The summary walks such a body once a construction (src/summary/index.js initContexts) and kept what a walk found by
// the node, so the last walk's word stood for all: `x.concat(1)` of a string was given the array's kind, and its length
// was read out of the text's bytes, or past the end of memory.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

const OWN = "length: 7, size: 9, concat: () => 5, slice: () => 'q', split: () => 6, map: () => 'm', filter: () => 8, indexOf: () => 'io', includes: () => 'in', at: () => 'at', join: () => 13, get: () => 'g', has: () => 14, flat: () => 15, reverse: () => 16, with: () => 18, toString: () => 'obj', a: 'z'"
const KINDS = {
  'a text': "'abc,d'", 'numbers': '[1, 2, 3]', 'texts': "['x', 'y']", 'rows': '[[1, 2], [3, 4]]', 'a typed array': 'new Float64Array([1.5, 2, 3])', 'bytes': 'new Uint8Array([7, 8])', 'a Map': "new Map([['k', 1], ['l', 2]])", 'a Set': 'new Set([4, 5])',
  'an object with members of its own': `({ ${OWN} })`, 'an instance': 'new Own()', 'a number': '12.5', 'a record': "({ a: 1, b: 'c' })", 'a dictionary': "mk('a', 5)",
}
const S = ['a text'], A = ['numbers', 'texts', 'rows'], T = ['a typed array', 'bytes'], M = ['a Map'], Z = ['a Set'], O = ['an object with members of its own', 'an instance'], ALL = Object.keys(KINDS)
// what the body does with its argument, and the kinds that have it
const OPS = {
  'x.concat(1)': [...S, ...A, ...O], "x.concat('z')": [...S, ...A, ...O], 'x.slice(1)': [...S, ...A, ...T, ...O], 'x.slice()': [...S, ...A, ...T, ...O], "x.split(',')": [...S, ...O], 'x.map(v => v)': [...A, ...T, ...O], 'x.filter(v => v)': [...A, ...T, ...O],
  'x.indexOf(2)': [...S, ...A, ...T, ...O], "x.includes('b')": [...S, ...A, ...T, ...O], 'x.at(1)': [...S, ...A, ...T, ...O], 'x.at(9)': [...S, ...A, ...T, ...O], "x.join('-')": [...A, ...T, ...O], "x.get('k')": [...M, ...O], 'x.has(4)': [...M, ...Z, ...O],
  'x.flat()': [...A, ...O], 'x.reverse()': [...A, ...T, ...O], 'x.with(0, 9)': [...A, ...T, ...O], 'x.length': ALL, 'x.size': ALL, 'x[0]': ALL, 'x[9]': ALL, 'Object.keys(x)': ALL, 'Array.from(x)': [...S, ...A, ...T, ...M, ...Z], '[...x]': [...S, ...A, ...T, ...M, ...Z],
  'x + 1': ALL, 'x * 2': ALL, 'x || 3': ALL, 'x.length ? x : 5': ALL, "typeof x === 'string' ? x.length : x": ALL, 'same(x)': ALL, 'ap(v => v.length, x)': ALL, 'JSON.stringify(x)': ALL, 'Array.isArray(x)': ALL,
  '({ ...x })': ALL, '({ ...x, d: 4 })': ALL, '({ a: 2, ...x })': ALL, "({ ...x, ...mk('b', 8) })": ALL,
}
const USES = {
  'a text': 'String(r)', 'its type': 'typeof r', 'its length': "r == null ? 'none' : r.length", 'a sum': 'r + 1', 'its first': "r == null ? 'none' : r[0]", 'a compare': 'r === 5', 'is it an array': 'Array.isArray(r)', 'a JSON text': 'JSON.stringify(r)', 'a member': "r == null ? 'none' : typeof r.a + r.a",
}
const FORMS = {
  'in the constructor': (op, use) => `class A { constructor(x) { const r = ${op}; this.v = ${use} } }`,
  'kept in a field': (op, use) => `class A { constructor(x) { this.r = ${op}; const r = this.r; this.v = ${use} } }`,
  'in a base class': (op, use) => `class B { constructor(x) { const r = ${op}; this.v = ${use} } }\nclass A extends B { constructor(x) { super(x); this.w = 1 } }`,
  'in a method the constructor calls': (op, use) => `class A { constructor(x) { this.v = this.of(x) } of(x) { const r = ${op}; return ${use} } }`,
  'in a field of its own': (op, use) => `class A { v; constructor(x) { let r = 0; r = ${op}; this.v = ${use} } }`,
}
const HEAD = `const mk = (k, v) => { const o = {}; o[k] = v; return o }, ap = (g, v) => g(v), same = (v) => v
class Own { constructor() { this.length = 3; this.a = 4 } concat() { return 21 } slice() { return 'own' } map() { return 22 } split() { return 23 } filter() { return 'f' } indexOf() { return 0 } includes() { return 1 } at() { return 25 } join() { return 'j' } get() { return 26 } has() { return 'h' } flat() { return 2 } reverse() { return 3 } with() { return 'w' } toString() { return 'Own' } }`
const GRID = Object.entries(OPS).flatMap(([op, kinds]) => Object.entries(USES).flatMap(([use, u]) => kinds.flatMap(a => kinds.filter(b => b !== a).flatMap(b => Object.entries(FORMS).map(([form, cls]) => ({
  name: `${op} ${form}, ${use}, of ${a} and ${b}`, sides: [op, use, a, b, form], args: [[]],
  src: `${HEAD}\n${cls(op, u)}\nexport let f = () => { const p = new A(${KINDS[a]}), q = new A(${KINDS[b]}); return String(p.v) + '|' + String(q.v) }` }))))))

test(sampled('constructions: one constructor handed two kinds answers for each'), () => {
  population('two kinds', everyPair(GRID), { configs: [0, 'size', 'speed'], own: ['mk', 'ap', 'same', 'Own', 'A', 'B'], chunk: 6 })
})
