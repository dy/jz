// The open model of classes and prototypes (jzify/open-model.js, src/std/open.js): a program whose prototypes are values
// (a class made in a function, a base a variable holds, `Object.create`, `Object.setPrototypeOf`, `new` of a held
// function, `new.target`) answers what the host answers. The closed model takes a program first where it can, so every
// one is compiled as it comes; whether a member is inherited, listed or an accessor is a fact of the whole program, so
// each stands alone.
import test from 'tst'
import { is } from 'tst/assert.js'
import { levels, onKernel } from './_matrix.js'
import { compileInProcess, jz, oracle } from './util.js'
import { STATICS } from '../jzify/open-builtins.js'
import { JZIFY_CLASS_ERRORS as JC } from '../src/op-policy.js'

const said = (f) => { try { const v = f(); return typeof v === 'string' ? v : JSON.stringify(v) } catch (e) { return `${e.name}: ${e.message}` } }
// Every export of every program, at a level each in turn: the levels meet the programs over the list.
const answers = (programs) => {
  const at = levels(0, 2, 3)
  programs.forEach((src, i) => {
    const want = oracle(src), got = jz(src, { optimize: at[i % at.length] }).exports
    for (const name of Object.keys(want)) is(said(got[name]), said(want[name]), `${name} at ${at[i % at.length]} of ${src}`)
  })
}

test('open model: classes, constructor functions and what derives from either', () => answers([
  `class A { constructor(x) { this.x = x } m() { return this.x + 1 } }
export let f = () => { const a = new A(3); return [a.m(), a instanceof A, a.x] }`,
  `class A { constructor(x) { this.x = x } m() { return 'A' + this.x } get g() { return this.x * 2 } set g(v) { this.x = v } static s(q) { return q + this.t } static t = 5 }
class B extends A { constructor(x) { super(x + 1); this.y = 1 } m() { return super.m() + 'B' } get g() { return super.g + 100 } }
export let f = () => { const b = new B(3); return [b.m(), b.g, b.x, b.y, B.s(1), b instanceof A, b instanceof B, new A(1) instanceof B, Object.keys(b).join()] }`,
  `class A { y = 1; z; #p = 3; get p() { return this.#p } inc() { this.#p++; return this } static of() { return new this() } static { this.k = 9 } }
export let f = () => { const a = A.of().inc().inc(); return [a.y, a.z === undefined, a.p, A.k, Object.keys(a).join(), JSON.stringify(a)] }`,
  `class A { #x = 1; ax() { return this.#x } } class B extends A { #x = 2; bx() { return this.#x + this.ax() * 10 } has(o) { return #x in o } }
export let f = () => { const b = new B(); return [b.bx(), b.has(b), b.has(new A())] }`,
  `function F(a) { if (!(this instanceof F)) return new F(a); this.a = a } F.prototype.get = function () { return this.a }
export let f = () => [F(3).get(), new F(4).get(), F(1) instanceof F]`,
  `function Base(n) { this.n = n } Base.prototype.hi = function () { return 'hi ' + this.n }
function D(n) { Base.call(this, n); this.d = 1 } D.prototype = Object.create(Base.prototype); D.prototype.constructor = D
D.prototype.lo = function () { return this.hi() + this.d }
export let f = () => { const d = new D(7); return [d.lo(), d instanceof Base, d instanceof D, d.constructor === D, Object.getPrototypeOf(d) === D.prototype] }`,
  `function Base(n) { this.n = n } Base.prototype.hi = function () { return 'hi ' + this.n }
function D(n) { Base.call(this, n) } Object.setPrototypeOf(D.prototype, Base.prototype); Object.setPrototypeOf(D, Base); Base.st = 4
export let f = () => { const d = new D(7); return [d.hi(), d instanceof Base, D.st] }`,
  `const mk = (C, v) => new C(v)
function P(x) { this.x = x }
class K { constructor(x) { this.x = x } g() { return this.x * 2 } }
export let f = () => [mk(P, 3).x, mk(K, 4).g(), mk(function (q) { return { q } }, 5).q]`,
  `const mixin = (S) => class extends S { ext() { return 'e' + this.base() } }
class A { base() { return 'b' } } class B extends mixin(A) { own() { return this.ext() + 'o' } }
export let f = () => { const b = new B(); return [b.own(), b instanceof A, b.constructor === B, B.name] }`,
  `const mixin = () => class { m() { return 1 } }
export let f = () => { const X = mixin(), Y = mixin(); X.prototype.k = 5; return [new X().k, new Y().k === undefined, new X() instanceof Y] }`,
  `class E extends Error { constructor(m) { super(m); this.name = 'E'; this.code = 'X1' } }
export let f = () => { try { throw new E('boom') } catch (e) { return [e.message, e.name, e.code, e instanceof E, e instanceof Error, String(e)] } }`,
  `class E extends TypeError { constructor(m, o) { super('E: ' + m); this.o = o } get what() { return this.o + '!' } }
export let f = () => { const e = new E('a', 3); return [e.message, e.what, e instanceof TypeError, e instanceof RangeError, e instanceof E, e.name] }`,
  `const make = (B, code) => class extends B { constructor(...a) { super(a.join('-')); this.code = code } toString() { return code + ':' + this.message } }
const T = make(TypeError, 'T1'), R = make(RangeError, 'R1')
export let f = () => { const t = new T('a', 'b'), r = new R('c'); return [t.toString(), r.toString(), t instanceof TypeError, r instanceof TypeError, r instanceof RangeError, r.code] }`,
  `class V extends Uint8Array { sum() { let s = 0; for (let i = 0; i < this.length; i++) s += this[i]; return s } slice() { return 'mine' } }
export let f = () => { const v = new V(3); v[0] = 5; v[2] = 7; return [v.sum(), v.length, v instanceof Uint8Array, v instanceof V, v.slice()] }`,
  `function Buf(n) { const b = new Uint8Array(n); Object.setPrototypeOf(b, Buf.prototype); return b }
Object.setPrototypeOf(Buf.prototype, Uint8Array.prototype); Object.setPrototypeOf(Buf, Uint8Array)
Buf.prototype.toString = function () { return 'buf' + this.length } ; Buf.prototype.write = function (v) { this[0] = v; return this }
export let f = () => { const b = Buf(4); return [b.write(9)[0], b.toString(), b.length, b instanceof Buf, b instanceof Uint8Array] }`,
  `function T() { return new.target === undefined ? 'call' : new.target === T ? { k: 'new' } : { k: 'sub' } }
class S extends T {}
export let f = () => [T(), new T().k, new S().k]`,
  `class Abs { constructor() { if (new.target === Abs) throw new TypeError('abstract'); this.t = new.target.name } } class Con extends Abs {}
export let f = () => { let m; try { new Abs() } catch (e) { m = e.message } return [m, new Con().t] }`,
  `class A { constructor() { this.v = 1 } }
export let f = () => { try { A(); return 'no' } catch (e) { return [e instanceof TypeError, e.message] } }`,
  `const p = { hi() { return 'hi ' + this.n } }, o = Object.create(p); o.n = 3
export let f = () => [o.hi(), Object.getPrototypeOf(o) === p, 'hi' in o, Object.hasOwn(o, 'hi'), Object.keys(o).join()]`,
  `const p = { a: 1 }, o = { __proto__: p, b: 2 }
export let f = () => { let s = ''; for (const k in o) s += k; return [o.a, o.b, s, Object.keys(o).join(), o.__proto__ === p] }`,
  `const o = Object.create({ a: 1 }, { b: { value: 2, enumerable: true }, c: { get() { return this.a + 5 } } })
export let f = () => [o.a, o.b, o.c, Object.keys(o).join()]`,
  `export let f = () => { const o = { n: 1, get d() { return this.n * 2 }, set d(v) { this.n = v }, z: 4 }; o.d = 5; const c = Object.create(o); c.n = 7; return [o.d, o.n, c.d, Object.keys(o).join()] }`,
  `var Q = function () { this.l = {} }, e = Q.prototype = {}; e.on = function (k, f) { (this.l[k] = this.l[k] || []).push(f); return this }; e.emit = function (k, ...a) { for (const f of this.l[k] || []) f.apply(this, a); return this }
export let f = () => { const q = new Q(); let s = 0; q.on('x', function (a, b) { s += a * b + (this === q ? 1 : 0) }).on('x', (a) => { s += a }).emit('x', 3, 4); return s }`,
  `class A { ['k' + 1]() { return 1 } static ['s' + 1] = 3; ['f' + 1] = 4; [Symbol.iterator]() { let i = 0; return { next: () => ({ done: i > 2, value: i++ }) } } *gen() { yield this.f1; yield 2 } }
export let f = () => { const a = new A(); return [a.k1(), A.s1, a.f1, [...a].join(), [...a.gen()].join()] }`,
  `class A { static #c = 0; static make() { A.#c++; return A.#c } static get count() { return A.#c } #priv() { return 'p' + this.v } v = 2; pub() { return this.#priv() } }
export let f = () => { A.make(); A.make(); return [A.count, new A().pub()] }`,
  `class A { m() { return this === undefined ? 'u' : 'd' } }
export let f = () => { const a = new A(), m = a.m; return [m(), a.m(), m.call(a), Object.getPrototypeOf(a) === A.prototype] }`,
  `class N { constructor(v, n) { this.v = v; this.n = n } sum() { return this.v + (this.n ? this.n.sum() : 0) } }
export let f = () => { let l = null; for (let i = 0; i < 100; i++) l = new N(i, l); return l.sum() }`,
  `const reg = {}; class A { constructor(k) { this.k = k } clone() { return new this.constructor(this.k + 1) } } class B extends A { b() { return 'b' + this.k } }
reg.B = B
export let f = () => [new reg.B(1).clone().b(), new reg['B'](5).b(), Reflect.construct(B, [9]).b(), Reflect.getPrototypeOf(B) === A]`,
  `class M extends Map { get2(k) { return this.get(k) * 2 } set(k, v) { return super.set(k, v + 1) } }
export let f = () => { const m = new M(); m.set('a', 3); return [m.get2('a'), m.size, m instanceof Map, m.has('a')] }`,
  `class P2 extends Promise { }
export let f = () => [typeof P2, Object.getPrototypeOf(P2) === Promise]`,
  `export let f = () => { const F = Error, G = TypeError; const e = new F('a'), g = new G('b'), h = F('c'); return [e.message, g.message, h.message, e instanceof F, g instanceof F, e instanceof G, F.prototype.isPrototypeOf(g), G.prototype.isPrototypeOf(e), F.name, G.name] }`,
  `export let f = () => { const o = {}, a = [], fn = () => 1; return [Object.getPrototypeOf(o) === Object.prototype, Object.getPrototypeOf(a) === Array.prototype, Object.getPrototypeOf(fn) === Function.prototype, Object.getPrototypeOf(Object.prototype) === null, o.constructor === Object, a.constructor === Array] }`,
  `export let f = () => { const o = { __proto__: { a: 1 }, b: 2 }; return Object.keys(o).join() }`,
  `export let f = () => { const o = { b: 2 }; Object.setPrototypeOf(o, { a: 1 }); return Object.keys(o).join() }`,
  `export let f = () => { const o = {}; Object.setPrototypeOf(o, { a: 1 }); o.b = 2; return Object.keys(o).join() }`,
  `class A { constructor() { this.x = 1 } }
export let f = () => { const o = new A(); return Object.keys(o).join() + JSON.stringify(o) + Object.values(o).join() }`,
  `export let f = () => { const F = Error, G = TypeError; const e = new F('a'); return [e instanceof G, e instanceof TypeError, e instanceof F] }`,
  `export let f = () => { const G = TypeError; return [new RangeError('b') instanceof G, ({}) instanceof G, new TypeError('q') instanceof G] }`,
]))

