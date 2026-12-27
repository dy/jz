// A round's lane minima and maxima take the relaxed operators, tested once where the
// engine's are not IEEE's (src/optimize/relaxed-extremes.js): the trees go into locals
// ahead of what reads them, the sum of their leaves times every root is tested, and
// where it is zero or NaN the trees are taken again with f64x2.min and f64x2.max. Each
// call asks the engine how it answers a NaN; IEEE's answer tests nothing. A tree the test does
// not cover, and a round whose test would cost more than it saves, are exact by the
// pseudo-operators in the copy that tests.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { onKernel, levels } from './_matrix.js'
import { oracle, jz, compile } from './util.js'
import { instantiate } from '../index.js'
import parseWat from 'watr/parse'
import { compile as assemble } from 'watr'
import { relaxExtremes } from '../src/optimize/relaxed-extremes.js'

const g = (n) => ['local.get', n], k = (v) => ['i32.const', v]
const latch = ['br_if', '$L', ['i32.lt_s', ['local.tee', '$i', ['i32.add', g('$i'), k(1)]], g('$n')]]
const one = (body, locals = []) => {
  const m = relaxExtremes(['module', ['func', '$f', ...locals, body]])
  return { global: m[1], zero: m[2], fn: m.find(n => Array.isArray(n) && n[0] === 'func') }
}
const find = (n, f, acc = []) => { if (Array.isArray(n)) { if (f(n)) acc.push(n); n.forEach(c => find(c, f, acc)) } return acc }
const loopOf = (fn) => find(fn, n => n[0] === 'loop')[0]   // (the tested one: the choice's first arm)
// (a round's leaves are its own: each written by the round, here past its latch; a local the loop
// never writes is a bound, whose trees take the bound's forms)
const stir = (...names) => names.map(x => ['local.set', x, ['v128.load', g('$s')]])

test('relaxExtremes: a round\'s tree takes the relaxed operators, its test and the exact tree after it', () => {
  // (three maxima of four leaves: a tree whose test costs less than its pseudo-operators would)
  const T = (op) => [op, [op, [op, g('$r'), g('$g')], g('$b')], g('$a')]
  const { global, zero, fn } = one(['loop', '$L', ['local.set', '$m', T('f64x2.max')], ['v128.store', g('$p'), g('$m')], latch, ...stir('$r', '$g', '$b', '$a')])
  is(global, ['global', '$__rnan', ['mut', 'f64'], ['f64.const', 'nan']], 'a NaN the engine cannot fold')
  is(zero, ['global', '$__rnz', ['mut', 'f64'], ['f64.const', '-0']], 'and a -0: an engine answering the NaN as IEEE may still answer either zero')
  const choice = find(fn, n => n[0] === 'if' && n[2]?.[1]?.[0] === 'loop')[0], L = choice[2][1], plain = choice[3][1]
  is(choice[1], g('$__rx0'), 'the engine not IEEE\'s runs the tested round')
  // x64's answers: a NaN reaches the root along the chain of second operands (V8's) or of first ones,
  // the chains ending at leaves the other trees would cover; alone, the tree's leaves are all summed
  const leaves = ['f64x2.add', ['f64x2.add', ['f64x2.add', g('$r'), g('$g')], g('$b')], g('$a')]
  is(L[2], ['local.set', '$m', T('f64x2.relaxed_max')], 'relaxed')
  const cheap = L[3], precise = cheap[2][1]
  is(cheap[1][1], g('$__rx1'), 'taken again every round where it answers neither as IEEE nor as x64')
  is(cheap[1][2][1][1][1][1], ['f64x2.mul', leaves, g('$m')], 'the leaves, times the root')
  is(find(precise[1], n => n[0] === 'local.tee')[0][2], ['f64x2.add', leaves, g('$m')], 'where that fails: a NaN at the root or a leaf')
  is(find(precise[1], n => n[0] === 'i64x2.eq').map(n => n[1][1]), ['$r', '$g', '$b', '$a'], 'or a -0 leaf')
  is(precise[2], ['then', ['local.set', '$m', T('f64x2.max')]], 'the exact tree where both fail')
  is(L[4], ['v128.store', g('$p'), g('$m')], 'what reads the root follows the test')
  is(plain, ['loop', '$L_rx0', L[2], L[4], ['br_if', '$L_rx0', latch[2]], ...stir('$r', '$g', '$b', '$a')], 'IEEE\'s engine runs the relaxed round untested, a loop of its own')
  ok(find(fn, n => n[0] === 'local.set' && n[1] === '$__rx0').length === 1, 'the engine asked once')
  ok(find(fn, n => n[0] === 'f64x2.replace_lane' && n[3]?.[1] === '$__rnz').length === 2, 'and asked of zeros of two signs, each order a lane')
})

