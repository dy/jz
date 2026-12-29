/**
 * A function's last call of itself is the next round of a loop around its body.
 *
 *   f(n) = … return a ⊕ f(m) … return v    →    s = e; loop: … s = s ⊕ a; n = m; again … return s ⊕ v
 *
 * where ⊕ is associative and `e` its identity. A call nothing is joined to (`return f(m)`) is the
 * same with no `s`: emitted a tail call, which keeps one frame but calls. The loop is worth that call
 * alone, so a function it is lost in keeps it (`CALL_LOST`): a power's branch for -Infinity calls the
 * power again, and a loop around the whole cost every other call 1.8% more operators.
 *
 * Over i32 and i64, add, mul, and, or, xor are associative to the bit, whatever the operands. A
 * float sum is not (added from the outermost call inward it rounds elsewhere), so f64.add asks
 * `relaxedFloat`: a sum of integers is exact in either order while it stays under 2^53, which a
 * recursion proves nothing of, a shared subtree being visited any number of times. Its identity is
 * -0, which leaves every operand its bits.
 *
 * What was evaluated before the call is evaluated before the next round, in its order. An operand
 * after it (`f(m) ⊕ b`) was evaluated once the call was back: taken before the round it has to be
 * arithmetic of constants and locals, and of no local the arguments write (every ⊕ commutes).
 * A function with a handler keeps its calls: what the recursion throws, each frame's own catches.
 * So does one whose last call is a statement, its answer nothing: as a loop, two calls that move
 * disks between them ran 1.3 times slower on an M4, the cause not found.
 *
 * @module optimize/recursion-loops
 */
import { findBodyStart, localsWritten } from '../ir.js'
import { liveSeq } from './liveness.js'
import { LISTS, arithmetic, readsOf } from './op-sets.js'
import { irSize } from '../growth.js'

const isArr = (x) => Array.isArray(x)
/** The label of a loop made here, `$__rt`, in the function it was made in or inlined into. */
export const ROUNDS = /__rt\d*$/
// What each ⊕ starts from: its identity.
const START = new Map([['add', 0], ['mul', 1], ['and', -1], ['or', 0], ['xor', 0]])
const joins = (op, relaxed) => typeof op === 'string' && (op === 'f64.add' ? relaxed : (op.startsWith('i32.') || op.startsWith('i64.')) && START.has(op.slice(4)))
const HANDLERS = new Set(['try', 'try_table'])
const LEAVES = new Set(['return', 'return_call', 'br', 'unreachable'])
const valued = (n) => n.some(c => isArr(c) && c[0] === 'result' && c[1] !== 'void')

/** The IR nodes of a body in which one call is lost. */
const CALL_LOST = 200

