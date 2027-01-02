// A module's number keeps the ends its writes prove over every flow (plan/scope.js
// inferModuleIntGlobals, type/interval-proof.js flowRanges): a ring's index kept in the module is
// inside its ring at every call, so the buffer is read and stored at it with no test. A function
// that runs nothing else steps the binding as a local and stores it once where it returns
// (plan/module-scalars.js), so the value between a step and its wrap is no write of the binding.
// Every form answers what the host answers, the ones no write proves ends for among them.
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { belowOpt, levels, onKernel } from './_matrix.js'
import { oracle, jz, wat, compileInProcess } from './util.js'
import { ctx } from '../src/ctx.js'

const RING = `const N = 256\nconst buf = new Float64Array(N)\n`
// the functions of `text` named `name` (its export's bodies among them), as one text
const bodies = (text, name) => text.split(/\n  (?=\(func \$)/).filter(p => p.startsWith(`(func $${name}\n`) || p.startsWith(`(func $${name} `) || p.startsWith(`(func $${name}$`)).join('\n')
// the tests of an index against a length (an unsigned comparison, of a word or of a wide integer) and the
// accesses of the binding in them
const tests = (text) => (text.match(/i(?:32|64)\.(?:lt|ge)_u/g) || []).length
const accesses = (text, g) => (text.match(new RegExp(`global\\.(?:get|set) \\$${g}\\b`, 'g')) || []).length
const endsOf = (src, g, optimize = 2) => { compileInProcess(src, { optimize }); return ctx.scope.globalReps?.get(g)?.range ?? null }

// a sample a call: the index is the module's, stepped and wrapped as written
const TICKS = [
  'w++; if (w >= N) w = 0', 'w = w + 1; if (w === N) w = 0', 'w += 1; if (w == N) w = 0', 'if (++w >= N) w = 0', 'if (++w === N) w = 0',
  'w = w + 1 < N ? w + 1 : 0', 'w = (w + 1) % N', 'w = (w + 1) & 255', 'w = w + 1; if (w > N - 1) w = 0',
  'w--; if (w < 0) w = N - 1', 'if (--w < 0) w = N - 1', 'w -= 1; if (w === -1) w = N - 1', 'w = w > 0 ? w - 1 : N - 1',
  'w += 3; if (w >= N) w -= N', 'w += 3; while (w >= N) w -= N',
]
const tick = (step) => RING + `let w = 0\nexport let f = (x) => { const old = buf[w]; buf[w] = x; ${step}; return old }\nexport let at = () => w`

test('module ends: a ring\'s index kept in the module is inside its ring, however its wrap is written', () => {
  for (const step of TICKS) {
    const src = tick(step)
    for (const optimize of levels(0, 2, 'speed', 'size')) {
      const m = jz(src, { optimize }).exports, js = oracle(src)
      let same = true
      for (let k = 0; k < 700 && same; k++) same = Object.is(m.f(k * 0.5), js.f(k * 0.5)) && m.at() === js.at()
      ok(same, `${step}: 700 calls as the host's at ${optimize}`)
    }
    if (belowOpt(2) || onKernel()) continue
    is(endsOf(src, 'w'), [0, 255], `${step}: the index stays within [0, 255]`)
    is(ctx.scope.globals.get('w')?.type, 'i32', `${step}: and is a word`)
    for (const optimize of [2, 'speed']) is(tests(bodies(wat(src, { optimize }), 'f')), 0, `${step}: the buffer is read and stored with no test at ${optimize}`)
  }
})

// a block a call: the state loaded into a local and stored back, or stepped where it stands
const BLOCKS = {
  'loaded, wrapped by a test, stored back': RING + `let W = 0\nexport let f = (x, n) => { let w = W, s = 0; for (let i = 0; i < n; i++) { s += buf[w]; buf[w] = x[i]; w++; if (w >= N) w = 0 } W = w; return s }`,
  'loaded, wrapped by a mask, stored back': RING + `let W = 0\nexport let f = (x, n) => { let w = W, s = 0; for (let i = 0; i < n; i++) { s += buf[w]; buf[w] = x[i]; w = (w + 1) & 255 } W = w; return s }`,
  'stepped in the loop': RING + `let W = 0\nexport let f = (x, n) => { let s = 0; for (let i = 0; i < n; i++) { s += buf[W]; buf[W] = x[i]; W++; if (W >= N) W = 0 } return s }`,
  'a read behind the write': RING + `let W = 0\nexport let f = (x, n) => { let w = W, s = 0; for (let i = 0; i < n; i++) { let r = w - 100; if (r < 0) r += N; s += buf[r]; buf[w] = x[i]; w++; if (w >= N) w = 0 } W = w; return s }`,
  'two indices a call': RING + `let W = 0, R = 128\nexport let f = (x, n) => { let s = 0; for (let i = 0; i < n; i++) { s += buf[R]; buf[W] = x[i]; if (++W === N) W = 0; if (++R === N) R = 0 } return s }`,
}
// (a kernel that keeps no index: what its export holds beside the buffer's accesses)
const PLAIN = `let y1 = 0\nexport let f = (x, n) => { let y = y1, s = 0; for (let i = 0; i < n; i++) { y += 0.1 * (x[i] - y); s += y } y1 = y; return s }`

test('module ends: a block\'s index, loaded and stored back or stepped where it stands', () => {
  const x = new Float64Array(700).map((_, i) => Math.sin(i))
  const base = belowOpt(2) || onKernel() ? 0 : tests(bodies(wat(PLAIN, { optimize: 2 }), 'f'))
  for (const [label, src] of Object.entries(BLOCKS)) {
    for (const optimize of levels(0, 2, 'speed', 'size')) {
      const m = jz(src, { optimize }).exports, js = oracle(src)
      let same = true
      for (let k = 0; k < 300 && same; k++) { const n = 1 + (k * 37) % 300; same = Object.is(m.f(x, n), js.f(x, n)) }
      ok(same, `${label}: 300 blocks as the host's at ${optimize}`)
    }
    if (belowOpt(2) || onKernel()) continue
    is(endsOf(src, 'W'), [0, 255], `${label}: the index stays within [0, 255]`)
    // (the tests left are the ones a kernel with no index has: its array against its count)
    const f = bodies(wat(src, { optimize: 2 }), 'f')
    is(tests(f), base, `${label}: no test of the buffer`)
    ok(accesses(f, 'W') <= 2 * (f.match(/\(func \$/g) || []).length, `${label}: the binding is read and stored once a body (${accesses(f, 'W')} accesses)`)
  }
})

test('module ends: ends no write proves are none, and every access is tested', () => {
  // what: [the program, the ends its writes prove or null]
  const cases = {
    'a step with no wrap': [RING + `let w = 0\nexport let f = (x) => { const old = buf[w]; buf[w] = x; w++; return old }\nexport let at = () => w`, null],
    'a write of what the host hands': [RING + `let w = 0\nexport let f = (x) => { const old = buf[w]; buf[w] = x; w++; if (w >= N) w = 0; return old }\nexport let seek = (k) => { w = k | 0 }\nexport let at = () => w`, [-2147483648, 2147483647]],
    'a wrap one past the ring': [RING + `let w = 0\nexport let f = (x) => { const old = buf[w]; buf[w] = x; w++; if (w > N) w = 0; return old }\nexport let at = () => w`, [0, 256]],
    'a start outside the ring': [RING + `let w = 300\nexport let f = (x) => { const old = buf[w]; buf[w] = x; w++; if (w >= N) w = 0; return old }\nexport let at = () => w`, [0, 300]],
    'a second writer at the ring\'s end': [RING + `let w = 0\nexport let f = (x) => { const old = buf[w]; buf[w] = x; w++; if (w >= N) w = 0; return old }\nexport let seek = () => { w = N }\nexport let at = () => w`, [0, 256]],
    // a throw between the step and the wrap leaves the binding past the ring, as the host's does, and a
    // second one further: the function is left as written, each of its writes the binding's, and no
    // ends stand
    'a throw between the step and the wrap': [RING + `let w = 255\nexport let f = (x) => { const old = buf[w]; buf[w] = x; w++; if (x < 0) throw 'neg'; if (w >= N) w = 0; return old }\nexport let at = () => w`, null],
    // a call between them may read it (one that stays a call: it calls itself): the function is left as
    // written, and its step stores one past whatever ends the binding enters with
    'a call between the step and the wrap': [RING + `let w = 0, seen = 0\nconst note = (k) => { if (w > seen) seen = w; if (k > 0) note(k - 1) }\nexport let f = (x) => { const old = buf[w]; buf[w] = x; w++; note(1); if (w >= N) w = 0; return old }\nexport let at = () => w + seen * 1000`, null],
    // a helper the inliners splice is the function's own arithmetic by the second asking
    'a helper between the step and the wrap, spliced': [RING + `let w = 0, seen = 0\nconst note = () => { if (w > seen) seen = w }\nexport let f = (x) => { const old = buf[w]; buf[w] = x; w++; note(); if (w >= N) w = 0; return old }\nexport let at = () => w + seen * 1000`, [0, 255], ''],
    'a wrap through a helper': [RING + `let w = 0\nconst wrap = (i, n) => i >= n ? i - n : i\nexport let f = (x) => { const old = buf[w]; buf[w] = x; w = wrap(w + 1, N); return old }\nexport let at = () => w`, [0, 255], ''],
    // an export the program also calls takes what its callers hand it: with no array the store throws
    // after the step, and the binding is one on, as the host's is (`put` is left as written; its array
    // is one the boundary would type, stored at a counter)
    'a store that throws after the step': [RING + `let w = 0\nexport let put = (a, n) => { w++; for (let i = 0; i < n; i++) a[i] = w; if (w >= N) w = 0 }\nexport let f = (x) => { try { put(x < 0 ? null : buf, 2) } catch (e) {} return w }\nexport let at = () => w`, null, ''],
    // a property read of what may be nothing throws after the step, a number stored into a BigInt array too
    'a property read that throws after the step': [RING + `let w = 0, cfg = null\nexport let arm = (k) => { cfg = k ? { gain: 2 } : null }\nexport let step = () => { const old = buf[w]; w++; buf[w - 1] = cfg.gain; if (w >= N) w = 0; return old }\nexport let f = (x) => { arm(x >= 0); try { return step() } catch (e) { return -1 } }\nexport let at = () => w`, null, 'step'],
    'a BigInt array\'s store that throws after the step': [RING + `const big = new BigInt64Array(4)\nlet w = 0\nexport let f = (x) => { const old = buf[w]; w++; big[w & 3] = 1; if (w >= N) w = 0; return old }\nexport let at = () => w`, null],
    // minus zero is no word: the binding keeps it, and its reciprocal's sign (its read of the buffer is at
    // zero either way, and needs no test)
    'a write of minus zero': [RING + `let w = 0\nexport let f = (x) => { const old = buf[w]; w = x > 3 ? 0 : -0; return old + 1 / w }\nexport let at = () => 1 / w`, null, ''],
    'a closure that steps it': [RING + `let w = 0\nconst bump = (k) => () => { w += k }\nconst far = bump(300)\nexport let f = (x) => { const old = buf[w]; buf[w] = x; w++; if (w >= N) w = 0; if (x < 0) far(); return old }\nexport let at = () => w`, null],
  }
  for (const [label, [src, ends, reader = 'f']] of Object.entries(cases)) {
    for (const optimize of levels(0, 2, 'speed', 'size')) {
      const m = jz(src, { optimize }).exports, js = oracle(src)
      const call = (e, name, ...a) => { try { return e[name](...a) } catch (x) { return 'threw ' + (x?.message ?? x) } }
      let same = true, where = ''
      for (let k = 0; k < 600 && same; k++) {
        const x = k % 97 === 96 ? -1 : k * 0.25
        if (js.seek && k % 53 === 52) { call(m, 'seek', k * 7 - 900); call(js, 'seek', k * 7 - 900) }
        const a = call(m, 'f', x), b = call(js, 'f', x)
        same = (Object.is(a, b) || typeof b === 'string' && typeof a === 'string') && m.at() === js.at()
        if (!same) where = `call ${k}: ${a} at ${m.at()} where ${b} at ${js.at()}`
      }
      ok(same, `${label}: 600 calls as the host's at ${optimize} ${where}`)
    }
    if (belowOpt(2) || onKernel()) continue
    // (a word with no narrower ends has the word's own)
    is(endsOf(src, 'w'), ends, `${label}: the ends are ${ends ? ends.join(' to ') : 'none'}`)
    if (reader) ok(tests(bodies(wat(src, { optimize: 2 }), reader)) > 0, `${label}: the buffer is tested`)
  }
})

test('module ends: a guess that is still rising when the rounds end is no ends', () => {
  // Six bindings each handed the one before it a call later: the lower end of the first leaves zero
  // at the word's wrap, and reaches the last six rounds on, past the last the inference asks. Every
  // one is any word; none has ends, the last least of all (zero up, as the rounds left its guess).
  const src = `let a = 0, n1 = 0, n2 = 0, n3 = 0, n4 = 0, n5 = 0, n6 = 0
    export let f = () => { n6 = n5; n5 = n4; n4 = n3; n3 = n2; n2 = n1; n1 = a; a = (a + 1073741827) | 0; return (n6 < 0 ? 1 : 0) + n6 * 0.5 }`
  for (const optimize of levels(0, 2, 'speed')) {
    const m = jz(src, { optimize }).exports, js = oracle(src)
    let same = true
    for (let k = 0; k < 40 && same; k++) same = Object.is(m.f(), js.f())
    ok(same, `forty calls as the host's at ${optimize}`)
  }
  if (belowOpt(2) || onKernel()) return
  compileInProcess(src, { optimize: 2 })
  for (const g of ['a', 'n1', 'n2', 'n3', 'n4', 'n5', 'n6']) is(ctx.scope.globalReps?.get(g)?.range ?? null, null, `${g} has no ends`)
})

// What a write stores is asked under the ends guessed of every binding it reads: one that turns out to have none takes
// what was read under them with it, whichever was asked first. `last = level` was asked before `level = 0.5`, and `last`
// was a word: 0 for 0.5.
test('module ends: a binding that loses its ends takes with it what was read under them', () => {
  const nine = [...Array(9).keys()]
  const programs = {
    'a level held from another': [`let level = 1, last = 1\nconst keep = () => { last = level }\nexport let f = (x) => { level = 0.5; keep(); return last + x }`, ['level', 'last']],
    'a phase and the one before it': [`let phase = 0, last = 0\nconst keep = () => { last = phase }\nconst step = (d) => { phase += d; keep() }\nexport let f = (x) => { step(0.25); return last + x }`, ['phase', 'last']],
    'a test of the one held': [`let level = 1, last = 1, hits = 0\nconst keep = () => { last = level; if (!last) hits++ }\nexport let f = (x) => { level = 0.5; keep(); return hits + x }`, ['level', 'last']],
    'a write in an argument': [`let level = 1, last = 1\nconst keep = (v) => { last = level; return v }\nexport let f = (x) => keep(level = 0.5) + last + x`, ['level', 'last']],
    // (one leaves a round, and there are more of them than rounds: the ring beside them keeps its ends)
    'through ten names': [RING + `let w = 0, ${nine.map(i => `g${i} = 1`)}, g9 = 1\n${nine.map(i => `const h${i} = () => { g${i} = g${i + 1} }`).join('\n')}
      export let f = (x) => { const old = buf[w]; buf[w] = x; w++; if (w >= N) w = 0; g9 = 0.5; ${nine.map(i => `h${8 - i}()`).join('; ')}; return g0 + old }`, ['g0', 'g5', 'g9']],
  }
  for (const [label, [src, none]] of Object.entries(programs)) {
    for (const optimize of levels(0, 2, 'speed', 'size')) {
      const m = jz(src, { optimize }).exports, js = oracle(src)
      for (const x of [1, 2.5, -3]) is(m.f(x), js.f(x), `${label}: f(${x}) as the host's at ${optimize}`)
    }
    if (belowOpt(2) || onKernel()) continue
    for (const g of none) is([endsOf(src, g), ctx.scope.globals.get(g)?.type], [null, 'f64'], `${label}: ${g} has no ends and is no word`)
    if (src.startsWith(RING)) is(endsOf(src, 'w'), [0, 255], `${label}: the ring's index keeps its own`)
  }
})

test('module scalars: a function that runs nothing else steps a local and stores it where it returns', () => {
  if (belowOpt(2) || onKernel()) return
  const shape = (src, name, g) => { const f = bodies(wat(src, { optimize: 2 }), name); return [(f.match(new RegExp(`global\\.get \\$${g}\\b`, 'g')) || []).length, (f.match(new RegExp(`global\\.set \\$${g}\\b`, 'g')) || []).length] }
  // two writes: one load, one store
  is(shape(tick('w++; if (w >= N) w = 0'), 'f', 'w'), [1, 1], 'a step and its wrap: the binding is read once and stored once')
  // a total a loop adds to: the loop runs over the local (as written it loads and stores the binding every pass)
  const total = `const data = new Float64Array(64)\nlet total = 0\nexport let fill = () => { for (let i = 0; i < 64; i++) data[i] = i * 0.5 }\nexport let f = (n) => { for (let i = 0; i < n; i++) total += data[i & 63]; return total }`
  is(shape(total, 'f', 'total'), [1, 1], 'a total a loop adds to is read before the loop and stored after it')
  const tj = oracle(total), tm = jz(total, { optimize: 2 }).exports
  tj.fill(); tm.fill()
  for (const n of [0, 1, 7, 64, 200]) is(tm.f(n), tj.f(n), `the total after ${n} more`)
  // one write outside a loop is one store a call already: left as written
  is(shape(tick('w = (w + 1) & 255'), 'f', 'w')[1], 1, 'one write is one store')
  // a body that ends without a return stores where it ends
  const adv = RING + `let w = 0\nexport let f = (k) => { w += k | 0; while (w >= N) w -= N; while (w < 0) w += N }\nexport let at = () => w`
  is(shape(adv, 'f', 'w'), [1, 1], 'a body that falls off its end: read once, stored once')
  const aj = oracle(adv), am = jz(adv, { optimize: 2 }).exports
  for (const k of [1, 300, -5, 0, 255, -700, 513]) { am.f(k); aj.f(k); is(am.at(), aj.at(), `after a step of ${k}`) }
  is(endsOf(adv, 'w'), [0, 255], 'and its ends are the ring\'s')
  // a bound the module changes is no mark: the guess comes down from the word's end under the bound's own ends
  const sized = RING + `let w = 0, M = N\nexport let f = (x) => { const old = buf[w]; buf[w] = x; w++; if (w >= M) w = 0; return old }\nexport let size = (k) => { M = k > 2 ? 256 : k > 1 ? 128 : 64 }\nexport let at = () => w`
  is(endsOf(sized, 'M'), [64, 256], 'a bound written from a table has the table\'s ends')
  is(endsOf(sized, 'w'), [0, 255], 'and the index under it the ring\'s')
  const sj = oracle(sized), sm = jz(sized, { optimize: 2 }).exports
  let held = true
  for (let k = 0; k < 900 && held; k++) { if (k % 211 === 210) { sm.size(k % 4); sj.size(k % 4) } held = Object.is(sm.f(k), sj.f(k)) && sm.at() === sj.at() }
  ok(held, 'a ring whose size the host changes, 900 calls as the host\'s')
  // every return stores: an early one, one whose value steps the binding
  const early = RING + `let w = 0\nexport let f = (x) => { w++; if (x < 0) return -1; if (w >= N) { w = 0; return w++ } w += 2; if (w >= N) w -= N; return -w }\nexport let at = () => w`
  const js = oracle(early), m = jz(early, { optimize: 2 }).exports
  let same = true
  for (let k = 0; k < 900 && same; k++) { const x = k % 7 === 3 ? -1 : k; same = Object.is(m.f(x), js.f(x)) && m.at() === js.at() }
  ok(same, 'every return stores what the function left, 900 calls as the host\'s')
})
