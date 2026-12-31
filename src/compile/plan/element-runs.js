/**
 * A run of straight-line statements that reads or stores several elements of one
 * array at indexes held in bindings (a swap's `t = a[i]; a[i] = a[j]; a[j] = t`, a
 * heap's sift step, `a[i] = a[i] + a[j]`) pays at every access for what no index
 * proves: the index as a property key, the forwarding test, the length test, and at
 * a store the arm that grows the array. An index that is a method's parameter or a
 * recursion's has no range to prove, so the accesses are tested once instead: under
 * one guard that each index is an integer inside the array's length, the arm reads
 * and stores the cells in place, and where the guard fails the statements run as
 * written.
 *
 *   t = a[i]; a[i] = a[j]; a[j] = t
 *   →
 *   const a1 = a, n = a1.length
 *   if (i === (i | 0) && i >= 0 && i < n && j === (j | 0) && j >= 0 && j < n) {
 *     let i1 = i | 0, j1 = j | 0
 *     t = a1[i1]; a1[i1] = a1[j1]; a1[j1] = t
 *   } else { t = a[i]; a[i] = a[j]; a[j] = t }
 *
 * The arm's index bindings carry the guard's proof to the summary as a versioned
 * cursor's do (`lo`, `hi`, `bound`: summary/index.js noteHull; the emitter reads the
 * pair inside the length, type/canonical-bounds.js arrIdxInBounds). The proof holds
 * while nothing in the run shrinks the array, binds its name or an index again, or
 * runs code: a run is declarations and assignments of pure expressions alone (no call
 * but `Math`'s, no closure, no control flow), and the canonical loop's own question
 * passes over it (preservesLoopBounds). A store through another name may grow the
 * array, under that name too: growth keeps every index inside, and each access follows
 * the forward. The receiver is a name or a path of names from an object the summary
 * holds present, read once for the arm; an index of -0 is 0 as a key.
 *
 * The run is the statements from the first access of the array to the last, where one
 * of them stores (a read's own tests cost what the guard's do; a store's growth arm, its
 * test of the heap after and the frame's protocol above it are what the guard spares)
 * and the names the run declares are read nowhere after it (each arm is a block). An
 * access a proof already holds inside the length is none of the run's: one a canonical
 * loop bounds, one at a versioned cursor, any of an array whose length never changes.
 * The speed tiers alone: the run is written twice.
 *
 * @module compile/plan/element-runs
 */
import { ctx } from '../../ctx.js'
import { T, ASSIGN_OPS, RELATIONAL_OPS, FLIPPED, TRY, TYPEOF, copyNode, noted, nodeKey, callNode, walkAst } from '../../ast.js'
import { freshId } from '../../ir.js'
import { copyLoop, versionLoops } from './versions.js'
import { K, tagOf, core, isNullable } from '../../summary/kind.js'
import { viewThrough } from '../../summary/query.js'
import { nodeSize } from '../../growth.js'
import { isStartLoop } from '../../function.js'
import { preservesLoopBounds, scanBoundedArrIdx, isUnitIncrement, isUnitDecrement } from '../../type/canonical-bounds.js'
import { invalidateBodies } from '../analyze.js'
import { invalidateProgramFactsCache } from '../program-facts.js'
import { NUMBER_OPERATORS, pureMath } from '../../evaluation-effects.js'

