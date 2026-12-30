// What a function declares, takes and is called on is that function's own, in every form the source spells one; and a name
// a block or a function declares for a function or a builtin is that one, wherever it is read.
import test from 'tst'
import { is } from 'tst/assert.js'
import { onKernel } from './_matrix.js'
import { everyPair, population, sampled } from './_population.js'
import { compileInProcess } from './util.js'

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
// The closed model hands on an accessor named at run time: asked apart, for one such program of a joined module sends every
// other to the open model, whose answers are its own.
const NAMED_LATE = new Set(['a getter under a computed key', 'an arrow in a computed key', "a computed key's receiver"])
const open = ({ sides: [form] }) => NAMED_LATE.has(form)
const ask = (label, all, configs, chunk) => {
  population(label, all.filter(p => !open(p)), { configs, opts: { _open: false }, own, chunk })
  population(label + ', open', all.filter(open), { configs, own, chunk })
}
// A name declared for something that has a name already: the declaration, and what R stands for.
const NAMED = {
  'a function': 'const R = P', 'a function by another name': 'const S = P; const R = S', 'a function in one declaration': 'const S = P, R = S', 'a function grouped': 'const R = (P)',
  'a function past a comma': 'const R = (0, P)', 'a function chosen': 'const R = true ? P : Q', 'a function by a let': 'let R = P', 'a function, then another': 'let R = Q; R = P',
  'a member': 'const R = Math.sqrt', 'a member grouped': 'const R = (Math.sqrt)', 'a member past a comma': 'const R = (0, Math.sqrt)', 'a member, then another': 'let R = Math.abs; R = Math.sqrt',
  'a member of a namespace held': 'const N = Math, R = N.sqrt', "a pattern's member": 'const { sqrt: R } = Math', "a pattern's member by a let": 'let { sqrt: R } = Math',
  'a constructor': 'const R = Number', 'a builtin function': 'const R = parseInt', 'a builtin function grouped': 'const R = (parseInt)', 'a builtin function by another name': 'const S = parseInt; const R = S',
  'a function of its own': 'function R(x) { return x + 7 }',
}
const USED = {
  'a call': 'R(25)', 'two calls': 'R(R(25))', 'its type': 'typeof R', 'an optional call': 'R?.(25)', 'a call by `call`': 'R.call(null, 25)', 'a call by `apply`': 'R.apply(null, [25])',
  'an argument': 'give(R, 25)', 'an element': '[P, R][1](25)', 'a field': '({ R }).R(25)', 'a test': 'R ? 1 : 2', 'a comparison': 'R === P',
}
// (jz holds no function object for a builtin function, and `Number` as a value is an arrow over the conversion)
const NO_VALUE = new Set(['a builtin function', 'a builtin function grouped', 'a builtin function by another name']), NAMED_USES = new Set(['a call', 'two calls', 'its type'])
const NO_METHODS = new Set(['a constructor']), METHODS = new Set(['a call by `call`', 'a call by `apply`'])
// Where the use stands beside the declaration.
const READ = {
  'after it': (d, e) => `${d}\nv = ${e}`,
  'in a closure after it': (d, e) => `${d}\nconst g = () => ${e}\nv = g()`,
  'in a closure above it': (d, e) => `const g = () => ${e}\n${d}\nv = g()`,
  'in a hoisted function': (d, e) => `function g() { return ${e} }\n${d}\nv = g()`,
  'in a closure that outlives the block': (d, e) => `${d}\nkept = () => ${e}`,
  'in a block of it': (d, e) => `${d}\n{ v = ${e} }`,
  "in a block of a closure above it": (d, e) => `const g = () => { { return ${e} } }\n${d}\nif (one === 1) { v = g() }`,
  'in a loop of it': (d, e) => `${d}\nfor (let i = 0; i < 2; i++) v = ${e}`,
}
const BLOCKS = {
  braces: (b) => `{ ${b} }`, 'an else': (b) => `if (one === 0) v = 9; else { ${b} }`, 'a try': (b) => `try { ${b} } catch (e) { v = 'caught' }`, 'a finally': (b) => `try { v = 3 } finally { ${b} }`,
  'a catch': (b) => `try { throw 1 } catch (e) { ${b} }`, 'a label': (b) => `out: { ${b} }`, 'a case': (b) => `switch (one) { case 1: { ${b} } }`, 'a loop': (b) => `for (let j = 0; j < 2; j++) { ${b} }`,
}
const AROUND = { nothing: ['', "'-'"], 'a number of the name': ['let R = 7', 'R'], 'a function of the name': ['const R = (x) => x * 10', 'R(3)'], 'a member of the name': ['const R = Math.abs', 'R(-3)'] }
const LEVEL = {
  'the module': (b, e) => `${b}\nexport let f = (n) => ${e}`,
  'a function': (b, e) => `export let f = (n) => { ${b}\nreturn ${e} }`,
}
const names = everyPair(Object.entries(NAMED).flatMap(([named, d], n) => Object.entries(USED).flatMap(([used, e], u) => Object.entries(READ).flatMap(([read, at], r) =>
  Object.entries(AROUND).flatMap(([around, [ahead, beside]], a) => Object.entries(LEVEL).flatMap(([level, within], l) => {
    if (NO_VALUE.has(named) && !NAMED_USES.has(used) || NO_METHODS.has(named) && METHODS.has(used)) return []
    const [block, of] = Object.entries(BLOCKS)[(n + u + r + a + l) % 8]
    return [{ name: `${used} of a name for ${named}, ${read}, in ${block} of ${level} beside ${around}`, sides: [named, used, read, block, level, around], args: [[1]],
      src: `const P = (x) => x + 1, Q = (x) => x - 1, give = (h, x) => h(x)\n` + within(`let v = 0, kept = null\nconst one = 1\n${ahead}\n${of(at(d, e))}`, `[kept ? kept() : v, ${beside}].join()`) }]
  }))))))
