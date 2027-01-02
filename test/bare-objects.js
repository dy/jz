// An object of a layout that no store adds a property to and no `delete` reaches is its slots alone
// (module/core/bare.js): no header stands before them, and the runtime's readers of one ask the layout. Every program
// here answers as the host does (the oracle), at every level, whichever of its layouts are bare; the layouts that must
// not be are named.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, onKernel, onWasi } from './_matrix.js'
import { oracle, jz, compile } from './util.js'
import { ctx } from '../src/ctx.js'

const agree = (src, calls) => {
  for (const optimize of levels(0, 1, 2, 3, 'size', 'speed')) {
    const want = oracle(src), got = jz(src, { optimize }).exports
    for (const [name, ...args] of calls) {
      let a, b
      try { a = String(want[name](...args)) } catch (e) { a = 'throws ' + e.constructor.name }
      try { b = String(got[name](...args)) } catch (e) { b = 'throws ' + (e instanceof TypeError ? 'TypeError' : e.constructor.name) }
      ok(a === b, `${name}(${args}) at ${optimize}: ${b} for ${a}`)
    }
  }
}
// The layouts of a program that are bare, each as its names.
const bare = (src) => { compile(src); return ctx.schema.bareSids().map(sid => ctx.schema.list[sid].join()).sort() }
const here = () => !onKernel()

const tree = `class Node { constructor(l, r, v) { this.l = l; this.r = r; this.v = v } sum() { return this.v + (this.l ? this.l.sum() : 0) + (this.r ? this.r.sum() : 0) } }
const make = (d) => d ? new Node(make(d - 1), make(d - 1), d) : new Node(null, null, 1)
export let sum = (d) => make(d).sum()`

test('bare objects: a closed layout has no header, and a node takes its fields\' bytes', () => {
  agree(tree, [['sum', 0], ['sum', 5], ['sum', 9]])
  if (!here()) return
  is(bare(tree), ['l,r,v'])
  const text = compile(tree, { wat: true, optimize: 0 })
  ok(/call \$__alloc\s*\(i32\.const 24\)/.test(text), 'three fields, 24 bytes')
  ok(!/call \$__alloc_hdr\b/.test(text), 'and no header')
})

// Each: what gives the layout `a,b` a property beside its slots, takes one of them, or hands it to code no one sees.
const open = {
  'a name its layout lacks': `o.extra = 5`,
  'a key only the run knows': `o[key] = 5`,
  'a delete': `delete o.a`,
  'a delete under a key only the run knows': `delete o[key]`,
  'Object.assign': `Object.assign(o, { c: 7 })`,
  'Object.defineProperty': `Object.defineProperty(o, 'c', { value: 7, enumerable: true, writable: true, configurable: true })`,
  'a copy that grows': `{ const c = { ...o }; c[key] = 8; o = c }`,
  'a parameter that grows': `grow(o)`,
  'a parameter of two layouts that grows': `grow(o); grow({ z: 1 })`,
}
for (const [what, act] of Object.entries(open)) test(`bare objects: ${what} is seen, and the objects beside keep their fields`, () => {
  const src = `const grow = (x) => { x.more = 3; return x }
export let run = (key) => {
  const list = []
  for (let i = 0; i < 9; i++) { let o = { a: i, b: 'b' + i }; if (i % 3 === 1) { ${act} } list.push(o) }
  const out = []
  for (const o of list) { out.push(JSON.stringify(o), Object.keys(o).join(), 'a' in o, 'extra' in o, key in o); for (const k in o) out.push(k + o[k]) }
  return out.join(' ')
}`
  agree(src, [['run', 'a'], ['run', 'c'], ['run', 'extra']])
  if (here()) ok(!bare(src).includes('a,b'), 'the layout keeps its header')
})

test('bare objects: every way to ask for a field or the keys answers', () => {
  agree(`const pt = (x, y) => ({ x, y }), seg = (a, b) => ({ a, b, n: 2 })
const any = (i) => [pt(i, i + 1), seg(pt(1, 2), pt(3, 4)), [1, 2], 'ab', { x: 9 }][i]
export let read = (i, k) => String(any(i)[k])
export let has = (i, k) => k in any(i)
export let keys = (i) => Object.keys(any(i)).join()
export let json = (i) => JSON.stringify(any(i))
export let entries = (i) => JSON.stringify(Object.entries(any(i)))
export let each = (i) => { let s = ''; const o = any(i); for (const k in o) s += k + ':' + String(o[k]) + ';'; return s }
export let clone = (i) => { const c = structuredClone(any(i)); return JSON.stringify(c) }
export let spread = (i) => JSON.stringify({ ...any(i), t: 1 })
export let own = (i, k) => Object.prototype.hasOwnProperty.call(any(i), k)
export let put = (i, k) => { const o = any(i); o[k] = 5; return JSON.stringify(o) }`,
  [0, 1, 4].flatMap(i => [...['x', 'y', 'a', 'n', 'q'].flatMap(k => [['read', i, k], ['has', i, k], ['own', i, k]]), ['keys', i], ['json', i], ['entries', i], ['each', i], ['clone', i], ['spread', i], ['put', i, 'x'], ['put', i, 'q']]))
})

