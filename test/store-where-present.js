// A store `recv[i] = v` through a receiver that is no name and an array wherever it is present
// (`this.piles[i] = v`, a field that holds nothing until a method gives it an array) is the known
// array's store behind its missing test (src/compile/emit-assign.js `arrayWherePresent`), where it
// was the call that asks what the receiver is. And a store of a pointer asks the first question of
// its escape, whether the value is younger than its receiver, in line at the speed tiers where
// the summary names its receiver's kind (src/compile/emit/dispatch.js `whereNew`). A read through
// such a receiver is the array's read past its test, and a field that holds a number or nothing
// steps as a number (below, each with its rule). Every program answers as Node does, a throw among
// the answers; the module's text says which stores and reads call.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { onKernel } from './_matrix.js'
import { oracle, funcWat, hasFunc, jz, compile } from './util.js'
import { CLASS_T } from '../src/ast.js'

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
  // (a local that holds a pointer is a word, or a Number whose bits are read: optimize/word-reads.js)
  const wat = (optimize) => compile(KEPT, { optimize, wat: true }).replace(/\s+/g, ' ').replace(/ \)/g, ')')
  const ADDRESS = String.raw`\(i32\.wrap_i64 (?:\(local\.get \$[^)]+\)|\(i64\.reinterpret_f64 \(local\.get \$[^)]+\)\))\)`
  const AHEAD = new RegExp(String.raw`\(if \(i32\.gt_u ${ADDRESS} ${ADDRESS}\) \(then \(call \$__esc_put`)
  ok(AHEAD.test(wat('speed')), 'at the speed tier the compare stands ahead of the call')
  ok(!AHEAD.test(wat('size')) && wat('size').includes('(call $__esc_put'), 'at the size tier the store calls')
  // what is stored there is a node or null, never a Number: no store asks (`v != v` ahead of the call)
  const NUMBER = /\(f64\.ne (\(local\.get \$[^)]+\)|\(f64\.reinterpret_i64 \(local\.get \$[^)]+\)\)) \1\) \(then (?:(?!\(if \(f64\.ne).){0,300}\(call \$__esc_put/
  for (const optimize of ['size', 'speed']) ok(!NUMBER.test(wat(optimize)), `at ${optimize} a store of a node asks no Number of it`)
})

// A read `recv[i]` through such a receiver, past the test of it for a missing value, is a known
// array's read (module/array.js `provenArray`: a name past its test, by the refinement the test
// leaves, and an expression's capture, by `presentTemps`): it asks nothing of what the receiver is
// and calls for no other kind. `get`: the read; `keys`: the key each round reads at; `put`: the
// store beside it, which takes any Number, so that a Number may name a property of the array;
// `early`: the stores run in the export ahead of the walk, which then reads the field once a round
// (the read's receiver is the expression's own capture, where two uses of it share a name).
const READ = (fill, get = 'return this.held[i]', keys = 'k % 7 - 2', put = 'this.held[i] = v', early = false) => `class Pile {
  open(n) { this.held = ${fill} }
  shut() { this.held = undefined }
  get(i) { ${get} }
  put(i, v) { ${put}; return v }
  walk(n, k) { if (n === 0) return 0; const g = this.get(${keys}); ${early ? '' : 'this.put(k % 5, n * 3 + 1); '}return (g === undefined ? -1 : g === null ? -2 : g > 0 || g <= 0 ? g : 7) + this.walk(n - 1, k + 1) * 3 }
}
const pile = new Pile()
export let run = (n) => { if (n === 1) pile.shut(); else pile.open(n); ${early ? 'for (let i = 0; i < n; i++) pile.put(i % 5, i * 3 + 1); ' : ''}return pile.walk(n, 0) }`
const EARLY = (fill, keys = 'k % 7 - 2', put = 'this.held[i] = v') => READ(fill, 'return this.held[i]', keys, put, true)
const fnText = (src, ...names) => { const wat = compile(src, { optimize: 'speed', wat: true }); return names.filter(n => hasFunc(wat, n)).map(n => funcWat(wat, n)).join('\n') }

test('store where present: a read through a field that holds an array or nothing is the array\'s read, past its test', () => {
  same(READ('[n, n + 1, n + 2]'))
  same(READ('[]'))
  // at a fraction the store beside it has named a property by; far past the end; at no number
  same(READ('[1, 2, 3]', 'return this.held[i]', 'k % 3 - 0.5', 'this.held[i - 0.5] = v'))
  same(READ('[1, 2, 3]', 'return this.held[i]', 'k * 1e9'))
  same(READ('[1, 2, 3]', 'return this.held[i]', 'k / 0 - k / 0'))
  // the array grown, and so moved, between the reads; the field given another array
  same(READ('[n]', 'return this.held[i]', 'k % 4', 'this.held[this.held.length] = v'))
  same(READ('[0, 0, 0]', 'return this.held[i]', 'k % 4', 'if (i === 2) this.held = [5, 5, 5, 5, 5, 5]; this.held[i] = v'))
  // through a name the method tests itself, through one it does not, and read twice
  same(READ('[n, n + 1, n + 2]', 'const a = this.held; if (a == null) return -9; return a[i]'))
  same(READ('[n, n + 1, n + 2]', 'const a = this.held; return a[i]'))
  same(READ('[n, n + 1, n + 2]', 'const a = this.held; const x = a[i]; return x === undefined ? a[0] : x'))
  // the field read once a round: at a fraction a store named, past the end, of an array the stores grew
  same(EARLY('[n, n + 1, n + 2]'))
  same(EARLY('[1, 2, 3]', 'k % 3 - 0.5', 'this.held[i - 0.5] = v'))
  same(EARLY('[n]', 'k % 6', 'this.held[this.held.length] = v'))
  if (onKernel()) return
  for (const [how, src] of [['two uses of the field share a name', READ('[n, n + 1, n + 2]')], ['the field is read once a round', EARLY('[n, n + 1, n + 2]')]]) {
    const read = fnText(src, `Pile${CLASS_T}walk`, `Pile${CLASS_T}get`)
    // (the helper by its own name: the lookup of a key that is no index, where it is spliced into its one caller, has a tagged read of its own)
    ok(read.length > 0 && !/\(call \$__typed_idx[\s)]/.test(read), `where ${how}, the read calls no helper that asks what its receiver is`)
  }
})

test('store where present: a field that holds another kind reads as that kind', () => {
  same(READ('{ a: 1 }'))
  same(READ('new Int16Array(4)'))
  same(READ(`'abc'`))
  same(READ('n & 2 ? [1, 2, 3] : { 0: 7, length: 5 }'), [[0], [1], [2], [3], [8]])
  same(READ('n & 2 ? [1, 2, 3] : new Float32Array(3)'), [[0], [1], [2], [3], [8]])
  same(READ(`n & 2 ? [1, 2, 3] : 'xyz'`), [[0], [1], [2], [3], [8]])
  same(EARLY('{ a: 1 }'))
  same(EARLY('new Int16Array(4)'))
  same(EARLY('n & 2 ? [1, 2, 3] : { 0: 7, length: 5 }'), [[0], [1], [2], [3], [8]])
  same(EARLY('n & 2 ? [1, 2, 3] : new Float32Array(3)'), [[0], [1], [2], [3], [8]])
})

// A counter in a field a method gives its value, stepped by another that a recursion calls. The
// program holds a BigInt elsewhere, so a step of a value of unknown kind asks whether it is one
// (src/compile/emit/incdec.js `noBigintStep`): a field the summary holds to numbers, strings,
// Booleans and the missing values is none and steps as a number. `init`: what `open` gives the
// field; `bump`: the stepping method's body; a count of 1 leaves the field undefined. The step
// is after the call, which as the last thing done would be a loop's round, inlined out of `walk`.
const STEP = (init, bump = 'this.count++; return k') => `const wide = 5n
class Counter {
  open(n) { this.count = ${init} }
  shut() { this.count = undefined }
  bump(k) { ${bump} }
  walk(n) { if (n === 0) return 0; return this.walk(n - 1) + this.bump(n) }
}
const counter = new Counter()
export let twice = () => Number(wide * 2n)
export let run = (n) => {
  if (n === 1) counter.shut(); else counter.open(n)
  const acc = counter.walk(n), c = counter.count
  return acc * 1000 + (typeof c === 'bigint' ? Number(c) + 0.25 : typeof c === 'string' ? 0.5 : c !== c ? -5 : c)
}`

test('store where present: a field that holds a number or nothing steps as a number', () => {
  // (an export's argument is of any kind: the field is given a number made of it)
  same(STEP('n * 2'))
  same(STEP('n * 2', 'this.count--; return k'))
  same(STEP('n + 0.5', '++this.count; return k'))
  same(STEP('n * 2', 'const was = this.count++; return was + k'))
  same(STEP('n * 2', 'const now = --this.count; return now * 2 + k'))
  // from null, from a string, from a Boolean: a number after the step
  same(STEP('null'))
  same(STEP(`'4'`))
  same(STEP(`'x'`))
  same(STEP('n > 3'))
  same(STEP(`n & 2 ? 'a' : n * 2`), [[0], [1], [2], [3], [8]])
  if (onKernel()) return
  const step = fnText(STEP('n * 2'), `Counter${CLASS_T}walk`, `Counter${CLASS_T}bump`)
  ok(step.length > 0 && !step.includes('(i64.add'), 'the step has no arm for a BigInt')
})

test('store where present: a field that may hold a BigInt steps as one', () => {
  same(STEP('7n'))
  same(STEP('7n', 'const was = this.count--; return k + Number(was)'))
  same(STEP('n & 2 ? 7n : n * 2'), [[0], [1], [2], [3], [8]])
  same(STEP('n & 2 ? 4611686018427387904n : n + 0.5', '++this.count; return k'), [[0], [1], [2], [3], [8]])
  // a value of any kind, the export's own argument
  same(STEP('n'))
  if (onKernel()) return
  ok(fnText(STEP('n & 2 ? 7n : n * 2'), `Counter${CLASS_T}walk`, `Counter${CLASS_T}bump`).includes('(i64.add'), 'the step keeps its arm for a BigInt')
})
