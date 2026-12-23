// A tag test of a discriminated union (`e.type === 'setValue'`) is answered by
// the receiver's layout where the summary lists every construction site the
// receiver's objects come from and each site's slot only ever took string
// literals (summary slotLiteralsOfExpr, emit/comparisons.js emitSlotLiteralEq):
// a layout that stored only the literal is true, one that never stored it is
// false, and a layout that stored it beside other strings keeps the compare.
// A store of any other value, a computed-key store, a copy into the object, a
// getter of the name and a host that sees the objects each keep the compare.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { belowOpt, levels, onWasi } from './_matrix.js'
import { funcWat, oracle, wat, jz, compile, compileInProcess } from './util.js'
import { ctx } from '../src/ctx.js'
import { NUMBER } from '../src/summary/kind.js'

const agrees = (src, args, label) => {
  const host = oracle(src)
  for (const optimize of levels(0, 2, 3, 'size')) {
    const mod = jz(src, { optimize }).exports
    for (const name of Object.keys(host)) for (const a of args) {
      const want = host[name](...a), got = mod[name](...a)
      ok(Object.is(want, got), `${label}: ${name}(${a}) at ${optimize}: ${String(got)} for ${String(want)}`)
    }
  }
}

// Four tags over three layouts: the two ramps share one.
const events = `const setValue = (v, t) => ({ startTime: t, type: 'setValue', value: v })
const expRamp = (v, t, i) => ({ endTime: t, insertTime: i, type: 'exponentialRampToValue', value: v })
const linRamp = (v, t, i) => ({ endTime: t, insertTime: i, type: 'linearRampToValue', value: v })
const target = (v, t, c) => ({ startTime: t, target: v, timeConstant: c, type: 'setTarget' })
const mk = (k) => k % 4 === 0 ? setValue(k, k) : k % 4 === 1 ? expRamp(k, k + 1, k) : k % 4 === 2 ? linRamp(k, k + 2, k) : target(k, k + 3, 0.5)
`

const guards = `${events}
const isCancel = (e) => e.type === 'cancelAndHold'
const isExp = (e) => e.type === 'exponentialRampToValue'
const isLin = (e) => e.type === 'linearRampToValue'
const isSet = (e) => e.type === 'setValue'
const timeOf = (e) => {
  if (isCancel(e)) return -1
  if (isExp(e) || isLin(e)) return e.endTime
  return e.startTime
}
const code = (e) => (isSet(e) ? 1 : 0) + (e.type !== 'setTarget' ? 10 : 0) + ('linearRampToValue' == e.type ? 100 : 0) + (e.type != 'nothing' ? 1000 : 0)
export let times = (n) => { const list = []; for (let i = 0; i < 8; i++) list.push(mk(i + n)); let h = 0; for (let i = 0; i < list.length; i++) h = h * 7 + timeOf(list[i]); return h }
export let codes = (n) => { let h = 0; for (let i = 0; i < 8; i++) h = h * 3 + code(mk(i + n)); return h }`

test('tag literals: guards over a closed union of literal shapes', () => agrees(guards, [[0], [1], [2], [3]], 'guards'))

test('tag literals: what keeps the compare', () => {
  agrees(`${events}
export let relabel = (n) => { const e = mk(n); if (n > 1) e.type = 'setValue'; return (e.type === 'setValue' ? 1 : 0) + (e.type === 'setTarget' ? 10 : 0) }
export let computed = (n) => { const e = mk(n), names = ['setValue', 'other']; e.type = names[n & 1]; return e.type === 'setValue' ? 1 : 0 }
export let keyed = (n) => { const e = mk(n), key = n > 1 ? 'type' : 'value'; e[key] = 'setValue'; return e.type === 'setValue' ? 1 : 0 }
export let assigned = (n) => { const e = mk(n); Object.assign(e, { type: 'setValue' }); return e.type === 'setValue' ? 1 : 0 }
export let copied = (n) => { const e = { ...mk(n) }; return e.type === 'linearRampToValue' ? 1 : 0 }`, [[0], [1], [2], [3]], 'keeps')
})

test('tag literals: a nullish receiver still throws', () => {
  const src = `${events}
const isSet = (e) => e.type === 'setValue'
export let probe = (n) => { const list = [mk(0), mk(1)]; try { return isSet(list[n]) ? 1 : 0 } catch { return -1 } }`
  agrees(src, [[0], [1], [2], [5]], 'nullish')
})

