// What a pass costs, by the ops it runs (optimize/vectorize/cost-model.js): the rules of the measure the lifts are
// chosen by, asked of the measure itself. What it was fitted to, and the lifts it takes: test/simd.js, bench/_loops.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { REORDER, beatsInner, counts, idleCost, isProfitable, stripCost, takes } from '../src/optimize/vectorize/cost-model.js'
import { compile, oracle, run } from './util.js'
import { levels, ownedLevels } from './_matrix.js'

const g = (n) => ['local.get', n], NONE = new Map([['$i', 1]])
const at = (p, k = 0) => ['f64.load', `offset=${k}`, ['i32.add', g(p), ['i32.shl', g('$i'), ['i32.const', 3]]]]
const work = ['local.set', '$s', ['f64.div', ['f64.sqrt', at('$a')], ['f64.add', at('$b'), g('$x')]]]
const test1 = ['f64.gt', at('$c'), g('$x')]
const price = (body) => stripCost(body, 1, NONE)

test('lane price: a pass skipped by a branch past its end costs what the arm of an `if` does', () => {
  const arm = price([['if', test1, ['then'], ['else', work]]])
  is(price([['block', '$next', ['br_if', '$next', test1], work]]), arm, 'a continue')
  is(price([['block', '$next', ['if', test1, ['then', ['br', '$next']]], work]]), arm, 'a continue in an arm')
  ok(arm < price([test1, work].map(n => n === test1 ? ['drop', n] : n)), 'less than the work done in every pass')
  // two of them, one after the other: the second is asked where the first did not skip
  const other = ['f64.lt', at('$d'), g('$x')]
  is(price([['block', '$next', ['br_if', '$next', test1], ['br_if', '$next', other], work]]),
    price([['if', test1, ['then'], ['else', ['if', other, ['then'], ['else', work]]]]]), 'two')
})

test('lane price: strips that ask which pass acts are weighed with the arms they ask through', () => {
  // the passes of an arm that is taken gather four elements each to ask: nothing where it never is, most of the loop where it is
  const gather = (k) => ['f64x2.replace_lane', '1', ['v128.load64_zero', `offset=${k}`, g('$p')], ['f64.load', `offset=${k + 8}`, g('$q')]]
  const asks = [['local.set', '$h', ['f64x2.gt', gather(0), g('$v')]], ['if', ['v128.any_true', g('$h')], ['then', ['local.set', '$h', ['v128.and', ['f64x2.lt', ['f64x2.div', gather(16), gather(32)], ['f64x2.div', gather(48), gather(64)]], g('$h')]]]]]
  const pass = [['if', test1, ['then', ['if', ['f64.lt', ['f64.div', at('$a'), at('$b')], ['f64.div', at('$c', 8), at('$d')]], ['then', ['local.set', '$n', ['i32.add', g('$n'), ['i32.const', 1]]]]]]]]
  const { mean } = idleCost(pass, asks, 2, NONE, true)
  ok(mean > 1, `asking as much as the loop does, and the loop over again: ${mean.toFixed(2)} of it`)
})

test('lane price: a loop inside a pass is weighed over the trips it is known to make', () => {
  const inner = () => ['loop', '$in', ['local.set', '$s', ['f64.add', g('$s'), ['f64.mul', at('$a'), at('$b')]]], ['br_if', '$in', ['i32.lt_s', g('$k'), g('$m')]]]
  const known = (trips, sure) => { const l = inner(); counts(l, trips, sure); return l }
  const pass = (l) => stripCost([l], 1, NONE)
  ok(pass(known(256, true)) > 15 * pass(known(12, true)), 'two hundred and fifty-six for twelve')
  is(pass(known(5000, false)), pass(inner()), 'at most five thousand says no more than none')
  ok(pass(known(3, false)) < pass(inner()), 'at most three are three')
  // a strip of eight at 0.7 a trip, against the loop about it at 1.15 a trip: the four of twelve left over are three
  // cycles each as written, and two strips of two beside them half that
  const about = (trips, rest) => { const l = known(trips, true); takes(l, { cost: 0.7, lanes: 8, rest }); return beatsInner(['loop', '$out', l], 1.15 * trips) }
  is([about(12, null), about(12, { cost: 1.5, lanes: 2 }), about(256, null)], [true, false, false])
})

test('lane price: a float sum in another order buys a quarter of the time, and else stays in the loop\'s', () => {
  const pass = [['local.set', '$s', ['f64.add', g('$s'), ['f64.mul', at('$a'), at('$b')]]]]
  const strip = [['local.set', '$v', ['f64x2.add', g('$v'), ['f64x2.mul', ['v128.load', g('$p')], ['v128.load', g('$q')]]]]]
  const cost = stripCost(strip, 2, NONE) / price(pass)
  ok(cost < 0.95 && cost * REORDER < 0.95 === isProfitable(pass, strip, 2, NONE, REORDER) && isProfitable(pass, strip, 2, NONE), `at ${cost.toFixed(2)} of the pass`)
  // forty terms of three sums over records, a division and a root each: 0.83 of the time on an Apple M4, and an answer
  // of its own after the steps of an n-body
  const src = `const N = 40, rows = Array.from({ length: N }, (_, i) => ({ x: i * 0.37 % 1, y: i * 0.71 % 1, z: i * 0.13 % 1, m: 0.5 + i * 0.01 }))
export let pull = (i) => { const a = rows[i]; let sx = 0, sy = 0, sz = 0
  for (let j = 0; j < N; j++) if (i !== j) { const b = rows[j], dx = b.x - a.x, dy = b.y - a.y, dz = b.z - a.z, d = dx * dx + dy * dy + dz * dz + 0.01, v = 1 / (d * Math.sqrt(d)); sx += dx * v * b.m; sy += dy * v * b.m; sz += dz * v * b.m }
  return sx + sy * 3 + sz * 7 }`
  for (const optimize of ownedLevels('speed')) ok(!/f64x2\.sqrt/.test(compile(src, { optimize, wat: true })), 'forty terms over records stay in their order')
})

