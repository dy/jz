// Object shape & semantics: literals (schemas, trailing commas, nested,
// anonymous-receiver `.prop`), Object.* methods (assign/freeze/keys/values/
// entries/getOwnPropertyNames/hasOwnProperty/create), polymorphic receivers
// through `?:`, dynamic key writes against fixed-shape slots.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { i64ToF64, instantiate } from '../interop.js'
import { onWasi, belowOpt, levels, ownedLevels } from './_matrix.js'
import { run, oracle, cases, jz, jzWat, compile, funcWat, wat } from './util.js'
import { parse } from '../src/parse.js'
import { canonicalizeObjectIdioms } from '../jzify/bundler.js'

// A class's methods and accessors are its prototype's, its private names no
// property, an Error's `name` its class's: hasOwnProperty, Object.hasOwn and
// getOwnPropertyNames see none of them, enumeration none of them nor a
// property a builtin keeps unenumerable (SuppressedError's `error`, a
// DOMException's `code`); `in` finds the members.
test('object: own properties of class instances and builtin errors', () => {
  const src = `class M { constructor() { this.x = 1 } m() { return 2 } get g() { return 3 } }
    const ownOf = (o, k) => o.hasOwnProperty(k)
    export let local = () => { class C { #s = 1; constructor() { this.x = 1 } m() { return this.#s } get g() { return 3 } } const c = new C()
      return [c.hasOwnProperty('m'), Object.hasOwn(c, 'g'), 'm' in c, 'g' in c, c.hasOwnProperty('x'), Object.getOwnPropertyNames(c).join(), Object.keys(c).join(), JSON.stringify(c), c.m()].join(';') }
    export let module = () => { const c = new M(); return [c.hasOwnProperty('m'), Object.hasOwn(c, 'g'), 'm' in c, Object.getOwnPropertyNames(c).join(), ['m', 'x', 'y'].map(k => ownOf(c, k)).join()].join(';') }
    export let errors = () => { const e = new Error('m'); return [e.hasOwnProperty('message'), Object.hasOwn(e, 'name'), 'name' in e, Object.keys(e).length].join() }
    export let builtins = () => { const s = new SuppressedError(1, 2, 'm'), d = new DOMException('m', 'AbortError'); return [JSON.stringify(Object.keys(s)), JSON.stringify(s), JSON.stringify(Object.keys(d)), d.code, d.name].join() }`
  const want = oracle(src), got = run(src)
  for (const name of Object.keys(want)) is(got[name](), want[name](), name)
})

// The host reads a class instance by its own properties: a private name stays
// inside, and an exported class's instance is still its handle (interop.js).
test('object: the host reads a class instance without its private names', () => {
  const src = `class P { #s = 1; constructor() { this.x = 2 } m() { return this.#s } }
    const make = (k) => class { #s = k; constructor() { this.y = k } m() { return this.#s } }
    export let module = () => new P()
    export let closure = () => new (make(3))()`
  const want = oracle(src)
  for (const optimize of levels(0, 2, 'size')) {
    const got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(Object.entries(got[name]()), Object.entries(want[name]()), `O${optimize} ${name}`)
  }
})

// A private name asks for a view of its layout only where a reader of the
// view tables may meet its objects (summary/query.js `enumerable`): a key
// listing, a deep reader, a shape the summary loses, the host.
test('object: a private name asks for a view only where enumeration meets its layout', () => {
  const A = `class A { #s = 1; constructor() { this.x = 2 } m() { return this.#s } }`
  const src = `${A}
    const names = (o) => Object.keys(o).join()
    const fs = [(o) => Object.keys(o).join(), (o) => JSON.stringify(o)]
    export let keys = () => names(new A()) + ';' + names({ z: 1 })
    export let forIn = () => { const out = []; for (const k in new A()) out.push(k); return out.join() }
    export let spread = () => JSON.stringify({ ...new A() })
    export let deep = () => JSON.stringify({ a: [new A()] })
    export let lost = (k) => { const box = {}; box[k] = new A(); return JSON.stringify(box) + Object.keys(box[k]).join() }
    export let escaped = (i) => fs[i](new A()) + fs[1 - i]({ q: [new A()] })
    export let own = () => Object.getOwnPropertyNames(new A()).join() + ';' + Object.hasOwn(new A(), '#s')`
  const want = oracle(src), args = { lost: ['k'], escaped: [0] }
  for (const optimize of levels(0, 2, 'size')) {
    const got = jz(src, { optimize }).exports
    for (const name of Object.keys(want)) is(got[name](...(args[name] ?? [])), want[name](...(args[name] ?? [])), `O${optimize} ${name}`)
  }
  const unread = compile(`${A} export let f = () => [new A().m(), Object.keys({ a: 1 }).length].join()`, { wat: true })
  ok(!/__view_data/.test(unread), 'a layout no reader meets carries no view')
})

test('object enumeration preserves BigInt identity and ordinary field values', () => {
  const fields = `const o = {a:1n, b:0n, c:-1n, d:0x7FF8000500000000n,
    e:5e-324, f:false, g:null, h:undefined};`
  for (const body of [
    `${fields} return Object.values(o).map(v => [typeof v, v])`,
    `${fields} return Object.entries(o).map(p => [p[0], typeof p[1], p[1]])`,
    `${fields} return [Object.keys(o), o.a + 1n]`,
    `const o = {a:1n}; o.a = 2n; const v = Object.values(o); return [o.a + 1n, v[0], typeof v[0]]`,
    `const o = {a:1n}; const v = Object.values(o); o.a = 2n; return [v[0], o.a]`,
    `let seen = 0; const o = {get a() { seen++; return 1n }};
      const v = Object.values(o); return [seen, v[0], typeof v[0]]`,
    `return Object.values([1n, 0n, 5e-324]).map(v => [typeof v, v])`,
    `return [Object.values({}), Object.entries({}), Object.keys({})]`,
  ]) {
    const src = `export function f() { ${body} }`, expected = oracle(src).f()
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const f = jz(src, {optimize}).exports.f
      is(f(), expected, `O${optimize}: ${body}`)
      is(f(), expected, `O${optimize}: repeat`)
    }
  }
})

test('object enumeration through unknown receivers retains nested BigInt leaves', () => {
  for (const read of ['Object.values(v).some(has)', 'Object.entries(v).some(p => has(p[1]))',
    'Object.keys(v).some(k => has(v[k]))']) {
    const src = `
      const has = v => typeof v === 'bigint' || (Array.isArray(v) ? v.some(has)
        : !!v && typeof v === 'object' && ${read});
      export const f = n => has([{}, {a:1}, {a:{}}, {a:{b:1}}, {a:[1]},
        {a:{b:1n}}, {a:[{b:1n}]}, {a:null}, [], [false], 0n][n]);
    `
    const expected = oracle(src).f
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const f = jz(src, {optimize}).exports.f
      for (const n of [0, 1, 2, 2, 3, 4, 5, 6, 7, 8, 9, 10, 2, 5])
        is(f(n), expected(n), `${read}, case ${n}, O${optimize}`)
    }
  }
})

test('bulk object copies preserve BigInt field carriers across layouts', () => {
  for (const body of [
    `const o = {a:1n}; return Object.assign({}, o).a === 1n`,
    `const o = {a:1n}; const p = Object.assign({a:2n, b:2}, o); return [p.a === 1n, p.a + 1n, p.b]`,
    `const o = {a:1n}; const p = {...o, b:2}; return [p.a === 1n, p.a + 1n, p.b]`,
    `const o = {a:1n}; const p = {b:2, ...o}; return [p.a === 1n, p.a + 1n, p.b]`,
    `const o = {a:1n, b:2}; const {b, ...p} = o; return [p.a === 1n, p.a + 1n, b]`,
    `const a = Object.assign([], {'0':1n}); return [a[0], typeof a[0]]`,
    `let count = 0; const o = {get a() { count++; return 1n }};
      const p = Object.assign({}, o); return [count, p.a, typeof p.a]`,
    `const o = {a:1n}; const p = {...o, b:2}; p.a = 3n;
      return [p.a + 1n, o.a + 1n, Object.values(p).map(v => typeof v)]`,
    `const p = {a:0n}; Object.assign(p, {a:5e-324}); const first = [typeof p.a, p.a];
      Object.assign(p, {a:1n}); return [first, typeof p.a, p.a]`,
    `const o = {a:1n}; const p = {...o, a:5e-324}; return [typeof p.a, p.a]`,
    `const p = {a:5e-324, ...{a:1n}}; return [typeof p.a, p.a]`,
  ]) {
    const src = `export function f() { ${body} }`, expected = oracle(src).f()
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const f = jz(src, {optimize}).exports.f
      is(f(), expected, `O${optimize}: ${body}`)
      is(f(), expected, `O${optimize}: repeat`)
    }
  }
})

// `Object.assign` of literals onto a literal written at the call is one literal
// (prepare/handlers.js assignedLiteral): each way its order, its stores or its
// identity can be told answers as the call does, and the forms it leaves alone
// (a repeated key, a source that is no literal) answer as before.
const ASSIGNED = `let k = 0
  let next = () => ++k
  export let plain = (i) => { const p = Object.assign({ x: i * 0.5, y: i + 1 }, { vx: i % 7 - 3, vy: i % 5 * 0.25 }); return p.x + 2 * p.y + 3 * p.vx + 5 * p.vy }
  export let keys = (i) => Object.keys(Object.assign({ b: i, a: 1 }, { d: 2 }, { c: 3 })).join()
  export let json = (i) => JSON.stringify(Object.assign({ b: i }, {}, { a: [i, 2], s: 'q' }))
  export let order = () => { k = 0; const p = Object.assign({ a: next(), b: next() }, { c: next() }, { d: next() }); return p.a * 1000 + p.b * 100 + p.c * 10 + p.d }
  export let repeat = (i) => { k = 0; const p = Object.assign({ a: next(), b: i }, { a: next() }); return Object.keys(p).join() + p.a + p.b + k }
  export let spreadIn = (i) => { const s = { b: i, z: 9 }; return JSON.stringify(Object.assign({ a: 1, ...s }, { c: 2, ...s })) }
  export let repeatSpread = (i) => { const s = { b: i, a: 9 }; return JSON.stringify(Object.assign({ a: 1, ...s }, { a: 2 })) }
  export let same = (i) => { const t = { a: i }; const r = Object.assign(t, { b: 2 }); return (r === t) + ':' + t.b }
  export let fresh = (i) => { const a = Object.assign({ n: i }, { m: 1 }), b = Object.assign({ n: i }, { m: 1 }); a.n = 7; return (a === b) + ':' + b.n }
  export let empty = () => Object.keys(Object.assign({}, {})).length
  export let alone = (i) => Object.assign({ a: i }).a
  export let named = (i) => { const s = { c: i }; return JSON.stringify(Object.assign({ a: 1 }, s, { b: 2 })) }
  export let list = (n) => { const l = []; for (let i = 0; i < n; i++) l.push(Object.assign({ x: i, y: 2 }, { vx: 1, vy: i })); for (let i = 0; i < l.length; i++) { const p = l[i]; l[i] = Object.assign({ x: p.x + p.vx, y: p.y + p.vy }, { vx: p.vx, vy: p.vy }) } let s = 0; for (let i = 0; i < l.length; i++) s += l[i].x * 3 + l[i].y; return s }
  export let host = (i) => Object.assign({ a: i }, { b: 'x' })
  export let nested = (i) => Object.assign({ a: Object.assign({ p: i }, { q: 2 }) }, { b: 3 }).a.q
  let seen = ''
  export let setter = (i) => { seen = ''; const p = Object.assign({ set v (x) { seen += 'set' + x }, w: 1 }, { v: i }); return seen + ':' + Object.keys(p).join() + ':' + p.v }
  export let getter = (i) => { seen = ''; const p = Object.assign({ w: 1 }, { get v () { seen += 'get'; return i } }); p.w = 2; return seen + ':' + p.v + ':' + seen }`

test('Object.assign of literals onto a literal answers as the call', () => {
  const calls = [['plain', 5], ['keys', 2], ['json', 3], ['order'], ['repeat', 4], ['spreadIn', 6], ['repeatSpread', 3], ['same', 1], ['fresh', 2], ['empty'], ['alone', 8],
    ['named', 4], ['list', 9], ['host', 3], ['nested', 5], ['setter', 4], ['getter', 6]]
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const want = oracle(ASSIGNED), got = jz(ASSIGNED, { optimize }).exports
    for (const [name, ...args] of calls) is(JSON.stringify(got[name](...args)), JSON.stringify(want[name](...args)), `${name}(${args}) O${optimize}`)
  }
})

test('Object.assign of literals onto a literal is one literal: a record read in place is never made', () => {
  for (const optimize of levels(2, 3)) {
    const body = funcWat(wat(ASSIGNED, { optimize }), 'plain')
    ok(body && !/\.store/.test(body), `plain at ${optimize}: ${body?.match(/\w+\.store\w*/g)}`)
  }
})

test('array property copies invalidate bounds when indices or length change', () => {
  for (const body of [
    `const a = []; Object.assign(a, {'0':7}); return [a[0], a.length]`,
    `const a = [1]; Object.assign(a, {'0':7}); return [a[0], a.length]`,
    `const a = []; const source = {}; source[n ? '0' : '2'] = 7;
      Object.assign(a, source); return [a.length, a[0], a[1], a[2]]`,
    `const a = [1, 2]; Object.assign(a, {length:n}); return [a.length, a[0], a[1]]`,
  ]) {
    const src = `export function f(n) { ${body} }`, expected = oracle(src).f
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const f = jz(src, {optimize}).exports.f
      for (const n of [0, 0, 1, 2, 0]) is(f(n), expected(n), `n=${n}, O${optimize}: ${body}`)
    }
  }
})

test('nullable property receivers throw before reading or writing memory', () => {
  for (const absent of ['undefined', 'null']) for (const access of ['o.b', 'o[k]', 'o[0]', 'o.length', 'o.b = 7', 'o[k] = 7', 'o[0] = 7', 'o.b++']) {
    const src = `export function f(c, k) {
      const o = c ? ${absent} : { a: 1, b: 2, length: 3 }
      let log = ''
      try { const v = ${access}; log += v }
      catch (e) { log += e.name }
      finally { log += ':finally' }
      return log
    }`
    const js = oracle(src).f
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const { f } = jz(src, { optimize }).exports
      for (const c of [false, true, true, false])
        is(f(c, 'b'), js(c, 'b'), `${absent} ${access}, O${optimize}, nullish=${c}`)
    }
  }
})

// A store into a receiver the summary does not prove present tests it once its
// value is evaluated (PutValue): one bound to a layout by its one object
// assignment (`let o; if (…) o = {…}`) took the slot store at its address, so
// undefined (offset 0) wrote the module's static data, a string literal the
// program then returned empty.
test('a store into a receiver that may be missing throws and writes no memory', () => {
  // [the store, a read of what it stored where the receiver is present]
  const stores = [
    [`let o; if (c) o = { x: 1 }; o.x = 7`, `o.x`],
    [`let o = null; if (c) o = { x: 1, y: 2 }; o.y = 7`, `o.y`],
    [`let o; if (c) o = { x: 1 }; o.z = 7`, `o.z`],
    [`let o; if (c) o = { x: 1 }; o['x'] = 7`, `o.x`],
    [`let o; if (c) o = { x: 1 }; const r = c ? o.x : 0; o.x = r + 7`, `o.x`],
    [`let o; if (c) o = { x: 1 }; for (o.x of [7]) {}`, `o.x`],
    [`let a; if (c) a = [1, 2]; a[n] = 7`, `a[n]`],
    [`let a; if (c) a = [1, 2]; a[1] = 7`, `a[1]`],
    [`let a; if (c) a = [1, 2]; a.length = 0`, `a.length`],
    [`let a; if (c) a = [1, 2]; a.length = n`, `a.length`],
    [`let a; if (c) a = new Float64Array(4); a[n] = 7`, `a[n]`],
    [`if (c) g = { x: 1 }; g.x = 7`, `g.x`],
    [`h = undefined; if (c) h = { x: 1 }; h.x = 7`, `h.x`],
    [`let o; if (c) o = new P(); o.v = 7`, `o.w`],
  ]
  for (const [store, read] of stores) {
    const src = `class P { set v(x) { this.w = x } }
    let g, h
    export function f(c, n) {
      let log = 'start:'
      try { ${store}; log += c ? ${read} : 'no throw' }
      catch (e) { log += e.name }
      return log + ':end'
    }`
    // (a module binding keeps what a call stored: each module starts afresh, missing first)
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const js = oracle(src).f, { f } = jz(src, { optimize }).exports
      for (const c of [false, true, false, true]) is(f(c, 1), js(c, 1), `O${optimize}, present=${c}: ${store}`)
    }
  }
  // A plain store: the TypeError leaves the call, nothing was written
  const plain = 'export let f = (n) => { let o; if (n > 9) o = { x: 1 }; o.x = 2; return "kept" }'
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f } = jz(plain, { optimize }).exports
    throws(() => f(1), e => e?.name === 'TypeError', `O${optimize}: the store throws a TypeError`)
    is(f(10), 'kept', `O${optimize}: a present receiver stores`)
  }
  // A store the summary proves present carries no test
  for (const optimize of levels(0, 2, 3, 'size'))
    ok(!compile('export let f = (n) => { const o = { x: 1 }; o.x = n; return o.x }', { optimize, wat: true }).includes('__throw_property_nullish'),
      `O${optimize}: a present receiver's store is not tested`)
})