const isArr = Array.isArray
const MAX_RUN_NODES = 160   // the nodes a run copies at most
const MAX_LOOP_NODES = 250   // and a loop
const ARRAY_TOP = 0x1ffffffe   // the count an array holds at most
// The operators of a run's expressions: a Number's, a member's and an element's read (what they may
// run implicitly, the canonical loop's question asks: preservesLoopBounds).
const PURE = new Set([...NUMBER_OPERATORS, '.', '[]'])
const pure = (n) => {
  if (!isArr(n)) return true
  if (n[0] == null || n[0] === 'str') return true
  if (n[0] === '()') {
    if (!pureMath(n[1])) return false
    const a = n[2]
    return a == null || (isArr(a) && a[0] === ',' ? a.slice(1).every(pure) : pure(a))
  }
  if (!PURE.has(n[0])) return false
  if (n[0] === '.') return typeof n[2] === 'string' && pure(n[1])
  for (let i = 1; i < n.length; i++) if (!pure(n[i])) return false
  return true
}
/** A statement a run may hold: a declaration of names, or an assignment to a name, a member or an element, of pure expressions. */
const plain = (s) => {
  if (!isArr(s)) return false
  if (s[0] === 'let' || s[0] === 'const') return s.length > 1 && s.slice(1).every(d => typeof d === 'string' || isArr(d) && d[0] === '=' && typeof d[1] === 'string' && pure(d[2]))
  if (!ASSIGN_OPS.has(s[0]) || !pure(s[2])) return false
  const t = s[1]
  if (typeof t === 'string') return true
  if (!isArr(t)) return false
  return t[0] === '.' ? s[0] === '=' && typeof t[2] === 'string' && pure(t[1]) : t[0] === '[]' && t.length === 3 && pure(t[1]) && pure(t[2])
}
// A name, or a path of names below one: what reading it twice reads the same of.
const path = (e) => typeof e === 'string' || (isArr(e) && e[0] === '.' && typeof e[2] === 'string' && path(e[1]))
const rootOf = (e) => typeof e === 'string' ? e : rootOf(e[1])
const propsOf = (e, out = new Set()) => { if (isArr(e)) { out.add(e[2]); propsOf(e[1], out) } return out }
const copyPath = (e) => typeof e === 'string' ? e : noted(e, ['.', copyPath(e[1]), e[2]])
const and = (terms) => terms.reduce((a, b) => ['&&', a, b])
const mentions = (n, names) => typeof n === 'string' ? names.has(n) : isArr(n) && n[0] !== 'str' && n[0] != null && n.some((c, i) => i > 0 && mentions(c, names))
const declaredBy = (s, out) => { if (isArr(s) && (s[0] === 'let' || s[0] === 'const')) for (let i = 1; i < s.length; i++) { const d = s[i]; out.add(typeof d === 'string' ? d : d[1]) } }
// An index that computes: arithmetic over names and numbers (`a[k - i]`, `a[2 * i + 1]`), which reads the
// same wherever the run reads it while the run writes none of its names. The run names it once ahead of
// its guard, and from there it is an index held in a binding.
const WORDS = new Set(['&', '|', '^', '<<', '>>', '>>>'])
const ARITH = new Set(['+', '-', '*', '%', 'u-', ...WORDS])
const computed = (e) => isArr(e) && ARITH.has(e[0]) && e.length > 1 && e.slice(1).every(c => typeof c === 'string' || isArr(c) && (c[0] == null ? typeof c[1] === 'number' : computed(c)))
const namesOf = (e, out) => { if (typeof e === 'string') out.add(e); else if (isArr(e) && e[0] != null) for (let i = 1; i < e.length; i++) namesOf(e[i], out); return out }
// The names a `for` loop's step writes: its counters.
const stepped = (n, out) => { if (isArr(n) && n[0] != null && n[0] !== 'str' && n[0] !== '=>') { if ((n[0] === '++' || n[0] === '--' || ASSIGN_OPS.has(n[0])) && typeof n[1] === 'string') out.add(n[1]); for (let i = 1; i < n.length; i++) stepped(n[i], out) } return out }
// An index's key: its name, or the text of what it computes.
const indexKey = (e) => typeof e === 'string' ? e : nodeKey(e)
/** The element accesses of a statement: each `x[k]` node with whether the statement stores through it, and reads it for that (`x[k] += e`). */
const accesses = (s, out) => {
  const walk = (n, stored) => {
    if (!isArr(n) || n[0] == null || n[0] === 'str') return
    if (n[0] === '[]' && n.length === 3) out.push({ node: n, stored })
    for (let i = 1, end = n[0] === '.' ? 2 : n.length; i < end; i++) walk(n[i], false)
  }
  if (s[0] === 'let' || s[0] === 'const') { for (let i = 1; i < s.length; i++) if (isArr(s[i])) walk(s[i][2], false) }
  else { if (isArr(s[1])) { if (s[1][0] === '[]') { out.push({ node: s[1], stored: true, read: s[0] !== '=' }); walk(s[1][1], false); walk(s[1][2], false) } else walk(s[1], false) } walk(s[2], false) }
  return out
}