test('open model: prototypes, descriptors and members by name', () => answers([
  'export let f = () => { const o = { __proto__: { a: 1 }, b: 2 }; return o.a }',
  'export let f = () => { const o = { __proto__: { a: 1 }, b: 2 }, { a, b } = o; return [a, b, typeof o.a, Object.keys(o)] }',
  'const g = (x) => x.a, mk = (i) => i ? { a: 3, z: 1 } : Object.create({ a: 1 }); export let f = () => [g(mk(1)), g(mk(0)), g({ q: 1 })]',
  `const p = { hi() { return 'p' + this.n } }
export const a = () => { const o = Object.create(p); o.n = 3; return o.hi() }`,
  `const p = { hi() { return 'p' + this.n }, k: 5 }
export const a = () => { const o = { n: 4 }; Object.setPrototypeOf(o, p); return o.hi() + o.k }`,
  `function F(n) { if (!(this instanceof F)) return new F(n); this.n = n }
F.prototype.g = function () { return this.n + 1 }
export const a = () => F(3).g() + new F(4).g()`,
  `const mk = (T) => class extends T { x() { return 'x' + this.y() } }
class B { y() { return 1 } }
export const a = () => { const C = mk(B); return new C().x() }`,
  `const mk = () => { function Foo(a) { this.a = a } Foo.prototype.get = function () { return this.a }; return Foo }
const F = mk()
export const a = () => new F(3).get()`,
  `const mk = () => { function Foo(a) { this.a = a } Foo.prototype.get = function () { return this.a }; return { Foo } }
const m = mk()
export const a = () => new m.Foo(3).get()`,
  `const mt = (cb, mod) => () => (mod || cb((mod = { exports: {} }).exports, mod), mod.exports)
const r1 = mt((exports, module) => { function Foo(a) { this.a = a } Foo.prototype.get = function () { return this.a }; module.exports = Foo })
const r2 = mt((exports, module) => { const F = r1(); class G extends F { constructor(a) { super(a); this.b = 1 } sum() { return this.get() + this.b } } exports.G = G })
export const a = () => { const { G } = r2(); return new G(3).sum() }`,
  `export const a = () => { const o = {}; Object.defineProperty(o, 'x', { get: function () { return 5 }, enumerable: true }); return o.x }`,
  `export const a = () => { const o = { q: 1 }; let v = 0; Object.defineProperty(o, 'x', { get: function () { return v }, set: function (n) { v = n * 2 }, enumerable: true }); o.x = 4; return o.x + Object.keys(o).join() }`,
  `const ex = (e, t) => { for (var r in t) Object.defineProperty(e, r, { get: t[r], enumerable: !0 }) }
const ns = {}
ex(ns, { one: () => one, two: () => two })
let one = 1, two = 2
export const a = () => ns.one + ns.two
export const b = () => { one = 5; return ns.one }`,
  `export const a = () => { const o = { get v() { return 3 } }; const d = Object.getOwnPropertyDescriptor(o, 'v'); return typeof d.get + d.get() }`,
  `export const a = () => { const o = { v: 3 }; const d = Object.getOwnPropertyDescriptor(o, 'v'); return d.value + '' + d.enumerable }`,
  `class A { get z() { return this.q + 1 } constructor() { this.q = 1 } }
export const a = () => { const k = 'z'; return new A()[k] }`,
  `class A { m() { return 7 } }
export const a = () => { const k = 'm'; return new A()[k]() }`,
  `class A { m() { return 7 } }
export const a = () => 'm' in new A() && typeof A.prototype.m`,
  `class E extends Error { constructor(m) { super(m); this.code = 'X' } }
export const a = () => { try { throw new E('boo') } catch (e) { return e.code + e.message + (e instanceof E) + (e instanceof Error) } }`,
  `const mk = (T, c) => class extends T { constructor(m) { super(m); this.code = c } }
export const a = () => { const E = mk(RangeError, 'K'); try { throw new E('boo') } catch (e) { return e.code + e.message + (e instanceof RangeError) } }`,
  `export const a = () => { const w = new WeakMap(); const k = {}; w.set(k, 3); return w.get(k) }`,
  `export const a = () => { const s = Symbol('q'); const o = {}; o[s] = 4; return o[s] }`,
  `export const a = () => { const o = { a: 1, b: 2 }; delete o.a; return Object.keys(o).join() }`,
  `export const a = () => { const f = () => 1; f.x = 3; return f.x + f() }`,
  `function F() {} F.prototype.m = function () { return 1 }
export const a = () => typeof F.prototype.m + (Object.getPrototypeOf(new F()) === F.prototype)`,
  `export const a = () => { const b = new Uint8Array(4); b.tag = 3; return b.tag }`,
  `const h = function () { return h.n++ }; h.n = 1
export const a = () => h() + h()`,
  `export const a = () => { const o = {}; const k = ['x', 'y']; for (const i of k) Object.defineProperty(o, i, { value: i + 1, enumerable: true }); return o.x + o.y }`,
  `export const a = () => { class Q { static s = 4; static m() { return this.s } } return Q.m() }`,
  `export const a = () => { const c = { f() { return this === undefined } }; const g = c.f; return g() }`,
  `export let f = () => { const o = { a: 1 }; const g = (o, k, v) => { o[k] = v }; g(o, 'x', 2); return Object.getOwnPropertyNames(o).join() }`,
  `export let f = () => { const o = {}; const g = (o, k, v) => { o[k] = v }; g(o, 'x', 2); return Object.getOwnPropertyNames(o).join() }`,
  `const s = Symbol('q'); let n = 0
export let f = () => { const o = { a: 1, get b() { return this.a + 1 }, c: 3, set b(v) { this.a = v }, get d() { return this.b * 2 }, [s]: 5 }; o.b = 7; return [o.a, o.b, o.d, Object.keys(o).join(), o[s], JSON.stringify(o)] }`,
  `export let f = () => { const o = { get x() { return 1 }, x: 2, get y() { return 3 }, ...{ y: 9, z: 4 } }; return [o.x, o.y, o.z, Object.keys(o).join()] }`,
  `function MyErr(m) { this.name = 'MyErr'; const e = Error.call(this, m); this.message = m; this.same = e === this } MyErr.prototype = Object.create(Error.prototype); MyErr.prototype.constructor = MyErr
export let f = () => { const e = new MyErr('q'); return [e.message, e.name, e.same, e instanceof MyErr, e instanceof Error, e.constructor === MyErr] }`,
  `const has = Object.prototype.hasOwnProperty, ts = Object.prototype.toString, sl = Array.prototype.slice, push = Array.prototype.push
export let f = () => { const o = { a: 1 }, l = [1, 2, 3]; push.call(l, 4, 5, 6); push.apply(l, [7, 8]); return [has.call(o, 'a'), has.call(o, 'b'), ts.call([]), ts.call(o), sl.call(l, 1, 3), sl.call(l), sl.call(l, 2), l.length] }`,
  `const { hasOwnProperty: h2, toString: t2 } = Object.prototype
export let f = () => [h2.call({ q: 1 }, 'q'), t2.call(null), t2.call(new Date(0)), t2.call(1)]`,
  `const fns = { slice: Array.prototype.slice, join: Array.prototype.join, call: Function.prototype.call }
export let f = () => [fns.slice.call([1, 2, 3], 1), fns.join.call([1, 2], '-'), typeof fns.call]`,
  `const uncurry = (f) => (self, ...a) => f.apply(self, a); const S = uncurry(String.prototype.startsWith), M = uncurry(Array.prototype.map), R = uncurry(RegExp.prototype.test), G = uncurry(Map.prototype.get)
export let f = () => [S('abc', 'ab'), M([1, 2], x => x * 2), R(/a+/, 'caat'), G(new Map([['k', 4]]), 'k')]`,
  `class A { static make() { return new this() } get [Symbol.toStringTag]() { return 'Aa' } } 
export let f = () => [Object.prototype.toString.call(new A()), String(A.make())]`,
]))

