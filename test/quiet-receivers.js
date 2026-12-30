// A store asks the escape log's word whether its receiver has anything to tell, and calls the
// runtime where it has (src/optimize/quiet-receivers.js).
import test from 'tst'
import { is, ok } from 'tst/assert.js'
import { compile as assemble, parse } from 'watr'
import { levels, onKernel } from './_matrix.js'
import { instantiate } from '../interop.js'
import { oracle, wat } from './util.js'
import { quietReceivers } from '../src/optimize/quiet-receivers.js'

const isArr = Array.isArray, HEAD = new Set(['export', 'type', 'param', 'result', 'local'])
/** The program at speed without the pass, then the pass by hand, each store that does not call checked against the
 *  bounds themselves, and the runtime's calls counted. */
const asked = (src, before = () => { }) => {
  const m = parse(wat(src, { optimize: { level: 'speed', quietReceivers: false } }))
  before(m)
  quietReceivers(m, true)
  const puts = m.filter((f) => isArr(f) && f[0] === 'func' && /^\$__esc_put/.test(f[1]))
  for (const f of puts) f.splice(f.findIndex((c, i) => i > 1 && !HEAD.has(c[0])), 0, ['global.set', '$calls', ['i32.add', ['global.get', '$calls'], ['i32.const', 1]]])
  m.splice(m.findIndex((c) => c[0] === 'global'), 0, ['global', '$calls', ['export', '"calls"'], ['mut', 'i32'], ['i32.const', 0]])
  return { ...instantiate(assemble(m)), checks: JSON.stringify(m).split('"$__quiet_check"').length - 1 }
}

// a scheduler older than the loop that runs it, piles older than what moves between them, a list whose nodes link the younger
const SCHEDULER = `class Task { constructor(id) { this.id = id; this.next = null; this.runs = 0 } }
class Queue { constructor() { this.current = null; this.list = null; this.piles = [null, null, null] }
  setup(n) { this.list = null; for (let i = 0; i < n; i++) { const t = new Task(i); t.next = this.list; this.list = t } let e = this.list; while (e.next !== null) e = e.next; return e }
  run(n) { const last = this.setup(9); let s = 0
    for (let i = 0; i < n; i++) { let t = this.list; while (t !== null) { this.current = t; t.runs++; s += this.current.id; t = t.next } }
    last.next = this.list; const a = last.next.id; last.next = null
    return s + a + this.current.runs }
  move(n) { this.piles[0] = null; this.piles[1] = null; this.piles[2] = null
    for (let i = 0; i < 5; i++) { const t = new Task(i); t.next = this.piles[0]; this.piles[0] = t }
    for (let i = 0; i < n; i++) { const from = i % 3, to = (i * 2 + 1) % 3, t = this.piles[from]; if (t !== null) { this.piles[from] = t.next; t.next = this.piles[to]; this.piles[to] = t } }
    let s = 0; for (let p = 0; p < 3; p++) for (let t = this.piles[p]; t !== null; t = t.next) s = s * 7 + t.id + p; return s } }
const q = new Queue()
export let run = (rounds, n) => { let s = 0; for (let r = 0; r < rounds; r++) s += q.run(n); return s }
export let move = (rounds, n) => { let s = 0; for (let r = 0; r < rounds; r++) s += q.move(n + r); return s }`

test('quiet receivers: a store into a receiver the log knows makes no call', () => {
  const { exports: f, instance, checks } = asked(SCHEDULER), js = oracle(SCHEDULER), calls = () => { const n = (instance ?? f).exports?.calls?.value ?? f.calls.value ?? f.calls; return n }
  ok(checks > 2, 'the stores ask the word')
  const start = calls()
  is(f.run(3, 200), js.run(3, 200))
  const ran = calls() - start
  is(f.move(3, 200), js.move(3, 200))
  const moved = calls() - start - ran
  ok(ran < 120, `5,400 stores of the task that runs: ${ran} calls`)
  ok(moved < 120, `about 1,200 stores between piles: ${moved} calls`)
})

