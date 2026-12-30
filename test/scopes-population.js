// What a function declares, takes and is called on is that function's own, in every form the source spells one.
import test from 'tst'
import { everyPair, population, sampled } from './_population.js'

// A body that declares for itself what stands around it too (`s`, `i`; `q` is the 5 around it), and its answer.
const OWN = {
  'a var': ['var s = q; s++;', 's'],
  'a var read past its block': ['if (q > 20) { var s = q }', 's === undefined ? -1 : s'],
  'a var read ahead of its store': ['const early = s === undefined; var s = 4;', 'early ? s : -1'],
  'a var of a loop': ['var s = 0; for (var i = 0; i < 3; i++) s += i;', 's * 10 + i'],
  "a var over a list's items": ['for (var s of [4, 5, 6]) if (s > q) break;', 's'],
  "a catch's var": ['try { throw 3 } catch (e) { var s = e }', 's'],
  "a pattern's vars": ['var { s, i } = { s: 3, i: 4 };', 's * 10 + i'],
  'a let': ['let s = 7; s++;', 's'],
  'a bare let': ['let s; s = 7;', 's'],
  'a function': ['function s(x) { return x + 1 }', 's(q)'],
  "a var a function in it steps": ['var s = 8; const i = () => s++; i();', 'i() + s'],
}
// Each form a function's body stands in: what declares it, and what reads the body's answer.
const FORMS = {
  "a literal's getter": (b, v) => [`const o = { get v() { ${b} return ${v} } };`, 'o.v'],
  "a literal's setter": (b, v) => [`const o = { r: 0, set w(x) { ${b} this.r = ${v} } }; o.w = 1;`, 'o.r'],
  'a getter under a computed key': (b, v) => [`const o = { get ['v' + q]() { ${b} return ${v} } };`, "o['v' + q]"],
  "a class's getter": (b, v) => [`class A { get v() { ${b} return ${v} } }`, 'new A().v'],
  "a class's setter": (b, v) => [`class A { constructor() { this.r = 0 } set w(x) { ${b} this.r = ${v} } }\nconst o = new A(); o.w = 1;`, 'o.r'],
  'a static getter': (b, v) => [`class A { static get v() { ${b} return ${v} } }`, 'A.v'],
  'a static block': (b, v) => [`class A { static r = 0; static { ${b} this.r = ${v} } }`, 'A.r'],
  "a function in a parameter's default": (b, v) => [`const h = (x, k = function () { ${b} return ${v} }) => k();`, 'h(1)'],
  "an arrow in a method's default": (b, v) => [`class A { m(x, k = () => { ${b} return ${v} }) { return k() } }`, 'new A().m(1)'],
  'an arrow in a computed key': (b, v) => [`const o = { get [(() => { ${b} return ${v} })()]() { return q } };`, 'Object.keys(o).join() + o[Object.keys(o)[0]]'],
  "a literal's generator": (b, v) => [`const o = { *w() { ${b} yield (${v}) } };`, '[...o.w()][0]'],
  "a literal's method": (b, v) => [`const o = { w() { ${b} return ${v} } };`, 'o.w()'],
}
const PLACES = {
  'the module': (d, e) => `let s = 100, i = 50, q = 5\n${d}\nexport let f = (n) => ${e}`,
  'a function': (d, e) => `export let f = (q) => { let s = 100, i = 50; ${d}\nreturn ${e} }`,
  'a function of vars': (d, e) => `export let f = (q) => { var s = 100, i = 50; ${d}\nreturn ${e} }`,
  'a function of its parameters': (d, e) => `const run = (q, s, i) => { ${d}\nreturn ${e} }\nexport let f = (n) => run(n, 100, 50)`,
  'a function of its arguments': (d, e) => `function run() { var s = 100, i = 50; const q = arguments[0]; ${d}\nreturn ${e} + arguments.length }\nexport let f = (n) => run(n, 0)`,
  'a method': (d, e) => `class M { constructor() { this.k = 5 } run() { let s = 100, i = 50, q = this.k; ${d}\nreturn ${e} } }\nexport let f = (n) => new M().run()`,
  'a constructor': (d, e) => `class M { constructor(q) { var s = 100, i = 50; ${d}\nthis.a = ${e} } }\nexport let f = (n) => new M(n).a`,
  'a generator': (d, e) => `function* run(q) { var s = 100, i = 50; ${d}\nyield 0; yield ${e} }\nexport let f = (n) => [...run(n)][1]`,
  'an async function': (d, e) => `let got = ''\nasync function run(q) { let s = 100, i = 50; ${d}\ngot = ${e}; await 0 }\nexport let f = (n) => { run(n); return got }`,
}
// What the code of a form asks of the call it runs in, its `arguments` and its receiver, and what a computed key asks of the call around it.
const CALLED = {
  "a getter's arguments": ['const o = { get v() { return arguments.length } };', 'o.v'],
  "a setter's arguments": ['const o = { r: 0, set w(x) { this.r = arguments.length * 10 + arguments[0] } }; o.w = 4;', 'o.r'],
  "a class getter's arguments": ['class A { get v() { return arguments.length } }', 'new A().v'],
  "a computed key's arguments": ['const o = { get [typeof arguments[0]]() { return 6 }, [arguments.length]: 7 };', 'Object.keys(o).join()'],
  'a shorthand of the arguments': ['const o = { arguments };', 'o.arguments.length'],
  "a getter's field": ['const o = { get v() { this.z = 3; return this.z } };', "o.v + Object.keys(o).length + ('z' in this)"],
  "a setter's field": ['const o = { set w(x) { this.z = x } }; o.w = 8;', "o.z + ('z' in this)"],
  "a generator's field": ['const o = { *w() { this.z = 3; yield this.z } };', "[...o.w()][0] + ('z' in this)"],
  "a computed key's receiver": ["const o = { get ['z' + this.k]() { return 6 } };", 'Object.keys(o).join()'],
}
const CALLS = {
  'a method': (d, e) => `class M { constructor() { this.k = 5 } run() { ${d}\nreturn ${e} } }\nexport let f = (n) => new M().run(n, 0)`,
  'a constructor': (d, e) => `class M { constructor() { this.k = 5; ${d}\nthis.a = ${e} } }\nexport let f = (n) => new M(n, 0).a`,
  'a static method': (d, e) => `class M { static k = 5; static run() { ${d}\nreturn ${e} } }\nexport let f = (n) => M.run(n, 0)`,
  "a prototype's method": (d, e) => `function M() { this.k = 5 }\nM.prototype.run = function () { ${d}\nreturn ${e} };\nexport let f = (n) => new M().run(n, 0)`,
  "a literal's method": (d, e) => `const l = { k: 5, run() { ${d}\nreturn ${e} } };\nexport let f = (n) => l.run(n, 0)`,
}
const own = ['s', 'i', 'q', 'o', 'l', 'h', 'A', 'M', 'run', 'got']
const all = Object.entries(FORMS).flatMap(([form, of]) => Object.entries(OWN).flatMap(([body, [b, v]]) => Object.entries(PLACES).map(([place, at]) => {
  const [d, e] = of(b, v)
  return { name: `${body} of ${form} in ${place}`, sides: [form, body, place], src: at(d, `[${e}, s, i].join()`), args: [[5]] }
})))
// (a static block stands among what its class is made by, in each place otherwise: it is asked in full)
const forms = [...everyPair(all.filter(p => p.sides[0] !== 'a static block')), ...all.filter(p => p.sides[0] === 'a static block')]
const called = Object.entries(CALLED).flatMap(([what, [d, e]]) => Object.entries(CALLS).map(([call, of]) => ({ name: `${what} in ${call}`, sides: [what, null, call], src: of(d, e), args: [[5]] })))
// The closed model hands on an accessor named at run time, and a class with members in a body the lowering writes anew: asked
// apart, for one such program of a joined module sends every other to the open model, whose answers are its own.
const NAMED_LATE = new Set(['a getter under a computed key', 'an arrow in a computed key', "a computed key's receiver"])
const MEMBERS = new Set(["a class's getter", "a class's setter", "an arrow in a method's default", "a class getter's arguments"])
const ANEW = new Set(['a method', 'a static method', "a prototype's method", 'a constructor', 'a function of its arguments'])
const open = ({ sides: [form, , place] }) => NAMED_LATE.has(form) || MEMBERS.has(form) && ANEW.has(place)
const ask = (label, all, configs, chunk) => {
  population(label, all.filter(p => !open(p)), { configs, opts: { _open: false }, own, chunk })
  population(label + ', open', all.filter(open), { configs, own, chunk })
}
test(sampled("a function's vars are its own, in every form of one"), () => ask('forms', forms, [2], 32))
test(sampled("a function's arguments and receiver are its own, in every form of one"), () => ask('calls', called, [2, 0], 15))
