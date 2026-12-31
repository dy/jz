/**
 * A choice among literals that only tests read goes straight where each answer leads (after watr):
 *
 *   const c = a === b ? 0 : a < b ? -1 : 1          (if (f64.lt a b)
 *   if (c < 0) L; else if (c > 0) M; else S    →      (then L)
 *                                                     (else (if (f64.le a b) (then S) (else M))))
 *
 * A comparator says how two values stand by a word, and what calls it, a tree's walk, a merge, a search,
 * tests the word at once. Inlined, the word is a chain of selects: every step computes all of its
 * comparisons and conditional moves, then branches on what they chose. A select is worth its operands
 * where it spares a misprediction, and here the branch comes anyway. A walk down a tree keyed by two
 * coordinates spent 28% of its time in the chain on an EPYC 9V74, V8's code of the same JavaScript half
 * of that.
 *
 * The choice is read as a tree of literals over its tests: selects, `if`s of a result, a tee of the choice
 * tested on the way, a test itself (1 or 0), the difference of two, `(a > b) - (a < b)`. Its readers are the
 * statements behind it that test the word, whole or by their first test (`x = c < 0 ? x.left : x.right` past
 * `if (c === 0) return x.v`). Tests of one pair of operands know but four ways the pair can stand: less,
 * equal, more, and apart (one of them NaN). Each way has its answer, each answer its way through the
 * readers, and the fewest tests that tell the ways apart are written: one where one will do (`<= 0` of a
 * comparator is one comparison), else the orders first, equality last (two jumps on x64, and rare in a
 * search). What two answers lead to is written once, in a block both leave for.
 *
 * Declined: a choice that never asks twice how one pair stands (a flag of two conditions costs a branch each
 * where it cost one), one whose text acts outside its tees, a tee of a local the text has read. The word is
 * still written on the ways past which something reads it, a jump's target and a handler included
 * (src/optimize/liveness.js).
 *
 * @module optimize/branch-choices
 */
import { nodeEqual, cloneNode } from '../ast.js'
import { liveSeq } from './liveness.js'
import { HEADER, LISTS } from './op-sets.js'

const isArr = Array.isArray
// The ways a pair stands, a bit each, and the ways a comparison holds in.
const LESS = 1, SAME = 2, MORE = 4, APART = 8
const HOLDS = { lt: LESS, gt: MORE, le: LESS | SAME, ge: MORE | SAME, eq: SAME, ne: LESS | MORE | APART }
const swapped = (ways) => ways & (SAME | APART) | (ways & LESS ? MORE : 0) | (ways & MORE ? LESS : 0)
// The most nodes a rewrite may hold past those it replaces: a choice met twice on the way is written twice.
const ROOM = 48
// The most trees one rewrite may read: every way a pair stands is read apart, and a chain of keys a pair each.
const STEPS = 256

const isConst = (n) => isArr(n) && n.length === 2 && (n[0] === 'i32.const' || n[0] === 'f64.const')
/** The value of a literal, null for another node or a NaN. */
const literal = (n) => {
  if (!isConst(n)) return null
  const v = typeof n[1] === 'number' ? n[1] : Number(n[1])
  return v !== v ? null : n[0] === 'i32.const' ? v | 0 : v
}
const size = (n) => { let k = 1; for (let i = 1; i < n.length; i++) if (isArr(n[i])) k += size(n[i]); return k }

// A comparison's type, name and sign, or null: `i32.lt_u` is ['i32', 'lt', '_u'].
const comparison = (op) => {
  if (typeof op !== 'string' || op[3] !== '.') return null
  const type = op.slice(0, 3), name = op.slice(4, 6), sign = op.slice(6)
  if (HOLDS[name] === undefined || !(sign === '' || (sign === '_s' || sign === '_u') && type[0] === 'i')) return null
  return type === 'i32' || type === 'i64' || type === 'f64' || type === 'f32' ? { type, name, sign } : null
}