test('computed property reads evaluate keys once and reject nullish bases before coercion', () => {
  const src = `export function f(c) {
    let log = '', value = ''
    const o = c ? undefined : { b: 2 }
    function key() { log += 'k'; return { toString() { log += 's'; return 'b' } } }
    try { value = o[key()] } catch (e) { value = e.name }
    return log + ':' + value
  }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f } = jz(src, { optimize }).exports
    for (const c of [false, true, true, false]) is(f(c), js(c), `O${optimize}, nullish=${c}`)
  }
})

test('schema identity: arbitrary keys retain distinct layouts and canonical index order', () => {
  for (const body of [
    `const a = {'a\\u0001b':1, c:2}, b = {a:3, 'b\\u0001c':4};
      return JSON.stringify([a, b, b.a, b['b\\u0001c']])`,
    `const a = {'':1, '\\u0001':2}, b = {'\\u0001':3, '':4};
      return JSON.stringify([a, b, a[''], b['']])`,
    `const a = {'2':3, '1':4, 'x:0':5}, b = {'1':6, '2':7, 'x:0':8};
      return JSON.stringify([a, b, a[1], b[2]])`,
  ]) {
    const src = `export function f() { ${body} }`, expected = oracle(src).f()
    for (const optimize of levels(0, 1, 2, 3, 'size')) {
      const { f } = jz(src, { optimize }).exports
      is(f(), expected, `O${optimize}: properties and field values`)
      is(f(), expected, `O${optimize}: repeated call`)
    }
  }
})

test('empty literal allocation follows its own writes, not a forwarded result kind', () => {
  const sources = [
    ['dot write', 'let o={};o.a=3;return o.a', 3],
    ['subnormal write', 'let o={};o.a=5e-324;return o.a', 5e-324],
    ['computed write', 'let k="a";let o={};o[k]=3;return o[k]', 3],
    ['computed initializer', 'let k="a";let o={[k="kk"]:3};return o.kk', 3],
    ['spread enumeration', 'const s={a:1,b:2};const o={...s,z:9};let keys="";for(const k in o)keys+=k;return keys', 'abz'],
  ]
  for (const optimize of levels(false, 2, 3)) for (const [name, body, expected] of sources) {
    is(Function(body)(), expected, `${name}: JavaScript oracle`)
    const { f } = jz(`export function f(){${body}}`, { optimize }).exports
    is(f(), expected, `${name}: O${optimize || 0}`)
    is(f(), expected, `${name}: repeated call O${optimize || 0}`)
  }
})

test('a function under a builtin\'s name answers as the program wrote it, called or constructed', () => {
  // (the summary took `Array`, `Number` and `String` for the builtin whatever the program declared: a field `length`
  // read as an array's count, a record as a Number)
  const names = ['Array', 'Number', 'String', 'Boolean', 'BigInt', 'parseInt', 'isNaN', 'Object', 'Error', 'Set', 'Float64Array', 'ArrayBuffer', 'structuredClone']
  for (const optimize of levels(0, 1, 2, 3, 'speed', 'size')) for (const n of names) {
    const src = `function ${n}(a, b) { return { x: a + b, length: 'long', size: 'big' } }
      export let f = () => { const r = new ${n}(3, 4), q = ${n}(1, 2); return [r.length, typeof r, r.x, r.size + 1, q.length + 1, typeof q].join() }`
    is(jz(src, { optimize }).exports.f(), 'long,object,7,big1,long1,object', `${n}, O${optimize}`)
  }
})

test('user constructors shadow built-in new lowering', () => {
  const source = `
    function RegExp(x) { return { x } }
    function URL(x) { return { x } }
    function Map(x) { return { x } }
    function WeakMap(x) { return { x } }
    function Date() { return { x: 9 } }
    function Array(a, b) { return { x: a == null ? 'empty' : a + b } }
    function SharedArrayBuffer(x) { return { x } }
    function URLSearchParams(x) { return { x } }
    function Promise(x) { return { x } }
    export let regexp = x => new RegExp(x).x
    export let url = () => new URL('u').x
    export let map = () => new Map('m').x
    export let weakMap = () => new WeakMap(7).x
    export let date = () => new Date().x
    export let array0 = () => new Array().x
    export let array2 = () => new Array(3, 4).x
    export let shared = () => new SharedArrayBuffer(7).x
    export let params = () => new URLSearchParams('q').x
    export let promise = () => new Promise(11).x
  `
  const { regexp, url, map, weakMap, date, array0, array2, shared, params, promise } = jz(source).exports
  is(regexp('r'), 'r')
  is(url(), 'u')
  is(map(), 'm')
  is(weakMap(), 7)
  is(date(), 9)
  is(array0(), 'empty', 'zero-argument shadowed Array remains a constructor call')
  is(array2(), 7, 'multi-argument shadowed Array remains a constructor call')
  is(shared(), 7, 'shadowed SharedArrayBuffer is not canonicalized')
  is(params(), 'q', 'shadowed URLSearchParams does not pull in the web runtime')
  is(promise(), 11, 'shadowed Promise does not pull in the async runtime')
  is(jz(`export let f = () => {
    function Array(a, b) { return { x: a + b } }
    return new Array(3, 4).x
  }`).exports.f(), 7, 'a nested constructor declaration suppresses syntax-only lowering')
  is(jz(source).exports.array2(), 7, 'A to A compile resets and reproduces the shadow census')
  is(jz(`export let f = () => new URLSearchParams('a=1').get('a')`).exports.f(), '1',
    'A to different B compile does not retain the prior URLSearchParams shadow')
})

test('jzify builtin shadows stay inside their lexical scope', () => {
  const { builtinArray, builtinFunction, builtinIterator, builtinSymbol, local, loop } = jz(`
    function shadow(Array, Symbol, Function, Iterator) {
      let obj = { x: 7 }
      return Array.from([1])[0] + obj[Symbol.iterator] + Function + Iterator
    }
    function* values() { yield 4 }
    export let local = () => shadow({ from: x => [x[0] + 1] }, { iterator: 'x' }, 10, 20)
    export let builtinArray = () => Array.from(values())[0]
    export let builtinSymbol = () => [8][Symbol.iterator]().next().value
    export let builtinFunction = () => (() => 1) instanceof Function
    export let builtinIterator = () => values() instanceof Iterator
    export let loop = () => {
      let local = 0
      for (let Array = { from: x => [x[0] + 1] }, i = 0; i < 1; i++) local = Array.from([1])[0]
      return local + Array.from([2])[0]
    }
  `).exports
  is(local(), 39, 'shadowed names retain ordinary local calls and computed access')
  is(builtinArray(), 4, 'a nested Array shadow does not suppress sibling Array.from lowering')
  is(builtinSymbol(), 8, 'a nested Symbol shadow does not suppress sibling well-known-symbol lowering')
  is(builtinFunction(), true, 'a nested Function shadow does not suppress sibling instanceof lowering')
  is(builtinIterator(), true, 'a nested Iterator shadow does not suppress sibling iterator lowering')
  is(loop(), 4, 'a for-head shadow applies to its body and ends after the loop')
})

test('SharedArrayBuffer fixed-length canonicalization remains scope-aware', () => {
  const { length, instance, groupedArray, groupedShared } = jz(`
    export let length = () => new SharedArrayBuffer(7).byteLength
    export let instance = () => new SharedArrayBuffer(7) instanceof SharedArrayBuffer
    export let groupedArray = () => new (Array)().length
    export let groupedShared = () => new (SharedArrayBuffer)(8).byteLength
  `).exports
  is(length(), 7)
  is(instance(), true)
  is(groupedArray(), 0, 'parenthesized Array constructor')
  is(groupedShared(), 8, 'parenthesized SharedArrayBuffer constructor')
  throws(() => compile(`export let f = () => new SharedArrayBuffer(7, { maxByteLength: 8 })`),
    /ArrayBuffer options are not supported/)
  const shadowed = `
    function SharedArrayBuffer(x) { return { x } }
    const made = v => v instanceof SharedArrayBuffer
    export let f = () => [made(new ArrayBuffer(3)), made(new SharedArrayBuffer(2)), made(1)].join()`
  is(jz(shadowed).exports.f(), oracle(shadowed).f(), 'a shadowed name tests no ArrayBuffer')
})

test('recursive boolean results keep truthiness and declare final coercion temps', () => {
  const source = `
    let isPrivateFieldAccess = node =>
      (node.type === 'MemberExpression' && node.property.type === 'PrivateIdentifier') ||
      (node.type === 'ChainExpression' && isPrivateFieldAccess(node.expression))
    let isPrivateFieldAccessBlock = node => {
      return (node.type === 'MemberExpression' && node.property.type === 'PrivateIdentifier') ||
        (node.type === 'ChainExpression' && isPrivateFieldAccessBlock(node.expression))
    }
    let reads = 0
    let effectful = node =>
      ((reads += 1) > 0 && node.type === 'MemberExpression' && node.property.type === 'PrivateIdentifier') ||
      (node.type === 'ChainExpression' && effectful(node.expression))
    let privateMember = { type: 'MemberExpression', property: { type: 'PrivateIdentifier' } }
    export let member = () => isPrivateFieldAccess(privateMember)
    export let chain = () => isPrivateFieldAccess({ type: 'ChainExpression', expression: privateMember })
    export let other = () => isPrivateFieldAccess({ type: 'Identifier' })
    export let block = () => isPrivateFieldAccessBlock(privateMember)
    export let effects = () => {
      reads = 0
      let yes = effectful({ type: 'ChainExpression', expression: privateMember })
      return reads * 10 + yes
    }
  `
  // A recursive predicate's result is the join of its returns (the program
  // summary): a boolean, as in JS, not the 0/1 the boundary used to hand out.
  for (const optimize of levels(0, 2, 3)) {
    const { member, chain, other, block, effects } = jz(source, { optimize }).exports
    is(member(), true, `O${optimize}: direct recursive predicate`)
    is(chain(), true, `O${optimize}: nested recursive predicate`)
    is(other(), false, `O${optimize}: false arm`)
    is(block(), true, `O${optimize}: block-return sibling`)
    is(effects(), 21, `O${optimize}: recursive predicate evaluates each level once`)
  }
})

test('opaque .length uses ordinary property Get without i32 truncation', () => {
  const { f, numeric, optional, alias, nested, caught, union } = jz(`
    export let f = x => x.length
    export let numeric = x => x.length * 2
    export let optional = x => x?.length
    export let alias = x => { let y = x; return y.length }
    export let nested = x => x.child.length
    export let caught = x => { try { return x['length'] } catch (e) { return e.name === 'TypeError' ? 1 : 0 } }
    export let union = which => { let x = which ? [1, 2] : { length: 2.5 }; return x.length }
  `).exports
  if (onWasi()) {
    is(f([1, 2, 3]), 3)
    is(union(0), 2.5)
    is(union(1), 2)
    is(optional(null), undefined)
    is(caught(null), 1)
    return
  }
  is(f([1, 2, 3]), 3)
  is(f({ length: 2.5 }), 2.5)
  is(f({ length: '2.5' }), '2.5', 'ordinary property Get preserves a non-number value')
  is(numeric({ length: '2.5' }), 5, 'numeric consumer applies ToNumber only at its edge')
  is(union(0), 2.5)
  is(union(1), 2)
  throws(() => f(null), err => err instanceof TypeError)
  throws(() => f(undefined), err => err instanceof TypeError)
  is(optional(null), undefined)
  is(alias({ length: 4.5 }), 4.5)
  is(nested({ child: { length: 6.25 } }), 6.25)
  throws(() => alias(null), err => err instanceof TypeError)
  is(caught(null), 1, 'source try/catch sees the nullish property Get')
  let gets = 0
  is(f({ get length() { gets++; return 7.25 } }), 7.25)
  is(gets, 1, 'external property Get runs once')
})

test('opaque .length nullish TypeError schema is catchable at every tier', () => {
  const src = `export let f = x => {
    try { return x['length'] }
    catch (e) { return e.name === 'TypeError' ? 1 : 0 }
  }`
  for (const optimize of levels(0, 1, 2, 3))
    is(jz(src, { optimize }).exports.f(null), 1, `O${optimize}`)
})

// schema/errcls-vs-treeshake reconciliation (fix/schema-treeshake): the
// length-throw's shared TypeError schema still mints eagerly at emission
// (commit 8954dac2, pin above) so O0 catch planning never races it, but the
// jz:schema/jz:errcls custom sections are now built AFTER treeshake and only
// carry entries something surviving still constructs — a mint whose sole
// caller treeshakes away must not leave dead schema/errcls bytes behind
// (the aos/dotprod/wav/callback size-gate regression, e867c3af).
test('dead opaque-length TypeError schema is pruned from custom sections post-treeshake', () => {
  // `dead` is declared but never called or exported — at O2/O3 (treeshake on)
  // it, and its only use of the shared length-throw path, are fully removed.
  const src = `function dead(x) { return x.length }\nexport let f = () => 42`
  for (const optimize of levels(2, 3, 'size')) {
    const wat = compile(src, { optimize, wat: true })
    ok(!wat.includes('"jz:schema"'), `O${optimize}: no live schema left to describe — section omitted`)
    ok(!wat.includes('"jz:errcls"'), `O${optimize}: no live Error class left to name — section omitted`)
    ok(!wat.includes('__throw_property_nullish'), `O${optimize}: the dead call's only throw helper is gone too`)
  }
})

test('reachable opaque-length TypeError reaches the host by its code at every tier', () => {
  // The nullish read raises ERR.PROPERTY_NULLISH (module/core.js `__throw_property_nullish`),
  // which the host decodes (err-codes.js): no Error object, schema or class name in the module.
  const src = `export let f = x => x.length`
  for (const optimize of levels(0, 2, 3, 'size'))
    throws(() => jz(src, { optimize }).exports.f(null), err => err instanceof TypeError && err.message === 'Cannot read properties of undefined',
      `O${optimize}: a genuinely reachable nullish .length throws a real host TypeError`)
})

test('opaque .length host provenance survives aliases and internal call hops', () => {
  if (onWasi()) return
  const src = `
    function relay(x) { let y = x; return y }
    function read(x) { return x.length }
    export let f = x => read(relay(x))
  `
  for (const optimize of levels(0, 1, 2, 3))
    is(jz(src, { optimize }).exports.f({ length: 8.75 }), 8.75, `O${optimize}`)
})

test('object literal preserves duplicate and computed-key initializer order', () => {
  const { duplicate, computed, wide } = jz(`
    export let duplicate = () => {
      let n = 0
      let o = {a: (n = n * 10 + 1), b: (n = n * 10 + 2), a: (n = n * 10 + 3)}
      return n * 1000 + o.a * 10 + o.b
    }
    export let computed = () => {
      let n = 0, k = 'x'
      let o = {[k]: (n = n * 10 + 1), ...{y: (n = n * 10 + 2)}, z: (n = n * 10 + 3)}
      return n * 1000 + o.x * 100 + o.y * 10 + o.z
    }
    export let wide = () => ({a: 0, b: 1, c: 2, d: 3, e: 4, f: 5,
      g: 6, h: 7, i: 8, j: 9, k: 10, a: 11}).a
  `).exports
  is(duplicate(), 124242, 'all duplicate initializers run; first key position keeps last value')
  is(computed(), 123343, 'computed, spread, and static properties stay source-ordered')
  is(wide(), 11, 'duplicate staging is independent of MAX_CLOSURE_ARITY')
})

test('Regression: Object.assign overwrites existing field from subset schema', () => {
  const { f } = run(`export let f = () => {
    let target = {x: 1, y: 2}
    let patch = {x: 10}
    let out = Object.assign(target, patch)
    return [out.x, target.x, target.y]
  }`)
  const out = f()
  is(out[0], 10)
  is(out[1], 10)
  is(out[2], 2)
})

test('Regression: Object.freeze returns the input object value', () => {
  const { f } = run(`
    const config = Object.freeze({ mode: 1 })
    export let f = () => config.mode
  `)
  is(f(), 1)
})

test('Regression: Object.assign extends target with new fields', () => {
  const { f } = run(`export let f = () => {
    let target = {x: 1}
    let left = {y: 2}
    let right = {z: 3}
    Object.assign(target, left, right)
    return target.x + target.y + target.z
  }`)
  is(f(), 6)
})

test('Regression: Object.assign copies unknown-schema source', () => {
  const { f } = run(`export let f = (json) => {
    let out = {x: 0, y: 0}
    Object.assign(out, JSON.parse(json))
    return out.x * 10 + out.y
  }`)
  is(f('{"x":4,"y":7}'), 47)
})

test('Regression: Object.assign with unknown-schema source preserves target alias', () => {
  const { f } = run(`export let f = (json) => {
    let target = {x: 0}
    let alias = target
    let out = Object.assign(target, JSON.parse(json))
    return alias.x * 100 + target.y * 10 + (out === alias)
  }`)
  is(f('{"x":4,"y":7}'), 471)
})

// A copy into the dictionary it makes (a spread of an unknown source, which
// Object.assign onto a literal reduces to; Object.fromEntries) stores through
// the dictionary's own upsert.
test('a copy into a fresh dictionary needs no other kind\'s store', () => {
  for (const [name, src, args] of [
    ['assign', `const mk = (k) => k ? { a: 1, b: 'x' } : { c: 2 }
export const f = (k) => JSON.stringify(Object.assign({}, mk(k), mk(0)))`, [1]],
    ['a Date source', `export const f = () => JSON.stringify(Object.assign({}, new Date(0)))`, []],
    ['spread', `const mk = (k) => k ? { a: 1, b: 'x' } : { c: 2 }
export const f = (k) => JSON.stringify({ ...mk(k), z: 3, ...mk(0) })`, [1]],
    ['fromEntries', `export const f = (k) => JSON.stringify(Object.fromEntries([['a', 1], [k, 2]]))`, ['b']],
  ]) for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(...args), oracle(src).f(...args), `${name} O${optimize}`)
})

// A receiver no layout or dictionary describes lists its indices: a typed
// array, and an array or string the compiler cannot type (__idx_enum).
test('Object.keys, values, entries and for-in list an index-keyed receiver\'s indices', () => {
  const src = (e) => `const pick = (k) => k === 1 ? new Uint8Array([5, 6]) : k === 2 ? 'ab' : k === 3 ? new DataView(new ArrayBuffer(2)) : [7, 8]
export const f = (k) => { const v = pick(k); const ta = new Float64Array([1.5, 2]); return JSON.stringify(${e}) }`
  for (const e of ['Object.keys(v)', 'Object.values(v)', 'Object.entries(v)', '(() => { const r = []; for (const k in v) r.push(k); return r })()',
    '[Object.keys(ta), Object.values(ta), Object.entries(ta)]', '({ ...[5, 6], z: 1 })', 'Object.assign({}, [5, 6])'])
    for (const optimize of levels(0, 2, 3)) { const m = jzWat(src(e), { optimize }); for (const k of [0, 1, 2, 3]) is(m.fresh().exports.f(k), oracle(src(e)).f(k), `${e} k=${k} O${optimize}`) }
})

// A copy read each value by its key through the generic property read, which
// missed a string's index (undefined) and read a typed array's as NaN: a
// spread or Object.assign of either copied no value.
test('a spread, Object.assign and hasOwn see a string\'s and a typed array\'s indices', () => {
  const src = (e) => `const pick = (k) => k ? new Uint8Array([5, 6]) : 'ab'
export const f = (k) => { const v = pick(k), key = String(k - k); const s = 'ab', ta = new Int16Array([-1, 2]); return JSON.stringify(${e}) }`
  for (const e of ['{ ...v, z: 1 }', 'Object.assign({}, v)', '[{ ...s }, { ...ta }, Object.assign({}, s, ta)]',
    '[Object.hasOwn(s, key), s.hasOwnProperty("length"), Object.hasOwn(s, "2"), Object.hasOwn(s, 1), Object.hasOwn(s, "01")]'])
    for (const optimize of levels(0, 2, 3)) { const m = jzWat(src(e), { optimize }); for (const k of [0, 1]) is(m.fresh().exports.f(k), oracle(src(e)).f(k), `${e} k=${k} O${optimize}`) }
})

test('Object.assign primitive targets reject without ToObject boxing', () => {
  throws(() => compile(`export let f = () => Object.assign('a')`), /primitive targets require ToObject boxing/)
  is(run(`export let f = () => Object.assign({}, { a: 1 }).a`).f(), 1)
})

test('array enumeration and copies retain named properties beside elements', () => {
  const src = `
    const copy = n => Object.assign([], n)
    export function f(size, value, shift) {
      const a = []
      for (let i = 0; i < size; i++) a.push(i + 10)
      a.schemaSid = value; a.type = 'node'; a.missing = undefined
      if (shift) { a.shift(); a.push(90) }
      const b = copy(a), keys = []
      for (const k in a) keys.push(k)
      return JSON.stringify([Object.keys(a), Object.values(a), Object.entries(a), keys,
        b.length, b.schemaSid, b.type, Object.hasOwn(b, 'missing'), { ...a }, Object.assign({}, a)])
    }`
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const f = jz(src, { optimize }).exports.f
    for (const args of [[0, 0, false], [1, 3, false], [1, 3, false], [3, 7, true], [1, 3, false]])
      is(f(...args), js(...args), `array own properties O${optimize}: ${args}`)
  }
})

test('an array whose named properties the program names keeps them in record slots', () => {
  // Arrays of unknown cell (a receiver of several kinds narrowed by a test, a
  // parser's `node.loc = at`) and arrays of one cell (`a.y`, `a.x` stored in
  // either order): slot stores and reads, the order of first stores, `in`,
  // deletion, a computed name turning the record into a dictionary, growth and
  // shift, copies and spreads.
  const src = `
    const tag = (node, at, w) => { if (Array.isArray(node)) { node.loc = at; if (w) node.w = w } return node }
    const put = (o, k, v) => { o[k] = v }
    export function f(n, mode) {
      const out = []
      for (let i = 0; i < n; i++) {
        const v = tag(i % 4 ? [i, i + 1] : { i }, i, i % 3 ? 0 : 'w' + i)
        if (!Array.isArray(v)) { out.push(JSON.stringify(v)); continue }
        if (mode === 1 && i % 2) delete v[i % 4 === 1 ? 'loc' : 'w']
        if (mode === 2 && i % 2) put(v, 'k' + i, i)
        if (mode === 3) { for (let j = 0; j < 9; j++) v.push(j); v.shift() }
        if (mode === 4 && i % 3 === 1) { v.w = 'late'; v.loc = -i }
        const keys = []; for (const k in v) keys.push(k)
        out.push([Object.keys(v), keys, v.loc, v.w, 'loc' in v, 'w' in v, Object.hasOwn(v, 'w'), v.length,
          JSON.stringify(v), Object.assign([], v).w, { ...v }.loc])
      }
      const a = [n]
      if (mode & 1) { a.y = 1; a.x = 2 } else { a.x = 3; a.y = 4 }
      out.push([Object.keys(a), a.x + a.y, Object.values(a)])
      return JSON.stringify(out)
    }`
  const js = oracle(src).f
  let at2
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const m = jzWat(src, { optimize }), f = m.exports.f
    if (optimize === 2) at2 = m
    for (const mode of [0, 1, 2, 3, 4, 0]) is(f(9, mode), js(9, mode), `record properties O${optimize}, mode ${mode}`)
  }
  if (belowOpt(2)) return
  const wat = at2 ? at2.wat : compile(src, { optimize: 2, wat: true })
  ok(/call \$__rec_set\b/.test(wat) && /call \$__rec_read\b/.test(wat), 'a named store and read of an array are its record\'s slots')
})

test('a durable array\'s record keeps its init-time values and takes a round\'s in the global table', () => {
  const src = `
    const g = [1, 2]; g.tag = 1
    export function f(n) {
      g.tag = g.tag + n; g.other = n
      const keys = []; for (const k in g) keys.push(k)
      return JSON.stringify([Object.keys(g), keys, g.tag, 'other' in g, g.other])
    }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const f = jz(src, { optimize }).exports.f, js = oracle(src).f
    for (const n of [12, 3, 5, 0]) is(f(n), js(n), `durable record O${optimize}, n=${n}`)
  }
})

test('array enumeration merges initialized and runtime properties without stale keys', () => {
  const src = `
    const a = [10, 20]; a.first = 1; a.second = 2
    export function f(v, key) {
      a.first = v; a.third = 3
      if (v === 0) delete a[key]
      if (v === 2) a.second = 4
      const b = Object.assign([], a)
      return JSON.stringify([Object.keys(a), Object.values(a), Object.entries(a), b.first, b.second, b.third])
    }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const f = jz(src, { optimize }).exports.f, js = oracle(src).f
    for (const v of [1, 1, 0, 2, 1]) is(f(v, 'second'), js(v, 'second'), `durable array properties O${optimize}, v=${v}`)
  }
})

