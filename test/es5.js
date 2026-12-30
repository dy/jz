/**
 * What was written before `class` and arrows (jzify/es5.js): a constructor that may be called without `new`, the
 * members of a prototype in each spelling, a prototype made from a base's, and a function handed its receiver where
 * it is written. Every answer is Node's for the same source, a module's strict code there as here.
 */
import test from 'tst'
import { is, throws } from 'tst/assert.js'
import { agree, jz, oracle } from './util.js'

// Each row is [label, program]; the program's export `f` takes 5.
const agrees = (rows) => () => { for (const [label, src] of rows) agree(src, 'f', [5], undefined, label) }

const A = `function A(x) { this.x = x }
A.prototype.get = function () { return this.x }
A.prototype.name = function () { return 'A' }
`
const F = 'export let f = (n) => '

test('es5: a constructor called without `new` makes its instance', agrees([
  ['the instance test', `function P(x) { if (!(this instanceof P)) return new P(x); this.x = x }\nP.prototype.get = function () { return this.x + 1 }\n${F}new P(n).get() + P(n).get()`],
  ['in a block, below a directive and declarations', `function P(x) { 'use strict'; var y; if (!(this instanceof P)) { return new P(x) } y = x * 2; this.y = y }\n${F}new P(n).y + P(n).y`],
  ['`new.target`', `function P(x) { if (!new.target) return new P(x); this.x = x }\n${F}P(n).x + new P(n).x`],
  ['a throw in its place', `function P(x) { if (!(this instanceof P)) throw new TypeError('no'); this.x = x }\nP.prototype.get = function () { return this.x }\n${F}new P(n).get()`],
  ['a function that makes its own object', `function mk(o) { if (!(this instanceof mk)) return new mk(o); o = o || {}; var n = o.n; return { get: function () { return n + 1 } } }\n${F}new mk({ n }).get() + mk({ n }).get()`],
  ['one that gives another\'s object members', `function E() { this.h = {} }\nE.prototype.on = function (k, g) { this.h[k] = g; return this }\nfunction mk(n) { if (!(this instanceof mk)) return new mk(n); let t = new E(), r = { n }; return Object.assign(t, { get() { return r.n } }) }\n${F}mk(n).get()`],
  ['one that makes an object on one path', `function mk(o) { if (!(this instanceof mk)) return new mk(o); if (o > 9) return { a: 1 } }\n${F}typeof mk(n) + mk(10).a`],
  ['`var self = this`', `function mk(o) { if (!(this instanceof mk)) return new mk(o); var self = this; self.n = o; return self }\n${F}mk(n).n + new mk(n).n`],
  ['two parameters, one given', `function mk(a, b) { if (!(this instanceof mk)) return new mk(a, b); this.n = b === undefined ? 1 : 2 }\n${F}mk(n).n + mk(n, n).n * 10`],
  ['inside a function', `export let f = (n) => { function P(x) { if (!(this instanceof P)) return new P(x); this.x = x } P.prototype.get = function () { return this.x }; return P(n).get() }`],
  ['made above its declaration, and by a static of its own', `const first = new P(3)\nfunction P(x) { if (!(this instanceof P)) return new P(x); this.x = x }\nP.of = function (x) { return P(x + 1) }\n${F}first.x + P.of(n).x`],
  ['a default export', `export default function P(x) { if (!(this instanceof P)) return new P(x); this.x = x }\n${F}P(n).x`],
  ['handed on as a value', `function P(x) { if (!(this instanceof P)) return new P(x); this.x = x }\n${F}[n, 2].map(k => P(k)).concat([n].map(k => new P(k))).reduce((s, p) => s + p.x + (p instanceof P), 0)`],
]))

// `new F()` gives the instance unless F returns an object (ECMA-262 10.2.2, steps 9 to 11): of a function that
// never read `this`, jz gave what it returned.
test('es5: `new` of a function that returns no object is an object', agrees([
  ['nothing returned', `function mk(o) { }\n${F}typeof new mk(n)`],
  ['an object on one path', `function mk(o) { if (o > 9) return { a: 1 } }\n${F}typeof new mk(n) + new mk(10).a`],
  ['a number', `function mk(o) { return 5 }\n${F}typeof new mk(n)`],
  ['an object on every path: called or constructed, that object', `function mk(o) { var r = { get: function () { return o + 1 } }; return r }\n${F}new mk(n).get() + mk(n).get()`],
]))

