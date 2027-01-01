// A compound update of an object's field (`a[i].x += v`, `p.x++`) stages its receiver in a temp,
// so the receiver is evaluated once. The temp holds the receiver's value: the slot is read through
// it as through the receiver (summary/query.js alias), with no test the plain read `a[i].x` has
// none of, and an exact Number slot takes the sum as it comes (bridge.js storedFieldValue).
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels, onKernel } from './_matrix.js'
import { population } from './_population.js'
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
    // (a key of the run may name the method that writes the slot, and who is handed it calls it with what it likes)
    if (!form.startsWith('a setter') || !more.includes('a read')) is(count(f, /f64\.ne/g), 0, `${form}${more}: no NaN normalized into a Number slot`)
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

// A loop is run as copies (the integral one, the one where a name holds a typed array): in each, a
// module array not yet assigned is tested where the loop reaches it. The copy that runs where it is
// missing read a staged receiver as present, and trapped out of bounds at the speed tier.
const LOOPS = {
  'an update a loop inlines, its key a product': `let ink, W = 0, H = 0
export let dims = (w, h) => { W = w; H = h; return w }
export let resize = (w, h) => { W = w; H = h; ink = new Float32Array(w * h); return w }
const plot = (px, py, a) => { const ix = Math.floor(px), iy = Math.floor(py); if (ix >= 0 && ix < W && iy >= 0 && iy < H) ink[iy * W + ix] += a }
export let f = (n, a) => { for (let i = 0; i < n; i++) plot(i * 0.5, i * 0.25, a); return 1 }
export let sum = () => { let s = 0; for (let i = 0; i < ink.length; i++) s += ink[i]; return s }`,
  'an update under a bound': `let ink, W = 0
export let dims = (w, h) => { W = w; return w }
export let resize = (w, h) => { W = w; ink = new Float32Array(w * h); return w }
export let f = (n, a) => { for (let i = 0; i < n; i++) if (i < W) ink[i] += a; return 1 }
export let sum = () => { let s = 0; for (let i = 0; i < ink.length; i++) s += ink[i]; return s }`,
  'an array that starts as null': `let ink = null, W = 0
export let dims = (w, h) => { W = w; return w }
export let resize = (w, h) => { W = w; ink = new Float32Array(w * h); return w }
export let f = (n, a) => { for (let i = 0; i < n; i++) if (i < W) ink[i] += a; return 1 }
export let sum = () => { let s = 0; for (let i = 0; i < ink.length; i++) s += ink[i]; return s }`,
  'two arrays, one read by the other\'s update': `let ink, out, W = 0
export let dims = (w, h) => { W = w; return w }
export let resize = (w, h) => { W = w; ink = new Float32Array(w * h); out = new Float32Array(w * h); return w }
export let f = (n, a) => { for (let i = 0; i < n; i++) if (i < W) { ink[i] += a; out[i] -= ink[i] * 0.5 } return 1 }
export let sum = () => { let s = 0; for (let i = 0; i < ink.length; i++) s += ink[i] + out[i]; return s }`,
  'a store of a Math call\'s value': `let peak, W = 0
const a = new Float64Array(64)
export let dims = (w, h) => { W = w; for (let i = 0; i < 64; i++) a[i] = (i * 37 % 19) - 9; return w }
export let resize = (w, h) => { W = w; peak = new Float64Array(w * h); return w }
export let f = (n, g) => { for (let i = 0; i < n; i++) if (i < W) peak[i] = Math.max(peak[i], Math.abs(a[i]) * g); return 1 }
export let sum = () => { let s = 0; for (let i = 0; i < peak.length; i++) s += peak[i]; return s }`,
}
const drive = (m) => {
  const out = []
  const step = (fn) => { try { out.push(String(fn())) } catch (e) { out.push(e instanceof TypeError ? 'TypeError' : e?.constructor?.name ?? 'thrown') } }
  step(() => m.f(8, 1)); step(() => m.dims(4, 4)); step(() => m.f(8, 1)); step(() => m.resize(4, 4)); step(() => m.f(8, 1.5)); step(() => m.sum())
  return out.join(', ')
}

test('field update: a loop\'s write through a module array not yet assigned throws a TypeError', () => {
  for (const [name, src] of Object.entries(LOOPS)) {
    const want = drive(oracle(src))
    for (const optimize of levels(0, 2, true, 'speed')) is(drive(run(src, { optimize })), want, `${name} at ${optimize}`)
  }
})