/** The run of `list` starting at or after `from` inside the plain statements `[from, to]`, or null: its bounds, receiver, indexes and access nodes.
 *  `held`: the accesses a proof already holds inside the length, which pay for no guard. `ahead`: the list is a round
 *  of a loop its guard is to stand ahead of, which holds what the indexes read to integers and asks of the whole round
 *  what a run asks of its own statements (`lift`). */
const runIn = (list, from, to, view, held, counted, ahead = false) => {
  const per = []   // per statement: its accesses
  const spans = new Map()   // receiver key → { recv, first, last, count }
  // an access at a name that no loop and no cursor's guard holds inside the length
  // (a computed index made of the counters of the loops around alone is the affine index the counters' own
  // proof holds whole, compile/analyze-scans.js: it stays as written, and the loop stays the one that proof reads)
  const open = (node) => (typeof node[2] === 'string' ? view.indexBoundOf(node[2]) !== node[1] : computed(node[2]) && (ahead || [...namesOf(node[2], new Set())].some(n => !counted(n)))) && path(node[1]) && !held.has(node)
  for (let i = from; i <= to; i++) {
    const acc = accesses(list[i], [])
    per.push(acc)
    // (one element a round stores is a run where the guard stands ahead of a loop, whose rounds share its test)
    for (const { node, stored } of acc) {
      if (!open(node)) continue
      const key = nodeKey(node[1]), sp = spans.get(key), count = ahead && stored ? 2 : 1
      if (sp) { sp.last = i; sp.count += count } else spans.set(key, { recv: node[1], first: i, last: i, count })
    }
  }
  for (const [key, sp] of spans) {
    if (sp.count < 2) continue
    const { recv, first, last } = sp
    const nodes = new Set(), keys = new Map()   // an index's key → the name, or the node it computes
    let stores = 0, size = 0
    for (let i = first; i <= last; i++) {
      size += nodeSize(list[i])
      for (const { node, stored } of per[i - from]) {
        if (!open(node) || nodeKey(node[1]) !== key) continue
        nodes.add(node); keys.set(indexKey(node[2]), node[2])
        if (stored) stores++
      }
    }
    // (a read's own tests cost what the guard's do: the guard pays where it spares a store its growth arm)
    if (size > MAX_RUN_NODES || !stores) continue
    const root = rootOf(recv), props = propsOf(recv), declared = new Set()
    for (let i = first; i <= last; i++) declaredBy(list[i], declared)
    const span = list.slice(first, last + 1)
    // (a member of the path stored in the run is another array at the next access)
    if (props.size && span.some(s => s[0] === '=' && isArr(s[1]) && s[1][0] === '.' && props.has(s[1][2]))) continue
    // each arm is a block: what the run declares is read inside it alone
    if (declared.size && list.slice(last + 1).some(s => mentions(s, declared))) continue
    const number = (k) => { const kind = view.kindOfExpr(k); return !!kind && tagOf(core(kind)) === K.NUMBER && !isNullable(kind) }
    if (!ahead && ![...keys.values()].every(number)) continue
    // (the names the indexes read: a computed index is read once ahead of the run, which binds none of them again)
    const read = new Set()
    for (const k of keys.values()) namesOf(k, read)
    const kind = view.kindOfExpr(recv)
    // (an array of a length that never changes pays a length test alone at each access: worth a guard ahead of a loop)
    if (!kind || tagOf(core(kind)) !== K.ARRAY || !ahead && view.keptLenOf(recv) != null) continue
    // a path is read ahead of the run: every object on it is one the summary holds present
    let present = true
    for (let e = recv; isArr(e); e = e[1]) if (view.mayBeNullishExpr(e[1]) !== false) present = false
    if (!present || !ahead && !preservesLoopBounds([';', ...span], view, [root, ...read])) continue
    return { first, last, recv, keys: [...keys.values()], nodes, array: !isNullable(kind) }
  }
  return null
}

