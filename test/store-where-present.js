// A store `recv[i] = v` through a receiver that is no name and an array wherever it is present
// (`this.piles[i] = v`, a field that holds nothing until a method gives it an array) is the known
// array's store behind its missing test (src/compile/emit-assign.js `arrayWherePresent`), where it
// was the call that asks what the receiver is. And a store of a pointer asks the first question of
// its escape, whether the value is younger than its receiver, in line at the speed tiers where
// the summary names its receiver's kind (src/compile/emit/dispatch.js `whereNew`). Every program answers as Node does, a throw among the
// answers; the module's text says which stores call.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { onKernel } from './_matrix.js'
import { oracle, jz, compile } from './util.js'

const answer = (x, a) => { try { return x.run(...a) } catch (e) { return 'throws' } }
const same = (src, calls = [[0], [1], [3], [8]], what = '') => {
  const want = oracle(src)
  for (const optimize of [undefined, 'speed', 'size']) {
    const got = jz(src, optimize === undefined ? {} : { optimize }).exports
    for (const a of calls) is(answer(got, a), answer(want, a), `${what}${JSON.stringify(optimize) ?? 'the leg'}: run(${a.join(', ')})`)
  }
}
const calls = (src, helper, optimize = 'speed') => compile(src, { optimize, wat: true }).split(`(call $${helper}`).length - 1

// One object the module holds, its field given by a method (`open`) and stored through by another
// that a recursion calls (`walk`): no call is spliced into the export, and the receiver is `this.held`
// where the method stands. `fill`: what `open` gives the field; `put`: the store; a count of 1 leaves
// the field undefined; `sum`: what is read back.
const HELD = (fill, put = 'this.held[i] = v', sum = ARRAY_SUM) => `class Pile {
  open(n) { this.held = ${fill} }
  shut() { this.held = undefined }
  put(i, v) { ${put}; return v }
  walk(n, k) { if (n === 0) return 0; return this.put(k % 5, n * 3 + 1) + this.walk(n - 1, k + 1) }
  sum() { ${sum} }
}
const pile = new Pile()
export let run = (n) => {
  if (n === 1) pile.shut(); else pile.open(n)
  const acc = pile.walk(n, 0)
  return acc * 100000 + pile.sum()
}`
const ARRAY_SUM = 'let s = 0; for (let i = 0; i < this.held.length; i++) s += this.held[i] === undefined ? -7 : this.held[i]; return s * 100 + this.held.length'

test('store where present: a field that holds an array or nothing stores as an array, and throws where it holds nothing', () => {
  same(HELD('new Array(4).fill(0)'))
  same(HELD('[]'))
  same(HELD('[9, 9]'))
  // past the end, far past it, at a fraction, below zero, at no number
  same(HELD('[1]', 'this.held[this.held.length] = v'))
  same(HELD('[1]', 'this.held[i * 3] = v'))
  same(HELD('[1, 2, 3]', 'this.held[i + 0.5] = v'))
  same(HELD('[1, 2, 3]', 'this.held[i - 2] = v'))
  same(HELD('[1, 2, 3]', 'this.held[i / 0 - i / 0] = v'))
  // the field given another array between the stores, and the same array under two fields
  same(HELD('[0, 0, 0]', 'if (i === 2) this.held = [5, 5, 5, 5, 5, 5]; this.held[i] = v'))
  same(HELD('[0, 0, 0]', 'this.other = this.held; this.other[i] = v'))
  if (onKernel()) return
  is(calls(HELD('new Array(4).fill(0)'), '__arr_typed_obj_set_idx'), 0, 'no store asks what its receiver is')
})

