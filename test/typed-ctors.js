/**
 * A typed-array constructor as a value (`jz:typed`, src/std/typed.js): named
 * in a table or an argument, compared, read off an instance as
 * `a.constructor` and constructed from there. Every expectation is what Node
 * computes for the same source (test/util.js `agree`); three.js's
 * MathUtils.denormalize, Interpolant and utils.getTypedArray are written so.
 */
import test from 'tst'
import { is } from 'tst/assert.js'
import { agree, oracle, jz, compile } from './util.js'
import { levels, onKernel } from './_matrix.js'

const agrees = (rows) => { for (const [label, src] of rows) agree(src, 'f', [], undefined, label) }

test('typed constructors: named as a value', () => agrees([
  ['bound to a name, then constructed', `const F = Float32Array; export const f = () => new F(3).length`],
  ['a table by name', `const T = { Float32Array: Float32Array, Int8Array: Int8Array }; export const f = () => new T['Float32Array'](3).length`],
  ['a shorthand table', `const T = { Float32Array, Int8Array }; export const f = () => new T.Int8Array(3).length + (T.Float32Array === Float32Array ? 10 : 0)`],
  ['an argument', `const make = (C, n) => new C(n); export const f = () => make(Float64Array, 4).length + make(Uint8Array, 2).length`],
  ['constructed from an array', `const make = (C, a) => new C(a); export const f = () => { const v = make(Int16Array, [1, 70000, 3]); return v.length * 100000 + v[1] }`],
  ['constructed over a buffer', `const make = (C, b, o, n) => new C(b, o, n); export const f = () => { const b = new ArrayBuffer(16); const v = make(Float32Array, b, 4, 2); v[0] = 1.5; return v.length * 10 + new Float32Array(b)[1] }`],
  ['typeof', `export const f = () => typeof Float32Array`],
  ['its element size, through a parameter', `const w = (T) => T.BYTES_PER_ELEMENT; export const f = (k) => [w(k ? Float64Array : Uint16Array), w(Int8Array), Float32Array.BYTES_PER_ELEMENT, typeof w(Int32Array)].join()`],
  ['a binding of the name shadows it', `export const f = () => { const Float32Array = 5; return Float32Array + 1 }`],
  ['a parameter of the name shadows it', `const g = (Int8Array) => Int8Array * 2; export const f = () => g(4)`],
  // three.js utils.getTypedArray
  ['constructed by the name a string holds', `const TYPED_ARRAYS = { Int8Array: Int8Array, Uint8Array: Uint8Array, Uint8ClampedArray: Uint8ClampedArray, Int16Array: Int16Array, Uint16Array: Uint16Array,
      Int32Array: Int32Array, Uint32Array: Uint32Array, Float32Array: Float32Array, Float64Array: Float64Array }
    function getTypedArray(type, buffer) { return new TYPED_ARRAYS[type](buffer) }
    export const f = () => { const a = getTypedArray('Uint16Array', 4); a[0] = 70000; return a.length * 100000 + a[0] }`],
]))