test('collection enumeration includes named properties on owned storage and views', () => {
  const src = `
    const data = new Int32Array([11, 22, 33]); const held = data.subarray(1)
    held.init = 'kept'
    export function f(mode, value, key) {
      const a = mode === 0 ? new Int32Array(0) : mode === 1 ? new Int32Array([5, 7])
        : mode === 2 ? data.subarray(1) : mode === 3 ? held
        : mode === 4 ? new DataView(new ArrayBuffer(8)) : mode === 5 ? new Set([1]) : mode === 6 ? new Map([[1, 2]]) : new ArrayBuffer(8)
      a.first = value; a.second = undefined; a['01'] = 9
      if (value === 0) delete a[key]
      const keys = []; for (const k in a) keys.push(k)
      return JSON.stringify([Object.keys(a), Object.values(a), Object.entries(a), keys,
        Object.assign({}, a), {...a}, data[0], data[1], data[2]])
    }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const f = jz(src, { optimize }).exports.f, js = oracle(src).f
    for (const mode of [0, 1, 2, 3, 4, 5, 6, 7, 7, 3, 2, 0]) for (const value of [1, 1, 0, 2])
      is(f(mode, value, 'second'), js(mode, value, 'second'), `O${optimize}, mode=${mode}, value=${value}`)
  }
})

test('runtime enumeration distinguishes numeric payloads and nullish copy sources', () => {
  const src = `export function f(x) {
    let calls = 0; const results = [], bigint = typeof x === 'bigint' ? x === 7n : false
    function get() { calls++; return x }
    try { results.push(Object.keys(get())) } catch (e) { results.push(e.name) }
    try { results.push(Object.values(get())) } catch (e) { results.push(e.name) }
    try { results.push(Object.entries(get())) } catch (e) { results.push(e.name) }
    const keys = []; for (const key in get()) keys.push(key)
    const copy = Object.assign({}, get()), spread = {...get()}
    return JSON.stringify([results, keys, copy, spread, calls, bigint])
  }`
  const values = [null, undefined, 0, -0, NaN, Infinity, -Infinity, true, false, 7n, '', 'ab', 'ab', null]
  // Finite Number fraction bits can match each runtime pointer tag while
  // their low word is an invalid address. None may enter a pointer reader.
  for (let tag = 0; tag < 12; tag++) values.push(i64ToF64(0x3ff00000fffffff0n | (BigInt(tag) << 47n)))
  const js = oracle(src).f
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const f = jz(src, { optimize }).exports.f
    for (const value of values) is(f(value), js(value), `O${optimize}: ${String(value)}`)
  }
})

test('Object.fromEntries rejects unsupported array-like literal entries', () => {
  throws(() => compile(`export let f = () => Object.fromEntries([new String('ab')])`),
    /literal entries must be array pairs/)
  is(run(`export let f = () => Object.fromEntries([['a', 'b']]).a`).f(), 'b')
})

test('schema writes through aliases keep an existing dynamic sidecar coherent', () => {
  const { f } = run(`
    function a() { return 1 }
    function b() { return 2 }
    const ns = { inner: {} }
    ns.inner.f = a
    const alias = ns.inner
    alias.f = b
    export let f = () => ns.inner.f()
  `)
  is(f(), 2)
})

// A name whose objects are minted elsewhere takes no layout grown for the
// name: `const alias = ns.inner` once replaced its box with the
// inner object's pointer and `alias.f = b` then stored at the box's slot
// offset into a 1-slot object; `Object.assign(o, {b, c})` on a parameter
// slot-copied by the merged {b, c} into the caller's {a} object (`p.a` read
// 2, slot 1 past the allocation). Both writes now take the dynamic path; the
// neighbours stay intact and the caller's own field keeps its value.
test('a foreign-minted name gets no merged layout: writes through it stay in bounds', () => {
  const { f, g } = run(`
    function a() { return 1 }
    function b() { return 2 }
    const ns = { inner: {} }
    const next = { z: 9 }
    ns.inner.f = a
    const alias = ns.inner
    alias.f = b
    export let f = () => ns.inner.f() * 10 + next.z
    const assign = (o) => { Object.assign(o, { b: 2, c: 3 }); return o }
    export let g = () => { const p = { a: 1 }; const q = { z: 9 }; assign(p); return p.a * 10 + q.z }
  `)
  is(f(), 29)
  is(g(), 19)
})

// A function's auto-box is its property record, reached through its name; the
// function's value is the callable. A function taken as a value (an argument,
// an element, an alias) is read through that value, so its properties keep
// the closure-keyed dynamic path: typeof, a call and a property read through
// the value answer what the host answers.
test('a function with properties taken as a value stays callable, typeof function', () => {
  const src = `
    function isObjectLike(v) { return v !== null && typeof v === 'object' }
    var main_default = isObjectLike
    function arrayfcn(predicate) {
      if (typeof predicate !== 'function') throw new TypeError('not a function: ' + predicate)
      return (arr) => { for (var i = 0; i < arr.length; i++) if (!predicate(arr[i])) return false; return true }
    }
    var isObjectLikeArray = arrayfcn(main_default)
    main_default.isObjectLikeArray = isObjectLikeArray
    var lib_default = main_default
    export let every = () => lib_default.isObjectLikeArray([{}, []]) ? 1 : 0
    function f(v) { return v + 1 }
    f.tag = 7
    const readTag = (p) => p.tag
    const callIt = (p) => p(1)
    const typeOf = (p) => typeof p
    const arr = [f]
    export let viaParam = () => readTag(f) * 100 + callIt(f) * 10 + (typeOf(f) === 'function' ? 1 : 0)
    export let viaElement = () => arr[0](1) * 10 + (typeof arr[0] === 'function' ? 1 : 0)
    export let own = () => f.tag + f(1)
  `
  const host = oracle(src)
  for (const optimize of ownedLevels(0, 'speed')) {
    const got = run(src, { jzify: true, optimize })
    for (const k of ['every', 'viaParam', 'viaElement', 'own']) is(got[k](), host[k](), `${k} O${optimize}`)
  }
})

test('Regression: property read does not call method emitter with same name', () => {
  const { f } = run(`export let f = () => {
    let item = {}
    return item.add ?? 7
  }`)
  is(f(), 7)
})

test('Regression: mem.write partial object update preserves omitted fields', () => {
  const r = instantiate(compile(`
    export let make = () => ({x: 1, y: 2, z: 3})
  `))
  const m = r.memory
  // an object result crosses as its i64 box: the raw export's value is the pointer
  const ptr = r.instance.exports.make()
  m.write(ptr, { y: 99 })
  const out = m.read(ptr)
  is(out.x, 1)
  is(out.y, 99)
  is(out.z, 3)
})

test('Regression: compile survives focused object mutation cases', () => {
  const wasm = compile(`
    export let f = () => {
      let target = {x: 1}
      Object.assign(target, {y: 2})
      return target.x + target.y
    }
  `)
  ok(wasm instanceof Uint8Array, 'object mutation regression compiles')
})

test('Regression: object-slot booleans preserve strict identity', () => {
  const { directTrue, aliasFalse } = run(`
    export let directTrue = () => {
      var object = {undefined: true}
      return object.undefined === true
    }
    export let aliasFalse = () => {
      let object = {x: false}
      let alias = object
      return alias.x === false
    }
  `)
  is(directTrue(), true)
  is(aliasFalse(), true)
})

test('Regression: object-slot booleans coerce with Number and String', () => {
  const { numbers, strings } = run(`
    export let numbers = () => {
      let falseObject = {x: false}
      let trueObject = {x: true}
      let falseAlias = falseObject
      let trueAlias = trueObject
      return Number(falseAlias.x) * 10 + Number(trueAlias.x)
    }
    export let strings = () => {
      let falseObject = {x: false}
      let trueObject = {x: true}
      let falseAlias = falseObject
      let trueAlias = trueObject
      return String(falseAlias.x) + ":" + String(trueAlias.x)
    }
  `)
  is(numbers(), 1)
  is(strings(), 'false:true')
})

// Pre-existing bug surfaced while writing slot-type tests: `let o = w == 0 ?
// mkA() : mkB()` where both arms returned narrowed-i32 OBJECT pointers used to
// emit `(f64.convert_i32_s (if (result i32) ...))` — numeric convert of the
// offset rather than NaN-rebox.
test('Regression: ?: with two narrowed-OBJECT helpers preserves pointer identity', () => {
  const { f } = run(`
    let mkA = () => ({ x: 11 })
    let mkB = () => ({ x: 22 })
    export let f = (w) => {
      let o = w == 0 ? mkA() : mkB()
      return o.x
    }
  `)
  is(f(0), 11)
  is(f(1), 22)
})

test('Regression: ?: with multi-prop OBJECT branches', () => {
  const { f } = run(`
    let a = () => ({ x: 1, y: 2 })
    let b = () => ({ x: 3, y: 4 })
    export let f = (w) => {
      let o = w == 0 ? a() : b()
      return o.x + o.y
    }
  `)
  is(f(0), 3)
  is(f(1), 7)
})

test('Regression: ?: result fed directly to .prop access', () => {
  const { f } = run(`
    let a = () => ({ x: 7 })
    let b = () => ({ x: 9 })
    export let f = (w) => (w == 0 ? a() : b()).x
  `)
  is(f(0), 7)
  is(f(1), 9)
})

test('Regression: ?: with literal object branches — distinct schemas', () => {
  // Both arms are inline `{}` (no narrowed-call return), so this stresses the
  // ptrKind propagation through the object-literal emit shape rather than the
  // call-result shape.
  const { f } = run(`
    export let f = (w) => {
      let o = w == 0 ? { x: 11, y: 1 } : { x: 22, z: 2 }
      return o.x
    }
  `)
  is(f(0), 11)
  is(f(1), 22)
})

test('Regression: ?: with both arms plain i32 numeric stays numeric', () => {
  // Negative case: neither arm has ptrKind, so the result must remain a plain
  // i32-or-f64 numeric (no NaN-rebox). Pins the "no false propagation" axis.
  const { f } = run(`
    export let f = (w) => {
      let v = w == 0 ? 11 : 22
      return v + 1
    }
  `)
  is(f(0), 12)
  is(f(1), 23)
})

test('Regression: ?: polymorphic — same-shape distinct OBJECT schemas dedup', () => {
  // Two distinct-but-structurally-identical schemas {x,y} dedup to the same
  // schemaId, so the receiver carries a consistent aux and `.prop` resolves
  // statically. Pinned so any future schema-id assignment change still
  // preserves this case.
  const { hx, hy } = run(`
    let p = () => ({ x: 11, y: 100 })
    let q = () => ({ x: 22, y: 200 })
    export let hx = (w) => { let o = w == 0 ? p() : q(); return o.x }
    export let hy = (w) => { let o = w == 0 ? p() : q(); return o.y }
  `)
  is(hx(0), 11)
  is(hx(1), 22)
  is(hy(0), 100)
  is(hy(1), 200)
})

// Polymorphic `?:` with two narrowed-OBJECT arms of structurally distinct
// schemas — `.prop` falls through `__dyn_get_any` → `__dyn_get`'s
// OBJECT-schema fallback (added in commit) which reads receiver aux as
// schemaId, looks up the schema name table, and resolves the slot at
// runtime.
test('Regression: ?: polymorphic — different-shape OBJECT schemas resolve .prop', () => {
  const { hy } = run(`
    let n = () => ({ x: 11, y: 100 })
    let s = () => ({ y: 200, x: 22 })
    export let hy = (w) => { let o = w == 0 ? n() : s(); return o.y }
  `)
  is(hy(0), 100)
  is(hy(1), 200)
})

test('Regression: ?: polymorphic — different-shape OBJECT schemas resolve shared .prop', () => {
  // Field that exists in both schemas at different slot offsets — must
  // resolve to its per-arm slot value via runtime aux→sid dispatch.
  const { hx } = run(`
    let n = () => ({ x: 11, y: 100 })
    let s = () => ({ y: 200, x: 22 })
    export let hx = (w) => { let o = w == 0 ? n() : s(); return o.x }
  `)
  is(hx(0), 11)
  is(hx(1), 22)
})

test('Regression: ?: polymorphic — TYPED arrays with different element types', () => {
  // Same fix axis as polymorphic OBJECT — different ptrAux on TYPED arms
  // (Float64Array vs Int32Array elemType bits) must be preserved per arm
  // so element reads dispatch on the correct elemType at runtime.
  const { pick } = run(`
    let mkF = () => new Float64Array([1.5, 2.5, 3.5])
    let mkI = () => new Int32Array([10, 20, 30])
    export let pick = (w, i) => {
      let a = w == 0 ? mkF() : mkI()
      return a[i]
    }
  `)
  is(pick(0, 0), 1.5)
  is(pick(0, 1), 2.5)
  is(pick(1, 0), 10)
  is(pick(1, 1), 20)
})

// Object literals are laid out by schemaId; JSON.stringify resolves keys
// through the schema table, not the heap. A nested literal whose keys are
// unrelated to the enclosing binding's schema must keep its own schemaId —
// otherwise its keys collapse to the binding's at serialization.
test('Regression: nested literals retain own schemaId, not enclosing binding\'s', () => {
  const { f } = run(`export let f = () => {
    let x = "hi"
    let out = {ops: [{inner: {id: x}}]}
    return JSON.stringify(out)
  }`)
  is(f(), '{"ops":[{"inner":{"id":"hi"}}]}')
})

test('Regression: nested prefix literal does not inherit enclosing merged schemaId', () => {
  const { f } = run(`export let f = () => {
    let out = {a: {a: 1}}
    Object.assign(out, {b: 2})
    return JSON.stringify(out)
  }`)
  is(f(), '{"a":{"a":1},"b":2}')
})

// The slot fast-path for `o.prop` reads at a fixed offset with no runtime
// type check; it is only sound when the receiver is statically known to be
// OBJECT.
test('Regression: unknown-typed receiver does not take OBJECT slot fast-path', () => {
  const { f } = run(`export let f = (w) => {
    let h = w == 0 ? JSON.parse('{"id":"hi"}') : JSON.parse('{"id":"bye"}')
    let out = { id: h.id }
    return out.id
  }`)
  is(f(0), 'hi')
  is(f(1), 'bye')
})

test('Regression: dynamic key write updates existing fixed-shape object slot', () => {
  const { dot, dyn, noFold } = run(`
    export let dot = (k) => {
      let o = { x: 1 }
      o[k] = 2
      return o.x
    }
    export let dyn = (k) => {
      let o = { x: 1 }
      o.x = 2
      o[k] = 3
      return o[k]
    }
    export let noFold = () => {
      let o = { k: 7, x: 9 }
      let k = "x"
      o[k] = 11
      return o.x + o.k
    }
  `)
  is(dot('x'), 2)
  is(dyn('x'), 3)
  is(noFold(), 18)
})

test('Regression: numeric runtime key write on fixed-shape object preserves schema slots (no OOB)', () => {
  // `o[i] = v` with a runtime numeric index on a schema object once emitted a raw
  // array-style `f64.store(ptrOffset(o) + i*8)` — corrupting schema slots at small i and
  // trapping (memory access out of bounds) at large i. It now routes to __dyn_set (the
  // per-OBJECT propsPtr sidecar), mirroring `o.prop = v`. This is the exact fault that
  // broke the self-compile when the dispatch table gained integer keys; runs under test:wasm.
  const { slot, loop, big, compound } = run(`
    export let slot = (i) => { let o = { x: 1 }; o[i] = 99; return o.x }
    export let loop = () => { let o = { x: 1, y: 2 }; for (let i = 0; i < 3; i++) o[i] = 9; return o.x * 10 + o.y }
    export let big = (i) => { let o = { x: 1 }; o[i] = 99; return o.x }
    export let compound = (i) => { let o = { x: 5 }; o[i] += 1; return o.x }
  `)
  is(slot(0), 1)     // i=0 overlaps slot-0 position — must not corrupt o.x
  is(slot(1), 1)     // adjacent heap — must not corrupt
  is(loop(), 12)     // x=1, y=2 unchanged; no trap across iterations
  is(big(8000), 1)   // large i — must not trap (out of bounds)
  is(compound(0), 5) // undefined+1=NaN to sidecar; slot 0 (o.x) untouched
})

// Root A′: `o[i]=v` (numeric/dynamic key) on an UNTYPED empty-object binding (`let o =
// {}` — null-typed, OBJECT only at runtime). It now routes an OBJECT/HASH receiver to
// __dyn_set (propsPtr sidecar, string key). The numeric-keyed READ stays array/typed by
// design (returns undefined — see test/perf "skips __is_str_key dispatch"), but the
// WRITE must never trap or corrupt. Runs under test:wasm. Gated on `rep.notString` so
// typed-array params keep the lean store.
test("Regression: o[i]=v on an untyped empty-object binding is OOB-safe (Root A′)", () => {
  const { big, loop, sibling } = run(`
    export let big = () => { let o = {}; o[5000] = 42; return 1 }
    export let loop = () => { let o = {}; for (let i = 0; i < 32; i++) o[i] = i * 2; return 1 }
    export let sibling = () => { let a = 7; let o = {}; o[3] = 99; return a }
  `)
  is(big(), 1)      // large index — must not trap (was: memory access out of bounds)
  is(loop(), 1)     // repeated dynamic writes — must not trap
  is(sibling(), 7)  // a small-index write must not corrupt an adjacent binding
})

// Root B: a STRING runtime-key write `o[k]=v` whose key matches a schema field
// must mirror the value into the fixed schema slot (buildObjectSchemaSetArm in
// $__dyn_set), or a later static `o.x` read returns the stale slot. Runs under
// test:wasm — single-function modules so no other fn incidentally raises
// anyDynKey.
test('Regression: o[k]=v where k is a schema field name — static o.x sees the written value', () => {
  const { f } = run(`export let f = (k) => { let o = { x: 1 }; o[k] = 9; return o.x }`)
  is(f('x'), 9)
})

test('Regression: o[k]=v schema-field write — static read after multiple keys', () => {
  const { f } = run(`export let f = (k) => { let o = { x: 1, y: 2 }; o[k] = 99; return o.x * 1000 + o.y }`)
  is(f('x'), 99002) // o.x=99, o.y=2
  is(f('y'), 1099)  // o.x=1,  o.y=99
})

test('Regression: literal numeric string array assignment updates element storage', () => {
  const { f } = run(`export let f = () => {
    let a = [1]
    a["0"] = 2
    return a[0]
  }`)
  is(f(), 2)
})

// Mutation through __dyn_set stores into the per-OBJECT propsPtr sidecar; like
// object literals, runtime-added keys are not enumerated by Object.keys.
// Iteration order follows JSON insertion order (the schema preserves it).
test('Object.keys: returns schema names for JSON.parse OBJECT', () => {
  const { f } = run(`export let f = () => Object.keys(JSON.parse('{"a":1,"b":2,"c":3}')).length`)
  is(f(), 3)
})

test('Object.keys: empty JSON.parse returns empty array', () => {
  const { f } = run(`export let f = () => Object.keys(JSON.parse('{}')).length`)
  is(f(), 0)
})

test('Object.keys: JSON.parse OBJECT key set matches input', () => {
  const { f } = run(`export let f = () => {
    let o = JSON.parse('{"a":1,"b":2,"c":3}')
    let k = Object.keys(o)
    return (k.indexOf("a") >= 0) + (k.indexOf("b") >= 0) + (k.indexOf("c") >= 0)
  }`)
  is(f(), 3)
})

test('Object.keys: JSON.parse OBJECT does not return absent keys', () => {
  const { f } = run(`export let f = () => Object.keys(JSON.parse('{"a":1}')).indexOf("zzz")`)
  is(f(), -1)
})

// Mutation via __dyn_set writes into the OBJECT's propsPtr sidecar — and
// enumeration MERGES it (JS semantics: added keys are enumerable). This pinned
// length 1 while jz dropped dyn-added keys from the schema view; the
// literalWriteKeys deopt (program-facts.js) + runtime sidecar/global merge now
// match JS exactly (`let o = {a:1}; o.b = 2; Object.keys(o).length === 2`).
test('Object.keys: JSON.parse OBJECT mutation grows the enumeration (JS-exact)', () => {
  const { f } = run(`export let f = () => {
    let o = JSON.parse('{"a":1}')
    o.b = 2
    o.c = 3
    return Object.keys(o).length
  }`)
  is(f(), 3)
})

test('Object.keys: nested JSON.parse OBJECT', () => {
  const { f } = run(`export let f = () => Object.keys(JSON.parse('{"x":{"a":1,"b":2,"c":3,"d":4}}').x).length`)
  is(f(), 4)
})

test('Object.keys: existing OBJECT-literal path still works', () => {
  const { f } = run(`export let f = () => {
    let o = {x: 1, y: 2, z: 3}
    return Object.keys(o).length
  }`)
  is(f(), 3)
})

test('Object.getOwnPropertyNames: returns object literal property names', () => {
  const { f } = run(`export let f = () => {
    let o = {x: 1, y: 2, z: 3}
    let names = Object.getOwnPropertyNames(o)
    return names.indexOf("x") + names.indexOf("y") + names.indexOf("z")
  }`)
  is(f(), 3)
})
// A trailing comma in an object literal ends its last property and adds none: a
// phantom entry behind it gave the literal an extra "literal 0" slot, and any
// downstream destructure or read by position resolved against the wrong layout.
test('Regression: object literal trailing comma after shorthand', () => {
  is(run(`export let f = () => {
    let a = 10, b = 20
    let o = { a, b, }
    return o.a + o.b
  }`).f(), 30)
})

test('Regression: object literal trailing comma feeding cross-fn destruct', () => {
  is(run(`
    let g = ({ method, input }) => method && input ? 1 : 0
    export let f = () => {
      let m = { name: "x" }
      let input = { y: 1 }
      return g({
        method: m,
        input,
      })
    }
  `).f(), 1)
})

// ECMA-262 keeps one property per name; a repeated key overwrites the earlier
// initializer. jz folds the duplicates into a single schema slot holding the last
// value — never two slots, never the first write.
test('Regression: duplicate object-literal keys — last write wins, single slot', () => {
  is(run(`export let f = () => ({a: 1, a: 2}).a`).f(), 2)
  is(run(`export let f = () => ({a: 1, b: 2, a: 3}).a`).f(), 3)
  is(run(`export let f = () => ({a: 1, b: 2, a: 3}).b`).f(), 2)
  is(run(`export let f = () => { let o = { x: 1, x: 2, x: 3 }; return o.x }`).f(), 3)
  is(run(`export let f = () => Object.keys({a: 1, a: 2}).length`).f(), 1)
})

// `.prop` on an anonymous object literal must read its declared slot.
test('Regression: .prop on anonymous object literals', () => {
  cases([
    ['resolves slot', '() => ({b: 1}).b', 1],
    ['multi-prop (b)', '() => ({a: 10, b: 20, c: 30}).b', 20],
    ['multi-prop (c)', '() => ({a: 10, b: 20, c: 30}).c', 30],
    // Chained `.prop.prop` over nested literals — outer `.a` returns the inner
    // OBJECT pointer, and the outer `.b` slot read needs the inner literal's
    // schema.
    ['chained on nested literals', '() => ({a: {b: 7}}).a.b', 7],
    ['deeply nested literals', '() => ({x: {y: {z: 42}}}).x.y.z', 42],
  ])
})

test('Regression: anonymous fixed-shape object literals do not allocate dynamic shadows', () => {
  // A literal stores its slots and nothing else at every tier; the O2 gate
  // is the claim's historical scope, kept as it was recorded.
  if (belowOpt(2)) return
  const wat = compile(`export let f = (items) => {
    let output = []
    for (let i = 0; i < items.length; i = i + 1) {
      let item = items[i]
      output.push({ id: item.id, quantity: item.quantity })
    }
    return output.length
  }`, { jzify: true, wat: true })

  ok(!/call \$__dyn_set/.test(wat), 'anonymous fixed-shape literals should not allocate sidecar hashes')
})

// A schema field lives in its slot only; the sidecar holds the keys outside
// the schema (module/collection.js buildObjectSchemaSetArm). Object.keys /
// values / entries / JSON.stringify enumerate the schema then the sidecar,
// each key once: these pins held the dedup of the former construction-time
// mirror (every literal of a dyn-reached schema copied its fields into the
// sidecar) and now hold the enumeration's two sources. (Heap-path literals:
// literals whose values are all constants take the static-segment path.)
test('Regression: shadow-mirrored schema keys not duplicated by JSON.stringify', () => {
  const { f } = run(`export let f = (t, k, v) => {
    let probe = t[k]              // forces anyDynKey
    let x = v + 1, y = v + 2      // var values → heap-path literal
    return JSON.stringify({a: x, b: y})
  }`)
  is(f({x: 9}, 'x', 10), '{"a":11,"b":12}')
})

test('Regression: shadow-mirrored schema keys not duplicated by Object.keys (bound var with dyn write)', () => {
  // Bound-var with `o[k] = v`: the off-schema 'c' lands in the sidecar.
  // Schema-only enumeration would drop 'c'; the union is a, b, c.
  const { f } = run(`export let f = (t, k, v) => {
    let probe = t[k]
    let x = v + 1, y = v + 2
    let o = {a: x, b: y}
    o[k] = 99
    return Object.keys(o).length
  }`)
  is(f({x: 9}, 'c', 10), 3)
})

test('Regression: shadow-mirrored schema keys not duplicated by Object.values', () => {
  const { f } = run(`export let f = (t, k, v) => {
    let probe = t[k]
    let x = v + 1, y = v + 2
    return Object.values({a: x, b: y}).length
  }`)
  is(f({x: 9}, 'x', 10), 2)
})

test('Regression: shadow-mirrored schema keys not duplicated by Object.entries', () => {
  const { f } = run(`export let f = (t, k, v) => {
    let probe = t[k]
    let x = v + 1, y = v + 2
    return Object.entries({a: x, b: y}).length
  }`)
  is(f({x: 9}, 'x', 10), 2)
})

// Mixed: schema keys + a runtime-added off-schema key. Schema-shadowed
// entries on propsPtr must be skipped during enumeration; the off-schema
// entry must still appear exactly once.
test('Regression: shadow + off-schema dyn key — exact JSON enumeration', () => {
  const { f } = run(`export let f = (t, k, v) => {
    let probe = t[k]
    let x = v + 1, y = v + 2
    let o = {a: x, b: y}
    o[k] = 99
    return JSON.stringify(o)
  }`)
  is(f({x: 9}, 'c', 10), '{"a":11,"b":12,"c":99}')
})

// __dyn_get_t's OBJECT-schema arm is gated on `ctx.schema.list.length > 0`.
test('Regression: cross-call OBJECT literal — `.prop` resolves via runtime schemaId', () => {
  const { f } = run(`
    let go = (o) => o.b
    export let f = () => go({a: 1, b: 2})
  `)
  is(f(), 2)
})

test('Regression: cross-call nested OBJECT literal — chained .prop resolves at runtime', () => {
  const { f } = run(`
    let go = (o) => o.a.b
    export let f = () => go({a: {b: 7}})
  `)
  is(f(), 7)
})

test('Regression: destructured-param OBJECT literal — inner .prop resolves', () => {
  const { f } = run(`
    let go = ({a}) => a.b
    export let f = () => go({a: {b: 11}})
  `)
  is(f(), 11)
})

test('Regression: through-fn nested with multiple props', () => {
  // Models the function-core pattern: `({methods, input}) => input.cart.x`.
  const { f } = run(`
    let go = ({a, b}) => a.x + b.y.z
    export let f = () => go({a: {x: 10}, b: {y: {z: 20}}})
  `)
  is(f(), 30)
})

// Object.keys on a receiver whose static type is unknown (param sourced from
// JSON.parse(runtimeStr), destructured from an untyped chain, returned by a
// polymorphic helper, etc.).
test('Object.keys: runtime dispatch — untyped param holding HASH', () => {
  const { f } = run(`
    let inner = (h) => Object.keys(h).length
    export let f = (s) => inner(JSON.parse(s))
  `)
  is(f('{"a":1,"b":2,"c":3,"d":4}'), 4)
})

test('Object.keys: runtime dispatch — picks first key from HASH', () => {
  const { f } = run(`
    let pickFirst = (h) => Object.keys(h)[0]
    export let f = (s) => pickFirst(JSON.parse(s))
  `)
  const r = f('{"only":"value"}')
  is(r, 'only')
})

test('Object.keys: runtime dispatch — empty HASH', () => {
  const { f } = run(`
    let inner = (h) => Object.keys(h).length
    export let f = (s) => inner(JSON.parse(s))
  `)
  is(f('{}'), 0)
})

test('Object.keys: runtime dispatch — destructured-from-untyped chain', () => {
  // Param flows through destructuring on a chain whose root is
  // JSON.parse(runtimeStr), so `m` arrives shapeless even though it holds a
  // HASH at runtime.
  const { f } = run(`
    let countKeys = ({m}) => Object.keys(m.values).length
    export let f = (s) => countKeys(JSON.parse(s))
  `)
  is(f('{"m":{"values":{"a":1,"b":2,"c":3}}}'), 3)
})

test('Object.keys: runtime dispatch — non-HASH receiver returns empty', () => {
  // The empty-array fallback covers everything that isn't HASH at runtime
  // (number, nullish, primitives) without crashing.
  const { f } = run(`
    let inner = (h) => Object.keys(h).length
    export let f = (n) => inner(n + 0)
  `)
  is(f(42), 0)
})

test('Object.values: runtime dispatch — untyped param holding HASH', () => {
  const { f } = run(`
    let values = (h) => Object.values(h)
    export let f = (s) => {
      let v = values(JSON.parse(s))
      return v.indexOf("a") >= 0 && v.indexOf("b") >= 0 ? v.length : 0
    }
  `)
  is(f('{"first":"a","second":"b"}'), 2)
})

test('Object.values: runtime dispatch — untyped param holding OBJECT', () => {
  const { f } = run(`
    let sumValues = (o) => {
      let v = Object.values(o)
      return v[0] + v[1] + v[2]
    }
    export let f = () => sumValues({a: 1, b: 2, c: 3})
  `)
  is(f(), 6)
})

test('Object.values: runtime dispatch — empty HASH', () => {
  const { f } = run(`
    let inner = (h) => Object.values(h).length
    export let f = (s) => inner(JSON.parse(s))
  `)
  is(f('{}'), 0)
})

test('Object.values: runtime dispatch — non-object receiver returns empty', () => {
  const { f } = run(`
    let inner = (h) => Object.values(h).length
    export let f = (n) => inner(n + 0)
  `)
  is(f(42), 0)
})

test('Object.entries: runtime dispatch — untyped param holding HASH', () => {
  const { f } = run(`
    let entries = (h) => Object.entries(h)
    export let f = (s) => {
      let e = entries(JSON.parse(s))
      return e.length == 1 && e[0][0] == "only" && e[0][1] == 7 ? 1 : 0
    }
  `)
  is(f('{"only":7}'), 1)
})

test('Object.entries: runtime dispatch — untyped param holding OBJECT', () => {
  const { f } = run(`
    let sumEntries = (o) => {
      let e = Object.entries(o)
      return e.length == 2 && e[0][0] == "a" && e[0][1] == 1 && e[1][0] == "b" && e[1][1] == 2 ? 1 : 0
    }
    export let f = () => sumEntries({a: 1, b: 2})
  `)
  is(f(), 1)
})

test('Object.entries: runtime dispatch — non-object receiver returns empty', () => {
  const { f } = run(`
    let inner = (h) => Object.entries(h).length
    export let f = (n) => inner(n + 0)
  `)
  is(f(42), 0)
})

// `propertyIsEnumerable` (ECMA-262 20.1.3.4): an own key that a listing gives, called on the object or lent by its
// prototype, by a name that holds it (as object-assign has it) or off a literal, on every kind of receiver.
test('propertyIsEnumerable: own keys a listing gives, whoever lends the method', () => {
  const src = `const lent = Object.prototype.propertyIsEnumerable, proto = Object.prototype, held = proto.propertyIsEnumerable, off = {}.propertyIsEnumerable
    class A { #p = 1; constructor() { this.x = 1 } get y() { return this.#p } m() { return 1 } }
    const ask = (o, k) => o.propertyIsEnumerable(k)
    const say = (l) => l.map((b) => b ? 1 : 0).join('')
    export let f = (k) => {
      const o = { q: 1, 5: 2, get g() { return 3 }, u: undefined }, s = Symbol('t'), e = new Error('x'), h = (a) => a, xs = [1, 2], a = new A, u8 = new Uint8Array(3)
      o[k + 'z'] = 1; o[s] = 2; e.code = 1; h.x = 1
      const gone = { a: 1, b: 2 }; delete gone[k === 'q' ? 'a' : 'b']
      return [
        say([o.propertyIsEnumerable('q'), o.propertyIsEnumerable(k), o.propertyIsEnumerable(k + 'z'), o.propertyIsEnumerable('no'), o.propertyIsEnumerable(5), o.propertyIsEnumerable('5'), o.propertyIsEnumerable('g'), o.propertyIsEnumerable('u'), o.propertyIsEnumerable(s), o.propertyIsEnumerable(Symbol('t')), o.propertyIsEnumerable('toString'), o.propertyIsEnumerable()]),
        say([Object.prototype.propertyIsEnumerable.call(o, k), lent.call(o, k), held.call(xs, 0), held.call(xs, 'length'), off.call(o, 'no'), {}.propertyIsEnumerable.call(o, 'q')]),
        say([e.propertyIsEnumerable('message'), e.propertyIsEnumerable('code'), h.propertyIsEnumerable('x'), h.propertyIsEnumerable('name'), h.propertyIsEnumerable('length'), xs.propertyIsEnumerable(1), xs.propertyIsEnumerable(2), a.propertyIsEnumerable('x'), a.propertyIsEnumerable('y'), a.propertyIsEnumerable('m'), a.propertyIsEnumerable('#p'), u8.propertyIsEnumerable(1), u8.propertyIsEnumerable('length'), 'abc'.propertyIsEnumerable(1), 'abc'.propertyIsEnumerable('length')]),
        say([ask(o, 'q'), ask(xs, 'length'), ask(5, 'a'), ask('ab', 0), ask(new Map, 'size'), ask(h, 'x'), ask(h, 'name'), ask(gone, 'a'), ask(gone, 'b')]),
      ].join() }
    export let own = () => { const o = { propertyIsEnumerable(k) { return k + 1 } }; return o.propertyIsEnumerable(6) }
    export let none = (o) => { try { return ask(o === 1 ? null : { a: 1 }, 'a') ? 'has' : 'no' } catch (e) { return e instanceof TypeError ? 'TypeError' : 'another' } }`
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
    const e = jz(src, { optimize }).exports, js = oracle(src)
    is([e.f('q'), e.f('w'), e.own(), e.none(1), e.none(2)], [js.f('q'), js.f('w'), js.own(), js.none(1), js.none(2)], `at ${optimize}`)
  }
})

// hasOwnProperty: literal and known-schema fold + runtime dispatch.

test('hasOwnProperty: direct results keep boolean identity and own overrides', () => {
  const sources = [
    `const o={a:undefined}; export let f=k=>o.hasOwnProperty(k)`,
    `export let f=k=>({a:undefined}).hasOwnProperty(k)`,
    `const o={a:1}; const has=k=>o.hasOwnProperty(k); export let f=k=>has(k)`,
    `const o={hasOwnProperty:k=>7}; export let f=k=>o.hasOwnProperty(k)`,
    `const o={get hasOwnProperty(){return k=>7}}; export let f=k=>o.hasOwnProperty(k)`,
    `const o={a:1}; o['hasOwnProperty']=k=>7; export let f=k=>o.hasOwnProperty(k)`,
    `export let f=k=>{const o=k==='a'?{hasOwnProperty:()=>7}:k==='getter'?{x:1,get hasOwnProperty(){return ()=>false}}:{missing:1};return o.hasOwnProperty(k)}`,
    `export let f=k=>{let calls=0;const o={hasOwnProperty:3};try{o.hasOwnProperty(calls++)}catch(e){return [calls,e.name]}}`,
    `export let f=k=>{let events=0;const methods={m(n){events=events*10+3;return this.x+n}};let o={x:3,get hasOwnProperty(){events=events*10+1;return methods.m}};const next={x:10};const value=o.hasOwnProperty((events=events*10+2,o=next,2));return [value,events,o.x]}`,
  ]
  for (const source of sources) for (const optimize of levels(0, 2, 3)) {
    const got = jz(source, { optimize }).exports, want = oracle(source)
    for (const key of ['a', 'missing', 'getter']) is(got.f(key), want.f(key), `${key} at ${optimize}: ${source}`)
  }
})

test('own methods: computed deletion restores inherited dispatch', () => {
  for (const name of ['hasOwnProperty', 'toString', 'valueOf']) for (const prop of [`${name}:()=>7`, `get ${name}(){return ()=>7}`, `${name}:undefined`]) {
    const source = `export function f(k){const o={a:1,${prop}};delete o[k];try{const v=o.${name}('a');return v===o?'receiver':v}catch(e){return e.name}}`
    const expected = oracle(source)
    for (const optimize of levels(0, 2, 3)) {
      const got = jz(source, { optimize }).exports
      for (const key of [name, 'missing', 'a']) is(got.f(key), expected.f(key), `${prop}, delete ${key}, O${optimize}`)
    }
  }
})

test('inherited object methods keep ignored argument effects and receiver identity', () => {
  for (const body of [
    `let calls=0;const o={valueOf(){calls++;return 7}};const v=o.toString(calls++);return [v,calls]`,
    `let calls=0;const o={valueOf(){calls++;return 7}};const v=o.toString();return [v,calls]`,
    `let calls=0;const o={toString(){calls++;return 'text'}};const v=o.valueOf(calls++);return [v===o,calls]`,
    `let o={a:1};const first=o;const value=o.valueOf(o={b:2});return [value===first,o.b]`,
  ]) {
    const source = `export function f(){${body}}`, expected = oracle(source).f()
    for (const optimize of levels(0, 2, 3)) is(jz(source, { optimize }).exports.f(), expected, `O${optimize}: ${body}`)
  }
})

test('method receivers: nullish rejection precedes ignored arguments', () => {
  for (const name of ['toString', 'valueOf']) for (const args of ['', 'events++']) {
    const source = `export function f(k){let events=0;const o=k?null:{a:1};try{o.${name}(${args});return events}catch(e){return [e.name,events]}}`
    const expected = oracle(source)
    for (const optimize of levels(0, 2, 3)) {
      const got = jz(source, { optimize }).exports
      for (const missing of [false, true]) is(got.f(missing), expected.f(missing), `${name}(${args}), missing=${missing}, O${optimize}`)
    }
  }
})

test('hasOwnProperty: an array code outside has been handed, beside an object and an array with a member of the name', () => {
  // (with JZ_DEBUG_INVARIANTS the summary's walks and its readers must agree on the call's kind)
  for (const m of ['hasOwnProperty', 'propertyIsEnumerable']) {
    const src = `const hit = (o, h) => h(o)
      export let handed = (g) => { const x = [1, 2]; if (g) hit(x, g); return typeof x.${m}(1) + x.${m}(1) + x.${m}(7) }
      export let beside = (g) => { const x = [1, 2], o = { ${m}(k) { return 'own' + k } }; if (g) hit(x, g); return x.${m}(1) + o.${m}(1) }`
    const stored = `const put = (o) => { o.${m} = () => 'own' }; export let f = () => { const x = [1, 2]; put(x); return x.${m}(1) + String([3].${m}(0)) }`
    for (const optimize of levels(0, 2, 3)) {
      const got = jz(src, { optimize }).exports, want = oracle(src)
      for (const name of ['handed', 'beside']) is(got[name](0), want[name](0), `${m} ${name} at ${optimize}`)
      is(jz(stored, { optimize }).exports.f(), oracle(stored).f(), `${m} stored at ${optimize}`)
    }
  }
})

test('hasOwnProperty: present key on fixed-shape OBJECT folds to true', () => {
  const { f } = run(`export let f = () => {
    const x = {a: 1, b: 2}
    return x.hasOwnProperty('a') ? 1 : 0
  }`)
  is(f(), 1)
})

test('hasOwnProperty: absent key on fixed-shape OBJECT folds to false', () => {
  const { f } = run(`export let f = () => {
    const x = {a: 1, b: 2}
    return x.hasOwnProperty('z') ? 1 : 0
  }`)
  is(f(), 0)
})

test('hasOwnProperty: empty object — no inherited toString', () => {
  const { f } = run(`export let f = () => ({}).hasOwnProperty('toString') ? 1 : 0`)
  is(f(), 0)
})

test('hasOwnProperty: presence not value — undefined-valued slot is true', () => {
  const { f } = run(`export let f = () => ({a: undefined}).hasOwnProperty('a') ? 1 : 0`)
  is(f(), 1)
})

test('hasOwnProperty: HASH receiver via JSON.parse', () => {
  const { f } = run(`export let f = (s, k) => JSON.parse(s).hasOwnProperty(k) ? 1 : 0`)
  is(f('{"a":1,"b":2}', 'a'), 1)
  is(f('{"a":1,"b":2}', 'z'), 0)
})

test('hasOwnProperty: Array numeric index', () => {
  const { f } = run(`export let f = () => {
    const a = [10, 20, 30]
    return a.hasOwnProperty(0) ? 1 : 0
  }`)
  is(f(), 1)
})

test('hasOwnProperty: Array out-of-range index', () => {
  const { f } = run(`export let f = () => {
    const a = [10, 20, 30]
    return a.hasOwnProperty(99) ? 1 : 0
  }`)
  is(f(), 0)
})

test('hasOwnProperty: closure receiver — no own caller property', () => {
  // test262 S13.2_A7_T1 shape: invoking on a function should produce false
  // (jz functions carry no own enumerable properties).
  const { f } = run(`export let f = () => (() => 1).hasOwnProperty('caller') ? 1 : 0`)
  is(f(), 0)
})

test('hasOwnProperty: dynamic key on known-schema OBJECT', () => {
  const { f } = run(`
    export let f = (k) => {
      const x = {a: 1, b: 2}
      return x.hasOwnProperty(k) ? 1 : 0
    }
  `)
  is(f('a'), 1)
  is(f('z'), 0)
})

test('Object.hasOwn: dynamic key on known-schema OBJECT', () => {
  const { f } = run(`
    export let f = (k) => {
      const x = {a: 1, b: 2}
      return Object.hasOwn(x, k) ? 1 : 0
    }
  `)
  is(f('a'), 1)
  is(f('z'), 0)
})

test('Object.hasOwn: HASH receiver via JSON.parse', () => {
  const { f } = run(`export let f = (s, k) => Object.hasOwn(JSON.parse(s), k) ? 1 : 0`)
  is(f('{"a":1,"b":2}', 'a'), 1)
  is(f('{"a":1,"b":2}', 'z'), 0)
})

test('Object.hasOwn: Array numeric index', () => {
  const { f } = run(`export let f = () => {
    const a = [10, 20, 30]
    return Object.hasOwn(a, 0) ? 1 : 0
  }`)
  is(f(), 1)
})

test('Object.hasOwn: String numeric index', () => {
  const { f } = run(`export let f = (i) => Object.hasOwn("abc", i) ? 1 : 0`)
  is(f(1), 1)
  is(f(9), 0)
})

test('Object.hasOwn: absent inherited property on empty object', () => {
  const { f } = run(`export let f = () => Object.hasOwn({}, 'toString') ? 1 : 0`)
  is(f(), 0)
})

test('jzify: Object.hasOwnProperty.call canonicalizes to instance hasOwnProperty', () => {
  const { f } = jz(`
    export let f = (k) => {
      const x = {a: 1, b: 2}
      return Object.hasOwnProperty.call(x, k) ? 1 : 0
    }
  `, { jzify: true }).exports
  is(f('a'), 1)
  is(f('z'), 0)
})

test('jzify: Object.prototype.hasOwnProperty.call canonicalizes to instance hasOwnProperty', () => {
  const { f } = jz(`
    export let f = (k) => {
      const x = {a: 1, b: 2}
      return Object.prototype.hasOwnProperty.call(x, k) ? 1 : 0
    }
  `, { jzify: true }).exports
  is(f('a'), 1)
  is(f('z'), 0)
})

// An object built by stores is the literal of what they store (jzify/bundler.js builtLiterals):
// `const p = {}; p.x = a; p.y = b` is `const p = { x: a, y: b }`, the stores that follow the
// declaration at once, each under a name of its own and of a value that does not mention the
// object. An empty literal is otherwise a dictionary, and a record built so probed a hash table
// at every field. Every program answers as the host does, however far the stores were folded.
const BUILT = [
  ['two stores', `export const f = () => { const p = {}; p.x = 1; p.y = 2; return JSON.stringify(p) + Object.keys(p).join() }`],
  ['a value that reads the object ends the run', `export const f = () => { const q = {}; q.a = 1; q.b = q.a + 1; q.c = 3; return JSON.stringify(q) + Object.keys(q).join() }`],
  ['a store under a computed key further on', `export const f = () => { const d = {}; d.n = 0; const k = 'z' + 1; d[k] = 1; d.m = 2; return JSON.stringify(d) + Object.keys(d).join() }`],
  ['a key stored twice', `export const f = () => { const p = {}; p.x = 1; p.x = 2; p.y = 3; return JSON.stringify(p) }`],
  ['the values in their order', `let seen = ''\nconst note = (s, v) => { seen += s; return v }\nexport const f = () => { seen = ''; const p = {}; p.b = note('b', 1); p.a = note('a', 2); return seen + JSON.stringify(p) }`],
  ['a value that throws', `export const f = () => { let out = 'none'; try { const p = {}; p.x = 1; p.y = (() => { throw new Error('mid') })(); out = JSON.stringify(p) } catch (e) { out = 'caught ' + e.message } return out }`],
  ['a closure of the object as a value', `export const f = () => { const p = {}; p.self = () => p; p.x = 1; return typeof p.self + JSON.stringify(Object.keys(p)) }`],
  ['a store of length', `export const f = () => { const p = {}; p.length = 3; p.x = 1; return JSON.stringify(p) + Object.keys(p).length }`],
  ['a let given another object', `export const f = () => { let p = {}; p.x = 1; p.y = 2; p = { z: 3 }; return JSON.stringify(p) }`],
  ['two declarators', `export const f = () => { const a = {}, b = 2; a.x = b; return JSON.stringify(a) }`],
  ['a key deleted by a computed name', `export const f = () => { const p = {}; p.x = 1; p.y = 2; const k = 'x'; delete p[k]; p.z = 3; return JSON.stringify(p) + ('x' in p) + Object.keys(p).join() }`],
  ['a key a function deletes', `const drop = (o, k) => { delete o[k] }\nexport const f = () => { const p = {}; p.x = 1; p.y = 2; drop(p, 'x'); return JSON.stringify(p) + ('x' in p) + Object.keys(p).join() }`],
  ['keys a function stores', `const put = (o, k, v) => { o[k] = v }\nexport const f = () => { const p = {}; p.x = 1; p.y = 2; put(p, 'k' + 1, 5); put(p, 'x', 9); return JSON.stringify(p) + Object.keys(p).join() }`],
  ['Object.assign into it', `export const f = () => { const p = {}; p.x = 1; p.y = 2; Object.assign(p, { z: 3, x: 7 }); return JSON.stringify(p) + Object.keys(p).join() }`],
  ['spread, entries, in and hasOwnProperty', `export const f = () => { const p = {}; p.x = 1; p.y = 2; const q = { ...p, w: 4 }; const r = Object.entries(p).length + Object.values(q).length; return JSON.stringify(q) + r + ('y' in p) + p.hasOwnProperty('x') }`],
  ['enumerated', `export const f = () => { const p = {}; p.x = 1; p.y = 2; let s = ''; for (const k in p) s += k + p[k]; return s }`],
  ['fields written in a loop', `export const f = () => { const p = {}; p.count = 0; p.items = []; for (let i = 0; i < 3; i++) { p.count++; p.items.push(i * 2) } return JSON.stringify(p) }`],
  ['two shapes through one name', `export const f = () => { const a = {}; a.v = 1; const b = {}; b.v = 2; b.w = 3; const pick = (c) => c ? a : b; return JSON.stringify([pick(true), pick(false)]) + (pick(false).w | 0) }`],
  ['undefined and null values', `export const f = () => { const p = {}; p.x = 1; p.y = undefined; p.z = null; return JSON.stringify(p) + Object.keys(p).length + (p.y === undefined) }`],
  ['a function as a value', `export const f = () => { const p = {}; p.fn = (a) => a * 2; p.n = 21; return p.fn(p.n) }`],
  ['a store under a condition past the run', `export const f = () => { const p = {}; p.x = 1; if (p.x > 0) p.extra = 5; return JSON.stringify(p) + Object.keys(p).join() }`],
  ['a store under a quoted key', `export const f = () => { const p = {}; p['quoted key'] = 1; p.x = 2; return JSON.stringify(p) }`],
  ['a factory', `const mk = (i) => { const o = {}; o.id = i; o.name = 'n' + i; o.tags = []; return o }\nexport const f = () => { const a = mk(1), b = mk(2); a.tags.push('t'); return JSON.stringify([a, b]) }`],
  ['a block of the declaration alone', `export const f = () => { let n = 0; for (let i = 0; i < 3; i++) { const p = {}; p.x = i } { const q = {}; q.y = 2; q.z = 3 } return n + 7 }`],
  ['records in a loop, read and written', `export const f = () => { const ps = []; for (let i = 0; i < 5; i++) { const p = {}; p.x = i * 0.5; p.v = i - 2; ps.push(p) } let s = 0; for (let i = 0; i < ps.length; i++) { const p = ps[i]; p.x += p.v; s += p.x } return s }`],
]
test('jzify: an object built by stores answers as its literal does, as the host does', () => {
  for (const [name, src] of BUILT) {
    const want = oracle(src).f()
    for (const optimize of levels(0, 2, 3, 'size')) is(jz(src, { optimize }).exports.f(), want, `${name} at ${optimize}`)
  }
})

test('jzify: the stores that follow an empty literal at once are its properties, and no others', () => {
  const text = (tree) => JSON.stringify(tree)
  // what the stores become: the tree of the literal as written
  const becomes = (a, b, why) => is(text(canonicalizeObjectIdioms(parse(a))), text(parse(b)), why)
  // what is left alone: the tree itself, no copy
  const stays = (a, why) => { const tree = parse(a); ok(canonicalizeObjectIdioms(tree) === tree, why) }
  becomes(`const p = {}; p.x = a; p.y = b; use(p)`, `const p = { x: a, y: b }; use(p)`, 'two stores are the literal')
  becomes(`let p = {}; p.x = a; use(p)`, `let p = { x: a }; use(p)`, 'a let as a const')
  is(text(canonicalizeObjectIdioms(parse(`const p = {}; p.x = a`))), text([';', parse(`const p = { x: a }`)]), 'a list of the declaration alone stays a list')
  becomes(`for (;;) { const p = {}; p.x = i; ps.push(p) }`, `for (;;) { const p = { x: i }; ps.push(p) }`, 'in a loop\'s body')
  becomes(`const f = () => { const o = {}; o.id = 1; o.tags = []; return o }`, `const f = () => { const o = { id: 1, tags: [] }; return o }`, 'in a function\'s')
  becomes(`const q = {}; q.a = 1; q.b = q.a + 1; q.c = 3`, `const q = { a: 1 }; q.b = q.a + 1; q.c = 3`, 'a value that mentions the object ends the run')
  becomes(`const p = {}; p.x = 1; p.x = 2; p.y = 3`, `const p = { x: 1 }; p.x = 2; p.y = 3`, 'a key stored again ends it')
  becomes(`const p = {}; p.x = 1; p.length = 3; p.y = 2`, `const p = { x: 1 }; p.length = 3; p.y = 2`, 'so does length')
  becomes(`const p = {}; p.x = 1; p.y += 2`, `const p = { x: 1 }; p.y += 2`, 'and a compound store')
  becomes(`const d = {}; d.n = 0; d['m'] = 1`, `const d = { n: 0 }; d['m'] = 1`, 'a quoted key further on is no computed one')
  becomes(`const p = {}; p.x = 1; other[k] = 2; rest[k] += 1`, `const p = { x: 1 }; other[k] = 2; rest[k] += 1`, 'nor is a computed key through another name')
  stays(`const p = {}; p.f = () => p; p.x = 1`, 'a closure of the object is a mention')
  stays(`const p = {}; p.__proto__ = q; p.y = 2`, '__proto__ is no property')
  stays(`const p = {}; p.x += 1`, 'a compound store is none')
  stays(`const p = {}; p['x'] = 1; p.y = 2`, 'nor one under a quoted key')
  stays(`const p = {}; use(p); p.x = 1`, 'nor one past another statement')
  stays(`const d = {}; d.n = 0; d[k] = 1`, 'a store under a computed key further on: a dictionary')
  stays(`const d = {}; d.n = 0; if (c) { d[k] += 1 }`, 'the same in a block, compounded')
  stays(`const d = {}; d.n = 0; const g = () => { d[k]++ }`, 'the same in a closure, stepped')
  stays(`const a = {}, b = 2; a.x = b`, 'two declarators stay')
  stays(`let p; p = {}; p.x = 1`, 'an assignment is no declaration')
  stays(`const p = { a: 1 }; p.x = 1`, 'a literal with a property is not empty')
  stays(`const p = {}; use(p)`, 'nothing built')
})

test('jzify: Object.prototype.toString.call canonicalizes to object tag helper', () => {
  const { objectTag, arrayTag, sameTag } = jz(`
    export let objectTag = (json) => Object.prototype.toString.call(JSON.parse(json)) === "[object Object]" ? 1 : 0
    export let arrayTag = () => Object.prototype.toString.call([1, 2]) === "[object Array]" ? 1 : 0
    export let sameTag = (left, right) => Object.prototype.toString.call(JSON.parse(left)) === Object.prototype.toString.call(JSON.parse(right)) ? 1 : 0
  `, { jzify: true }).exports
  is(objectTag('{"a":1}'), 1)
  is(arrayTag(), 1)
  is(sameTag('{"a":1}', '{"b":2}'), 1)
  is(sameTag('{"a":1}', '[1]'), 0)
})

test('jzify: empty Object constructor guard canonicalizes to Object.keys check', () => {
  const { f } = jz(`
    export let f = (s) => {
      const configuration = JSON.parse(s)
      return configuration.constructor === Object && Object.keys(configuration).length === 0 ? 1 : 0
    }
  `, { jzify: true }).exports
  is(f('{}'), 1)
  is(f('{"a":1}'), 0)
})

test('jzify: map(String) canonicalizes to inline String callback', () => {
  const { f } = jz(`
    export let f = () => [1, 2].map(String).join(",")
  `, { jzify: true }).exports
  is(f(), '1,2')
})

// Regression: compound assignments on array targets crashed with
// "Unknown local $[],b,,0" because readVar() received an array node.
test('Regression: compound assignments on typed-array index targets', () => {
  const { f } = run(`
    export let f = () => {
      const a = new Float64Array(4)
      a[0] = 1.0
      a[1] = 2.0
      a[0] += 10.0
      a[1] -= 1.0
      a[0] *= 2.0
      return a[0] + a[1]
    }
  `)
  is(f(), 23)
})

test('Regression: load CSE keeps compound typed-array targets as stores', () => {
  const { f } = run(`
    let a, b, n = 1
    export let f = () => {
      a = new Float64Array(4)
      b = new Float64Array(4)
      a[1] = 1
      b[1] = 10
      step()
      step()
      return a[1] * 100 + b[1]
    }
    let step = () => {
      let i = 1 * n
      a[i] += (20 - a[i]) / 2
      let s = a
      a = b
      b = s
    }
  `)
  is(f(), 1065)
})

test('Regression: load CSE preserves every compound typed-array assignment target', () => {
  const { f } = run(`
    let i = 1
    export let f = () => {
      let f64 = new Float64Array(4)
      f64[i] = 2
      f64[i] += f64[i] + 3
      f64[i] -= f64[i] - 4
      f64[i] *= f64[i] - 1
      f64[i] /= f64[i] / 6

      let i32 = new Int32Array(4)
      i32[i] = 5
      i32[i] &= i32[i] + 2
      i32[i] |= i32[i] + 8
      i32[i] ^= i32[i] - 3
      let bits = i32[i]
      i32[2] = 0
      i32[2] ||= i32[2] + 4
      i32[2] &&= i32[2] + 6

      return f64[i] * 100 + bits + i32[2]
    }
  `)
  is(f(), 617)
})

test('Regression: bitwise compound assignments on typed-array index targets', () => {
  const { f } = run(`
    export let f = () => {
      const a = new Int32Array(4)
      a[0] = 5
      a[0] &= 3
      a[0] |= 8
      return a[0]
    }
  `)
  is(f(), 9)
})

// Object.create — schema-typed proto copy + array proto clone + null proto.
// Originally hit "Unknown stdlib 'array'" because the emitter pulled the array
// module without the proto inclusion list.
test('Object.create(null) compiles', () => {
  const { f } = run(`export let f = () => { let o = Object.create(null); return 42 }`)
  is(f(), 42)
})

test('Object.create with schema-typed proto copies properties', () => {
  const { f } = run(`export let f = () => {
    let proto = { x: 1, y: 2 }
    let o = Object.create(proto)
    return o.x + o.y
  }`)
  is(f(), 3)
})

test('Object.create with array proto clones data', () => {
  // watr pattern: ctx.local = Object.create(param)
  const { f } = run(`export let f = () => {
    let arr = [10, 20, 30]
    let copy = Object.create(arr)
    return copy[0] + copy[1] + copy[2]
  }`)
  is(f(), 60)
})

test('Object.create defines the properties given beside the prototype', () => {
  const src = `const d = { b: { value: 2, enumerable: true } }, mk = (p, m) => Object.create(p, m)
const o = mk({ a: 1 }, d), n = Object.create(null, { c: { value: 3, enumerable: true } }), u = Object.create({ a: 1 }, undefined)
export let f = () => [o.a, o.b, Object.keys(o).join(), n.c, Object.keys(n).join(), u.a].join('|')`
  is(run(src).f(), oracle(src).f())
  throws(() => jz(src, { _open: false }), /`Object.create\(proto, properties\)` is not supported/)
})

// IIFE property access — `(function(){}).hasOwnProperty('caller')` used to
// crash with "table index is out of bounds" because __dyn_get_expr_t returned
// NULL_NAN for missing properties and call_indirect blindly used it as a table
// index. (test262 S13.2_A7_T1/T2)

test('IIFE property access — .hasOwnProperty("caller") does not crash', () => {
  const exports = run(`export let _run = () => { (function(){}).hasOwnProperty('caller'); return 1 }`, { jzify: true })
  is(exports._run(), 1)
})

test('IIFE property access — .hasOwnProperty("arguments") does not crash', () => {
  const exports = run(`export let _run = () => { (function(){}).hasOwnProperty('arguments'); return 1 }`, { jzify: true })
  is(exports._run(), 1)
})

test('semicolon before leading-paren IIFE after object initializer', () => {
  const exports = run(`let state = 0
    const table = {};
    (function populate(value) { state = value })(7)
    export let _run = () => state`, { jzify: true })
  is(exports._run(), 7)
})

test('jzify: object method shorthand captures receiver as this', () => {
  const exports = run(`export let _run = () => {
    const box = {
      value: 7,
      inc(n) { this.value = this.value + n; return this.value }
    }
    return box.inc(5) + box.value
  }`, { jzify: true })
  is(exports._run(), 24)
})

test('jzify: object method can call sibling method through this', () => {
  const exports = run(`export let _run = () => {
    const calc = {
      value: 3,
      add(n) { this.value = this.value + n; return this },
      double() { return this.add(this.value).value }
    }
    return calc.double()
  }`, { jzify: true })
  is(exports._run(), 6)
})

test('jzify: object arrow property keeps lexical this unsupported', () => {
  let msg = ''
  try {
    compile(`export let _run = () => {
      const box = { value: 1, read: () => this.value }
      return box.read()
    }`, { jzify: true })
  } catch (e) { msg = e.message }
  ok(msg.includes('`this` not supported'), 'lexical arrow this is not receiver-bound')
})

// A module's own `this` is undefined, in its statements and through its arrows; a function and a
// class bind their own. A script's last line, `(function main(n) { … }).call(this, n)`, is the
// shape (a program of the held-out lane's second set was refused for it). A member of it would
// throw wherever it ran, and stays refused with what to write instead.
test('jzify: a module\'s own this is undefined', () => {
  for (const [name, src] of [
    ['handed to call', `let out = 0;\n(function main(n) { out = n * 2 }).call(this, 21)\nexport let _run = () => out`],
    ['compared', `export let _run = () => (this === undefined ? 1 : 0) + (typeof this === 'undefined' ? 10 : 0) + (this == null ? 100 : 0)`],
    ['a default', `const f = (a = this) => a === undefined ? 1 : 0\nexport let _run = () => f()`],
    ['through two arrows', `const f = () => () => this\nexport let _run = () => f()() === undefined ? 1 : 0`],
    ['an optional member of it', `export let _run = () => this?.x === undefined ? 1 : 0`],
  ]) is(run(src, { jzify: true })._run(), oracle(src)._run(), name)
  for (const src of [`export let _run = () => this.x`, `const k = 'x'\nexport let _run = () => this[k]`, `export let _run = () => this.m()`])
    throws(() => compile(src, { jzify: true }), /`this` not supported/, src.split('\n').pop())
  // a target that is `this` is an early error (test262 expressions/postfix-increment/this.js and its three kin): no value to read
  for (const src of ['this++', 'this--', '++this', '--this', 'this = 1', 'this += 1', 'for (this in {}) ;', 'for (this of []) ;'])
    throws(() => compile(src + '\nexport let _run = () => 1', { jzify: true }), undefined, src)
})

// A function no call hands a receiver runs with none: a declaration every mention of which calls it,
// and a function called where it is written. In a module's strict code its own `this` is undefined
// (ECMA-262 10.2.1.2), through its arrows; a function or an object's method nested in it keeps its
// own. The held-out lane stands a script as the body of such a function (`function __program() { … }`,
// scripts/heldout.mjs), and a script's `(function main(n) { … }).call(this, n)` was refused there.
test('jzify: the this of a function no call hands a receiver is undefined', () => {
  for (const [name, src] of [
    ['a function only called', `function main(n) { return this === undefined ? n : -1 }\nexport let _run = () => main(5)`],
    ['one that calls itself', `function down(n) { return n === 0 ? (this === undefined ? 1 : 0) : down(n - 1) }\nexport let _run = () => down(3)`],
    ['a script stood as a function\'s body', `function __program() { let out = 0; (function main(n) { out = n * 2 }).call(this, 21); return out }\nexport let _run = () => __program() + __program()`],
    ['a function written and called', `export let _run = () => (function () { return this === undefined ? 7 : 0 })()`],
    ['a named one, called outside its parentheses', `export let _run = () => (function f(a) { return this === undefined ? a : 0 })(9)`],
    ['a named one, called inside them', `export let _run = () => (function f(a) { return this === undefined ? a : 0 }(9))`],
    ['a declaration in a function', `export let _run = () => { function inner() { return typeof this } return inner() }`],
    ['an arrow in it reads it', `function outer() { const a = () => this; return a() === undefined ? 1 : 0 }\nexport let _run = () => outer()`],
    ['a method nested in it keeps its own', `function outer() { const o = { v: 4, m() { return this.v } }; return o.m() + (this === undefined ? 10 : 0) }\nexport let _run = () => outer()`],
  ]) is(run(src, { jzify: true })._run(), oracle(src)._run(), name)
  // one some mention hands on, binds a receiver to or constructs takes the receiver its call has, or none
  for (const [name, src] of [
    ['handed on as a value', `function f() { return this === undefined ? 1 : 2 }\nconst g = f\nexport let _run = () => [g(), ({ g }).g()].join()`],
    ['called by call', `function f() { return this === undefined ? 1 : 2 }\nexport let _run = () => [f.call(undefined), f.call({}), f.apply(7, [])].join()`],
    ['constructed too', `function F() { return this === undefined ? 1 : 2 }\nexport let _run = () => { F(); return typeof new F() }`],
    ['exported', `export function f() { return this === undefined ? 1 : 2 }\nexport let _run = () => f()`],
    ['its name another scope\'s too', `function f() { return this === undefined ? 1 : 2 }\nexport let _run = () => { const o = { f: 3 }; return f() + o.f }`],
    ['a member of its this', `function f() { return this.x }\nexport let _run = () => { try { return f() } catch (e) { return e.name + [{ x: 4, f }.f()] } }`],
  ]) is(run(src, { jzify: true })._run(), oracle(src)._run(), name)
})

// A named function called where it is written, the parentheses around the call: `(function f(a) { … }(9))`.
// The parentheses alone were read as a call of what they hold, the call inside them as the function, and the
// function came back uncalled.
test('jzify: a named function called inside its parentheses is called', () => {
  for (const src of [
    `export let _run = () => (function f(a) { return a + 1 }(9))`,
    `export let _run = () => (function f(a) { return a + 1 })(9)`,
    `export let _run = () => (function (a) { return a + 1 }(9))`,
    `export let _run = () => (function fact(n) { return n < 2 ? 1 : n * fact(n - 1) }(5))`,
    `export let _run = () => { const v = (function f() { return 3 }()); return v * 2 }`,
  ]) is(run(src, { jzify: true })._run(), oracle(src)._run(), src.slice(21))
})

// What spells the word and reads no receiver stays as written: a string's text, a key in brackets, a
// regex's, a template's. A method's `'this'` answered the receiver's name ("self0"), and
// `o['this']` read no key.
test('jzify: the word this in a literal, a key or a regex is no receiver', () => {
  for (const [name, src] of [
    ['a string in a method', `class A { m() { return 'this' } }\nexport let _run = () => new A().m()`],
    ['a key', `class A { constructor() { this.o = { this: 5 } } m() { return this.o.this + this.o['this'] } }\nexport let _run = () => new A().m()`],
    ['a template and a regex', `class A { m() { return \`this\${1}this\` + /this/.test('this') } }\nexport let _run = () => new A().m()`],
    // an object's accessor binds its own, and a computed key is read where the object is made
    ['an accessor of an object made in a method', `class A { constructor() { this.k = 5 } m() { const o = { k: 9, get v() { return this.k } }; return o.v + this.k } }\nexport let _run = () => new A().m()`],
    ['a computed key in a method', `class A { constructor() { this.k = 'q' } m() { const o = { [this.k]: 7 }; return o.q } }\nexport let _run = () => new A().m()`],
  ]) is(run(src, { jzify: true })._run(), oracle(src)._run(), name)
})

// A method shorthand is `key: function () {}` (ECMA-262 15.4 MethodDefinition):
// its body is statement-shaped, so `{ m() { f() } }` returns undefined where the
// arrow `m: () => f()` returns f()'s value, and `this` is the receiver whatever
// the body's first statement is. The parser used to spell both as the same
// arrow, so a one-statement body that was not a return, an `if` or a loop read
// as the arrow (`this.x = 5` failed "this not supported", `f()` returned f's
// value).
test('jzify: object methods with an expression-statement body are methods, not arrows', () => {
  const exports = run(`const f = () => 4
    export let assign = () => { const o = { x: 0, m() { this.x = 5 } }; o.m(); return o.x }
    export let noReturn = () => { const o = { m() { f() } }; return o.m() === undefined }
    export let arrowValue = () => { const o = { m: () => f() }; return o.m() }
    export let fnValue = () => { const o = { x: 3, m: function () { return this.x } }; return o.m() }
    export let fnNoReturn = () => { const o = { m: function () { f() } }; return o.m() === undefined }`, { jzify: true })
  is(exports.assign(), 5); ok(exports.noReturn()); is(exports.arrowValue(), 4); is(exports.fnValue(), 3); ok(exports.fnNoReturn())
})

// A parameter default is an expression of the function's scope (ECMA-262
// 10.2.10 FunctionDeclarationInstantiation evaluates it in the function's
// environment): the forms jzify lowers in a body lower in a default too. They
// used to reach the emitter untransformed, so a method shorthand or a
// `function` expression in a default failed "function not supported".
test('jzify: parameter defaults lower like body expressions', () => {
  const exports = run(`function render(o = { toString() { return 'default' } }) { return String(o) }
    function* gen(a = { k() { return 4 } }) { yield a.k() }
    export let decl = () => render()
    export let arrowFn = (a = function () { return 1 }) => a()
    export let objPat = ({ m = { k() { return 2 } } } = {}) => m.k()
    export let arrPat = ([x = { k() { return 3 } }] = []) => x.k()
    export let generator = () => [...gen()][0]
    export let named = () => (function f(n = { v() { return 5 } }) { return n.v() })()
    export let receiver = (o = { x: 6, m() { return this.x } }) => o.m()`, { jzify: true })
  is(exports.decl(), 'default'); is(exports.arrowFn(), 1); is(exports.objPat(), 2); is(exports.arrPat(), 3)
  is(exports.generator(), 4); is(exports.named(), 5); is(exports.receiver(), 6)
})

// Computed property names — static keys map to fixed-shape slots; dynamic
// computed keys lower to dict-side stores; effectful coercion runs and the
// coerced key is the resolved property name. (test262 ObjectLiteral cases)

test('computed property names: static keys map to fixed-shape object slots', () => {
  const exports = run(`export let _run = () => {
    let o = { ['x']: 1, [1 + 1]: 2, [true ? 3 : 4]: 5 }
    if (o.x !== 1) return 0
    if (o[2] !== 2) return 0
    if (o[String(3)] !== 5) return 0
    return 1
  }`, { jzify: true })
  is(exports._run(), 1)
})

test('computed property names: dynamic computed key lowers to dict-side store', () => {
  // `{ [x = "kk"]: 3 }` mutates x to "kk" and stores 3 under that key.
  const exports = run(`export let _run = () => { let x = "a"; let o = { [x = "kk"]: 3 }; return o["kk"] }`, { jzify: true })
  is(exports._run(), 3)
})

test('computed property names: effectful coercion runs and key stores under coerced value', () => {
  // `{ [(x = 1, "k")]: 2 }` — the comma side-effect runs; "k" is the resolved key.
  const exports = run(`export let _run = () => { let x = 0; let o = { [(x = 1, "k")]: 2 }; return x + o["k"] }`, { jzify: true })
  is(exports._run(), 3)
})

// Root cause: a computed key that ISN'T compile-time-foldable (`const k =
// 'b'` folds away before reaching the buggy path, so the bug hides behind
// any const-string key — only a genuinely dynamic key, e.g. a bare exported
// param, exercises it) forces prepare's computed-key desugaring (`{...s,
// [k]: v}` / `{a:1, [k]: v}` → `((t) => (t[k]=v, t))({...})`, the
// `isComputed` handler in src/prepare/index.js) to capture `k` into a
// synthesized ARROW. Spread is NOT the trigger — prepare wraps every
// computed-key literal in the same IIFE regardless — so both forms are
// pinned. Native JS: spread/static then computed-key write (later key wins),
// Object.keys reflects own-property insertion order (ECMA-262
// CreateDataProperty / OrdinaryOwnPropertyKeys).
test('Regression: spread + non-const-foldable computed key resolves the real key, not a phantom index', () => {
  const { probe } = run(`export let probe = (k) => {
    const o = { ...{ a: 1 }, [k]: 2 }
    return Object.keys(o).join(',') + '|' + o.a + ',' + o.b
  }`)
  is(probe('b'), 'a,b|1,2')
})

test('Regression: computed key alone (no spread), non-const-foldable — same closure-capture mis-resolution', () => {
  const { probe } = run(`export let probe = (k) => {
    const o = { a: 1, [k]: 2 }
    return Object.keys(o).join(',')
  }`)
  is(probe('b'), 'a,b')
})

// static object-literal soundness: shared instance vs mutation
// A pure-constant ≥2-prop literal takes the static-data fast path — ONE shared
// instance returned from every evaluation. That used to leak writes between
// "instances" (`mk().n++` visible through the next `mk()`), at every opt level;
// inside the self-compile kernel the same bug pooled propagate's use-count records
// ({gets,sets,tees}) across ALL locals, deleting live stores at kernel-L2.
// writtenProps (program-facts) now disqualifies literals whose prop names are
// ever written; read-only literals keep the static path.

test('static literal: direct mutation does not alias instances', () => {
  const { f } = run(`
    let mk = () => ({ n: 0, m: 0 })
    export let f = () => { let a = mk(); let b = mk(); a.n++; return b.n }`)
  is(f(), 0)
})

test('static literal: mutation through call-expression receiver', () => {
  const { f } = run(`
    let mk = () => ({ n: 0, m: 0 })
    let pick = (x) => x
    export let f = () => { let a = mk(); let b = mk(); pick(a).n++; return b.n }`)
  is(f(), 0)
})

test('static literal: mutation through Map storage (use-count record shape)', () => {
  const { f } = run(`
    let counts = new Map()
    let ensure = (name) => { if (!counts.has(name)) counts.set(name, { gets: 0, sets: 0, tees: 0 }); return counts.get(name) }
    export let f = () => {
      ensure('a').gets++
      ensure('b').sets++
      ensure('a').gets++
      let a = counts.get('a'), b = counts.get('b')
      return a.gets * 100 + a.sets * 10 + b.sets
    }`)
  is(f(), 201)  // a: gets 2 sets 0 · b: sets 1
})

test('static literal: replacing array elements cannot mutate a factory constant', () => {
  const src = `const init = () => {
    const ps = []
    ps.push({x: 1, y: 2})
    ps.push({x: 3, y: 4})
    return ps
  }
  export function f(n, fail) {
    const ps = init(), k = n | 0
    for (let i = 0; i < k; i++) {
      const p = ps[i]
      ps[i] = {x: (p.x + 1) | 0, y: p.y}
    }
    if (fail) throw Error('replace')
    return ps.length * 100 + ps[0].x + ps[1].x
  }`
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const { f } = run(src, { optimize })
    for (const n of [0, 1, 2, 2, 0, 1]) {
      is(f(n, 0), 204 + n, `O${optimize}: ${n} replacements start from fresh fields`)
      throws(() => f(n, 1), /replace/, 'a thrown call cannot change the next factory result')
    }
  }
})