test('tag literals: class instances and getters', () => {
  agrees(`class Circle { constructor(r) { this.kind = 'circle'; this.r = r } }
class Square { constructor(s) { this.kind = 'square'; this.s = s } }
class Named { constructor(k) { this.kind = k } }
let reads = 0
class Lazy { get kind() { reads++; return 'circle' } }
const shapes = (n) => [new Circle(n), new Square(n + 1), { kind: 'circle', r: 2 }]
export let classes = (n) => { let h = 0; for (const s of shapes(n)) h = h * 2 + (s.kind === 'circle' ? 1 : 0); return h }
export let named = (n) => { const s = n > 1 ? new Named('circle') : new Circle(n); return s.kind === 'circle' ? 1 : 0 }
export let getter = (n) => { reads = 0; const s = n > 1 ? new Lazy() : new Square(n); const a = s.kind === 'circle'; return reads * 10 + (a ? 1 : 0) }`, [[0], [1], [2], [3]], 'classes')
})

test('tag literals: a tag no layout holds is no compare at all', () => {
  if (belowOpt(2)) return
  // A static string lies in the data as UTF-16, and stays only while a compare reads it.
  const src = `${events}
const list = []
export let add = (n) => { list.push(mk(n)); return list.length }
export let f = () => { let h = 0; for (let i = 0; i < list.length; i++) { const e = list[i]; h = h * 4 + (e.type === 'nothing-of-the-kind' ? 1 : e.type === 'setValue' ? 2 : 3) } return h }`
  for (const optimize of levels(2, 3)) {
    const bytes = Buffer.from(compile(src, { optimize }))
    ok(!bytes.includes(Buffer.from('nothing-of-the-kind', 'utf16le')), `the literal is gone at ${optimize}`)
    const host = oracle(src), mod = jz(src, { optimize }).exports
    for (let n = 0; n < 6; n++) { host.add(n); mod.add(n) }
    ok(mod.f() === host.f(), `f() at ${optimize}: ${mod.f()} for ${host.f()}`)
  }
})

test('tag literals: a host that sees the objects keeps the compare', () => {
  if (onWasi()) return  // wasi: the objects cross to a JS host and back
  // The objects reach the host: their fields may change there.
  const src = `${events}
export let make = (n) => mk(n)
export let isSet = (e) => e.type === 'setValue' ? 1 : 0`
  for (const optimize of levels(0, 2, 3)) {
    const { make, isSet } = jz(src, { optimize }).exports
    const e = make(0)
    ok(isSet(e) === 1, `a made setValue reads true at ${optimize}`)
    ok(isSet({ startTime: 0, type: 'other', value: 1 }) === 0, `a host object of its layout reads its own tag at ${optimize}`)
    throws(() => isSet(undefined), /undefined/, `a missing event throws at ${optimize}`)
  }
})

test('tag literals: an || of tag tests of one read is one test of the set', () => {
  // The two ramps share a layout, which stored both literals: neither compare
  // alone is its answer, their `||` is (emitTagSet), and so is the `&&` of the
  // negations; a nullish event still throws at the first read.
  const guards = `${events}
const isExp = (e) => e.type === 'exponentialRampToValue'
const isLin = (e) => e.type === 'linearRampToValue'
const isRamp = (e) => isExp(e) || isLin(e)
`
  const src = `${guards}
const list = []
export let add = (n) => { list.push(mk(n)); return list.length }
export let ramps = () => { let h = 0; for (const e of list) h = h * 3 + (isRamp(e) ? 1 : 2); return h }
export let flat = () => { let h = 0; for (const e of list) h = h * 3 + (e.type !== 'linearRampToValue' && e.type !== 'exponentialRampToValue' ? 1 : 2); return h }`
  for (const optimize of levels(0, 2, 3, 'size')) {
    const host = oracle(src), mod = jz(src, { optimize }).exports
    for (let n = 0; n < 9; n++) { host.add(n); mod.add(n) }
    ok(mod.ramps() === host.ramps() && mod.flat() === host.flat(), `the set tests at ${optimize}: ${mod.ramps()}, ${mod.flat()} for ${host.ramps()}, ${host.flat()}`)
  }
  agrees(`${guards}
export let probe = (n) => { const l = [mk(1), mk(2), mk(4)]; try { return isRamp(l[n]) ? 1 : 0 } catch { return -1 } }`, [[0], [1], [2], [3]], 'nullish set')
  if (belowOpt(2)) return
  for (const optimize of levels(2, 3)) {
    const text = wat(src, { optimize })
    for (const name of ['ramps', 'flat']) {
      const body = funcWat(text, name)
      ok(body && !/\$__str_eq/.test(body), `${name} compares no string at ${optimize}`)
    }
  }
})

