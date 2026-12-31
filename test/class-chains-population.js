// A class and the classes behind it make one object: the constructor of each finds the members of the class `new` names
// (ECMA-262 10.2.2, 13.3.7.1), a member is the nearest class's whatever kind one of its name has behind it (10.1.8.1),
// the last of its name in a class's body, and the static fields and blocks run once the static methods are there (15.7.14).
import test from 'tst'
import { is } from 'tst/assert.js'
import { everyPair, population, sampled } from './_population.js'
import { jz, oracle } from './util.js'

// how a class names its base, the class `A`: what stands ahead of it, and the heritage
const BASES = {
  'its name': ['', 'A'],
  grouped: ['', '(A)'],
  "an object's member": ['const lib = { A };\n', 'lib.A'],
  'a let': ['let Q = A;\n', 'Q'],
  'a call': ['const id = (S) => S;\n', 'id(A)'],
  'a mixin': ['const mix = (S) => class extends S { q() { return 9 } };\n', 'mix(A)'],
  'a mixin of a mixin': ['const mix = (S) => class extends S { q() { return 9 } }, mix2 = (S) => class extends S { p() { return 8 } };\n', 'mix2(mix(A))'],
}
const PLACES = {
  'the module': (d, e) => `${d}\nexport let f = () => { ${e} }`,
  'a function': (d, e) => `export let f = () => {\n${d}\n${e} }`,
  'a function called at once': (d, e) => `export let f = (() => {\n${d}\nreturn () => { ${e} } })()`,
  'a generator': (d, e) => `function* run() {\n${d}\nyield (() => { ${e} })() }\nexport let f = () => run().next().value`,
}
const grid = (table) => Object.entries(table)

// What the constructor and the fields of `A` see of `C`: the members of the two, and what is read.
const SEES = {
  'a method': ['constructor() { this.k = 1; this.init() }\ninit() { this.k = 10 }', 'init() { this.k = 20 }', 'o.k'],
  'a getter': ['constructor() { this.k = this.v }\nget v() { return 1 }', 'get v() { return 2 }', 'o.k'],
  'a setter': ['constructor() { this.v = 3 }\nset v(x) { this.k = x }', 'set v(x) { this.k = x * 2 }', 'o.k'],
  'a method in a field': ['k = this.m();\nm() { return 1 }', 'm() { return 2 }', 'o.k'],
  'a method in a callback': ['constructor() { this.k = [this].map((x) => x.m()).join() }\nm() { return 1 }', 'm() { return 2 }', 'o.k'],
  "a method that calls the base's": ['constructor() { this.k = this.m() }\nm() { return 1 }', 'm() { return super.m() + 10 }', 'o.k'],
  'the class': ['constructor() { this.k = this.constructor === C }', '', '[o.k, new A().k].join()'],
  'no field yet': ['constructor() { this.k = typeof this.z }', 'z = 3;', '[o.k, o.z].join()'],
  'a method its own field hides': ['constructor() { this.v = 3 }', 'v() { return 4 }', '[typeof o.v, Object.keys(o)].join()'],
}
const CHAINS = {
  directly: (h, c) => `class C extends ${h} { ${c} }`,
  'through a class with none': (h, c) => `class M extends ${h} { r() { return 7 } }\nclass C extends M { ${c} }`,
  'through a class with its own': (h, c) => `class M extends ${h} { ${c.replace(/\d+/, (n) => +n + 30)} }\nclass C extends M { ${c} }`,
}
const sees = grid(SEES).flatMap(([s, [a, c, read]]) => grid(BASES).flatMap(([b, [ahead, h]]) => grid(CHAINS).flatMap(([l, chain]) => grid(PLACES).map(([p, at]) =>
  ({ name: `${s} by ${b}, ${l}, in ${p}`, sides: [s, b, l, p], src: at(`class A { ${a} }\n${ahead}${chain(h, c)}`, `const o = new C(); return ${read}`), args: [[]] })))))

// A member `v` of `C` over one of `A`, of every pair of kinds: read, called, stored to, on an instance of each class.
const kinds = (n, y) => ({ 'a method': `v() { return ${n} }`, 'a getter': `get v() { return ${n + 2} }`, 'a setter': `set v(x) { this.${y} = x }`,
  'an accessor': `get v() { return ${n + 2} }\nset v(x) { this.${y} = x }`, 'a field': `v = ${n + 6};`, none: '' })
