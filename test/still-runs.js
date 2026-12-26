// What every round of a loop computes again from the same operands runs once, ahead of it
// (src/optimize/still-runs.js, still-loads.js): a run of statements with its inner loops, or a
// call that only computes. A loop that runs no round computes none of it, one that throws throws
// where its first round did, and a loop that writes what the work reads, or reads a clock beside
// it, keeps it.
import test from 'tst'
import { is, ok, throws } from 'tst/assert.js'
import parseWat from 'watr/parse'
import { levels } from './_matrix.js'
import { oracle, jz, compile } from './util.js'
import { hoistStillLoads } from '../src/optimize/still-loads.js'
import { solveEffects } from '../src/optimize/effects.js'

const g = (n) => ['local.get', n], k = (v) => ['i32.const', v], set = (n, v) => ['local.set', n, v]
const LOCALS = ['$i', '$j', '$s', '$h', '$t'].map(n => ['local', n, 'i32'])
const fn = (...body) => ['func', '$f', ['param', '$p', 'i32'], ['param', '$n', 'i32'], ...LOCALS, ...body]
const latch = ['br_if', '$L', ['i32.lt_s', ['local.tee', '$i', ['i32.add', g('$i'), k(1)]], g('$n')]]
// s = 0; j = 0; loop { s += load(p + j); j += 4; if (j < 32) again }
const sum = [set('$s', k(0)), set('$j', k(0)), ['loop', '$M',
  set('$s', ['i32.add', g('$s'), ['i32.load', ['i32.add', g('$p'), g('$j')]]]),
  ['br_if', '$M', ['i32.lt_s', ['local.tee', '$j', ['i32.add', g('$j'), k(4)]], k(32)]]]]
const mix = set('$h', ['i32.xor', g('$h'), g('$s')])
const copy = (x) => JSON.parse(JSON.stringify(x))
const one = (body, more = []) => {
  const m = ['module', fn(['loop', '$L', ...copy(body)]), ...more], fx = solveEffects(m.slice(1))
  return hoistStillLoads(m, () => fx)[1].slice(4 + LOCALS.length).filter(s => s[0] !== 'local')
}
const kept = (body, why, more) => is(one(body, more), [['loop', '$L', ...body]], why)

test('stillRuns: an inner loop every round repeats goes ahead with the writes it starts from', () => {
  is(one([...sum, mix, latch]), [...sum, ['loop', '$L', mix, latch]], 'the sum once, its result read a round')
  is(one([mix, ...sum, latch]), [['loop', '$L', mix, ...sum, latch]], 'the round before\'s result, read ahead of it, keeps it')
  is(one([set('$t', ['i32.mul', g('$i'), k(3)]), ...sum, mix, latch])[3], ['loop', '$L', set('$t', ['i32.mul', g('$i'), k(3)]), mix, latch], 'a statement of the round\'s own stays')
})

test('stillRuns: a run stays where a round may differ, write what it reads or leave before it', () => {
  kept([set('$s', g('$i')), ...sum.slice(1), mix, latch], 'the sum starts from the counter')
  kept([sum[0], ...sum.slice(2), mix, latch], 'its cursor goes on from the round before\'s')
  kept([['br_if', '$L', g('$t')], ...sum, mix, latch], 'the round may leave ahead of it')
  kept([...sum, mix, ['i32.store', g('$p'), g('$h')], latch], 'the round stores')
  kept([...sum, mix, set('$s', g('$i')), set('$t', g('$s')), latch], 'its result is written again after it')
  const late = [sum[0], mix, ...sum.slice(1), latch]
  kept(late, 'a statement that stays reads its local between two of its writes')
})

test('stillRuns: a call that only computes goes ahead, one that stores, allocates or asks the host stays', () => {
  const callee = (name, ...body) => ['func', name, ['param', '$x', 'i32'], ['result', 'i32'], ...body]
  const call = (name) => set('$h', ['i32.add', g('$h'), ['call', name, g('$p')]])
  const reads = callee('$reads', ['i32.load', g('$x')])
  is(one([call('$reads'), latch], [reads]), [set('$__still0', ['call', '$reads', g('$p')]), ['loop', '$L', set('$h', ['i32.add', g('$h'), g('$__still0')]), latch]], 'a call that reads')
  kept([call('$puts'), latch], 'a call that stores', [callee('$puts', ['i32.store', g('$x'), k(1)], k(1))])
  kept([call('$sets'), latch], 'a call that sets a global', [callee('$sets', ['global.set', '$c', k(1)], k(1))])
  kept([call('$asks'), latch], 'a call of the host', [callee('$asks', ['call', '$import'])])
  kept([set('$h', ['call', '$reads', g('$i')]), latch], 'an operand the round changes', [reads])
})