test('tag literals: an object taken apart into locals is asked its field', () => {
  agrees(`const mk = (i) => i % 2 ? { type: 'circle', r: i + 1 } : { type: 'line', a: i, r: 'none' }
const box = (i) => ({ kind: i % 2 ? 'full' : 'empty', item: i % 2 ? mk(i >> 1) : null })
export let one = (i) => { const b = box(i); if (b.kind === 'full') return b.item.type; return 'nothing' }
export let two = (i) => { const b = box(i); if (b.kind !== 'full') return b.item === null ? 'nothing' : 'never'; return b.item.type === 'circle' ? b.item.r : b.item.a }
export let set = (i) => { const b = box(i); return b.kind === 'full' || b.kind === 'half' ? b.item.r : b.kind }`,
  [[0], [1], [2], [3], [5]], 'in locals')
})

// What a test of a tag leaves (summary/index.js `tagged`, flow-types.js refineTag): past it the object is one of the
// layouts that may pass, for the solver and the emitter alike, so an arm reads its fields in place, a field of the
// object is a Number where every layout left holds one, and an arm no layout reaches is not compiled.
const shapesOf = `const mk = (i) => {
  const k = i % 4
  if (k === 0) return { type: 'circle', r: i + 1 }
  if (k === 1) return { w: i + 1, type: 'box', h: 2 }
  if (k === 2) return { h: i, w: 3, depth: 1, type: 'slab' }
  return { type: 'line', a: i, r: 'none' }
}
`
const tagForms = {
  'arms': `export let f = (i) => { const s = mk(i); if (s.type === 'circle') return s.r * 3; else if (s.type === 'box') return s.w * s.h; else if (s.type === 'slab') return s.w * s.h - s.depth; return s.a + s.r }`,
  'guards': `export let f = (i) => { const s = mk(i); if (s.type === 'line') return s.r + s.a; if (s.type !== 'circle' && s.type !== 'box') return s.depth + s.h; if (s.type === 'box') return s.w + s.h; return s.r + 0.5 }`,
  'a choice': `export let f = (i) => { const s = mk(i); if (s.type === 'box' || s.type === 'slab') return s.w * s.h; return s.type + s.r }`,
  'a switch': `export let f = (i) => { const s = mk(i); switch (s.type) { case 'circle': return s.r; case 'box': case 'slab': return s.w + s.h; default: return s.a } }`,
  'a held tag': `export let f = (i) => { const s = mk(i), t = s.type; if (t === 'circle') return s.r; if (t === 'line') return s.a + s.r; return s.w }`,
  'a held tag of another': `export let f = (i) => { let s = mk(i); const t = s.type; s = mk(i + 1); if (t === 'circle') return s.w + s.h; if (t === 'box') return s.h; return typeof s.r }`,
  'an arm that takes another': `export let f = (i) => { let s = mk(i), out = ''; if (s.type === 'circle') { out += s.r; s = mk(i + 1); out += s.w + ':' + s.r } return out + s.type }`,
  'a loop that takes another': `export let f = (i) => { let s = mk(i), out = ''; for (let n = 0; n < 5; n++) { if (s.type === 'line') { out += s.a; s = mk(n); continue } out += s.type + s.w; s = mk(n + 3) } return out }`,
  'a test that takes another': `export let f = (i) => { let s = mk(i); if (s.type === 'circle' && (s = mk(i + 1)).w > 0) return s.type + s.w + s.r; return s.type }`,
  'one the arm writes': `export let f = (i) => { const s = mk(i); if (s.type === 'circle') { s.type = 'line'; if (s.type === 'line') return s.r + 'x' + s.a; return 1 } return s.type === 'line' ? s.a : 2 }`,
  'one a closure writes': `export let f = (i) => { let s = mk(i); const next = () => { s = mk(i + 1) }; if (s.type === 'circle') { next(); return s.type + s.w + s.r } return s.type }`,
  'missing': `export let f = (i) => { const s = i > 5 ? null : mk(i); try { if (s.type === 'circle') return s.r; return s === null ? 1 : 2 } catch { return s === null ? -1 : -2 } }`,
  'optional': `export let f = (i) => { const s = i > 5 ? null : mk(i); if (s?.type === 'circle') return s.r; return s === null ? 'none' : s.type }`,
  'none it may be': `export let f = (i) => { const s = mk(i); if (s.type === 'sphere') return s.radius.x.y; return s.type }`,
  'a field stored later': `export let f = (i) => { const s = mk(i); if (s.type === 'circle') s.r = 'big' + i; return s.type === 'circle' ? s.r : typeof s.r }`,
}