test('bare objects: a field is read and stored by a key, a delete in the program reaching another layout', () => {
  const src = `const pts = []
for (let i = 0; i < 6; i++) pts.push({ x: i, y: -i })
export let at = (i, k) => pts[i | 0][k === 'x' ? 'x' : 'y']
export let set = (i, v) => { pts[i | 0].x = v; return pts.map(p => p.x + ',' + p.y).join(' ') }
export let gone = (k) => { const bag = { p: 1, q: 2, r: 3 }; delete bag[k]; return Object.keys(bag).join() + pts[2].x + ('y' in pts[3]) }`
  agree(src, [['at', 2, 'x'], ['set', 2, 7], ['gone', 'q'], ['gone', 'x'], ['at', 2, 'x'], ['at', 2, 'y']])
  if (here()) is(bare(src), ['x,y'])
})

test('bare objects: constants laid out in the data, one inside another', () => {
  const src = `const TABLE = [{ id: 1, at: { x: 1, y: 2 } }, { id: 2, at: { x: 3, y: 4 } }], BY = new Map([[1, { names: ['a', 'b'], n: 2 }], [2, { names: [], n: 0 }]])
export let at = (i) => TABLE[i].id * 100 + TABLE[i].at.x * 10 + TABLE[i].at.y
export let name = (k, i) => BY.get(k)?.names[i] ?? 'none'
export let count = (k) => BY.get(k)?.names.length ?? -1`
  agree(src, [['at', 0], ['at', 1], ['name', 1, 1], ['name', 2, 0], ['name', 3, 0], ['count', 1], ['count', 9]])
})

test('bare objects: the first constant of the data is no null', () => {
  agree(`const hold = []; const o = { has(x) { hold.length = 0; return x }, size: 1 }
    export const run = (n) => { for (let i = 0; i < n; i++) hold.push(o); let t = 0
      for (let i = 0; i < hold.length; i++) { const a = hold[i]; a.has(i); const c = hold[i]; t += c === undefined ? 1 : 2 }
      return t }`, [['run', 1], ['run', 5]])
})

test('bare objects: what the module keeps is held through its compactions, and freed past them', () => {
  const src = `let state = { items: [], last: null, n: 0 }
const item = (i) => ({ i, tag: 't' + i, next: null })
export let step = (i) => {
  const it = item(i); it.next = state.last
  if (i % 7 === 0) it.next = null
  state = { items: state.items.slice(-20).concat([it]), last: it, n: state.n + 1 }
  return state.n
}
export let sum = () => { let s = 0; for (const it of state.items) s += it.i + it.tag.length; let p = state.last, d = 0; while (p) { d += p.i; p = p.next } return s + ':' + d }
export let churn = (n) => { let keep = []; for (let i = 0; i < n; i++) { keep.push({ a: i, b: { c: i * 2, d: [i] } }); if (keep.length > 50) keep = keep.slice(40) } let s = 0; for (const k of keep) s += k.a + k.b.c + k.b.d[0]; return s }`
  for (const optimize of levels(0, 2, 3, 'speed')) {
    const want = oracle(src), { exports: got, memory } = jz(src, { optimize })
    for (let i = 0; i < 3000; i++) { const a = want.step(i), b = got.step(i); if (a !== b) return ok(false, `step ${i} at ${optimize}`) }
    is(got.sum(), want.sum(), `the list, at ${optimize}`)
    is(got.churn(40000), want.churn(40000), `the window, at ${optimize}`)
    const pages = memory.buffer.byteLength >> 16
    for (let i = 0; i < 4; i++) got.churn(40000)
    if (optimize !== 0) is(memory.buffer.byteLength >> 16, pages, `and its rounds take no more memory, at ${optimize}`)
  }
})

test('bare objects: a frame keeps what an escape reaches through one, and no more', () => {
  // The frame's walk (module/core/reach.js) asks the table of the layouts, and nothing else of this program does.
  const src = `const st = { cur: null, n: 0 }
export let f = (n) => { st.cur = { a: [n, { deep: 'v' + n + 'zzzzzzzzzzzzzzzzzzzz' }], b: new Float64Array([n]) }; st.n = n; const t = []; for (let i = 0; i < 1000; i++) t.push([i, i + n]); return t.length }
export let read = () => st.cur.a[0] + ':' + st.cur.a[1].deep + ':' + st.cur.b[0] + ':' + st.n`
  for (const optimize of levels(2, 3)) {
    const { exports: got, memory } = jz(src, { optimize }), want = oracle(src), kept = []
    for (let i = 1; i <= 8; i++) { const used = memory.used; got.f(i); want.f(i); kept.push(memory.used - used); is(got.read(), want.read(), `call ${i} at ${optimize}`) }
    ok(Math.max(...kept.slice(4)) < 1024, `${kept} at ${optimize}`)
  }
})