test('open model: conversions through an inherited member', () => answers([
  `class A { toString() { return 'A!' } } class B extends A { get valueOf() { return () => 5 } }
export let f = () => { const a = new A(), b = new B(); return ['' + a, \`\${a}\`, String(b), b * 2, b + 1, [a, b].join(), a == 'A!'] }`,
  `class T { [Symbol.toPrimitive](h) { return h === 'number' ? 7 : h } } const o = Object.create(new T())
export let f = () => [+o, \`\${o}\`, o + '', o * 2]`,
  `class J { constructor() { this.x = 1 } toJSON(k) { return { k, y: this.x } } } class K2 extends J { }
export let f = () => JSON.stringify({ a: new J(), b: [new K2()] })`,
  `class E2 extends Error { toString() { return 'E2:' + this.message } }
export let f = () => { const e = new E2('q'); return [String(e), e + '', \`\${e}\`] }`,
  `class V extends Uint8Array { toString() { return 'V(' + this.length + ')' } }
export let f = () => { const v = new V(2); return ['' + v, String(v), \`\${v}\`] }`,
  `const p = { toString: undefined }; const q = Object.create({ valueOf() { return 3 } })
export let f = () => { let t = 0; try { \`\${p}\` } catch (e) { t = e instanceof TypeError ? 1 : 2 } return [t, q + 1, \`\${q}\`] }`,
  `class I { constructor(n) { this.n = n } *[Symbol.iterator]() { for (let i = 0; i < this.n; i++) yield i } } class I2 extends I { }
export let f = () => { const out = []; for (const x of new I2(3)) out.push(x); return [out, [...new I(2)], Array.from(new I2(4)), Math.max(...new I2(5))] }`,
  `class Th { then(r) { r(4) } } class Th2 extends Th { }
export let f = () => { let got = 0; Promise.resolve(new Th2()).then(v => { got = v }); return typeof new Th2().then }`,
  `export let f = () => { const o = { __proto__: null, a: 1 }; return [Object.keys(o).join(), o.a, '__proto__' in o] }`,
  `export let f = () => { const o = { ['__proto__']: 3, a: 1 }; return [Object.keys(o).join(), o.a] }`,
  `export let f = () => { const o = { __proto__: null }; o.x = 1; return [Object.keys(o).join(), o.x] }`,
  `class A { m() { return 1 } } export let f = () => { const a = new A(); return a.__proto__ === A.prototype }`,
]))

test('open model: what a program that names prototypes keeps of the rest', () => answers([
  `function f0() { return this === undefined ? 1 : 2 }
const g = f0
export let f = () => g()`,
  `function f0() { return this === undefined ? 1 : 2 }
export let f = () => f0.call(undefined)`,
  `function F() { return this === undefined ? 1 : 2 }
export let f = () => { F(); return typeof new F() }`,
  `export function f() { return this === undefined ? 1 : 2 }`,
  `function f0() { return this === undefined ? 1 : 2 }
export let f = () => { const o = { f0: 3 }; return f0() + o.f0 }`,
  `function f0() { return this.x }
export let f = () => { try { return f0() } catch (e) { return e instanceof TypeError } }`,
  `function P() { this.x = 1 }
P.prototype.m = () => 5
export let f = () => { const p = new P(); return p.x + p.m() }`,
  `function P() { this.x = 1 }
Object.assign(P.prototype, { m: function () { return this.x }, k: 5 })
export let f = () => { const p = new P(); return p.m() + p.k }`,
  `function Base(x) { this.x = x }
function Derived(x) { Base.call(this, x); this.y = 1 }
export let f = () => { const d = new Derived(4); return d.x + d.y }`,
  `function P(x) { this.x = x }
const mk = (C, v) => new C(v)
export let f = () => mk(P, 3).x + new P(1).x`,
  `function P(x) { this.x = x }
P.prototype.g = function () { return this.x * 2 }
const mk = (C, v) => new C(v)
export let f = () => mk(P, 3).g() + new P(1).g()`,
  `class K { constructor(x) { this.x = x } g() { return this.x * 2 } }
const mk = (C, v) => new C(v)
export let f = () => mk(K, 3).g() + new K(1).g()`,
]))

