// A method asked for before it is called: `x.slice ? … : …`, `x.at == null`, `typeof x.getTime === 'function'`,
// `x.slice && x.slice(1)`, `x.slice?.(1)`, `'slice' in x`. A prototype gives the method (ECMA-262 20 to 25 for the
// builtins', 15.7.14 for a class's), an own property of the name shadows it. jz makes no function value of a
// builtin's method and binds a class's in a closure: a test of either reads the receiver's kind or its layout instead
// (src/compile/emit/method-presence.js), so the receiver is one the summary knows, one of several, or one it cannot
// tell. A builtin's method held as a value is the README's difference, and no program here holds one.
import test from 'tst'
import { population, sampled } from './_population.js'

// [name, the expression over the receiver `x`, its method M and a call's arguments A]
const ASKS = [
  ['a condition', (M) => `x.${M} ? 1 : 2`], ['its opposite', (M) => `!x.${M} || 3`], ['null', (M) => `x.${M} == null`], ['undefined', (M) => `x.${M} !== undefined`],
  ['its type', (M) => `typeof x.${M}`], ['a call under a condition', (M, A) => `x.${M} ? x.${M}(${A}) : -1`], ['a call under its type', (M, A) => `typeof x.${M} === 'function' ? x.${M}(${A}) : -1`],
  ['a guarded call', (M, A) => `x.${M} && x.${M}(${A})`], ['a twice guarded call', (M, A) => `x && x.${M} && x.${M}(${A})`], ['an optional call', (M, A) => `x.${M}?.(${A})`],
  ['an optional call past a link', (M, A) => `x?.${M}?.(${A})`], ['a key', (M) => `typeof x['${M}']`],
]
const IN = ['in', (M) => `'${M}' in x`]

// [name, the receiver by `k`, a method of its kind, the call's arguments]
const KINDS = [
  ['an array', '[1, 2, 3]', 'slice', '1'], ['a string', "'' + k + 'abc'", 'indexOf', "'b'"], ['a typed array', 'new Float64Array(3)', 'at', '1'], ['a view', 'new DataView(new ArrayBuffer(8))', 'getInt8', '1'],
  ['a buffer', 'new ArrayBuffer(8)', 'byteLength', ''], ['a number', 'k * 2', 'toFixed', '1'], ['a Map', 'new Map([[k, 7]])', 'get', 'k'], ['a Set', 'new Set([k])', 'has', 'k'],
  ['a Date', 'new Date(5)', 'getTime', ''], ['a RegExp', '/a/', 'test', "'cab'"], ['a function', '(q, r) => q + r', 'call', 'null, 1, 2'], ['an object', '{ a: 1 }', 'hasOwnProperty', "'a'"],
  ['an own field', '{ slice: 0 }', 'slice', ''], ['an own function', '{ get: (a) => a + 1 }', 'get', 'k'], ['an object of a field', '{ a: 1 }', 'get', 'k'],
  ['one of two', 'k > 5 ? [1, 2] : { b: 3 }', 'slice', '1'], ['one of two that have it', "k > 5 ? 'ab' : [k]", 'at', '0'], ['one that may be missing', 'k > 5 ? [1, 2] : null', 'at', '0'],
]
const known = KINDS.flatMap(([held, X, M, A]) => [...ASKS, ...(/^a (string|number)|that have it/.test(held) ? [] : [IN])]
  .filter(([ask]) => M !== 'byteLength' || !/call/.test(ask))
  .map(([ask, E]) => ({ name: `${ask} of ${held}`, args: [[3], [9]], src: `export const f = (k) => { const x = ${X}; return ${E(M, A)} }` })))

// Any of these, by an index: the summary has the kinds joined.
const ANY = ['[1, 2, 3]', "'abc'", 'new Float64Array(3)', 'new Map([[1, 2]])', 'new Set([1])', '5', 'true', '{ a: 1 }', '{ slice: 3, has: 1, toFixed: 0 }', '{ slice(a) { return 9 }, has: () => 7 }', 'new Date(0)', '/a/', '(x) => x']
const joined = ['slice', 'has', 'toFixed', 'getTime', 'test', 'call', 'nope'].flatMap(M => ASKS.filter(([ask]) => !/call/.test(ask))
  .map(([ask, E]) => ({ name: `${ask} for .${M} of any of these`, args: ANY.map((_, i) => [i]), src: `export const f = (i) => { const x = [${ANY.join(', ')}][i]; return ${E(M)} }` })))

