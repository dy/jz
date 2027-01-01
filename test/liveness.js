// What is live past a node (src/optimize/liveness.js), against the definition: a local read on
// some way out of the node before it is written. Bodies of blocks, loops, arms, branches,
// tables and handlers are made at random and laid out as the instructions they run, each with
// the ones that may come next; liveness over those by the textbook's equations is the oracle.
// A name the walk leaves out where the oracle has it is one a pass drops while it is read
// (a decimal reader answered -46 for 10: a tee in a `br_if`, read by the next round).
import test from 'tst'
import { ok, is } from 'tst/assert.js'
import { liveSeq } from '../src/optimize/liveness.js'
import { foldTestedChoices } from '../src/optimize/tested-choices.js'

const NAMES = ['$a', '$b', '$c']
const random = (seed) => () => (seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0, (seed >>> 8) / 2 ** 24)

// A body of four statements; `plain`: no loop (whose head the walk takes to read what is live past
// it), every statement reached past the one before it and nothing thrown, where the walk's answer is
// the oracle's exactly.
const bodyOf = (next, plain) => {
  let id = 0
  const pick = (of) => of[next() * of.length | 0]
  const value = (labels, depth) => {
    const r = next()
    if (depth > 2 || r < 0.35) return ['local.get', pick(NAMES)]
    if (r < 0.55) return ['local.tee', pick(NAMES), value(labels, depth + 1)]
    if (r < 0.75) return ['i32.add', value(labels, depth + 1), value(labels, depth + 1)]
    if (r < 0.85) return ['block', ['result', 'i32'], ...list(labels, depth + 1), value(labels, depth + 1)]
    return plain ? ['i32.const', 1] : ['call', '$may', value(labels, depth + 1)]
  }
  const list = (labels, depth) => Array.from({ length: 1 + next() * 3 | 0 }, () => statement(labels, depth))
  const within = (op, labels, depth) => { const l = `$l${id++}`; return [op, l, ...list([...labels, l], depth + 1)] }
  const statement = (labels, depth) => {
    const r = next()
    if (depth > 3 || r < 0.35) return ['local.set', pick(NAMES), value(labels, depth)]
    if (labels.length && r < 0.55) return ['br_if', pick(labels), value(labels, depth)]
    if (!plain && labels.length && r < 0.6) return ['br_table', pick(labels), pick(labels), pick(labels), value(labels, depth)]
    if (!plain && labels.length && r < 0.63) return ['br', pick(labels)]
    if (!plain && labels.length && r < 0.7) return ['try_table', [pick(['catch_all', 'catch_all_ref']), pick(labels)], ...list(labels, depth + 1)]
    if (r < 0.85) return within(plain ? 'block' : pick(['block', 'loop']), labels, depth)
    return ['if', value(labels, depth), ['then', ...list(labels, depth + 1)], ...(next() < 0.5 ? [['else', ...list(labels, depth + 1)]] : [])]
  }
  return Array.from({ length: 4 }, () => statement([], 0))
}

// The instructions of `body` in order, `{ get, set, next }`, and the span of each node's own.
const layOut = (body) => {
  const code = [], span = new Map(), later = []
  const add = (o = {}) => { code.push({ next: [code.length + 1], ...o }); return code.length - 1 }
  const run = (n, env, handlers) => {
    const start = code.length, op = n[0]
    if (op === 'block' || op === 'loop') {
      const at = { to: op === 'loop' ? start : -1 }
      const inner = typeof n[1] === 'string' ? new Map(env).set(n[1], at) : env
      for (const c of n) if (Array.isArray(c) && c[0] !== 'result') run(c, inner, handlers)
      if (at.to < 0) at.to = code.length
    } else if (op === 'if') {
      run(n[1], env, handlers)
      const test = add()
      for (const c of n[2].slice(1)) run(c, env, handlers)
      if (n[3]) { const leave = add(); code[test].next.push(code.length); for (const c of n[3].slice(1)) run(c, env, handlers); code[leave].next = [code.length] }
      else code[test].next.push(code.length)
    } else if (op === 'try_table') {
      for (const c of n.slice(2)) run(c, env, [...handlers, env.get(n[1][1])])
    } else {
      for (const c of n) if (Array.isArray(c)) run(c, env, handlers)
      const i = add(op === 'local.get' ? { get: n[1] } : op === 'local.set' || op === 'local.tee' ? { set: n[1] } : {})
      if (op.startsWith('br')) later.push([i, n.filter((c, k) => k > 0 && typeof c === 'string').map(l => env.get(l)), op === 'br_if'])
      if (op === 'call') later.push([i, handlers, true])
    }
    span.set(n, [start, code.length])
  }
  for (const n of body) run(n, new Map(), [])
  for (const [i, targets, falls] of later) code[i].next = [...(falls ? [i + 1] : []), ...targets.map(t => t.to)]
  return { code, span }
}
const solve = (code) => {
  const live = Array.from({ length: code.length + 1 }, () => new Set())
  for (let again = true; again;) {
    again = false
    for (let i = code.length - 1; i >= 0; i--) {
      const { get, set, next } = code[i], had = live[i].size
      for (const j of next) for (const x of live[j]) if (x !== set) live[i].add(x)
      if (get) live[i].add(get)
      if (live[i].size > had) again = true
    }
  }
  return live
}