/** The run written under its guard: the `if` that replaces its statements. */
const guarded = (list, run) => {
  const { first, last, recv, keys, nodes } = run
  const at = list[first], fresh = (name, tag) => `${name}${T}${tag}${freshId(ctx)}`
  // (a computed index under a name of its own, declared ahead of the guard: `named` is every index as a name)
  const base = rootOf(recv), ahead = []
  const named = new Map(keys.map(k => { if (typeof k === 'string') return [k, k]; const x = fresh(base, 'rx'); ahead.push(noted(at, ['=', x, copyNode(k)])); return [nodeKey(k), x] }))
  const array = fresh(base, 'ra'), twins = new Map([...named].map(([key, k]) => [key, fresh(k, 'rk')]))
  // An array the summary holds present is read once ahead of the test, and its length; one that may be
  // missing or another kind is asked first, and read in the arm.
  const length = run.array ? fresh(rootOf(recv), 'rn') : null
  const terms = run.array ? [] : [callNode('Array.isArray', copyPath(recv))]
  for (const k of named.values()) terms.push(['===', k, ['|', k, [null, 0]]], ['>=', k, [null, 0]], ['<', k, length ?? ['.', copyPath(recv), 'length']])
  const held = noted(at, ['=', array, copyPath(recv)])
  const decls = run.array ? [] : [held]
  for (const [key, k] of named) { const d = noted(at, ['=', twins.get(key), ['|', k, [null, 0]]]); d.lo = 0; d.hi = ARRAY_TOP; d.bound = array; decls.push(d) }
  const copy = (n) => {
    if (!isArr(n) || n[0] == null || n[0] === 'str') return n
    if (nodes.has(n)) return noted(n, ['[]', array, twins.get(indexKey(n[2]))])
    const c = copyNode(n)
    for (let i = 1; i < (n[0] === '.' ? 2 : n.length); i++) c[i] = copy(n[i])
    return c
  }
  const fast = noted(at, ['{}', noted(at, [';', noted(at, ['let', ...decls]), ...list.slice(first, last + 1).map(copy)])])
  const slow = noted(at, ['{}', noted(at, [';', ...list.slice(first, last + 1)])])
  slow.asWritten = true   // (the emitter's mark for the specializer: a loop's copy leaves where the guard fails)
  const out = noted(at, ['if', and(terms), fast, slow])
  out.elementRun = true
  const names = ahead.length ? [noted(at, ['const', ...ahead])] : []
  return run.array ? [...names, noted(at, ['const', held, noted(at, ['=', length, ['.', array, 'length']])]), out] : [...names, out]
}

// A run in a counted loop over plain statements, whose indexes are sums of the loop's counters and of names
// the body leaves alone (`a[i]`, `a[k - i]`, a literal multiple of either): each index moves one way as the
// rounds go, so it is inside the length on every round where it is at the first and at the last. The guard
// stands once ahead of the loop, the array and its length read once, and the arm's loop holds the run's
// cells in place with no growth arm in it, so nothing in it can move the array (the forwarding test and the
// length leave the loop, optimize/licm.js). Where the guard fails, an index past the end among the reasons,
// the loop runs as written, its runs under their own guards a round.
//
//   for (let i = 0; i < h; i++) { const t = a[i]; a[i] = a[k - i]; a[k - i] = t }
//   →
//   const a1 = a, n = a1.length
//   if (k === (k | 0) && h === (h | 0) && 0 >= 0 && h - 1 < n && k - 0 < n && k - (h - 1) >= 0 …) {
//     let k1 = k | 0, h1 = h | 0
//     for (let i = 0; i < h1; i++) { let i2 = i | 0, j2 = (k1 - i) | 0; const t = a1[i2]; a1[i2] = a1[j2]; a1[j2] = t }
//   } else for (…) { … }
//
// The loop's counters are the names stepped by one a round, up or down, in its head or by the last statements of
// its body, and its test holds one of them to an end (`i < B`, `i >= 0`) or two that meet apart (`i < j`, `i++,
// j--`: the same swap, the way a reversal is most often written). Their values at the last round are the guard's.
// One declared outside the loop enters at what it holds there, a word of the arm's own handed back after it.
const literal = (e) => isArr(e) && e[0] == null && Number.isInteger(e[1]) && Math.abs(e[1]) <= 0x7fffffff
// (linear in each name: sums and differences of names and integers, a product by a literal small
// enough that every partial sum of words is an exact Number)
const factor = (e) => literal(e) && Math.abs(e[1]) <= 0x100000
const linear = (e) => typeof e === 'string' || literal(e) || isArr(e) && (
  (e[0] === '+' || e[0] === '-') && e.length === 3 && linear(e[1]) && linear(e[2]) ||
  e[0] === '*' && e.length === 3 && (factor(e[1]) && linear(e[2]) || linear(e[1]) && factor(e[2])))