test('store where present: the receiver a field of a field, and of an object the module holds', () => {
  same(`class Inner { constructor() { this.held = null } }
class Outer { constructor() { this.inner = new Inner() }
  open() { this.inner.held = [1, 2, 3] }
  shut() { this.inner.held = null }
  put(i, v) { this.inner.held[i] = v; return v }
  walk(n, k) { if (n === 0) return 0; return this.put(k % 3, n * 2) + this.walk(n - 1, k + 1) } }
const outer = new Outer()
export let run = (n) => {
  if (n === 1) outer.shut(); else outer.open()
  const acc = outer.walk(n, 0)
  return acc * 1000 + outer.inner.held[0] * 100 + outer.inner.held[1] * 10 + outer.inner.held[2]
}`)
  same(`const state = { held: null, k: 0 }
const put = (i, v) => { state.held[i] = v; return v }
const walk = (n, k) => n === 0 ? 0 : put(k % 3, n + 1) + walk(n - 1, k + 1)
export let run = (n) => {
  state.held = n === 1 ? null : [0, 0, 0]
  const acc = walk(n, 0)
  return acc * 1000 + state.held[0] + state.held[1] * 10 + state.held[2] * 100
}`)
})

// A field that holds something else where it is present, or an array beside another kind: no
// array's store. Each answers as Node does.
test('store where present: a field that holds another kind keeps its own store', () => {
  // an object or nothing, by a numeric key: a property
  same(HELD('{ a: 1 }', 'this.held[i] = v', `let s = 0; for (const k in this.held) s += typeof this.held[k] === 'number' ? this.held[k] : 0; return s`))
  // a typed array or nothing
  same(HELD('new Int16Array(4)', 'this.held[i] = v * 9000', 'let s = 0; for (let i = 0; i < this.held.length; i++) s = s * 7 + this.held[i]; return s + this.held.length'))
  // an array or an object, by what the count is; an array or a typed array
  same(HELD('n & 2 ? [1, 2, 3] : { 0: 7, length: 5 }', 'this.held[i] = v', 'return this.held[0] + this.held[1] * 10 + this.held.length * 100'), [[0], [1], [2], [3], [8]])
  same(HELD('n & 2 ? [1, 2, 3] : new Float32Array(3)', 'this.held[i] = v + 0.5', 'return this.held[0] + this.held[1] * 10 + this.held.length * 100'), [[0], [1], [2], [3], [8]])
  // a string or nothing: a store into a string stores nothing
  same(HELD(`'abc'`, 'this.held[i] = v', 'return this.held.length'))
})

// A store of a pointer: older objects into a younger receiver and younger into an older one, the
// receivers kept past the calls that made the values, and memory written over what a release
// would have given back.
const KEPT = `class Node { constructor(v) { this.v = v; this.next = null; this.kids = [null, null] } }
const roots = [null, null, null, null]
const churn = (n) => { let s = 0; for (let i = 0; i < n; i++) { const t = [i, i + 1, i + 2]; s += t[1] } return s }
const grow = (i) => { const a = new Node(i), b = new Node(i * 2); a.next = b; b.kids[i & 1] = a; return b }
export let run = (n) => {
  for (let i = 0; i < 4; i++) roots[i] = null
  let s = 0
  for (let i = 0; i < n; i++) {
    const b = grow(i)
    const old = roots[i & 3]
    roots[i & 3] = b
    if (old !== null) b.next = old
    s += churn(8)
  }
  let out = 0
  for (let i = 0; i < 4; i++) for (let x = roots[i], d = 0; x !== null && d < 6; x = x.next, d++) out = (out * 31 + x.v + (x.kids[0] !== null ? x.kids[0].v : 5) + (x.kids[1] !== null ? x.kids[1].v : 3)) % 1000003
  return out + s
}`
test('store where present: a pointer stored into an older receiver and a younger one outlives the call that made it', () => {
  same(KEPT, [[0], [1], [4], [9], [40]])
  if (onKernel()) return
  // the speed tiers ask the first question, a compare of two addresses, ahead of the call; the size tier calls
  const wat = (optimize) => compile(KEPT, { optimize, wat: true }).replace(/\s+/g, ' ').replace(/ \)/g, ')')
  const AHEAD = /\(if \(i32\.gt_u \(i32\.wrap_i64 \(i64\.reinterpret_f64 \(local\.get \$[^)]+\)\)\) \(i32\.wrap_i64 \(i64\.reinterpret_f64 \(local\.get \$[^)]+\)\)\)\) \(then \(call \$__esc_put/
  ok(AHEAD.test(wat('speed')), 'at the speed tier the compare stands ahead of the call')
  ok(!AHEAD.test(wat('size')) && wat('size').includes('(call $__esc_put'), 'at the size tier the store calls')
})
