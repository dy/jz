// A loop that writes no memory and calls nothing that returns reads its invariant loads once
// before it (src/optimize/still-loads.js): the work every round runs before
// anything can leave it, where its addresses hold still.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { levels } from './_matrix.js'
import { oracle, jz, compile } from './util.js'
import { hoistStillLoads } from '../src/optimize/still-loads.js'

const g = (n) => ['local.get', n], k = (v) => ['i32.const', v]
const latch = ['br_if', '$L', ['i32.lt_s', ['local.tee', '$i', ['i32.add', g('$i'), k(1)]], g('$n')]]
const fn = (...body) => ['func', '$f', ['param', '$p', 'i32'], ['param', '$n', 'i32'], ['local', '$i', 'i32'], ['local', '$q', 'i32'], ['local', '$s', 'f64'], ...body]
const one = (...body) => hoistStillLoads(['module', fn(...body)])[1]

test('stillLoads: a load at an address the loop holds, a write of an invariant once, move ahead of it', () => {
  const read = ['f64.load', 'offset=8', ['local.get', '$q']]
  const out = one(['loop', '$L', ['local.set', '$q', ['i32.load', g('$p')]], ['local.set', '$s', ['f64.add', g('$s'), read]], latch])
  is(out.slice(8), [
    ['local.set', '$q', ['i32.load', g('$p')]],
    ['local.set', '$__still0', read],
    ['loop', '$L', ['local.set', '$s', ['f64.add', g('$s'), g('$__still0')]], latch],
  ], 'the pointer is read ahead, the field through it too, and the round reads the local')
  is(out[7], ['local', '$__still0', 'f64'], 'of the field\'s type')
})

test('stillLoads: a write without a load moves only ahead of a load that reads it', () => {
  const at = ['local.set', '$q', ['i32.add', g('$p'), k(8)]]
  is(one(['loop', '$L', at, ['local.set', '$s', ['f64.add', g('$s'), ['f64.load', g('$q')]]], latch]).slice(8), [
    at, ['local.set', '$__still0', ['f64.load', g('$q')]],
    ['loop', '$L', ['local.set', '$s', ['f64.add', g('$s'), g('$__still0')]], latch],
  ], 'the address the load reads goes ahead with it')
  const m = ['module', fn(['loop', '$L', at, ['local.set', '$s', ['f64.add', g('$s'), ['f64.convert_i32_s', g('$q')]]], latch])]
  const before = JSON.parse(JSON.stringify(m))
  is(hoistStillLoads(m), before, 'no load reads it: watr\'s LICM moves it')
})

test('stillLoads: a loop that stores or calls, a load after a branch and a local written twice keep their reads', () => {
  const kept = (body, why) => { const m = ['module', fn(body)], before = JSON.parse(JSON.stringify(m)); is(hoistStillLoads(m), before, why) }
  const read = ['f64.load', g('$p')]
  kept(['loop', '$L', ['local.set', '$s', ['f64.add', g('$s'), read]], ['f64.store', g('$p'), g('$s')], latch], 'a store')
  kept(['loop', '$L', ['local.set', '$s', ['f64.add', g('$s'), read]], ['call', '$g'], latch], 'a call')
  kept(['loop', '$L', ['br_if', '$L', g('$q')], ['local.set', '$s', ['f64.add', g('$s'), read]], latch], 'a load past a branch')
  kept(['loop', '$L', ['local.set', '$s', ['f64.add', g('$s'), ['f64.load', g('$i')]]], latch], 'an address the loop moves')
  // a local written twice keeps its writes and the reads through it; the load of its first value is read ahead
  const twice = one(['loop', '$L', ['local.set', '$q', ['i32.load', g('$p')]], ['local.set', '$q', ['i32.add', g('$q'), k(1)]], ['local.set', '$s', ['f64.load', g('$q')]], latch])
  is(twice.slice(8), [['local.set', '$__still0', ['i32.load', g('$p')]],
    ['loop', '$L', ['local.set', '$q', g('$__still0')], ['local.set', '$q', ['i32.add', g('$q'), k(1)]], ['local.set', '$s', ['f64.load', g('$q')]], latch]], 'a local written twice')
})