test('tag narrowing: the forms of a test read as JavaScript does', () => {
  for (const [name, form] of Object.entries(tagForms)) agrees(shapesOf + form, [[0], [1], [2], [3], [4], [6], [7]], name)
})

// What a tag may be read of or held by, beside a literal of its own: each program is one an unsound narrowing answers wrong.
const tagHazards = {
  'a tag a branch holds': `export let f = (i) => { const s = mk(i); let t; if (i > 3) t = s.type; if (t !== 'circle') return s.w + ':' + s.r; return s.r }`,
  'a tag of the last round': `export let f = (i) => { let out = '', t; for (let n = 0; n < 6; n++) { const s = mk(i + n); if (t === 'circle') out += s.r + ':' + s.w; else out += s.type; t = s.type } return out }`,
  'a tag no layout holds, of nothing': `export let f = (i) => { const s = i > 5 ? null : mk(i); try { if (s.type === 'sphere') return 1; return 2 } catch { return 3 } }`,
  'a tag every layout holds, of nothing': `export let f = (i) => { const s = i > 5 ? null : { type: 'x', v: i }; try { if (s.type === 'x') return s.v; return -1 } catch { return 3 } }`,
  'a spread over it': `export let f = (i) => { const o = { type: 'mine', ...mk(i) }; if (o.type === 'mine') return 'never'; return o.type === 'circle' ? o.r : o.type }`,
  'a spread that may hold it': `export let f = (i) => { const o = { ...mk(i), ...(i > 2 ? { type: 'late' } : {}) }; if (o.type === 'late') return 'late' + o.w; return o.type === 'box' ? o.w : o.r }`,
  'a constructor that asks first': `let log = ''
class A { constructor(i) { this.probe(); this.kind = 'a'; this.v = i; this.probe() } probe() { log += this.kind === 'a' ? 'set' : 'unset' } }
class B { constructor(i) { this.w = i; this.kind = 'b' } }
export let f = (i) => { log = ''; const o = i % 2 ? new A(i) : new B(i); return log + (o.kind === 'a' ? o.v : o.w) }`,
  'a base that asks first': `class Base { constructor() { this.see() } see() { this.note = this.kind === 'sub' ? 'early' : 'late' } }
class Sub extends Base { constructor(i) { super(); this.kind = 'sub'; this.i = i } }
export let f = (i) => { const s = new Sub(i); return s.note + (s.kind === 'sub' ? s.i : -1) }`,
  'a caught one': `export let f = (i) => { try { throw mk(i) } catch (e) { if (e.type === 'circle') return e.r; return e.type === 'line' ? e.a : e.w } }`,
  'one taken apart': `export let f = (i) => { const s = mk(i), { type, r } = s; if (type === 'circle') return s.r + r; if (type === 'line') return r + s.a; return s.w + ':' + r }`,
  'a loose choice of two types': `const tag = (i) => i % 4 === 0 ? { k: '1', x: i } : i % 4 === 1 ? { k: 'a', y: i } : i % 4 === 2 ? { k: 1, z: i } : { k: 'b', x: 'n' }
export let f = (i) => { const o = tag(i); if (o.k == 'a' || o.k == 1) return 'hit' + o.x + o.y + o.z; return 'miss' + o.x }`,
  'zeros, halves and words past 32 bits': `const tag = (i) => i % 4 === 0 ? { k: -0, a: i } : i % 4 === 1 ? { k: 0.5, b: i } : i % 4 === 2 ? { k: 4294967296, c: i } : { k: 0, d: i }
export let f = (i) => { const o = tag(i); if (o.k === 0) return 'zero' + o.a + o.d + 1 / o.k; if (o.k === 0.5) return o.b; return o.k === 4294967296 ? o.c : 'never' }`,
}