test('relaxExtremes: a part two trees share is a tree of its own, and what is made of a root is made again after it', () => {
  // m = min(r, g), named as the first tree takes it; the second reads it
  const { fn } = one(['loop', '$L', ['local.set', '$lo', ['f64x2.min', ['local.tee', '$m', ['f64x2.min', g('$r'), g('$g')]], g('$b')]],
    ['local.set', '$hi', ['f64x2.max', ['f64x2.max', g('$m'), g('$b')], g('$a')]], ['v128.store', g('$p'), ['f64x2.sub', g('$hi'), g('$lo')]], latch, ...stir('$r', '$g', '$b', '$a')])
  const L = loopOf(fn), sets = (list) => list.filter(n => n[0] === 'local.set'), root = L[2][1]
  is(L[2], ['local.set', root, ['f64x2.relaxed_min', g('$r'), g('$g')]], 'the shared minimum first')
  is(L[3], ['local.set', '$m', g(root)], 'its name after it')
  ok(!find(L, n => /^f64x2\.(min|max)$/.test(n[0]) && !find(L, x => x[0] === 'then' && find(x, y => y === n).length).length).length, 'no full operator outside the retake')
  is(sets(find(L, n => n[0] === 'then' && sets(n).length)[0]).map(n => n[1]), [root, '$m', '$lo', '$hi'], 'taken again in order, the name with it')
  // h = max(max(lo + a, r), g): the sum is made of a root
  const { fn: made } = one(['loop', '$L', ['local.set', '$lo', ['f64x2.min', ['f64x2.min', g('$r'), g('$g')], g('$b')]],
    ['local.set', '$hi', ['f64x2.max', ['f64x2.max', ['f64x2.add', g('$lo'), g('$a')], g('$r')], g('$g')]], ['v128.store', g('$p'), ['f64x2.sub', g('$hi'), g('$lo')]], latch, ...stir('$r', '$g', '$b', '$a')])
  const retake = sets(find(loopOf(made), n => n[0] === 'then' && sets(n).length)[0])
  is(retake.length, 3, 'two trees and the sum between them')
  is(retake[1][2], ['f64x2.add', g('$lo'), g('$a')], 'of the minimum taken again')
})

test('relaxExtremes: a minimum and a maximum of the same leaves cover each other\'s chains, one leaf left to sum', () => {
  const T = (op) => [op, [op, g('$r'), g('$g')], g('$b')]
  const { fn } = one(['loop', '$L', ['local.set', '$lo', T('f64x2.min')], ['local.set', '$hi', T('f64x2.max')], ['v128.store', g('$p'), ['f64x2.sub', g('$hi'), g('$lo')]], latch, ...stir('$r', '$g', '$b')])
  const L = loopOf(fn)
  is(L[2][2], ['f64x2.relaxed_min', ['f64x2.relaxed_min', g('$r'), g('$g')], g('$b')], 'the minimum\'s chains end at b (second) and r (first)')
  is(L[3][2], ['f64x2.relaxed_max', g('$b'), ['f64x2.relaxed_max', g('$g'), g('$r')]], 'the maximum\'s at r (second) and b (first)')
  is(L[4][1][2][1][1][1][1], ['f64x2.mul', ['f64x2.mul', g('$g'), g('$lo')], g('$hi')], 'g alone in the sum')
})