/** What a condition tests: `{ of, name, at, k, sign, not }`, the operand `of` against a literal `k`, or against
 *  zero where `name` is null (a word asked whether it is there). */
const testOf = (c) => {
  let not = false
  while (isArr(c) && c[0] === 'i32.eqz') { not = !not; c = c[1] }
  if (!isArr(c)) return null
  const how = c.length === 3 ? comparison(c[0]) : null
  if (how !== null && (how.type === 'i32' || how.type === 'f64')) {
    if (literal(c[2]) !== null) return { of: c[1], name: how.name, at: 1, k: literal(c[2]), sign: how.sign, not }
    if (literal(c[1]) !== null) return { of: c[2], name: how.name, at: 2, k: literal(c[1]), sign: how.sign, not }
  }
  return { of: c, name: null, at: 1, k: 0, sign: '', not }
}
/** Whether the test holds of a literal's value. */
const holds = (t, v) => {
  if (t.name === null) return (v !== 0) !== t.not
  let a = t.at === 1 ? v : t.k, b = t.at === 1 ? t.k : v
  if (t.sign === '_u') { a = a >>> 0; b = b >>> 0 }
  return ((HOLDS[t.name] & (a < b ? LESS : a > b ? MORE : SAME)) !== 0) !== t.not
}

/** The pair a condition compares, as `{ a, b, type, sign, ways }`: the ways it holds in. Null for another condition;
 *  a value beside itself (`x === x`) is no pair. */
const pairOf = (c) => {
  let not = false
  while (isArr(c) && c[0] === 'i32.eqz') { not = !not; c = c[1] }
  const how = isArr(c) && c.length === 3 ? comparison(c[0]) : null
  if (how === null || nodeEqual(c[1], c[2])) return null
  const all = how.type[0] === 'f' ? 15 : 7, ways = HOLDS[how.name] & all
  return { a: c[1], b: c[2], type: how.type, sign: how.sign, ways: not ? all & ~ways : ways }
}
/** Whether a condition compares the two values of a pair, either way round. */
const ofPair = (c, pair) => {
  while (isArr(c) && c[0] === 'i32.eqz') c = c[1]
  const how = isArr(c) && c.length === 3 ? comparison(c[0]) : null
  return how !== null && how.type === pair.type && (nodeEqual(c[1], pair.a) && nodeEqual(c[2], pair.b) || nodeEqual(c[1], pair.b) && nodeEqual(c[2], pair.a))
}
// Whether `c` holds where the pair stands in `way`: true, false, or null where the pair does not say (an order
// of the other sign is another question).
const under = (c, pair, way) => {
  let not = false
  while (isArr(c) && c[0] === 'i32.eqz') { not = !not; c = c[1] }
  const how = isArr(c) && c.length === 3 ? comparison(c[0]) : null
  if (how === null || how.type !== pair.type || how.sign !== '' && how.sign !== pair.sign) return null
  const straight = nodeEqual(c[1], pair.a) && nodeEqual(c[2], pair.b)
  if (straight || nodeEqual(c[1], pair.b) && nodeEqual(c[2], pair.a)) return ((HOLDS[how.name] & (straight ? way : swapped(way))) !== 0) !== not
  // (a value beside itself is its own equal but for a NaN, which the pair standing in order is without)
  if (way !== APART && nodeEqual(c[1], c[2]) && (nodeEqual(c[1], pair.a) || nodeEqual(c[1], pair.b))) return ((HOLDS[how.name] & SAME) !== 0) !== not
  return null
}

// The sign the orders of a pair's operands are asked with in a tree of selects ('' where none is an integer's).
const signIn = (tree, pair) => {
  if (literal(tree) !== null) return ''
  let c = tree[3]
  while (isArr(c) && c[0] === 'i32.eqz') c = c[1]
  return ofPair(c, pair) && comparison(c[0]).sign || signIn(tree[1], pair) || signIn(tree[2], pair)
}

// -- One rewrite. A choice read once is one walk: what stops it (`bad`) is asked at its end.
let bad = false, seen = null, ends = null, steps = 0