test('lane price: a strip that runs every pass\'s work one by one is no strip', () => {
  // the rounds of a loop that counts by the test it takes, its work a generator's: nothing of it stands in lanes, and
  // sixteen rounds written out for it are the loop sixteen times over. Two spellings of a byte, one size.
  const src = (byte) => `export let f = (np, seed) => {
  let s = seed | 0
  const rnd = () => { s ^= s << 13; s ^= s >>> 17; s ^= s << 5; return s >>> 0 }
  const flags = new Uint8Array(200), out = new Uint8Array(1000)
  for (let p = 0; p < np; p++) flags[p] = rnd() & 63
  let w = 0
  for (let p = 0; p < np; p++) {
    const k = flags[p]
    if (k & 2) out[w++] = ${byte}
    else if (!(k & 16)) { const d = rnd() & 0xffff; out[w++] = d >>> 8; out[w++] = d & 255 }
  }
  let h = 0
  for (let i = 0; i < w; i++) h = h * 31 + out[i] | 0
  return h
}`
  const [and, rem] = ['rnd() & 255', 'rnd() % 256'].map(src)
  for (const optimize of ownedLevels(2, 'speed')) is(compile(and, { optimize }).length, compile(rem, { optimize }).length, `one size at ${optimize}`)
  for (const optimize of levels(0, 2, 3)) for (const [n, seed] of [[0, 1], [7, 5], [200, 99]]) for (const s of [and, rem]) is(run(s, { optimize }).f(n, seed), oracle(s).f(n, seed), `f(${n}, ${seed}) at ${optimize}`)
})

test('lane price: loops the lanes ran slower than as written stay as written', () => {
  const LOOPS = [
    // eight kinds of record told apart one after the other, a load or four in each arm: sixteen gathered at once took
    // 1.4 of the time on an Apple M4, 0.8 on an Intel Xeon, 2.0 and 3.6 on two EPYC
    ['a chain of eight kinds', `const init = () => { const rows = []
  for (let i = 0; i < 1024; i++) { const s = Math.imul(i, 40503), k = s >>> 9 & 7, a = i & 255, b = i * 3 & 255, c = i * 7 & 255
    if (k === 0) rows.push({ k: k, x: a, y: b })
    else if (k === 1) rows.push({ k: k, r: a })
    else if (k === 2) rows.push({ k: k, w: a, h: b })
    else if (k === 3) rows.push({ k: k, x0: a, y0: b, x1: c, y1: a ^ b })
    else if (k === 4) rows.push({ k: k, a: a, b: b, c: c })
    else if (k === 5) rows.push({ k: k, w: a, h: b, d: c })
    else if (k === 6) rows.push({ k: k, r: a, s: b })
    else rows.push({ k: k, n: c, s: b }) }
  return rows }
const measure = (o) => { const k = o.k
  if (k === 0) return (o.x + o.y) | 0
  else if (k === 1) return Math.imul(o.r, Math.imul(o.r, 3))
  else if (k === 2) return Math.imul(o.w, o.h)
  else if (k === 3) { const dx = (o.x1 - o.x0) | 0, dy = (o.y1 - o.y0) | 0; return ((dx < 0 ? -dx : dx) + (dy < 0 ? -dy : dy)) | 0 }
  else if (k === 4) return (o.a + o.b + o.c) | 0
  else if (k === 5) return (Math.imul(o.w, o.h) - o.d) | 0
  else if (k === 6) return (Math.imul(o.r, o.s) + o.r) | 0
  return Math.imul(o.n, Math.imul(o.s, o.s)) }
const total = (rows, times) => { let h = 0; for (let t = 0; t < times; t++) { let sum = t | 0; for (let i = 0; i < rows.length; i++) sum = (sum + measure(rows[i])) | 0; h = (h * 31 + sum) | 0 } return h }
export let f = () => total(init(), 3)`],
    // a transform's reordering: a swap in every other pass, no two alike in a strip
    ['a swap further on', `const N = 1024, re = new Float64Array(N), im = new Float64Array(N), rev = new Uint32Array(N)
for (let i = 0; i < N; i++) { re[i] = i; im[i] = -i; let r = 0, v = i; for (let j = 0; j < 10; j++) { r = (r << 1) | (v & 1); v >>= 1 } rev[i] = r }
export let f = () => { for (let i = 0; i < N; i++) { const j = rev[i]; if (i < j) { const t = re[i]; re[i] = re[j]; re[j] = t; const v = im[i]; im[i] = im[j]; im[j] = v } } let h = 0; for (let i = 0; i < N; i++) h = h * 3 % 65537 + re[i] + im[i]; return h }`],
  ]
  for (const [name, src] of LOOPS) {
    for (const optimize of ownedLevels('speed')) ok(!/\bi(?:8x16|16x8|32x4)\.bitmask|f32x4\.replace_lane/.test(compile(src, { optimize, wat: true })), name)
    for (const optimize of levels(0, 2, 3)) is(run(src, { optimize }).f(), oracle(src).f(), `${name} at ${optimize}`)
  }
})