// A call of Math's pure functions writes nothing, so a reference beside one keeps its receiver's
// name and what is proved of it (compile/emit/assignment.js stagedReference); its argument is
// converted to a Number though, and an object's valueOf may replace the receiver: the reference
// is then taken before the call, as the host takes it.
const MATH_BESIDE = {
  'a key: floor of an object whose valueOf replaces the receiver': `let a = [1, 2, 3]
const keep = a, b = [10, 20, 30]
const o = { valueOf() { a = b; return 1 } }
export let f = () => { a[Math.floor(o)] += 5; return keep.join() + '|' + b.join() }`,
  'a right side: abs of such an object': `let a = [1, 2, 3]
const keep = a, b = [10, 20, 30]
const o = { valueOf() { a = b; return 1 } }
export let f = () => { a[1] += Math.abs(o); return keep.join() + '|' + b.join() }`,
  'a plain store: max of such an object': `let a = [1, 2, 3]
const keep = a, b = [10, 20, 30]
const o = { valueOf() { a = b; return 7 } }
export let f = () => { a[1] = Math.max(o, 2); return keep.join() + '|' + b.join() }`,
  'a typed array, the right side replacing it': `let a = new Float64Array([1, 2, 3])
const keep = a, b = new Float64Array([10, 20, 30])
const o = { valueOf() { a = b; return 1 } }
export let f = () => { a[1] += Math.abs(o); return keep.join() + '|' + b.join() }`,
  'a typed array, a valueOf changing a name of the key': `let a = new Float64Array([1, 2, 3]), k = 0
const o = { valueOf() { k = 2; return 1 } }
export let f = () => { a[k] += Math.abs(o); a[Math.floor(o) + k] += 100; return a.join() + '|' + k }`,
  'a field, the right side replacing the object': `let p = { x: 1 }
const keep = p, q = { x: 10 }
const o = { valueOf() { p = q; return 1 } }
export let f = () => { p.x += Math.abs(o); return keep.x + '|' + q.x }`,
}

test('field update: a Math call that converts an object leaves the reference as it was taken', () => {
  for (const [name, src] of Object.entries(MATH_BESIDE)) {
    const want = oracle(src).f()
    for (const optimize of levels(0, 2, 3, 'speed')) is(run(src, { optimize }).f(), want, `${name} at ${optimize}`)
  }
})

test('field update: a store of a Math call\'s value keeps its receiver\'s name, and the loop its lanes', () => {
  if (onKernel()) return
  const src = `let peak
const a = new Float64Array(64)
export let reset = (n) => { peak = new Float64Array(n); for (let i = 0; i < 64; i++) a[i] = (i * 37 % 19) - 9; return n }
export let f = (n) => { for (let i = 0; i < n; i++) peak[i] = Math.max(peak[i], Math.abs(a[i])); return peak[n - 1] }`
  ok(count(funcWat(wat(src, { optimize: 'speed' }), 'f'), /f64x2\./g) > 0, 'the loop runs two lanes at a time')
  const host = oracle(src), m = run(src, { optimize: 'speed' })
  host.reset(48); m.reset(48)
  for (const n of [1, 7, 16, 33, 48]) is(m.f(n), host.f(n), `the first ${n}`)
})

// The reference of a step and of a compound update is evaluated once, the receiver ahead of the key (ECMA-262 13.4.2.1,
// 13.15.2), whatever moves the calls in it: a step stood in the tree as the store of its own sum, and where the speed
// tier spliced the calls, those of both copies ran.
const HELD = `let n = 0, xs = [3, 4], ys = [30, 40]
class C { constructor(w) { this.w = w } }
const c = new C(3), o = { w: 3, v: 5 }, t = new Float64Array([3, 4]), g = { get o() { n++; return o } }
const mk = () => { n++; return c }, mo = () => { n++; return o }, at = () => { n++; return 1 }, arr = () => { n++; return xs }, ta = () => { n++; return t }
const name = (i) => { n++; return i ? 'w' : 'v' }, swap = () => { n++; const q = xs; xs = ys; ys = q; return 0 }
const reset = () => { n = 0; xs = [3, 4]; ys = [30, 40]; c.w = 3; o.w = 3; o.v = 5; t[0] = 3; t[1] = 4 }
const all = (v) => [v, n, c.w, o.w, o.v, ...xs, ...ys, ...t].join()
`
const REFERENCE = {
  'a field of a call': 'mk().w', 'a field of a call that answers a literal': 'mo().w', 'an element at a call': 'xs[at()]', 'an element of a call': 'arr()[1]', 'an element of a call at a call': 'arr()[at()]',
  'a typed element at a call': 't[at()]', 'a typed element of a call': 'ta()[1]', 'a name a call gives': 'o[name(i)]', 'a field behind a getter': 'g.o.w',
  'an element at a call that moves the array': 'xs[swap()]', 'an element at a key that writes the array\'s name': 'xs[(xs = ys, 0)]', 'an element at what a pop gives': 't[[0, 1].pop()]',
}
const UPDATE = {
  'a step': r => `${r}++; return all(0)`, 'a step in an arm': r => `if (i < 9) ${r}--; return all(0)`, 'a step of each round': r => `for (let k = 0; k < 3; k++) ${r}++; return all(0)`, 'a step as a loop\'s own': r => `for (let k = 0; k < 3; ${r}--) k++; return all(0)`,
  'an old value': r => `const v = ${r}++; return all(v)`, 'a new value': r => `const v = --${r}; return all(v)`, 'an argument': r => `return all(${r}--)`, 'a sum': r => `${r} += 2; return all(0)`, 'a logical assignment': r => `${r} ||= 2; return all(0)`, 'a logical assignment that stores': r => `${r} &&= 2; return all(0)`,
}
const updates = Object.entries(UPDATE).flatMap(([how, update]) => Object.entries(REFERENCE).map(([what, r]) => ({ name: `${how}: ${what}`, args: [[1]], src: `${HELD}export let f = (i) => { reset(); ${update(r)} }` })))
test('field update: the reference of a step and of a compound update is evaluated once', () =>
  population('field update, one evaluation', updates, { configs: levels(0, 1, true, 3), own: ['n', 'xs', 'ys', 'C', 'c', 'o', 't', 'g', 'mk', 'mo', 'at', 'arr', 'ta', 'name', 'swap', 'reset', 'all'], chunk: 12 }))
