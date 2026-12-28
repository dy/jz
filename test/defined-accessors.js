// Accessors an object is given while the program runs: `Object.defineProperty` and
// `defineProperties` with a `get` or a `set` (src/std/objects.js, ECMA-262 20.1.2.4,
// 10.1.6.3 ValidateAndApplyPropertyDescriptor). An accessor is a value in its property's
// own place, so listings, copies and tests of presence serve it as they do any property
// and a read or a store runs it. Every program answers what the host answers.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { compile, jz, oracle } from './util.js'

// Every body its own program (whether one defines an accessor is a fact of the program): { name: body or [head, body] }.
const answers = (group, programs) => {
  for (const [name, p] of Object.entries(programs)) {
    const [head, body] = Array.isArray(p) ? p : ['', p]
    const src = `${head}\nexport let run = () => { ${body} }`, want = oracle(src).run()
    for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.run(), want, `${group}, ${name} at ${optimize}`)
  }
}
const X = `const o = { a: 1 }; Object.defineProperty(o, 'x', { get() { return this.a + 1 }, enumerable: true });`

test('defined accessors: a read runs the getter and a store the setter', () => {
  answers('run', {
    'each read runs it': `const o = {}; let n = 0; Object.defineProperty(o, 'x', { get() { n++; return 41 + n } }); return [o.x, o.x, n].join()`,
    'both read their object': `const o = { a: 1 }; Object.defineProperty(o, 'x', { get: function () { return this.a + 1 }, set: function (v) { this.a = v }, enumerable: true }); o.x = 10; return [o.x, o.a, Object.keys(o).join()].join()`,
    'a store that reads first': `let n = 0; const o = {}; Object.defineProperty(o, 'x', { get() { return n }, set(v) { n = v * 2 } }); o.x = 1; o.x += 3; o.x++; return [o.x, n].join()`,
    'a key the run knows': `const o = { a: 1 }; Object.defineProperty(o, 'x', { get() { return this.a + 5 } }); const g = (o, k) => o[k]; return [g(o, 'x'), g(o, 'a'), g(o, 'n') === undefined].join()`,
    'keys of a loop': `const o = { b: 2 }; for (const k of ['p', 'q']) Object.defineProperty(o, k, { get: () => k + '!', enumerable: true }); let s = ''; for (const k in o) s += k + '=' + o[k] + ';'; return s`,
    'no setter': `const o = {}; Object.defineProperty(o, 'x', { get() { return 1 } }); try { o.x = 5; return 'no' } catch (e) { return [e instanceof TypeError, o.x].join() }`,
    'a getter that throws': `const o = {}; Object.defineProperty(o, 'x', { get() { throw new Error('boom') } }); try { return o.x } catch (e) { return e.message }`,
    'a member of what it gives': `const o = {}; Object.defineProperty(o, 'x', { get() { return { m(a) { return a * 2 } } } }); return o.x.m(4)`,
    'a method it gives': `const o = { k: 3 }; Object.defineProperty(o, 'add', { get() { return function (a) { return a + this.k } } }); return o.add(4)`,
    'undefined': `const o = {}; Object.defineProperty(o, 'x', { get() { return undefined } }); return [o.x === undefined, o.x ?? 'd', o?.x === undefined, 'x' in o].join()`,
    'taken apart': `const o = { deep: {} }; Object.defineProperty(o.deep, 'x', { get() { return 1 } }); const { deep: { x } } = o; return o.deep.x + x`,
    'in a loop': `const o = { n: 0 }; Object.defineProperty(o, 'next', { get() { this.n++; return this.n } }); let s = 0; for (let i = 0; i < 5; i++) s += o.next; return [s, o.n].join()`,
  })
})

test('defined accessors: on whatever holds properties', () => {
  answers('holder', {
    'a function': `const fn = () => 1; Object.defineProperty(fn, 'v', { get() { return 7 }, set(v) { fn.w = v } }); fn.v = 3; return [fn.v, fn.w].join()`,
    'an array': `const a = [1, 2, 3]; Object.defineProperty(a, 'last', { get() { return this[this.length - 1] } }); a.push(9); return [a.last, a.length].join()`,
    'an instance': [`class A { constructor() { this.v = 4; Object.defineProperty(this, 'dbl', { get: () => this.v * 2, set: (x) => { this.v = x } }) } m() { return this.dbl } }`, `const a = new A(); a.dbl = 6; return [a.dbl, a.m(), a.v].join()`],
    'one a constructor function makes': [`function E() { this.l = {}; this.n = 2 } E.prototype.on = function (k, f) { this.l[k] = f; return this }`, `const e = new E(); Object.defineProperty(e, 'size', { get() { return this.n } }); e.n = 5; e.on('a', () => 1); return [e.size, Object.keys(e.l).join()].join()`],
    'the exports a bundler makes': [`const gi = (t, all) => { for (var n in all) Object.defineProperty(t, n, { get: all[n], enumerable: true, configurable: true, set: (v) => all[n] = () => v }) }
let ex = {}; gi(ex, { one: () => 1, two: () => g }); let g = (x) => x * 3`, `ex.one = 5; return [ex.one, ex.two(4), Object.keys(ex).join()].join()`],
  })
})