test('tag narrowing: a tag held on one path, read before it is stored, spread over, thrown, or loose', () => {
  for (const [name, form] of Object.entries(tagHazards)) agrees(shapesOf + form, [[0], [1], [2], [3], [4], [5], [6], [7]], name)
})

test('tag narrowing: integer tags, held in constants, missing in a layout, copied, joined and changed', () => {
  agrees(`const LEAF = 0, SLOT = 1, NEG = 2
const leaf = (v) => ({ op: LEAF, v }), slot = (at) => ({ at, op: SLOT }), neg = (a) => ({ op: NEG, a }), both = (a, b, how) => ({ how, op: 3, a, b })
const build = (d, s) => d === 0 ? (s & 1 ? slot(s & 3) : leaf(s)) : s % 5 === 0 ? neg(build(d - 1, s + 1)) : both(build(d - 1, s * 2 + 1), build(d - 1, s * 3), s % 3)
const calc = (n, env) => {
  if (n.op === LEAF) return n.v
  if (n.op === SLOT) return env[n.at]
  if (n.op === NEG) return -calc(n.a, env)
  const l = calc(n.a, env), r = calc(n.b, env)
  return n.how === 0 ? l + r : n.how === 1 ? l - r : l * r
}
export let walk = (n) => calc(build(n + 1, n * 7 + 3), [1.5, 2, -3])
export let word = (n) => calc(build(n, n + 1), ['a', 2, true, null]) + ''`, [[0], [1], [2], [3], [4]], 'a tree')
  agrees(`const mk = (i) => i % 3 === 0 ? { k: 0, x: i } : i % 3 === 1 ? { k: 1, y: i } : { z: i, x: 'none' }
export let missing = (i) => { const o = mk(i); if (o.k === 0) return o.x + 1; if (o.k !== 1) return o.k + ':' + o.x + o.z; return o.y }
export let loose = (i) => { const o = mk(i); if (o.k == '1') return o.y; if (o.k == null) return o.x; return o.k == false ? o.x + 2 : -1 }
export let copied = (i) => { const o = { ...mk(i), more: 1 }; return o.k === 1 ? o.y : o.x }
export let joined = (i) => { const o = mk(i); Object.assign(o, mk(i + 1)); return o.k === 1 ? o.y : o.k === 0 ? o.x : 'other' }
export let keyed = (i) => { const o = mk(i), key = i > 2 ? 'k' : 'x'; o[key] = 1; return o.k === 1 ? '' + o.y + o.x : '' + o.x }
export let removed = (i) => { const o = mk(i), key = i > 2 ? 'k' : 'x'; delete o[key]; return o.k === 0 ? 'zero' + o.x : o.k === undefined ? 'gone' + o.x : o.y }
export let counted = (i) => { const o = mk(i); if (o.k === 0) { o.k++; return o.k === 1 ? 'one' + o.x : 'zero' } return o.k === 1 ? o.y : 'none' }`, [[0], [1], [2], [3], [4], [5]], 'integers')
})

test('tag narrowing: an accessor of the tag\'s name is asked of the object\'s own sites', () => {
  // (an oscillator's `get type()` beside events told apart by a `type` of theirs)
  const node = `class Node { #t; constructor(t) { this.#t = t } get type() { return this.#t } set type(t) { this.#t = t + '!' } }
class Late extends Node { get type() { return 'box' } }
`
  const list = `${node}const timeOf = (e) => { if (e.type === 'ramp') return e.end; return e.start }
class List {
  constructor() { this.all = [] }
  add(e) { const t = timeOf(e); this.all.push(e.type === 'ramp' ? { end: t, type: 'ramp', at: 0 } : { start: t, type: 'set', was: t }) }
  sum() { let s = 0; for (const e of this.all) s += timeOf(e); return s }
}
export let f = (n) => { const o = new Node('saw'), l = new List(); if (n > 3) o.type = 'sine'; for (let i = 0; i < n; i++) l.add(i % 2 ? { start: i, type: 'set' } : { end: i + 0.5, type: 'ramp' }); return o.type + l.sum() }`
  agrees(list, [[0], [1], [5]], 'beside a class')
  compileInProcess(list, {})
  for (const [sid, props] of ctx.schema.list.entries()) for (const p of props) if (/^(end|start|was)$/.test(p))
    is(ctx.summary.fieldKind(sid, p), NUMBER, `${props.join()}: ${p} is a Number`)
  // an object that answers by a getter may answer anything
  agrees(`${node}const mk = (i) => i % 5 === 0 ? { type: 'circle', r: i } : i % 5 === 1 ? { w: i, type: 'box' } : i % 5 === 2 ? new Node(i % 2 ? 'circle' : 'box') : i % 5 === 3 ? new Late('box') : { get type() { return i % 2 ? 'circle' : 'box' }, w: -i }
export let f = (i) => { const s = mk(i); if (s.type === 'circle') return 'c' + s.r; if (s.type === 'box') return 'b' + s.w; return s.type }
export let g = (i) => { const s = mk(i), t = s.type; s.r = 7; switch (t) { case 'circle': return s.r; case 'box': return s.w; default: return t + s.r } }`,
  [[0], [1], [2], [3], [4], [7], [9], [12]], 'getters in the union')
})