// A choice's text without its tees, each a statement of `sets` in the order they run, its value whole. What
// stays runs behind them: declined where a tee writes a local that what stays read before it (`seen`), where
// a value acts on memory that what stays has read (`loads`), and where what stays does more than compute.
let loads = false
const lift = (n, sets) => {
  if (!isArr(n)) return n
  const op = n[0]
  if (op === 'local.get') { seen.add(n[1]); return n }
  if (op === 'local.tee') {
    if (writes([n], seen) || loads && !quiet(n[2])) bad = true
    sets.push(['local.set', n[1], n[2]])
    return ['local.get', n[1]]
  }
  if (!COMPUTES.test(op)) { bad = true; return n }
  if (op === 'global.get' || op.includes('.load')) loads = true
  const out = [op]
  for (let i = 1; i < n.length; i++) out.push(lift(n[i], sets))
  return out
}
// arithmetic, comparisons, conversions, loads, a global's value
const COMPUTES = /^(i32|i64|f32|f64)\.(?!store|atomic)|^(select|global\.get)$/
const SHAPE = /^(local\.(get|set|tee)|if|then|else|block|result|br|br_if|drop)$/
const quiet = (n) => !isArr(n) || (COMPUTES.test(n[0]) || SHAPE.test(n[0])) && n.every(quiet)

const ZERO = ['i32.const', 0], ONE = ['i32.const', 1], LESSER = ['i32.const', -1]
const isAnswer = (n) => isArr(n) && (n[0] === 'i32.eqz' || n.length === 3 && comparison(n[0]) !== null)
/** `(a > b) - (a < b)`: two answers, one taken from the other. */
const isDifference = (n) => isArr(n) && n[0] === 'i32.sub' && isAnswer(n[1]) && isAnswer(n[2])
// A choice of the pass's own form, selects down to literals: a test's answer is 1 or 0. Null for another.
const spelled = (n, env) => {
  if (literal(n) !== null) return n
  if (!isArr(n)) return null
  if (n[0] === 'local.get') return heldIn(env, n[1])
  if (isDifference(n)) return ['select', ['select', ZERO, ONE, n[2]], ['select', LESSER, ZERO, n[2]], n[1]]
  if (isAnswer(n)) return ['select', ONE, ZERO, n]
  if (n[0] !== 'select' || n.length !== 4) return null
  const a = spelled(n[1], env), b = spelled(n[2], env)
  return a !== null && b !== null ? ['select', a, b, n[3]] : null
}

