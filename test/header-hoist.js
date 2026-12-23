// A loop that writes no array header (its stores are element stores, its
// calls change no header) reads a present array's forwarding word and length
// once, before the loop (optimize/licm.js, ir/pointers.js fwdOffsetIR's value
// form): `mul(out, a[i], b[i])` over module arrays of arrays resolves `a` and
// `b` ahead of the loop and tests only the index inside. A loop that grows an
// array keeps the reads inside. One that reads an array its binding may not
// hold tests the binding once, ahead of the loop and under the loop's own exit
// (optimize/licm.js hoistLoopGuards), and the header reads follow the test out:
// a loop of no pass still reads nothing, and throws nothing.
// A durable array such a loop stores into is saved for the reset before the
// loop, once (compile/emit/control-flow.js durableLoopArrays).
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import { belowOpt, levels } from './_matrix.js'
import { agree, jzWat, funcWat, oracle, run, wat, jz } from './util.js'

const fnText = (text, name) => funcWat(text, name + '$exp', name)

const src = `const a = [], b = [], out = [0, 0, 0, 0], grown = []
  for (let i = 0; i < 64; i++) { a.push([i, i + 1, i + 2, i + 3]); b.push([i * 2, 1, 2, 3]) }
  const mul = (o, p, q) => { o[0] = p[0] * q[0] + p[1] * q[1]; o[1] = p[2] * q[2]; o[2] = p[3] + q[3]; o[3] = 1; return o }
  export const run = (n) => { let acc = 0; for (let i = 0; i < n; i++) { mul(out, a[i], b[i]); acc += out[0] + out[1] + out[2] } return acc }
  export const grow = (n) => { let acc = 0; for (let i = 0; i < n; i++) { a.push([i,0,0,0]); grown.push(i); acc += a[i][0] } return acc + grown.length }
  let c
  export const bind = () => { c = a; return c.length }
  export const sum = (n) => { let s = 0; for (let i = 0; i < n; i++) s += c[i][0]; return s }
  const big = (p, q) => { let s = 0; for (let k = 0; k < 4; k++) { s += p[k] * q[k]; s -= p[k] / (q[k] + 1); s *= 1.0001; s += p[3 - k] - q[3 - k] } out[0] = s; out[1] = s * 2; out[2] = s * 3; return s + out[1] }
  const pushed = (x) => { a.push([x,0,0,0]); grown.push(x); return grown.length }
  export const viaCall = (n) => { let acc = 0; for (let i = 0; i < n; i++) acc += big(a[i], b[i]); return acc }
  export const viaPush = (n) => { let acc = 0; for (let i = 0; i < n; i++) acc += pushed(a[i][0]); return acc }
  export const left = (k) => out[k & 3]`

// Each executed loop excludes the next guarded arm's preheader.
const loopBody = (fn) => innermost(fn).join('\n')
const before = (fn) => fn.slice(0, fn.indexOf('(loop '))

test('header hoist: the kernels answer what the host answers, a zero-trip loop reads nothing', () => {
  for (const optimize of levels(0, 2, 3)) {
    const srcBuilt = jzWat(src, { optimize })
    for (const n of [0, 1, 64]) agree(srcBuilt, 'run', [n], undefined, `run(${n}) at ${optimize}`)
    const host = oracle(src), jz = run(src, { optimize })
    throws(() => jz.run(70), 'a read past a: the element has no [0]'); throws(() => host.run(70))
    is(jz.sum(0), host.sum(0), `sum(0) before bind at ${optimize}: the missing receiver is never read`)
    throws(() => jz.sum(1), 'sum(1) before bind reads the missing receiver'); throws(() => host.sum(1))
    is(jz.bind(), host.bind()); is(jz.sum(5), host.sum(5), `sum(5) after bind at ${optimize}`)
    is(jz.grow(3), host.grow(3), `grow(3) at ${optimize}`)
    is(jz.viaCall(64), host.viaCall(64), `viaCall(64) at ${optimize}`)
    is(jz.viaPush(3), host.viaPush(3), `viaPush(3) at ${optimize}`)
  }
})