test('bare objects: a property the compiler itself gives an object is seen', () => {
  // A generator's object bears its maker's mark where the program asks a value for its maker (ECMA-262 27.5.3.1).
  const src = `class K { *g() { yield 1 } *h() { yield 2 } m() { return 1 } }
const asked = (v, g) => { try { return v instanceof g } catch (e) { return e.name } }
export let run = () => { const k = new K(), it = k.g(); return [asked(it, k.g), asked(it, k.h), asked({}, k.g), it.next().value, asked(it, k.g)].join() }`
  agree(src, [['run']])
  if (here()) ok(!bare(src).some(names => names.startsWith('next,')), 'a generator keeps its header')
})

test('bare objects: a promise inside a result reaches the host as one', async () => {
  if (onWasi() || onKernel()) return
  for (const optimize of levels(0, 2, 3)) {
    const { f } = jz(`export let f = (x) => ({ p: Promise.resolve(x), q: 2 })`, { optimize }).exports, r = f(7)
    ok(r.p instanceof Promise, `O${optimize}`)
    is([await r.p, r.q], [7, 2])
  }
})

test('bare objects: an object the host hands in by the same keys is laid out on its own', () => {
  if (onWasi()) return
  const src = `const own = (x, y) => ({ x, y })
export let inside = (n) => { let s = 0; for (let i = 0; i < n; i++) { const p = own(i, 1); s += p.x + p.y } return s }
export let given = (p, k) => { p[k] = 5; delete p.x; return Object.keys(p).join() + ('x' in p) + p.y }
export let back = (p) => p`
  for (const optimize of levels(0, 2, 3, 'speed')) {
    const got = jz(src, { optimize }).exports
    is(got.inside(10), 55)
    is(got.given({ x: 1, y: 2 }, 'z'), 'y,zfalse2')
    is(got.back({ x: 1, y: 2 }), { x: 1, y: 2 })
  }
})

test('bare objects: one handed to the host is read by it', () => {
  const src = `const pt = (x, y) => ({ x, y })
export let make = (x) => pt(x, [pt(x, 1), null])
export let held = (n) => { let s = 0; for (let i = 0; i < n; i++) s += pt(i, i).y; return s }`
  for (const optimize of levels(0, 2, 3)) {
    const got = jz(src, { optimize }).exports
    is(got.make(3), { x: 3, y: [{ x: 3, y: 1 }, null] })
    is(got.held(5), 10)
  }
})

test('bare objects: what the host meets through an Error, a promise, a callback or its console is read by it', async () => {
  const src = `export const cause = () => { throw new Error('no', { cause: { code: 4, at: { line: 2 } } }) }
    export const field = () => { const e = new Error('no'); e.detail = { code: 5, at: [{ line: 3 }] }; throw e }
    class Odd extends Error { constructor(m) { super(m); this.info = { why: m } } }
    export const odd = () => { throw new Odd('x') }
    export const value = () => { throw { code: 6, at: { line: 4 } } }
    export const later = async () => { throw { code: 7, at: { line: 5 } } }
    export const back = (f) => f({ got: { deep: 1 } })
    export const made = () => () => ({ inner: { deep: 2 } })
    export const list = () => new Map([['k', { held: { deep: 3 } }]])
    export const print = () => { console.log({ shown: { deep: { er: 4 } } }, [{ row: 1 }]) }`
  const thrown = (f) => { try { f() } catch (e) { return e } }
  for (const optimize of levels(0, 2, 3)) {
    const e = jz(src, { optimize, host: 'js' }).exports
    is(thrown(e.cause).cause, { code: 4, at: { line: 2 } })
    is(thrown(e.field).detail, { code: 5, at: [{ line: 3 }] })
    is(thrown(e.odd).info, { why: 'x' })
    is(thrown(e.value), { code: 6, at: { line: 4 } })
    is(await e.later().catch(v => v), { code: 7, at: { line: 5 } })
    is(e.back(v => v.got.deep), 1)
    is(e.made()(), { inner: { deep: 2 } })
    is(e.list().get('k'), { held: { deep: 3 } })
    const log = console.log, out = []
    console.log = (...a) => out.push(JSON.stringify(a))
    try { e.print() } finally { console.log = log }
    is(out, ['[{"shown":{"deep":{"er":4}}},[{"row":1}]]'])
  }
})