test('relaxExtremes: trees later in the round move up to the first, past what leaves them alone', () => {
  const T = (op, a, b) => [op, g(a), g(b)]
  const { fn } = one(['loop', '$L',
    ['local.set', '$lo', T('f64x2.min', '$a', '$b')],
    ['local.set', '$d', ['f64x2.sub', ['local.tee', '$hi', T('f64x2.max', '$a', '$b')], g('$lo')]],
    ['v128.store', g('$p'), g('$d')],
    ['v128.store', ['i32.add', g('$p'), ['local.tee', '$q', k(16)]], ['f64x2.mul', T('f64x2.max', '$c', '$a'), g('$k')]],
    latch, ...stir('$a', '$b', '$c')])
  const L = loopOf(fn)
  is(L.slice(2, 5).map(s => s[0] + ' ' + s[1]), ['local.set $lo', 'local.set $__rx2', 'local.set $__rx4'], 'three trees, then their test')
  is(L[5][0], 'if')
  is(L[6], ['local.set', '$d', ['f64x2.sub', ['local.tee', '$hi', g('$__rx2')], g('$lo')]], 'the tree a statement read is its root')
  is(L[8], ['local.set', '$__rx3', ['i32.add', g('$p'), ['local.tee', '$q', k(16)]]], 'a store of a tree computes its address first')
  is(L[9], ['v128.store', g('$__rx3'), ['f64x2.mul', g('$__rx4'), g('$k')]])
})

// A tree the test does not cover is exact: by the pseudo-operators in the copy that tests (an engine
// whose own are not IEEE's: `or` of the two pseudo-minima, the two pseudo-maxima's `or` less their
// `xor`), by the full operator in the other.
const pmaxOf = (a, b, p, q) => ['f64x2.sub', ['v128.or', ['local.tee', p, ['f64x2.pmax', a, b]], ['local.tee', q, ['f64x2.pmax', b, a]]], ['v128.xor', g(p), g(q)]]
const pminOf = (a, b) => ['v128.or', ['f64x2.pmin', a, b], ['f64x2.pmin', b, a]]
const arms = (fn) => { const c = find(fn, n => n[0] === 'if' && n[2]?.[0] === 'then' && n[2].some(x => x?.[0] === 'loop'))[0]; return [c[2].find(x => x?.[0] === 'loop'), c[3][1]] }
const setOf = (L, name) => find(L, n => n[0] === 'local.set' && n[1] === name)

test('relaxExtremes: a tree past a call or a branch, or past a write of its leaf, is no part of the test', () => {
  const big = () => ['local.set', '$x', ['f64x2.max', ['f64x2.max', ['f64x2.max', g('$a'), g('$b')], g('$c')], g('$d')]]
  const max = () => ['local.set', '$y', ['f64x2.max', g('$a'), g('$b')]]
  const kept = (between, why) => {
    const [L, plain] = arms(one(['loop', '$L', big(), between, max(), latch, ...stir('$a', '$b', '$c', '$d')]).fn)
    is(find(setOf(L, '$x')[0], n => n[0] === 'f64x2.relaxed_max').length, 3, `${why}: the tree ahead of it relaxed`)
    is(setOf(L, '$y')[0][2], pmaxOf(g('$a'), g('$b'), '$__rx2', '$__rx3'), `${why}: the tree past it by the pseudo-maxima`)
    is(setOf(plain, '$y')[0], max(), `${why}: and the full operator in the copy that tests nothing`)
  }
  kept(['call', '$h'], 'a call')
  kept(['br_if', '$out', g('$c')], 'a branch')
  kept(['local.set', '$a', ['f64x2.neg', g('$a')]], 'a write of a leaf')
  // a tree inside a construct of the round: no test for it, the two copies still
  const [inL, inPlain] = arms(one(['loop', '$L', ['if', g('$c'), ['then', ['local.set', '$y', ['f64x2.max', g('$a'), ['f64x2.neg', g('$b')]]]]], latch, ...stir('$a', '$b')]).fn)
  ok(!find(inL, n => /relaxed|f64x2\.max/.test(n[0])).length && find(inL, n => n[0] === 'f64x2.pmax').length === 2, 'a tree inside a construct: the pseudo-maxima')
  is(find(inL, n => n[0] === 'local.tee' && n[2]?.[0] === 'f64x2.neg').length, 1, 'an operand that is no read of a local evaluated once, into a local')
  is(setOf(inPlain, '$y')[0][2], ['f64x2.max', g('$a'), ['f64x2.neg', g('$b')]], 'the full operator in the other copy')
  // a root the round writes again: taken again in order, the second tree would read the first's relaxed value
  const [twice, twicePlain] = arms(one(['loop', '$L', ['local.set', '$m', ['f64x2.min', g('$m'), g('$a')]], ['local.set', '$m', ['f64x2.min', g('$m'), g('$b')]], latch, ...stir('$a', '$b')]).fn)
  is(twice.filter(n => n[0] === 'local.set' && n[1] === '$m').map(n => n[2]), [['f64x2.relaxed_min', g('$__rx2'), g('$a')], pminOf(g('$m'), g('$b'))], 'the second write of a root is no part of the test')
  is(twicePlain.filter(n => n[0] === 'local.set' && n[1] === '$m').map(n => n[2][0]), ['f64x2.relaxed_min', 'f64x2.min'])
  const [teed] = arms(one(['loop', '$L', big(), ['local.set', '$y', ['f64x2.max', ['local.tee', '$x', g('$c')], g('$d')]], latch, ...stir('$a', '$b', '$c', '$d')]).fn)
  is(setOf(teed, '$y')[0][2][0], 'f64x2.sub', 'nor a tree writing an earlier root')
  is(find(setOf(teed, '$y')[0], n => n[0] === 'local.tee' && n[1] === '$x').length, 1, 'its write evaluated once')
})

