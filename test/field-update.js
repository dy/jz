// A compound update of an object's field (`a[i].x += v`, `p.x++`) stages its receiver in a temp,
// so the receiver is evaluated once. The temp holds the receiver's value: the slot is read through
// it as through the receiver (summary/query.js alias), with no test the plain read `a[i].x` has
// none of, and an exact Number slot takes the sum as it comes (bridge.js storedFieldValue).
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, onKernel } from './_matrix.js'
import { funcWat, oracle, run, wat } from './util.js'

const walk = `const a = []
for (let i = 0; i < 100; i++) a.push(new V(i, i * 2))
export let f = () => { let s = 0; for (let i = 0; i < a.length; i++) { a[i].x += 0.5; s += a[i].x + a[i].y } return s }`
const CLASSES = {
  plain: `class V { constructor(x, y) { this.x = x; this.y = y } }`,
  defaults: `class V { constructor(x = 0, y = 0) { this.x = x; this.y = y } }`,
  'a setter never called': `class V { constructor(x, y) { this.x = x; this.y = y }
  fromArray(q, o) { this.x = q[o]; this.y = q[o + 1]; return this } }`,
  'a setter called': `class V { constructor(x, y) { this.x = x; this.y = y }
  set(x, y) { this.x = x; this.y = y; return this } }
const t = new V(0, 0); t.set(1, 2)`,
}
// A reader or a writer of the class by a computed key: the slot's carrier is the slot's, whoever else reads.
const KEYED = {
  '': '',
  ', a read by a computed key beside it': `export let get = (i, k) => a[i][k]\n`,
  ', a Number stored by a computed key beside it': `export let put = (i, k) => { a[i][k] = 1.5; return 0 }\n`,
}
// undefined's box, the value a read answers for a missing field (ir/sentinels.js UNDEF_NAN)
const MISSING = /0x7FF8000200000000/g
const count = (text, re) => (text.match(re) || []).length