// A call the loop makes settles by the callee's own body (optimize/effects.js `header`):
// one that stores elements only lets the hops out, one that grows an array keeps them in.
test('header hoist: a header-safe callee lets the hops out, a growing one keeps them in', () => {
  if (belowOpt(2)) return
  const text = wat(src, { optimize: 2 })
  // The hoist runs before watr inlines `big`: only the census lets it through then.
  const call = fnText(text, 'viaCall'), push = fnText(text, 'viaPush')
  is((loopBody(call).match(/call \$__ptr_offset_fwd/g) || []).length, 0, 'no forwarding hop inside a loop calling a header-safe function')
  ok(/call \$__ptr_offset_fwd/.test(loopBody(push)), 'a loop calling a function that pushes keeps the hop inside')
})

test('header hoist: the forwarding hop and the length leave the loop, the barrier goes first', () => {
  if (belowOpt(2)) return
  const text = wat(src, { optimize: 2 })
  const fn = fnText(text, 'run')
  is((loopBody(fn).match(/call \$__ptr_offset_fwd/g) || []).length, 0, 'no forwarding hop inside the loop')
  is((loopBody(fn).match(/i32\.load/g) || []).length, 0, 'no header word read inside the loop')
  ok(/local\.set \$__li/.test(before(fn)), 'the invariants sit before the loop')
  let previous = 0
  const loops = innermost(fn)
  ok(loops.length > 0, 'the guarded loop paths remain present')
  for (const loop of loops) {
    const at = fn.indexOf(loop, previous), prefix = fn.slice(previous, at)
    is((prefix.match(/call \$__durable_arr_snap/g) || []).length, 1, 'each path saves the durable array once before its loop')
    previous = at + loop.length
  }
  ok(/call \$__ptr_offset_fwd/.test(loopBody(fnText(text, 'grow'))), 'a loop that grows an array keeps the hop inside')
  const sum = fnText(text, 'sum')
  ok(!/i32\.load/.test(loopBody(sum)), 'a receiver that may be missing leaves no header read inside')
  ok(/i64\.eq\s*\(local\.get \$\w+\)\s*\(global\.get \$__fc\d+\)\)\s*\(then\s*\(call \$__throw_property_nullish\)/.test(before(sum)), 'its test stands ahead of the loop')
})

// The reset keeps its meaning with the barrier ahead of the loop: round 2
// starts from what module init left, however many times the loop stored.
test('header hoist: a reset restores the array the loop stored into', () => {
  for (const optimize of levels(0, 2)) {
    const { exports, memory } = jz(src, { optimize })
    const first = exports.run(64)
    is(exports.run(64), first, 'a second call sees no difference: out is overwritten each pass')
    ok(exports.left(2) > 0, 'the last round\'s product stands in out')
    memory.reset()
    is(exports.left(2), 0, 'out is what module init left')
    is(exports.run(64), first, 'round 2 answers the same')
  }
})

test('header hoist: an array held as its elements\' locals has no header to save before the loop', () => {
  // at level 0 the array is its elements' locals (analyze's flat objects), and the save named an array no local held
  const src = `export function run (n) { let s = [0, 0]; for (let i = 0; i < n; i++) { s[0] = s[0] + 1; s[1] = s[0] * 2 } return s[0] + s[1] }`
  const host = oracle(src).run
  for (const optimize of levels(0, 2, 3)) for (const n of [3, 0]) is(jz(src, { optimize }).exports.run(n), host(n), `run(${n}) at ${optimize}`)
})

// A typed array binding assigned more than once stays a boxed f64 (`let a =
// new Float32Array(8)`, grown later); its length word is as fixed as a
// pointer local's, read through the low word of the box.
const grownSrc = `export function f(n, m) {
    let a = new Float32Array(8), s = 0
    const idx = new Int32Array(64)
    for (let k = 0; k < 64; k++) idx[k] = (k * 7 + n) % m
    for (let r = 0; r < n; r++) {
      if (a.length < r) a = new Float32Array(r * 2)
      for (let i = 0; i < 64; i++) { const j = idx[i]; a[j] = i; s += a[j >> 1] }
    }
    return s
  }`