test('stillLoads: the guard a round tests first reads ahead, and its reads past the guard read the local', () => {
  const len = ['i32.load', g('$p')], guard = ['br_if', '$X', ['i32.ge_u', g('$i'), len]]
  const out = one(['block', '$X', ['loop', '$L', guard, ['local.set', '$s', ['f64.convert_i32_u', len]], latch]])
  is(out.slice(8), [['block', '$X',
    ['local.set', '$__still0', len],
    ['loop', '$L', ['br_if', '$X', ['i32.ge_u', g('$i'), g('$__still0')]], ['local.set', '$s', ['f64.convert_i32_u', g('$__still0')]], latch],
  ]], 'the guard\'s load runs every round before the guard leaves: it goes ahead, and its repeat reads it')
  const test = one(['block', '$X', ['loop', '$L', ['if', ['i32.eqz', len], ['then', ['br', '$X']]], latch]])
  is(test[8][2], ['local.set', '$__still0', ['i32.eqz', len]], 'an if\'s test runs before its arms, the work over its load with it')
})

test('stillLoads: a call a trap follows returns to no round, and leaves the loop its reads', () => {
  const read = ['f64.load', g('$p')], thrower = ['if', g('$q'), ['then', ['call', '$throw'], ['unreachable']]]
  const out = one(['loop', '$L', ['local.set', '$s', ['f64.add', g('$s'), read]], thrower, latch])
  is(out.slice(8), [['local.set', '$__still0', read], ['loop', '$L', ['local.set', '$s', ['f64.add', g('$s'), g('$__still0')]], thrower, latch]], 'a thrower\'s call')
  const dropped = ['if', g('$q'), ['then', ['call', '$throw'], ['drop', ['unreachable']]]]
  is(one(['loop', '$L', ['local.set', '$s', ['f64.add', g('$s'), read]], dropped, latch])[8], ['local.set', '$__still0', read], 'a trap its value drops')
  const kept = (body, why) => { const m = ['module', fn(body)], before = JSON.parse(JSON.stringify(m)); is(hoistStillLoads(m), before, why) }
  kept(['loop', '$L', ['local.set', '$s', ['f64.add', g('$s'), read]], ['if', g('$q'), ['then', ['call', '$throw', ['f64.store', g('$p'), g('$s')]], ['unreachable']]], latch], 'its operands store')
  kept(['loop', '$L', ['local.set', '$s', ['f64.add', g('$s'), read]], ['if', g('$q'), ['then', ['call', '$g'], ['br', '$L']]], latch], 'a call that returns')
  kept(['loop', '$L', ['local.set', '$s', ['f64.add', g('$s'), read]], ['if', g('$q'), ['then', ['call', '$g'], ['drop', ['i32.add', ['call', '$h'], ['unreachable']]]]], latch], 'a call whose trap waits on another call')
})

// Fields of records a read-only loop reads through pointers, beside one it writes.
const FIELDS = `
class P { constructor(a, b) { this.a = a; this.b = b } }
const ps = [new P(1, 2), new P(3, 4), new P(NaN, -0)]
export let run = (n, k) => {
  const q = ps[k % 3]
  let s = 0
  for (let i = 0; i < n; i++) s += q.a * i - q.b
  const out = new Float64Array(n)
  for (let i = 0; i < n; i++) { out[i] = q.a + i; s += out[i] }
  return s
}`