test('open model: accessors defined and inherited', () => answers([
  `export let f = () => { const o = {}; let n = 0; Object.defineProperty(o, 'x', { get() { n++; return 41 + n } }); return [o.x, o.x, n] }`,
  `export let f = () => { const o = { a: 1 }; Object.defineProperty(o, 'x', { get: function () { return this.a + 1 }, set: function (v) { this.a = v }, enumerable: true }); o.x = 10; return [o.x, o.a, Object.keys(o).join()] }`,
  `export let f = () => { const o = { a: 1 }; Object.defineProperty(o, 'x', { get() { return this.a }, configurable: true }); return [Object.keys(o).join(), 'x' in o, o.hasOwnProperty('x'), JSON.stringify(o)] }`,
  `export let f = (k) => { const o = { a: 1 }; Object.defineProperty(o, 'x', { get() { return this.a + 5 } }); const g = (o, k) => o[k]; return [g(o, 'x'), g(o, 'a'), g(o, k)] }`,
  `export let f = () => { const o = {}; Object.defineProperty(o, 'x', { get() { return 1 } }); try { o.x = 5; return 'no' } catch (e) { return [e instanceof TypeError, o.x] } }`,
  `export let f = () => { const o = { x: 3 }; Object.defineProperty(o, 'x', { get() { return 9 } }); return [o.x, o['x']] }`,
  `export let f = () => { const o = { b: 2 }; for (const k of ['p', 'q']) Object.defineProperty(o, k, { get: () => k + '!', enumerable: true }); let s = ''; for (const k in o) s += k + '=' + o[k] + ';'; return s }`,
  `export let f = () => { const fn = () => 1; Object.defineProperty(fn, 'v', { get() { return 7 }, set(v) { fn.w = v } }); fn.v = 3; return [fn.v, fn.w] }`,
  `export let f = () => { const o = {}; Object.defineProperty(o, 'x', { get() { return 1 }, set(v) {}, configurable: true }); Object.defineProperty(o, 'x', { value: 5, configurable: true, writable: true }); const a = o.x; o.x = 6; return [a, o.x] }`,
  `export let f = () => { const o = {}; let s = 1; Object.defineProperty(o, 'x', { get() { return s }, configurable: true }); Object.defineProperty(o, 'x', { set(v) { s = v }, configurable: true }); o.x = 8; return o.x }`,
  `export let f = () => { const o = {}; Object.defineProperty(o, 'x', { get() { return { m(a) { return a * 2 } } } }); return o.x.m(4) }`,
  `export let f = () => { const o = { k: 3 }; Object.defineProperty(o, 'add', { get() { return function (a) { return a + this.k } } }); return o.add(4) }`,
  `export let f = () => { const o = {}; Object.defineProperty(o, 'x', { get() { return 1 }, enumerable: true }); const d = Object.getOwnPropertyDescriptor(o, 'x'); return [typeof d.get, d.get(), d.set === undefined, d.enumerable, d.configurable] }`,
  `export let f = () => { const o = { a: 1 }; Object.defineProperty(o, 'x', { get() { return this.a + 1 }, enumerable: true }); return [JSON.stringify(o), Object.values(o).join(), JSON.stringify(Object.entries(o))] }`,
  `export let f = () => { const o = { a: 1 }; Object.defineProperty(o, 'x', { get() { return this.a + 1 }, enumerable: true }); const p = { ...o }, q = Object.assign({ z: 0 }, o); o.a = 9; return [p.x, q.x, o.x, JSON.stringify(p), JSON.stringify(q)] }`,
  `export let f = () => { const o = { a: 1 }; Object.defineProperty(o, 'x', { get() { return this.a + 1 }, enumerable: true }); const { x, ...rest } = o; const { a, ...r2 } = o; return [x, JSON.stringify(rest), JSON.stringify(r2)] }`,
  `export let f = () => { let n = 0; const o = {}; Object.defineProperty(o, 'x', { get() { return n }, set(v) { n = v * 2 } }); o.x = 1; o.x += 3; o.x++; return [o.x, n] }`,
  `export let f = () => { const o = {}; Object.defineProperties(o, { a: { get() { return 1 }, enumerable: true }, b: { value: 2, enumerable: true } }); return [o.a, o.b, o.a + o.b] }`,
  `const gi = (t, all) => { for (var n in all) Object.defineProperty(t, n, { get: all[n], enumerable: true, configurable: true, set: (v) => all[n] = () => v }) }
let ex = {}; gi(ex, { one: () => 1, two: () => g }); let g = (x) => x * 3
export let f = () => { ex.one = 5; return [ex.one, ex.two(4), Object.keys(ex).join()] }`,
  `var { defineProperty: bc, getOwnPropertyDescriptor: gd, keys: ks } = Object
export let f = () => { const o = { q: 1 }; bc(o, 'z', { get() { return this.q * 7 }, enumerable: !0 }); return [o.z, ks(o).join(), gd(o, 'z').enumerable, gd(o, 'nope') === undefined] }`,
  `class A { constructor() { this.v = 4; Object.defineProperty(this, 'dbl', { get: () => this.v * 2, set: (x) => { this.v = x } }) } m() { return this.dbl } }
export let f = () => { const a = new A(); a.dbl = 6; return [a.dbl, a.m(), a.v] }`,
  `function E() { this.l = {}; this.n = 2 } E.prototype.on = function (k, f) { this.l[k] = f; return this }
export let f = () => { const e = new E(); Object.defineProperty(e, 'size', { get() { return this.n } }); e.n = 5; e.on('a', () => 1); return [e.size, Object.keys(e.l).join()] }`,
  `export let f = () => { const a = [1, 2, 3]; Object.defineProperty(a, 'last', { get() { return this[this.length - 1] } }); a.push(9); return [a.last, a.length] }`,
  `export let f = () => { const o = {}; Object.defineProperty(o, 'x', { get() { return undefined } }); return [o.x === undefined, o.x ?? 'd', o?.x, 'x' in o] }`,
  `export let f = () => { const m = {}; const h = (name, get) => { Object.defineProperty(m, name, { get, enumerable: true }) }; h('aa', () => 1); h('bb', () => 2); return m.aa + m.bb + m['a' + 'a'] }`,
  `export let f = () => { const o = { n: 0 }; Object.defineProperty(o, 'next', { get() { this.n++; return this.n } }); let s = 0; for (let i = 0; i < 5; i++) s += o.next; return [s, o.n] }`,
  `export let f = () => { const o = {}; Object.defineProperty(o, 'x', { get() { throw new Error('boom') } }); try { return o.x } catch (e) { return e.message } }`,
  `export let f = () => { const o = {}; Object.defineProperty(o, 'x', { get() { return 1 }, configurable: true }); delete o.x; o.x = 3; return [o.x, Object.keys(o).join()] }`,
  `export let f = () => { const o = { deep: {} }; Object.defineProperty(o.deep, 'x', { get() { return 1 } }); const r = o.deep.x; const { deep: { x } } = o; return [r, x] }`,
  `export let f = () => { const o = { a: 1 }; Object.defineProperty(o, 'x', { get() { return this.a + 1 }, enumerable: true }); Object.defineProperty(o, 'h', { get() { return 5 } }); const p = { ...o }; o.a = 9; return [p.x, p.h, o.h, Object.keys(p).join(), 'h' in p] }`,
  `export let f = () => { const o = { a: 1, x: 2 }; Object.defineProperty(o, 'x', { get() { return this.a + 1 } }); const p = { ...o, z: 4 }; o.a = 9; return [p.x, o.x, p.z, JSON.stringify(p)] }`,
  `export let f = () => { const o = { a: 1 }; const g = (o, k, v) => { o[k] = v }; g(o, 'x', 2); return [Object.values(o).join(), Object.entries(o).join(), Object.keys(o).join()] }`,
  `export let f = () => { const o = { a: 1 }; Object.defineProperty(o, 'x', { value: 2, enumerable: true }); return [Object.values(o).join(), Object.entries(o).join(), Object.keys(o).join()] }`,
  `var Bc = Object.create, { getPrototypeOf: gp, defineProperty: bc, getOwnPropertyNames: Mc } = Object
export let f = () => { const o = { q: 1 }; bc(o, 'z', { get() { return this.q * 7 }, enumerable: !0 }); return [o.z, Mc(o).join()] }`,
  `export let f = () => { const fs = [Object.defineProperty]; const o = { q: 1 }; fs[0](o, 'z', { get() { return this.q * 7 } }); return o.z }`,
  `var { min, max: mx } = Math
export let f = () => { const a = [3, 1]; return [min(a[0], a[1]), mx(...a)] }`,
  `export let f = () => { const o = { a: 1 }; Object.defineProperty(o, 'x', { get() { return 1 }, enumerable: true }); Object.defineProperty(o, 'h', { get() { return 5 } }); return Object.getOwnPropertyNames(o).join() }`,
]))