// A name's multiple in a linear index: how far the index moves as the name steps.
const slope = (e, i) => e === i ? 1 : typeof e === 'string' || literal(e) ? 0
  : e[0] === '+' ? slope(e[1], i) + slope(e[2], i) : e[0] === '-' ? slope(e[1], i) - slope(e[2], i)
  : literal(e[1]) ? e[1][1] * slope(e[2], i) : slope(e[1], i) * e[2][1]
const subst = (e, map) => typeof e === 'string' ? map.get(e) ?? e : isArr(e) && e[0] != null ? e.map((c, i) => i ? subst(c, map) : c) : e
/** How far `s` moves a name, where it moves one by one: 1, -1, or 0. */
const unit = (s) => !isArr(s) || typeof s[1] !== 'string' ? 0 : isUnitIncrement(s, s[1]) ? 1 : isUnitDecrement(s, s[1]) ? -1 : 0
/** The counters of a loop of `steps`, or null: `way`, how each steps a round (1, -1, or 0 for a name its head
 *  only declares); `first` and `last`, what each holds at the first round and at the last (past the first where no
 *  round runs), of integers and names from outside the loop; `outer`, those declared outside, each its own first
 *  value; `apart`, the two its test keeps apart, the lesser first. A last value may be half a round on, which
 *  leaves an index of one step a round where it was. */
const countersOf = (init, test, steps) => {
  if (init != null && (!isArr(init) || init[0] !== 'let') || !isArr(test) || !RELATIONAL_OPS.has(test[0])) return null
  const first = new Map(), way = new Map(), outer = []
  for (let k = 1; init != null && k < init.length; k++) { const d = init[k]; if (!isArr(d) || d[0] !== '=' || typeof d[1] !== 'string') return null; first.set(d[1], d[2]); way.set(d[1], 0) }
  for (const s of steps) {
    const by = unit(s), n = s[1]
    if (!by || way.get(n)) return null
    if (!way.has(n)) { first.set(n, n); outer.push(n) }
    way.set(n, by)
  }
  // (an end: a name, an integer, or what computes of such, `h >> 1`, read in the guard and where the loop starts)
  const outside = (e) => typeof e === 'string' ? !way.has(e) : literal(e) || computed(e) && ![...namesOf(e, new Set())].some(n => way.has(n))
  for (const [n, e] of first) if (e !== n && !outside(e)) return null
  // the counter the test holds below its end, or above it, and that end's own value
  let [op, x, y] = test
  if (!way.get(x)) { [x, y] = [y, x]; op = FLIPPED.get(op) }
  if (!way.get(x) || way.get(x) > 0 !== (op[0] === '<')) return null
  const strict = op.length === 1, ahead = way.get(x), less = (e, by) => by === 0 ? e : [by < 0 ? '+' : '-', e, [null, Math.abs(by)]]
  const last = new Map(), meets = typeof y === 'string' && way.get(y) === -ahead
  // the rounds after the first: a name's value at the last is its first moved by them
  let after = null
  if (meets) after = ['*', less(ahead > 0 ? ['-', first.get(y), first.get(x)] : ['-', first.get(x), first.get(y)], strict ? 1 : 0), [null, 0.5]]
  else {
    const end = typeof y === 'string' && way.get(y) === 0 ? first.get(y) : y
    if (!outside(end)) return null
    last.set(x, less(end, strict ? ahead : 0))
  }
  for (const [n, w] of way) if (!last.has(n)) {
    if (w === 0) { last.set(n, first.get(n)); continue }
    after ??= ahead > 0 ? ['-', last.get(x), first.get(x)] : ['-', first.get(x), last.get(x)]
    last.set(n, [w > 0 ? '+' : '-', first.get(n), after])
  }
  return { first, last, way, outer, apart: meets ? ahead > 0 ? [x, y] : [y, x] : null }
}
/** The guard ahead of `loop` and the copy it holds for (a provider of the plan's one driver of loop versions,
 *  plan/versions.js), or null. */