// A key added to one instance is a mutation too: the literal's own names are
// never written, but the summary sees a key stored beside its slots
// (summary/query.js grownSchema), and each evaluation allocates.
test('static literal: a key added to one instance does not show on the next', () => {
  const { f, g } = run(`
    let mk = () => ({ fs: 1, k: 2 })
    export let f = () => { let a = mk(); a.extra = 5; let b = mk(); return [a === b, b.extra, a.extra].join() }
    let seen = (o) => o
    export let g = () => { let a = seen(mk()); a['late'] = 3; return mk().late === undefined }`)
  is(f(), 'false,,5')
  is(g(), true)
})

// A key Object.assign or Object.defineProperty copies in is a store of that
// name: a literal holding it is written, and each evaluation allocates
// (summary assignedProps, merged into writtenProps).
test('static literal: a key a builtin stores into does not show on the next evaluation', () => {
  for (const body of ['let p={x:1,y:5};const before=p.y;Object.assign(p,{y:2});return before',
    'let p={x:1,y:5};const before=p.y;const s={y:2};Object.assign(p,s);return before',
    'let p={x:1};p={x:3};const before=p.y;Object.assign(p,{y:2});return before',
    "let p={x:1,y:5};const before=p.y;Object.defineProperty(p,'y',{value:2});return before"])
    for (const optimize of levels(0, 2, 3)) {
      const { f } = run(`export let f = () => { ${body} }`, { optimize })
      is(String(f()) + String(f()), body.includes('p={x:3}') ? 'undefinedundefined' : '55', `${body} at ${optimize}`)
    }
  const { f } = run(`const mk = () => ({ x: 1, y: 5 })
    export let f = () => { const p = mk(); const before = p.y; Object.assign(p, { y: 2 }); return before }`)
  is(f() + f(), 10)
})

