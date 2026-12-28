// A class over a typed array (`class V extends Float32Array`): an instance is a typed
// array to every reader of its elements, its members are its class's
// (src/compile/typed-classes.js). Each program answers what Node answers.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { onKernel, onWasi } from './_matrix.js'
import { oracle, jz, wat } from './util.js'

const V = `class V extends Float32Array {
  constructor(n) { super(n); }
  get x() { return this[0] } set x(v) { this[0] = v }
  dot(o) { let s = 0; for (let i = 0; i < this.length; i++) s += this[i] * o[i]; return s }
  scale(k) { for (let i = 0; i < this.length; i++) this[i] *= k; return this }
  toString() { return 'V(' + this.join(' ') + ')' }
  toJSON() { return { v: this.length } }
}
`
const PROGRAMS = {
  "a method over another instance": V + `export let f = () => { let a = new V(3), b = new V(3); for (let i = 0; i < 3; i++) { a[i] = i; b[i] = i + 1 } return a.dot(b) }`,
  "an accessor, compound stores and steps": V + `export let f = () => { let a = new V(3); a.x = 4; a.x += 2; a.x++; return a.x + a[0] }`,
  "a method answering this": V + `export let f = () => { let a = new V(2); a[0] = 1; a[1] = 2; return a.scale(3).scale(2)[1] }`,
  "its own toString": V + `export let f = () => { let a = new V(2); return a.toString() + '' + a + \`\${a}\` + String(a) }`,
  "its own toJSON": V + `export let f = () => { let a = new V(2); return JSON.stringify({ a, b: [a] }) }`,
  "a member named by in": V + `export let f = () => { let a = new V(2); return ('dot' in a) + '|' + ('x' in a) + '|' + ('nope' in a) }`,
  "a method read as a value": V + `export let f = () => { let a = new V(2), g = a.dot; a[0] = 2; return typeof g + typeof a.dot + a.length }`,
  "an instance beside an object and a string": V + `export let f = () => { let l = [new V(1), { dot: () => 7, x: 9 }, 'abc']; let r = []; for (let q of l) r.push(q.x === undefined ? 'u' : '' + q.x, typeof q.dot); return r.join() + l[2].toString() }`,
  "instanceof of an instance, a typed array and a view": V + `export let f = () => { let a = new V(4), b = new Float32Array(4), c = b.subarray(1, 3); return [a instanceof V, b instanceof V, c instanceof V, a instanceof Float32Array, a.slice(1) instanceof V, a.subarray(1) instanceof V].join() + b.toString() + c.toString() }`,
  "optional calls": V + `export let f = () => { let a = new V(1), n = null; a[0] = 5; return [a?.dot(a), n?.dot(a), a.dot?.(a), a.nope?.(a), a?.x].join() }`,
  "a member by a computed name": V + `export let f = () => { let a = new V(1), k = 'do' + 't'; a[0] = 5; return a['dot'](a) }`,
  "its constructor": V + `export let f = () => { let a = new V(1); return (a.constructor === V) + '|' + (a.constructor === Float32Array) }`,
  "a class over the class: super and instanceof": `class A extends Uint8Array { who() { return 'A' + this.kind() } kind() { return 1 } }
class B extends A { kind() { return 2 } both() { return super.who() + super.kind() } }
export let f = () => { let a = new A(2), b = new B(3); return [a.who(), b.who(), b.both(), b instanceof A, a instanceof B, b.slice(1) instanceof B, a.slice(1) instanceof B, b.length].join() }`,
  "a builtin method declared anew, super of it": `class S extends Uint8Array { fill(v, a, e) { super.fill(v + 1, a, e); return this } indexOf(v) { return 100 + super.indexOf(v) } }
export let f = () => { let s = new S(5); s.fill(3, 1); return s.join('') + s.indexOf(4) + s.includes(4) }`,
  "a view of a buffer, from an array and a typed array": `class S extends Uint8Array { sum() { let t = 0; for (let b of this) t += b; return t } }
export let f = () => { let b = new ArrayBuffer(8), u = new Uint8Array(b); for (let i = 0; i < 8; i++) u[i] = i; let s = new S(b, 2, 3); s[0] = 50; return s.sum() + '|' + u[2] + '|' + s.byteOffset + '|' + new S([1, 2, 3]).sum() + '|' + new S(u).sum() + '|' + new S(b, 6).sum() + '|' + new S().length }`,
  "from, of, map and filter answer instances": `class S extends Uint8Array { sum() { let t = 0; for (let b of this) t += b; return t } }
export let f = () => { let s = S.from([1, 2, 3]); return s.map(x => x * 2).sum() + '|' + s.filter(x => x > 1).sum() + '|' + S.of(4, 5).sum() + '|' + S.BYTES_PER_ELEMENT + '|' + s.BYTES_PER_ELEMENT }`,
  "fields": `class S extends Int16Array { tag = 'q'; n; constructor(n, t) { super(n * 2); if (t) this.tag = t; this.n = n; return } label() { return this.tag + this.n + this.length } }
export let f = () => { return new S(2).label() + new S(3, 'z').label() }`,
  "a constructor with its own parameters": `class S extends Uint8Array { constructor(a, b = a + 1) { let q = a * b; super(q); this[0] = b } }
export let f = () => new S(2).length + '|' + new S(3, 5).length + '|' + new S(2)[0]`,
  "rest and spread arguments": `class S extends Uint8Array { constructor(...a) { super(...a) } n(...x) { return x.length + this.length } }
export let f = () => { let q = [1, 2, 3]; return new S(4).n(...q, 5) + '|' + new S(q).n() }`,
  "a method taking a function": `class S extends Uint8Array { each(g) { for (let i = 0; i < this.length; i++) g(this[i], i); return this.length } }
export let f = () => { let s = new S(3), t = 0; s[1] = 7; let r = s.each((v, i) => { t += v * i }); return t + r }`,
  "a call in its own argument": `class S extends Uint8Array { at2(i) { return this[i] } }
export let f = () => { let s = new S(8); for (let i = 0; i < 8; i++) s[i] = (i * 3 + 1) % 8; return s.at2(s.at2(s.at2(s.at2(2)))) }`,
  "instances held in an array": `class S extends Uint8Array { size() { return this.length } }
export let f = () => { let a = [new S(1), new S(2), new S(3)]; let t = 0; for (let i = 0; i < 3; i++) t += a[i].size(); return t + a.map(s => s.size()).join() }`,
  "a parameter of an instance or an object": `class S extends Uint8Array { size() { return this.length } }
let g = (o) => o.size()
export let f = () => g(new S(4)) + g({ size: () => 10 }) + g(new S(1))`,
  "a class expression": `const S = class extends Uint8Array { size() { return this.length } }
export let f = () => new S(4).size() + (new S(2) instanceof S)`,
  "a generator method": `class S extends Uint8Array { *twice() { for (let i = 0; i < this.length; i++) yield this[i] * 2 } }
export let f = () => { let s = new S(3); s[1] = 4; s[2] = 1; let r = []; for (let x of s.twice()) r.push(x); return r.join() + [...s].join() }`,
  "an instance's own property of a member's name": `class S extends Uint8Array { size() { return 1 } }
export let f = () => { let s = new S(4), a = s.size(); s.size = () => 9; return a + s.size() }`,
  "a member called through the prototype": `class S extends Uint8Array { size() { return this.length } }
export let f = () => { let s = new S(4); return S.prototype.size.call(s) }`,
  "statics": `class S extends Uint8Array { static make(n) { return new S(n) } static k = 3; size() { return this.length + S.k } }
export let f = () => S.make(4).size()`,
  "its own valueOf": `class S extends Uint8Array { valueOf() { return 42 } }
export let f = () => { let s = new S(4); return (+s) + (s + 1) + Number(s) }`,
  "over BigUint64Array": `class S extends BigUint64Array { top() { return this[this.length - 1] } }
export let f = () => { let s = new S(2); s[1] = 77n; return String(s.top()) + s.slice(1).top() }`,
  "a class in a function": `export let f = () => { class S extends Uint8Array { size() { return this.length } } let s = new S(3); return s.size() + s.length }`,
  "a member named as an accessor's slot": `class S extends Uint8Array { __set(v) { this[0] = v; return this } x__get() { return this[0] } }
export let f = () => { let s = new S(2); return s.__set(7).x__get() }`,
  'two classes and a plain array behind one parameter': `class S extends Uint8Array { at2(i) { return this[i] * 2 } }
class W extends S { at2(i) { return this[i] * 3 } }
let g = (x) => { let s = 0; for (let i = 0; i < x.length; i++) s += x.at2(i); return s }
export let f = () => g(new S([1, 2, 3])) + '|' + g(new W([1, 2, 3])) + '|' + (() => { try { return g(new Uint8Array(2)) } catch (e) { return e.name } })()`,
  'a function stored on a typed array, a name nothing defines': `let t = (g) => { try { return g() } catch (e) { return e.name } }
class S extends Uint8Array { size() { return 1 } }
let put = (o, k, v) => { o[k] = v }
export let f = () => {
  let a = new Uint8Array(3), b = new Uint8Array(2), c = new Float32Array(2), s = new S(2)
  b.foo = () => 7
  put(c, 'bar', () => 9)
  return [t(() => a.foo()), t(() => b.foo()), t(() => a.zip()), t(() => c.bar()), t(() => a.bar()), t(() => a.toString()), t(() => a.zip?.()), t(() => s.zip()), t(() => s.size())].join('|')
}`,
  'over every element kind': `let r = []
class A extends Int8Array { sum() { let s = 0; for (const x of this) s += x; return s } }
class B extends Uint8ClampedArray { sum() { let s = 0; for (const x of this) s += x; return s } }
class C extends Uint16Array { sum() { let s = 0; for (const x of this) s += x; return s } }
class D extends Int32Array { sum() { let s = 0; for (const x of this) s += x; return s } }
class E extends Uint32Array { sum() { let s = 0; for (const x of this) s += x; return s } }
class F extends Float64Array { sum() { let s = 0; for (const x of this) s += x; return s } }
export let f = () => { const l = [300, -7, 1.5, 4e9]; return [new A(l), new B(l), new C(l), new D(l), new E(l), new F(l)].map(x => x.sum() + ':' + x.slice(1).sum()).join() }`,
  'over a view of a resizable buffer': `class S extends Uint8Array { size() { return this.length } }
export let f = () => { const b = new ArrayBuffer(4, { maxByteLength: 16 }), s = new S(b), t = new S(b, 1, 2); b.resize(12); s[11] = 5; const r = [s.size(), t.size(), s[11]]; b.resize(2); return [...r, s.size(), t.size()].join() }`,
  // (`new` of a class over Buffer answers a Buffer, no instance of the class)
  'over Buffer': `class M extends Buffer { first() { return this[0] } static twice(x) { return x * 2 } }
export let f = () => { const m = new M(3); let e = ''; try { m.first() } catch (x) { e = x.name } return [m.length, m instanceof M, m instanceof Buffer, e, M.twice(4), M.from([1, 2]).length].join() }`,
  'three classes deep': `class A extends Uint8Array { a() { return 1 } z() { return 'A' } get n() { return this.length } }
class B extends A { b() { return this.a() + 1 } z() { return 'B' + super.z() } }
class C extends B { c() { return this.b() + this.n } z() { return 'C' + super.z() } }
export let f = () => { const c = new C(4), b = new B(2); return [c.c(), c.z(), b.z(), c.subarray(1).z(), c instanceof A, b instanceof C, c.n, C.from([9, 8]).c()].join() }`,
}
for (const [name, src] of Object.entries(PROGRAMS)) test('class over a typed array: ' + name, () => is(jz(src).exports.f(), oracle(src).f()))

