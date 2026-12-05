// A member call through a receiver of several construction sites hands each site's closure what
// the call reads of that site: the receiver and its fields (`t.fn(t.v, t.record)`), not those of
// every site together (summary/index.js `receiverArgs`, `method`). Each program is run against
// Node. The records hold `count` and `step` at another place in each class, so a closure typed
// for its own site's record that met another's would read other slots and answer otherwise.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { onKernel } from './_matrix.js'
import { oracle, jz, compile } from './util.js'

const same = (src, calls = [[0], [1], [3], [10]], name = 'run') => {
  const want = oracle(src)[name], got = jz(src).exports[name]
  for (const a of calls) is(got(...a), want(...a), `${name}(${a.join(', ')})`)
}
// A closure that may meet several layouts tests which it has at each read: the module is larger.
// The same call with the argument read another way (`(0, t.record)`, the same value) is the measure.
const bytes = (src) => compile(src, { optimize: true }).length

const RECORDS = `class A { constructor() { this.count = 3; this.step = 2 } }
class B { constructor() { this.step = 5; this.pad = 0; this.count = 1 } }
class C { constructor() { this.a = 0; this.step = 7; this.count = 100; this.b = 0 } }
class Task { constructor(fn, record, v) { this.fn = fn; this.record = record; this.v = v } }
`
const CLOSURES = [
  '(k, r) => { r.count += r.step; return r.count + k }',
  '(k, r) => { r.count = (r.count + r.step) % 9; return r.count * k }',
  '(k, r) => { r.step++; r.count -= r.step; return r.count - k }']
// Each task made by its own `new` and bound to a name: three construction sites.
const NAMED = RECORDS + `const make = () => {
  const t0 = new Task(${CLOSURES[0]}, new A(), 1)
  const t1 = new Task(${CLOSURES[1]}, new B(), 2)
  const t2 = new Task(${CLOSURES[2]}, new C(), 3)
  return [t0, t1, t2]
}
`
// The same tasks, each `new` an element of the array: one site for the three yet, their closures
// and records one field each (32,725 bytes for the first program below where NAMED makes 2,215).
const ELEMENTS = RECORDS + `const make = () => [new Task(${CLOSURES[0]}, new A(), 1), new Task(${CLOSURES[1]}, new B(), 2), new Task(${CLOSURES[2]}, new C(), 3)]
`
const LOOP = (call, pre = '') => `export let run = (n) => { const ts = make(); let s = 0; for (let i = 0; i < n; i++) { ${pre}let t = ts[i % 3]; s += ${call} } return s }`

test('receiver arguments: each closure takes its own task\'s record', () => {
  const src = NAMED + LOOP('t.fn(t.v, t.record)')
  same(src)
  same(ELEMENTS + LOOP('t.fn(t.v, t.record)'))
  // (an optional call goes through the general form of a call: 16,970 bytes where the plain call makes 2,272)
  same(NAMED + LOOP('(t.fn?.(t.v, t.record) ?? 0)'))
  if (onKernel()) return
  const other = NAMED + LOOP('t.fn(t.v, (0, t.record))')
  same(other)
  ok(bytes(src) < bytes(other), `a record of one layout is read at its places (${bytes(src)} bytes, ${bytes(other)} read another way)`)
})

test('receiver arguments: the receiver itself, of two classes with a field of one name', () => {
  const src = `class P { constructor(fn) { this.fn = fn; this.x = 5; this.y = 1 } }
class Q { constructor(fn) { this.y = 3; this.pad = 1; this.x = 7; this.fn = fn } }
export let run = (n) => {
  const p = new P((o, k) => o.x + k * o.y), q = new Q((o, k) => o.x * k + o.y)
  const os = [p, q]
  let s = 0
  for (let i = 0; i < n; i++) { const o = os[i & 1]; s += o.fn(o, i) }
  return s
}`
  same(src, [[0], [1], [2], [9]])
  const other = src.replace('o.fn(o, i)', 'o.fn((0, o), i)')
  same(other, [[0], [1], [2], [9]])
  if (!onKernel()) ok(bytes(src) < bytes(other), `each closure reads its own class (${bytes(src)} bytes, ${bytes(other)} handed another way)`)
})

test('receiver arguments: an argument that assigns the receiver hands the new one\'s record', () => {
  // the callee is read of the first task, then the binding moves: the record is the second's,
  // and the first's closure meets a record of another class
  same(NAMED + LOOP('t.fn((t = ts[(i + 1) % 3]).v, t.record)'))
})

test('receiver arguments: a call among the arguments that moves the receiver hands the new one\'s record', () => {
  // `cur` is the module's, and `step` assigns it while the arguments run
  same(NAMED + `let cur = null, all = null
const step = (i) => { cur = all[(i + 2) % 3]; return i }
export let run = (n) => { all = make(); let s = 0; for (let i = 0; i < n; i++) { cur = all[i % 3]; s += cur.fn(step(i), cur.record) } return s }`)
})

test('receiver arguments: another object\'s field is that object\'s', () => {
  same(NAMED + LOOP('t.fn(t.v, u.record)', 'const u = ts[(i + 1) % 3]; '))
})

test('receiver arguments: a closure two tasks share takes both records, a field stored again its new record', () => {
  same(RECORDS + `export let run = (n) => {
  const bump = (k, r) => { r.count += r.step; return r.count + k }
  const t0 = new Task(bump, new A(), 1), t1 = new Task(bump, new B(), 2), t2 = new Task((k, r) => r.count * 2 + r.step, new A(), 3)
  const ts = [t0, t1, t2]
  let s = 0
  for (let i = 0; i < n; i++) { const t = ts[i % 3]; s += t.fn(t.v, t.record); if (i === 4) t2.record = new C() }
  return s
}`, [[0], [2], [5], [12]])
})

test('receiver arguments: an optional call\'s arguments are read where they stand', () => {
  // its first argument is a sequence: taken for the call's list, the sequence's second element
  // would stand for the second argument, and the record be typed as the other field's class
  same(RECORDS + `class Pair { constructor(fn, record, alt) { this.fn = fn; this.record = record; this.alt = alt } }
export let run = (n) => {
  const p0 = new Pair((k, r) => { r.count += r.step; return r.count + k.count }, new A(), new B())
  const p1 = new Pair((k, r) => { r.count -= r.step; return r.count * 2 + k.step }, new B(), new C())
  const ps = [p0, p1]
  let s = 0
  for (let i = 0; i < n; i++) { const p = ps[i & 1]; s += p.fn?.((i, p.alt), p.record) ?? 0 }
  return s
}`)
})

test('receiver arguments: a spread among the arguments keeps each closure its own record', () => {
  same(NAMED + LOOP('t.fn(...one, t.record)', 'const one = [i]; '))
})