test('typed constructors: read off an instance', () => agrees([
  ['compared with the constructor', `export const f = () => { const a = new Float32Array(2); return (a.constructor === Float32Array ? 1 : 0) + (a.constructor === Float64Array ? 10 : 0) }`],
  ['a switch over it', `const d = (a) => { switch (a.constructor) { case Float32Array: return 1; case Uint16Array: return 2; default: return 0 } }
    export const f = () => d(new Float32Array(1)) * 100 + d(new Uint16Array(1)) * 10 + d(new Int8Array(1))`],
  ['constructed from it, keeping the kind', `export const f = () => { const a = new Int16Array(2); const b = new a.constructor(5); b[0] = 70000; return b.length * 100000 + b[0] }`],
  // three.js Interpolant
  ['of a parameter', `class I { constructor(values, size, result) { this.resultBuffer = result !== undefined ? result : new values.constructor(size) } }
    export const f = () => { const i = new I(new Float32Array([1.5, 2.5]), 3); i.resultBuffer[0] = 0.1; return i.resultBuffer.length + (i.resultBuffer[0] === Math.fround(0.1) ? 10 : 0) }`],
  // three.js MathUtils.denormalize
  ['every integer kind told apart', `function denormalize(value, array) { switch (array.constructor) { case Float32Array: return value; case Uint32Array: return value / 4294967295.0; case Uint16Array: return value / 65535.0
      case Uint8Array: return value / 255.0; case Int32Array: return Math.max(value / 2147483647.0, -1.0); case Int16Array: return Math.max(value / 32767.0, -1.0)
      case Int8Array: return Math.max(value / 127.0, -1.0); default: throw new Error('Invalid component type.') } }
    export const f = () => [new Uint8Array(1), new Float32Array(1), new Int8Array(1), new Uint16Array(1), new Int16Array(1), new Uint32Array(1), new Int32Array(1)].map(a => denormalize(100, a)).join()`],
  ['a class instance beside a typed array', `class V { constructor() { this.x = 1 } }
    const same = (a, b) => a.constructor === b.constructor ? 1 : 0
    export const f = () => same(new V(), new V()) + same(new Int8Array(1), new Int8Array(2)) * 10 + same(new V(), new Int8Array(1)) * 100 + same(new Int8Array(1), new Uint8Array(1)) * 1000`],
]))

test('typed constructors: instanceof tells every kind a value can carry apart', () => {
  // BigInt64Array and BigUint64Array share one representation (layout.js): the pair is left out
  const names = ['Float64Array', 'Float32Array', 'Float16Array', 'Int32Array', 'Uint32Array', 'Int16Array', 'Uint16Array', 'Int8Array', 'Uint8Array', 'Uint8ClampedArray']
  const src = `const which = (x) => ${names.map((n, i) => `(x instanceof ${n} ? ${2 ** i} : 0)`).join(' + ')}
    const all = [${names.map(n => `new ${n}(1)`).join(', ')}]
    export const f = (i) => which(all[i])`
  const want = oracle(src).f
  for (const optimize of levels(0, 2, 3)) {
    const got = jz(src, { optimize }).exports.f
    names.forEach((n, i) => is(got(i), want(i), `O${optimize}, ${n}`))
  }
})

test('typed constructors: BYTES_PER_ELEMENT of a constructor and of an instance', () => agrees([
  ['the constructors', `export const f = () => [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Float16Array, Int32Array, Uint32Array, Float32Array, Float64Array].length +
    [Int8Array.BYTES_PER_ELEMENT, Uint8ClampedArray.BYTES_PER_ELEMENT, Int16Array.BYTES_PER_ELEMENT, Float16Array.BYTES_PER_ELEMENT, Uint32Array.BYTES_PER_ELEMENT, Float32Array.BYTES_PER_ELEMENT, Float64Array.BYTES_PER_ELEMENT, BigInt64Array.BYTES_PER_ELEMENT].join('')`],
  ['an instance of a known kind', `export const f = () => new Int16Array(2).BYTES_PER_ELEMENT * 10 + new Float64Array(0).BYTES_PER_ELEMENT`],
  ['an instance of a kind the run decides', `const g = (x) => x.BYTES_PER_ELEMENT; const all = [new Int16Array(1), new Float64Array(1), new Uint8ClampedArray(0), new Float32Array(new ArrayBuffer(8), 4)]
    export const f = () => all.map(g).join()`],
  ['an object\'s own property of the name', `const g = (x) => x.BYTES_PER_ELEMENT; export const f = () => g({ BYTES_PER_ELEMENT: 7 }) + (g({ a: 1 }) === undefined ? 10 : 0)`],
]))