const lift = (loop, at) => {
  const [, init, test, step, body] = loop[0] === 'while' ? ['while', null, loop[1], null, loop[2]] : loop
  const view = loop[0] === 'while' || loop.length === 5 ? ctx.summary?.at(at.func.sig) : null
  if (!view) return null
  const block = isArr(body) && body[0] === '{}' ? body[1] : body, written_ = isArr(block) && block[0] === ';' ? block.slice(1) : [block]
  const steps = step == null ? [] : isArr(step) && step[0] === ',' ? step.slice(1) : [step]
  while (unit(written_[written_.length - 1])) steps.push(written_.pop())
  if (!written_.length || !written_.every(plain)) return null
  const counters = countersOf(init, test, steps)
  if (!counters) return null
  const { first, last, way, outer, apart } = counters
  const memo = at.memo ??= { held: null, tried: null }
  // (a counter from outside steps in a word of the arm's own, handed back at the loop's end: a local no closure
  // names, and no handler a throw in the loop would reach)
  if (outer.some(n => !at.locals.has(n) || at.captured.has(n)) || outer.length && (memo.tried ??= triedLoops(at.body)).has(loop)) return null
  if (memo.held === null) scanBoundedArrIdx(at.body, null, null, memo.held = new Set(), view)
  // An index held in a name the round declares once (`const j = k - i`) is what the name computes: the
  // accesses are read at the sum itself, over the counter and the names the body leaves alone.
  const consts = new Map()
  for (const st of written_) if (st[0] === 'const') for (let d = 1; d < st.length; d++) if (isArr(st[d])) consts.set(st[d][1], st[d][2])
  const computes = (e, depth = 0) => typeof e === 'string' ? consts.has(e) && depth < 4 ? computes(consts.get(e), depth + 1) : e
    : isArr(e) && e[0] != null ? e.map((c, j) => j ? computes(c, depth) : c) : e
  const atSums = (n) => {
    if (!isArr(n) || n[0] == null || n[0] === 'str') return n
    const c = copyNode(n)
    for (let j = 1; j < (n[0] === '.' ? 2 : n.length); j++) c[j] = atSums(n[j])
    if (n[0] === '[]' && n.length === 3 && typeof n[2] === 'string' && consts.has(n[2]) && linear(computes(n[2]))) c[2] = computes(n[2])
    return c
  }
  const stmts = consts.size ? written_.map(atSums) : written_
  const list = [';', ...stmts]
  const run = runIn(list, 1, stmts.length, view, memo.held, null, true)
  if (!run || !run.array) return null
  // what the body writes: no index reads it, nor do the loop's ends
  const written = new Set()
  for (const st of stmts) { declaredBy(st, written); if (ASSIGN_OPS.has(st[0]) && typeof st[1] === 'string') written.add(st[1]) }
  const stable = new Set(), keys = run.keys
  // (what the loop as written names of its own the guard reads by its value: the ends are names from outside)
  for (const e of [...first.values(), ...last.values(), ...keys]) for (const n of namesOf(e, new Set())) { if (written.has(n)) return null; if (!way.has(n) || outer.includes(n)) stable.add(n) }
  if (!keys.every(linear) || [...way.keys()].some(n => written.has(n))) return null
  // (rounds between constants over an array whose length is told: each access has its range, inside the length or out
  // of it. Such a loop of the module's own statements is one the length is told by: `a = []; for (…) a[i] = v`)
  if ((isStartLoop(at.func.name) || (view.keptLenOf(run.recv) ?? view.steadyLenOf(run.recv)) != null) && [...stable].every(n => ctx.scope.constInts?.has(n))) return null
  // (the round runs no code of its own where what the indexes read are Numbers, as the guard holds them)
  const numeric = (e) => typeof e === 'string' ? stable.has(e) || way.has(e) : literal(e) || isArr(e) && ARITH.has(e[0]) && e.every((c, j) => j === 0 || numeric(c))
  if (!preservesLoopBounds(list, viewThrough(view, e => e, numeric), [rootOf(run.recv), ...stable, ...way.keys()])) return null
  const { recv, nodes } = run
  const fresh = (name, tag) => `${name}${T}${tag}${freshId(ctx)}`, base = rootOf(recv)
  const array = fresh(base, 'ra'), length = fresh(base, 'rn')
  // the names the guard holds to int32s, under words of the arm
  const words = new Map([...stable].map(n => [n, fresh(n, 'rw')]))
  // (of a number or nothing, `k = a[0]` of an array that may be empty, `k | 0` runs no code and equals neither
  // nothing nor a fraction; of any other kind it is asked behind the name's own)
  const number = (n) => { const kind = view.kindOfExpr(n); return !!kind && tagOf(core(kind)) === K.NUMBER }
  const terms = [...stable].flatMap(n => [...(number(n) ? [] : [['===', ['typeof', n], [null, TYPEOF.number]]]), ['===', n, ['|', n, [null, 0]]]])
  // (an index that rises as the rounds go is least at the first and most at the last; one that falls, the reverse.
  // Of two counters that meet, both indexes of the run, the one below is under the other, and the other over it.)
  const both = apart?.every(n => keys.includes(n))
  for (const k of keys) {
    let moves = 0
    for (const [n, w] of way) moves += w * slope(k, n)
    const up = moves >= 0, at = (values) => copyNode(subst(k, values))
    if (!(both && k === apart[1])) terms.push(['>=', at(up ? first : last), [null, 0]])
    if (!(both && k === apart[0])) terms.push(['<', at(up ? last : first), length])
  }
  const twins = new Map(keys.map(k => [indexKey(k), fresh(typeof k === 'string' ? k : base, 'rk')]))
  const cells = keys.map(k => { const d = noted(loop, ['=', twins.get(indexKey(k)), ['|', subst(k, words), [null, 0]]]); d.lo = 0; d.hi = ARRAY_TOP; d.bound = array; return d })
  const copy = (n) => {
    if (!isArr(n) || n[0] == null || n[0] === 'str') return n
    if (nodes.has(n)) return noted(n, ['[]', array, twins.get(indexKey(n[2]))])
    const c = copyNode(n)
    for (let j = 1; j < (n[0] === '.' ? 2 : n.length); j++) c[j] = copy(n[j])
    return c
  }
  const moved = stmts.map(copy)
  // (a counter the round reads as a value, or the loop hands back, starts at its word: a start of -0, the one
  // integer no word is, is the loop's as written)
  for (const [n, e] of first) if (!literal(e) && !(isArr(e) && WORDS.has(e[0])) && (outer.includes(n) || moved.some(s => mentions(s, new Set([n])))))
    terms.push(['||', ['!==', copyNode(e), [null, 0]], ['>', ['/', [null, 1], copyNode(e)], [null, 0]]])
  const starts = init == null ? null : noted(init, ['let', ...init.slice(1).map(d => noted(d, ['=', d[1], subst(d[2], words)]))])
  const round = noted(loop, ['{}', noted(loop, [';', noted(loop, ['let', ...cells]), ...moved])])
  const inner = copyLoop(noted(loop, ['for', starts, noted(test, [test[0], subst(test[1], words), subst(test[2], words)]), steps.length > 1 ? noted(step ?? loop, [',', ...steps]) : steps[0], round]),
    'rl', at.inner, new Map(outer.map(n => [n, words.get(n)])))
  // (its cells are held, and the loop as written, the other arm whole, takes no guard of its own a round, which would
  // fail where this one did, and a third copy of the body is what a large function has no room for)
  inner.elementRun = loop.elementRun = true
  const entry = words.size ? [noted(loop, ['let', ...[...words].map(([n, w]) => noted(loop, ['=', w, ['|', n, [null, 0]]]))])] : []
  return {
    before: [noted(loop, ['const', noted(loop, ['=', array, copyPath(recv)]), noted(loop, ['=', length, ['.', array, 'length']])])],
    arms: [[and(terms), [...entry, inner, ...outer.map(n => noted(loop, ['=', n, words.get(n)]))]]],
  }
}
/** The loops of `body` a `try` holds. */
const triedLoops = (body) => {
  const loops = new Set()
  let depth = 0
  walkAst(body, { enter: n => { if (TRY.has(n[0])) depth++; else if (depth && n[0] === 'for') loops.add(n) }, exit: n => { if (TRY.has(n[0])) depth-- } })
  return loops
}