// The test costs about five instructions and one for each tree and each leaf it sums; the
// pseudo-operators two past the relaxed minimum and four past the maximum. A round whose trees are
// cheaper so takes no test; one whose root is carried to the next round keeps it, the test beside
// the path the accumulator waits on.
test('relaxExtremes: a round whose test would cost more than it saves is exact by the pseudo-operators', () => {
  // a limiter's minimum of a maximum, and a minimum of three
  for (const [name, tree, ops] of [
    ['a minimum of a maximum', ['f64x2.min', ['f64x2.max', g('$v'), g('$lo')], g('$hi')], { 'f64x2.pmin': 2, 'f64x2.pmax': 2 }],
    ['a minimum of three', ['f64x2.min', ['f64x2.min', g('$r'), g('$g')], g('$b')], { 'f64x2.pmin': 4 }],
  ]) {
    const [L, plain] = arms(one(['loop', '$L', ['v128.store', g('$p'), structuredClone(tree)], latch, ...stir('$v', '$lo', '$hi', '$r', '$g', '$b')]).fn)
    ok(!find(L, n => n[0] === 'if' || /relaxed|f64x2\.(min|max)$/.test(n[0])).length, `${name}: no test, no relaxed operator`)
    for (const [op, count] of Object.entries(ops)) is(find(L, n => n[0] === op).length, count, `${name}: ${op}`)
    is(find(plain, n => /^f64x2\.relaxed/.test(n[0])).length, 2, `${name}: the other copy relaxed, untested`)
  }
  is(arms(one(['loop', '$L', ['local.set', '$m', ['f64x2.min', ['f64x2.min', g('$r'), g('$g')], g('$b')]], latch, ...stir('$r', '$g', '$b')]).fn)[0][2],
    ['local.set', '$m', ['v128.or', ['f64x2.pmin', ['local.tee', '$__rx2', pminOf(g('$r'), g('$g'))], g('$b')], ['f64x2.pmin', g('$b'), g('$__rx2')]]], 'a tree under a tree held in a local')
  // a running maximum: its root a leaf
  const [run] = arms(one(['loop', '$L', ['local.set', '$m', ['f64x2.max', g('$m'), ['v128.load', g('$p')]]], latch]).fn)
  is(find(run, n => n[0] === 'f64x2.relaxed_max').length, 1, 'a running maximum keeps the relaxed operator')
  is(find(run, n => n[0] === 'i64x2.bitmask').length, 2, 'and its test')
  // each answers f64x2.min and f64x2.max bit for bit but in a NaN's bits
  const V = [NaN, -0, 0, 1, -1, 2.5, Infinity, -Infinity, 5e-324]
  for (const op of ['f64x2.min', 'f64x2.max']) {
    const text = (body) => `(module (memory (export "m") 1) (func (export "f") (local $a v128) (local $b v128) (local $p v128) (local $q v128)
      (local.set $a (v128.load (i32.const 0))) (local.set $b (v128.load (i32.const 16))) (v128.store (i32.const 32) ${body})))`
    const A = '(local.get $a)', B = '(local.get $b)'
    const short = op.endsWith('min') ? `(v128.or (f64x2.pmin ${A} ${B}) (f64x2.pmin ${B} ${A}))`
      : `(f64x2.sub (v128.or (local.tee $p (f64x2.pmax ${A} ${B})) (local.tee $q (f64x2.pmax ${B} ${A}))) (v128.xor (local.get $p) (local.get $q)))`
    const [full, mine] = [`(${op} ${A} ${B})`, short].map(b => new WebAssembly.Instance(new WebAssembly.Module(assemble(parseWat(text(b))))).exports)
    let differ = 0
    for (const x of V) for (const y of V) {
      const [want, got] = [full, mine].map(m => { new Float64Array(m.m.buffer, 0, 4).set([x, y, y, x]); m.f(); return [...new Float64Array(m.m.buffer, 32, 2)] })
      if (!want.every((v, i) => Object.is(v, got[i]))) differ++
    }
    is(differ, 0, `${op}: the same Numbers over ${V.length * V.length} pairs`)
  }
})