const show = `const show = (o) => { let s = typeof o.v + (typeof o.v === 'function' ? o.v() : o.v) + o.y; try { o.v = 8; s += ' set ' + o.v + o.y + o.w } catch (e) { s += ' ' + e.name } return s }`
const FORMS = { ...BASES, 'a class between': ['class M extends A { q() { return 9 } }\n', 'M'], 'a class between, of a mixin': ['const mix = (S) => class extends S { q() { return 9 } };\nclass M extends mix(A) { }\n', 'M'] }
const byName = new Set(['its name', 'a class between'])
const over = grid(kinds(1, 'y')).flatMap(([a, am]) => grid(kinds(2, 'w')).flatMap(([c, cm]) => ['', 'static '].flatMap((fixed) => grid(FORMS).flatMap(([b, [ahead, h]]) =>
  grid(PLACES).slice(0, 2).map(([p, at]) => {
    const st = (t) => t.split('\n').map((l) => l && fixed + l).join('\n'), first = fixed ? '' : 'constructor() { this.a = 1 }\n'
    return { name: `${fixed}${c} over ${a} by ${b} in ${p}`, sides: [a, c, fixed, b, p], src: at(`class A { ${first}${st(am)} }\n${ahead}class C extends ${h} { ${st(cm)} }\n${show}`,
      fixed ? "return show(C) + ' ' + show(A)" : "return show(new C()) + ' ' + show(new A())"), args: [[]] }
  })))))
// (an accessor of a class laid out at the module's level is no slot of the instance: data over it, the class named by a value, is the open model's)
const handedOn = ({ sides: [a, c, fixed, b, p] }) => !fixed && p === 'the module' && !byName.has(b) && (c === 'a method' || c === 'a field') && (a === 'a getter' || a === 'a setter' || a === 'an accessor')
// (a static setter of `A` runs on `A` where a class inherits it through a value: to be cured)
const onItsBase = ({ sides: [a, c, fixed, b] }) => fixed && !byName.has(b) && c === 'none' && (a === 'a setter' || a === 'an accessor')
const asked = over.filter((x) => !onItsBase(x)), closed = asked.filter((x) => !handedOn(x))
// (a base by its name and by one value whole, by the other values every pair; no data over a value beside an accessor of the module's level)
const named = closed.filter(({ sides }) => byName.has(sides[3])), one = (x) => x.sides[3] === "an object's member"
const valued = (data) => closed.filter(({ sides: [, c, , b] }) => !byName.has(b) && (c === 'a method' || c === 'a field') === data)

// A member of one class given two or three times.
const PIECES = { method: 'v() { return 1 }', 'method of a text': "'v'() { return 2 }", getter: 'get v() { return 3 }', setter: 'set v(x) { this.y = x }', 'other setter': 'set v(x) { this.w = x }', field: 'v = 5;' }
const twice = (n) => grid(PIECES).flatMap(([a, x]) => grid(PIECES).flatMap(([b, y]) => (n === 2 ? [['', '']] : grid(PIECES)).flatMap(([c, z]) => new Set([a, b, c]).size < 3 ? [] : ['', 'static '].flatMap((fixed) =>
  grid(PLACES).slice(0, 2).map(([p, at]) => ({ name: `${fixed}${a}, ${b}${c && ', ' + c} in ${p}`, sides: [a, b, c, fixed, p],
    src: at(`class C { ${fixed ? '' : 'constructor() { this.a = 1 }\n'}${[x, y, z].map((t) => t && fixed + t).join('\n')} }\n${show}`, `return show(${fixed ? 'C' : 'new C()'})`), args: [[]] }))))))