test('static literal: read-only literals keep the shared static instance', () => {
  const { f } = run(`
    let mk = () => ({ x: 7, y: 9 })
    export let f = () => { let a = mk(); let b = mk(); return a.x + b.y }`)
  is(f(), 16)
})

// one layout for a name
// A variable is read by a literal's slots ONLY where every value it may hold
// has that layout. Beside another source (a table's or a Map's element) or a
// literal of another shape, even in dead code, fixed-slot reads against one
// literal's layout would misread the other sources' objects (the `.x` =
// foreign slot-0 class of bug, found via the self-compile kernel where a
// dead-branch literal spoiled the reductions' table entries and killed all
// reduce vectorization in jz.wasm).

test('schema poison: dead-code literal must not fix slots for a table-sourced var', () => {
  const r = run(`
    const TBL = { k: { a: 7, b: 8, c: 9 } }
    export let go = (m) => {
      let e = TBL.k
      if (m === 999) { e = { z: 5, w: 6 } }
      return (e.a | 0) * 100 + ((e.z | 0) % 100)
    }
  `)
  is(r.go(0), 700)   // .a real read; .z undefined → 0 (not slot-0 of {z,w} layout)
})

test('schema poison: decl literal + branch reassign from table reads dynamically', () => {
  const r = run(`
    const TBL = { k: { a: 7, b: 8, c: 9 } }
    export let go = (m) => {
      let e = { x: 1, y: 2 }
      if (m) e = TBL.k
      return (e.a | 0) * 100 + ((e.x | 0) % 100)
    }
  `)
  is(r.go(0), 1)     // literal shape: a undefined, x = 1
  is(r.go(1), 700)   // table shape: a = 7, x undefined
})