// Lane minima and maxima over values of every kind of float, against the host: NaN in each
// operand, zeros of both signs meeting, infinities, numbers. Each run also answers every
// choice the specification lets relaxed_min and relaxed_max make, the relaxed operators
// rewritten to it: IEEE's (arm64), the first operand's, the second's (x64), the number's.
const LANES = `
export let run = (mode, n) => {
  const a = new Float64Array(3 * n), out = new Float64Array(3 * n)
  const V = [NaN, -0, 0, Infinity, -Infinity, 1, -1, 0.5]
  let s = 7
  for (let i = 0; i < 3 * n; i++) {
    s = (s * 1103515245 + 12345) | 0
    const r = (s >>> 8) % 64
    a[i] = mode === 0 ? r - 30 : mode === 1 ? V[r & 7] : mode === 2 ? (r < 8 ? V[r & 7] : r - 30) : mode === 3 ? r + 1 : r & 3 ? r - 30 : 0
  }
  for (let i = 0; i < n; i++) {
    const r = a[i], g = a[i + n], b = a[i + 2 * n]
    const lo = Math.min(r, g, b), hi = Math.max(r, g, b)
    out[i] = lo; out[i + n] = hi; out[i + 2 * n] = Math.max(Math.min(r, g), b) - lo
  }
  let t = ''
  for (let i = 0; i < 3 * n; i++) t += (Object.is(out[i], -0) ? '-0' : String(out[i])) + ','
  return t
}`

const PSEUDO = { 'f64x2.relaxed_min': 'f64x2.pmin', 'f64x2.relaxed_max': 'f64x2.pmax' }
/** The speed build of `src` with its relaxed operators answering as `choice`; `poison` (the second operand's answer)
 *  and `poison1` (the first's) also answer the exact trees with 7s. */
const answering = (src, choice) => {
  const ast = parseWat(compile(src, { optimize: 'speed', wat: true }))
  const visit = (n) => {
    if (!Array.isArray(n)) return
    n.forEach(visit)
    const [op, a, b] = n
    if (PSEUDO[op] && (choice === 'first' || choice === 'poison1')) n.splice(0, 3, PSEUDO[op], a, b)
    else if (PSEUDO[op] && (choice === 'second' || choice === 'poison')) n.splice(0, 3, PSEUDO[op], b, a)
    else if (PSEUDO[op] && choice === 'number') {
      const c = (x) => structuredClone(x), exact = op.endsWith('min') ? 'f64x2.min' : 'f64x2.max'
      n.splice(0, 3, 'v128.bitselect', c(b), ['v128.bitselect', c(a), [exact, a, b], ['f64x2.ne', c(b), c(b)]], ['f64x2.ne', c(a), c(a)])
    } else if (choice.startsWith('poison') && (op === 'f64x2.min' || op === 'f64x2.max')) n.splice(0, n.length, 'v128.const', 'f64x2', '7', '7')
  }
  visit(ast)
  return instantiate(assemble(ast)).exports.run
}

