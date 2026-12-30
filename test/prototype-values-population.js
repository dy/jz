// What a program gives a prototype, under a name for it or with a descriptor written out, is its class's; and a prototype
// that is a value is the object JavaScript has.
import test from 'tst'
import { population, sampled } from './_population.js'

const OWN = 'class C { constructor(x) { this.x = x }\nm() { return this.x }\nget g() { return this.x + 1 } }'
const FN = 'function C(x) { this.x = x }\nC.prototype.m = function () { return this.x };\nObject.defineProperty(C.prototype, "g", { get: function () { return this.x + 1 }, configurable: true });'
const DERIVED = 'class B { constructor(x) { this.x = x }\nm() { return this.x }\nget g() { return this.x + 1 } }\nclass C extends B { n() { return 8 } }'
// (a function nothing but the form makes a constructor of)
const BARE = 'function C(x) { this.x = x }'
const PLACES = {
  'the module': (d, e) => `${d}\nexport let f = (n) => { const o = new C(n); return ${e} }`,
  'a function': (d, e) => `export let f = (n) => {\n${d}\nconst o = new C(n); return ${e} }`,
  'a function called where it stands': (d, e) => `const make = (() => {\n${d}\nreturn (n) => { const o = new C(n); return ${e} } })()\nexport let f = (n) => make(n)`,
}
const define = (key, descriptor) => `Object.defineProperty(C.prototype, "${key}", ${descriptor});`

// Statements the closed model takes, and what an instance `o` answers; the ones that give a function a method or an accessor
// make a class of it by themselves.
const GIVEN = {
  "a name's method": ['const p = C.prototype;\np.k = function (y) { return this.x + y };', 'o.k(2)', true],
  "a var name's methods": ['var p = C.prototype;\np.k = function () { return this.x + 1 };\np.j = function () { return this.k() * 2 };', 'o.j() + o.k()', true],
  "a name's values": ['let p = C.prototype;\np.k = 7;\np.s = "t";', 'o.k + o.s'],
  "a name's method beside other names": ['var p1 = 3, p = C.prototype, p2 = 4;\np.k = function () { return this.x + p1 + p2 };', 'o.k()', true],
  'an assign to a name': ['const p = C.prototype;\nObject.assign(p, { k() { return this.x + 9 }, j: 3 });', 'o.k() + o.j'],
  'a definition on a name': ['const p = C.prototype;\nObject.defineProperty(p, "k", { get() { return this.x * 3 } });', 'o.k', true],
  'two names': ['const p = C.prototype;\nconst q = C.prototype;\np.k = 1;\nq.j = function () { return this.k + 1 };', 'o.k + o.j()', true],
  'a getter': [define('k', '{ get: function () { return this.x * 2 } }'), 'o.k', true],
  'a getter as a method': [define('k', '{ get() { return this.x * 2 }, configurable: true }'), 'o.k', true],
  "an arrow's getter": [define('k', '{ get: () => 12, enumerable: false }'), 'o.k', true],
  'a getter that counts': [`let p1 = 0;\n${define('k', '{ get: () => { p1++; return p1 } }')}`, 'o.k * 10 + o.k', true],
  'a getter and a setter': [define('k', '{ get() { return this.x * 2 }, set(v) { this.x = v + 1 }, configurable: !0, enumerable: !1 }'), '(o.k = 5, o.k + o.x)', true],
  'a setter alone': [define('k', '{ set(v) { this.x = v + 1 } }'), '(o.k = 5, o.x + String(o.k))', true],
  'a method': [define('k', '{ value: function (y) { return this.x + y } }'), 'o.k(4)', true],
  'a method, writable': [define('k', '{ value(y) { return this.x + y }, writable: true, configurable: true }'), 'o.k(4)', true],
  'a number': [define('k', '{ value: 11 }'), 'o.k + o.x'],
  'a value made there': [define('k', '{ value: [1, 2].map((y) => y * 2) }'), 'o.k[1] + o.x'],
  'two at once': ['Object.defineProperties(C.prototype, { k: { get() { return this.x + 1 } }, "j": { value: function () { return this.k * 2 } } });', 'o.j() + o.k', true],
  'the constructor put back': [`${define('constructor', '{ value: C, enumerable: false, writable: true, configurable: true }')}\nC.prototype.k = function () { return this.constructor === C };`, 'o.k()', true],
  'a method over its own': [define('m', '{ value: function () { return -this.x } }'), 'o.m()'],
  'a getter over its method': [define('m', '{ get() { return this.x + 100 } }'), 'o.m'],
  'a method over its getter': [define('g', '{ value: function () { return -this.x } }'), 'o.g()'],
  'a freeze': ['C.prototype.k = 5;\nObject.freeze(C.prototype);', 'o.k + o.x'],
}
// Statements the prototype itself has to be there for, and what they answer.
const ASKED = {
  'a listed getter': [define('k', '{ get() { return this.x * 2 }, enumerable: true }'), 'o.k'],
  'a store in a function': ['const p = C.prototype;\nfunction add(v) { p.k = v }\np.j = function () { return 5 };', '(add(3), o.j() + o.k)'],
  'a name in a literal': ['const p = C.prototype;\nconst box = { p };\np.k = function () { return 4 };', 'o.k() + typeof box.p.k'],
  'a name set again': ['let p = C.prototype;\np.k = function () { return 1 };\np = { z: 1 };', 'o.k() + p.z'],
  'a name declared again below': ['const p = C.prototype;\np.k = function () { const p = 5; return p + this.x };', 'o.k()'],
  "a parameter of the class's name": ['const p = C.prototype;\np.k = function () { return 1 };\nconst g1 = (C) => typeof p.k + C;', 'o.k() + g1(3)'],
  'a method read off a name': ['const p = C.prototype;\np.k = function () { return this.x + 1 };\nconst g1 = p.k;', 'g1.call(o) + p.k.call(o)'],
  'a definition under a key a name holds': ['const at = "k";\nObject.defineProperty(C.prototype, at, { get() { return this.x } });', 'o.k'],
  'a definition by a descriptor a name holds': ['const d = { get() { return this.x + 1 } };\nObject.defineProperty(C.prototype, "k", d);', 'o.k'],
  'a definition whose flag does more than answer': ['let p1 = 0;\nObject.defineProperty(C.prototype, "k", { get() { return this.x }, configurable: ++p1 > 0 });', 'o.k + p1'],
  'an assign of what a name holds': ['const more = { v() { return 6 } };\nObject.assign(C.prototype, more);', 'o.v()'],
  'a frozen one held': ['const p = Object.freeze(C.prototype);', 'typeof p.m + o.x'],
  'its keys': ['', 'Object.keys(C.prototype).length + Object.values(C.prototype).length'],
  'a name in it': ['', "['m' in C.prototype, 'z' in C.prototype, Object.hasOwn(C.prototype, 'z')].join()"],
  'the prototype of an instance': ['', 'Object.getPrototypeOf(o) === C.prototype'],
  'a call that asks it': ['const ask = (p) => typeof p.m;', 'ask(C.prototype)'],
  'a list that holds it': ['const l = [C.prototype];', 'typeof l[0].m'],
  'a choice of it': ['', 'typeof (n > 1 ? C.prototype : null).m'],
  'an object made over it': ['const r = Object.create(C.prototype);\nr.x = 4;', '[r.m(), r.g, r instanceof C, r === o].join()'],
  'a factory over it': ['const mk = (x) => { const r = Object.create(C.prototype); r.x = x; return r };', 'mk(4).m() + mk(6).g'],
  'an object set to it': ['const r = Object.setPrototypeOf({ x: 4 }, C.prototype);', 'r.m()'],
  "a literal's prototype": ['const r = { __proto__: C.prototype, x: 4 };', 'r.m()'],
  'a decorator': ['const deco = (t, k) => { const was = t[k]; t[k] = function () { return was.call(this) + 100 } };\ndeco(C.prototype, "m");', 'o.m()'],
  'a decorator by its descriptor': ['const deco = (t, k) => { const d = Object.getOwnPropertyDescriptor(t, k) ?? { value: () => 0, configurable: true }, was = d.value; d.value = function () { return was.call(this) + 100 }; Object.defineProperty(t, k, d) };\ndeco(C.prototype, "m");', 'o.m()'],
  'a mixin': ['const mix = (to, from) => { for (const k of Object.getOwnPropertyNames(from)) if (k !== "constructor") to[k] = from[k] };\nclass T { v() { return 11 } }\nmix(C.prototype, T.prototype);', 'o.v() + o.m()'],
}
// A member of a class its text gives twice or three times, in every order of two methods, a getter and a setter: the last
// one is the member, a getter and a setter nothing stands between being one. (An engine keeps a getter under a computed key
// where a method and a setter follow it: 15.7.14 defines each over the one before.)
const PIECES = { m: 'v() { return 1 }', n: "'v'() { return 2 }", g: 'get v() { return 3 }', s: 'set v(y) { this.y = y }' }
const orders = Object.keys(PIECES).flatMap((a) => Object.keys(PIECES).flatMap((b) => a === b ? [] : [[a, b], ...Object.keys(PIECES).filter((c) => c !== a && c !== b).map((c) => [a, b, c])]))
const TWICE = Object.fromEntries(orders.map((l) => [l.join(''), l.map((k) => PIECES[k]).join('\n')]))
const READ = `const show = (r) => { let s = typeof r.v + (typeof r.v === 'function' ? r.v() : r.v); try { r.v = 8; s += r.v + '/' + r.y } catch (e) { s += e.name } return s }`