/** Whether some statement list of the program holds two accesses of one array at names in one stretch of plain statements: the summary is taken again only then. */
export function elementRunCandidates() {
  if (ctx.transform.optimize?.elementRuns === false) return false
  let found = false
  const lists = (node, loop = false) => {
    if (found || !isArr(node) || node[0] == null || node[0] === 'str') return
    // (a loop's body of one statement is a stretch of one)
    const from = node[0] === ';' ? 1 : node[0] === 'for' && node.length === 5 ? 4 : 0
    let seen = null
    loop = node[0] === 'for' || node[0] === 'while' || loop && (node[0] === '{}' || node[0] === ';')
    for (let i = from; from && i < node.length && !found; i++) {
      const s = from === 4 && isArr(node[i]) && node[i][0] === '{}' ? node[i][1] : node[i]
      if (!plain(s)) { seen = null; continue }
      for (const { node: n, stored, read } of accesses(s, [])) {
        if (!(typeof n[2] === 'string' || computed(n[2])) || !path(n[1])) continue
        const key = nodeKey(n[1])
        if (read || stored && loop || (seen ??= new Set()).has(key)) found = true; else seen.add(key)
      }
    }
    for (let i = 1; i < node.length; i++) lists(node[i], loop)
  }
  for (const f of ctx.funcs.list) if (!f.raw && f.body != null) lists(f.body)
  return found
}