// Extremes carried from round to round: an accumulator's leaf is what the round before left, whose NaN
// or -0 this round's relaxed operators may drop, and no root this round takes.
const RUNNING = `
export let run = (mode, n) => {
  const a = new Float64Array(n), b = new Float64Array(n), V = [NaN, -0, 0, Infinity, -Infinity, 1, -1, 0.5]
  let s = 7
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) | 0
    const r = (s >>> 8) % 64
    a[i] = mode === 0 ? r - 30 : mode === 1 ? V[r & 7] : mode === 2 ? (i === 5 ? NaN : r - 30) : mode === 3 ? (i === 5 ? -0 : r + 1) : i === 5 ? 0 : -r - 1
    b[i] = mode === 1 ? V[(r >> 3) & 7] : 1 + (r & 3)
  }
  let hi = -Infinity, lo = Infinity, top = -Infinity, bottom = Infinity, least = Infinity
  for (let i = 0; i < n; i++) hi = Math.max(hi, a[i])
  for (let i = 0; i < n; i++) lo = Math.min(lo, a[i] * b[i])
  for (let i = 0; i < n; i++) { top = Math.max(top, a[i]); bottom = Math.min(bottom, a[i]) }
  for (let i = 0; i < n; i++) least = Math.min(least, Math.min(a[i], b[i]))
  return [hi, lo, top, bottom, least].map(x => Object.is(x, -0) ? '-0' : String(x)).join()
}`

test('relaxExtremes: lane extremes agree with the host on every relaxed answer, and the test passes numbers', () => {
  const native = oracle(LANES).run
  for (const optimize of [...levels(0, 2, 3, 'size'), { level: 'speed', relaxExtremes: false }, { level: 'speed', relaxedSimd: false }]) {
    const wasm = jz(LANES, { optimize }).exports.run
    for (let mode = 0; mode < 5; mode++) for (const n of [0, 1, 2, 3, 17, 64])
      is(wasm(mode, n), native(mode, n), `${JSON.stringify(optimize)}: mode ${mode}, ${n} lanes`)
  }
  if (onKernel()) return
  ok(find(parseWat(compile(LANES, { optimize: 'speed', wat: true })), n => n[0] === 'f64x2.relaxed_min').length >= 3, 'the speed build relaxes the round')
  for (const choice of ['ieee', 'first', 'second', 'number']) {
    const wasm = answering(LANES, choice)
    for (let mode = 0; mode < 5; mode++) for (const n of [1, 3, 17, 64])
      is(wasm(mode, n), native(mode, n), `relaxed answering ${choice}: mode ${mode}, ${n} lanes`)
  }
  const carried = oracle(RUNNING).run
  ok(find(parseWat(compile(RUNNING, { optimize: 'speed', wat: true })), n => n[0] === 'f64x2.relaxed_max').length >= 2, 'and a running extreme')
  for (const choice of ['ieee', 'first', 'second', 'number']) {
    const wasm = answering(RUNNING, choice)
    for (let mode = 0; mode < 5; mode++) for (const n of [1, 3, 6, 8, 17, 40, 64])
      is(wasm(mode, n), carried(mode, n), `relaxed answering ${choice}, carried: mode ${mode}, ${n} elements`)
  }
  // the second operand's answer (V8 on x64) and the first's, the exact trees poisoned: rounds of
  // numbers, +0 among them, pass the tests and never take them
  for (const choice of ['poison', 'poison1']) {
    const poisoned = answering(LANES, choice)
    for (const mode of [3, 4]) for (const n of [1, 3, 17, 64]) is(poisoned(mode, n), native(mode, n), `${choice}: mode ${mode}, ${n} lanes of numbers never take the exact trees`)
  }
})