test('field update: the staged receiver\'s slot is read and written as the receiver\'s', () => {
  if (onKernel()) return
  for (const [form, cls] of Object.entries(CLASSES)) for (const [more, keyed] of Object.entries(KEYED)) {
    const f = funcWat(wat(cls + '\n' + walk.replace('export let f', keyed + 'export let f'), { optimize: 'speed' }), 'f')
    is(count(f, MISSING), 0, `${form}${more}: no test for a missing field`)
    is(count(f, /\(select/g), 0, `${form}${more}: no choice of a value`)
    is(count(f, /f64\.ne/g), 0, `${form}${more}: no NaN normalized into a Number slot`)
  }
})

// What a staged receiver's slot may hold decides the update, as it decides the plain read.
const UPDATES = {
  'a field undefined in one object': `class V { constructor(x, y) { this.x = x; this.y = y } }
const a = []
for (let i = 0; i < 4; i++) a.push(new V(i, i * 2))
a.push(new V(undefined, 1))
export let f = () => { let s = 0; for (let i = 0; i < a.length; i++) { a[i].x += 0.5; s += (a[i].x === a[i].x ? a[i].x : 1000) + a[i].y } return s }`,
  'a field a missing element was stored into': `class V { constructor(x, y) { this.x = x; this.y = y } }
const a = [], q = [1]
for (let i = 0; i < 4; i++) a.push(new V(i, i * 2))
const v = new V(0, 0); v.x = q[5]; a.push(v)
export let f = () => { let s = 0; for (let i = 0; i < a.length; i++) { a[i].x += 0.5; s += (a[i].x === a[i].x ? a[i].x : 1000) + a[i].y } return s }`,
  'a field null was stored into': `class V { constructor(x, y) { this.x = x; this.y = y } }
const a = []
for (let i = 0; i < 4; i++) a.push(new V(i, i * 2))
a.push(new V(null, 1))
export let f = () => { let s = 0; for (let i = 0; i < a.length; i++) { a[i].x += 0.5; s += a[i].x + a[i].y } return s }`,
  'two shapes, one without the field': `const a = []
for (let i = 0; i < 4; i++) a.push(i & 1 ? { x: i, y: 2 } : { y: 3 })
export let f = () => { let s = 0; for (let i = 0; i < a.length; i++) { a[i].x += 0.5; s += (a[i].x === a[i].x ? a[i].x : 1000) + a[i].y } return s }`,
  'a postfix increment and a product': `class V { constructor(x, y) { this.x = x; this.y = y } }
const a = []
for (let i = 0; i < 5; i++) a.push(new V(i, i * 2))
a.push(new V(undefined, 7))
export let f = () => { let s = 0; for (let i = 0; i < a.length; i++) { const o = a[i].x++; a[i].y *= 1.5; s += (o === o ? o : 500) + (a[i].x === a[i].x ? a[i].x : 1000) + a[i].y } return s }`,
  'a receiver the right side replaces': `class V { constructor(x) { this.x = x } }
let p = new V(1), q = new V(undefined)
const swap = () => { const t = p; p = q; q = t; return 2 }
export let f = () => { p.x += swap(); p.x += swap(); return (p.x === p.x ? p.x : 1000) + (q.x === q.x ? q.x : 2000) }`,
  'a nested receiver': `class V { constructor(x) { this.x = x } }
class W { constructor(v) { this.v = v } }
const a = []
for (let i = 0; i < 4; i++) a.push(new W(new V(i)))
a.push(new W(new V(undefined)))
export let f = () => { let s = 0; for (let i = 0; i < a.length; i++) { a[i].v.x -= 0.25; s += a[i].v.x === a[i].v.x ? a[i].v.x : 1000 } return s }`,
  'a string field': `class V { constructor(x) { this.x = x } }
const a = [new V('a'), new V(1), new V(undefined)]
export let f = () => { let s = ''; for (let i = 0; i < a.length; i++) { a[i].x += 1; s += a[i].x + ',' } return s }`,
  'two updates of one temp\'s name in two closures': `class V { constructor(x) { this.x = x } }
class S { constructor(x) { this.x = x } }
const a = [new V(1), new V(2)], b = [new S('s'), new S(undefined)]
const g = (i) => { a[i].x += 0.5; return a[i].x }, h = (i) => { b[i].x += 1; return b[i].x }
export let f = () => g(0) + ',' + h(0) + ',' + g(1) + ',' + h(1)`,
}

test('field update: a compound update answers as the host does, whatever the slot holds', () => {
  for (const [name, src] of Object.entries(UPDATES)) {
    const want = oracle(src).f()
    for (const optimize of levels(0, 2, 3, 'speed')) is(run(src, { optimize }).f(), want, `${name} at ${optimize}`)
  }
})

// A NaN whose bits spell a box (undefined's, a pointer's), read off a typed array and summed into
// an exact Number slot, stays in the slot as it came: every reader of the slot answers a Number.
const payload = (keyed) => `const f = new Float64Array(1), u = new Uint32Array(f.buffer)
class P { constructor(x, y) { this.x = x; this.y = y } }
const ps = [new P(1, 2), new P(3, 4)]
${keyed}export let set = (hi, lo) => { u[1] = hi; u[0] = lo; for (let i = 0; i < ps.length; i++) { ps[i].x = i + 1; ps[i].x += f[0] } return ps.length }
export let how = (k) => {
  const p = ps[0], o = { ...p }, { x } = p
  let seen = ''
  for (const key in p) seen += key + ':' + typeof p[key] + ','
  return [typeof p.x, typeof p[k], typeof x, typeof o.x, typeof Object.values(p)[0], JSON.stringify(p), seen, String(p[k]), p[k] === undefined, p[k] == null, p.x !== p.x].join('|')
}`
const HIGH = [0x7FF80000, 0x7FF80001, 0x7FF80002, 0x7FF80003, 0x7FF90000, 0x7FFA0000, 0x7FFB0001, 0x7FFC0000, 0x7FFD0010, 0x7FFE0000, 0x7FFF0000, 0xFFF80002, 0xFFFA0000]

test('field update: a NaN\'s payload summed into a Number slot reads as a Number', () => {
  for (const [form, keyed] of [['read by a computed key', ''], ['a Number stored by a computed key too', `export let put = (k) => { ps[1][k] = 2.5; return ps[1][k] }\n`]]) {
    const src = payload(keyed), host = oracle(src)
    for (const optimize of levels(0, 2, 3, 'speed')) {
      const m = run(src, { optimize })
      for (const hi of HIGH) for (const lo of [0, 16]) {
        host.set(hi, lo); m.set(hi, lo)
        is(m.how('x'), host.how('x'), `${form}, bits ${hi.toString(16)}:${lo} at ${optimize}`)
      }
    }
  }
})

// The temp answers for the receiver's presence too. A receiver that is missing when the update runs
// throws a TypeError before anything is read or written (ES GetValue): through the temp the store
// wrote where the missing value's bits pointed (`ps[i + 2].x += a` answered), a typed array's trapped.
const MISSING_RECEIVERS = {
  'an object out of a list, past its end': `const ps = [{ x: 1 }, { x: 2 }]
export let init = (n) => n
export let f = (i, a) => { ps[i + 2].x += a; return 1 }`,
  'a typed array out of a list, past its end': `const chans = [new Float64Array(4), new Float64Array(4)]
export let init = (n) => n
export let f = (i, a) => { chans[i + 2][0] += a; return 1 }`,
  'an increment of an object out of a list': `const ps = [{ x: 1 }, { x: 2 }]
export let init = (n) => n
export let f = (i, a) => { ps[i + 2].x++; return 1 }`,
  'a typed array global not yet assigned, the key a product': `let ink, W = 4
export let init = (n) => { ink = new Float32Array(n); return n }
export let f = (i, a) => { ink[i * W + 1] += a; return ink[i * W + 1] }`,
  'an object global not yet assigned': `let p
export let init = (n) => { p = { x: n, y: 1 }; return n }
export let f = (i, a) => { p.x += a; return p.x }`,
}
const attempt = (m) => {
  const once = () => { try { return 'answers ' + m.f(0, 1.5) } catch (e) { return 'throws ' + (e instanceof TypeError ? 'TypeError' : e?.constructor?.name) } }
  const before = once()
  m.init(8)
  return before + ', then ' + once()
}

test('field update: a receiver missing when the update runs throws a TypeError', () => {
  for (const [name, src] of Object.entries(MISSING_RECEIVERS)) {
    for (const optimize of levels(0, 2, 3, 'speed')) is(attempt(run(src, { optimize })), attempt(oracle(src)), `${name} at ${optimize}`)
  }
})