test('schema poison: module global reassigned from table reads dynamically', () => {
  const r = run(`
    const TBL = { k: { a: 7, b: 8, c: 9 } }
    let g = { x: 1, y: 2 }
    export let go = (m) => {
      if (m) g = TBL.k
      return (g.a | 0) * 100 + ((g.x | 0) % 100)
    }
  `)
  is(r.go(1), 700)
})

test('schema poison: ternary literals + Map-sourced entries share one variable', () => {
  // The exact vectorizer shape: dead two-literal ternary + live Map.get, then
  // reads of props that exist only on some shapes.
  const r = run(`
    const OPS = {
      i32: { add: { simd: 'i32x4.add', extract: 'lane', laneType: 'i32', constNode: ['i32.const', 0] } },
      f64: { add: { simd: 'f64x2.add', extract: 'lane', laneType: 'f64', constNode: ['f64.const', 0] } },
    }
    const LOOKUP = (() => {
      const m = new Map()
      for (const lt of Object.keys(OPS)) for (const op of Object.keys(OPS[lt])) m.set(lt + '.' + op, OPS[lt][op])
      return m
    })()
    export let go = (mode) => {
      let entry
      if (mode === 1) {
        const w = null
        entry = w ? { simd: 'i8x16.max_u', laneType: 'i8' }
          : { simd: 'i32x4.max_s', laneType: 'i32', minmaxSelect: true }
      } else {
        entry = LOOKUP.get('i32.add')
        if (!entry) return 'no-entry'
      }
      if (0) { entry = { laneType: 'i8', identity: ['i32.const', 0], minmaxSelect: true, accF64: 'z' } }
      if ('i32' !== (entry.accI32 ? 'i32' : entry.accF64 ? 'f64' : entry.laneType)) return 'GATE-FAIL'
      return 'pass:' + entry.simd
    }
  `)
  is(r.go(0), 'pass:i32x4.add')
  is(r.go(1), 'pass:i32x4.max_s')
})

test('schema binding intact: single-shape literal still resolves props', () => {
  // No disagreeing assignment → the literal schema binds (fast path preserved).
  const r = run(`
    export let go = () => {
      let e = { x: 3, y: 4 }
      e = { x: 5, y: 6 }
      return e.x * 10 + e.y
    }
  `)
  is(r.go(), 56)
})

// Spread copy semantics
// `{ ...src }` where src's schema is unknown at compile time (a param, an array
// element, a member access, a HASH) must SHALLOW-COPY src, never alias it — every
// later write to the result would otherwise leak back into the source. These run on
// both the host and the jz.wasm kernel legs (test:wasm) — the bug was a
// self-compile miscompile in jz's own narrow.js before this fix.

test('spread copy: mutating the copy of an unknown source never touches the source', () => {
  const r = run(`
    export let go = () => {
      let mut = (o) => { let c = { ...o }; c.val = 9; return c.val }
      let s = { val: 1 }
      let r = mut(s)
      return s.val * 10 + r   // 19: s untouched; alias bug → 99
    }
  `)
  is(r.go(), 19)
})

test('spread copy: adding a new key to the copy does not leak into the source', () => {
  const r = run(`
    export let go = () => {
      let mut = (o) => { let c = { ...o }; c.extra = 7; return c.extra }
      let s = { name: 5 }
      let r = mut(s)
      return (s.extra || 0) * 10 + r   // 7: s gains no extra; alias bug → 77
    }
  `)
  is(r.go(), 7)
})

test('spread copy: read-after-copy with no mutation resolves slots correctly', () => {
  const r = run(`
    export let go = () => {
      let a = [{ x: 5, y: 6 }]
      let c = { ...a[0] }
      return c.x * 10 + c.y   // 56
    }
  `)
  is(r.go(), 56)
})

test('spread copy: {...a[0]} then mutate leaves the array element intact', () => {
  const r = run(`
    export let go = () => {
      let a = [{ x: 5, y: 6 }]
      let c = { ...a[0] }
      c.x = 9
      return a[0].x * 10 + c.x   // 59: a[0] untouched; alias bug → 99
    }
  `)
  is(r.go(), 59)
})

test('spread copy: cloning a HASH (dynamic-keyed) source is independent', () => {
  const r = run(`
    export let go = () => {
      let mk = () => { let o = {}; let k = 'a'; o[k] = 1; return o }
      let s = mk()
      let c = { ...s }
      let k = 'a'
      c[k] = 9
      return s[k] * 10 + c[k]   // 19: s.a stays 1
    }
  `)
  is(r.go(), 19)
})

test('spread copy: multi-prop override of an unknown source reads back (narrow.js clone shape)', () => {
  const r = run(`
    export let go = () => {
      let clone = (sig) => { let cs = { ...sig, params: [7], results: [1] }; return cs.params[0] }
      return clone({ params: [3], results: [4] })   // 7
    }
  `)
  is(r.go(), 7)
})

test('spread copy: dynamically-added props on the source carry over, independently', () => {
  // __obj_clone deep-copies the per-instance dyn-props hash, so a computed-key prop
  // added before the spread is present on the copy AND severed from the source.
  const r = run(`
    export let go = () => {
      let addDyn = (o, k) => { o[k] = 99; return o }
      let mk = () => { let o = { x: 1 }; return addDyn(o, 'y') }
      let s = mk()
      let c = { ...s }
      let k = 'y'
      c[k] = 7
      return c.x * 1000 + c.y * 10 + (s.y || 0)   // 1000 + 70 + 99 = 1169
    }
  `)
  is(r.go(), 1169)
})

// Two Map caches holding DIFFERENT struct schemas that share a field name ('perm'
// here, at different slot positions) — reading the field through one cache returns
// zeros: the slot resolves against the other schema's layout.
test('shape collision: same field name in two Map-cached schemas reads the right slot', () => {
  const r = run(`
    const cacheA = new Map()
    const cacheB = new Map()
    function makeA(n) {
      const x = new Float64Array(n)
      const perm = new Uint32Array(n)
      for (let i = 0; i < n; i++) perm[i] = n - 1 - i
      const e = { x, perm }
      cacheA.set(n, e)
      return e
    }
    function makeB(n) {
      const twRe = new Float64Array(n)
      const perm = new Uint32Array(n)
      for (let i = 0; i < n; i++) perm[i] = i
      const e = { perm, twRe }
      cacheB.set(n, e)
      return e
    }
    export function g(n) {
      const e = cacheB.get(n) || makeB(n)
      return e.perm[0] + e.twRe[0]
    }
    export function f(n) {
      const e = cacheA.get(n) || makeA(n)
      let s = 0
      for (let i = 0; i < n; i++) s = s * 10 + e.perm[i]
      return s
    }
  `)
  is(r.f(8), 76543210)    // schema A's perm slot (index 1): bit-reversed count
  is(r.g(8), 0)           // schema B's perm slot (index 0): perm[0] + twRe[0] = 0 + 0
})

// Optional chaining on a host-marshalled object arg always yields undefined —
// `o?.factor` reads nothing while plain `o.factor` on the same arg works, so the
// idiomatic `opts?.x ?? dflt` silently collapses to the default.
test('optional chain reads a marshalled object arg like a plain member read', () => {
  if (onWasi()) return  // wasi: js-object arg
  const opt = run(`export let f = (o) => o?.factor ?? 1`)
  const plain = run(`export let f = (o) => o.factor ?? 1`)
  is(plain.f({ factor: 2 }), 2)
  is(opt.f({ factor: 2 }), 2)
  is(opt.f(null), 1)
})

// The continuation of a lifted optional chain joins the undefined arm, so a
// BOOL continuation (a Set's or Map's `has`, an Array's `includes`, a String's
// `startsWith`) carries its true/false atom, not the raw 0/1 its typed emitter
// yields. Reference: ECMA-262 13.3.9.1 OptionalChain, 13.5.3 typeof.
test('optional chain boolean continuation carries its atom', () => {
  const { set, map, arr, str } = run(`
    let s = null, m = null, a = null, t = null
    export let set = () => { const before = s?.has(1) === true; s = new Set([1]); return [before, s?.has(1) === true, s?.has(2) === true, typeof s?.has(1), s?.has(1)] }
    export let map = () => { const before = m?.has(1) === true; m = new Map([[1, 2]]); return [before, m?.has(1) === true, typeof m?.has(1), m?.get(1)] }
    export let arr = () => { a = [1, 2]; return [a?.includes(1) === true, a?.includes(3), typeof a?.includes(1)] }
    export let str = () => { t = 'abc'; return [t?.startsWith('a') === true, t?.startsWith('b'), typeof t?.startsWith('a')] }
  `)
  is(set(), [false, true, false, 'boolean', true])
  is(map(), [false, true, 'boolean', 2])
  is(arr(), [true, false, 'boolean'])
  is(str(), [true, false, 'boolean'])
})

// The summary's kind of a continuation (`o?.sites.length`, `o?.a[0]`, `o?.f()`)
// joins the optional's undefined arm too: a `??` after it must stay, where
// the NUMBER kind of `.length` alone folded it away. Reference: ECMA-262
// 13.3.9.1 OptionalChain (the whole chain short-circuits to undefined).
test('optional chain continuation keeps the nullish operator after it', () => {
  const src = `
    const m = new Map([[1, { sites: [1, 2, 3], f: () => 7 }]])
    export let len = (k) => m.get(k)?.sites.length ?? -1
    export let idx = (k) => m.get(k)?.sites[0] ?? -1
    export let call = (k) => m.get(k)?.f() ?? -1
    export let named = (k) => { const o = k ? { sites: [1, 2] } : null; const n = o?.sites.length; return n ?? -1 }`
  const want = oracle(src), got = run(src)
  for (const name of ['len', 'idx', 'call', 'named']) for (const k of [1, 2, 0]) is(got[name](k), want[name](k), `${name}(${k})`)
})

// Plain-object fields sharing a name with a TypedArray accessor misresolve when the
// receiver arrives through a call arg — the whole name class, one per symptom:
// `buffer` reads NaN/garbage (missing-field read is NOT undefined, so the lazy-init
// guard `if (!params.buffer) params.buffer = …` never allocates; a literal-declared
// `{ buffer: arr }` read back through an arg yields garbage, and reading its
// `.length` traps "Offset is outside the bounds of the DataView"); `byteLength` /
// `byteOffset` read 0; `length` dies at compile with "'__schema_tbl' is not a known
// global". Any other name — `_buf`, `buf`, `ptr` — behaves. Renaming the field to
// `_buf` makes all six bit-exact vs JS.
test('fields named like TypedArray accessors resolve like any other field', () => {
  // name class: lazy-init guard on a missing field, numeric payload
  for (const name of ['buffer', 'byteLength', 'byteOffset', 'length']) {
    const r = run(`
      let eff = (params) => {
        if (!params.${name}) { params.${name} = 7 }
        return params.${name} * 6
      }
      export let f = () => {
        let p = { fs: 8000 }
        eff(p)
        return eff(p)
      }
    `)
    is(r.f(), 42, name)
  }
  // typed-array payload under 'buffer': alloc once, then persist across calls
  const g = run(`
    let calls = 0
    let eff = (params) => {
      if (!params.buffer) { params.buffer = new Float64Array(4); calls = calls + 1 }
      params.buffer[0] = params.buffer[0] + 21
      return params.buffer[0] * 10 + calls
    }
    export let f = () => {
      let p = { fs: 8000 }
      eff(p)
      return eff(p)   // alloc once → buffer[0] = 42, calls = 1 → 421
    }
  `)
  is(g.f(), 421)
})

// Distinct from the accessor-name class above (confirmed unrelated: reproduces
// identically with `gain`, a plain number field, and no typed-array field at
// all) — reading a property off `arr[i]` INSIDE the callee, where `arr` is an
// array-of-object-literals passed as the call arg itself, misread: a number
// field (`gain`) read 0 instead of 2, a typed-array field (`buffer`) combined
// with a second `inputs[0].x` read on the same line read NaN.
test('property read off an array-literal call-arg element inside the callee', () => {
  const r = run(`
    let pick = (inputs) => inputs[0].buffer[0] * inputs[0].gain
    export let f = () => {
      let a = new Float64Array(2)
      a[0] = 21
      return pick([{ buffer: a, gain: 2 }])
    }
  `)
  is(r.f(), 42)
})

// A nested-container WRITE through a host-passed plain-object param silently
// vanishes. `params` arrives from the host as `{}` — no compiled schema matches an
// empty key set, so it marshals through the same host-reference (External) fallback
// as the next test below. A direct top-level property SET on `params` itself
// (`params.state = new Array(1)`) round-trips for real (interop.js's `__ext_set`
// decodes and stores it on the real host object), but the NESTED write one line
// later (`params.state[0] = [7, 9]`) targets whatever `params.state` reads back as —
// and every External property read re-marshals a fresh, disconnected copy
// (`__ext_prop` calls `mem.wrapVal` on the live value, allocating new wasm memory
// each time), so the index-set lands on a copy that is immediately discarded, never
// on the value actually stored on the host object. A local `state` variable holding
// the identical nested-array shape (no host object involved) returns correctly.
// Checked README's FAQ ("differences with JS", "How to pass numbers, strings,
// arrays, objects") and CONTRIBUTING.md — neither documents host-object writes as
// lossy; this isn't a decided JS/WASM tradeoff, it was an unintentional gap in the
// External round-trip. Fixed in emitElementAssign (src/compile/emit-assign.js):
// `obj.prop[idx] = val`, when `obj`'s type is unresolved, now writes the mutated
// container back onto `obj.prop` via `__hash_set` after the normal (copy-based)
// element write — see test/external.js's "indexed write through an
// external-object field persists" for the full mechanism (same root cause, fixed
// once for both).
test('nested write through a host-passed plain-object param is silently lost', () => {
  const { f } = run(`export let f = (params) => {
    params.state = new Array(1)
    params.state[0] = [7, 9]
    return params.state[0][0]
  }`)
  is(f({}), 7)
})

// Same root cause as the test above, reached via `memory.Object()` instead of a bare
// `{}`: the module never constructs a `{state: …}` object literal anywhere in its
// source, so it compiles no matching schema — `memory.Object({state: [[0, 0]]})` finds
// no schema for `{state}` and silently falls back to the same host-reference
// (External) marshaling (`mem.Object`'s `else if (mem._extMap) return
// mem.External(obj)` branch in interop.js), NOT a "wasm-native fixed-shape object" as
// the call site suggests. This is the load-bearing idiom of the audiojs
// digital-filter/audio-filter ecosystem — `params.state` / `params.coefs` biquad state
// lazily allocated once and reused across `filter(buffer, params)` calls — so output
// silently degraded to stale/NaN from the second call on.
test('memory.Object() property reads alias nested container writes', () => {
  const { exports: { f }, memory } = jz(`export let f = (params) => {
    params.state[0] = [7, 9]
    return params.state[0][0]
  }`)
  const params = memory.Object({ state: [[0, 0]] })
  is(f(params), 7)
})

// These pin the runtime SEMANTICS: the guard must reject every receiver it
// doesn't precisely match — wrong schema, no schema, not even an object —
// falling back to the exact same dynamic dispatch, and — the one genuine
// soundness question — a dynamic write to a schema-named key must stay visible
// through the fast-path read (collection.js's __dyn_set schema arm,
// buildObjectSchemaSetArm, mirrors such a write into the payload slot, so the
// slot is never stale/shadowed).