/** `fn`'s last calls of itself as rounds of a loop; `cfg.relaxedFloat` lets a float sum in. */
export function loopRecursion(fn, cfg) {
  if (!isArr(fn) || fn[0] !== 'func' || typeof fn[1] !== 'string' || fn[1].startsWith('$__')) return
  const self = fn[1], at = findBodyStart(fn), params = [], locals = [], taken = new Set(), relaxed = cfg?.relaxedFloat === true
  let result = null, plain = true
  for (let i = 2; i < at; i++) {
    const d = fn[i]
    if (d[0] === 'result') { if (result || d.length !== 2) plain = false; result = d }
    else if (d[0] === 'param' || d[0] === 'local') { (d[0] === 'param' ? params : locals).push(d); taken.add(d[1]); if (d.length !== 3 || d[2] === 'v128') plain = false }
  }
  const isSelf = (n) => isArr(n) && (n[0] === 'call' || n[0] === 'return_call') && n[1] === self
  const calls = (n) => isArr(n) && (isSelf(n) || n.some(calls))
  if (!plain || !calls(fn)) return

  // Each way out: the statement `stmt` of `list` leaves with the answer `value`, itself or what it returns.
  const outs = []
  const answer = (list, stmt, value) => {
    if (!isArr(value) || LEAVES.has(value[0])) return
    const nest = valued(value) && (value[0] === 'if' || value[0] === 'block' && isArr(value[1]))
    if (!nest) outs.push({ list, stmt, value })
    else for (const l of value[0] === 'if' ? value.filter(c => isArr(c) && (c[0] === 'then' || c[0] === 'else')) : [value]) answer(l, l[l.length - 1], l[l.length - 1])
  }
  const leaves = (list, from) => {
    for (let k = from; k < list.length; k++) {
      const n = list[k]
      if (!isArr(n)) continue
      if (HANDLERS.has(n[0]) || (n[0] === 'return' || n[0] === 'return_call') && !LISTS.has(list[0])) plain = false
      if (n[0] === 'return_call') outs.push({ list, stmt: n, value: n })
      else if (n[0] === 'return') answer(list, n, n[1])
      leaves(n, 1)
    }
  }
  if (result) answer(fn, fn[fn.length - 1], fn[fn.length - 1])
  leaves(fn, at)
  if (!plain) return

  // An answer whose last call is the function's: what is joined to it by `op`, the operands
  // evaluated before the call in their order, then those after.
  const roundOf = (n) => {
    if (isSelf(n)) return { op: null, call: n, joined: [], after: false }
    if (!isArr(n) || n.length !== 3 || !joins(n[0], relaxed)) return null
    const last = roundOf(n[2]), r = last ?? (arithmetic(n[2]) ? roundOf(n[1]) : null)
    if (r === null || r.op !== null && r.op !== n[0]) return null
    if (last) return { op: n[0], call: r.call, joined: [n[1], ...r.joined], after: r.after }
    const wrote = localsWritten(r.call)
    return readsOf(n[2], wrote) ? null : { op: n[0], call: r.call, joined: [...r.joined, n[2]], after: true }
  }
  let op = null
  for (const o of outs) {
    const r = roundOf(o.value)
    // (an argument that writes a parameter another reads: the call stays)
    if (r === null || r.op !== null && op !== null && r.op !== op || params.some(p => localsWritten(r.call).has(p[1]))) continue
    op ??= r.op
    o.round = r
  }
  if (!outs.some(o => o.round) || op === null && irSize(fn.slice(at)) > CALL_LOST) return

  const fresh = (base) => { let s = base; for (let i = 0; taken.has(s); i++) s = base + i; taken.add(s); return s }
  const decls = [], local = (base, type) => { const s = fresh(base); decls.push(['local', s, type]); return s }
  const top = fresh('$__rt'), type = op ? op.slice(0, 3) : null, sum = op ? local('$__ra', type) : null
  const join = (e) => [op, ['local.get', sum], e]
  // A parameter every call passes the same (compile/emit-func.js) is written once, ahead of the loop.
  const fixed = fn.staticParams ?? new Set()
  for (const { list, stmt, value, round } of outs) {
    if (!round) {
      if (op && value === stmt) list[list.indexOf(stmt)] = join(value)
      else if (op) stmt[1] = join(value)
      continue
    }
    // the parameters take the arguments, one a later argument reads once they are all evaluated
    const steps = round.joined.map(e => ['local.set', sum, join(e)]), late = []
    const moves = params.map((p, i) => [p[1], p[2], round.call[2 + i]]).filter(([to, , e]) => !fixed.has(to) && !(e[0] === 'local.get' && e[1] === to))
    moves.forEach(([to, type, e], i) => {
      const read = new Set([to])
      if (!moves.some((m, j) => j > i && readsOf(m[2], read))) { steps.push(['local.set', to, e]); return }
      const held = local('$__rn', type)
      steps.push(['local.set', held, e])
      late.push(['local.set', to, ['local.get', held]])
    })
    list.splice(list.indexOf(stmt), 1, ...steps, ...late, ['br', top])
  }
  let head = at
  while (head < fn.length - 1 && fn[head][0] === 'local.set' && fixed.has(fn[head][1])) head++
  // (a local read before it is written starts each round at zero, as it started each call)
  const body = fn.slice(head), stale = liveSeq(['func', ...body], new Set(), new Map(), new Map())
  const zeros = locals.filter(d => stale.has(d[1])).map(d => ['local.set', d[1], [`${d[2]}.const`, 0]])
  const start = op === 'f64.add' ? '-0' : op ? START.get(op.slice(4)) : 0
  fn.splice(head, fn.length - head, ...(start ? [['local.set', sum, [`${type}.const`, start]]] : []), ['loop', top, ...(result ? [result.slice()] : []), ...zeros, ...body])
  fn.splice(at, 0, ...decls)
}