/** Write every run of element accesses under its guard, a counted loop's ahead of the loop; whether any was. */
export function guardElementRuns() {
  if (ctx.transform.optimize?.elementRuns === false) return false
  let changed = versionLoops(lift, MAX_LOOP_NODES)
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue
    const view = ctx.summary?.at(func.sig)
    if (!view) continue
    let made = 0, held = null
    const steps = []   // the counters of each `for` loop around the list being read
    const counted = (name) => steps.some(s => s.has(name))
    const lists = (node) => {
      if (!isArr(node) || node[0] == null || node[0] === 'str' || node[0] === '=>' || node.elementRun || node.cold) return
      const loop = node[0] === 'for' && node.length === 5
      if (loop) steps.push(stepped(node[3], new Set()))
      if (node[0] === ';') {
        for (let i = 1; i < node.length; i++) {
          if (!plain(node[i])) continue
          let to = i
          while (to + 1 < node.length && plain(node[to + 1])) to++
          // (the accesses a canonical loop holds inside the length: found once, where a function has a stretch to ask of)
          if (held === null) { held = new Set(); scanBoundedArrIdx(func.body, null, null, held, view) }
          const run = to > i || accesses(node[i], []).length > 1 ? runIn(node, i, to, view, held, counted) : null
          if (!run) { i = to; continue }
          const put = guarded(node, run)
          node.splice(run.first, run.last - run.first + 1, ...put)
          made++
          i = run.first + put.length - 1   // the statements after the run, in turn
        }
      }
      for (let i = 1; i < node.length; i++) lists(node[i])
      if (loop) steps.pop()
    }
    lists(func.body)
    if (!made) continue
    invalidateProgramFactsCache(func.body)
    invalidateBodies([func.body])
    changed = true
  }
  return changed
}