test('class over a typed array: over a class another module exports', () => {
  const other = `class B extends Uint8Array { constructor(n, tag, x, y, z) { super(n); this.tag = tag + z } go(e) { return e + this.length } get n() { return this.length } }
    const viaB = (k) => new B(k, 'b', 1, 2, 3)`
  const src = `class Mine extends B { go() { return '<' + super.go('hex') + this.n + '>' } }
    class More extends Mine { constructor(n) { super(n, 'q', 1, 2, 3) } more() { return this.go() + super.go() + super.go().length } }
    export let f = () => { const m = new Mine(3, 'z', 1, 2, 3), k = new More(5), b = viaB(2)
      return [m.go(), m.n, m.tag, k.more(), k.tag, b.go('x'), b.tag, k instanceof B, b instanceof Mine, k.slice(2).go(), Mine.from([1, 2]).go(), m.subarray(1) instanceof Mine].join() }`
  is(jz(`import { B, viaB } from './b.js'\n${src}`, { modules: { './b.js': `${other}\nexport { B, viaB }` } }).exports.f(), oracle(`${other}\n${src}`).f())
})

test('class over a typed array: a program without one carries nothing of it', () => {
  if (onKernel()) return
  const text = wat('export let f = (n) => { const a = new Float32Array(new ArrayBuffer(16), 4, 2); a[0] = n; return a.subarray(1).length + (a instanceof Float32Array) }')
  ok(!/__class_of_view/.test(text), 'no reader of a class in a descriptor')
})

test('class over a typed array: the host reads the typed array, over the instance\'s own bytes', () => {
  if (onWasi()) return
  const { exports: e } = jz(`class V extends Float32Array { sum() { let s = 0; for (const x of this) s += x; return s } }
    let kept = null
    export let make = () => kept = new V([1, 2.5])
    export let sum = () => kept.sum()
    export let of = (a) => (a instanceof V) + '|' + a.length
    export let both = () => [new V([1]), new Float32Array(2)]`)
  const v = e.make()
  is([v.constructor.name, [...v], e.sum()], ['Float32Array', [1, 2.5], 3.5])
  is([e.of(new Float32Array(3)), e.both().map(x => x.length)], ['false|3', [1, 2]])
})