test('es5: the members of a prototype', agrees([
  ['a literal in its place', `function P(x) { this.x = x }\nP.prototype = { constructor: P, get: function () { return this.x }, dbl() { return this.get() * 2 }, n: 3, get tri() { return this.x * 3 } }\n${F}(p => p.dbl() + p.n + p.tri)(new P(n))`],
  ['one that leaves `constructor` out, where nothing reads it', `function P(x) { this.x = x }\nP.prototype = { get: function () { return this.x } }\n${F}new P(n).get()`],
  ['an accessor defined on it', `function P(x) { this.x = x }\nObject.defineProperty(P.prototype, 'dbl', { get: function () { return this.x * 2 }, set: function (v) { this.x = v / 2 }, enumerable: true })\n${F}{ let p = new P(n); p.dbl = p.dbl + 2; return p.x }`],
  ['the iterator', `function L(n) { this.n = n }\nL.prototype[Symbol.iterator] = function () { let i = 0, n = this.n; return { next: () => i < n ? { value: i++, done: false } : { value: undefined, done: true } } }\nexport let f = (n) => { let s = 0; for (let x of new L(n)) s += x; return s }`],
  ['of an exported constructor', `export function P(x) { this.x = x }\nP.prototype.get = function () { return this.x }\n${F}new P(n).get()`],
  ['in one statement, as a minifier writes them', `function A(x) { if (!(this instanceof A)) return new A(x); this.x = x }\nfunction B(x) { A.call(this, x) }\nA.prototype.g = function () { return this.x }, A.prototype.h = function () { return this.g() + 1 }, Object.setPrototypeOf(B.prototype, A.prototype), B.prototype.k = function () { return this.h() }\n${F}new B(n).k() + A(1).h()`],
]))

test('es5: a prototype made from a base\'s', agrees([
  ['Object.create, the constructor put back', `${A}function B(x, y) { A.call(this, x); this.y = y }\nB.prototype = Object.create(A.prototype)\nB.prototype.constructor = B\nB.prototype.sum = function () { return this.get() + this.y }\n${F}new B(n, 2).sum() + (new B(1, 1).constructor === B ? 100 : 0)`],
  ['Object.create with the constructor', `${A}function B(x, y) { A.call(this, x); this.y = y }\nB.prototype = Object.create(A.prototype, { constructor: { value: B, enumerable: false, writable: true, configurable: true } })\nB.prototype.sum = function () { return this.x + this.y }\n${F}new B(n, 2).sum()`],
  ['Object.setPrototypeOf, a base\'s method called', `${A}function B(x, y) { A.call(this, x); this.y = y }\nObject.setPrototypeOf(B.prototype, A.prototype)\nObject.setPrototypeOf(B, A)\nB.prototype.name = function () { return 'B' + A.prototype.name.call(this) }\n${F}{ let b = new B(n, 2); return b.get() + b.y + b.name() + (b instanceof A) + (b instanceof B) + (new A(1) instanceof B) }`],
  ['`inherits`, the base called through `super_`', `${A}function inherits(D, S) { D.super_ = S; Object.setPrototypeOf(D.prototype, S.prototype); Object.setPrototypeOf(D, S) }\nfunction B(x) { if (!(this instanceof B)) return new B(x); B.super_.call(this, x); this.y = 1 }\ninherits(B, A)\n${F}B(n).get() + new B(1).get()`],
  ['three deep, the last linked first', `${A}function C(x) { B.apply(this, [x + 1]); this.c = 2 }\nfunction B(x) { A.apply(this, arguments); this.b = 1 }\nC.prototype = Object.create(B.prototype); C.prototype.constructor = C\nB.prototype = Object.create(A.prototype); B.prototype.constructor = B\n${F}(c => c.x + c.b + c.c)(new C(n))`],
  ['`var self = A.call(this, x) || this`', `${A}function B(x) { var self = A.call(this, x) || this; self.y = 2; return self }\nB.prototype = Object.create(A.prototype)\n${F}(b => b.get() + b.y)(new B(n))`],
  ['inside a function', `export let f = (n) => { ${A} function B(x) { A.call(this, x); this.y = 1 } B.prototype = Object.create(A.prototype); B.prototype.constructor = B; B.prototype.two = function () { return this.get() * 2 }; let b = new B(n); return b.two() + b.y }`],
  ['a base known to the run', `const make = (Base) => { function B(x) { Base.call(this, x); this.y = 1 } B.prototype = Object.create(Base.prototype); B.prototype.constructor = B; B.prototype.two = function () { return this.get() * 2 }; return B }\n${A}\nexport let f = (n) => { const B = make(A); const b = new B(n); return b.two() + b.y }`],
  ['a base a statement gives, below what names the class', `const all = { S: null }\nvar EE = (function () { function EE() { this.h = {} } EE.prototype.on = function (k, g) { this.h[k] = g; return this }; EE.prototype.emit = function (k, v) { var g = this.h[k]; return g ? g.call(this, v) : 0 }; return EE })()\nfunction S(n) { if (!(this instanceof S)) return new S(n); EE.call(this); this.n = n }\nS.prototype = Object.create(EE.prototype)\nS.prototype.constructor = S\nexport let f = (n) => { let s = S(n); s.on('x', function (v) { return v + 1 }); return s.emit('x', s.n) }`],
  ['an error', `function MyErr(m) { this.name = 'MyErr'; Error.call(this, m); this.message = m; if (Error.captureStackTrace) Error.captureStackTrace(this, MyErr) }\nMyErr.prototype = Object.create(Error.prototype)\nMyErr.prototype.constructor = MyErr\nexport let f = (n) => { try { throw new MyErr('q' + n) } catch (e) { return e.name + e.message + (e instanceof MyErr) + (e instanceof Error) + String(e) } }`],
]))