// Rows of [label, `() => …`], each function an export of one module after `pre`: what each
// answers at every level against Node.
const agreeAll = (pre, rows) => {
  const src = pre + rows.map(([, f], i) => `export const c${i} = ${f}`).join('\n')
  const want = oracle(src)
  for (const optimize of levels(false, 1, true, 'size', 'speed')) {
    const got = jz(src, { optimize }).exports
    rows.forEach(([label], i) => is(got[`c${i}`](), want[`c${i}`](), `${label}, optimize ${optimize}`))
  }
}
// new T(source, byteOffset, length) views a buffer within its bytes, a RangeError past them or
// off the element grid (ECMA-262 23.2.5.1.3), and copies any other source as the one-argument
// form does, the two numbers unused; new DataView(source, …) takes a buffer alone, a TypeError
// otherwise, and a RangeError past its end (25.3.2.1). A source of a kind the run decides is
// told apart there.
test('typed constructors: a view tests its source and its range', () => agreeAll(
  `const mk = (b, n) => new Float32Array(b, 4, n)
const tried = (f) => { try { return f() } catch (e) { return e.name } }
`, [
  ['in range', `() => tried(() => { const v = new Float64Array(new ArrayBuffer(32), 8, 2); v[1] = 5; return v.length * 100 + v.byteOffset + v[1] })`],
  ['a length past the end', `() => tried(() => new Float64Array(new ArrayBuffer(32), 8, 4).length)`],
  ['an offset off the grid', `() => tried(() => new Float64Array(new ArrayBuffer(32), 4, 1).length)`],
  ['an offset past the end', `() => tried(() => new Float64Array(new ArrayBuffer(8), 64, 1).length)`],
  ['an undefined length, to the end', `() => tried(() => new Float64Array(new ArrayBuffer(32), 8, undefined).length)`],
  ['a negative length', `() => tried(() => new Float64Array(new ArrayBuffer(32), 8, -1).length)`],
  ['an undefined offset', `() => tried(() => { const v = new Float64Array(new ArrayBuffer(32), undefined, 2); return v.length * 100 + v.byteOffset })`],
  ['a length a string', `() => tried(() => { const v = new Uint8Array(new ArrayBuffer(32), 2, '3'); return v.length * 100 + v.byteOffset })`],
  ['an array, copied', `() => tried(() => { const a = [1, 2, 3]; const v = new Float64Array(a, 0, 2); v[0] = 9; return v.length * 100 + a[0] * 10 + v[0] + v.byteOffset })`],
  ['an object, an array-like', `() => tried(() => { const o = { x: 1, y: 2 }; const v = new Float64Array(o, 0, 2); v[0] = 205; return v.length * 100 + o.x })`],
  ['a typed array, copied', `() => tried(() => { const t = new Int32Array([5, 6]); const v = new Float64Array(t, 1, 1); v[0] = 7; return v.length * 100 + t[0] * 10 + v[1] + v.buffer.byteLength })`],
  ['a number, a length', `() => tried(() => new Float64Array(3, 1, 1).length)`],
  ['a kind the run decides', `() => tried(() => { const v = mk(new ArrayBuffer(16), 2); const w = mk([1, 2, 3]); return v.length * 1000 + v.byteOffset * 100 + w.length * 10 + w[2] })`],
  ['a kind the run decides, past the end', `() => tried(() => mk(new ArrayBuffer(16), 4).length)`],
  ['a view of a view\'s bytes', `() => tried(() => { const x = new Float64Array(8); const y = x.subarray(2, 6); const v = new Uint32Array(y.buffer, y.byteOffset, y.length * 2); v[0] = 1; return v.length * 100 + v.byteOffset })`],
  ['a view of a narrower array\'s bytes, off the grid', `() => tried(() => { const x = new Uint8Array(new ArrayBuffer(16), 1, 8); return new Float32Array(x.buffer, x.byteOffset, x.byteLength / 4).length })`],
  ['a DataView of an array\'s own bytes', `() => tried(() => { const x = new Uint16Array(new ArrayBuffer(16), 2, 4); x[1] = 513; const v = new DataView(x.buffer, x.byteOffset, x.byteLength); return v.byteLength * 1000 + v.byteOffset * 100 + v.getUint8(3) })`],
  ['a DataView from an array\'s offset to the end', `() => tried(() => { const x = new Uint16Array(new ArrayBuffer(16), 2, 4); x[0] = 7; const v = new DataView(x.buffer, x.byteOffset); return v.byteLength * 1000 + v.byteOffset * 100 + v.getUint8(0) })`],
  ['a DataView of a buffer whole', `() => tried(() => { const x = new Uint8Array(12); x[11] = 3; const v = new DataView(x.buffer); return v.byteLength * 100 + v.getUint8(11) })`],
  ['a DataView of an array', `() => tried(() => new DataView([1, 2]).byteLength)`],
  ['a DataView of an object', `() => tried(() => new DataView({ a: 1 }).byteLength)`],
  ['a DataView past the end', `() => tried(() => new DataView(new ArrayBuffer(8), 9).byteLength)`],
  ['a DataView\'s length past the end', `() => tried(() => new DataView(new ArrayBuffer(8), 4, 8).byteLength)`],
  ['a DataView in range', `() => tried(() => { const v = new DataView(new ArrayBuffer(8), 2, 4); v.setUint8(0, 7); return v.byteLength * 100 + v.byteOffset * 10 + v.getUint8(0) })`],
]))