test('quiet receivers: the levels that ask', () => {
  for (const optimize of levels(0, 2, true, 3, 'size', 'speed')) {
    const text = wat(SCHEDULER, { optimize }), f = instantiate(assemble(parse(text))).exports, js = oracle(SCHEDULER)
    // (hosted, `true` is level 2: test/_env.js)
    is(text.includes('$__quiet'), optimize === true ? !onKernel() : optimize === 3 || optimize === 'speed', `optimize: ${optimize}`)
    is([f.run(2, 50), f.move(2, 50), f.run(1, 7)], [js.run(2, 50), js.move(2, 50), js.run(1, 7)], `optimize: ${optimize}`)
  }
})

test('quiet receivers: every write that may raise a bound resets the word', () => {
  const G = (n) => ['global', n, ['mut', 'i32'], ['i32.const', 0]], get = (g) => ['global.get', g], set = (g, v) => ['global.set', g, v], k = (n) => ['i32.const', n]
  const store = () => ['if', ['i32.gt_u', ['local.get', '$v'], ['local.get', '$a']], ['then', ['call', '$__esc_put', ['local.get', '$x'], ['local.get', '$r']]]]
  const body = [set('$__esc', k(-1)), set('$__base', ['local.get', '$a']), set('$__ibase', get('$__esc')), set('$__rootl', ['i64.const', 0]), set('$__esc', k(0)),
    ['if', ['i32.lt_u', ['local.get', '$a'], get('$__esc')], ['then', set('$__esc', ['local.get', '$a'])]],
    ['if', ['i32.lt_u', ['local.get', '$a'], get('$__esc')], ['then', set('$__base', ['local.get', '$a'])], ['else', set('$__esc', ['local.get', '$a'])]], set('$other', k(1)),
    ['if', ['i32.lt_u', ['local.get', '$a'], get('$__base')], ['then', set('$__base', ['local.get', '$a'])]]]
  const m = quietReceivers(['module', G('$__esc'), G('$__base'), G('$__ibase'), ['global', '$__rootl', ['mut', 'i64'], ['i64.const', 0]], G('$other'),
    ['func', '$__esc_put', ['param', '$v', 'f64'], ['param', '$r', 'f64'], ['nop']], ['func', '$f', ['param', '$a', 'i32'], ['param', '$v', 'i32'], ['param', '$x', 'f64'], ['param', '$r', 'f64'], ...body, store()]])
  const f = m.find((n) => n[1] === '$f').slice(6), Q = set('$__quiet', k(-1)), T = set('$__told', k(-1))
  is(f.slice(0, 9), [body[0], Q, T, body[1], Q, body[2], Q, body[3], T], 'the flag, a mark, a floor and the last logged')
  is(f.slice(9, 11), [body[4], body[5]], 'to zero, and to the lower of the two: no reset')
  is(f[11][2], ['then', set('$__base', ['local.get', '$a']), Q], 'a mark lowered by another bound\'s test may rise')
  is(f[11][3], ['else', set('$__esc', ['local.get', '$a']), Q, T], 'the other arm of a lowering test raises')
  is(f[12], body[7], 'another global is left alone')
  is(f[13][2], ['then', set('$__base', ['local.get', '$a']), Q], 'the first frame lowers the mark, and nothing is quiet from there on')
  is(f[14], ['if', ['i32.lt_u', ['local.get', '$a'], get('$__quiet')], ['then', ['if', ['i32.ne', ['local.get', '$a'], get('$__told')], ['then', store()]]]], 'the store asks')
})

