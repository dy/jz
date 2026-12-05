// A call whose callee is one of a few closures the summary lists whole (a record's field, a
// binding): tests of the callee's table index down to a direct call of each body
// (wat/assemble/closure-table.js `familyCall`, the pass `callClosureFamilies`), and the join in
// the solve that names the family where the receiver is one of several construction sites
// (summary/index.js `method`). Every program answers as Node does; the module's text says which
// calls are left to the table.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { onKernel } from './_matrix.js'
import { oracle, jz, compile } from './util.js'

const R = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('\n')
const indirect = (src, optimize) => compile(src, { optimize, wat: true }).split('call_indirect').length - 1
// with the pass off: an optimize object that names no level starts from the default
const OFF = { callClosureFamilies: false }

// A list of records, record i holding closure i % k of k: each closure answers by a constant of its
// own and notes that it ran, so a call that reaches another body, or twice, answers otherwise. The
// records are made at a site a closure inside the export, and walked `m` times.
const LIST = (k, n = 2 * k + 3) => `class T { constructor(link, fn, v) { this.link = link; this.fn = fn; this.v = v } }
export let run = (m) => {
  const st = { calls: 0, trace: 0 }
${R(k, j => `  const f${j} = (t, a) => { st.calls++; st.trace = (st.trace * 31 + ${j + 1}) % 1000003; return t.v * ${j + 2} + a }`)}
  let l = null
  for (let i = 0; i < ${n}; i++) { const r = i % ${k}; l = ${Array.from({ length: k }, (_, j) => `${j < k - 1 ? `r === ${j} ? ` : ''}new T(l, f${j}, i)`).join(' : ')} }
  let acc = 0
  for (let r = 0; r < m; r++) for (let t = l; t !== null; t = t.link) acc += t.fn(t, r)
  return acc * 7 + st.trace + st.calls
}`

test('closure families: a call through a field of several sites reaches each closure, as Node does', () => {
  // (odd and even sizes: the tests halve the bodies by their slots, a middle one either side)
  for (const k of [2, 3, 5, 8, 13, 32, 33]) {
    const src = LIST(k), want = oracle(src).run
    for (const optimize of [undefined, 'speed', 'size', OFF]) {
      const run = jz(src, optimize === undefined ? {} : { optimize }).exports.run
      for (const m of [0, 1, 3]) is(run(m), want(m), `${k} closures, ${JSON.stringify(optimize) ?? 'the leg'}: run(${m})`)
    }
  }
})

test('closure families: the family the solve names leaves no call to the table, up to its bound', () => {
  if (onKernel()) return
  for (const k of [2, 5, 32]) is(indirect(LIST(k), true), 0, `${k} closures: tests and direct calls`)
  ok(indirect(LIST(33), true) > 0, 'a family past the bound is one indirect call')
  ok(indirect(LIST(5), OFF) > 0, 'the pass off: the call goes through the table')
  ok(indirect(LIST(5), 'size') > 0, 'the size tier keeps the one call')
})

test('closure families: the operands run once, in their order, before any arm', () => {
  // each operand is a call that numbers itself: run twice, or the second ahead of the first, and
  // the log reads otherwise. The last call spreads its arguments.
  const src = `class T { constructor(fn) { this.fn = fn } }
export let run = (n) => {
  const st = { k: 0, log: 0 }
  const next = () => { st.k++; st.log = (st.log * 10 + st.k % 10) % 1000003; return st.k }
  const ts = [new T((x, y) => x * 100 + y), new T((x, y) => x - y * 1000), new T((x, y) => x * y)]
  let acc = 0
  for (let i = 0; i < n; i++) { const t = ts[i % 3]; acc += t.fn(next(), next()) }
  const pair = [next(), next()]
  for (let i = 0; i < 3; i++) acc += ts[i].fn(...pair)
  return acc * 3 + st.log + st.k
}`
  const want = oracle(src).run
  for (const optimize of [undefined, 'speed', OFF]) {
    const run = jz(src, optimize === undefined ? {} : { optimize }).exports.run
    for (const n of [0, 1, 7]) is(run(n), want(n), `${JSON.stringify(optimize) ?? 'the leg'}: run(${n})`)
  }
  if (!onKernel()) is(indirect(src, true), 0, 'both calls are of the three bodies by name')
})

test('closure families: a field that may hold no closure is asked before the arms, and throws where Node does', () => {
  const src = `class T { constructor(fn, v) { this.fn = fn; this.v = v } }
export let run = (n) => {
  const ts = [new T((x) => x + 1, 0), new T(null, 1), new T((x) => x * 2, 2), new T((x) => x - 3, 3)]
  let acc = 0
  for (let i = 0; i < n; i++) { const t = ts[i % 4]; if (t.fn !== null) acc += t.fn(i) }
  return acc
}
export let bad = (n) => {
  const ts = [new T((x) => x + 1, 0), new T((x) => x * 2, 2), new T(null, 1)]
  let acc = 0
  try { for (let i = 0; i < n; i++) acc += ts[i % 3].fn(i) } catch (e) { return acc + 1000 }
  return acc
}`
  const want = oracle(src)
  for (const optimize of [undefined, 'speed', OFF]) {
    const { run, bad } = jz(src, optimize === undefined ? {} : { optimize }).exports
    for (const n of [0, 5, 9]) is(run(n), want.run(n), `${JSON.stringify(optimize) ?? 'the leg'}: run(${n})`)
    for (const n of [2, 3, 7]) is(bad(n), want.bad(n), `${JSON.stringify(optimize) ?? 'the leg'}: bad(${n})`)
  }
})

test('closure families: a binding holding one of two closures is called by name', () => {
  const src = `export let run = (n) => {
  const st = { s: 0 }
  const up = (x) => { st.s += x; return x + 1 }, down = (x) => { st.s -= x; return x - 1 }
  let acc = 0
  for (let i = 0; i < n; i++) { const f = (i & 3) === 0 ? down : up; acc += f(i) }
  return acc * 5 + st.s
}`
  const want = oracle(src).run
  for (const optimize of [undefined, 'speed', OFF]) {
    const run = jz(src, optimize === undefined ? {} : { optimize }).exports.run
    for (const n of [0, 1, 9]) is(run(n), want(n), `${JSON.stringify(optimize) ?? 'the leg'}: run(${n})`)
  }
})

test('closure families: a constant table\'s call is the table dispatch\'s, with the pass or without', () => {
  if (onKernel()) return
  // (the table dispatch switches on the element's index and types each arm's arguments; this
  // phase runs before it and leaves the call it tagged)
  const src = `const ops = [(x, k) => (x + k) | 0, (x, k) => x ^ k, (x, k) => (k - x) | 0, (x, k) => x & k, (x, k) => x | k]
export let run = (n) => { let x = 1; for (let i = 0; i < n; i++) x = ops[i % 5](x, i); return x }`
  is(compile(src, { optimize: true, wat: true }), compile(src, { optimize: OFF, wat: true }), 'the same module')
  const want = oracle(src).run
  for (const n of [0, 4, 23]) is(jz(src).exports.run(n), want(n), `run(${n})`)
})