test('open model: `Reflect`, `Symbol.hasInstance`, classes held and tested, methods lent', () => answers([
  `function A() { } const o = { t(n, a) { return Function.prototype[Symbol.hasInstance].call(n, a) } }
export let f = () => [o.t(A, new A()), o.t(A, {})]`,
  `class A { constructor(x) { this.x = x } get y() { return this.x + 1 } }
export let f = () => { const o = { a: 1, b: 2 }, d = Reflect.defineProperty(o, 'c', { value: 3, enumerable: true })
  return [Reflect.ownKeys(o), Reflect.has(o, 'a'), Reflect.has(o, 'z'), Reflect.get(o, 'b'), Reflect.set(o, 'a', 9), o.a, Reflect.deleteProperty(o, 'b'), Object.keys(o), d, o.c, Reflect.getOwnPropertyDescriptor(o, 'c').value,
    Reflect.construct(A, [4]).y, Reflect.apply(Math.max, null, [1, 5, 2]), Reflect.getPrototypeOf(new A(1)) === A.prototype, Reflect.get(new A(2), 'y'), [1, 2].map(k => Reflect.has({ 1: 1 }, k))] }`,
  `const lib = { Buffer: Buffer }
const { Buffer: B } = lib
function Legacy() {}
Object.setPrototypeOf(Legacy.prototype, { z: 1 })
const u = new Uint8Array([97, 98]), b = Buffer.from('ab')
export let f = () => [u instanceof B, b instanceof B, u instanceof Buffer, b instanceof Buffer, B.isBuffer(u), B.isBuffer(b), u instanceof Uint8Array, b instanceof Uint8Array, new Legacy().z, typeof B, B === Buffer].join()
export let g = (o = 0) => { let x = o ? lib : { Buffer: Legacy }; return [u instanceof x.Buffer, b instanceof x.Buffer].join() }
export let h = () => { let { Buffer: x } = lib; return [u instanceof x, b instanceof x, x.from(u) instanceof x].join() }
function Plain() {}
class K2 { m() {} }
const all = [Plain, K2, () => 1, Map, Buffer, Uint8Array]
const vals = [1, null, {}, [], u, b, new K2, new Plain, new Map, Object.create(Plain.prototype)]
export let k = () => all.map((F) => { let r = ''; for (const v of vals) { try { r += v instanceof F ? 1 : 0 } catch (e) { r += 'T' } } return r }).join(' ')`,
  `const slice = Array.prototype.slice, has = Object.prototype.hasOwnProperty, ts = Object.prototype.toString, L = { cc: String.prototype.charCodeAt, push: Array.prototype.push }
function args() { return slice.call(arguments, 1).join() }
export let f = (k = 'a') => { const o = { a: 1 }, xs = [1]; L.push.apply(xs, [2, 3]); return [args(1, 2, 3), has.call(o, k), has.call(o, 'q'), ts.call([]), ts.call(null), ts.call(new Date(0)), L.cc.call('abc', 1), xs.join(), Array.prototype.map.call('abc', c => c + c).join(), Array.prototype.concat.apply([], [[1], [2, 3]]).length] }`,
]))

test('open model: a builtin held as a value has its static members', () => answers([
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
const T = [Uint8Array, Float32Array]; export let f = () => T.map(C => [C.from([1, 2]).length, C.BYTES_PER_ELEMENT, C.of(1).length, C.name])`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
const T = { A: Array }; export let f = () => [T.A.isArray([]), T.A.from('ab').join(), T.A.of(1, 2).length]`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
const T = { O: Object }; export let f = () => [T.O.keys({ a: 1 }).join(), T.O.assign({}, { b: 1 }).b]`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
const T = { N: Number, S: String, D: Date }; export let f = () => [T.N.isInteger(3), T.S.fromCharCode(65), T.D.now() > 0, T.N.MAX_SAFE_INTEGER, T.D.UTC(2000, 1)]`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
const T = { P: Promise }; export let f = () => [typeof T.P.resolve(3).then, typeof T.P.all]`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
class D extends Date { y() { return this.getUTCFullYear() } } export let f = () => [new D(0).y(), D.UTC(2000, 1), typeof D.now()]`,
  // (named as a member of every object is, of the compiler's own tables too)
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
const T = { O: Object, E: Error }; export let f = () => [typeof T.O.valueOf, typeof T.O.hasOwnProperty, typeof T.E.toString]`,
]))
test('open model: the array a method makes is of its receiver\'s class', () => answers([
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
class V extends Uint8Array { k() { return this.length } }
export let f = () => { const a = V.from([1, 2, 3]), b = V.of(4, 5), c = a.map(x => x * 2), d = a.slice(1), e = a.filter(x => x > 1), g = a.subarray(1); return [a, b, c, d, e, g].map(x => x instanceof V ? x.k() + ':' + x.join('/') : 'no') }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
class L extends Array { last() { return this[this.length - 1] } }
export let f = () => { const a = L.from([1, 2, 3]), b = L.of(4, 5), c = a.map(x => x * 2), d = a.slice(1), e = a.filter(x => x > 1), g = a.concat([9]); return [a, b, c, d, e, g].map(x => x instanceof L ? x.last() + ':' + x.join('/') : 'no') }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
class L extends Array { last() { return this[this.length - 1] } } export let f = () => { const a = new L(1, 2, 3); a.push(4); return [a.last(), a.length, Array.isArray(a), a instanceof L, a.join(), a.map(x => x + 1).join()] }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
class V extends Uint8Array { k() { return this.length } } export let f = () => { const v = new V(3); v[1] = 300; return [v.k(), v[1], v.BYTES_PER_ELEMENT, V.BYTES_PER_ELEMENT, v.slice(1).length] }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
class V extends Uint8Array { static get [Symbol.species]() { return Uint8Array } } class W extends Float64Array { constructor(...a) { super(...a); this.made = 1 } }
const mix = (B) => class extends B { sum() { return this.reduce((a, b) => a + b, 0) } }, X = mix(Int16Array)
export let f = () => { const v = new V(4), w = new W([1, 2, 3]).subarray(1), x = new X([1, 2, 3]); return [v.slice(1) instanceof V, v.map(a => a).length, w.made, w[0], x.map(a => a * 2).sum(), x.filter(a => a > 1).sum(), x.slice(1).sum()] }`,
]))
// (ECMA-262 24.1.1.1, 24.2.2.1: the member is read once, where there are entries at all, before the first is; each entry an object)
test('open model: a collection made of entries is filled by its class\'s own member', () => answers([
  `const mk = (B) => class extends B { set(k, v) { return super.set(k, v + 1) } }
export let f = () => { const L = mk(Map), l = new L([[1, 2], ['a', 3]]); return [l.get(1), l.get('a'), l.size, l instanceof L, l instanceof Map, new L().size, new L(null).size, new L(undefined).size, new L(new Map([[5, 6]])).get(5)] }`,
  `const mk = (B) => class extends B { add(v) { return super.add(v * 2) } }
export let f = () => { const S = mk(Set), s = new S([1, 2, 3, 3]); class T extends S { add(v) { return super.add(v + 1) } } return [[...s], [...new T([1, 5])], new T(new Set([4])).has(10), [...new S('12')], s.size] }`,
  `const mk = (B) => class extends B { extra() { return this.size } }
export let f = () => { const L = mk(Map), S = mk(Set); return [new L([[1, 2], [3, 4]]).extra(), [...new L([[1, 2]]).entries()], new S([1, 1, 2]).extra(), new L([[1, 2]]).set(3, 4).extra()] }`,
  `let log = ''
const mk = (B) => class extends B { get set() { log += 'g'; return (k, v) => { log += k; return super.set(k, v) } } }
export let f = () => { log = ''; const L = mk(Map), l = new L([['a', 1], ['b', 2]]); new L(); return [log, l.get('b')] }`,
  `const mk = (B) => class extends B { n = 7; set(k, v) { return super.set(k, this.n === undefined ? v : -v) } }
export let f = () => { const L = mk(Map), l = new L([[1, 2]]); l.set(3, 4); return [l.get(1), l.get(3), l.n] }`,
  `let log = ''
const src = { [Symbol.iterator]() { let i = 0; return { next() { log += 'n'; return { done: i > 2, value: [i++, 9] } }, return() { log += 'r'; return {} } } } }
const mk = (B) => class extends B { set(k, v) { log += k; if (k === 1) throw new RangeError('one'); return super.set(k, v) } }
export let f = () => { log = ''; const L = mk(Map); let m; try { new L(src); m = 'none' } catch (e) { m = e.name + e.message } return [m, log] }`,
  `const mk = (B) => class extends B { set(k, v) { return super.set(k, v) } }
export let f = () => { const L = mk(Map), t = (x) => { try { new L(x); return 'none' } catch (e) { return e.name } }; return [t([1]), t([[1, 2], null]), t([]), t([{ 0: 'k', 1: 'v' }])] }`,
  `const mk = (B) => { const C = class extends B { }; C.prototype.set = 5; return C }
export let f = () => { const L = mk(Map), t = (x) => { try { new L(x); return 'none' } catch (e) { return e.name } }; return [t([[1, 2]]), t(), t(null)] }`,
  `const map = (B, k) => class extends B { [k](a, b) { return super.set(a, b + 1) } }, set = (B, k) => class extends B { [k](a) { return super.add(a) } }
export let f = () => { const o = {}, W = map(WeakMap, 'set'), V = set(WeakSet, 'add'); return [new W([[o, 1]]).get(o), new V([o]).has(o), new (map(Map, 's' + 'et'))([[1, 1]]).get(1)] }`,
]))