const own = ['B', 'C', 'T', 'p', 'q', 'p1', 'p2', 'g1', 'l', 'r', 'd', 'at', 'add', 'box', 'ask', 'more', 'mk', 'mix', 'deco', 'make', 'show']
const grid = (forms, kinds, bare = {}) => Object.entries(forms).flatMap(([form, [d, e, alone]]) =>
  Object.entries(alone ? { ...kinds, ...bare } : kinds).flatMap(([kind, head]) => Object.entries(PLACES).map(([place, at]) =>
    ({ name: `${form} of ${kind} in ${place}`, sides: [form, kind, place], src: at(`${head}\n${d}`, e), args: [[5]] }))))
const twice = Object.entries(TWICE).flatMap(([order, body]) => Object.entries(PLACES).map(([place, at]) =>
  ({ name: `${order} in ${place}`, sides: [order, place], src: at(`class C { constructor(x) { this.x = x }\n${body} }\n${READ}`, 'show(o)'), args: [[5]] })))

test(sampled('what a program gives a prototype is its class\'s, under a name for it and by a descriptor'), () =>
  population('given', grid(GIVEN, { 'a class': OWN, 'a function': FN }, { 'a function with no other': BARE }), { configs: [2, 0], opts: { _open: false }, own, chunk: 24 }))
test(sampled('a prototype that is a value is the object it is in JavaScript'), () =>
  population('asked', grid(ASKED, { 'a class': OWN, 'a function': FN, 'a derived class': DERIVED }), { configs: [2], own, chunk: 24 }))
test(sampled('the last definition of a member of a class is the member'), () =>
  population('twice', twice, { configs: [2, 0], opts: { _open: false }, own, chunk: 36 }))