// new T(buffer) views the buffer whole: a RangeError where its byte length is off T's element
// grid, unless the buffer is resizable, whose view tracks its length (ECMA-262 23.2.5.1.3,
// steps 8 and 9.a.i). An owned array's buffer is a whole number of its elements.
test('typed constructors: a buffer viewed whole fills the element grid', () => {
  agreeAll(`const whole = (s) => new Int32Array(s)
const tried = (f) => { try { return f() } catch (e) { return e.name } }
`, [
    ['a buffer off the grid', `() => tried(() => new Int16Array(new ArrayBuffer(7)).length)`],
    ['a buffer on the grid', `() => tried(() => { const v = new Int16Array(new ArrayBuffer(8)); v[3] = 5; return v.length * 10 + v[3] })`],
    ['an array\'s buffer, by wider elements', `() => tried(() => new Float32Array(new Int16Array(3).buffer).length)`],
    ['an array\'s buffer, by narrower elements', `() => tried(() => new Float32Array(new Float64Array(3).buffer).length)`],
    ['a view\'s buffer, off the grid', `() => tried(() => { const v = new Uint8Array(new ArrayBuffer(7), 1, 2); return new Int16Array(v.buffer).length })`],
    ['a kind the run decides', `() => tried(() => whole(new ArrayBuffer(8)).length * 100 + whole([1, 2, 3]).length * 10 + whole(2).length)`],
    ['a kind the run decides, off the grid', `() => tried(() => whole(new ArrayBuffer(6)).length)`],
  ])
  agreeAll(`const tried = (f) => { try { return f() } catch (e) { return e.name } }
`, [
    ['a resizable buffer off the grid', `() => tried(() => { const b = new ArrayBuffer(7, { maxByteLength: 16 }); const v = new Int16Array(b); b.resize(10); return v.length })`],
    ['a fixed buffer off the grid, where buffers resize', `() => tried(() => new Int16Array(new ArrayBuffer(7)).length)`],
  ])
})

