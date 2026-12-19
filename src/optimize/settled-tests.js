// A test that failed stays failed. `(if T (then … leaves))` lets control past
// only where T is false, and T of locals and constants keeps its answer until
// one of its locals is written: a later `if` of the same T never takes its arm.
// The receiver guards of one binding are the shape (`doc.length`, then `doc[k]`
// twice: three tests for undefined, the first of them in the loop's condition).
//
// An arm knows its test's answer the same way: T held in `then` (each part of
// `a & b` with it), failed in `else` (each part of `a | b`), `eqz T` the other
// answer and `ne` the other of `eq`. A later `if` whose test those answers
// settle is the arm it takes: a callee inlined under its caller's test of a
// value asks it again (`k ? …` around `k === 0 ? 0 : …`, a decoder's
// sample loop).
//
// The walk follows evaluation order and carries the settled tests and what
// each local holds, so a guard on a capture (`$ai = $doc`) is the guard on the
// binding. A fact holds where it dominates: down into arms and loops that
// leave its locals alone, and past an `if` or a block only by every way out, a
// handler's catch clause among them (src/ir/control.js leavesTo): a block it
// leaves to is entered from wherever its body throws.
import { constText } from '../ast.js'
import { leavesTo, localsWritten } from '../ir.js'

const isArr = Array.isArray
const PURE = /^(?:i32|i64|f64)\.(?:const|eq|ne|eqz|and|or|lt_[su]|le_[su]|gt_[su]|ge_[su]|lt|le|gt|ge|wrap_i64|reinterpret_[fi]\d\d)$/
const ENDS = new Set(['unreachable', 'return', 'br', 'br_table', 'throw', 'throw_ref', 'rethrow', 'return_call', 'return_call_indirect', 'return_call_ref'])
const TRY = new Set(['try', 'try_table'])
// (each map is copied at every branch: bounded, the walk stays linear)
const MAX_FACTS = 64

// Control never runs past the arm's or the block's last statement.
const leaves = n => {
  if (!isArr(n)) return false
  if (ENDS.has(n[0])) return true
  if (n[0] === 'block' && typeof n[1] === 'string' && leavesTo(n, n[1])) return false
  return (n[0] === 'drop' || n[0] === 'block' || n[0] === 'then' || n[0] === 'else') && leaves(n[n.length - 1])
}

const copy = s => ({ failed: new Map(s.failed), held: new Map(s.held), holds: new Map(s.holds), seen: s.seen })
const killName = (s, name) => {
  s.holds.delete(name)
  for (const [k, v] of s.holds) if (v.reads.has(name)) s.holds.delete(k)
  for (const [k, reads] of s.failed) if (reads.has(name)) s.failed.delete(k)
  for (const [k, reads] of s.held) if (reads.has(name)) s.held.delete(k)
}
const meet = (s, a, b) => {
  const failed = new Map(), held = new Map(), holds = new Map()
  for (const [k, v] of a.failed) if (b.failed.has(k)) failed.set(k, v)
  for (const [k, v] of a.held) if (b.held.has(k)) held.set(k, v)
  for (const [k, v] of a.holds) if (b.holds.get(k)?.key === v.key) holds.set(k, v)
  s.failed = failed
  s.held = held
  s.holds = holds
}
const adopt = (s, a) => { s.failed = a.failed; s.held = a.held; s.holds = a.holds }

// An expression evaluated in order: its writes applied as they run, and, where
// it computes over locals and constants alone, its text and the locals it
// reads, seen through what they hold (a tee reads as its value).
const evalIn = (n, s) => {
  if (!isArr(n)) return null
  const op = n[0]
  if (op === 'local.get') return s.holds.get(n[1]) ?? { key: n[1], reads: new Set([n[1]]) }
  if (op === 'local.set' || op === 'local.tee') {
    const v = evalIn(n[2], s)
    killName(s, n[1])
    if (v && !v.reads.has(n[1]) && s.holds.size < MAX_FACTS) s.holds.set(n[1], v)
    return op === 'local.tee' ? v : null
  }
  if (!PURE.test(op)) { walk(n, s); return null }
  if (op.endsWith('.const')) return { key: constText(n), reads: new Set() }
  let key = op, pure = true
  const reads = new Set()
  for (let i = 1; i < n.length; i++) {
    const v = evalIn(n[i], s)
    if (!v) { pure = false; continue }
    key += ` (${v.key})`
    for (const r of v.reads) reads.add(r)
  }
  return pure ? { key, reads } : null
}
// A test's parts in order (`a | b` failed where each part did).
const partsIn = (n, s) => isArr(n) && n[0] === 'i32.or' ? [...partsIn(n[1], s), ...partsIn(n[2], s)] : [evalIn(n, s)]

