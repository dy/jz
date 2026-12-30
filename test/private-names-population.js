// A private name is the class's that declares it: one spelled the same in the class deriving it, in a class written inside it
// or beside it is another (ECMA-262 15.7.14), and no string is one.
import test from 'tst'
import { population, sampled } from './_population.js'

// what a class `C` declares under `#x`, and what a method of it reads
const MEMBERS = {
  'a field': (v) => [`#x = ${v};`, () => '(this.#x += 1)'],
  'a method': (v) => [`#x() { return ${v} }`, () => 'this.#x()'],
  'a getter': (v) => [`get #x() { return ${v} }`, () => 'this.#x'],
  'an accessor': (v) => [`#y = ${v};\nget #x() { return this.#y }\nset #x(v) { this.#y = v * 2 }`, () => '(this.#x += 1)'],
  'a static field': (v) => [`static #x = ${v};`, (C) => `(${C}.#x += 1)`],
  'a static method': (v) => [`static #x() { return ${v} }`, (C) => `${C}.#x()`],
}
const RELATIONS = {
  derived: ([ma, ra], [mb, rb]) => [`class A { ${ma}\na() { return ${ra('A')} } }\nclass B extends A { ${mb}\nb() { return ${rb('B')} } }`,
    'const o = new B(); return [o.a(), o.b(), o.a(), new A().a(), new B().b()].join()'],
  'derived by a class of a derived one': ([ma, ra], [mb, rb]) => [`class A { ${ma}\na() { return ${ra('A')} } }\nclass M extends A { }\nclass B extends M { ${mb}\nb() { return ${rb('B')} } }`,
    'const o = new B(); return [o.b(), o.a(), o.b(), new M().a()].join()'],
  'written inside': ([ma, ra], [mb, rb]) => [`class A { ${ma}\na() { return ${ra('A')} }\nmake() { class B { ${mb}\nb() { return ${rb('B')} } } return new B() } }`,
    'const o = new A(), p = o.make(); return [o.a(), p.b(), o.a(), p.b()].join()'],
  'inside, reading both': ([ma, ra], [mb, rb]) => [`class A { ${ma}\n#z = 7;\na() { return ${ra('A')} }\nmake() { const me = this; class B { ${mb}\nb() { return ${rb('B')} + me.#z } } return new B() } }`,
    'const o = new A(), p = o.make(); return [o.a(), p.b(), o.a()].join()'],
  beside: ([ma, ra], [mb, rb]) => [`class A { ${ma}\na() { return ${ra('A')} } }\nclass B { ${mb}\nb() { return ${rb('B')} } }`,
    'const o = new A(), p = new B(); return [o.a(), p.b(), o.a(), p.b()].join()'],
}
const PLACES = {
  'the module': (d, e) => `${d}\nexport let f = () => { ${e} }`,
  'a function': (d, e) => `export let f = () => {\n${d}\n${e} }`,
}
const both = Object.entries(MEMBERS).flatMap(([a, ma]) => Object.entries(MEMBERS).flatMap(([b, mb]) => Object.entries(RELATIONS).flatMap(([rel, form]) =>
  Object.entries(PLACES).map(([place, at]) => ({ name: `${b} ${rel} ${a} in ${place}`, sides: [a, b, rel, place], src: at(...form(ma(10), mb(20))), args: [[]] })))))

// A name's text as a string: a property of its own, listed as any; a private one is in no list.
const TEXT = {
  "a store under a name's text": ['class A { #x = 1; a() { return this.#x } }', "const o = new A(); o['#x'] = 9; return [o.a(), o['#x'], Object.keys(o)].join()"],
  "a read under a name's text": ['class A { #x = 1; a() { return this.#x } }', "const o = new A(), k = '#' + 'x'; return [o.a(), o[k], k in o, Object.hasOwn(o, k)].join()"],
  'a property of the text beside it': ["class A { #x = 1; '#x' = 2; a() { return this.#x * 10 + this['#x'] } }", 'const o = new A(); return [o.a(), Object.keys(o), JSON.stringify(o)].join()'],
  'a method of the text beside it': ["class A { #x() { return 1 } '#x'() { return 2 } a() { return this.#x() * 10 + this['#x']() } }", 'return new A().a()'],
  'a property of the text alone': ["class A { '#x' = 2; a() { return this['#x'] } }", 'const o = new A(); return [o.a(), Object.keys(o), JSON.stringify(o)].join()'],
  'an object of the text': ['', "const o = { '#x': 3, y: 4 }; return [o['#x'], Object.keys(o), JSON.stringify(o)].join()"],
  'an object of the text stored to under a key': ['', "const o = { '#x': 3, y: 4 }, ks = ['#x', 'y']; o[ks[0]] = 'text'; return [typeof o['#x'], o['#x'] === 'text', o['#x']].join()"],
  'a list of an instance': ['class A { #x = 1; y = 2; a() { return this.#x } }\nclass B extends A { #x = 3; z = 4; b() { return this.#x } }', 'const o = new B(); return [Object.keys(o), JSON.stringify(o), Object.entries(o).length, o.a(), o.b()].join()'],
  "a class of the library's": ["class A extends EventTarget { #listeners = 5; a() { return this.#listeners } }", "const o = new A(); let n = 0; o.addEventListener('t', () => { n++ }); o.dispatchEvent(new Event('t')); return [o.a(), n].join()"],
}
const texts = Object.entries(TEXT).flatMap(([form, [d, e]]) => Object.entries(PLACES).map(([place, at]) =>
  ({ name: `${form} in ${place}`, sides: [form, place], src: at(d, e), args: [[]] })))
// Which objects have the name.
const has = Object.entries(MEMBERS).filter(([a]) => !a.startsWith('a static')).flatMap(([a, ma]) => Object.entries(PLACES).map(([place, at]) =>
  ({ name: `${a} in ${place}`, sides: [a, place], src: at(`class A { ${ma(1)[0]}\nstatic is(o) { return #x in o } }\nclass B extends A { ${ma(2)[0]}\nstatic is(o) { return #x in o } }\nclass C { ${ma(3)[0]}\nstatic is(o) { return #x in o } }`,
    "const l = [new A(), new B(), new C(), {}, { '#x': 1 }, A]; return l.map((o) => [A.is(o), B.is(o), C.is(o)].join()).join(' ')"), args: [[]] })))

const own = ['A', 'B', 'C', 'M', 'o', 'p', 'l', 'me']
test(sampled("a private name is its class's alone"), () => population('both', both, { configs: [2, 0], opts: { _open: false }, own, chunk: 36 }))
test(sampled('a private name is no string'), () => population('texts', texts, { configs: [2, 0], own, chunk: 6 }))
test(sampled('a private name is in the objects of its class'), () => population('has', has, { configs: [2], own, chunk: 8 }))