// A constructor reached as a value is jz:typed's function (src/std/typed.js), which takes the
// arguments as the constructor does: a buffer is viewed from its offset for its length, either
// undefined, and any other source copied, its offset and length unused.
test('typed constructors: a constructor reached as a value takes the arguments as the constructor does', () => agreeAll(
  `const pick = (k) => k === 1 ? Int16Array : k === 2 ? Float32Array : Uint8Array
const tried = (f) => { try { const v = f(); return v.length + ':' + v.byteOffset + ':' + Array.from(v).join('/') } catch (e) { return e.name } }
`, [
  ['a size', `() => tried(() => new (pick(1))(3))`],
  ['an array, the numbers unused', `() => tried(() => new (pick(1))([1, 2, 3], 1, 1))`],
  ['a typed array, the numbers unused', `() => tried(() => new (pick(2))(new Int8Array([5, -6, 7]), 1, 1))`],
  ['a buffer', `() => tried(() => new (pick(1))(new ArrayBuffer(8)))`],
  ['a buffer from an offset', `() => tried(() => new (pick(1))(new ArrayBuffer(8), 2))`],
  ['a buffer, an undefined offset and a length', `() => tried(() => new (pick(1))(new ArrayBuffer(8), undefined, 2))`],
  ['a buffer, a length past the end', `() => tried(() => new (pick(2))(new ArrayBuffer(8), 4, 2))`],
  ['a buffer off the grid', `() => tried(() => new (pick(1))(new ArrayBuffer(7)))`],
  ['a DataView, no buffer', `() => tried(() => new (pick(1))(new DataView(new ArrayBuffer(8)), 0, 2))`],
]))

// what each element's evaluation and conversion logs
const LOGGED = `let log = ''
const o = (t, v) => { log += t; return { valueOf() { log += t.toUpperCase(); return v } } }
const n = (t, v) => { log += t; return v }
const x = o('x', 9)
`
const LISTS = [`o('a', 1), o('b', 2)`, `n('a', 1), o('b', 2), n('c', 3)`, `o('a', 1), 7, o('b', 2)`, `n('a', 1), n('b', 2), o('c', 3)`,
  `x, n('b', 2)`, `({ toString() { log += 'S'; return '5' } }), n('b', 2)`]
const LOGGED_KINDS = ['Int32Array', 'Float64Array', 'Uint8ClampedArray', 'Float16Array', 'Float32Array']

// A typed array of a literal (`T.from([…])`, `new T([…])`) converts its elements once the
// literal is evaluated whole (ECMA-262 23.2.5.1.2 takes the list): a valueOf runs after
// the elements behind it are evaluated, and a throwing one stops the rest.
test('typed constructors: a literal\'s elements convert after the last is evaluated', () => {
  const rows = []
  for (const T of LOGGED_KINDS) for (const xs of LISTS) for (const made of [`${T}.from([${xs}])`, `new ${T}([${xs}])`])
    rows.push([made, `() => { log = ''; const a = ${made}; return log + ':' + a.join() }`])
  rows.push(['a valueOf that throws', `() => { log = ''; try { new Int32Array([{ valueOf() { log += 'A'; throw 1 } }, o('b', 2)]) } catch (e) { log += 'caught' + e } return log }`])
  agreeAll(LOGGED, rows)
})