// Against a bound, an operand the loop never writes, one pseudo-operator and the bound's mend, set once
// ahead of the loop: a limiter's `Math.min(Math.max(x, lo), hi)` is five instructions a lane pair where
// the two orders of each take eight. With relaxed SIMD and without.
const SIGN = ['v128.const', 'i64x2', '-9223372036854775808', '-9223372036854775808']
const bounds = (relaxed) => {
  const mode = relaxed ? 'relaxed' : 'plain'
  // the forms the pass writes, run over every pair, either side the bound: f64x2.min and f64x2.max but in a NaN's bits
  const V = [NaN, -0, 0, 1, -1, 2.5, Infinity, -Infinity, 5e-324]
  for (const op of ['f64x2.min', 'f64x2.max']) for (const side of [1, 2]) {
    const x = '(v128.load (i32.const 0))', b = '(local.get $b)', tree = side === 2 ? `(${op} ${x} ${b})` : `(${op} ${b} ${x})`
    const ast = () => parseWat(`(module (memory (export "m") 1) (func (export "f") (local $b v128) (local $i i32)
      (local.set $b (v128.load (i32.const 16)))
      (loop $L (v128.store (i32.const 32) ${tree}) (br_if $L (i32.lt_s (local.tee $i (i32.add (local.get $i) (i32.const 1))) (i32.const 1))))))`)
    const short = relaxExtremes(ast(), relaxed)
    // (the copy of an engine or a processor whose own operators are long, whatever this one is)
    for (const n of find(short, n => n[0] === 'if' && n[1]?.[0] === 'local.get' && n[2]?.[0] === 'then' && n[2].some(c => c?.[0] === 'loop'))) n[1] = ['i32.const', 1]
    ok(find(short, n => n[0] === (op.endsWith('min') ? 'f64x2.pmin' : 'f64x2.pmax')).length === 1, `${mode}: ${op}, the bound operand ${side}: one pseudo-operator`)
    const [full, mine] = [ast(), short].map(a => new WebAssembly.Instance(new WebAssembly.Module(assemble(a))).exports)
    let differ = 0
    for (const v of V) for (const w of V) {
      const [want, got] = [full, mine].map(e => { new Float64Array(e.m.buffer, 0, 4).set([v, w, w, v]); e.f(); return [...new Float64Array(e.m.buffer, 32, 2)] })
      if (!want.every((y, i) => Object.is(y, got[i]))) differ++
    }
    is(differ, 0, `${mode}: ${op} against a bound, operand ${side}: the same Numbers over ${V.length * V.length} pairs`)
  }
  const limiter = ['f64x2.min', ['f64x2.max', ['v128.load', g('$p')], g('$lo')], g('$hi')]
  const m = relaxExtremes(['module', ['func', '$f', ['loop', '$L', ['v128.store', g('$q'), structuredClone(limiter)], latch]]], relaxed)
  const choice = find(m, n => n[0] === 'if' && n[2]?.[0] === 'then' && n[2].some(x => x?.[0] === 'loop'))[0]
  const pre = choice[2].slice(1, -1), L = choice[2].at(-1), [clear, nan, mend] = pre.map(x => x[1])
  is(pre.map(x => x[2]), [
    ['v128.and', ['i64x2.eq', g('$lo'), ['v128.const', 'i64x2', '0', '0']], SIGN],
    ['f64x2.ne', g('$lo'), g('$lo')],
    ['v128.or', ['v128.and', g('$hi'), ['i64x2.eq', g('$hi'), SIGN]], ['f64x2.ne', g('$hi'), g('$hi')]],
  ], `${mode}: the lower bound's sign to clear where it is +0 and its NaN, the upper's -0 and NaN, once ahead of the loop`)
  // (with relaxed SIMD the round's leaf is in a local ahead of its tree)
  const form = find(L, n => n[0] === 'v128.or' && n[1]?.[0] === 'f64x2.pmin')[0], leaf = find(form, n => n[0] === 'f64x2.pmax')[0][1]
  is(form, ['v128.or', ['f64x2.pmin', ['v128.or', ['v128.andnot', ['f64x2.pmax', leaf, g('$lo')], g(clear)], g(nan)], g('$hi')], g(mend)],
    `${mode}: one pseudo-operator against each bound, mended`)
  ok(!find(L, n => /relaxed|f64x2\.(min|max)$/.test(n[0]) || n[0] === 'i64x2.bitmask').length, `${mode}: no full operator, no relaxed one, no test`)
  // a bound first, and one bound of two trees: its mend set once
  const twice = relaxExtremes(['module', ['func', '$f', ['loop', '$L',
    ['v128.store', g('$q'), ['f64x2.min', g('$hi'), ['v128.load', g('$p')]]], ['v128.store', g('$r'), ['f64x2.min', ['v128.load', g('$s')], g('$hi')]], latch]]], relaxed)
  const then = find(twice, n => n[0] === 'if' && n[2]?.[0] === 'then' && n[2].some(x => x?.[0] === 'loop'))[0][2]
  is([then.length, find(then, n => n[0] === 'f64x2.pmin').map(n => n[2])], [3, [g('$hi'), g('$hi')]], `${mode}: the bound second in each, one mend for both`)
  // a bound the loop writes is a leaf
  const moving = relaxExtremes(['module', ['func', '$f', ['loop', '$L', ['v128.store', g('$q'), ['f64x2.min', ['v128.load', g('$p')], g('$hi')]], ['local.set', '$hi', ['v128.load', g('$s')]], latch]]], relaxed)
  is(find(moving, n => n[0] === 'f64x2.pmin').length, 2, `${mode}: a bound the loop writes takes both orders`)
}
test('relaxExtremes: against a bound the loop never writes, one pseudo-operator and the bound\'s mend', () => bounds(true))

