// A loop over a plain array, specialized (src/optimize/specialize.js): its copy leaves where a
// read misses or meets a hole, where a store would grow the array, and where a Number key names
// a property, and the loop as written goes on from there. Two things make it so: the arm that
// grows or reads a property is marked by the emitter (`slowElse`, compile/emit-assign.js and
// module/array.js) and left by the copy, and the forwarding chase every read of a plain array
// holds is no call that writes (`quiet`), without which no such read left a copy at all. Every
// program answers as Node does on walks that stay in the array and walks that leave it; the
// copy's text says what it still calls.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import parseWat from 'watr/parse'
import { levels, onKernel } from './_matrix.js'
import { oracle, funcWat, jz, compile } from './util.js'

const same = (src, calls, name = 'f') => {
  const want = oracle(src)[name]
  for (const optimize of [undefined, 'speed', 'size']) {
    const got = jz(src, optimize === undefined ? {} : { optimize }).exports[name]
    for (const a of calls) ok(Object.is(got(...a), want(...a)), `${JSON.stringify(optimize) ?? 'the leg'}: ${name}(${a.join(', ')}) is ${want(...a)}, got ${got(...a)}`)
  }
}
// The copies of `f`'s loops at 'speed' that no copy leaves to: a loop whose label ends `.f<n>` and
// is no other copy's loop as written (a copy made inside a copy leaves to the outer copy's own).
// Each one's text.
const copies = (src) => {
  const f = funcWat(compile(src, { optimize: 'speed', wat: true }), 'f'), found = []
  for (const m of f.matchAll(/\(loop (\$\S+)\n/g)) {
    let depth = 0, end = m.index
    do { const c = f[end++]; if (c === '(') depth++; else if (c === ')') depth-- } while (depth > 0)
    found.push([m[1], f.slice(m.index, end)])
  }
  return found.filter(([name]) => /\.f\d+$/.test(name) && !found.some(([other]) => other.startsWith(name + '.f'))).map(([, text]) => text)
}
const SLOW = ['$__arr_set_num', '$__arr_set_idx_ptr', '$__arr_prop', '$__typed_idx']
const calls = (text) => SLOW.filter(name => text.includes(`(call ${name}`))
// The loops of `f` at 'speed', parsed, and what each holds: a hop, the forward word's test
// `(i32.eq (i32.load (i32.sub A (i32.const 4))) (i32.const -1))`; a durable save, the test of
// the round's bitmap.
const find = (n, pred, out = []) => { if (Array.isArray(n)) { if (pred(n)) out.push(n); for (let i = 1; i < n.length; i++) find(n[i], pred, out) } return out }
const loopsOf = (src) => find(parseWat(funcWat(compile(src, { optimize: 'speed', wat: true }), 'f')), n => n[0] === 'loop')
const isHop = n => n[0] === 'i32.eq' && Array.isArray(n[1]) && n[1][0] === 'i32.load' && Array.isArray(n[1][1]) && n[1][1][0] === 'i32.sub' &&
  Array.isArray(n[1][1][2]) && Number(n[1][1][2][1]) === 4 && Array.isArray(n[2]) && Number(n[2][1]) === -1
const isSave = n => n[0] === 'global.get' && n[1] === '$__durable_arr_seen'
// a checksum of an array that reads every slot and its length: a hole is 7, a string 11
const SUM = `const sum = (a) => { let s = a.length; for (let i = 0; i < a.length; i++) { const v = a[i]; s = (s * 31 + (v === undefined ? 7 : typeof v === 'number' ? (v !== v ? 13 : v) : 11)) % 1000003 } return s }`

// Reversals of a prefix, as a permutation's flips are: `k` is read off the array itself.
const FLIPS = `${SUM}
export let f = (n, first, rounds) => {
  const a = []
  for (let i = 0; i < n; i++) a.push((i * 7 + 3) % n)
  a[0] = +first   // (an export's argument is of any kind: the array holds Numbers)
  let flips = 0
  for (let r = 0; r < rounds; r++) {
    const k = a[0]
    const k2 = (k + 1) >> 1
    for (let i = 0; i < k2; i++) { const t = a[i]; a[i] = a[k - i]; a[k - i] = t }
    flips += k2
  }
  return sum(a) * 100 + flips
}`

test('plain array copies: a swap loop answers as Node does, in the array and past it', () => {
  // in the array; at its last slot; one past it (a read of nothing, a store that grows); far past it
  same(FLIPS, [[8, 3, 4], [8, 7, 3], [8, 8, 2], [8, 9, 2], [8, 20, 2], [1, 0, 3], [2, 1, 5]])
  // a key that names no element: a fraction, a negative, no number
  same(FLIPS, [[8, 2.5, 2], [8, -3, 2], [8, 0 / 0, 2], [8, 4294967294, 1], [8, 4294967296, 1]])
  if (onKernel()) return
  // (the swap loop's: it holds the stores and no loop)
  const inner = copies(FLIPS).filter(c => c.includes('f64.store') && !c.includes('(loop ', 1))
  ok(inner.length > 0, 'the swap loop has a copy')
  is(inner.flatMap(calls), [], 'the copy calls nothing for a store that grows or a key that names a property')
  ok(inner.some(c => c.includes('(br_if $__sp')), 'a read of the copy leaves where it misses')
})

test('plain array copies: holes, NaN elements and other values leave the copy', () => {
  const src = (fill) => `${SUM}
export let f = (n, at) => {
  const a = new Array(n)
  ${fill}
  let s = 0
  for (let r = 0; r < 3; r++) for (let i = 0; i + 1 < n; i++) { const t = a[i]; a[i] = a[i + 1]; a[i + 1] = t; if (t === t) s += 1 }
  return sum(a) * 10 + s
}`
  const ARGS = [[0, 0], [1, 0], [6, 0], [6, 2], [6, 5], [9, 4], [9, 20]]
  same(src('for (let i = 0; i < n; i++) if (i !== at) a[i] = i * 3'), ARGS)
  same(src('for (let i = 0; i < n; i++) a[i] = i === at ? 0 / 0 : i * 3'), ARGS)
  same(src('for (let i = 0; i < n; i++) a[i] = i * 3\n  if (at < n) a[at] = undefined'), ARGS)
  same(src(`for (let i = 0; i < n; i++) a[i] = i === at ? 'x' : i * 3`), ARGS)
  same(src('for (let i = 0; i < n; i++) a[i] = i === at ? -0 : i * 0.5'), ARGS)
})

test('plain array copies: a store that grows the array in the loop, and the reads after it', () => {
  // each round stores one past what it read: the array grows a slot a round from `from` on
  same(`${SUM}
export let f = (n, from) => {
  const a = [1, 2]
  for (let i = 0; i < n; i++) { const j = i < from ? i % 2 : i; a[j + 1] = (a[j] === undefined ? 5 : a[j]) + 1 }
  return sum(a)
}`, [[0, 0], [5, 9], [5, 2], [9, 0], [40, 3], [40, 39]])
  // far past the end: the slots between are holes
  same(`${SUM}
export let f = (n, far) => {
  const a = [1, 2, 3]
  let s = 0
  for (let i = 0; i < n; i++) { s += a[i % 3]; if (i === 4) a[far] = 9; a[i % 3] = s % 17 }
  return sum(a) + s
}`, [[3, 5], [9, 3], [9, 5], [9, 40], [9, -1], [9, 1.5]])
})

test('plain array copies: an array that moved is read where it went', () => {
  // `b` names the array where it stood before the pushes moved it: its reads chase the forward
  same(`${SUM}
export let f = (n, more) => {
  const a = [3, 1, 2], b = a
  for (let i = 0; i < more; i++) a.push(i + 4)
  let s = 0
  for (let r = 0; r < 2; r++) for (let i = 0; i < n; i++) { const t = b[i]; b[i] = a[n - 1 - i]; a[n - 1 - i] = t; s += b[i] === undefined ? 1 : b[i] }
  return sum(a) + sum(b) * 7 + s
}`, [[0, 0], [3, 0], [3, 1], [3, 100], [8, 5], [8, 100], [103, 100], [104, 100]])
  // the array moves inside the loop, by a push through its other name
  same(`${SUM}
export let f = (n, at) => {
  const a = [3, 1, 2, 5], b = a
  let s = 0
  for (let i = 0; i < n; i++) { s += b[i % 4] * (i + 1); if (i === at) for (let k = 0; k < 40; k++) a.push(k); b[i % 4] = s % 13 }
  return sum(a) + sum(b) * 7 + s
}`, [[0, 0], [6, 9], [6, 2], [12, 0], [12, 11]])
})

// A permutation's rounds over arrays the call made: a copy of one into the other, a reversal of
// the copy's prefix, a rotation of the source. Each inner loop has a copy, and the copies of a
// copy write their receiver back where they leave (src/optimize/specialize.js): past the label a
// read leaves to stands the box taken before the loop, so no loop of the nest rebinds an array
// and each array asks whether its block moved once, before the nest (optimize/forward-hops.js).
// A key that names no element is the runtime's read of a property (`__arr_prop`), cold as a
// store's is. `new Array(n).fill(0)` is storage the call made, as `new Array(n)` is, so a store
// into it takes no durable save (compile/analyze/frame-effects.js `isLiteral`).
const NEST = (fill = 'q[i] = (i * 3 + 1) % n', setup = '', inLoop = '') => `${SUM}
export let f = (n, rounds, v) => {
  const p = new Array(n).fill(0), q = new Array(n).fill(0), p2 = p
  for (let i = 0; i < n; i++) ${fill}
  ${setup}
  let s = 0
  for (let r = 0; r < rounds; r++) {
    for (let i = 0; i < n; i++) p[i] = q[i]
    const k = p2[0], k2 = (k + 1) >> 1
    for (let i = 0; i < k2; i++) { const t = p[i]; p[i] = p[k - i]; p[k - i] = t }
    const q0 = q[0]
    for (let i = 0; i < n - 1; i++) q[i] = q[i + 1]
    q[n - 1] = q0
    ${inLoop}
    const e = p2[n - 1]
    s = (s * 31 + (typeof e === 'number' ? (e === e ? e : 13) : 11)) % 1000003
  }
  return sum(p) * 7 + sum(q) + s
}`

test('plain array copies: a nest over arrays the call made asks its hops once and saves nothing', () => {
  const ROUNDS = [[1, 3, 0], [5, 7, 0], [9, 30, 0], [0, 2, 0]]
  same(NEST(), ROUNDS)
  // a key that names no element or one past the array (a store that grows it), at the first slot
  const at0 = NEST(undefined, 'q[0] = v')
  same(at0, [[6, 4, 0 / 0], [6, 4, 'x'], [6, 4, -0], [6, 4, 2.5], [6, 4, -3], [6, 4, 4294967296], [6, 4, 4294967294], [6, 4, 8], [6, 4, 40], [6, 4, undefined]])
  // a read under a negative key, each round
  same(NEST(undefined, 'q[0] = v', 's += p[k - n] === undefined ? 1 : 2'), [[6, 4, 2], [6, 4, 7], [6, 4, 1.5]])
  // a hole, a NaN element, a string among the elements, -0
  same(NEST('if (i !== 2) q[i] = (i * 3 + 1) % n'), [[6, 5, 0], [9, 12, 0]])
  same(NEST('q[i] = i === 3 ? 0 / 0 : i === 4 ? \'s\' : i === 1 ? -0 : (i * 3 + 1) % n'), [[6, 5, 0], [9, 12, 0]])
  // the source moved before the nest, the copy moved inside it
  same(NEST(undefined, 'for (let j = 0; j < 40; j++) q.push(j % n)'), [[6, 5, 0], [9, 12, 0]])
  same(NEST(undefined, '', 'if (r === v) for (let j = 0; j < 40; j++) p.push(j % n)'), [[6, 5, 2], [9, 12, 0], [9, 12, 11]])
  if (onKernel()) return
  ok(copies(NEST()).length > 0, 'the nest has copies')
  const loops = loopsOf(NEST())
  ok(loops.length >= 4, 'the nest stands')
  for (const l of loops) {
    is(find(l, isHop).length, 0, `${l[1]} asks no hop`)
    is(find(l, isSave).length, 0, `${l[1]} saves nothing`)
  }
})

// A sieve's flags, made and filled in one statement: the allocation is read into a local of its
// own before the fill (compile/plan/site-receivers.js), named nowhere else, so the flags are the
// call's storage too and the store loop saves nothing. A fill's result that is a startup array,
// or that an own `fill` returns, stays saved: the reset restores it.
test('plain array copies: what a fill returns is the array the call made, where nothing comes between', () => {
  const SIEVE = `export let f = (n) => {
  const flags = new Array(n + 1).fill(true)
  let count = 0
  for (let i = 2; i <= n; i++) if (flags[i]) { count++; for (let k = i + i; k <= n; k += i) flags[k] = false }
  return count
}`
  same(SIEVE, [[1], [2], [30], [1000]])
  // (each a call of its own, the reset after it: a startup array the fill's own result is, one an
  // array's own `fill` returns, one an object's `fill` returns)
  const SAVED = `const g = [1, 2, 3, 4], h = []
for (let i = 5; i < 7; i++) h.push(i)
export let fg = (v) => { const b = g.fill(v); b[1] = 9; return g.join() }
export let fa = (v) => { const a = new Array(3); a.fill = () => h; const c = a.fill(0); c[0] = v; return h.join() + a.length }
export let fo = (v) => { const o = { fill () { return h } }, d = o.fill(0); d[1] = v; return h.join() }
export let get = () => g.join() + ':' + h.join()`
  for (const optimize of levels(false, 2, 3, 'speed')) {
    const m = jz(SAVED, { optimize })
    for (const name of ['fg', 'fa', 'fo']) {
      is(m.exports[name](7), oracle(SAVED)[name](7), `${name}(7) at ${optimize}`)
      m.instance.exports.__jz_clear()
      is(m.exports.get(), '1,2,3,4:5,6', `the reset restores what ${name} stored into at ${optimize}`)
    }
  }
  if (onKernel()) return
  const loops = loopsOf(SIEVE)
  ok(loops.length > 0, 'the sieve keeps its loops')
  for (const l of loops) is(find(l, isSave).length, 0, `${l[1]} saves nothing`)
})

test('plain array copies: the arm that grows is no gain by itself', () => {
  // three stores a round and nothing a copy would narrow: a copy that leaves where a store grows
  // the array would be the same loop twice
  const src = `let q = [0, 0, 0, 0, 0, 0]
export let f = () => { for (let i = 0; i < 4; i++) { q[i] = 1; q[i + 1] = 2; q[i + 2] = 3 } return q.length * 100 + q[0] + q[3] + q[5] }
export let g = (far) => { q[far] = 1; return q.length }
export let cut = () => { q = [7]; return q.length }`
  const want = oracle(src), got = jz(src, { optimize: 'speed' }).exports
  // (the array as made, grown by another export, and one a round of the loop grows)
  for (const call of [['f'], ['g', 9], ['f'], ['cut'], ['f'], ['g', 40], ['f']]) is(got[call[0]](call[1]), want[call[0]](call[1]), `${call[0]}(${call[1] ?? ''})`)
  if (onKernel()) return
  is(copies(src).length, 0, 'the loop has no copy')
})

test('plain array copies: a copy that leaves nowhere else keeps the arm that grows', () => {
  // A sieve's store loop: nothing in it is read and nothing assumed, so a copy of it would have no way
  // out and no test ahead of it, and it takes none. A leave at the store's growing arm, which never runs
  // here, would bring the loop as written back behind such a copy: the function would hold both.
  const src = `const sieve = (flags, size) => {
  let primes = 0
  for (let i = 2; i <= size; i++) if (flags[i - 1]) { primes++; let k = i + i; while (k <= size) { flags[k - 1] = false; k += i } }
  return primes
}
export let f = () => { const flags = new Array(5000); flags.fill(true); return sieve(flags, 5000) }
export let g = (size) => { const flags = new Array(40); flags.fill(true); return sieve(flags, size) + flags.length * 1000 }`
  same(src, [[]])
  // (past the array's end the store grows it, in the copy or behind it)
  same(src, [[0], [10], [40], [41], [97]], 'g')
  if (onKernel()) return
  const text = funcWat(compile(src, { optimize: 'speed', wat: true }), 'sieve')
  const labels = [...text.matchAll(/\(loop (\$\S+)\n/g)].map(m => m[1])
  const stores = labels.filter(l => { const at = text.indexOf(`(loop ${l}\n`); return text.slice(at, text.indexOf('(loop ', at + 6) < 0 ? text.length : text.indexOf('(loop ', at + 6)).includes('f64.store') })
  ok(stores.length > 0, 'the store loop stands')
  const written = l => l.replace(/\.f\d+$/, '')
  for (const l of stores) is(labels.filter(m => written(m) === written(l)).length, 1, `${written(l).replace(/[^\x20-\x7e]/g, '')} stands once`)
})