// `T.of(...items)` (ECMA-262 23.2.2.2) is `T.from([...items])` (jzify typedCtorValues): its
// items evaluated in order, then each converted into its element; a binding of the name is
// no constructor. (A BigUint64Array element past 2^63 reads signed, README: one representation.)
test('typed constructors: of', () => {
  const KINDS = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array', 'Int32Array', 'Uint32Array', 'Float16Array', 'Float32Array', 'Float64Array']
  agreeAll(LOGGED + `const K = Float64Array.of(0.25, 0.75), L = Uint8Array.of(255, 256)
const mk = (v) => () => Int16Array.of(v, v + 1)
const g = (Uint8Array) => Uint8Array.of(4, 5)
`, [
    ...KINDS.map(T => [T, `() => { const a = ${T}.of(1.5, -2, 300, 70000.25, NaN); return [a.length, a[0], a[1], a[2], a[3], a[4], a instanceof ${T}].join() }`]),
    ['BigInt64Array', `() => { const a = BigInt64Array.of(1n, -2n, 9223372036854775807n); return [a.length, a[0], a[1], a[2]].join() }`],
    ['BigUint64Array', `() => { const a = BigUint64Array.of(1n, 1099511627776n); return [a.length, a[0], a[1]].join() }`],
    ['a spread among items', `() => { const xs = [3, 4, 5]; const a = Int16Array.of(1, ...xs, 6); return [a.length, a[1], a[4]].join() }`],
    ['a spread alone', `() => { const xs = []; for (let i = 0; i < 5; i++) xs.push(i * 1.5); const a = Float32Array.of(...xs); return [a.length, a[4]].join() }`],
    ['no items', `() => [Float64Array.of().length, Int8Array.of().length, BigInt64Array.of().length].join()`],
    ['one item is an element, not a length', `() => { const a = Uint8Array.of(7); return [a.length, a[0]].join() }`],
    ['items of every primitive kind', `() => { const a = Float64Array.of('2.5', true, null, undefined, '', ' 7 '); return a.join() }`],
    ...LISTS.map(xs => [`Int32Array.of(${xs})`, `() => { log = ''; const a = Int32Array.of(${xs}); return log + ':' + a.join() }`]),
    ['a valueOf that throws', `() => { log = ''; try { Int32Array.of({ valueOf() { log += 'A'; throw 1 } }, o('b', 2)) } catch (e) { log += 'caught' + e } return log }`],
    ['a fresh array each call', `() => { const all = []; for (let i = 0; i < 4; i++) { const a = Float64Array.of(i, i * 2); a[0] += 10; all.push(a) } return all.map(a => a[0] + ':' + a[1]).join() }`],
    ['at module level', `() => [K[0] + K[1], K.length, L[0], L[1]].join()`],
    ['in a closure', `() => { const a = mk(40000)(); return [a[0], a[1]].join() }`],
    ['its methods', `() => { const a = Int32Array.of(5, 1, 4); a.sort(); return [a.join('-'), a.indexOf(4), a.map(v => v * 2).join('-')].join() }`],
    ['beside Array.of', `() => [Array.of(1, 2).length, Float64Array.of(1, 2).length].join()`],
    ['a local of the name', `() => { const Float64Array = { of: (...a) => a.length * 100 }; return Float64Array.of(1, 2, 3) }`],
    ['a parameter of the name', `() => g({ of: (a, b) => a * b })`],
    ['a binding of the name in an inner block', `() => { let s = 0; { const Int8Array = { of: () => 7 }; s += Int8Array.of() } return s + Int8Array.of(1, 2).length }`],
  ])
  agreeAll(`const Int32Array = { of: (a, b) => a - b }\n`, [['a module binding of the name', `() => Int32Array.of(10, 3)`]])
  agreeAll(`function Float32Array() {}\nFloat32Array.of = (v) => v + 1\n`, [['a function of the name', `() => Float32Array.of(41)`]])  // (a class's own name is bound in its body, a class expression's nowhere else)
  agreeAll(`const C = class Uint16Array { static of(...a) { return 'own' + a.length } static make() { return Uint16Array.of(1, 2) } }
class Int32Array { static of() { return 9 } v = Int32Array.of() }
class Uint8Array { static of() { return 'mine' } m() { return Uint8Array.of() } }
const B = class Float64Array { static BYTES_PER_ELEMENT = 3; static m() { return Float64Array.BYTES_PER_ELEMENT } }
`, [
    ['a class expression of the name', `() => C.make()`],
    ['a class of the name, in a field', `() => new Int32Array().v`],
    ['a class of the name, in a method', `() => new Uint8Array().m()`],
    ['a class expression of the name, its BYTES_PER_ELEMENT', `() => B.m()`],
  ])
  // `new T.of()` constructs `of` itself, a TypeError in JavaScript: no array is made of it
  for (const src of [`export let f = () => String(new Float64Array.of(1))`, `export let f = () => String(new Int8Array.of(1, 2))`]) {
    let made = null
    try { made = jz(src).exports.f() } catch {}
    is(made, null, src)
  }
})