// The locals a path holds a literal for, the innermost first: { name, value, up }.
const heldIn = (env, name) => { for (let e = env; e !== null; e = e.up) if (e.name === name) return e.value; return null }
// Whether a node reads or writes a local the path holds.
const touches = (n, env) => {
  if (env === null || !isArr(n)) return false
  if ((n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee') && heldIn(env, n[1]) !== null) return true
  for (let i = 1; i < n.length; i++) if (touches(n[i], env)) return true
  return false
}
const ran = (nodes, env) => { for (const n of nodes) if (touches(n, env)) bad = true; return nodes }
const choose = (test, yes, no) => yes.length === 0 ? [['if', ['i32.eqz', test], ['then', ...no]]]
  : no.length === 0 ? [['if', test, ['then', ...yes]]] : [['if', test, ['then', ...yes], ['else', ...no]]]

/** Whether a node is a choice among literals: `bound`, the locals a literal is in on every way to it, to which it
 *  adds its own tees'. */
const isChoice = (n, bound) => {
  if (literal(n) !== null) return true
  if (!isArr(n)) return false
  if (n[0] === 'local.get') return bound.has(n[1])
  if (n[0] === 'local.tee') { if (!isChoice(n[2], bound)) return false; bound.add(n[1]); return true }
  if (isAnswer(n) || isDifference(n)) return true
  if (n[0] === 'select') return n.length === 4 && isChoice(n[1], bound) && isChoice(n[2], bound)
  if (n[0] !== 'if' || n.length !== 5 || !isArr(n[1]) || n[1][0] !== 'result') return false
  isChoice(testOf(n[2]).of, bound)
  if (n[3].length < 2 || n[4].length < 2) return false
  const yes = new Set(bound), no = new Set(bound)
  if (!isChoice(n[3][n[3].length - 1], yes) || !isChoice(n[4][n[4].length - 1], no)) return false
  for (const name of yes) if (no.has(name)) bound.add(name)
  return true
}
/** Whether a choice asks twice how one pair stands: a test of it, and another in an arm of the first. */
const chained = (n) => {
  if (!isArr(n)) return false
  if (isDifference(n)) { const pair = pairOf(bare(n[1])); if (pair !== null && ofPair(bare(n[2]), pair)) return true }
  const pair = n[0] === 'select' && n.length === 4 ? pairOf(bare(n[3])) : n[0] === 'if' && n.length === 5 ? pairOf(bare(n[2])) : null
  if (pair !== null) for (const arm of n[0] === 'if' ? [n[3][n[3].length - 1], n[4][n[4].length - 1]] : [n[1], n[2]]) {
    const next = !isArr(arm) ? null : arm[0] === 'select' ? arm[3] : arm[0] === 'if' ? arm[2] : arm
    if (next !== null && ofPair(bare(next), pair)) return true
  }
  for (let i = 1; i < n.length; i++) if (chained(n[i])) return true
  return false
}
// (a condition with its tees read as the locals they write)
const bare = (n) => !isArr(n) ? n : n[0] === 'local.tee' ? ['local.get', n[1]] : n.map(bare)

// The statements that take a tree of selects to `go(literal, env)` where it ends.
const branch = (tree, env, go) => {
  if (bad || ++steps > STEPS) { bad = true; return [] }
  if (literal(tree) !== null) return go(tree, env)
  const pair = pairOf(tree[3])
  if (pair === null) return choose(tree[3], branch(tree[1], env, go), branch(tree[2], env, go))
  const all = pair.type[0] === 'f' ? 15 : 7, at = new Map()
  if (pair.sign === '') pair.sign = signIn(tree, pair)
  for (let way = LESS; way <= all; way <<= 1) at.set(way, branch(within(tree, pair, way), env, go))
  return told(pair, all, at)
}
// A tree as it stands where the pair does in `way`.
const within = (tree, pair, way) => {
  if (literal(tree) !== null) return tree
  const yes = under(tree[3], pair, way)
  return yes === null ? ['select', within(tree[1], pair, way), within(tree[2], pair, way), tree[3]] : within(yes ? tree[1] : tree[2], pair, way)
}
// What the ways of `ways` share, or null where they lead apart.
const shared = (ways, at) => {
  let one = null
  for (let way = LESS; way <= ways; way <<= 1) if (ways & way) { if (one === null) one = at.get(way); else if (!alike(one, at.get(way))) return null }
  return one
}
const alike = (a, b) => a.length === b.length && a.every((n, i) => nodeEqual(n, b[i]))
// The fewest tests that tell apart the ways a pair may stand in: one that splits them, else an order and what is left.
const told = (pair, ways, at) => {
  const one = shared(ways, at)
  if (one !== null) return one
  const ask = (name) => [pair.type + '.' + name + (name === 'eq' || pair.type[0] === 'f' ? '' : pair.sign || '_s'), pair.a, pair.b]
  for (const name of ['lt', 'gt', 'le', 'ge', 'eq']) {
    const yes = ways & HOLDS[name], no = ways & ~HOLDS[name]
    if (yes === 0 || no === 0) continue
    const a = shared(yes, at), b = shared(no, at)
    if (a !== null && b !== null) return choose(ask(name), a, b)
  }
  for (const name of ['lt', 'gt', 'eq']) {
    const yes = ways & HOLDS[name], no = ways & ~HOLDS[name]
    if (yes !== 0 && no !== 0) return choose(ask(name), at.get(yes), told(pair, no, at))
  }
  bad = true
  return []
}

// The statements that take a choice to `go(literal, env)` for the literal each way through it gives.
const paths = (n, env, go) => {
  if (bad) return []
  if (literal(n) !== null) return go(n, env)
  const op = isArr(n) ? n[0] : null
  if (op === 'local.get' && heldIn(env, n[1]) !== null) return go(heldIn(env, n[1]), env)
  if (op === 'local.tee') return paths(n[2], env, (k, e) => go(k, { name: n[1], value: k, up: e }))
  if (op === 'select' || isAnswer(n) || isDifference(n)) {
    seen = new Set(); loads = false
    const sets = [], tree = spelled(lift(n, sets), env)
    if (bad || tree === null) { bad = true; return [] }
    ran([tree], env)
    return [...ran(sets, env), ...branch(tree, env, go)]
  }
  if (op === 'if' && n.length === 5) {
    const arm = (a) => (e) => [...ran(a.slice(1, -1), e), ...paths(a[a.length - 1], e, go)]
    return ways(n[2], env, arm(n[3]), arm(n[4]))
  }
  bad = true
  return []
}
// The statements that go on by `yes` where a condition holds and by `no` where not.
const ways = (c, env, yes, no) => {
  const t = testOf(c)
  if (!isAnswer(t.of) && isChoice(t.of, held(env))) return paths(t.of, env, (k, e) => holds(t, literal(k)) ? yes(e) : no(e))
  ran([c], env)
  return choose(c, yes(env), no(env))
}
const held = (env) => { const names = new Set(); for (let e = env; e !== null; e = e.up) names.add(e.name); return names }

// Whether an `if` of a rewrite holds an answer's mark: one of the program's own does not.
const marked = (n) => isArr(n) && (n[0] === '#end' || n.some(marked))

// -- The readers.

// The condition a statement tests first, or null: an `if`, a local set by one, a branch taken by one.
const conditionOf = (s) => {
  if (!isArr(s)) return null
  if (s[0] === 'if') return isArr(s[1]) && !HEADER.has(s[1][0]) && s[1][0] !== 'then' ? s[1] : null
  if (s[0] === 'br_if' && s.length === 3) return s[2]
  const v = s[0] === 'local.set' ? s[2] : null
  if (!isArr(v)) return null
  return v[0] === 'if' && v.length === 5 && isArr(v[1]) && v[1][0] === 'result' ? v[2] : null
}
// Whether a statement's first condition tests a local of `names`.
const asks = (s, names) => { const c = conditionOf(s); if (c === null) return false; const t = testOf(c); return isArr(t.of) && t.of[0] === 'local.get' && names.has(t.of[1]) }
const writes = (n, names) => isArr(n) && ((n[0] === 'local.set' || n[0] === 'local.tee') && names.has(n[1]) || n.some(c => writes(c, names)))
const GONE = new Set(['br', 'return', 'unreachable', 'throw', 'return_call', 'return_call_indirect', 'br_table'])
const leaves = (code) => code.length > 0 && GONE.has(code[code.length - 1][0])

// What a statement does where its condition's answer is `yes`: { path, code }, read on through the tests of
// locals the path holds that stand alone in the arm it takes.
const taken = (s, yes, env) => {
  if (s[0] === 'br_if') return { path: yes ? 'y' : 'n', code: yes ? [['br', s[1]]] : [] }
  const v = s[0] === 'local.set' ? s[2] : s, arm = v.find(a => isArr(a) && a[0] === (yes ? 'then' : 'else')), at = yes ? 'y' : 'n'
  if (arm === undefined) return { path: at, code: [] }
  const body = arm.slice(1)
  if (body.length === 1) {
    const inner = s[0] === 'local.set' ? ['local.set', s[1], body[0]] : body[0], c = conditionOf(inner), t = c === null ? null : testOf(c)
    const k = t !== null && isArr(t.of) && t.of[0] === 'local.get' ? heldIn(env, t.of[1]) : null
    if (k !== null) { const next = taken(inner, holds(t, literal(k)), env); return { path: at + next.path, code: next.code } }
  }
  return { path: at, code: s[0] === 'local.set' && !leaves(body) ? [...body.slice(0, -1), ['local.set', s[1], body[body.length - 1]]] : body }
}

/** The statements of a candidate, from `list[i]`, as branches, or null: `whole` where the first sets a local to the
 *  choice; `past`, the locals live past each, wherever it goes on (a jump, a handler); `fresh`, a label's name. */
const rewrite = ({ list, n, whole }, i, past, fresh) => {
  bad = false; steps = 0; ends = new Map()
  const first = list[i]
  // where an answer leads: a mark in the text for what is written there, `['#end', path, …what to set first]`
  const lead = (yes, env) => {
    let path = '', code = [], done = false
    const live = []   // past each statement with something to run here, past the last where none leaves
    const take = (s, holding) => { const t = taken(s, holding, env); path += t.path + '|'; code = [...code, ...t.code]; done = leaves(t.code); if (t.code.length) live.push(past.get(s)) }
    if (!whole) take(first, yes)
    for (let j = i + 1; j < i + n && !done; j++) {
      const t = testOf(conditionOf(list[j])), k = heldIn(env, t.of[1])
      if (k === null) { bad = true; return [] }
      take(list[j], holds(t, literal(k)))
    }
    if (!done) live.push(past.get(list[i + n - 1]))
    if (!ends.has(path)) ends.set(path, { code, count: 0, label: null })
    const sets = [], names = new Set()
    for (let e = env; e !== null; e = e.up) if (!names.has(e.name)) { names.add(e.name); if (live.some(l => l.has(e.name)) || reads(code, e.name)) sets.push(['local.set', e.name, e.value]) }
    return [['#end', path, ...sets]]
  }
  let out
  if (whole) out = paths(['local.tee', first[1], first[2]], null, (k, env) => lead(true, env))
  else {
    const t = testOf(conditionOf(first))
    out = paths(t.of, null, (k, env) => lead(holds(t, literal(k)), env))
  }
  if (bad) return null
  const count = (s) => { if (!isArr(s)) return; if (s[0] === '#end') { ends.get(s[1]).count++; return } for (let k = 1; k < s.length; k++) count(s[k]) }
  for (const s of out) count(s)
  // An end two ways come to stands past a block of its own, but for one that is no more than a jump.
  const apart = []
  for (const e of ends.values()) if (e.count > 1 && e.code.reduce((k, s) => k + size(s), 0) > 2) { e.label = fresh('way'); apart.push(e) }
  const all = apart.length ? fresh('met') : null
  let met = false
  const close = (e) => { if (all === null || leaves(e.code)) return e.code; met = true; return [...e.code, ['br', all]] }
  const place = (nodes) => {
    const code = []
    for (const s of nodes) {
      if (s[0] === '#end') { const e = ends.get(s[1]); code.push(...s.slice(2), ...(e.label !== null ? [['br', e.label]] : close(e))) }
      else if (s[0] !== 'if' || !marked(s)) code.push(s)
      else {
        const yes = place(s[2].slice(1)), no = s.length > 3 ? place(s[3].slice(1)) : []
        code.push(...(yes.length || no.length ? choose(s[1], yes, no) : [['drop', s[1]]]))
      }
    }
    return code
  }
  out = place(out)
  for (let k = 0; k < apart.length; k++) {
    const e = apart[k], last = k === apart.length - 1
    out = [['block', e.label, ...out], ...(last ? e.code : close(e))]
  }
  if (met) out = [['block', all, ...out]]
  let was = 0, is = 0
  for (let k = i; k < i + n; k++) was += size(list[k])
  for (const s of out) is += size(s)
  // (an arm two answers run through is in the text twice: a copy each)
  return is <= was + ROOM ? out.map(cloneNode) : null
}
const reads = (n, name) => isArr(n) && (n[0] === 'local.get' && n[1] === name || n.some(c => reads(c, name)))

// The reads a rewrite answers from what the path holds: a statement's first test of a word of `names`, and the
// tests that stand alone in its arms. They are no use of the word.
const answered = (s, names, skip) => {
  if (!asks(s, names)) return
  skip.add(testOf(conditionOf(s)).of)
  inArms(s, names, skip)
}
const inArms = (s, names, skip) => {
  if (s[0] !== 'br_if') for (const a of s[0] === 'local.set' ? s[2] : s) if (isArr(a) && (a[0] === 'then' || a[0] === 'else') && a.length === 2)
    answered(s[0] === 'local.set' ? ['local.set', s[1], a[1]] : a[1], names, skip)
}
// What runs past a statement's first condition: its arms, and the set of what they choose.
const rest = (s) => s[0] === 'if' ? s.slice(2) : s[0] === 'local.set' ? [['local.set', s[1], s[2][3], s[2][4]]] : []

/** Branch every choice among literals that only tests read, in each function of `ast` (a module). */
export function branchChoices(ast) {
  if (!isArr(ast)) return ast
  for (const fn of ast) {
    if (!isArr(fn) || fn[0] !== 'func') continue
    // the candidates, the inner ones first: `n` statements of a `list` from `at`, reading the word in `names`
    const found = []
    const walk = (n) => {
      for (let i = 1; i < n.length; i++) if (isArr(n[i])) walk(n[i])
      if (!LISTS.has(n[0])) return
      for (let i = 1; i < n.length; i++) {
        const s = n[i], c = conditionOf(s)
        // the statements behind it that test the word, up to one that writes it
        const follow = (names) => { let k = 1; while (i + k < n.length && asks(n[i + k], names)) { k++; if (writes(n[i + k - 1], names)) break } return k }
        if (isArr(s) && s[0] === 'local.set' && literal(s[2]) === null) {
          const names = new Set()
          if (isChoice(s[2], names) && chained(s[2])) { names.add(s[1]); const k = follow(names); if (k > 1) { found.push({ list: n, at: s, n: k, names, whole: true }); continue } }
        }
        const choice = c !== null ? testOf(c).of : null, names = new Set()
        if (choice === null || literal(choice) !== null || !isChoice(choice, names) || !chained(choice)) continue
        found.push({ list: n, at: s, n: writes(rest(s), names) ? 1 : follow(names), names, whole: false })
      }
    }
    walk(fn)
    if (!found.length) continue
    // what is live past each statement a rewrite takes, but for the reads it answers
    const live = new Map(), skip = new Set(), reads = new Set(), used = new Set()
    for (const f of found) {
      const i = f.list.indexOf(f.at)
      for (let k = 0; k < f.n; k++) { live.set(f.list[i + k], null); if (k > 0) answered(f.list[i + k], f.names, skip) }
      if (!f.whole) inArms(f.at, f.names, skip)
    }
    const read = (n) => {
      if (typeof n[1] === 'string') used.add(n[1])
      if (n[0] === 'local.get' && !skip.has(n)) reads.add(n)
      for (let i = 1; i < n.length; i++) if (isArr(n[i])) read(n[i])
    }
    read(fn)
    let body = 1
    for (let i = 1; i < fn.length; i++) if (isArr(fn[i]) && HEADER.has(fn[i][0])) body = i + 1
    liveSeq(['func', ...fn.slice(body)], new Set(), new Map(), new Map(), live, reads)
    const fresh = (stem) => { let id = 0; while (used.has(`$__${stem}${id}`)) id++; used.add(`$__${stem}${id}`); return `$__${stem}${id}` }
    for (const f of found) {
      const i = f.list.indexOf(f.at)
      if (i < 0 || live.get(f.at) === null) continue
      const out = rewrite(f, i, live, fresh)
      if (out !== null) f.list.splice(i, f.n, ...out)
    }
  }
  return ast
}