// Where the function stands changes nothing: one a function declares is a class there, as the module's is. Each program is
// the closed model's (`_open: false`): the open one answers the same, at several times the bytes and the time.
const HELD = [
  ['fields alone', 'function P(x) { this.x = x }', 'new P(n).x'],
  ['a method', 'function P(x) { this.x = x }; P.prototype.get = function () { return this.x + 1 }', 'new P(n).get()'],
  ['methods that call each other', 'function P(x) { this.x = x }; P.prototype.get = function () { return this.x + 1 }; P.prototype.two = function () { return this.get() * 2 }', 'new P(n).two()'],
  ['a prototype given whole', 'function P(x) { this.x = x }; P.prototype = { constructor: P, get: function () { return this.x + 1 } }', 'new P(n).get()'],
  ['a base', 'function P(x) { this.x = x }; P.prototype.get = function () { return this.x + 1 }; function D(x, y) { P.call(this, x); this.y = y }; D.prototype = Object.create(P.prototype); D.prototype.constructor = D; D.prototype.sum = function () { return this.get() + this.y }', 'new D(n, 2).sum()'],
  ['called without `new`', 'function P(x) { if (!(this instanceof P)) return new P(x); this.x = x }; P.prototype.get = function () { return this.x + 1 }', 'P(n).get()'],
  ['made by a function above it', 'function make(x) { return new P(x) }; function P(x) { this.x = x }; P.prototype.get = function () { return this.x + 1 }', 'make(n).get()'],
  ['made by itself', 'function P(x) { this.x = x; this.next = x > 0 ? new P(x - 1) : null }; P.prototype.sum = function () { return this.x + (this.next === null ? 0 : this.next.sum()) }', 'new P(n).sum()'],
  ['a list of them, by a loop', 'function P(x) { this.x = x }; P.prototype.get = function () { return this.x + 1 }; function all(l) { var s = 0; for (var i = 0; i < l.length; i++) s += l[i].get(); return s }', 'all([new P(n), new P(2)])'],
].map(([, d, u], i) => [d, u].map((s) => s.replace(/\b(P|D|make|all)\b/g, `$1${i}`)))
const decls = HELD.map(([d]) => d + '\n').join(''), uses = `[${HELD.map(([, u]) => u).join(', ')}].join()`
test('es5: a constructor a function declares is a class there', () => { for (const [label, src] of [
  ['a function', `function run(n) { ${decls}return ${uses} }\nexport let f = (n) => run(n)`],
  ['an arrow', `const run = (n) => { ${decls}return ${uses} }\nexport let f = (n) => run(n)`],
  ['an export', `export function f(n) { ${decls}return ${uses} }`],
  ['a function in a function', `function out(n) { function run(n) { ${decls}return ${uses} } return run(n) + 1 }\nexport let f = (n) => out(n)`],
  ['a block', `function run(n) { if (n > 0) { ${decls}return ${uses} } return 0 }\nexport let f = (n) => run(n)`],
  ['a function a list holds', `const runs = [(n) => { ${decls}return ${uses} }]\nexport let f = (n) => runs[0](n)`],
]) agree(src, 'f', [5], { _open: false }, label) })