test('defined accessors: a property defined again', () => {
  answers('again', {
    'over a value': `const o = { x: 3 }; Object.defineProperty(o, 'x', { get() { return 9 } }); return o.x + o['x']`,
    'by a value': `const o = {}; Object.defineProperty(o, 'x', { get() { return 1 }, set(v) {}, configurable: true }); Object.defineProperty(o, 'x', { value: 5, configurable: true, writable: true }); const a = o.x; o.x = 6; return [a, o.x].join()`,
    'by its other half': `const o = {}; let s = 1; Object.defineProperty(o, 'x', { get() { return s }, configurable: true }); Object.defineProperty(o, 'x', { set(v) { s = v }, configurable: true }); o.x = 8; return o.x`,
    'deleted': `const o = {}; Object.defineProperty(o, 'x', { get() { return 1 }, configurable: true }); delete o.x; o.x = 3; return [o.x, Object.keys(o).join()].join()`,
    'several at once': `const o = {}; Object.defineProperties(o, { a: { get() { return 1 }, enumerable: true }, b: { value: 2, enumerable: true } }); return [o.a, o.b, o.a + o.b].join()`,
  })
})

test('defined accessors: a copy holds what the getter gives, a listing what may be listed', () => {
  answers('copy', {
    'JSON, values, entries': `${X} return [JSON.stringify(o), Object.values(o).join(), JSON.stringify(Object.entries(o))].join()`,
    'a spread and an assign': `${X} const p = { ...o }, q = Object.assign({ z: 0 }, o); o.a = 9; return [p.x, q.x, o.x, JSON.stringify(p), JSON.stringify(q)].join()`,
    'a rest': `${X} const { x, ...rest } = o; const { a, ...r2 } = o; return [x, JSON.stringify(rest), JSON.stringify(r2)].join()`,
    'an unlisted one': `const o = { a: 1 }; Object.defineProperty(o, 'x', { get() { return this.a }, configurable: true }); return [Object.keys(o).join(), 'x' in o, o.hasOwnProperty('x'), JSON.stringify(o), Object.getOwnPropertyNames(o).join()].join()`,
    'a spread passes an unlisted one over': `${X} Object.defineProperty(o, 'h', { get() { return 5 } }); const p = { ...o }; o.a = 9; return [p.x, p.h === undefined, o.h, Object.keys(p).join(), 'h' in p].join()`,
    'over a listed value': `const o = { a: 1, x: 2 }; Object.defineProperty(o, 'x', { get() { return this.a + 1 } }); const p = { ...o, z: 4 }; o.a = 9; return [p.x, o.x, p.z, JSON.stringify(p)].join()`,
    'its descriptor': `${X} const d = Object.getOwnPropertyDescriptor(o, 'x'), e = Object.getOwnPropertyDescriptor(o, 'a'); return [typeof d.get, d.get.call({ a: 4 }), d.set === undefined, d.enumerable, d.configurable, e.value, e.writable, Object.getOwnPropertyDescriptor(o, 'n') === undefined].join()`,
  })
})

test('defined accessors: a member of `Object` under a name of its own', () => {
  answers('named', {
    'taken apart': [`var { defineProperty: bc, getOwnPropertyDescriptor: gd, keys: ks } = Object`, `const o = { q: 1 }; bc(o, 'z', { get() { return this.q * 7 }, enumerable: !0 }); return [o.z, ks(o).join(), gd(o, 'z').enumerable, gd(o, 'nope') === undefined].join()`],
    'beside others': [`var Bc = Object.create, { defineProperty: bc, getOwnPropertyNames: Mc } = Object`, `const o = Bc({}); o.q = 1; bc(o, 'z', { get() { return this.q * 7 }, enumerable: !0 }); return [o.z, Mc(o).join()].join()`],
    'held by an array': `const fs = [Object.defineProperty]; const o = { q: 1 }; fs[0](o, 'z', { get() { return this.q * 7 } }); return o.z`,
    'a member of Math': [`var { min, max: mx } = Math`, `const a = [3, 1]; return min(a[0], a[1]) + mx(...a) * 10`],
    'handed a getter by a function': `const m = {}; const h = (name, get) => { Object.defineProperty(m, name, { get, enumerable: true }) }; h('aa', () => 1); h('bb', () => 2); return m.aa + m.bb + m['a' + 'a']`,
  })
})