// An Error has a message of its own where it is given one, and no name (20.5.1.1): the rest is what its class's prototypes hold as the read is made.
const GIVE = 'const give = (C, k, v) => { C.prototype[k] = v }; '
test('open model: the name and the message of an Error are those of its class', () => answers([
  `class A extends Error {} class B extends A {} ${GIVE}
export let f = () => { give(A, 'name', 'A'); const b = new B('q'), out = [b.name, b + '']; give(B, 'name', 'B'); return [...out, b.name, String(b), new A('r') + '', new Error('s') + ''] }`,
  `class A extends Error {} ${GIVE}
export let f = () => { give(A, 'message', 'none'); return [new A().message, new A(undefined) + '', new A('') + '', new A(null).message, new A('own') + ''] }`,
  `class A extends Error {} ${GIVE}
export let f = () => { const e = new A('x'), none = new A(); give(A, 'name', 'late'); const was = e.name; e.name = 'own'; give(A, 'name', 'later')
  return [was, e.name, e + '', Object.hasOwn(none, 'name'), Object.hasOwn(none, 'message'), Object.hasOwn(e, 'message'), 'name' in none, Object.keys(none).length] }`,
  // what an Error has of its class stays where its own is removed
  `class A extends Error {} ${GIVE}
export let f = () => { give(A, 'name', 'A'); const e = new A('x'), t = new RangeError('y'), out = [delete e.name, e.name]; e.name = 'own'; out.push(e.name, delete e.name, e.name, e + ''); for (const k of ['name', 'zz']) out.push(delete t[k], t[k]); return [...out, t + ''] }`,
  `class A extends Error { constructor(m, c) { super(m); this.code = c; this.name = this.constructor.name } } class B extends A {} ${GIVE}
export let f = () => { give(B, 'extra', 4); const e = new B('m', 7); return [e.name, e.message, e.code, e.extra, e + ''] }`,
  `class A extends Error { get name() { return 'G' + this.code } get message() { return 'M' + this.code } constructor() { super(); this.code = 3 } } ${GIVE}
export let f = () => { give(A, 'extra', 4); const e = new A(); return [e.name, e.message, e + '', e.extra] }`,
  `class A extends Error {} class T extends TypeError {} for (const [C, n] of [[A, 'A'], [T, 'T']]) C.prototype.name = n
export let f = () => { const out = []; for (const C of [A, T, RangeError]) try { throw new C('z', { cause: 1 }) } catch (e) { out.push(e.name, e.message, e.cause, e + '', e instanceof TypeError) } return out }`,
  // to the host, thrown
  `class A extends Error {} ${GIVE} export let f = () => { give(A, 'name', 'A'); throw new A('q') }`,
  `class A extends Error {} ${GIVE} export let f = () => { give(A, 'message', 'none'); throw new A() }`,
  // what inherits from an Error and is none: `Error.prototype.toString` is on the prototype it is made from (20.5.3.4)
  `const inherits = (C, B) => { C.prototype = Object.create(B.prototype); C.prototype.constructor = C }
function A(m) { this.message = m } inherits(A, Error); A.prototype.name = 'A'
export let f = () => { const e = new A('m'), none = new A(''); return [e + '', e.toString(), none + '', e.name, e instanceof Error] }`,
  `function A(m) { this.message = m } A.prototype = Object.create(Error.prototype); ${GIVE}
export let f = () => { const plain = new A('p') + ''; give(A, 'name', ''); return [plain, new A('m') + ''] }`,
  // an Error that others inherit from has a prototype of its own
  `function A(m) { this.message = m } A.prototype = new Error(); A.prototype.name = 'A'; function T(m) { this.message = m } T.prototype = new TypeError
export let f = () => { const e = new A('x'), t = new T('y'); return [e + '', e.toString(), e instanceof Error, e instanceof A, t + '', t.name, t instanceof TypeError, t instanceof RangeError] }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {}), base = new Error('b'), o = Object.create(base), q = { message: 'm' }; Object.setPrototypeOf(q, Error.prototype)
export let f = () => [o.message, o.name, o instanceof Error, Object.hasOwn(o, 'message'), q.name, q instanceof Error, q + '']`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {}); class A extends TypeError {}
export let f = () => { const out = []; for (const C of [Error, TypeError, RangeError, A]) { const e = new C('m' + out.length), o = Object.create(Object.create(e)); out.push(o.name, o.message, o + '', o instanceof C, o instanceof RangeError, Object.keys(e).length) } return out }`,
]))

test('open model: a private name is of the objects its class made', () => answers([
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
class A { #x = 1; static r(o) { try { return o.#x } catch (e) { return e.message } } static w(o) { try { o.#x = 2; return 'w' + o.#x } catch (e) { return e.message } } static i(o) { return #x in o } static q(o) { return o?.#x } }
export let f = () => [A.r(new A()), A.r({}), A.w({}), A.w(new A()), A.i({}), A.i(new A()), A.q(null), A.q(new A()), A.r([]), A.r(5)]`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
class A { #m(k) { return 5 + k } get #g() { return 7 } eq(o) { return this.#m(1) === o.#m(1) && o.#g } } class B extends A { }
export let f = () => { const r = [new A().eq(new B())]; try { r.push(new A().eq({})) } catch (e) { r.push(e.name) } return r }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
class A { #n = 1; add(o) { o.#n += 2; o.#n++; ++o.#n; return this.#n + o.#n } }
export let f = () => [new A().add(new A())]`,
]))
test('open model: every static member a held builtin is given is one jz has', () => {
  const src = `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {}), T = { ${Object.keys(STATICS).join()} }
export let f = () => [${Object.entries(STATICS).flatMap(([n, of]) => Object.keys(of).map(m => `typeof T.${n}.${m}`)).join()}]`
  is(jz(src, { optimize: false }).exports.f(), oracle(src).f())
})
test('open model: a getter runs once, whatever it answers', () => answers([
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {}); const m = new Map(); let n = 0;
class A { get u() { n++; return undefined } get v() { n++; return null } get w() { n++; return 3 } } m.set(1, new A()); m.set(2, {}); Object.defineProperty(m.get(2), 'u', { get() { n++; return undefined } })
export let f = () => { const a = m.get(1), b = m.get(2), r = []; n = 0; r.push(a.u, n); n = 0; r.push(b.u, n); n = 0; r.push(a.v, n); n = 0; r.push(a?.u, n); n = 0; const { u, w } = a; r.push(u, w, n); n = 0; const k = 'u'; r.push(a[k], n); n = 0; for (const q of ['u', 'v', 'w']) r.push(a[q], b[q], n); n = 0; for (let i = 0; i < 3; i++) r.push(a.u, a.w, n); return r }`,
]))
// Where nothing is laid out at a site, an operation on a value of no known kind is a call of one function
// (src/compile/emit/apart.js): the receiver, the member, then the arguments, as ECMA-262 13.3.6.1 has them.
test('open model: a member called is read before its arguments are, and after its receiver', () => answers([
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {}); const m = new Map(), log = []; const t = (k, v) => { log.push(k); return v }
class A { get push() { log.push('get'); return (...a) => { log.push('call'); return a.length } } slice(a, b) { return 'own' + a + b } at(i) { return 'at' + i } }
m.set(1, new A()); m.set(2, [1, 2, 3]); m.set(3, 'abc'); m.set(4, new Uint8Array([4, 5, 6])); m.set(5, null); m.set(6, { slice: 5 }); m.set(7, {})
export let f = () => { const r = []; for (const k of [1, 2, 3, 4, 5, 6, 7]) { const o = m.get(k); try { r.push(String(o.slice(t('a', 0), t('b', 2)))) } catch (e) { r.push(e.name) } try { r.push(o.at(1)) } catch (e) { r.push(e.name) } }
  r.push(m.get(1).push(t('x', 1), t('y', 2)), m.get(2).push(t('z', 4)), m.get(2).length); const one = m.get(2); r.push(one.slice(1).length, one.indexOf(3), one.length); return [r, log] }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {}); const m = new Map(); m.set(1, [1, 2, 3, 4]); m.set(2, new Uint8Array([1, 2, 3])); m.set(3, 'word'); m.set(4, { length: 9 }); m.set(5, 7); m.set(6, () => 1); m.set(7, null)
export let f = () => { const r = []; for (const k of [1, 2, 3, 4, 5, 6, 7]) { const o = m.get(k); try { r.push(o.length, o[1], new Uint8Array(o).length) } catch (e) { r.push(e.name) } } const a = m.get(1), b = m.get(2), c = m.get(4); r.push(a.length, b.length, c.length, a[0], b['length'], new Uint8Array(b).length, new Float64Array(a)[3]); return r }`,
]))
test('open model: a copy takes the own keys, the Symbols among them', () => answers([
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {}); const m = new Map(), S = Symbol('s'); m.set(1, { a: 1, b: 'x', [S]: 5 }); m.set(2, [7, 8]); m.set(3, 'hi'); m.set(4, null); m.set(5, 5); m.set(6, { get g() { return 4 } })
export let f = () => { const r = []; for (let i = 1; i < 7; i++) { const o = m.get(i); r.push(Object.assign({}, o, { t: i }), { ...o, k: 1 }, Object.assign({}, o)[S], { ...o }[S]); const { a, ...rest } = o ?? {}; r.push(rest) } return JSON.stringify(r) }`,
]))
// The runtime's own lookup (module/collection/linked.js): an object of the open model is a table of its own keys and a
// link to its prototype; a constructor's table is made for the names it gives `this`.
test('open model: a constructor takes as many arguments as it is given, spread ones among them', () => answers([
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
class A { constructor(...a) { this.n = a.length; this.s = a.join('-') } } class B extends A { constructor(a, b, c, d, e) { super(a, b, c, d, e); this.e = e } } class C extends A {} class D extends B { constructor() { super(...arguments); this.k = arguments.length } }
class E extends A { constructor() { super() } } class F extends A { constructor(x) { super(x) } } class G extends A { constructor(x, y) { super(x, y) } } class H extends A { constructor(x, y, z) { super(x, y, z) } }
export let f = () => { const r = [], l = [1, 2, 3, 4, 5, 6]; const t = (o) => r.push([o.n, o.s, o.e, o.k, Object.keys(o).join()])
  t(new A()); t(new A(1)); t(new A(1, 2)); t(new A(1, 2, 3)); t(new A(1, 2, 3, 4)); t(new A(1, 2, 3, 4, 5)); t(new A(...l)); t(new A(0, ...l, 7)); t(new B()); t(new B(1, 2)); t(new B(...l)); t(new C(1, 2, 3, 4)); t(new C(...l)); t(new D(1)); t(new D(...l)); t(new E(9)); t(new F(1, 2)); t(new G(1)); t(new H(1, 2, 3, 4)); return JSON.stringify(r) }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {}); const held = new Map(); class A { constructor(x, y) { this.x = x; this.y = y; this.t = new.target === A } } function F(x, y, z, w) { this.a = [x, y, z, w]; this.l = arguments.length }
held.set('A', A); held.set('F', F)
export let f = () => { const r = []; for (const k of ['A', 'F']) { const C = held.get(k), l = [1, 2, 3, 4, 5]; r.push(new C, new C(1), new C(1, 2), new C(1, 2, 3), new C(1, 2, 3, 4), new C(...l), Reflect.construct(C, l)) } return JSON.stringify(r) }`,
]))
test('open model: an instance grows past the names its constructor gives it, and a base past its own', () => answers([
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
class A { constructor() { this.a = 1; this.b = 2 } } class B extends A { constructor() { super(); this.c = 3; this.d = 4; this.e = 5; this.f = 6 } more(n) { for (let i = 0; i < n; i++) this['k' + i] = i; return this } }
class Z { } class Y extends Z { q = 1; r = 2; s; t = 4 }
export let f = () => { const r = []; for (const n of [0, 1, 2, 5, 9, 30, 200]) { const o = new B().more(n); let s = 0; for (const k in o) if (typeof o[k] === 'number') s += o[k]; r.push(Object.keys(o).length, s, o.a, o.f, o['k' + (n - 1)], Object.keys(o).slice(0, 8).join()) }
  const y = new Y(), z = new Z(); z.p = 1; y.p = 5; delete y.q; y.q = 7; r.push(Object.keys(y).join(), JSON.stringify(y), JSON.stringify(z), y instanceof Z); return JSON.stringify(r) }`,
]))
test('open model: what stands nearest answers, a missing value and an accessor as any other', () => answers([
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {}); const m = new Map();
class A { get g() { return 'up' + this.v } set g(x) { this.v = x * 2 } m() { return 'A' } } class B extends A { m() { return 'B' + super.m() } } class C extends B {}
A.prototype.d = 'data'; A.prototype.z = 0; m.set(1, new C()); m.set(2, new B())
export let f = () => { const r = [], a = m.get(1), b = m.get(2); r.push(a.d, a.z, 'd' in a, Object.hasOwn(a, 'd')); a.d = undefined; r.push(a.d === undefined, 'd' in a, Object.hasOwn(a, 'd'), b.d); delete a.d; r.push(a.d)
  a.g = 4; b.g = 5; r.push(a.g, b.g, a.v, Object.keys(a).join()); a.m = () => 'own'; r.push(a.m(), b.m()); delete a.m; r.push(a.m()); C.prototype.m = () => 'C'; r.push(a.m(), b.m()); a.z++; r.push(a.z, b.z); for (const k of ['g', 'z', 'm', 'none']) r.push(typeof a[k], k in b); return JSON.stringify(r) }`,
  `const p = { get full() { return this.a + '/' + this.b }, set full(v) { [this.a, this.b] = v.split('/') }, k: 1 }, o = Object.create(p), q = Object.create(o, { b: { value: 'own', writable: true, enumerable: true, configurable: true } })
export let f = () => { const r = []; o.a = 'x'; o.b = 'y'; r.push(o.full, q.full); q.full = '1/2'; r.push(o.full, q.full, Object.keys(q).join(), q.k); p.k = 2; r.push(q.k, o.k); q.k = undefined; r.push(q.k === undefined, o.k); Object.setPrototypeOf(q, null); r.push(q.full === undefined, q.a, Object.getPrototypeOf(q)); return JSON.stringify(r) }`,
]))

test('open model: accessors under an index, a constructor held by a var, strict code, delete through super', () => answers([
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {}); let log = []
const o = { get 0() { log.push('g0'); return 'zero' }, set 0(v) { log.push('s0' + v) }, get [1]() { return 'one' }, set [1](v) { log.push('s1' + v) } }
class A { get 0() { return 'A' + this.z } set 0(v) { this.z = v } 5() { return 'five' } } const m = new Map([[1, new A()]])
export let f = () => { const r = [o[0], o['0'], o[1]], b = m.get(1); o[0] = 4; o['0'] = 5; for (let i = 0; i < 2; i++) { r.push(o[i]); o[i] = i + 7 } const k = '1'; r.push(o[k]); o[k] = 9; b[0] = 2; for (let i = 0; i < 6; i += 5) r.push(typeof b[i]); return [r, log, 0 in o, Object.keys(o), b[0], b[5]()] }`,
  `var F = function () { return this }, G = function () { this.a = 1; return this }; function H() { return [this] }
export let f = () => [typeof new F(), new F() instanceof F, new G().a, Array.isArray(new H())]`,
  `'use strict'; const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {}); function g() { return this === undefined } const held = new Map([[1, g]])
export let f = () => { const h = held.get(1); return [g(), h()] }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {}); class A { get x() { return 1 } } class B extends A { m() { try { return delete super.x } catch (e) { return e.name } } }
export let f = () => [new B().m(), new B().x]`,
]))