// What no class says is refused with the reason, never given another meaning.
// No class spells these: each is the function and the prototype object JavaScript makes of it (jzify/open-model.js).
test('es5: a constructor no class spells', agrees([
  ['`this` ahead of the base\'s call', `${A}function B(x) { this.y = 1; A.call(this, x) }\nB.prototype = Object.create(A.prototype)\n${F}new B(n).get()`],
  ['no call of the base', `${A}function B(x) { this.y = 1 }\nB.prototype = Object.create(A.prototype)\n${F}new B(n).y`],
  ['a call on one path', `${A}function B(x) { if (x) A.call(this, x); this.y = 1 }\nB.prototype = Object.create(A.prototype)\n${F}new B(n).y`],
  ['a base that returns an object', `function A(x) { this.x = x; return { z: 1 } }\nfunction B(x) { A.call(this, x); this.y = 2 }\nB.prototype = Object.create(A.prototype)\n${F}new B(n).x`],
  ['a constructor run on an instance that is not of it', `${A}function D(x) { if (!(this instanceof D)) return new D(x); A.call(this, x); this.y = 1 }\n${F}D(n).x`],
  ['its `arguments`, which a call without `new` counts apart', `function P(a, b) { if (!(this instanceof P)) return new P(a, b); this.n = arguments.length }\n${F}P(n).n`],
  ['a function that calls itself on another receiver', `${F}(function down(a) { return a > 0 ? down.call({ k: a }, a - 1) + this.k : 0 }).call({ k: 1 }, n)`],
  ['the `constructor` a literal prototype loses', `function P(x) { this.x = x }\nP.prototype = { get: function () { return this.x } }\n${F}new P(n).constructor === P ? 1 : 0`],
]))
test('es5: a class called without `new` throws', () => {
  for (const [label, src] of [
    ['a base declared with `class`: JavaScript throws', `class A { constructor(x) { this.x = x } }\nfunction B(x) { A.call(this, x) }\nB.prototype = Object.create(A.prototype)\n${F}new B(n).x`],
    ['a class called on a receiver', `class A { constructor(x) { this.x = x } }\nexport let f = (n) => { A.call({}, n); return 1 }`],
  ]) for (const exports of [oracle(src), jz(src).exports]) throws(() => exports.f(5), /Class constructor A cannot be invoked without 'new'/, label)
})

const O = 'const o = { k: 10, g(n) { '
test('es5: a function handed its receiver where it is written', agrees([
  ['call, an object', `const o = { k: 10 }\n${F}(function (a) { return this.k + a }).call(o, n)`],
  ['call, the receiver around it', `${O}return function (a) { return this.k + a }.call(this, n) } }\n${F}o.g(n)`],
  ['apply, a list', `${O}return function (a, b) { return this.k + a + b }.apply(this, [n, 2]) } }\n${F}o.g(n)`],
  ['apply, its caller\'s arguments', `${O}return function (a) { return this.k + a + arguments.length }.apply(this, arguments) } }\n${F}o.g(n)`],
  ['bind, a callback', `${O}return [n, 2].map(function (a) { return this.k + a }.bind(this)).join() } }\n${F}o.g(n)`],
  ['bind, an argument held', `${O}return [n, 2].map(function (h, a) { return this.k + h + a }.bind(this, 100)).join() } }\n${F}o.g(n)`],
  ['in a method of a class, one in another', `class C { constructor() { this.k = 10 } g(n) { return function (a) { return [a].map(function (b) { return this.k + b }.bind(this))[0] }.call(this, n) } }\n${F}new C().g(n)`],
  ['in a constructor function', `function P(k) { this.k = k; this.f = function (a) { return this.k + a }.bind(this) }\n${F}(f => f(n))(new P(3).f)`],
  ['the receiver evaluated once, ahead of the arguments', `let log = ''\nconst at = (k) => { log += k; return { k } }\n${F}(log = '', (function (a) { return this.k + a.k + this.k }).call(at(1), at(2)) + log)`],
  ['one that calls itself by its name', `const o = { k: 2 }\n${F}(function down(a) { return a > 0 ? down.call(this, a - 1) + this.k : 0 }).call(o, n)`],
  ['no receiver', `let q = 0; (function () { q = this === undefined ? 1 : 2 }).call(undefined); (function () { q += this === null ? 10 : 20 }).call(null)\n${F}q`],
  ['a generator', `${O}return function* () { yield this.k; yield n }.call(this) } }\nexport let f = (n) => { let r = []; for (const y of o.g(n)) r.push(y); return r.join() }`],
]))

// `async function () { … }` is a primary: what follows it is a member or a call of it (`async function () { … }.call(this)`),
// which jz took for the function itself.
test('es5: an async function handed its receiver', async () => {
  const R = 'let r = []; for await (const y of '
  for (const [label, src] of [
    ['async', `${O}return async function (a, b) { return this.k + await a + b }.call(this, n, 1) } }\nexport let f = async (n) => await o.g(n)`],
    ['called where it is written', `export let f = async (n) => await async function (a) { return await a + 1 }(n)`],
    ['its promise\'s member', `export let f = (n) => async function (a) { return await a + 1 }(n).then(v => v * 2)`],
    ['an async generator over its receiver', `class C { constructor(n) { this.n = n } async *[Symbol.asyncIterator]() { yield this.n; yield 2 } plus(k) { return async function* () { for await (let x of this) yield x + k }.call(this) } }\nexport let f = async (n) => { ${R}new C(n).plus(3)) r.push(y); return r.join() }`],
  ]) is(await jz(src).exports.f(5), await oracle(src).f(5), label)
})