// the deepest nest of loops in the program's functions, a call of one counted as its body
const depth = (src, optimize) => {
  const fns = new Map(parseWat(compile(src, { wat: true, optimize })).filter(n => Array.isArray(n) && n[0] === 'func').map(f => [f[1], f]))
  const of = (n, seen) => {
    if (!Array.isArray(n)) return 0
    if (n[0] === 'call') return Math.max(n.slice(2).reduce((d, c) => Math.max(d, of(c, seen)), 0), fns.has(n[1]) && !seen.includes(n[1]) && !n[1].startsWith('$__') ? of(fns.get(n[1]), [...seen, n[1]]) : 0)
    return (n[0] === 'loop' ? 1 : 0) + n.slice(1).reduce((d, c) => Math.max(d, of(c, seen)), 0)
  }
  return Math.max(...[...fns].filter(([name]) => !String(name).startsWith('$__')).map(([name, f]) => of(f, [name])))
}
const HEAD = `const xs = new Float64Array(40), ys = new Float64Array(40)
for (let i = 0; i < 40; i++) { xs[i] = i % 7 - 2; ys[i] = i % 5 - 1 }
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s }
const tree = (n) => { let s = 1; for (let i = 0; i < n; i++) s += tree(i); return s }
`
const SHAPES = {
  'a call spliced': ['let h = 1; for (let r = 0; r < n; r++) h = Math.imul(h ^ (dot(xs, ys) | 0), 0x01000193); return h', 1],
  'the loop in place': ['let h = 1; for (let r = 0; r < n; r++) { let s = 0; for (let i = 0; i < xs.length; i++) s += xs[i] * ys[i]; h = Math.imul(h ^ s, 0x01000193) } return h', 1],
  'two of them, one local': ['let h = 1, s = 0; for (let r = 0; r < n; r++) { s = 0; for (let i = 0; i < 40; i++) s += xs[i]; h = h + s | 0; s = 0; for (let i = 0; i < 40; i++) s -= ys[i]; h = h * 3 + s | 0 } return h', null],
  'a nest of them': ['let h = 1; for (let r = 0; r < n; r++) for (let q = 0; q < 3; q++) h = h * 3 + dot(xs, ys) | 0; return h', null],
  'a call of itself': ['let h = 1; for (let r = 0; r < n; r++) h = h * 3 + tree(5) | 0; return h', null],
  'a round that skips it': ['let h = 1; for (let r = 0; r < n; r++) { if (r & 1) continue; h = h * 3 + dot(xs, ys) | 0 } return h', 2],
  'a round that changes what it reads': ['let h = 1; for (let r = 0; r < n; r++) { h = h * 3 + dot(xs, ys) | 0; xs[r] = r } return h', 2],
  'the counter in it': ['let h = 1; for (let r = 0; r < n; r++) { let s = r; for (let i = 0; i < xs.length; i++) s += xs[i]; h = h * 3 + s | 0 } return h', 2],
}

test('stillRuns: programs answer what the host does, the repeated work out of the loop', () => {
  for (const [name, [body, nest]] of Object.entries(SHAPES)) {
    const src = `${HEAD}export let f = (n) => { ${body} }`
    for (const n of [0, 1, 2, 5]) for (const optimize of levels(0, 2, 3, 'size', 'speed')) is(jz(src, { optimize }).exports.f(n), oracle(src).f(n), `${name}, ${n} rounds at ${optimize}`)
    if (nest) is(depth(src, 'speed'), nest, `${name}: loops ${nest} deep`)
  }
})

test('stillRuns: a loop of no round runs none of the work, one that throws throws in its first', () => {
  const src = `export let ticks = 0
const spin = (x) => { let s = x; while (s !== -1) s = s + 1 & 1023; return s }
const need = (o, k) => { if (k > 2) throw new RangeError('far'); let s = 0; for (let i = 0; i < o.length; i++) s += o[i]; return s }
const xs = new Float64Array(8).fill(2)
export let idle = (n) => { let h = 0; for (let r = 0; r < n; r++) h += spin(3); return h }
export let far = (n, k) => { let h = 0; for (let r = 0; r < n; r++) h += need(xs, k); return h }
export let seen = (n, k) => { let h = 0, at = -1; try { for (let r = 0; r < n; r++) { at = r + 10; h += need(xs, k) } } catch (e) { return at } return h }`
  for (const optimize of levels(0, 2, 3, 'size', 'speed')) {
    const { idle, far, seen } = jz(src, { optimize }).exports
    is(idle(0), 0, `an endless call no round makes, at ${optimize}`)
    is([far(0, 9), far(3, 1)], [0, 48], 'a call no round makes throws nothing')
    throws(() => far(2, 9), /far/, 'the first round\'s throw')
    is([seen(0, 9), seen(2, 9), seen(2, 1)], [0, 10, 32], 'the handler reads what the first round wrote')
  }
})

test('stillRuns: a loop that reads a clock beside the work runs it every round', () => {
  const src = `${HEAD}export let f = (n) => { let h = 0, d = 0; for (let r = 0; r < n; r++) { const t = performance.now(); h = h + dot(xs, ys); d += performance.now() - t } return d >= 0 ? h : -1 }`
  is(depth(src, 'speed'), 2, 'the timed work stays between the reads of the clock')
  is(jz(src, { optimize: 'speed' }).exports.f(3), 3 * oracle(`${HEAD}export let f = () => dot(xs, ys)`).f(), 'and is what it was')
})