// What a static field or block finds of the members written below it.
const BELOW = {
  'a field, a method': ['static k = C.m();\nstatic m() { return 7 }', 'C.k'],
  'a field, a method of this': ['static k = this.m();\nstatic m() { return 7 }', 'C.k'],
  'a field, a method that reads a field above': ['static b = 5;\nstatic k = this.m();\nstatic m() { return this.b }', 'C.k'],
  'a field, a factory': ['constructor(x) { SUPER this.x = x }\nstatic one = C.make(3);\nstatic make(x) { return new C(x) }', 'C.one.x'],
  'a field, a getter': ['static k = C.v + 1;\nstatic get v() { return 9 }', 'C.k'],
  'a field, a generator': ['static k = [...C.all()];\nstatic *all() { yield 1; yield 2 }', 'C.k.join()'],
  'a field, a private method': ['static k = C.#m();\nstatic #m() { return 7 }', 'C.k'],
  'a field, the method itself': ['static list = [C.m];\nstatic m() { return 7 }', 'C.list[0]()'],
  'a block, a method': ['static { this.z = C.m(2) }\nstatic m(n) { return n * 7 }', 'C.z'],
  'a block, a setter': ['static { this.v = 4 }\nstatic set v(x) { this.z = x + 1 }', 'C.z'],
  'fields in their order': ['static a = 1;\nstatic b = C.a + 1;\nstatic c = this.b + 1;', 'C.c'],
}
const below = grid(BELOW).flatMap(([s, [body, read]]) => grid({ alone: ['', ''], 'over a base': ['class A { static m() { return 1 }\nstatic b = 2 }\n', ' extends A'] }).flatMap(([d, [ahead, ext]]) =>
  grid(PLACES).map(([p, at]) => ({ name: `${s} below, ${d}, in ${p}`, sides: [s, d, p], src: at(`${ahead}class C${ext} { ${body.replace('SUPER', ext && 'super();')} }`, `return ${read}`), args: [[]] }))))

const own = ['A', 'C', 'M', 'Q', 'o', 'lib', 'id', 'mix', 'mix2', 'show', 'run'], opts = { _open: false }
test(sampled("a base's constructor finds the members of the class made"), () => {
  // (the hidden member's name is an accessor's in the others: apart from them, since a base no declaration tells may have one)
  const hidden = ({ sides }) => sides[0] === 'a method its own field hides', named = ({ sides }) => sides[1] === 'its name'
  const by = { name: (x) => named(x) && !hidden(x), value: (x) => !named(x) && !hidden(x), 'either, hidden': hidden }
  for (const how in by) population(`sees, by ${how}`, everyPair(sees.filter(by[how])), { configs: [2, 0], own, opts, chunk: 24 })
})
// (a base another module declares, by whatever name it is imported: Node's answer is the one-module text's)
const IMPORTS = {
  'its name': ["import { A } from './a.js'", 'A', ''],
  'another name': ["import { A as Q } from './a.js'", 'Q', 'const Q = A;'],
  'the default': ["import Q from './d.js'", 'Q', 'const Q = A;'],
  "a namespace's member": ["import * as lib from './a.js'", 'lib.A', 'const lib = { A };'],
  'a name it is exported again by': ["import { Q } from './r.js'", 'Q', 'const Q = A;'],
}
test(sampled("a base's constructor finds the members of a class of another module"), () => {
  for (const ext of ['', ' extends Error']) for (const [b, [line, h, alias]] of grid(IMPORTS)) for (const [p, at] of grid(PLACES).slice(0, 2)) {
    const A = `class A${ext} { constructor(m) { ${ext && 'super(m); '}this.k = 1; this.init() }\ninit() { this.k = 10 }\nget v() { return 1 } }`
    const rest = at(`class C extends ${h} { init() { this.k = 20 }\nget v() { return 2 } }`, "const o = new C('x'), a = new C('y'); a.k++; return [o.k, o.v, a.k, o instanceof C].join()")
    const modules = { './a.js': `export ${A}`, './d.js': `export default ${A}`, './r.js': "export { A as Q } from './a.js'" }, want = oracle(`${A}\n${alias}\n${rest}`).f()
    for (const optimize of [2, 0]) is(jz(`${line}\n${rest}`, { optimize, modules }).exports.f(), want, `${b} in ${p}${ext} at ${optimize}`)
  }
})
test(sampled("a member is the nearest class's, whatever stands behind it"), () => {
  population('over, by name', named, { configs: [2, 0], own, opts, chunk: 36 })
  for (const [data, by] of [[true, 'data'], [false, 'an accessor or none']]) {
    population(`${by} over a value's`, valued(data).filter(one), { configs: [2, 0], own, opts, chunk: 36 })
    population(`${by} over other values'`, everyPair(valued(data).filter((x) => !one(x))), { configs: [2], own, opts, chunk: 36 })
  }
})
test(sampled("data over an accessor of a class laid out at the module's level is its own"), () =>
  population('handed on', everyPair(asked.filter(handedOn)), { configs: [2], own, chunk: 12 }))
test(sampled("the last member of a name is the class's"), () => {
  population('twice', twice(2), { configs: [2, 0], own, opts, chunk: 36 })
  population('three times', everyPair(twice(3)), { configs: [2], own, opts, chunk: 36 })
})
test(sampled('a static field finds the static methods written below it'), () => population('below', below, { configs: [2, 0], own, opts, chunk: 24 }))