// A BigInt view's element converts with ToBigInt (ECMA-262 7.1.13), after the list is
// evaluated whole: a Number, undefined or null is a TypeError, a string parses (a
// SyntaxError where it is no integer), a boolean is 0n or 1n, an object goes through its
// valueOf; an Array's slots, a Set's values and a string's characters the same. A Number
// view's ToNumber of a BigInt throws once the items behind it are evaluated.
test('typed constructors: a BigInt view converts each element with ToBigInt', () => {
  const tried = (made) => `() => { log = ''; try { const a = ${made}; return log + ':' + a.length + ':' + a.join() } catch (e) { return log + ':' + e.name } }`
  const LISTS = [`o('a', 1n), o('b', 2n)`, `1`, `n('a', 1n), 2`, `'5', true, false, ' 0x10 '`, `'1.5'`, `undefined`, `null`,
    `o('a', 1n), n('b', 2), o('c', 3n)`, `x, n('b', 2n)`]
  const rows = []
  for (const xs of LISTS) for (const made of [`BigInt64Array.of(${xs})`, `BigInt64Array.from([${xs}])`, `new BigInt64Array([${xs}])`])
    rows.push([made, tried(made)])
  for (const xs of LISTS.slice(0, 3)) rows.push([`BigUint64Array.of(${xs})`, tried(`BigUint64Array.of(${xs})`)])
  for (const made of ['BigInt64Array.from(bs)', 'new BigInt64Array(bs)', 'BigInt64Array.of(...bs)', 'BigInt64Array.from(ns)', 'new BigInt64Array(ns)',
    'BigInt64Array.of(...ns)', 'BigInt64Array.from(ss)', 'BigInt64Array.from(os)', "BigInt64Array.from(new Set([5n, 6n]))", "BigInt64Array.from('12')",
    'BigInt64Array.from(bt)', 'new BigInt64Array(bt)', "Float64Array.of(1n, n('b', 2))", "new Int32Array([n('a', 1), 2n, n('c', 3)])"])
    rows.push([made, tried(made)])
  rows.push(['a fresh array each call', `() => { const all = []; for (let i = 0n; i < 3n; i++) all.push(BigInt64Array.of(i, i * 2n)); return all.map(a => a.join('/')).join() }`])
  agreeAll(LOGGED.replace('const x = o(\'x\', 9)', 'const x = o(\'x\', 9n)') +
    `const bs = [3n, -4n], ns = [1, 2], ss = ['8', '9'], os = [o('p', 10n), o('q', 11n)], bt = BigInt64Array.of(7n, -8n)\n`, rows)
})

// The constructors are a `jz:` module's functions, the compiler's runtime and not the program:
// O0, which keeps what the program's own code lowered to, links only those something reaches.
test('typed constructors: O0 links only the constructors the program names', () => {
  const src = `const C = Float32Array; export const f = (n) => new C(n).length`
  is(jz(src, { optimize: 0 }).exports.f(3), 3, 'f(3)')
  if (onKernel()) return
  const made = [...compile(src, { optimize: 0, wat: true }).matchAll(/\(func \$jz_typed\$(\w+)/g)].map(m => m[1])
  is(made.join(), '__Float32Array', 'the one constructor named')
  // no read names BYTES_PER_ELEMENT: no constructor's static is written at start (plan/scope.js flattenFuncNamespaces)
  is(/\$__dyn_set/.test(compile(src, { optimize: 2, wat: true })), false, 'no static written that nothing reads')
})

// An entry of re-exports alone has no statements of its own: the lowering of
// function properties (plan/scope.js flattenFuncNamespaces), which jz:typed's
// constructors carry, leaves it so (@audio/decode-wav through such an entry).
test('typed constructors: an entry of re-exports alone', () => {
  const m = `export const f = (k) => new (k ? Float64Array : Uint16Array)(4).BYTES_PER_ELEMENT`
  for (const optimize of levels(0, 2, 3)) {
    const { exports } = jz(`export { f } from './m.js'`, { optimize, modules: { './m.js': m } })
    is(exports.f(1), 8, `O${optimize}`); is(exports.f(0), 2, `O${optimize}`)
  }
})