// Receivers of every age (the module's, a frame's, a loop's, a call's), stores between them, a throw past open
// frames, memory given back between: a store that wrongly says nothing traps, or its value is lost.
const population = (seed) => {
  let s = seed * 2654435761 >>> 0
  const r = (n) => (s = Math.imul(s ^ s >>> 15, 2246822519) + 0x9E3779B9 >>> 0, s % n)
  const pick = (...a) => a[r(a.length)], node = () => pick('g', 'h', 'a', 'b', 'c', 'g.kid', 'a.kid', 'w[0]', 'w[1]', 'keep[2]')
  const value = () => pick('make(i)', 'make(i + 1)', 'a', 'b', 'c', 'g', 'null', 'pass(b)', "make(i * 3)", 'w[i & 1]')
  const stmt = (d) => pick(
    () => `if (${node()} !== null) { const t = ${node()}; if (t !== null) t.kid = ${value()} }`,
    () => `${pick('w', 'keep')}[${pick('0', '1', '2', 'i & 1')}] = ${value()}`,
    () => `${pick('a', 'b', 'c')} = ${value()} ?? a`,
    () => `if (g !== null) g.kid = ${value()}`,
    () => `{ const t = ${node()}; if (t !== null) { t.tag = 'k' + i; sum = (sum * 31 + t.v) % 1000003 } }`,
    () => d > 0 ? `for (let j = 0; j < ${1 + r(4)}; j++) { const i = j + ${r(5)}; ${stmt(d - 1)}; ${stmt(d - 1)} }` : `work(i)`,
    () => d > 0 ? `try { ${stmt(d - 1)}; if (i % 5 === ${r(5)}) throw make(i); ${stmt(d - 1)} } catch (e) { ${pick('g.kid = e', 'a = e', 'sum += e.v')} }` : `work(i + 1)`)()
  return `class N { constructor(v) { this.v = v; this.kid = null; this.tag = '' } }
let g = new N(1), h = new N(2), sum = 0
const keep = [new N(3), null, new N(4)]
const make = (v) => new N(v), pass = (n) => { const m = new N(n === null ? 7 : n.v + 1); m.kid = n; return m }
const work = (n) => { let t = null; for (let i = 0; i < (n & 7) + 3; i++) { const m = new N(i); m.kid = t; t = m } let s = 0; while (t !== null) { s += t.v; t = t.kid } sum = (sum + s) % 1000003 }
const cut = (n, d) => { if (n === null) return 0; if (d === 0) { n.kid = null; return n.v } return (cut(n.kid, d - 1) * 3 + n.v + n.tag.length) % 1000003 }
const step = (i) => { let a = make(i), b = pass(a), c = h; const w = [a, b]
  ${Array.from({ length: 5 }, () => stmt(2)).join('\n  ')}
  sum = (sum + cut(a, 6) + cut(g, 6) * 5 + cut(w[0], 4)) % 1000003; return a }
export let run = (n) => { for (let i = 0; i < n; i++) { const a = step(i); if (i % 3 === ${r(3)}) h = a; if (i % 7 === 6) { g = new N(i); keep[i % 3] = a }; work(i) }
  return (sum + cut(h, 8) + cut(keep[0], 5) * 7 + cut(keep[2], 5) * 11) % 1000003 }`
}
test('quiet receivers: a function is a receiver at no address', () => {
  // (a function that holds nothing of a frame is a value of address zero, and two of them are two receivers of one)
  const src = `const f = (o) => o.v, g = (o) => o.v * 2
f.last = null; f.n = 0; g.last = null
export const keep = [f, g]
const put = (o) => { f.last = o; f.n++; g.last = { v: o.v + 1, by: o }; return o.v }
export let run = (n) => { let s = 0
  for (let i = 0; i < n; i++) { s += put({ v: i, by: null }); const t = []; for (let j = 0; j < 30; j++) t.push({ v: j + i }); s += t[29].v + f.last.v + g.last.by.v + g.last.v }
  return s + ':' + f.n + ':' + f.last.v + ':' + g.last.by.v }`
  const { exports: f, checks } = asked(src), js = oracle(src)
  ok(checks > 0, 'a store asks the word')
  for (const n of [4, 1, 200]) is(f.run(n), js.run(n), `${n} rounds`)
})

test('quiet receivers: receivers and values of every age, by the hosts\' answers', () => {
  const wrong = []
  let calls = 0
  for (let seed = 1; seed <= 24; seed++) {
    const src = population(seed), js = oracle(src)
    try {
      const f = asked(src).exports
      for (const n of [5, 60, 200]) { const got = f.run(n), want = js.run(n); if (got !== want) { wrong.push(`seed ${seed}, ${n}: ${got} for ${want}`); break } }
      calls++
    } catch (e) { wrong.push(`seed ${seed}: ${e.message?.slice(0, 120)}`) }
  }
  is(wrong, [], 'no store that kept silent had anything to tell')
  is(calls, 24)
})