test('stillLoads: reads moved ahead of a loop answer what the loop read, with and without the pass', () => {
  const native = oracle(FIELDS).run
  for (const optimize of [...levels(0, 2, 3, 'size'), { level: 'speed', stillLoads: false }]) {
    const wasm = jz(FIELDS, { optimize }).exports.run
    for (const n of [0, 1, 5]) for (const kk of [0, 1, 2]) is(wasm(n, kk), native(n, kk), `${JSON.stringify(optimize)}: ${n} rounds, record ${kk}`)
  }
})

// Tables of a ring a closure reads, each read guarded: a guard on the ring's length first, a
// test for a row that may be missing, a read that may miss (bench/decode-dsd's push).
const RING = `
const rows = [new Float32Array([1, 2, 3, 4]), new Float32Array([5, 6, 7, 8]), new Float32Array([9, 10, 11, 12])]
const make = (m) => {
  const buf = new Uint8Array(4)
  let pos = 0
  return (byte, n) => {
    buf[pos] = byte
    let s = 0
    for (let i = 0; i < n; i++) {
      const a = buf[pos - i & m], b = buf[pos + i & 3]
      s += rows[i][a] + rows[i][b]
    }
    pos = pos + 1 & 3
    return s
  }
}
export let run = (n, m) => {
  const push = make(m)
  let s = 0
  for (let k = 0; k < 6; k++) s += push(k * 3 & 7, n)
  return s
}`

test('stillLoads: a ring\'s guarded reads answer what they read, with and without the pass', () => {
  const held = (stillLoads) => (compile(RING, { wat: true, optimize: { level: 'speed', stillLoads } }).match(/local\.set \$__still/g) || []).length
  ok(held(true) > 0, 'the cursor and the ring\'s length read ahead of the loop over the rows')
  is(held(false), 0, 'and none without the pass')
  const native = oracle(RING).run
  for (const optimize of [...levels(0, 2, 3, 'size', 'speed'), { level: 'speed', stillLoads: false }]) {
    const wasm = jz(RING, { optimize }).exports.run
    for (const n of [0, 1, 3]) for (const m of [3, 7]) is(wasm(n, m), native(n, m), `${JSON.stringify(optimize)}: ${n} rows, mask ${m}`)
  }
})

// A read that moves takes the writes it reads ahead of it, each with the write its own value is a plain
// copy of: the index of a checked read is one local set from another, and where that one stayed behind
// the check asked of index 0, and the read past it answered what lies outside the array.
test('stillLoads: a checked read the loop holds still tests the index it reads', () => {
  const moved = one(['loop', '$L', ['local.set', '$q', g('$p')], ['local.set', '$i', g('$q')], ['local.set', '$s', ['f64.load', g('$i')]], ['br_if', '$L', ['i32.lt_s', g('$n'), k(1)]]])
  is(moved.slice(7, 10), [['local.set', '$q', g('$p')], ['local.set', '$i', g('$q')], ['local.set', '$s', ['f64.load', g('$i')]]], 'each write before what reads it')
  const bodies = ['c = o[i + j]; a = c << 5', 'c = o[i + j]; a = a + (c << 5) | 0', 'c = o[i]; a = (a ^ c) + 1 | 0', 'c = o[i - j]; a += c === undefined ? 3 : c']
  const src = `const o = new Int16Array(16); for (let q = 0; q < 16; q++) o[q] = Math.imul(q + 3, 0x9e3779b1)\n${bodies.map((b, n) => `export const f${n} = (i, j) => { i = i | 0; j = j | 0; let a = 0, c = 0; for (let k = 0; k < 18; k++) { ${b} } return a }`).join('\n')}`
  const want = oracle(src)
  for (const optimize of levels(0, 2, 'size', 'speed')) {
    const got = jz(src, { optimize }).exports
    for (let n = 0; n < bodies.length; n++) for (const x of [[0, 0], [3, 4], [15, 16], [100, 2], [-1, 0], [7, -9]]) is(got['f' + n](...x), want['f' + n](...x), `${optimize}: ${bodies[n]} at ${x}`)
  }
})