test('tag narrowing: a union whose tag one of its objects answers by a getter', () => {
  const NAMES = `const nameOf = (o) => { if (o.type === 'x') return 'X' + o.q + o.r; if (o.type === 'y') return 'Y' + o.q + o.r; return 'never' }`
  const unions = {
    'a setter the constructor stores through': `class B { constructor(i) { this.v = 0; this.type = 'x'; this.r = i } get type() { return 'y' } set type(v) { this.v = v } }
const mk = (i) => i % 2 ? new B(i) : { type: 'x', q: i }`,
    'a derived class\'s getter over its base\'s store': `class P { constructor(i) { this.type = 'x'; this.r = i } }
class C extends P { get type() { return 'y' } set type(v) { this.q = v } }
const mk = (i) => i % 3 === 0 ? new P(i) : i % 3 === 1 ? new C(i) : { type: 'x', r: -i }`,
    'an inherited getter': `class P { get type() { return 'y' } }
class C extends P { constructor(i) { super(); this.r = i } }
const mk = (i) => i % 2 ? new C(i) : { type: 'x', q: -i }`,
    'a literal\'s getter': `const mk = (i) => i % 2 ? { get type() { return 'y' }, r: i } : { type: 'x', q: i }`,
  }
  for (const [name, mk] of Object.entries(unions)) agrees(`${mk}\n${NAMES}\nexport let f = (i) => nameOf(mk(i))\nexport let g = (i) => { const o = mk(i); return o.type === 'x' ? o.q : o.r }`, [[0], [1], [2], [3], [4], [5]], name)
  agrees(`class P { constructor(i) { this.kind = 3; this.r = i } get kind() { return 1 } set kind(v) { this.k = v } }
const mk = (i) => i % 2 ? new P(i) : { kind: 3, r: -i }
export let f = (i) => { const o = mk(i); if (o.kind === 1) return 'P' + o.r + o.k; if (o.kind === 3) return 'Q' + o.r; return 'never' }`, [[0], [1], [2], [3]], 'an integer tag')
})

test('tag narrowing: past a test a field is a slot in place, and a walk of the variants returns Numbers', () => {
  if (belowOpt(2)) return
  const src = `const leaf = (v) => ({ op: 'leaf', v }), neg = (a) => ({ a, op: 'neg' }), add = (a, b) => ({ op: 'add', b, a })
const build = (d, s) => d === 0 ? leaf(s + 0.5) : s % 3 === 0 ? neg(build(d - 1, s + 1)) : add(build(d - 1, s + 1), build(d - 1, s + 2))
const calc = (n) => { if (n.op === 'leaf') return n.v; if (n.op === 'neg') return -calc(n.a); return calc(n.a) + calc(n.b) }
const tree = build(6, 1)
export let f = () => calc(tree)`
  for (const optimize of levels(2, 3)) {
    ok(oracle(src).f() === jz(src, { optimize }).exports.f(), `the tree at ${optimize}`)
    const body = funcWat(wat(src, { optimize, sourceInline: false, inlineFns: false }), 'calc')
    ok(body && !/br_table|\$__dyn_get|\$__str_|\$__add_slow|\$__to_num|\$__frame/.test(body), `calc asks no layout, no property by name and no string at ${optimize}`)
  }
})