test('devirt schema-slot: dynamic write to a schema-named key stays visible through the fast path', () => {
  const r = run(`
    const mk = () => ({ a: 1, b: 2, c: 3 })
    export const build = () => mk()
    export const getA = (o) => o.a
    export const setDyn = (o, k, v) => { o[k] = v; return o }
  `)
  if (onWasi()) return  // wasi: js-object arg (no mem.External re-entry)
  const obj = r.build()
  is(r.getA(obj), 1)
  r.setDyn(obj, 'a', 999)
  is(r.getA(obj), 999)  // slot must be authoritative, never stale behind the guard
})

test('devirt schema-slot: receiver of an unrelated registered schema reads undefined, not a foreign slot', () => {
  const r = run(`
    const mk = () => ({ a: 1, b: 2, c: 3 })
    const other = () => ({ x: 10, y: 20 })
    export const build = () => mk()
    export const buildOther = () => other()
    export const getA = (o) => o.a
  `)
  is(r.getA(r.buildOther()), undefined)  // NOT other()'s slot-0 value (x = 10)
})

test('devirt schema-slot: non-object receivers fall back correctly (number, undefined, null)', () => {
  const r = run(`
    const mk = () => ({ a: 1, b: 2, c: 3 })
    export const build = () => mk()
    export const getA = (o) => o.a
  `)
  is(r.getA(42), undefined)
  throws(() => r.getA(undefined), TypeError)
  throws(() => r.getA(null), TypeError)
})

test('devirt schema-slot: two schemas sharing a field name at different slots never devirtualize, both still resolve', () => {
  const r = run(`
    const mkA = () => ({ a: 1, b: 2 })
    const mkB = () => ({ z: 0, a: 99 })
    export const buildA = () => mkA()
    export const buildB = () => mkB()
    export const getA = (o) => o.a
  `)
  // wasi: js-object arg (no mem.External re-entry) — the per-schema slot layout is
  // still validated by the outbound decode of each materialized copy.
  if (onWasi()) { is(r.buildA().a, 1); is(r.buildB().a, 99); return }
  is(r.getA(r.buildA()), 1)
  is(r.getA(r.buildB()), 99)
})

// `other`'s DIFFERENT field layout is declared FIRST so it claims schema 0 — mk is
// provably schema 1+ — making the defaulted-to-0 aux read `other`'s slot for 'a'
// (or nothing) instead of mk's.
test('devirt schema-slot: recursive OBJECT param keeps its real schema id, not schema 0', () => {
  const r = run(`
    const other = () => ({ z: 0, a: 99 })
    const mk = () => ({ a: 111, b: 222, c: 333 })
    const chase = (o, n) => n <= 0 ? o : chase(o, n - 1)
    const chaseFromMk = (n) => chase(mk(), n)
    export const getA = (o) => o.a
    export const buildOther = () => other()
    export const roundTrip = (n) => chaseFromMk(n)
  `)
  // wasi: js-object arg (no mem.External re-entry) — the schema id the recursive
  // param carries is still validated by the outbound decode of the materialized copy
  // (a defaulted-to-0 aux would decode with other's layout, not mk's).
  if (onWasi()) { is(r.roundTrip(0).a, 111); is(r.roundTrip(5).a, 111); is(r.buildOther().a, 99); return }
  is(r.getA(r.roundTrip(0)), 111, 'base case (n=0): mk real schema id, not schema 0')
  is(r.getA(r.roundTrip(1)), 111, 'one recursive hop keeps the real schema id')
  is(r.getA(r.roundTrip(5)), 111, 'five recursive hops keep the real schema id')
  is(r.getA(r.buildOther()), 99, 'schema-0 receiver still reads its own real field')
})

test('dictionary RMW fusion: computed-key counters accumulate exactly', () => {
  // The dictionary-mode `{}` (computed keys only → real HASH) plus the `o[k] =
  // f(o[k])` single-probe fusion. Values pinned at both levels: a fused
  // miscount (e.g. a re-inserting probe) shows here.
  const src = `
  const words = ['aaa', 'bbb', 'ccc']
  export let go = (n) => {
    const counts = {}
    for (let i = 0; i < n; i++) {
      const w = words[i % 3]
      counts[w] = (counts[w] | 0) + 1
    }
    let s = 0
    for (let j = 0; j < 3; j++) s += counts[words[j]] | 0
    return s
  }
  export let missing = () => { const c = {}; c['k'] = (c['k'] | 0) + 5; return c['k'] | 0 }`
  for (const optimize of levels(0, 2)) {
    const { exports } = jz(src, { optimize })
    is(exports.go(9), 9, `O${optimize}: 3 keys x 3 hits`)
    is(exports.go(10), 10, `O${optimize}: uneven distribution still sums to n`)
    is(exports.missing(), 5, `O${optimize}: missing key reads as 0 through the fused probe`)
  }
  // Probe openings inline box→offset with the forwarding hop folded into the
  // cap load (-1 sentinel → cold $__ptr_offset_fwd): the per-probe
  // $__ptr_offset call is gone from every collection probe/upsert (wordcount
  // −8%). The fwd helper itself must stay linked for the growth hop.
  const wat = compile(src, { wat: true, optimize: { level: 'speed', watr: false } })
  const slotWat = funcWat(wat, '__hash_slot_eph')
  ok(!slotWat.includes('call $__ptr_offset ') && !slotWat.includes('call $__ptr_offset\n'),
    'probe opening pays no $__ptr_offset call')
  ok(slotWat.includes('call $__ptr_offset_fwd'), 'forward hop stays behind the -1 sentinel')
})

test('dictionary RMW fusion: throws and implicit coercions retain JS effects', () => {
  // WASI reserves zero-argument `run` for a command entry with no result.
  const cases = [
    [`export function check() {
      const d = {}, k = 'x'
      try { d[k] = (d[k] | 0) + undefined.x } catch (e) {}
      return Object.keys(d).length
    }`, 0],
    [`export function check() {
      const d = {}, k = 'x'
      try { d[k] = (d[k] | 0) + null[0] } catch (e) {}
      return Object.keys(d).length
    }`, 0],
    [`export function check() {
      const d = {}, k = 'x'
      let seen = -1
      const rhs = { valueOf() { seen = Object.keys(d).length; throw new Error('stop') } }
      try { d[k] = (d[k] | 0) + rhs } catch (e) {}
      return seen * 10 + Object.keys(d).length
    }`, 0],
    [`export function check() {
      const d = {}, k = 'x'
      d[k] = { valueOf() { for (let i = 0; i < 32; i++) d['n' + i] = 1; return 3 } }
      d[k] = (d[k] | 0) + 1
      return d[k] + Object.keys(d).length
    }`, 37],
  ]
  for (const optimize of levels(0, 2, 3)) for (const [src, expected] of cases) {
    const { exports } = jz(src, { optimize })
    is(exports.check(), expected, `O${optimize}: effects precede insertion/store`)
    is(exports.check(), expected, `O${optimize}: repeated call`)
  }
})

test('dictionary coercion: computed-key hooks run once per read or write', () => {
  const update = `function update(d, k) { d[k] = (d[k] | 0) + 1 }
    export function run(flag) {
      let calls = 0
      const key = { toString() { calls++; return 'k' } }, d = {}
      update(d, flag ? 'k' : key)
      return calls * 10 + Object.keys(d).length
    }`
  const stringify = `export function run(flag, present) {
    let calls = 0
    const key = { toString() { calls++; return 'k' } }, d = {}
    const name = flag ? 'other' : 'k'
    if (present) d[name] = 'ok'
    const result = String(d[flag ? 'other' : key])
    return calls + ':' + result + ':' + Object.keys(d).length
  }`
  for (const optimize of levels(0, 2, 3)) {
    const counter = jz(update, { optimize }).exports.run
    for (const flag of [0, 1, 0]) is(counter(flag), flag ? 1 : 21, `O${optimize}: two property-key conversions`)
    const string = jz(stringify, { optimize }).exports.run
    for (const present of [0, 1, 0]) for (const flag of [0, 1])
      is(string(flag, present), (flag ? '0:' : '1:') + (present ? 'ok:1' : 'undefined:0'),
        `O${optimize}: one string-read conversion, present=${present}`)
  }
})

test('dictionary RMW fusion: shared upsert preserves aliases, growth and reinsertion order', () => {
  const src = `export function run(n) {
    const dict = {}, alias = dict
    let key = 'k' + 0
    dict[key] = 7
    for (let i = 1; i <= n; i++) {
      key = 'k' + i
      dict[key] = (dict[key] | 0) + 1
      alias[key] = (alias[key] | 0) + 2
    }
    key = 'k' + 0
    delete alias[key]
    dict[key] = (dict[key] | 0) + 5
    let sum = 0
    for (const k of Object.keys(alias)) sum += alias[k]
    return Object.keys(dict).join(',') + ':' + sum
  }`
  for (const optimize of levels(0, 2)) for (const _compactCollections of [false, true]) {
    const { exports } = jz(src, { optimize, _compactCollections })
    for (const n of [0, 1, 6, 7, 64, 1024, 0, 7]) {
      const keys = Array.from({ length: n }, (_, i) => 'k' + (i + 1)).concat('k0')
      is(exports.run(n), keys.join(',') + ':' + (n * 3 + 5),
        `O${optimize} compact=${_compactCollections} n=${n}: alias values and order`)
    }
  }
})

test('spread merge: enumeration sees the spread keys, not just the literal ones', () => {
  // resolveSchema of a spread-bearing literal must be emitObjectSpread's MERGE
  // (spreadLiteralSchema), not the ':'-entries filter — the filter made
  // Object.keys({ ...S, z: 9 }) fold to ['z'] while a/b/c stayed readable as
  // slots: keys/values/entries/for-in/JSON all silently dropped the spread's
  // keys (watr-in-kernel's normalize() lost its pass defaults this way).
  const r = run(`
    const S = Object.freeze({ a: 1, b: 2 })
    export let keys = () => Object.keys({ ...S, z: 9 }).join('+')
    export let first = () => Object.keys({ z: 9, ...S }).join('+')
    export let two = () => Object.keys({ ...S, ...{ x: 7 } }).join('+')
    export let vals = () => Object.values({ ...S, z: 9 }).join('+')
    export let json = () => JSON.stringify({ ...S, z: 9 })
    export let forin = () => { let o = ''; const m = { ...S, z: 9 }; for (const k in m) o += k; return o }
    export let gate = () => { const m = { ...S, z: 9 }; return m.a !== undefined && m.z === 9 ? 1 : 0 }
  `)
  is(r.keys(), 'a+b+z', 'keys sees spread + literal')
  is(r.first(), 'z+a+b', 'first-occurrence order (literal first)')
  is(r.two(), 'a+b+x', 'two spreads merge')
  is(r.vals(), '1+2+9')
  is(r.json(), '{"a":1,"b":2,"z":9}')
  is(r.forin(), 'abz')
  is(r.gate(), 1, 'reads through the merged schema stay live')
})

// Object.freeze/isFrozen consistency (2026-07-10): freeze is a documented
// no-enforcement passthrough, but a freeze()-marked never-reassigned binding
// now answers isFrozen true (prepare records it at the identity fold) — the
// self-inconsistent isFrozen(freeze(x)) === false wart is gone.
test('objects: freeze/isFrozen consistency', () => {
  is(run(`export let f = () => { let o = { a: 1 }; return Object.isFrozen(Object.freeze(o)) ? 1 : 0 }`).f(), 1)
  is(run(`export let f = () => { const o = { a: 1 }; Object.freeze(o); return Object.isFrozen(o) ? 1 : 0 }`).f(), 1)
  is(run(`export let f = () => { let o = { a: 1 }; return Object.isFrozen(o) ? 1 : 0 }`).f(), 0)
  // a rebind points at a fresh object — the mark must not survive
  is(run(`export let f = () => { let o = { a: 1 }; Object.freeze(o); o = { a: 2 }; return Object.isFrozen(o) ? 1 : 0 }`).f(), 0)
  is(run(`export let f = () => Object.freeze({ a: 7 }).a`).f(), 7)
})

// Builtin-name properties on plain objects (2026-07-11): `.size`/`.length` are
// ORDINARY own keys on OBJECT/HASH — only Set/Map expose an entry count, only
// string/array/typed a length.
test('objects: size/length are ordinary props on objects, counts on collections', () => {
  const r = run(`
    let holder = { t: null }
    export let dyn = () => {
      holder.t = { base: 120, size: 4, length: 7 }
      const o = holder.t
      const { size } = holder.t
      return o.size + ':' + o.length + ':' + size
    }
    export let known = () => {
      const k = { size: 3, length: 2 }
      return k.size + ':' + k.length
    }
    export let coll = () => {
      const s = new Set([1, 2, 3])
      let u = null
      u = s
      return s.size + ':' + new Map([[1, 2]]).size + ':' + u.size
    }
    export let prim = () => {
      let u = null
      u = 5.5
      return (u.size === undefined) && (new Set([1]).length === undefined) ? 1 : 0
    }
  `, { memory: 64 })
  is(r.dyn(), '4:7:4', 'dyn-routed object reads own size/length keys')
  is(r.known(), '3:2', 'known object resolves size/length statically')
  is(r.coll(), '3:1:3', 'Set/Map .size = entry count, typed and dispatched')
  is(r.prim(), 1, 'number .size and Set .length are undefined')
})

// Sibling of the size/length hijack (same class, module/typedarray.js): the
// buffer-family getters read BUFFER/TYPED headers off ANY unproven receiver —
// `{byteLength: 5}` through a dyn holder read 0 (byte header of nothing) and
// `.buffer` retagged foreign memory as a BUFFER.
test('objects: buffer-family names are ordinary props off collections', () => {
  const r = run(`
    let holder = { t: null }
    export let own = () => {
      holder.t = { byteLength: 5, byteOffset: 3, buffer: 'B' }
      const o = holder.t
      return o.byteLength + ':' + o.byteOffset + ':' + o.buffer
    }
    export let real = () => {
      const ab = new ArrayBuffer(16)
      const v = new Float64Array(ab)
      let u = null
      u = v
      return u.byteLength + ':' + u.byteOffset + ':' + (u.buffer === ab ? 'ab' : 'X') + ':' + v.byteLength
    }
    export let prim = () => {
      let u = null
      u = 2.5
      return (u.byteLength === undefined) && (u.buffer === undefined) ? 1 : 0
    }
  `, { memory: 64 })
  is(r.own(), '5:3:B', 'dyn-routed object reads its own byteLength/byteOffset/buffer keys')
  is(r.real(), '16:0:ab:16', 'real views keep header reads, typed and dispatched')
  is(r.prim(), 1, 'number receiver yields undefined')
})

// A local cursor over a heterogeneous record stream (`const o = rows[i]`)
// keeps its member schema: a field a member lacks reads `undefined`, and
// reads under a `tag === C` branch (the read itself as discriminant, or a
// `const k = o.k` alias) resolve to that member. The packed union carrier
// takes the shape only when every read resolves; the boxed shape must agree.
test('objects: a record-stream cursor keeps its member schema', () => {
  const head = `export let f = (n) => {
    const rows = []
    let s = 0x1234abcd | 0
    for (let i = 0; i < n; i++) {
      s ^= s << 13; s ^= s >>> 17; s ^= s << 5
      const k = s & 3, a = (s >>> 3) & 1023, b = (s >>> 13) & 1023
      if (k === 0) rows.push({ k: k, x: a, y: b })
      else if (k === 1) rows.push({ k: k, r: a })
      else if (k === 2) rows.push({ k: k, w: a, h: b, d: b })
      else rows.push({ k: k, n: b, s: a })
    }
    let sum = 0
    `
  const tails = {
    'direct discriminant': 'for (let i = 0; i < rows.length; i++) { const o = rows[i]; if (o.k === 0) sum = (sum + o.x + o.y) | 0; else if (o.k === 1) sum = (sum + Math.imul(o.r, 3)) | 0; else if (o.k === 2) sum = (sum + Math.imul(o.w, o.h) - o.d) | 0; else sum = (sum + Math.imul(o.n, o.s)) | 0 } return sum }',
    'alias discriminant': 'for (let i = 0; i < rows.length; i++) { const o = rows[i]; const k = o.k; if (k === 0) sum = (sum + o.x + o.y) | 0; else if (k === 1) sum = (sum + Math.imul(o.r, 3)) | 0; else if (k === 2) sum = (sum + Math.imul(o.w, o.h) - o.d) | 0; else sum = (sum + Math.imul(o.n, o.s)) | 0 } return sum }',
    'unresolved member read': 'for (let i = 0; i < rows.length; i++) { const o = rows[i]; if (o.k === 0) sum = (sum + o.x + o.y) | 0; else if (o.k === 1) sum = (sum + Math.imul(o.r, 3)) | 0; else sum = (sum + Math.imul(o.n, o.s)) | 0 } return sum }',
    'missing field is undefined': 'for (let i = 0; i < rows.length; i++) { const o = rows[i]; sum += (o.n === undefined ? 100 : 0) + (o.k === 3 ? o.n : 0) } return sum }',
  }
  for (const [name, tail] of Object.entries(tails)) {
    const src = head + tail
    const e = oracle(src)
    for (const optimize of levels(0, 2, 3, 'size'))
      is(jz(src, { optimize }).exports.f(1000), e.f(1000), `${name} @O${optimize}`)
  }
})

// An in-place replace store (`arr[i] = {…}` over the tracked cursor `const p =
// arr[i]`) whose read nobody proved in-bounds: past the length the cursor is
// `undefined` (raw pointer 0).
test('in-place replace store past the length extends the array at every tier', () => {
  const src = `const mk = () => { const a = []; for (let i = 0; i < 4; i++) a.push({ x: i, y: 2 }); return a }
  const run = (ps, n) => { let s = 0; for (let i = 0; i < n; i++) { const p = ps[i]; const nx = ((p ? p.x : 0) + 1) | 0; ps[i] = { x: nx, y: 1 }; s = (s + nx) | 0 } return s * 100 + ps.length }
  export let f = (n) => run(mk(), n)`
  const e = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const m = jzWat(src, { optimize })
    for (const n of [2, 4, 6, 9]) is(m.fresh().exports.f(n), e.f(n), `n=${n} @O${optimize}`)
  }
})

// A property key is a string (ToPropertyKey): `Object.fromEntries` stores a
// number key as its string, so `o[-1]`, `o[2]` and `o[1.5]` find the entries
// `[-1, …]`, `[2, …]`, `[1.5, …]` made, through a literal key or a computed
// one, and `Object.keys` lists them. Every level, against JS.
test('objects: numeric keys are property keys through fromEntries and a negative literal index', () => {
  const src = `const A = Object.fromEntries([[-1, 'a'], [2, 'b'], [1.5, 'c']])
  const T = { number: -1, string: -2 }
  const D = Object.fromEntries(Object.entries(T).map(([name, code]) => [code, name]))
  const L = { '-1': 'm' }
  const get = (o, k) => o[k]
  export let f = () => [A[-1], A['-1'], get(A, -1), get(A, '-1'), get(A, 2), get(A, '2'), A[1.5], get(A, 1.5), A['1.5'], D[-1], D[-2], D[T.string], L[-1], get(L, -1), Object.keys(A).length, Object.keys(D).join(',')].join('|')
  export let g = () => [typeof [1, 2, 3][-1], typeof 'abc'[-1], typeof new Float64Array(2)[-1]].join('|')`
  const e = oracle(src)
  for (const optimize of levels(0, 2, 3)) {
    const ex = jz(src, { optimize }).exports
    is(ex.f(), e.f(), `f @O${optimize}`)
    is(ex.g(), e.g(), `g @O${optimize}`)
  }
})

// Object.fromEntries takes its iterable once and reads its entries: an array's
// pairs as they are, a Map's as its entries.
test('objects: fromEntries evaluates its argument once and takes a Map\'s entries', () => {
  const src = `let n = 0
  const pairs = () => { n++; return [['a', 1], ['b', 2]] }
  const table = () => { n++; return new Map([['a', 1], [3, 'c']]) }
  const of = (e) => Object.fromEntries(e)
  export let once = () => { n = 0; const o = Object.fromEntries(pairs()); return [n, o.a, o.b].join() }
  export let map = () => { n = 0; const o = Object.fromEntries(table()); return [n, o.a, o[3], Object.keys(o)].join() }
  export let either = () => [of([['p', 1]]).p, of(new Map([['q', 2]])).q, Object.keys(of(new Map())).length].join()
  export let order = () => { let log = ''; const k = (s) => { log += s; return s }; const o = Object.fromEntries([[k('a'), k('1')], [k('b'), k('2')]]); return log + o.a + o.b }`
  const e = oracle(src)
  for (const optimize of levels(0, 1, 2, 3, 'size')) {
    const ex = jz(src, { optimize }).exports
    for (const name of ['once', 'map', 'either', 'order']) is(ex[name](), e[name](), `${name} @O${optimize}`)
  }
})

test('objects: a runtime write of undefined to a module object wins over the literal\'s value on a bracket read', () => {
  const src = `const obj = { value: 5, other: 1 }
    const key = () => 'val' + 'ue'
    export let f = (initial) => { obj.value = initial; const k = key(); const a = obj[k]; const b = obj[k] || 2; obj[k] ||= 7; return [a, b, obj.value, obj[k], obj.other].map(String).join('|') }`
  const e = oracle(src)
  for (const optimize of levels(0, 2)) {
    const ex = jz(src, { optimize }).exports
    for (const v of [5, undefined, null, 0, undefined, 3]) is(ex.f(v), e.f(v), `initial ${v} @O${optimize}`)
  }
})

// A receiver of unknown kind (a builder's parameter from a closure table):
// `out.length = 0` resized only an array and did nothing to an object with a
// `length` slot; `out.push(...bytes)` ran the array builtin over the object's
// memory instead of its own `push`.
test('objects: an unknown receiver\'s length write and spread push reach the object', () => {
  const src = `const makeBuf = (cap) => {
    const b = { buf: new Uint8Array(cap), length: 0 }
    b.push = (...xs) => { for (let i = 0; i < xs.length; i++) b.buf[b.length++] = xs[i]; return b.length }
    return b
  }
  const table = new Map()
  table.set(0, (node) => [node])
  table.set(1, (node, scratch) => {
    scratch.length = 0
    const size = [node, node + 1, node + 2]
    scratch.push(...size)
    scratch.push(...size, ...size)
    return scratch.length
  })
  export let f = (i) => {
    const buf = makeBuf(64), arr = [7, 7, 7, 7]
    const a = table.get(0)(i)
    const n = table.get(1)(i, buf) + table.get(1)(i, buf) * 1000
    const m = table.get(1)(i, arr) + table.get(1)(i, arr) * 1000
    return [n, buf.buf[1], buf.length, m, arr.length, arr[1], a.length].join('|')
  }
  export let g = (o, n) => { o.length = n; return o.length }`
  const e = oracle(src)
  for (const optimize of levels(0, 2)) {
    const ex = jz(src, { optimize }).exports
    for (const i of [0, 1, 2]) is(ex.f(i), e.f(i), `f(${i}) @O${optimize}`)
    is(ex.g([1, 2, 3], 1), 1, `array length write @O${optimize}`)
    is(ex.g({ length: 3 }, 2.5), 2.5, `object length write @O${optimize}`)
  }
})