test(sampled('a name declared for a function or a builtin is that one, wherever it is read'), () =>
  population('names', names, { configs: [2, 0], opts: { _open: false }, own: ['P', 'Q', 'R', 'S', 'N', 'give', 'v', 'kept', 'one'], chunk: 40 }))
test(sampled("a function's vars are its own, in every form of one"), () => ask('forms', forms, [2], 32))
test(sampled("a function's arguments and receiver are its own, in every form of one"), () => ask('calls', called, [2, 0], 15))

// A name a function declares or takes is that function's, in every kind of function the lowering writes anew: a method over
// its receiver, a constructor and a field in the initializer, a static block, a generator and an async function in the
// states of its machine, a function of its `arguments` (jzify/index.js `enterBuiltinScope`, `enterMachineScope`). Each name
// here has another meaning outside: a builtin's, which the lowering takes by name (`Promise.resolve`, `Symbol(x)`), or
// none, so that what a `new` or an `instanceof` asks of it is told by its declaration alone. Node answers beside.

// What the body declares, and what it answers with it.
const NAMES = {
  'an arrow Map': ['const Map = (x) => x + 1;', 'Map(n)'],
  'a function Set': ['function Set(x) { return x * 2 }', 'Set(n)'],
  'a Math': ['let Math = { max: (a, b) => a - b };', 'Math.max(n, 2)'],
  'a JSON': ["let JSON = { stringify: (x) => 'j' + x };", 'JSON.stringify(n)'],
  'an Object': ['const Object = { keys: (x) => x + 3 };', 'Object.keys(n)'],
  'an Array': ["let Array = { isArray: (x) => 'no' + x };", 'Array.isArray(n)'],
  'a String': ["const String = (x) => 's' + x + '!';", 'String(n)'],
  'a Number': ['let Number = (x) => x + 0.5;', 'Number(n)'],
  'a Promise': ['let Promise = { resolve: (x) => x + 1 };', 'Promise.resolve(n)'],
  'a Symbol': ["let Symbol = (x) => 'sym' + x;", 'Symbol(n)'],
  'a Date': ['const Date = { now: () => 42 };', 'Date.now() + n'],
  'an Iterator': ['let Iterator = { from: (x) => x + 9 };', 'Iterator.from(n)'],
  'an Error': ["const Error = (x) => 'e' + x;", 'Error(n)'],
  'a Uint8Array': ['let Uint8Array = { from: (x) => x + 11 };', 'Uint8Array.from(n)'],
  'a globalThis': ['let globalThis = { Map: 4 };', 'globalThis.Map + n'],
  'a URL': ["let URL = (x) => 'u' + x;", 'URL(n)'],
  'a queueMicrotask': ['let queueMicrotask = (x) => x + 6;', 'queueMicrotask(n)'],
  'a var Map': ['var Map = function (x) { return x + 1 };', 'Map(n)'],
  "a parameter's Map": ['const g = (Map) => Map(n);', 'g((x) => x + 1)'],
  "a pattern's Map": ['const g = ({ Map }) => Map(n);', 'g({ Map: (x) => x + 1 })'],
  'a caught Map': ['let r = 0; try { throw (x) => x + 1 } catch (Map) { r = Map(n) }', 'r'],
  "a loop's Map": ['let r = 0; for (const Map of [(x) => x + 1]) r = Map(n);', 'r'],
  "a block's Map": ['let r = 0; { const Map = (x) => x + 1; r = Map(n) }', 'r + new Map([[1, 2]]).size'],
  "a block's class": ["let r = ''; { class Set { constructor(x) { this.x = x } } r += new Set(n).x }", 'r + new Set([1, 1]).size'],
  'a class Map': ['class Map { constructor(x) { this.x = x } }', 'new Map(n).x'],
  'a class': ['class P { constructor(x) { this.x = x } two() { return this.x * 2 } }', 'new P(n).two()'],
  "a class's static": ['class P { static k = 3; static m(x) { return x + this.k } }', 'P.m(n)'],
  'a class by another name': ['class P { constructor(x) { this.x = x } }\nconst R = P;', 'new R(n).x'],
  'a class an arrow makes': ['class P { constructor(x) { this.x = x } }\nconst make = (x) => new P(x);', 'make(n).x'],
  'a constructor function': ['function P(x) { this.x = x }\nP.prototype.two = function () { return this.x * 2 };', 'new P(n).two()'],
  'one a function above it makes': ['function make(x) { return new P(x) }\nfunction P(x) { this.x = x }\nP.prototype.two = function () { return this.x * 2 };', 'make(n).two()'],
  'one made ahead of it': ['const early = new P(n);\nfunction P(x) { this.x = x }\nP.prototype.two = function () { return this.x * 2 };', 'early.two()'],
}
// What tells the instances of a class: the closed model has nothing on one a function declares, and hands the program on.
const TESTS = {
  'a class': ['class P { constructor(x) { this.x = x } }\nclass Q { }', '[new P(n) instanceof P, new Q() instanceof P].join()'],
  'a class Map': ['class Map { constructor(x) { this.x = x } }', '[new Map(n) instanceof Map, [n] instanceof Map].join()'],
  'a constructor function': ['function P(x) { this.x = x }\nfunction Q() { }', '[new P(n) instanceof P, new Q() instanceof P].join()'],
  "a class expression's name": ['const P = class { constructor(x) { this.x = x } };', '[new P(n) instanceof P, new P(n).x].join()'],
  'a const that holds it': ['class P { constructor(x) { this.x = x } }\nclass Q { }\nconst R = P;', '[new P(n) instanceof R, new Q() instanceof R].join()'],
  'a list that holds it': ['class P { constructor(x) { this.x = x } }\nclass Q { }\nconst cs = [P];', '[new P(n) instanceof cs[0], new Q() instanceof cs[0]].join()'],
  'a parameter': ['class P { constructor(x) { this.x = x } }\nclass Q { }\nconst is = (v, K) => v instanceof K;', '[is(new P(n), P), is(new Q(), P)].join()'],
}
const BODIES = {
  'a function': (d, u) => `function run(n) { ${d}\nreturn ${u} }\nexport let f = (n) => run(n)`,
  'a method': (d, u) => `class M { constructor() { this.k = 1 } run(m) { const n = m + this.k - 1; ${d}\nreturn ${u} } }\nexport let f = (n) => new M().run(n)`,
  'a getter': (d, u) => `class M { constructor(k) { this.k = k } get v() { const n = this.k; ${d}\nreturn ${u} } }\nexport let f = (n) => new M(n).v`,
  'a static method': (d, u) => `class M { static k = 1; static run(m) { const n = m + this.k - 1; ${d}\nreturn ${u} } }\nexport let f = (n) => M.run(n)`,
  'a constructor': (d, u) => `class M { constructor(n) { this.k = 1; ${d}\nthis.v = ${u} } }\nexport let f = (n) => new M(n).v`,
  'a derived constructor': (d, u) => `class B { constructor(k) { this.k = k } }\nclass M extends B { constructor(n) { super(1); ${d}\nthis.v = ${u} } }\nexport let f = (n) => new M(n).v`,
  "a field's arrow": (d, u) => `class M { k = 1; run = (m) => { const n = m + this.k - 1; ${d}\nreturn ${u} } }\nexport let f = (n) => new M().run(n)`,
  'a static block': (d, u) => `class M { static v = 0; static { const n = 5; ${d}\nthis.v = ${u} } }\nexport let f = (n) => M.v`,
  "a literal's method": (d, u) => `const o = { k: 1, run(m) { const n = m + this.k - 1; ${d}\nreturn ${u} } }\nexport let f = (n) => o.run(n)`,
  "a function's class": (d, u) => `const mk = () => { class M { constructor() { this.k = 1 } run(m) { const n = m + this.k - 1; ${d}\nreturn ${u} } } return new M() }\nexport let f = (n) => mk().run(n)`,
  'a generator': (d, u) => `function* run(n) { ${d}\nyield ${u} }\nexport let f = (n) => { for (const v of run(n)) return v }`,
  'a generator past a yield': (d, u) => `function* run(n) { ${d}\nyield 0; yield ${u} }\nexport let f = (n) => { let r; for (const v of run(n)) r = v; return r }`,
  'a generator method': (d, u) => `class M { constructor() { this.k = 1 } *run(m) { const n = m + this.k - 1; ${d}\nyield ${u} } }\nexport let f = (n) => { for (const v of new M().run(n)) return v }`,
  'an async function': (d, u) => `let got = 0\nasync function run(n) { ${d}\ngot = ${u}; await 0 }\nexport let f = (n) => { run(n); return got }`,
  'a function of its arguments': (d, u) => `function run() { const n = arguments[0]; ${d}\nreturn ${u} }\nexport let f = (n) => run(n)`,
}
// A function's own parameter, named as a builtin: what it is given, and what the body answers with it (`P` the name).
const USES = {
  'called': ['(x) => x + 1', 'P(5)'],
  'asked for members': ['{ from: (x) => x + 3, resolve: (x) => x + 4, keys: (x) => x + 5, isArray: (x) => x + 6, now: () => 7 }', 'P.from(5) + P.resolve(5) + P.keys(5) + P.isArray(5) + P.now()'],
  'made': ['class { constructor(x) { this.x = x } }', 'new P(5).x'],
  'handed back': ['41', 'P'],
  'asked for its type': ["'t'", 'typeof P + P'],
}
const BUILTINS = ['Map', 'Promise', 'Symbol', 'Float32Array', 'Array', 'Object', 'Iterator', 'URL', 'Date', 'Error']
const SPELLED = [(u) => `return ${u}`, (u) => `const a = 1; let r = ${u}; return r`, (u) => `const k = arguments.length; return k + ':' + ${u}`]
// (P the name, b the body, u the expression alone, a the argument; the arrows and the setters have no `arguments`)
const TAKERS = {
  'a declaration': (P, b, u, a) => `function run(${P}) { ${b} }\nexport let f = () => run(${a})`,
  'one in a function': (P, b, u, a) => `export let f = () => { function g(${P}) { ${b} } return g(${a}) }`,
  'an expression': (P, b, u, a) => `const run = function (${P}) { ${b} };\nexport let f = () => run(${a})`,
  'a named expression': (P, b, u, a) => `const run = function h(${P}) { if (${P} === 0) return h(1); ${b} };\nexport let f = () => run(${a})`,
  'one called where it stands': (P, b, u, a) => `export let f = () => { const v = (function h(${P}) { ${b} })(${a}); return v }`,
  'a method': (P, b, u, a) => `class M { constructor() { this.k = 1 } run(${P}) { this.k++; ${b} } }\nexport let f = () => new M().run(${a})`,
  'a static method': (P, b, u, a) => `class M { static k = 1; static run(${P}) { this.k++; ${b} } }\nexport let f = () => M.run(${a})`,
  "a function's class": (P, b, u, a) => `const mk = () => { class M { constructor() { this.k = 1 } run(${P}) { this.k++; ${b} } } return new M() };\nexport let f = () => mk().run(${a})`,
  "a prototype's method": (P, b, u, a) => `function M() { this.k = 1 }\nM.prototype.run = function (${P}) { this.k++; ${b} };\nexport let f = () => new M().run(${a})`,
  "a literal's method": (P, b, u, a) => `const o = { k: 1, run(${P}) { this.k++; ${b} } };\nexport let f = () => o.run(${a})`,
  'a generator': (P, b, u, a) => `function* run(${P}) { yield 0; ${b.replace('return', 'yield')} }\nexport let f = () => { let r; for (const v of run(${a})) r = v; return r }`,
  'an async function': (P, b, u, a) => `let got = 0\nasync function run(${P}) { ${b.replace('return', 'got =')}; await 0 }\nexport let f = () => { run(${a}); return got }`,
  'a default beside it': (P, b, u, a) => `function run(${P}, d = ${u}) { return d }\nexport let f = () => run(${a})`,
}
const ARROWS = {
  'an arrow': (P, b, u, a) => `const run = (${P}) => { ${b} };\nexport let f = () => run(${a})`,
  'a bare arrow': (P, b, u, a) => `const run = ${P} => ${u};\nexport let f = () => run(${a})`,
  'a constructor': (P, b, u, a) => `class M { constructor(${P}) { this.v = ${u} } }\nexport let f = () => new M(${a}).v`,
  'a constructor function': (P, b, u, a) => `function M(${P}) { this.v = ${u} }\nM.prototype.get = function () { return this.v };\nexport let f = () => new M(${a}).get()`,
  'a setter': (P, b, u, a) => `class M { set w(${P}) { this.v = ${u} } }\nexport let f = () => { const m = new M(); m.w = ${a}; return m.v }`,
  "a literal's setter": (P, b, u, a) => `const o = { v: null, set w(${P}) { this.v = ${u} } };\nexport let f = () => { o.w = ${a}; return o.v }`,
  "a field's arrow": (P, b, u, a) => `class M { k = 1; run = (${P}) => { this.k++; ${b} } }\nexport let f = () => new M().run(${a})`,
  'an async arrow': (P, b, u, a) => `let got = 0\nconst run = async (${P}) => { ${b.replace('return', 'got =')}; await 0 };\nexport let f = () => { run(${a}); return got }`,
  "a pattern's": (P, b, u, a) => `function run({ ${P} }) { ${b} }\nexport let f = () => run({ ${P}: ${a} })`,
}
const takers = everyPair(Object.entries({ ...TAKERS, ...ARROWS }).flatMap(([taker, of], t) => Object.entries(USES).flatMap(([use, [given, asked]], u) => BUILTINS.map((name, n) => {
  const e = asked.replace(/\bP\b/g, name), body = SPELLED[(u + n) % (taker in TAKERS ? 3 : 2)](e)
  return { name: `${name}, ${use}, of ${taker}`, sides: [taker, use, name], src: of(name, body, e, given), args: [[]] }
}))))
const grid = (table) => Object.entries(BODIES).flatMap(([body, of]) => Object.entries(table).map(([name, [d, u]]) => ({ name: `${name} in ${body}`, src: of(d, u), args: [[5]] })))
// The grid by its names: a module holds a name in every body, and what one of them has the whole module lowered by (a generator's
// protocol of iteration, an async function's promises) stands beside the rest.
const turned = (list) => { const b = Object.keys(BODIES).length, n = list.length / b; return list.map((_, i) => list[i % b * n + Math.floor(i / b)]) }
const top = ['run', 'M', 'B', 'o', 'mk', 'got']
// (the closed model takes each: `_open: false`)
test(sampled("a name a body declares is that body's"), () => {
  population('names', grid(NAMES), { configs: [2], opts: { _open: false }, own: top, chunk: 32 })
  population('names beside each other', turned(grid(NAMES)), { configs: [0], opts: { _open: false }, own: top, chunk: 30 })
})
test(sampled("a function's parameter is its own"), () => population('parameters', takers, { configs: [2, 0], opts: { _open: false }, own: top, chunk: 32 }))
test(sampled('an instance is told of the class a body declares'), () => {
  const all = grid(TESTS)
  population('tests', all, { configs: [2], own: top, chunk: 15 })
  // (one program handed on takes the module it is joined in along: each is asked of the closed model alone)
  if (onKernel()) return   // (its host hands on whatever is refused)
  is(all.filter(({ src }) => { try { compileInProcess(src, { optimize: 2, _open: false }); return true } catch (e) { return !/tells no instance|models no instances/.test(e.message) } }).map((p) => p.name), [], 'the closed model says that it cannot tell')
})