// A class's method, by the receivers it may meet; `slice` is a builtin's name too.
const CLASSES = `class A { constructor(v) { this.v = v } m(x) { return this.v + x } slice(x) { return this.v * x } }
class B { constructor(v) { this.w = v } n(x) { return this.w - x } }
class D extends A { constructor(v) { super(v); this.d = 1 } m(x) { return super.m(x) * 2 } }
class E { constructor(v) { this.v = v } get m() { return (x) => this.v + x + 100 } }
class F { constructor(v) { this.v = v; this.m = v > 2 ? (x) => x + 1000 : null } k() { return this.v } }`
const MEETS = [
  ['its instance', 'new A(k)'], ["its own and a subclass's", 'k & 1 ? new D(k) : new A(k)'], ['a class without it', 'new B(k)'], ['its and a class without it', 'k % 3 ? new A(k) : new B(k)'],
  ["its and a literal's", 'k & 1 ? new A(k) : { m: (x) => x + 50 }'], ['its and a literal of null', 'k & 1 ? new A(k) : { m: null }'], ['its and a literal without it', 'k & 1 ? new A(k) : { z: 1 }'],
  ['its and an array', 'k & 1 ? new A(k) : [1, 2, 3]'], ['its and a number', 'k & 1 ? new A(k) : k'], ['its or nothing', 'k & 1 ? new A(k) : null'],
  ["its and a getter's", 'k & 1 ? new A(k) : new E(k)'], ["its and another class's field", 'k & 1 ? new A(k) : new F(k)'], ['its and a Map', 'k & 1 ? new A(k) : new Map([[1, 2]])'],
]
const classes = ['m', 'slice'].flatMap((M, a) => MEETS.flatMap(([held, X], b) => [...ASKS, ...(/number|nothing/.test(held) ? [] : [IN])]
  .filter((_, c) => (a + b + c) % 2 === 0)
  .map(([ask, E]) => ({ name: `${ask} for .${M} of ${held}`, args: [[0], [1], [2], [3], [4]], src: `${CLASSES}\nconst mk = (k) => ${X}\nexport const f = (k) => { const x = mk(k); return ${E(M, '2')} }` }))))

// A test of a value a form passes on: an optional link's, its base held where it is more than a name, a conditional's
// arms, `&&`, `||`, a sequence's last part.
const THROUGH = [['a link', (M) => `x?.${M}`], ['a held link', (M) => `id(x)?.${M}`], ['an arm', (M) => `(c ? x?.${M} : 0)`], ['the other arm', (M) => `(c ? 7 : x?.${M})`],
  ['and', (M) => `(c && x?.${M})`], ['or', (M) => `(x?.${M} || c)`], ['a sequence', (M) => `(k++, x?.${M})`]]
const passed = [['slice', [0, 2, 3, 4]], ['get', [0, 4]]].flatMap(([M, asks]) => THROUGH.flatMap(([form, E]) => asks.map(a => ASKS[a])
  .map(([ask, T]) => ({ name: `${ask} of ${form} for .${M}`, args: ['null', ...ANY, 'an instance'].flatMap((_, i) => [[i, true], [i, false]]),
    src: `let k = 0\nclass K { constructor() { this.v = 1 } get(a) { return a } }\nconst id = (v) => { k++; return v }
export const f = (i, c) => { k = 0; const x = [null, ${ANY.join(', ')}, new K()][i]; return [${T('·').replace('x.·', E(M))}, k] }` }))))

test(sampled("feature tests: a builtin's method asked of a receiver of a known kind"), () => population("a builtin's method asked for", known, { configs: [0, 2, 'speed'], chunk: 1 }))
test(sampled('feature tests: a method asked of any of many kinds'), () => population('a method asked of a join', joined, { configs: [0, 2, 'speed'], chunk: 1 }))
test(sampled("feature tests: a class's method asked of what it may meet"), () => population("a class's method asked for", classes, { configs: [2, 'speed'], chunk: 1 }))
test(sampled('feature tests: a method asked for through what passes a value on'), () => population('a method asked of a value passed on', passed, { configs: [0, 'speed'], chunk: 1 }))