// `ahead`: statements put before the body, whose reads take the first places of the walk's rows
const check = (seed, plain, ahead = []) => {
  const body = [...ahead, ...bodyOf(random(seed), plain)], { code, span } = layOut(body), live = solve(code)
  const past = new Map([...span.keys()].map(n => [n, null])), dead = new Set()
  const before = liveSeq(['func', ...body], { past, dead })
  for (const [n, [from, to]] of span) {
    const want = new Set()
    for (let i = from; i < to; i++) for (const j of code[i].next) if (j < from || j >= to) for (const x of live[j]) want.add(x)
    if (from === to) for (const x of live[to]) want.add(x)
    const got = past.get(n), say = (what) => `seed ${seed}: ${what} ${JSON.stringify(n)}: ${[...got]}, not ${[...want]}, of ${JSON.stringify(body)}`
    if (![...want].every(x => got.has(x)) || plain && got.size !== want.size) return say('past')
    // a write is the last instruction of its node: dead where its local is not live at the next
    if (code[to - 1]?.set && (n[0] === 'local.set' || n[0] === 'local.tee') && (dead.has(n) ? live[to].has(n[1]) : plain && !live[to].has(n[1]))) return say(dead.has(n) ? 'dead' : 'not dead')
  }
  return [...live[0]].every(x => before.has(x)) && (!plain || before.size === live[0].size) ? '' : `seed ${seed}: before ${JSON.stringify(body)}`
}

test('liveness: what is read past a node, by every way out of it, is live past it', () => {
  for (let seed = 1; seed <= 3000; seed++) { const wrong = check(seed, false); if (wrong) return ok(false, wrong) }
  ok(true)
})
test('liveness: with no loop, no statement passed over and nothing thrown, that alone is', () => {
  for (let seed = 1; seed <= 3000; seed++) { const wrong = check(seed, true); if (wrong) return ok(false, wrong) }
  ok(true)
})
test('liveness: the same of a function that reads many locals', () => {
  for (const many of [30, 62, 200]) {
    const ahead = Array.from({ length: many }, (_, i) => ['drop', ['local.get', `$p${i}`]])
    for (let seed = 1; seed <= 300; seed++) { const wrong = check(seed, seed % 2 === 0, ahead); if (wrong) return ok(false, wrong) }
  }
  ok(true)
})

test('liveness: a choice teed in the test a loop goes on by is read by the next round', () => {
  // (the tee went with the choice: dead past the statement, live where the branch lands)
  const choice = ['select', ['f64.const', 1], ['f64.const', 2], ['local.get', '$x']]
  const fn = ['func', '$f', ['param', '$x', 'i32'], ['result', 'f64'], ['local', '$t', 'f64'], ['local', '$s', 'f64'],
    ['loop', '$l', ['local.set', '$s', ['f64.add', ['local.get', '$s'], ['local.get', '$t']]], ['br_if', '$l', ['f64.eq', ['local.tee', '$t', choice], ['f64.const', 1]]]],
    ['local.get', '$s']]
  foldTestedChoices(['module', fn])
  is(JSON.stringify(fn).split('local.tee').length, 2)
})