test('a property a program defines or names while it runs is among the values and the entries', () => {
  answers('values', {
    'defined': `const o = { a: 1 }; Object.defineProperty(o, 'x', { value: 2, enumerable: true }); return [Object.values(o).join(), Object.entries(o).join(), Object.keys(o).join()].join('|')`,
    'stored': `const o = { a: 1 }; const g = (o, k, v) => { o[k] = v }; g(o, 'x', 2); return [Object.values(o).join(), Object.entries(o).join(), Object.keys(o).join()].join('|')`,
  })
})

test('defined accessors: a program that defines none holds none of what serves them', () => {
  const plain = compile(`export let f = () => { const o = { a: 1 }; Object.defineProperty(o, 'x', { value: 2, enumerable: true }); return o.x }`, { wat: true })
  ok(!/__o_|__Accessor/.test(plain), 'no accessor code')
})

// What a bundler writes for a module's exports: a getter a name, defined by a function that holds `Object.defineProperty`.
test('defined accessors: the exports a bundler defines', () => {
  const by = 'var bc = Object.defineProperty;', all = 'var Gi = (e, t) => { for (var r in t) bc(e, r, { get: t[r], enumerable: !0 }) };'
  const asked = 'export let f = () => JSON.stringify([Vs.Blob, Vs.Fe, Object.keys(Vs)])', proto = 'function P() {} P.prototype.q = 1;'
  const rows = [
    `var PP = Object.create; var { getPrototypeOf: MP, defineProperty: bc, getOwnPropertyNames: O2, getOwnPropertyDescriptor: BP } = Object, zv = Object.prototype.hasOwnProperty;
var HP = (e) => e; function GP(e, t) { this[e] = HP.bind(null, t) } var Gi = (e, t) => { for (var r in t) bc(e, r, { get: t[r], enumerable: !0, configurable: !0, set: GP.bind(t, r) }) };
var Vs = {}; Gi(Vs, { Blob: () => $P, Fe: () => 7 }); var $P = 3; ${asked}`,
    `${by} ${proto} ${all} var Vs = {}; Gi(Vs, { Blob: () => 4, Fe: () => 7 }); ${asked}`,
    `${by} ${all} var Vs = {}; Gi(Vs, { Blob: () => 4, Fe: () => 7 }); ${asked}`,
    `${proto} var Gi = (e, t) => { for (var r in t) Object.defineProperty(e, r, { get: t[r], enumerable: !0 }) }; var Vs = {}; Gi(Vs, { Blob: () => 4, Fe: () => 7 }); ${asked}`,
    `${by} ${proto} let Vs = {}; bc(Vs, 'Blob', { get: () => 4, enumerable: !0 }); let k = 'Fe'; bc(Vs, k, { get: () => 5, enumerable: !0 }); ${asked}`,
    `${by} const Vs = {}; const G = (e, t) => { for (const r of ['Blob']) bc(e, r, { get: () => 4, enumerable: !0 }) }; G(Vs, 0); ${asked}`,
    `${by} const Vs = {}; const G = (e, t) => { const r = Object.keys(t)[0], g = t[r]; bc(e, r, { get: g, enumerable: !0 }) }; G(Vs, { Blob: () => 4 }); ${asked}`,
    `const d = Object.defineProperty, n = Object.getOwnPropertyNames;
const mk = () => { const t = d({}, 'x', { value: 3, enumerable: true }); d(t, 'y', { value: 4 }); d(t, 'z', { value: 5, enumerable: !0 }); return t }
export let f = () => { const t = mk(); return JSON.stringify([t.x, t.y, t.z, n(t)]) }`,
    `const d = Object.defineProperty, m = d({}, '__esModule', { value: !0 }); export let f = () => JSON.stringify([typeof m, m.__esModule])`,
  ]
  for (const src of rows) for (const optimize of levels(0, 2, 3)) is(jz(src, { optimize }).exports.f(), oracle(src).f(), `at ${optimize} of ${src}`)
})