// The loops that hold no other loop, as text.
const innermost = (fn) => {
  const out = []
  for (let at = fn.indexOf('(loop '); at >= 0; at = fn.indexOf('(loop ', at + 1)) {
    let depth = 0, end = at
    for (; end < fn.length; end++) { if (fn[end] === '(') depth++; else if (fn[end] === ')' && --depth === 0) break }
    const body = fn.slice(at, end + 1)
    if (body.indexOf('(loop ', 1) < 0) out.push(body)
  }
  return out
}

test('header hoist: a regrown typed array answers what the host answers', () => {
  for (const optimize of levels(0, 2, 3))
    for (const [n, m] of [[0, 8], [3, 8], [9, 8], [20, 16], [20, 64], [40, 200], [5, -7]])
      agree(grownSrc, 'f', [n, m], { optimize }, `f(${n}, ${m}) at ${optimize}`)
})

test('header hoist: the length of a regrown typed array is read before the loop', () => {
  if (belowOpt(2)) return
  const fn = fnText(wat(grownSrc, { optimize: { level: 2, specializeLoops: false } }), 'f')
  const loops = innermost(fn).filter(l => /f32\.store/.test(l))
  ok(loops.length > 0, 'the loop that stores is there')
  for (const l of loops) is((l.match(/i32\.load/g) || []).length, 1, 'the index is the one word read inside the loop that stores')
})

// A box may hold no array: its header is read where the loop reads it, so a
// loop that runs no round reads nothing.
test('header hoist: a binding that may hold no array keeps its header read in the loop', () => {
  const src = `const make = n => { if (!n) return null; const a = new Float64Array(n); for (let i = 0; i < n; i++) a[i] = i + 1; return a }
    const forward = n => make(n)
    const sum = (a, n) => { let s = 0; for (let i = 0; i < n; i++) s += a[i]; return s }
    export const f = n => sum(forward(n), n)`
  for (const optimize of levels(0, 2, 3)) for (const n of [0, 1, 8, 0, 3]) agree(src, 'f', [n], { optimize }, `f(${n}) at ${optimize}`)
})

// A module `let` a function reassigns is saved before a loop that runs no
// code of the program's (flow-types.js assignedOver): nothing in it can make
// the binding name another array. A loop that calls keeps the test at each store.
const held = `let t = [0, 0, 0, 0]
  export const swap = () => { t = [9, 9, 9, 9]; return 0 }
  export const fill = (v) => { for (let i = 0; i < t.length; i++) t[i] = v + i; return t[0] + t[3] }
  const touch = (i) => { if (i === 2) t = [7, 7, 7, 7]; return 0 }
  export const fillCalling = (v) => { for (let i = 0; i < t.length; i++) { t[i] = v + i; touch(i) } return t[0] + t[3] }
  export const read = () => t[0] * 1000 + t[1] * 100 + t[2] * 10 + t[3]`

test('header hoist: a module let the loop cannot rebind is saved before the loop, and the reset restores it', () => {
  for (const optimize of levels(0, 2, 3)) {
    const host = oracle(held), { exports, memory } = jz(held, { optimize })
    is(exports.fill(3), host.fill(3), `fill(3) at ${optimize}`)
    is(exports.read(), host.read(), `read after fill at ${optimize}`)
    memory.reset()
    is(exports.read(), 0, `the reset restores the array the start made at ${optimize}`)
    is(exports.fillCalling(1), oracle(held).fillCalling(1), `fillCalling(1) at ${optimize}`)
  }
  if (belowOpt(2)) return
  const text = wat(held, { optimize: { level: 2, sourceInline: false } })
  const fill = fnText(text, 'fill'), calling = fnText(text, 'fillCalling'), from = (fn) => fn.slice(fn.indexOf('(loop '))
  ok(fill.includes('(loop ') && !/__durable_arr_seen/.test(from(fill)), 'the loop that runs no code stores with no snapshot test')
  ok(/call \$__durable_arr_snap/.test(before(fill)), 'it saves the array before the loop')
  ok(calling.includes('(loop ') && /__durable_arr_seen/.test(from(calling)), 'a loop whose call may rebind the binding tests at the store')
})