// A value's text as evalIn gives it, its test's writes already run: null where it
// computes over anything but locals and constants, or reads a local in `skip` (the
// test's own writes: a read before the write saw another value).
const peek = (n, s, skip) => {
  if (!isArr(n)) return null
  const op = n[0]
  if (op === 'local.get') return skip.has(n[1]) ? null : s.holds.get(n[1]) ?? { key: n[1], reads: new Set([n[1]]) }
  if (op === 'local.tee') return peek(n[2], s, skip)
  if (!PURE.test(op)) return null
  if (op.endsWith('.const')) return { key: constText(n), reads: new Set() }
  let key = op
  const reads = new Set()
  for (let i = 1; i < n.length; i++) {
    const v = peek(n[i], s, skip)
    if (!v) return null
    key += ` (${v.key})`
    for (const r of v.reads) reads.add(r)
  }
  return { key, reads }
}
// `eq` is false exactly where `ne` is true, NaN operands among them.
const OTHER = { 'i32.eq': 'i32.ne', 'i32.ne': 'i32.eq', 'i64.eq': 'i64.ne', 'i64.ne': 'i64.eq', 'f64.eq': 'f64.ne', 'f64.ne': 'f64.eq' }
// Note test `n` true (non-zero) or false where `yes` says, with what follows: the parts
// of `a & b` true, of `a | b` false, `eqz a` the other answer of `a`, `ne` of `eq`. A part
// that reads a local in `skip` says nothing.
const note = (s, n, yes, skip) => {
  if (!isArr(n)) return
  if (n[0] === 'i32.eqz') return note(s, n[1], !yes, skip)
  const put = (to, v) => { if (v && (to.size < MAX_FACTS || to.has(v.key))) to.set(v.key, v.reads) }
  put(yes ? s.held : s.failed, peek(n, s, skip))
  if (n[0] === (yes ? 'i32.and' : 'i32.or')) { note(s, n[1], yes, skip); note(s, n[2], yes, skip) }
  else if (OTHER[n[0]]) put(yes ? s.failed : s.held, peek([OTHER[n[0]], n[1], n[2]], s, skip))
}
// The answer the facts give test `n` (its writes `skip`): true, false, or null where they give none.
const answerOf = (n, s, skip) => {
  if (!isArr(n)) return null
  if (n[0] === 'i32.eqz') { const a = answerOf(n[1], s, skip); return a == null ? null : !a }
  const v = peek(n, s, skip)
  if (v && s.held.has(v.key)) return true
  if (v && s.failed.has(v.key)) return false
  if (n[0] === 'i32.or') { const a = answerOf(n[1], s, skip), b = answerOf(n[2], s, skip); return a === true || b === true ? true : a === false && b === false ? false : null }
  if (n[0] === 'i32.and') return answerOf(n[1], s, skip) === false || answerOf(n[2], s, skip) === false ? false : null
  return null
}
// A test that computes nothing but its tees: of locals, constants and pure operators.
const pureTest = n => !isArr(n) || n[0] === 'local.get' || (n[0] === 'local.tee' ? pureTest(n[2]) : PURE.test(n[0]) && n.every((c, i) => !i || pureTest(c)))

// The writes of a pure test in order, each of a value read through the ones before.
const teesOf = (n, out = []) => {
  if (!isArr(n)) return out
  for (let i = 1; i < n.length; i++) teesOf(n[i], out)
  if (n[0] === 'local.tee') out.push(['local.set', n[1], untee(n[2])])
  return out
}
const untee = n => !isArr(n) ? n : n[0] === 'local.tee' ? ['local.get', n[1]] : n.map((c, i) => i ? untee(c) : c)

const walkAll = (n, from, s) => { for (let i = from; i < n.length; i++) walk(n[i], s) }

function walk(n, s) {
  if (!isArr(n)) return
  const op = n[0]
  if (op === 'local.set' || op === 'local.tee') { evalIn(n, s); return }
  if (op === 'if') {
    let at = 1
    while (isArr(n[at]) && n[at][0] === 'result') at++
    const cond = n[at], yes = n[at + 1], no = n[at + 2]
    partsIn(cond, s)
    // (a part that reads a local the test itself writes says nothing past it)
    const written = localsWritten(cond)
    const answer = typeof n[1] !== 'string' && pureTest(cond) ? answerOf(cond, s, written) : null
    // (a node two parents share answers for both: it goes only if it was reached once)
    s.seen.set(n, s.seen.has(n) ? false : answer === true ? 'then' : answer === false ? 'else' : false)
    if (answer === true) { note(s, cond, true, written); walk(yes, s); return }
    if (answer === false) { note(s, cond, false, written); if (no) walk(no, s); return }
    const a = copy(s)
    note(a, cond, true, written)
    walk(yes, a)
    if (leaves(yes)) note(s, cond, false, written)
    if (no) { const b = copy(s); if (!leaves(yes)) note(b, cond, false, written); walk(no, b); adopt(s, b) }
    if (leaves(yes)) return
    if (no && leaves(no)) { adopt(s, a); return }
    meet(s, a, s)
    return
  }
  if (op === 'loop' || TRY.has(op)) {
    for (const name of localsWritten(n)) killName(s, name)
    const inner = copy(s)
    if (op === 'loop') walkAll(n, 1, inner)
    else for (let i = 1; i < n.length; i++) walk(n[i], copy(s))
    return
  }
  if (op === 'block' && typeof n[1] === 'string' && leavesTo(n, n[1])) {
    const entry = copy(s)
    walkAll(n, 1, s)
    for (const name of localsWritten(n)) killName(entry, name)
    adopt(s, entry)
    return
  }
  walkAll(n, 1, s)
}

/** Take for each `if` a dominating test already settled the arm it takes. */
export function dropSettledTests(fn) {
  const s = { failed: new Map(), held: new Map(), holds: new Map(), seen: new Map() }
  for (let i = 2; i < fn.length; i++) walk(fn[i], s)
  // (the test computes alone: it goes, its tees stay, and the arm taken in a block of the if's type)
  for (const [n, arm] of s.seen) {
    if (!arm) continue
    let at = 1
    while (isArr(n[at]) && n[at][0] === 'result') at++
    const taken = n[arm === 'then' ? at + 1 : at + 2]
    n.splice(0, n.length, 'block', ...n.slice(1, at), ...teesOf(n[at]), ...(taken ? taken.slice(1) : []))
  }
}