// The open model takes what the closed one refuses. An error of another make (a check of the compiler's own, a callback's) is
// the program's answer: compiled again, it was never seen.
test('open model: only a refusal of the source is compiled again', () => {
  if (onKernel()) return   // the native compiler's: the kernel's host asks by the message (scripts/self.js)
  const src = `class C { constructor(n) { this.l = [n, n + 1] } sum() { return this.l[0] + this.l[1] } }
    const kept = [], g = (n) => { const c = new C(n); kept.push(c); return c.sum() }
    export const f = (n) => { let s = 0; for (let i = 0; i < n; i++) s += g(i); return s }`
  let asked = 0, said = ''
  try { compileInProcess(src, { optimize: 2, whyNotRewind: () => { asked++; throw new Error('no refusal') } }) } catch (e) { said = e.message }
  is([said, asked], ['no refusal', 1])
})

// What only the whole program can tell (a constructor function a value holds, a class of closures one does, an accessor described)
// is settled once every module is read, the last of them one of jz's own where the program has async functions or iterators' helpers.
const SETTLED = [
  [JC.newHeld, 'function P(x) { this.x = x }\nconst cs = [P];\nexport let f = () => new cs[0](5).x'],
  [JC.newHeld, 'function P(x) { this.x = x }\nconst mk = (K, v) => new K(v);\nexport let f = () => mk(P, 5).x'],
  [JC.testHeld, 'const mk = () => { class P { constructor(x) { this.x = x } } return P }\nconst R = mk(), Q = mk();\nexport let f = () => [new R(5) instanceof R, new R(5) instanceof Q].join()'],
  [JC.describedAccessor, "class A { get v() { return 3 } }\nexport let f = () => typeof Object.getOwnPropertyDescriptor(new A(), 'v')"],
  [JC.describedAccessor, "const o = { get v() { return 3 } };\nexport let f = () => typeof Object.getOwnPropertyDescriptor(o, 'v').get"],
]
const LAST = ['', 'async function later() { await 0; return 1 }\nexport let g = () => { later(); return 1 }\n', 'function* gen() { yield 1; yield 2 }\nexport let g = () => gen().map((x) => x + 1).toArray().join()\n']
test('open model: what the closed one settles last it refuses, whatever module was read last', () => {
  const all = LAST.flatMap((beside) => SETTLED.map(([why, src]) => [why, beside + src]))
  answers(all.map(([, src]) => src))
  if (onKernel()) return   // (its host hands on whatever is refused)
  for (const [why, src] of all) { let said = 'compiled'; try { compileInProcess(src, { optimize: 2, _open: false }) } catch (e) { said = e.message } is(said.includes(why), true, `${said.slice(0, 80)} of ${src}`) }
})

