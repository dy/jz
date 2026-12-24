// A class's accessors and fields under one name, and what a dispatcher answers.
//
// An instance's own property is found before its prototype's (ECMA-262 10.1.8.1
// OrdinaryGetWithOwnDescriptor steps 1-3, 10.1.9.2 OrdinarySetWithOwnDescriptor), and a field a
// class declares is an own property (7.3.34 DefineField, CreateDataPropertyOrThrow): a field
// declared under the name of an accessor or a method hides it, whichever class of the chain
// declares either. In a literal the later of two definitions of a name is the property
// (13.2.5.5 PropertyDefinitionEvaluation).
//
// A receiver no summary names reads through a dispatcher: a test for each class with the
// member, then the read as it is, which may answer what no getter of the name does.
import test from 'tst'
import { levels } from './_matrix.js'
import { population, sampled } from './_population.js'

const configs = levels(0, true, 3, 'size')

const MEMBER = {
  none: '', getter: 'get m() { return this.r + 1 }', setter: 'set m(v) { this.w = v }',
  pair: 'get m() { return this.r + 2 } set m(v) { this.w = v * 2 }', method: 'm() { return this.r + 3 }', field: 'm = 4;',
}
const overrides = Object.entries(MEMBER).flatMap(([base, b]) => Object.entries(MEMBER).map(([own, d]) => ({
  name: `a base's ${base} under a derived class's ${own}`, args: [[0], [1], [2], [3]],
  src: `class B { constructor(r) { this.r = r; this.w = 0 } ${b} }
class D extends B { ${d} }
class E extends D { x = 1 }
const mk = (n) => n === 0 ? new B(n) : n === 1 ? new D(n) : n === 2 ? new E(n) : { m: 7, r: n, w: 0 }
const show = (h) => { try { const v = h(); return typeof v === 'function' ? 'fn' : String(v) } catch (e) { return 'threw ' + e.name } }
export let f = (n) => { const o = mk(n), q = mk(n), u = mk(n); return show(() => o.m) + show(() => { q.m = 9; return 'ok' + q.w }) + show(() => q.m) + show(() => u.m()) + Object.keys(u).join() }`,
})))
test(sampled(`class accessors: ${overrides.length} pairs of a base's member and a derived class's of one name`), () =>
  population('class accessors, overrides', overrides, { configs, chunk: 12, own: ['B', 'D', 'E', 'mk', 'show', 'm'] }))

const oneName = [
  { name: 'a field before a getter of a class', args: [[0], [1]], src: `class A { m = 'field'; get m() { return 'getter' } }
export let f = (i) => new A().m + (i & 1 ? new A() : { m: 'plain' }).m` },
  { name: 'a data property after a getter of a literal', args: [[0]], src: `export let f = (i) => { const o = { get m() { return 'getter' }, m: 'data', q: i }; return o.m + Object.keys(o).join() }` },
  { name: 'a getter after a data property of a literal', args: [[0]], src: `export let f = (i) => { const o = { m: 'data', get m() { return 'getter' }, q: i }; return o.m + Object.keys(o).join() }` },
]
test('class accessors: a field and an accessor of one name in one class or one literal', () =>
  population('class accessors, one name', oneName, { configs, own: ['A', 'm'] }))

// A step reads and writes one reference (ECMA-262 13.4.2.1): the receiver is evaluated once, whatever the getter and
// the setter are lowered to, and its value is the old number's.
const STEP = { statement: r => `${r}.p++; return c.w * 100 + n`, postfix: r => `const v = ${r}.p++; return v * 10000 + c.w * 100 + n`, prefix: r => `const v = --${r}.p; return v * 10000 + c.w * 100 + n`, arm: r => `if (i >= 0) ${r}.p++; return c.w * 100 + n`, added: r => `const v = (${r}.p += 4); return v * 10000 + c.w * 100 + n` }
const RECEIVER = { name: 'o', member: 'h.o', element: 'xs[i]', 'element past a step': 'xs[n++]', choice: '(i >= 0 ? o : c)', call: 'mk()', 'call\'s element': 'all()[i]' }
const steps = Object.entries(STEP).flatMap(([how, step]) => Object.entries(RECEIVER).map(([recv, r]) => ({
  name: `a ${how} step of a ${recv}`, args: [[0]],
  src: `class P { constructor(w) { this.w = w } get p() { return this.w } set p(v) { this.w = v } }
let n = 0
const c = new P(3), h = { o: c }, xs = [c, new P(50)], mk = () => { n++; return c }, all = () => { n++; return xs }
export let f = (i) => { n = 0; c.w = 3; const o = c; ${step(r)} }`,
})))
test('class accessors: a step through an accessor evaluates its receiver once', () =>
  population('class accessors, steps', steps, { configs, own: ['P', 'c', 'h', 'xs', 'n', 'mk', 'all'] }))

// What the getter answers, and the plain field beside it: a dispatcher's answer is either's.
const GETS = { number: 'return 5', string: `return 'abcdefghijk'`, boolean: 'return this.k > 2', object: 'return { a: this.k, b: 2 }', array: 'return [this.k, 7]', map: 'return new Map([[1, this.k]])', typed: 'return new Float64Array([this.k, 3])', bigint: 'return 5n', missing: 'return null' }
const HOLDS = { number: 'i * 1.5', string: `'q' + i`, boolean: 'i > 3', object: '{ b: i, c: 3 }', array: '[i, i + 1]', set: 'new Set([i, 9])', typed: 'new Uint8Array([i, 4])', missing: 'null' }
const kinds = Object.entries(GETS).flatMap(([got, get]) => Object.entries(HOLDS).map(([held, v]) => ({
  name: `a getter of a ${got} beside a field of a ${held}`, args: [[0], [1], [2], [5]],
  src: `const show = (v) => v === null ? 'null' : typeof v === 'number' ? 'n' + v : typeof v === 'string' ? 's' + v : typeof v === 'boolean' ? 'b' + v : typeof v === 'bigint' ? 'g' + v
  : Array.isArray(v) ? 'a' + v.join('_') : v instanceof Map ? 'm' + v.get(1) : v instanceof Set ? 'S' + v.size : v instanceof Float64Array ? 'F' + v[0] + v.length : v instanceof Uint8Array ? 'U' + v[0] + v.length : 'o' + (v.a ?? '-') + (v.b ?? '-') + (v.c ?? '-')
class P { constructor(i) { this.k = i } get m() { ${get} } }
export let f = (i) => { const o = i & 1 ? new P(i) : { m: ${v}, k: i }; const v = o.m; const pad = [i, i * 2, i * 3]; return show(v) + pad[1] }`,
})))
test(sampled(`class accessors: ${kinds.length} pairs of what a getter answers and what a field of its name holds`), () =>
  population('class accessors, kinds', kinds, { configs, chunk: 12, own: ['P', 'show', 'm'] }))