// Without relaxed SIMD (the default level) a round that holds lane extremes is two copies: every
// tree by the pseudo-operators where the processor's default NaN is negative (x64, whose f64x2.min
// is seven instructions), the round as written where it is not (arm64, one). Either copy answers
// the host on either processor: each is run here whatever NaN this one mints.
test('relaxExtremes: without relaxed SIMD a round is exact by the pseudo-operators where the processor mints the negative NaN', () => {
  const tree = ['f64x2.max', ['f64x2.min', g('$r'), g('$g')], g('$b')]
  const m = relaxExtremes(['module', ['func', '$f', ['loop', '$L', ['local.set', '$m', structuredClone(tree)], ['v128.store', g('$p'), g('$m')], latch, ...stir('$r', '$g', '$b')]]], false)
  is(m[1], ['global', '$__rnz', ['mut', 'f64'], ['f64.const', '-0']], 'a zero the engine cannot fold')
  const fn = m.find(n => Array.isArray(n) && n[0] === 'func')
  is(setOf(fn, '$__rx0')[0][2], ['i64.lt_s', ['i64.reinterpret_f64', ['f64.div', ['global.get', '$__rnz'], ['global.get', '$__rnz']]], ['i64.const', 0]],
    'the sign of the NaN a division of zeros mints')
  const [L, plain] = arms(fn)
  ok(!find(L, n => n[0] === 'if' || /relaxed|f64x2\.(min|max)$/.test(n[0])).length, 'no full operator, no test')
  is([find(L, n => n[0] === 'f64x2.pmin').length, find(L, n => n[0] === 'f64x2.pmax').length], [2, 2], 'each operator both its pseudo-operators')
  is(plain[2], ['local.set', '$m', tree], 'the other copy as written')
  ok(!find(m, n => typeof n[0] === 'string' && n[0].includes('relaxed') || n[1] === '$__rnan').length, 'nothing of relaxed SIMD, no NaN global')
  // a running maximum, which the relaxed operator keeps with a test: its pseudo-operators here
  const [run] = arms(relaxExtremes(['module', ['func', '$f', ['loop', '$L', ['local.set', '$m', ['f64x2.max', g('$m'), ['v128.load', g('$p')]]], latch]]], false).find(n => Array.isArray(n) && n[0] === 'func'))
  is([find(run, n => n[0] === 'f64x2.pmax').length, find(run, n => n[0] === 'i64x2.bitmask').length], [2, 0], 'a running maximum: both pseudo-maxima, no test')
  is(relaxExtremes(['module', ['func', '$f', ['loop', '$L', ['v128.store', g('$p'), ['f64x2.add', g('$a'), g('$b')]], latch]]], false).length, 2, 'a function with no lane extreme is left alone')
  bounds(false)
  if (onKernel()) return
  // the default level's build, each copy forced, against the host
  const native = oracle(LANES).run, text = compile(LANES, { optimize: true, wat: true })
  ok(/f64x2\.pmin/.test(text) && /f64x2\.pmax/.test(text) && !/relaxed/.test(text), 'the default level takes the pseudo-operators and no relaxed one')
  for (const negative of [0, 1]) {
    const ast = parseWat(text)
    let asked = 0
    const visit = (n) => {
      if (!Array.isArray(n)) return
      if (n[0] === 'i64.lt_s' && n[1]?.[0] === 'i64.reinterpret_f64' && n[1][1]?.[0] === 'f64.div') { n.splice(0, n.length, 'i32.const', negative); asked++ }
      else n.forEach(visit)
    }
    visit(ast)
    ok(asked > 0, 'the processor is asked')
    const wasm = instantiate(assemble(ast)).exports.run
    for (let mode = 0; mode < 5; mode++) for (const n of [1, 3, 17, 64])
      is(wasm(mode, n), native(mode, n), `the copy of a ${negative ? 'negative' : 'positive'} NaN: mode ${mode}, ${n} lanes`)
  }
})