test('objects: a wide schema read by a computed key probes its static key index', () => {
  // A receiver of several wide shapes reads a computed key through the shared
  // slot search; the runtime hashes the key once and probes the schema's index
  // instead of comparing every slot's key.
  const keysA = Array.from({ length: 40 }, (_, i) => `op_${i}_${'x'.repeat(i % 9)}`)
  const keysB = Array.from({ length: 12 }, (_, i) => `alt${i}`)
  const src = `const A = { ${keysA.map((k, i) => `${k}: ${i * 3}`).join(', ')} }
    const B = { ${keysB.map((k, i) => `${k}: ${i + 100}`).join(', ')} }
    const pick = (o, k) => o[k]
    export const f = (n) => { let t = 0; const names = [${keysA.map(k => JSON.stringify(k)).join(',')}]; for (let i = 0; i < n; i++) { t += pick(i % 3 ? A : B, names[i % 40]) === undefined ? 1 : pick(A, names[i % 40]) } return t }
    export const g = (n) => { let t = 0; for (let i = 0; i < n; i++) { const k = 'alt' + (i % 20); const v = pick(i % 2 ? B : A, k); t += v === undefined ? 1 : v } return t }`
  const A = Object.fromEntries(keysA.map((k, i) => [k, i * 3])), B = Object.fromEntries(keysB.map((k, i) => [k, i + 100]))
  const jf = (n) => { let t = 0; for (let i = 0; i < n; i++) { const o = i % 3 ? A : B; t += o[keysA[i % 40]] === undefined ? 1 : A[keysA[i % 40]] } return t }
  const jg = (n) => { let t = 0; for (let i = 0; i < n; i++) { const k = 'alt' + (i % 20); const v = (i % 2 ? B : A)[k]; t += v === undefined ? 1 : v } return t }
  const indexed = (w) => /\(global \$__schema_idx\s+\(mut i32\)\s+\(i32\.const [1-9]/.test(w)
  for (const optimize of levels(1, 2)) {
    const w = compile(src, { wat: true, optimize })
    // A level that resolves the read without the shared slot search needs no index.
    if (w.includes('call $__schema_slot')) ok(indexed(w), 'speed mode lays out the key index')
    const r = jz(src, { optimize })
    is(r.exports.f(2000), jf(2000), 'present keys resolve through the index')
    is(r.exports.g(2000), jg(2000), 'absent keys miss through the index')
  }
  const lean = compile(src, { wat: true, optimize: 'size' })
  ok(!indexed(lean), 'size mode lays out no index')
})

// `Object.defineProperties(o, { k: d, … })` with a literal map is each key's
// `Object.defineProperty(o, 'k', d)` in order (jzify/transform.js); the value
// of the call is `o`. three.js's Object3D installs its vectors this way.
test('Object.defineProperties: a literal map of descriptors defines each property in order', () => {
  const src = `class V { constructor() { this.x = 3 } }
    class O { constructor() { const position = new V(); Object.defineProperties(this, { position: { configurable: true, enumerable: true, value: position }, id: { value: 7 } }) } }
    export let f = () => { const o = new O(); return o.position.x * 10 + o.id }
    export let g = () => { const o = Object.defineProperties({ a: 1 }, { b: { value: 2 }, c: { value: 3, writable: true } }); return o.a + o.b * 10 + o.c * 100 + Object.keys(o).length * 1000 }`
  for (const optimize of levels(0, 2)) { const ex = jz(src, { optimize }).exports; is(ex.f(), 37, `O${optimize}`); is(ex.g(), 3321, `keys, O${optimize}`) }
  // a map that is no literal is walked where the call runs, as `Object.keys` answers it
  for (const [label, body] of [
    ['a map held in a name', 'const d = { a: { value: 1, enumerable: true }, b: { value: 2, enumerable: true } }; const o = Object.defineProperties({ z: 5 }, d); return [o.a, o.b, o.z, Object.keys(o).join()].join()'],
    ['a map handed to a function', 'const def = (o, m) => Object.defineProperties(o, m); const o = def({}, { a: { value: 1, enumerable: true } }); def(o, { b: { value: 7, enumerable: true } }); return [o.a, o.b].join()'],
    ['the target and the map evaluated once, in order', "let log = ''; const at = (k, v) => { log += k; return v }; const o = Object.defineProperties(at('o', {}), at('m', { a: { value: 3 } })); return log + o.a"],
    ['a map of no keys', 'const m = {}; const o = { k: 4 }; return Object.defineProperties(o, m) === o ? o.k : 0'],
  ]) for (const optimize of levels(0, 2)) is(jz(`export let f = () => { ${body} }`, { optimize }).exports.f(), new Function(body)(), `${label}, O${optimize}`)
})

// A binding that may be nullish holds no layout of its own (summary sidOf):
// an element of a holey array (`new Array(n)` filled by a loop, a TTA
// decoder's channel states).
test('a store through an element of a holey array writes its layout\'s slot', () => {
  const src = `let mk = (s) => ({ a: 1, b: s, k: 10 })
let chans = new Array(3)
for (let c = 0; c < 2; c++) chans[c] = mk(c)
let upd = (ch, v) => { ch.a = (ch.a + v) >>> 0; if (ch.k > 0 && ch.a < 5) ch.k--; else ch.k++; return ch.b + ch.k }
let put = (ch, v) => { ch.k = v; return ch }
export let f = (v) => { let s = 0; for (let c = 0; c < 2; c++) s += upd(chans[c], v); return s }
export let g = (v) => { let s = 0; for (let r = 0; r < 4; r++) s += f(v + r); return s + chans[0].k * 100 + chans[1].a }
export let h = (i) => { try { put(chans[i], 7); return chans[i].k } catch (e) { return e instanceof TypeError ? 'TypeError' : 'other' } }`
  let at2
  for (const optimize of levels(0, 2, 'speed')) {
    const m = jzWat(src, { optimize }), js = oracle(src), mod = m.exports
    if (optimize === 2) at2 = m
    is(mod.g(1), js.g(1), `the slots hold what JavaScript holds at ${optimize}`)
    is(mod.h(0), js.h(0), `a store through a present element at ${optimize}`)
    is(mod.h(2), 'TypeError', `a store through a hole throws at ${optimize}`)
  }
  ok(!(at2 ? at2.wat : compile(src, { optimize: 2, wat: true })).includes('$__dyn_set'), 'every store takes the slot')
})

// A field read through an expression whose objects the summary names by one
// layout (a list's element, two literals of one shape) is that layout's slot.
test('objects: a field of a list element of one layout reads its slot', () => {
  const src = `export let f = (c) => { const it = [{ b0: c, a1: 2 }, { b0: 1, a1: c }]; let y = 0; for (let i = 0; i < it.length; i++) y += it[i].b0 * it[i].a1; return y }`
  const js = oracle(src)
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(3), js.f(3), `O${optimize}`)
  if (belowOpt(2)) return
  ok(!/\$__dyn_get|\$__hash_get|\$__schema_slot/.test(compile(src, { optimize: 2, wat: true })), 'no runtime lookup')
})

test('objects: a field read through an element that may be undefined throws where JS does', () => {
  // a present element loaded without a check is a number of a numeric array only: `[undefined]` beside `[{ b0 }]` holds undefined
  const src = `function g (cs) { let c = cs[0]; return c.b0 }
    function h (cs) { let c = cs[0]; let b = c.b0; return 5 }
    const P = [{ b0: 1 }]
    export let f = () => g([undefined]), k = () => h([undefined]), ok = () => g(P) + h(P)`
  for (const optimize of levels(0, 2, 3)) {
    const m = jz(src, { optimize }).exports
    throws(() => m.f(), `the read throws at ${optimize}`)
    throws(() => m.k(), `an unused read throws too at ${optimize}`)
    is(m.ok(), 6, `an object element reads its field at ${optimize}`)
  }
})
// `Object.defineProperty(o, k, d)` from a descriptor without `value` (`{}`, `{ enumerable:
// false }`: ValidateAndApplyPropertyDescriptor, ES2026 §10.1.6.3) defines an absent key as
// undefined and leaves a present one as it is; a library asks its environment this way
// (`defineProperty({}, 'x', {})` in a try, stdlib's utils/define-property).
test('defineProperty: a descriptor without value defines the key as undefined', () => {
  const src = `var defineProperty = Object.defineProperty
    function has() { try { defineProperty({}, 'x', {}); return true } catch (err) { return false } }
    export let f = (k) => { const o = { a: 1 }; defineProperty(o, 'x', {}); defineProperty(o, 'a', { enumerable: false }); const d = { writable: true }; defineProperty(o, k, d)
      return [has(), 'x' in o, o.x === undefined, o.a, k in o, o[k] === undefined].join(' ') }`
  for (const optimize of ownedLevels(0, 2, 3, 'size')) is(jz(src, { optimize }).exports.f('z'), 'true true true 1 true true', `at ${optimize}`)
})

test('Object.assign preserves literal target layout with unknown source keys', () => {
  const src=`const symbol=Symbol('copy')
    function copy(source){return Object.assign({seed:1},source)}
    export function f(mode,key,value){
      const sources=[{},[],new Map(),new Set(),new ArrayBuffer(2)],source=sources[mode|0]
      source[key]=value;source[symbol]=17
      const out=copy(source),mixed=Object.assign({seed:1},{first:3},source,{last:5})
      const empty=Object.assign({},source),skipped=Object.assign({seed:1},null,undefined,source)
      return [out.seed,out[key],out[symbol],Object.keys(out),mixed.seed,mixed.first,mixed[key],mixed.last,
        empty[key],empty[symbol],skipped.seed,skipped[key]]
    }
    export function minimal(){const source={};source.b=11;source[2]=13;
      const out=Object.assign({seed:1},source);return [out.seed,out.b,out[2]]}
    export function empty(){return [Object.assign({seed:1}).seed,Object.keys(Object.assign({},null,undefined))]}`
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize,sourceInline:false}).exports,want=oracle(src)
    is(got.minimal(),want.minimal(),`O${optimize} original nonempty target`)
    is(got.empty(),want.empty(),`O${optimize} no work and skipped sources`)
    for(const args of [[0,'b',11],[0,'b',11],[1,'2',13],[2,'a',17],[3,'seed',23],[4,'extra',0],[0,'seed',7]])
      is(got.f(...args),want.f(...args),`O${optimize} dynamic source ${args.join(',')}`)
  }
})

test('Object.assign preserves known layouts and recovers after dynamic getter errors', () => {
  const src=`export function f(fail){
    let reads=0
    const source={get value(){reads++;if(fail)throw new TypeError('copy');return 0x7ff8000200000000n}}
    source.extra=9
    try{const out=Object.assign({seed:1},source);return [out.seed,out.value,out.extra,reads]}
    catch(e){return [e.name,e.message,reads]}
  }
  export function known(){const source={a:17};const out=Object.assign({seed:1},source);return[out.seed,out.a]}`
  for(const optimize of levels(0,1,2,3,'size')){
    const got=jz(src,{optimize,sourceInline:false}).exports,want=oracle(src)
    is(got.known(),want.known(),`O${optimize} known source positive`)
    for(const fail of [false,false,true,false,true,false])is(got.f(fail),want.f(fail),`O${optimize} error/recovery ${fail}`)
  }
})

test('Object.assign evaluates arguments before copying properties', () => {
  const bodies = [
    `let log='';const a={get x(){log+='g';return 7}};
      function later(){log+='a';return {y:9}}
      const out=Object.assign({},a,later());return [out.x,out.y,log]`,
    `let log='';const target={x:0,y:0},original=target;
      const a={get x(){log+='g';return 7}};
      function later(){log+='a';return {y:9}}
      const out=Object.assign(target,a,later());return [out===original,out.x,out.y,log]`,
    `let log='',target={x:1},source={x:7};const original=target;
      function later(){log+='a';target={x:2};source={x:9};return {y:3}}
      const out=Object.assign(target,source,later());
      return [out===original,out.x,out.y,target.x,source.x,log]`,
    `let log='';const first={get x(){log+='g';return 7}};
      function source(){log+='s';return first}
      function later(){log+='a';if(fail)throw new RangeError('argument');return {y:9}}
      try{const out=Object.assign({},source(),later());return [out.x,out.y,log]}
      catch(e){return [e.name,e.message,log]}`,
    `let log='';const first={get x(){log+='g';if(fail)throw new TypeError('getter');return 7}};
      function later(){log+='a';return {get y(){log+='h';return 9}}}
      try{const out=Object.assign({},first,later());return [out.x,out.y,log]}
      catch(e){return [e.name,e.message,log]}`,
    `let log='',value=0;const target={set x(v){log+='s';value=v;if(fail)throw new TypeError('setter')}};
      const source={get x(){log+='g';return 7}};
      function later(){log+='a';return {y:9}}
      try{const out=Object.assign(target,source,later());return [out===target,value,out.y,log]}
      catch(e){return [e.name,e.message,value,log]}`,
    `let log='';const source={x:1};
      function later(){log+='a';source.x=7;return {y:9}}
      const out=Object.assign({},source,later());return [out.x,out.y,log]`,
    `let log='',second={y:9};const first={get x(){log+='g';second={y:11};return 7}};
      const out=Object.assign({},first,second);return [out.x,out.y,second.y,log]`,
    `let log='';const source={get x(){log+='g';return 7}};
      function later(){log+='a';if(fail)throw new RangeError('argument');return {}}
      try{Object.assign(null,source,later());return log}
      catch(e){return [e.name,e.message,log]}`,
    `let log='';const source={get x(){log+='g';return 7}};
      function target(){log+='t';return {seed:3}}
      function later(){log+='a';return {y:9}}
      const out=Object.assign(target(),source,later());return [out.seed,out.x,out.y,log]`,
  ]
  for (const body of bodies) {
    const src=`export function f(fail){${body}}`,expected=oracle(src).f
    for (const optimize of levels(0,1,2,3,'size')) {
      const f=jz(src,{optimize}).exports.f
      for (const fail of [false,false,true,false,true,false])
        is(f(fail),expected(fail),`O${optimize}, fail=${fail}: ${body}`)
    }
  }
})

test('Object.assign checks nullish targets after arguments even with no properties to copy', () => {
  for (const target of ['null','undefined','mode?{}:null','mode?{x:1}:undefined'])
    for (const sources of ['',',{}',',null,undefined',',source()']) {
      const src=`export function f(mode){let log='';function source(){log+='s';return {}}
        try{const out=Object.assign(${target}${sources});return ['ok',out.x,log]}
        catch(e){return [e.name,log]}}`,expected=oracle(src).f
      for (const optimize of levels(0,1,2,3,'size')) {
        const f=jz(src,{optimize}).exports.f
        for (const mode of [0,0,1,0,1]) is(f(mode),expected(mode),`O${optimize}: ${target}${sources}, mode=${mode}`)
      }
    }
  const src=`export function f(){try{Object.assign()}catch(e){return e.name}}`
  for (const optimize of levels(0,1,2,3,'size')) is(jz(src,{optimize}).exports.f(),'TypeError',`missing target O${optimize}`)
})

test('Object.assign literal results own their copy dependencies', () => {
  for (const body of [
    `return Object.assign({seed:1},{x:4})`,
    `const source={};source.x=4;return Object.assign({seed:1},source)`,
    `return Object.assign({seed:1},null,undefined)`,
  ]) {
    const src=`export function f(){${body}}`,expected=oracle(src).f()
    for (const optimize of levels(0,1,2,3,'size')) {
      const f=jz(src,{optimize}).exports.f
      is(f(),expected,`O${optimize}: ${body}`)
      is(f(),expected,`repeat O${optimize}: ${body}`)
    }
  }
})

test('Object.assign plans anonymous closed target layouts before copying', () => {
  for (const body of [
    `return Object.assign({},{x:n})`,
    `return Object.assign({seed:n},{x:n+1})`,
    `const out=Object.assign({seed:n},{2:n+1},{0:n+2,z:7});return [out.seed,out[0],out[2],Object.keys(out)]`,
    `const out=Object.assign({seed:n},{x:0x7ff8000200000000n},{x:17n,y:3});return [out.seed,out.x,out.y,Object.keys(out)]`,
    `let log='';function later(){log+='a';return {y:n+1}}
      const out=Object.assign({seed:n},{get x(){log+='g';return n}},later());return [out,log]`,
    `function defaults(a=Object.assign({seed:1},{x:2})){return a}
      const copy=source=>Object.assign({seed:n},source);return [defaults(),copy({x:n+1})]`,
    `let log='';function value(v){log+=v;return v}
      const out=Object.assign({z:value('a'),z:value('b'),a:1},{x:n});return [out,log,Object.keys(out)]`,
    `let log='';const source={get x(){log+='g';if(n<0)throw new TypeError('copy');return n}}
      try{const out=Object.assign({seed:1},source);return [out,log]}
      catch(e){return [e.name,e.message,log]}`,
  ]) {
    const src=`export function f(n){${body}}`,expected=oracle(src).f
    for (const optimize of levels(0,1,2,3,'size')) {
      const f=jz(src,{optimize}).exports.f
      for (const n of [0,0,7,-1,0]) is(f(n),expected(n),`O${optimize}, n=${n}: ${body}`)
    }
  }
  const src=`export function f(n){return Object.assign({seed:n},{x:n+1})}`
  for (const optimize of levels(0,1,2,3,'size'))
    ok(!compile(src,{optimize,wat:true}).includes('$__dyn_set'),`closed anonymous target stores slots O${optimize}`)
  const retained=`const kept=[];export function f(n){const out=Object.assign({},{x:n});kept.push(out);return kept.map(v=>v.x)}`
  for (const optimize of levels(0,1,2,3,'size')) {
    const f=jz(retained,{optimize}).exports.f,expected=oracle(retained).f
    for (const n of [0,0,7,-1,0]) is(f(n),expected(n),`retained copies O${optimize}, n=${n}`)
  }
})

test('Object.assign target planning preserves observable and conditional key sets', () => {
  for (const body of [
    `const target={seed:1};const out=Object.assign(target,{get a(){return Object.keys(target).join()}},{b:2});return [out.a,Object.keys(out)]`,
    `let held;const out=Object.assign(held={seed:1},{get a(){return Object.keys(held).join()}},{b:2});return [out.a,Object.keys(out)]`,
    `let seen='';const out=Object.assign({set a(v){seen=Object.keys(this).join()}},{a:1,b:2});return [seen,Object.keys(out)]`,
    `const source=mode?{x:7}:null;const out=Object.assign({seed:1},source);return [out,Object.hasOwn(out,'x')]`,
    `const source={x:7,y:9};function later(){delete source[mode?'x':'y'];return {z:3}}
      const out=Object.assign({seed:1},source,later());return [out,Object.keys(out)]`,
    `const source={x:7};if(mode)source.extra=9;const out=Object.assign({seed:1},source);return [out,Object.keys(out)]`,
  ]) {
    const src=`export function f(mode){${body}}`,expected=oracle(src).f
    for (const optimize of levels(0,1,2,3,'size')) {
      const f=jz(src,{optimize}).exports.f
      for (const mode of [0,0,1,0,1]) is(f(mode),expected(mode),`O${optimize}, mode=${mode}: ${body}`)
    }
  }
})

// A parameter handed to a builtin, or to a function a value holds, ahead of its other arguments: the list was read as a
// sequence, whose value is its last, and what the callee stores into an object of a known layout went unseen.
test('objects: a property a builtin or a held function defines on a parameter of several kinds', () => {
  for (const src of [
    `const put = (o, k, v) => { Object.defineProperty(o, k, { value: v }) }
export let f = () => { put(() => 1, 'q', 1); const o = { b: 2 }; put(o, 'zz', 5); return o.zz }`,
    `const put = (o, k, v) => { Object.defineProperty(o, k, { value: v }) }, given = (o, p) => { put(o, 'zz', p); return o }
export let f = () => { put(() => 1, 'q', 1); return given({ b: 2 }, { a: 1 }).zz.a }`,
    `const S = [(o, k, v) => { o[k] = v }, (o, k, v) => { o[k] = v + 1 }], put = (g, o, k) => { g(o, k, 7) }
export let f = (i = 0) => { put(S[1], () => 1, 'q'); const o = { b: 2 }; put(S[i], o, 'zz'); return o.zz }`,
  ]) for (const optimize of levels(0, 1, 2, 3, 'size')) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `at ${optimize} of ${src}`)
})

test('objects: literals whose names are indices beside a read of one by name', () => {
  const src = `const dead = { a: 1, b: 2 }; let q = (x) => ({ c: x }), one = (o) => o['1'] + Object.keys(o).join()
export let f = (x = 4) => [one({ 1: 5 }), ({ 1: x })[1], [{ y: x, z: 1 }, { 2: x }, { 0: x }].map(o => Object.keys(o).join() + JSON.stringify(o)).join()]`
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `at ${optimize}`)
})

// (a box of the compiler's own, whose first key was so named, was read through)
test('objects: a first key named `__inner__` is a key', () => {
  const src = `const o = { __inner__: [5, 6], x: 1 }
export let f = () => { const n = o.length, a = o[0]; o[0] = 9; return [a, n, o.x, o[0], JSON.stringify(o)].join() }`
  for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `at ${optimize}`)
})

// An object's slots stand in the order its keys are listed in, the numbers ahead (ECMA-262 10.1.11.1), which is not the
// text's. A member read right off a literal took the slot of its place in the text, and which fields hold whole numbers
// was filed by that place.
test('objects: a key that is a number behind the names', () => {
  for (const src of [
    `const rec = (x) => ({ K: x, L: 'a' + x, 5: 7 })
export let f = () => [({ K: 1, L: 'abcdefgh', 5: 7 }).L.length, ({ K: { b: 2, a: 1, 0: 3 }, 5: 7 }).K.a, ({ K: 1, 3: 4, L: 2 })?.L, rec(4).L, rec(5).K].join()`,
    `const rec = (x) => ({ K: x + 0.25, 5: 3 })
export let f = () => { let s = 0, t = 0; for (const r of [rec(1), rec(2)]) { s += r.K % 1; t += Math.floor(r.K) } return [s, t].join() }`,
  ]) for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `at ${optimize} of ${src}`)
})