// A function the program names and never calls has no kinds, and is compiled all the same: an object it keeps as its fields'
// locals, or a rest list as its arguments, is a name with no value to hand to a function or to test the layout of.
test('open model: a function nothing calls compiles, whatever it keeps in pieces', () => answers(
  ['return p.r + p.s', 'if (p.r === void 0) return 0; return p.r + p.s', 'if (p.r > 1) { p.s = 2; p.r = 3 } else p.s = p.r; return p.s', 'return p.r.slice(1) + p.s.toString()', 'return new Uint8Array(p.r, p.s)'].map((use) =>
    `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {});
function both(e, ...more) { const p = { r: e.r, s: e.s }; if (more.length > 1) return more[0]; ${use} }
function never(e) { return [both(e, 1, 2), both(e.x)] }
const held = { never, one: () => 1 }
export let f = () => held.one() + Object.keys(held).length`)))

// What nothing links inherits from the prototype of the builtin its own bits tell (src/std/open.js nativeOf), a builtin the program names or not.
test('open model: the builtin a value is of, by its constructor, its prototypes, `instanceof` and its tag', () => answers([
  `export let f = () => { const cs = [Map, Set, Array, Error, TypeError, Uint8Array, Date, RegExp, Object, Function, ArrayBuffer], v = [new Map(), new Set(), [1], new Error('a'), new TypeError('b'), new Uint8Array(1), new Date(0), /a/, { a: 1 }, () => 1, new ArrayBuffer(1), 5, 'a', null]; return v.map((x) => cs.map((c) => +(x instanceof c)).join('')).join() }`,
  `export let f = () => { const O = Object; const a = Object.create(null), b = Object.setPrototypeOf(new Map(), null), c = Object.create({ z: 1 }); const M = Map; return [a instanceof O, b instanceof M, c instanceof O, O.prototype instanceof O, M.prototype instanceof M, M.prototype instanceof O].join() }`,
  `export let f = () => { class M2 extends Map {} class E2 extends TypeError {} const c = [Map, Error, TypeError, Object, RangeError, M2, E2]; return [new M2(), new E2('a')].map((x) => c.map((k) => +(x instanceof k)).join('')).join() }`,
  `export let f = () => { const v = [new Date(0), 10n, Symbol('q'), true, 1.5, 'a']; return v.map((x) => x.constructor.name).join() + [Date, BigInt].map((c) => c.name).join() }`,
  `export let f = () => { const t = (x) => Object.prototype.toString.call(x); return [new Map(), new Set(), [1], { a: 1 }, new Error('a'), new TypeError('b'), new Date(0), /a/].map(t).join() }`,
  `export let f = () => { const t = (x) => Object.prototype.toString.call(x); return [Symbol('q'), 1, 'a', true, null, undefined, () => 1].map(t).join() }`,
  `export let f = () => { const t = (x) => Object.prototype.toString.call(x); return [new Uint8Array(1), new Uint8ClampedArray(1), new Float32Array(1), new Float64Array(2).subarray(1), new ArrayBuffer(1), new DataView(new ArrayBuffer(1)), Promise.resolve(1)].map(t).join() }`,
  `export let f = () => { const t = (x) => Object.prototype.toString.call(x); return [10n, 1, 'a'].map(t).join() }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {})
export let f = () => { const e = new RangeError('q'), P = Object.getPrototypeOf; return [e.constructor.name, P(e).constructor.name, P(P(e)).constructor.name, P(P(P(e))).constructor.name, P(P(P(P(e))))].join() }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {})
export let f = () => { const v = [new Date(0), 1]; return v[0].constructor.name }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {})
export let f = () => { const v = [new Date(0), 1]; return Object.getPrototypeOf(v[0]) === Date.prototype }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {})
export let f = () => { const v = [new Uint8Array(1), new Int8Array(1), new Uint8ClampedArray(1), new Int16Array(1), new Uint16Array(1), new Int32Array(1), new Uint32Array(1), new Float32Array(1), new Float64Array(1), new Uint8Array(4).subarray(1)], c = [Uint8Array, Int8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array, Float64Array, Uint8Array]; return v.map((x, i) => x.constructor === c[i]).join() }`,
  `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {})
export let f = () => { class E2 extends Error {} const v = [new E2('a'), new TypeError('b'), {}]; return v.map((x) => x.constructor.name).join() }`,
]))

// A member name written out is asked of the builtin the links end at (jzify/open-model.js `in`), a link of null ending them at none.
const OPENED = `const _P = (C) => Reflect.getPrototypeOf(C), _z = _P(class {}); class A { m() { return 1 } } class L extends Array {} class M extends Map {}\n`
const MEMBERS = ['toString', 'hasOwnProperty', 'valueOf', 'constructor', 'push', 'length', 'size', 'get', 'call', 'getTime', 'message', 'exec', 'subarray', 'then', 'm', 'zzz']
const memberRows = (makes) => `export let f = () => [${makes.map((make) => `((o) => [${MEMBERS.map((k) => `'${k}' in o`).join()}].map((x) => +x).join(''))(${make})`).join()}]`
test('open model: `in` finds what a builtin\'s prototype gives, wherever the links end at one', () => answers([
  OPENED + memberRows(['{}', 'Object.create(null)', 'Object.create(Object.create(null))', 'Object.create({ zzz: 1 })', 'Object.setPrototypeOf([1], null)', 'Object.setPrototypeOf({}, null)', 'Object.prototype']),
  OPENED + memberRows(['[1]', 'Object.create([1])', 'new Map()', 'new Set()', '(a) => a', 'new Date(0)', 'new Error("x")']),
  OPENED + memberRows(['new A()', 'new L()', 'new M()', 'A', '/a/', 'new Uint8Array(2)', 'A.prototype']),
  memberRows(['{ zzz: 1 }', '[1]', 'new Map()', '(a) => a', 'new Date(0)', 'new Error("x")', '/a/', 'new Uint8Array(2)', 'new A()']) + '\nclass A { m() { return 1 } }',
  OPENED + `export let f = () => { const o = Object.create(null), seen = Object.create({ a: 1 }); let n = 0; for (const k of ['toString', 'a', 'constructor', 'zzz']) { if (k in o) n += 1; if (!('constructor' in o)) n += 10; if ('a' in seen) n += 100 } return n }`,
  OPENED + `export let f = () => { const say = (g) => { try { return g() } catch (e) { return e.message } }; const v = [1, 'a', null]; return v.map((x) => say(() => 'toString' in x)) }`,
]))
