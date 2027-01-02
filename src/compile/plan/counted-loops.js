/**
 * Counted loops in canonical form.
 *
 * Every later reading of a loop (extent tests, the lane recognizers) takes
 * addresses affine in ONE counter that starts at a literal. A strided kernel
 * walks a cursor beside its counter and starts its main loop at a remainder:
 *
 *   ix = offset                              c = ix | 0
 *   for (i = m; i < N; i += 4) {             for (k = 0; k < T; k++) {
 *     s += x[ix] * y[ix] + …          →        s += x[c + 4 * k] * y[c + 4 * k] + …
 *     ix += 4                                }
 *   }                                        ix = c + 4 * T
 *
 * Three rewrites, each exact:
 *
 *   - `unitWalks`: a walk to an end tested by equality (`while (x !== e)`, a
 *     `for`'s head, or a first statement leaving a `while (true)`), its cursor
 *     stepped by one unit one way at most once a round, runs under `x < e`
 *     (`x > e` stepping down) where the cursor and the end are integers: the
 *     counted form every later pass reads.
 *
 *   - `guardConstants`: inside `if (p === 1 && q === 1) { … }` a name the arm
 *     never writes is the literal it was tested against, so `ix += p` steps by
 *     one. A hand-versioned kernel states its unit stride this way.
 *
 *   - `canonicalizeCountedLoops`: a cursor written once per trip, by a
 *     constant step at the top of the body, holds `c + K·k` in trip `k`. Its
 *     reads become that expression and its step leaves the loop; it lands on
 *     `c + K·T` after T trips. A counter starting at a computed value is the
 *     trip number scaled and shifted the same way. A test of the counter
 *     plus an offset against a length (`i + k < n`, a lag or a tap) is the
 *     counter against the length less the offset (`offsetTest`).
 *
 * A cursor is read as an element index only; the entry and final update must
 * both fit signed int32 without losing negative zero. A computed start is an integer by test:
 * the rewrite runs under `v === floor(v)` with the original loop as the other
 * arm. The trip count is the closed form, corrected by comparison so that a
 * fractional bound counts as the loop itself would.
 *
 * @module compile/plan/counted-loops
 */

import { ctx } from '../../ctx.js'
import { T, MUTATE_OPS, COMPARE_OPS, RELATIONAL_OPS, FLIPPED, TRY, numberGuard, hasOwnContinue, some, walkAst, stmtList, cloneNode, noted, extractParams, collectParamName, collectParamNames, nodeEqual, callNode, alwaysLeaves } from '../../ast.js'
import { frameNode, frameRoots } from '../../function.js'
import { closureCensus } from '../loop-model.js'
import { freshId } from '../../ir.js'
import { includeModule } from '../../autoload.js'
import { cloneWithSubst } from '../../type.js'
import { optimizing, nodeSize, landing } from './common.js'
import { copyLoop, versionLoops } from './versions.js'
import { SOURCE_FULL, kernelLoop } from '../../growth.js'
import { bindingNumbers } from '../../type/interval-proof.js'
import { K, NUMBER, core, tagOf } from '../../summary/kind.js'
import { NUMBER_ARITH, opsBut } from '../../evaluation-effects.js'

const lit = (v) => [null, v]
const MAX_WALK = 800   // a walk copied for each way its step points: as large as a loop the copies take
const isInt = (n) => Array.isArray(n) && n[0] == null && typeof n[1] === 'number' && Number.isInteger(n[1]) && Math.abs(n[1]) <= 0x7fffffff
/** The integer `n` is: a literal, or a module constant by name (`var M = 5`). Null otherwise. */
const intOf = (n) => isInt(n) ? n[1] : typeof n === 'string' && ctx.scope.constInts?.has(n) ? ctx.scope.constInts.get(n) : null
const fresh = (tag) => `${T}${tag}${freshId(ctx)}`
const add = (a, k) => k === 0 ? a : ['+', a, lit(k)]
const scale = (k, e) => k === 1 ? e : ['*', lit(k), e]

/** `name` is written somewhere in `node`. */
const writes = (node, name) => some(node, n => MUTATE_OPS.has(n[0]) && n[1] === name)
/** `name` occurs in `node`, property names aside. */
const mentions = (node, name) => {
  if (typeof node === 'string') return node === name
  if (!Array.isArray(node) || node[0] == null || node[0] === 'str') return false
  if (node[0] === '.') return mentions(node[1], name)
  for (let i = 1; i < node.length; i++) if (mentions(node[i], name)) return true
  return false
}
/** Arithmetic over proved Numbers, or built-in lengths that last: no coercion calls. A name is a Number by the
 *  summary's kind, or where `held(name)` says so (a binding a sweep after the summary made, and holds to integers).
 *  A text's length lasts, and a typed array's but in a program that resizes buffers: its view follows its buffer. */
const PURE_OPS = opsBut(NUMBER_ARITH, ['**'])
const pure = (n, view, held) => {
  if (typeof n === 'string') return view.kindOfExpr(n) === NUMBER || !!held?.(n)
  if (typeof n === 'number') return true
  if (!Array.isArray(n)) return false
  if (n[0] == null) return typeof n[1] === 'number'
  if (n[0] === '.' && n[2] === 'length' && typeof n[1] === 'string') {
    const tag = tagOf(core(view.kindOfExpr(n[1])))
    return tag === K.STRING || tag === K.TYPED && !ctx.features.resizable
  }
  if (!PURE_OPS.has(n[0])) return false
  for (let i = 1; i < n.length; i++) if (!pure(n[i], view, held)) return false
  return true
}
const namesOf = (n, out = new Set()) => {
  if (typeof n === 'string') out.add(n)
  else if (Array.isArray(n) && n[0] != null) for (let i = 1; i < n.length; i++) namesOf(n[i], out)
  return out
}

// ── constants an equality guards ────────────────────────────────────────────

/** The `name === literal` conjuncts of a test, zero aside (`-0 === 0`). */
const guarded = (test, out = new Map()) => {
  if (!Array.isArray(test)) return out
  if (test[0] === '&&') { guarded(test[1], out); guarded(test[2], out); return out }
  if (test[0] !== '===' || test.length !== 3) return out
  const [, a, b] = test
  const take = (name, v) => { if (typeof name === 'string' && isInt(v) && v[1] !== 0 && !ctx.scope.globals.has(name)) out.set(name, v[1]) }
  take(a, b); take(b, a)
  return out
}
const substitute = (node, consts) => {
  if (typeof node === 'string') return consts.has(node) ? lit(consts.get(node)) : node
  if (!Array.isArray(node) || node[0] == null || node[0] === 'str') return node
  if (node[0] === '.') {
    const recv = substitute(node[1], consts)
    return recv === node[1] ? node : [node[0], recv, ...node.slice(2)]
  }
  let out = null
  for (let i = 1; i < node.length; i++) {
    const next = substitute(node[i], consts)
    if (next !== node[i]) { if (!out) out = node.slice(); out[i] = next }
  }
  return out || node
}

export const guardConstants = () => {
  if (!optimizing()) return false
  let changed = false
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue
    let moved = null
    walkAst(func.body, { enter: (node) => {
      if (node[0] === '=>') return false
      if (node[0] !== 'if' || node[2] == null) return
      const consts = guarded(node[1])
      if (!consts.size) return
      // a name the arm writes, or a closure may write, keeps its reads: a closure of the
      // arm, or one of the frame that assigns it, which a call in the arm may run
      moved ??= closureCensus(frameNode(func)).assigned
      for (const name of consts.keys()) if (writes(node[2], name) || moved.has(name) || some(node[2], n => n[0] === '=>' && mentions(n, name))) consts.delete(name)
      if (!consts.size) return
      const arm = substitute(node[2], consts)
      if (arm !== node[2]) { node[2] = arm; changed = true }
    } })
  }
  return changed
}

// ── walks to an end tested by equality ──────────────────────────────────────

/** A step of `x` by a name, `x += d` (sign 1) or `x -= d` (sign -1, a Number's
 *  every spelling of it, src/normalize.js): { by: d, sign }, else null. */
const nameStep = (n, x) => {
  const v = Array.isArray(n) && n[1] === x && (n[0] === '+=' || n[0] === '-=') ? n[2] : null
  return typeof v === 'string' && v !== x && intOf(v) == null ? { by: v, sign: n[0] === '-=' ? -1 : 1 } : null
}
/** The way every write of `x` in `body` steps it by one unit: `{ by: 1 | -1, sign: 1 }`
 *  for literal steps (`x++`, `x -= 1`), `{ by: d, sign }` for steps by one name the
 *  same way, null for any other write or a mix. */
const unitSteps = (body, x) => {
  let way = null, ok = true
  walkAst(body, { enter: (n) => {
    if (!ok || !MUTATE_OPS.has(n[0]) || n[1] !== x) return
    const k = stepOf(n, x)
    const w = k === 1 || k === -1 ? { by: k, sign: 1 } : nameStep(n, x)
    if (w == null || way != null && (way.by !== w.by || way.sign !== w.sign)) ok = false
    else way = w
  } })
  return ok ? way : null
}

/** `x !== e` (or `!=`, either way round) for a cursor `x` the body steps by units: { x, e, by, sign, at },
 *  `at` the side of the test `x` stands on. */
const walkTest = (test, body) => {
  if (!Array.isArray(test) || (test[0] !== '!==' && test[0] !== '!=') || test.length !== 3) return null
  for (const at of [1, 2]) {
    const x = test[at], e = test[3 - at]
    if (typeof x !== 'string' || x === e || mentions(e, x)) continue
    const s = unitSteps(body, x)
    if (s) return { x, e, by: s.by, sign: s.sign, at }
  }
  return null
}

const NONE = -Infinity
// (a statement whose `break` is its own; a `continue` in a switch is the loop's)
const AROUND = new Set(['for', 'while', 'do', 'for-in', 'for-of']), NESTS = new Set([...AROUND, 'switch'])
/**
 * The most steps of `x` a round of a loop takes through `n`, `at` the steps before it: [on a path that
 * falls through `n`, on one that leaves the round there (`continue`, `break`, `return`, `throw`)], NONE
 * where no path does. Null where a step of `x` may run more than once (in a nested loop), and, `late`,
 * where a `break` of the loop may follow a step in its round. A walk under `x !== e` passes no integer
 * where every round steps it at most once: two steps a round jump over the end (`x++; x++` from `e - 1`),
 * and the loop as written runs on past it.
 */
const roundSteps = (n, x, at, late) => {
  if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return [at, NONE]
  const op = n[0]
  if (op === ';' || op === '{}') {
    let f = at, o = NONE
    for (let i = 1; i < n.length && f !== NONE; i++) { const r = roundSteps(n[i], x, f, late); if (!r) return null; o = Math.max(o, r[1]); f = r[0] }
    return [f, o]
  }
  if (op === 'if') {
    const c = roundSteps(n[1], x, at, late), a = c && roundSteps(n[2], x, c[0], late), b = c && (n[3] == null ? [c[0], NONE] : roundSteps(n[3], x, c[0], late))
    return a && b ? [Math.max(a[0], b[0]), Math.max(a[1], b[1])] : null
  }
  if (op === 'break') return late && at > 0 ? null : [NONE, at]
  if (op === 'continue') return [NONE, at]
  if (op === 'return' || op === 'throw') { const r = roundSteps(n[1], x, at, late); return r && [NONE, r[0]] }
  if (NESTS.has(op) || TRY.has(op)) return writes(n, x) || late && at > 0 && TRY.has(op) && some(n, m => m[0] === 'break') ? null : [at, at]
  // (an expression or a declaration: each write of `x` in it a step, unitSteps)
  let k = 0
  walkAst(n, { enter: (m) => { if (MUTATE_OPS.has(m[0]) && m[1] === x) k++ } })
  return [at + k, NONE]
}
const isTrue = (n) => Array.isArray(n) && (n[0] === 'bool' ? typeof n[1] === 'number' && !!n[1] : n.length === 2 && n[0] == null && !!n[1])
/** A loop that runs until a first statement leaves it on an equality (`while (true) { if (x === e) L;
 *  B }`, `for (;;)` alike), `L` leaving the loop: its last statement a `break`, a `return` or a `throw`,
 *  and no other jump of the loop's in it. { test: `x !== e`, rest: B }, else null. */
const leadingExit = (node) => {
  const free = node[0] === 'while' ? isTrue(node[1]) : node[0] === 'for' && node[1] == null && node[3] == null && (node[2] == null || isTrue(node[2]))
  if (!free) return null
  const list = stmtList(node[node[0] === 'for' ? 4 : 2]), s = list[0]
  if (!Array.isArray(s) || s[0] !== 'if' || s.length !== 3 || !Array.isArray(s[1]) || (s[1][0] !== '===' && s[1][0] !== '==') || s[1].length !== 3) return null
  const leave = stmtList(s[2]), last = leave[leave.length - 1]
  if (!Array.isArray(last) || !(last[0] === 'break' && last.length === 1 || last[0] === 'return' || last[0] === 'throw')) return null
  const jumps = (n) => Array.isArray(n) && n[0] !== '=>' && !NESTS.has(n[0]) && (n[0] === 'break' || n[0] === 'continue' || n.some((c, i) => i > 0 && jumps(c)))
  if (leave.slice(0, -1).some(jumps)) return null
  return { test: ['!' + s[1][0].slice(1), s[1][1], s[1][2]], rest: [';', ...list.slice(1)] }
}
/** What a leading exit `L` does past the loop it left: `L` but a `break` that ends it, null where that is nothing. */
const pastLoop = (leave) => {
  const list = stmtList(leave), last = list[list.length - 1]
  if (!(Array.isArray(last) && last[0] === 'break')) return leave
  return list.length > 1 ? ['{}', [';', ...list.slice(0, -1)]] : null
}

/**
 * A walk to an end it tests by equality (`while (x !== xEnd)`), each write of
 * its cursor a step of one unit the same way (`x += dx` or `x -= dx`, `dx` one or
 * minus one, or `x++`), at most one a round, passes every integer between its start and the end: where both
 * are integers and the cursor starts at or before the end the way it steps, it
 * stops where `x < xEnd` (`x > xEnd` stepping down) first fails, since no step
 * crosses an integer (past 2^53 a step lands on the next Number, or stays).
 * The loop runs under that test in a copy for each way the step can point,
 * the step a literal there, and as written for the rest: a fraction, NaN, a
 * value of another kind, a cursor past its end the way it steps (which may
 * never stop). The integral copies below then read the copies' counters: a
 * scan a cellular automaton runs left and right on alternate rows keeps its
 * cursor, and the index of every cell, in words.
 *
 * A `for` is the same walk (`for (let i = 0; i !== n; i++)`), its entry the value its head declares the
 * counter from (an integer literal, or a name the loop does not write), its step the head's or the body's.
 * So is a loop that runs until its first statement leaves it on the equality (`while (true) { if (r ===
 * n) return s; …; r++ }`, a permutation's carry), where no `break` of it follows a step in a round: the
 * copy runs under `r < n` and does what the exit did past the loop, where `r === n` (a `break` before the
 * step leaves the round with `r` short of `n`, the loop as written with no exit run).
 */
function unitWalk(node, at) {
  const exit = leadingExit(node), loop = node[0] === 'for' && node.length === 5 && !exit
  if (!exit && !loop && (node[0] !== 'while' || node.length !== 3)) return null
  const test = exit ? exit.test : node[loop ? 2 : 1], body = exit ? exit.rest : node[loop ? 4 : 2]
  const init = loop ? node[1] : null, update = loop ? node[3] : null
  const w = walkTest(test, update == null ? body : [';', body, update])
  if (!w) return null
  const { x, e, by, sign } = w
  const stable = (n) => typeof n === 'string' && at.locals.has(n) && !at.captured.has(n) && !ctx.funcs.names.has(n)
  // the counter's value where the walk begins: a `for`'s declaration of it, else the name
  const decl = init == null ? null : Array.isArray(init) && init[0] === 'let' && init.length === 2 && Array.isArray(init[1]) && init[1][0] === '=' && init[1][1] === x ? init[1][2] : undefined
  if (decl === undefined) return null
  const entry = decl ?? x
  if (!stable(x) || !(isInt(e) || stable(e) && !writes(node, e))) return null
  if (decl != null && !(isInt(decl) || stable(decl) && decl !== e && !writes(node, decl))) return null
  if (typeof by === 'string' && (!stable(by) || by === e || writes(node, by))) return null
  // (a jump to a label outside leaves the copy)
  if (some(node, n => (n[0] === 'break' || n[0] === 'continue') && typeof n[1] === 'string')) return null
  // (a cursor read as a key, or through a name that is: the copy's words pay there)
  if (!some(body, n => n[0] === '[]' && n.length === 3)) return null
  // at most one step a round: the head's alone, or the body's on every path
  if (update != null && writes(update, x)) { if (writes(body, x)) return null }
  else { const r = roundSteps(body, x, 0, !!exit); if (!r || Math.max(r[0], r[1]) > 1) return null }
  const ways = typeof by === 'string' ? [1, -1] : [by]
  // under the test the cursor and the end are integers, Numbers by the first conjuncts
  const ints = isInt(entry) ? [] : [numberGuard(entry), ['===', entry, callNode('math.floor', entry)]]
  if (!isInt(e)) ints.push(numberGuard(e), ['===', e, callNode('math.floor', e)])
  includeModule('math')
  const copy = (k) => {
    // the copy's own declarations, fresh; the step a literal, written downward as a subtraction
    const out = copyLoop(node, 'uw', at.inner)
    // (a step by the name, `x += dx` or `x = x - dx`, is the unit step, `++x` or `--x`, in the
    // one loop form (src/normalize.js): the value it leaves the same; a literal step stays as written)
    const cx = loop ? out[2][w.at] : x
    const step = (n) => {
      if (!Array.isArray(n) || n[0] === '=>') return n
      if (typeof by === 'string' && MUTATE_OPS.has(n[0]) && n[1] === cx) return noted(n, [k > 0 ? '++' : '--', cx])
      for (let i = 1; i < n.length; i++) n[i] = step(n[i])
      return n
    }
    const head = [k > 0 ? '<' : '>', cx, cloneNode(e)]
    if (loop) return [['for', out[1], head, step(out[3]), step(out[4])]]
    if (!exit) return [['while', head, step(out[2])]]
    // (the exit past the loop, where the walk reached its end: a `break` before the step left it short)
    const list = stmtList(out[node[0] === 'for' ? 4 : 2]), past = pastLoop(list[0][2])
    return [['while', head, step([';', ...list.slice(1)])], ...(past ? [['if', ['===', x, cloneNode(e)], past]] : [])]
  }
  // (the name's value `v`, the cursor's way `v · sign`)
  return { arms: ways.map(v => {
    const k = v * sign
    const conj = [...(typeof by === 'string' ? [['===', by, lit(v)]] : []), ...ints.map(cloneNode), [k > 0 ? '<=' : '>=', cloneNode(entry), cloneNode(e)]]
    return [conj.reduce((l, r) => ['&&', l, r]), copy(k)]
  }) }
}

export const unitWalks = () => !!ctx.transform.optimize?.countedLoops && versionLoops(unitWalk, MAX_WALK)

// ── counted loops ───────────────────────────────────────────────────────────

/** `++i`, `--i`, `i += s`, `i -= s` with s an integer constant: the signed step, else 0. */
const stepOf = (step, name) => {
  if (!Array.isArray(step) || step[1] !== name) return 0
  if (step[0] === '++') return 1
  if (step[0] === '--') return -1
  if (step[0] === '+=' || step[0] === '-=') { const k = intOf(step[2]); return k == null ? 0 : step[0] === '+=' ? k : -k }
  return 0
}
/** The name a cursor steps by, where the step is no constant: `c += sx`. */
const strideOf = (step) => Array.isArray(step) && step[0] === '+=' && typeof step[1] === 'string' && typeof step[2] === 'string' && intOf(step[2]) == null ? step[2] : null

/** Every read of `name` in `node` is an element index, behind constant offsets at most. */
const indexOnly = (node, name) => {
  let ok = true
  const affine = (n) => typeof n === 'string' || isInt(n) || (Array.isArray(n) && (n[0] === '+' || n[0] === '-') && n.length === 3 && affine(n[1]) && intOf(n[2]) != null)
  const visit = (n) => {
    if (!ok) return
    if (typeof n === 'string') { if (n === name) ok = false; return }
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return
    if (n[0] === '[]' && n.length === 3 && mentions(n[2], name)) {
      if (!affine(n[2])) { ok = false; return }
      visit(n[1])
      return
    }
    if (n[0] === '.') { visit(n[1]); return }
    for (let i = 1; i < n.length; i++) visit(n[i])
  }
  visit(node)
  return ok
}

// `e` as `inv + coef·q + off`: `inv` the terms free of `q` (an expression, or
// null), `coef` and `off` integers. Null when `e` is not affine in `q`.
const affineIn = (e, q) => {
  if (e === q) return { inv: null, coef: 1, off: 0 }
  if (intOf(e) != null) return { inv: null, coef: 0, off: intOf(e) }
  if (typeof e === 'string') return { inv: e, coef: 0, off: 0 }
  if (!Array.isArray(e)) return null
  const free = () => mentions(e, q) ? null : { inv: e, coef: 0, off: 0 }
  if ((e[0] === '+' || e[0] === '-') && e.length === 3) {
    const a = affineIn(e[1], q), b = affineIn(e[2], q)
    if (!a || !b) return null
    const sign = e[0] === '+' ? 1 : -1
    const inv = b.inv == null ? a.inv : a.inv == null ? (sign > 0 ? b.inv : ['u-', b.inv]) : [e[0], a.inv, b.inv]
    return { inv, coef: a.coef + sign * b.coef, off: a.off + sign * b.off }
  }
  if (e[0] === '*' && e.length === 3 && (intOf(e[1]) != null || intOf(e[2]) != null)) {
    const first = intOf(e[1]) != null
    const x = intOf(first ? e[1] : e[2]), a = affineIn(first ? e[2] : e[1], q)
    if (!a) return null
    return { inv: a.inv == null ? null : scale(x, a.inv), coef: x * a.coef, off: x * a.off }
  }
  return free()
}
let sums = false   // set per run: whether a reduction may be rolled
const isIndexOf = (n, q) => Array.isArray(n) && n[0] === '[]' && n.length === 3 && mentions(n[2], q)

/**
 * An unrolled body rolled back: M copies of one group of statements, copy j
 * reading the elements j past copy 0 (or one reduction over M such terms), in
 * a loop that advances every index by M a trip. The copies run in element
 * order, so the unit loop over M·T elements runs the same operations in the
 * same order; a reduction adds its terms one by one where the source added
 * their sum, a reordering of the sum, made only where a float sum may be
 * reordered (`sums`, canonicalizeCountedLoops).
 * Returns { M, stmts } over the counter `q`, or null.
 */
function reroll(stmts, k, q) {
  let M = 0, ok = true
  const scan = (n, inIndex) => {
    if (!ok) return
    if (typeof n === 'string') { if (n === k && !inIndex) ok = false; return }
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return
    if (isIndexOf(n, k)) {
      const a = affineIn(n[2], k)
      if (!a || a.coef < 2 || (M && a.coef !== M)) { ok = false; return }
      M = a.coef
      scan(n[1], false)
      return
    }
    if (n[0] === '.') { scan(n[1], inIndex); return }
    for (let j = 1; j < n.length; j++) scan(n[j], inIndex)
  }
  for (const st of stmts) scan(st, false)
  if (!ok || M < 2) return null
  // a statement with each index named by what it is affine in, copy `j` brought back to copy 0
  const norm = (n, j) => {
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return n
    if (isIndexOf(n, k)) { const a = affineIn(n[2], k); return ['[]', norm(n[1], j), ['#', a.inv, a.coef, a.off - j]] }
    return n.map((c, at) => at ? norm(c, j) : c)
  }
  const same = (a, j, b) => nodeEqual(norm(a, j), norm(b, 0))
  const rolled = (n) => {
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return n
    if (isIndexOf(n, k)) { const a = affineIn(n[2], k); return noted(n, ['[]', rolled(n[1]), ['+', a.inv == null ? lit(a.off) : add(a.inv, a.off), q]]) }
    return noted(n, n.map((c, at) => at ? rolled(c) : c))
  }
  if (stmts.length % M === 0 && stmts.length >= M) {
    const g = stmts.length / M
    let copies = true
    for (let j = 1; j < M && copies; j++) for (let r = 0; r < g && copies; r++) if (!same(stmts[j * g + r], j, stmts[r])) copies = false
    if (copies) return { M, stmts: stmts.slice(0, g).map(rolled) }
  }
  if (sums && stmts.length === 1 && Array.isArray(stmts[0]) && stmts[0][0] === '+=' && typeof stmts[0][1] === 'string') {
    const terms = []
    const flat = (e) => { if (Array.isArray(e) && e[0] === '+' && e.length === 3) { flat(e[1]); terms.push(e[2]) } else terms.push(e) }
    flat(stmts[0][2])
    if (terms.length === M && !terms.some(t => mentions(t, stmts[0][1])) && terms.every((t, j) => same(t, j, terms[0])))
      return { M, stmts: [noted(stmts[0], ['+=', stmts[0][1], rolled(terms[0])])] }
  }
  return null
}

function canonicalize(node, parent, idx, live, captured, view) {
  const [, init, test, step, body] = node
  if (!Array.isArray(init) || init[0] !== 'let' || init.length !== 2 || !Array.isArray(init[1]) || init[1][0] !== '=' || typeof init[1][1] !== 'string') return false
  const i = init[1][1], start = init[1][2]
  if (!Array.isArray(test) || (test[0] !== '<' && test[0] !== '<=') || test[1] !== i) return false
  const bound = test[2], incl = test[0] === '<='
  const s = stepOf(step, i)
  if (s <= 0 || !pure(bound, view) || !pure(start, view) || mentions(bound, i) || captured.has(i)) return false
  for (const name of namesOf(bound)) if (captured.has(name) || ctx.scope.globals.has(name) && !ctx.scope.constInts?.has(name)) return false
  if (some(body, n => n[0] === '=>' || n[0] === 'break' || n[0] === 'continue' || n[0] === ':' || n[0] === 'label')) return false
  if (writes(body, i)) return false
  for (const name of namesOf(bound)) if (writes(body, name)) return false

  // cursors: one constant step, a statement of the body, no other write
  const stmts = stmtList(body) ?? [body]
  const cursors = []
  for (let at = 0; at < stmts.length; at++) {
    const st = stmts[at], name = Array.isArray(st) && MUTATE_OPS.has(st[0]) && typeof st[1] === 'string' ? st[1] : null
    if (name == null || name === i || ctx.scope.globals.has(name) || captured.has(name)) continue
    const K = stepOf(st, name)
    if (!K) continue
    let count = 0
    walkAst(body, { enter: n => { if (MUTATE_OPS.has(n[0]) && n[1] === name) count++ } })
    if (count !== 1 || mentions(bound, name)) continue
    const rest = stmts.filter((_, j) => j !== at)
    if (!rest.every(r => indexOnly(r, name))) continue
    cursors.push({ name, K, at })
  }
  if (cursors.length === stmts.length) return false   // nothing but steps
  const reads = [i, ...cursors.map(c => c.name)]
  if (!some(body, n => n[0] === '[]' && n.length === 3 && reads.some(r => mentions(n[2], r)))) return false
  const startAt = intOf(start)
  if (Object.is(startAt, -0)) return false
  const computed = startAt == null

  // The body over the trip number `k`: the counter is `a + s·k`, a cursor `c + K·k`.
  const k = fresh('clk'), a = fresh('cla')
  const entries = new Map(cursors.map(c => [c.name, { ...c, entry: fresh('clc') }]))
  const overTrips = (n, at) => {
    if (typeof n === 'string') {
      if (n === i) return computed ? ['+', a, scale(s, k)] : add(scale(s, k), startAt)
      const c = entries.get(n)
      if (!c) return n
      return add(['+', c.entry, scale(c.K, k)], at > c.at ? c.K : 0)
    }
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return n
    if (n[0] === '.') return noted(n, [n[0], overTrips(n[1], at), ...n.slice(2)])
    return noted(n, [n[0], ...n.slice(1).map(c => overTrips(c, at))])
  }
  const kept = []
  stmts.forEach((st, at) => { if (!entries.has(st[1]) || entries.get(st[1]).at !== at) kept.push(overTrips(st, at)) })

  const q = fresh('clq')
  const roll = s > 1 || cursors.some(c => Math.abs(c.K) > 1) ? reroll(kept, k, q) : null
  // A loop of unit steps without secondary cursors already has canonical
  // addresses, a start that is a value the integral copy's to test (plan/integral-loops.js).
  // Float cursors need this guarded rewrite before lane matching.
  // (a tally, `k++` that no index of the loop reads, is no such cursor)
  if (!roll && (!computed || s === 1) && !cursors.some(c => stmts.some((st, at) => at !== c.at && mentions(st, c.name)))) return false
  const own = false

  includeModule('math')
  const MAX = 0x7fffffff
  const pre = [], post = []
  const v = computed ? fresh('cls') : null
  if (computed) pre.push(['const', ['=', v, start]])
  const from = computed ? v : lit(startAt)

  // Trips: the closed form, then one comparison each way, so a bound between
  // two counter values counts as the loop's own test does.
  const needTrips = !own || cursors.some(c => live(c.name))
  const trips = needTrips ? fresh('clt') : null
  if (needTrips) {
    const span = ['-', cloneNode(bound), cloneNode(from)]
    const at = (n) => ['+', cloneNode(from), scale(s, n)]
    const cmp = incl ? '<=' : '<'
    pre.push(['let', ['=', trips, incl
      ? ['+', callNode('math.floor', s === 1 ? span : ['/', span, lit(s)]), lit(1)]
      : callNode('math.ceil', s === 1 ? span : ['/', span, lit(s)])]])
    pre.push(['if', [cmp, at(trips), cloneNode(bound)], ['=', trips, ['+', trips, lit(1)]]])
    pre.push(['if', ['&&', ['>', trips, lit(0)], ['!', [cmp, at(['-', trips, lit(1)]), cloneNode(bound)]]], ['=', trips, ['-', trips, lit(1)]]])
    pre.push(['if', ['!', ['>', trips, lit(0)]], ['=', trips, lit(0)]])
  }
  const setup = cursors.map(c => ['const', ['=', entries.get(c.name).entry, ['|', c.name, lit(0)]]])
  // (the landing runs under the guard, where the trips are a count within a word: written `trips | 0`,
  // an integer of integers to a pass reading the cursor's writes, as an enclosing loop's copy does)
  const asWritten = ['for', ['let', ['=', i, from]], test, step, body]
  for (const c of cursors) if (live(c.name)) post.push(landing(['=', c.name, ['+', entries.get(c.name).entry, scale(c.K, ['|', trips, lit(0)])]], asWritten))

  let out
  if (own) {
    // `k` is `(i − start) / s`: every coefficient of it is a multiple of s
    const back = (n) => {
      if (n === k) return null
      if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return n
      if (n[0] === '*' && n.length === 3 && isInt(n[1]) && n[2] === k) return add(scale(n[1][1] / s, i), -(n[1][1] / s) * startAt)
      return noted(n, n.map((c, at) => at ? (c === k ? (s === 1 ? add(i, -startAt) : ['/', add(i, -startAt), lit(s)]) : back(c)) : c))
    }
    const ownBody = kept.map(back)
    out = [...pre, ...setup, ['for', init, test, step, ['{}', [';', ...ownBody]]], ...post]
  } else {
    const M = roll ? roll.M : 1
    const counter = roll ? q : k
    const run = roll ? roll.stmts : kept
    const count = fresh('cln')
    // under the test the start is an integer and the trips fit a counter
    const tests = [['<=', trips, lit(Math.floor(MAX / M))], ['<=', cloneNode(bound), lit(MAX)]]
    if (computed) tests.unshift(['===', v, callNode('math.floor', v)], ['<=', callNode('math.abs', v), lit(MAX)],
      ['||', ['!==', v, lit(0)], ['>', ['/', lit(1), v], lit(0)]])
    // Index use does not make the stored cursor an int32. Preserve fractional,
    // unsigned and signed-zero entries, and every update through the landing.
    for (const c of cursors) {
      const end = ['+', c.name, scale(c.K, trips)]
      tests.push(numberGuard(c.name), ['===', c.name, ['|', c.name, lit(0)]],
        ['||', ['!==', c.name, lit(0)], ['>', ['/', lit(1), c.name], lit(0)]],
        ['>=', end, lit(-2147483648)], ['<=', cloneNode(end), lit(MAX)])
    }
    const guard = tests.reduce((l, r) => ['&&', l, r])
    const fast = [
      ...(computed ? [['const', ['=', a, ['|', v, lit(0)]]]] : []),
      ['const', ['=', count, ['|', scale(M, trips), lit(0)]]],
      ...setup,
      ['for', ['let', ['=', counter, lit(0)]], ['<', counter, count], ['++', counter], ['{}', [';', ...run]]],
      ...post,
    ]
    out = [...pre, ['if', guard, ['{}', [';', ...fast]], ['{}', [';', asWritten]]]]
  }
  parent[idx] = out.length === 1 ? out[0] : ['{}', [';', ...out]]
  return true
}

/** The integers `e` lies among whatever it reads, as their least and greatest, or null where it may be none: an
 *  integer literal, a name the function's bindings hold within integer ends (`numberOf`: type/interval-proof.js
 *  bindingNumbers), a typed array's or a string's length, a word operation (a mask's and a shift's by their
 *  constant), and their sums, differences and products. */
const WORD_OPS = new Set(['&', '|', '^', '<<', '>>', '~'])
export const hullOf = (e, numberOf, view) => {
  if (typeof e === 'string') { const v = numberOf(e); return v && v.int && Number.isFinite(v.lo) && Number.isFinite(v.hi) ? [v.lo, v.hi] : null }
  if (!Array.isArray(e)) return null
  if (e[0] == null) return Number.isInteger(e[1]) ? [e[1], e[1]] : null
  if (e[0] === '.' && e[2] === 'length') return pure(e, view) ? [0, 0x7fffffff] : null
  // (an unsigned shift by k leaves 32 - k bits, a signed one the word's top k bits its sign; a mask of no sign
  // bit, its bits)
  const by = e.length === 3 && (e[0] === '>>>' || e[0] === '>>') ? intOf(e[2]) : null, k = by == null ? 0 : by & 31
  if (e[0] === '>>>' && e.length === 3) return [0, 2 ** (32 - k) - 1]
  if (e[0] === '>>' && e.length === 3) return [-(2 ** (31 - k)), 2 ** (31 - k) - 1]
  const mask = e[0] === '&' && e.length === 3 ? intOf(e[1]) ?? intOf(e[2]) : null
  if (mask != null && mask >= 0) return [0, mask]
  if (WORD_OPS.has(e[0])) return [-0x80000000, 0x7fffffff]
  if ((e[0] !== '+' && e[0] !== '-' && e[0] !== '*') || e.length !== 3) return null
  const l = hullOf(e[1], numberOf, view), r = l && hullOf(e[2], numberOf, view)
  if (!r) return null
  if (e[0] === '+') return [l[0] + r[0], l[1] + r[1]]
  if (e[0] === '-') return [l[0] - r[1], l[1] - r[0]]
  const p = [l[0] * r[0], l[0] * r[1], l[1] * r[0], l[1] * r[1]]
  return [Math.min(...p), Math.max(...p)]
}

/** A step of a name down by one, as a value: `i--` (the name, true) or `--i` (the name, false). */
const stepDown = (n) => {
  const post = Array.isArray(n) && n[0] === 'postfix' && n.length === 2, dec = post ? n[1] : n
  return Array.isArray(dec) && dec[0] === '--' && dec.length === 2 && typeof dec[1] === 'string' ? [dec[1], post] : null
}
/**
 * The test of a loop that counts down, read over integers: `{ i, B, rel, met, stepped }`, the loop going round
 * while `i rel B`, the counter read as its step left it.
 *
 * The counter above a bound, `i > B` or `i >= B` (the bound on either side); or the test steps it down by one
 * itself, compared or read for truth (`i-- > B`, `--i >= B`, `i--`: `stepped`). A postfix step's test read the
 * counter one above where the step left it: `i-- > B` holds exactly where `i >= B` holds after, `i-- >= B` where
 * `i >= B - 1` does (the bound returned is that one). A test of inequality (`i--` is `i-- !== 0`) is met from
 * above alone (`met`): it is the test returned only where the counter's first step leaves it at B or above.
 */
const downTest = (test) => {
  let op = '!==', a = test, B = lit(0)
  if (Array.isArray(test) && test.length === 3 && (RELATIONAL_OPS.has(test[0]) || test[0] === '!==' || test[0] === '!=')) {
    op = test[0]; a = test[1]; B = test[2]
    // (a step on the right of its test; a counter alone there src/normalize.js has turned round)
    if (stepDown(B)) { a = test[2]; B = test[1]; op = FLIPPED.get(op) }
  }
  const s = stepDown(a)
  if (!s) return typeof a === 'string' && (op === '>' || op === '>=') ? { i: a, B, rel: op, met: false, stepped: false } : null
  const post = s[1], k = intOf(B)
  if (op === '>') return { i: s[0], B, rel: post ? '>=' : '>', met: false, stepped: true }
  if (op === '>=') return { i: s[0], B: !post ? B : k != null ? lit(k - 1) : ['-', B, lit(1)], rel: '>=', met: false, stepped: true }
  if (op === '!==' || op === '!=') return { i: s[0], B, rel: post ? '>=' : '>', met: true, stepped: true }
  return null
}

/** `e`, an integer by its hull, is no minus zero: a literal that is none, a binding that holds none, a length, a word
 *  operation's result, a sum or a difference with a literal that is not zero. (A product may be one: `0 * -1`.) */
const noMinusZero = (e, numberOf) => typeof e === 'string' ? !!numberOf(e)?.nz
  : !Array.isArray(e) ? false
  : e[0] == null ? !Object.is(e[1], -0)
  : e[0] === '.' ? e[2] === 'length'
  : WORD_OPS.has(e[0]) || e[0] === '>>>' ? true
  : (e[0] === '+' || e[0] === '-') && e.length === 3 && (!!intOf(e[2]) || e[0] === '+' && !!intOf(e[1]))

/**
 * A counter that counts down toward a bound, `for (let i = n - 1; i >= k; i--)`, `let i = n; while (i-- > 0)`: its
 * start and its bound words by test. Counting up from a computed start the counter is the trip number scaled and
 * shifted (canonicalize). Counting down, every reader takes the loop as written once its counter is an integer no
 * step takes below the words, and what keeps it a Number is its start (a parameter may hold a fraction, and a word
 * less one lies one below the words), a bound that is one (`i >= k` of a fraction is `i >= ceil(k)`), or a bound at
 * the words' floor, which the last step passes. So the loop runs from `v | 0` to `B | 0` where the start `v` is an
 * int32 and no minus zero and the bound an int32 its last step stays within, and as written where they are not. A
 * test that steps the counter itself is written out there as the `for` it is over integers (downTest; src/normalize.js
 * does so where the start is an integer by its form and the bound a constant). Not where the start and the bound
 * lie among such words whatever they read (`a.length - 1` to a literal) and the step is a statement: the counter is
 * a word as written.
 *
 * A start that is an integer whatever it reads, its top a word, lies below the words only where the loop runs no
 * pass (`(n | 0) - 1` from the floor; an integral copy's `n$ - 1`): the loop's own first test holds it at the bound
 * or above it, a word. Such a loop takes no copy and no guard: it runs under that test, and where it fails nothing
 * runs. Not under a test of inequality, which a start below its constant passes.
 */
const WORD_MIN = -0x80000000, WORD_MAX = 0x7fffffff
function wordStart(node, parent, idx, live, captured, view, numberOf) {
  const loop = node[0] === 'for', init = loop ? node[1] : null, step = loop ? node[3] : null, body = node[loop ? 4 : 2]
  // the loop's own counter, or one it found declared (`let i = n; for (; i >= 0; --i)`, as a countdown in a
  // `while`'s test is written out, src/normalize.js; `while (i >= 0) { …; i-- }`): its value as the loop begins
  // is the start
  const own = Array.isArray(init) && init[0] === 'let' && init.length === 2 && Array.isArray(init[1]) && init[1][0] === '=' && typeof init[1][1] === 'string'
  // (a loop under its label stays the label's statement: a `continue` of the label names a loop)
  if (!own && init != null || parent[0] === 'label') return false
  const t = downTest(node[loop ? 2 : 1])
  if (!t) return false
  const { i, B, rel, stepped } = t, start = own ? init[1][2] : i
  if (own ? init[1][1] !== i : ctx.scope.globals.has(i)) return false
  // every write of the counter a step down by a constant: the test's own, the `for`'s step, or statements of a
  // `while`'s body
  let falls = stepped || step != null && stepOf(step, i) < 0 ? 1 : 0, other = step != null && (stepped || !falls)
  walkAst(body, { enter: n => { if (MUTATE_OPS.has(n[0]) && n[1] === i) { if (!stepped && !loop && stepOf(n, i) < 0) falls++; else other = true } } })
  if (!falls || other || captured.has(i)) return false
  if (some(body, n => n[0] === '=>')) return false
  // (the counter an element's index: what an integer counter buys)
  if (!some(body, n => n[0] === '[]' && n.length === 3 && mentions(n[2], i))) return false
  // the least the counter is left at, as an offset from the bound: its last step passes a bound it may reach
  const K = intOf(B), under = rel === '>=' ? -1 : 0
  // (a bound that is a literal and no int32, `i >= 0.5`: a copy's test of it never holds, and the loop as written
  // keeps what its own ranges prove)
  if (K == null && Array.isArray(B) && B[0] == null) return false
  // the first value the counter holds in a round: the start, a step below it where the test steps
  const first = (e) => stepped ? ['-', e, lit(1)] : e
  const hull = hullOf(first(start), numberOf, view), wordly = hull != null && hull[0] >= WORD_MIN && hull[1] <= WORD_MAX
  const bHull = K != null ? [K, K] : hullOf(B, numberOf, view), bWord = bHull != null && bHull[0] >= WORD_MIN && bHull[1] <= WORD_MAX
  // (a bound the counter stops at is passed by no step)
  const above = under === 0 || bWord && bHull[0] + under >= WORD_MIN
  // (a `while` whose one step ends its body, no `continue` in it, is the `for` of that step: the form a counter's
  // readers take it by; one whose test steps is the `for` of that step whatever its body)
  const ends = (list, x) => !loop && !stepped && list?.length > 1 && stepOf(list[list.length - 1], x) < 0 && !some(body, n => n[0] === 'continue')
  if (wordly && bWord && above && !stepped) {
    // words as written: the loop is its own copy, a `while` in the `for`'s form
    const list = stmtList(body)
    if (!ends(list, i)) return false
    parent[idx] = noted(node, ['for', null, node[1], list[list.length - 1], ['{}', [';', ...list.slice(0, -1)]]])
    return true
  }
  // the bound: a constant, or what the loop leaves alone (a local no closure names and nothing in the loop writes)
  const still = (n) => typeof n === 'string' ? n !== i && (ctx.scope.constInts?.has(n) || !ctx.scope.globals.has(n) && !captured.has(n) && !writes(node, n))
    : !Array.isArray(n) || n[0] == null || (n[0] === '.' ? still(n[1]) : n.every((x, j) => j === 0 || still(x)))
  // (an integral copy's words are named after the summary was taken: Numbers by the integers their bindings hold)
  const held = (name) => !!numberOf(name)?.int
  if (!pure(start, view, held) || K == null && !(pure(B, view, held) && still(B))) return false
  // (the loop's own first test for the guard: an integer start no minus zero, a bound that needs no test)
  const entered = !wordly && hull != null && hull[1] <= WORD_MAX && !t.met && above && (K != null || bWord && typeof B === 'string') && (stepped || noMinusZero(start, numberOf))
  const ahead = [], tests = []
  // (a start the loop computes is computed once, for both arms)
  const s = own ? fresh('cls') : i
  if (own) { ahead.push(['const', ['=', s, start]]); node[1] = noted(init, ['let', ['=', i, s]]) }
  const v = stepped ? fresh('clv') : s
  if (stepped) ahead.push(['const', ['=', v, first(s)]])
  // (a step below a Number is no minus zero)
  if (!wordly && !entered) {
    includeModule('math')
    tests.push(['===', v, callNode('math.floor', v)], ['<=', callNode('math.abs', v), lit(WORD_MAX)], ...(stepped ? [] : [['||', ['!==', v, lit(0)], ['>', ['/', lit(1), v], lit(0)]]]))
  }
  // the bound as a word: itself where it is one by name or by value, its `| 0` where that is what it holds
  const kb = K != null || bWord && typeof B === 'string' ? B : fresh('clb')
  if (kb !== B) { ahead.push(['const', ['=', kb, ['|', B, lit(0)]]]); if (!bWord) tests.push(['===', kb, B]) }
  if (!above) tests.push(['>', kb, lit(WORD_MIN - under - 1)])
  if (t.met) tests.push(['>=', v, kb])
  // (the copy's counter under a name of its own: a name has one representation, and the loop as written keeps its
  // Number; a counter declared outside the loop takes the copy's where anything reads it after)
  const word = fresh(i), copy = cloneWithSubst(node, new Map(), new Map([[i, word]])), test = [rel, word, kb]
  const stmts = loop || stepped ? null : stmtList(copy[2]), tail = ends(stmts, word)
  const fast = stepped ? ['for', null, test, ['--', word], copy[loop ? 4 : 2]] : tail ? ['for', null, test, stmts[stmts.length - 1], ['{}', [';', ...stmts.slice(0, -1)]]] : copy
  if (fast === copy) copy[loop ? 2 : 1] = test
  // (a counter read after its loop is declared ahead of it, as the loop as written declares one: a `for`'s own
  // counter read past the `for` is a Number to the emitter, and its loop in no lanes)
  const lands = !own && live(i), heads = fast[0] === 'for' && !lands
  const a = wordly || entered ? v : fresh('cla')
  if (heads) fast[1] = ['let', ['=', word, a]]
  const run = [...(a === v ? [] : [['const', ['=', a, ['|', v, lit(0)]]]]), ...(heads ? [] : [['let', ['=', word, a]]]), fast, ...(lands ? [landing(['=', i, word], node)] : [])]
  // (under its own first test the loop that fails it has run: a test that steps has stepped once)
  const arms = entered ? ['if', [rel, v, kb], ['{}', [';', ...run]], ...(stepped && lands ? [['{}', [';', ['=', i, v]]]] : [])]
    : tests.length ? ['if', tests.reduce((l, r) => ['&&', l, r]), ['{}', [';', ...run]], ['{}', [';', node]]] : ['{}', [';', ...run]]
  parent[idx] = ahead.length ? ['{}', [';', ...ahead, arms]] : arms
  return true
}

/**
 * A cursor stepped by a name (`ix += strideX`) walks its array one element at a
 * time when the name is 1, the stride nearly every caller passes: the loop is
 * versioned on it, `if (sx === 1 && sy === 1) L[1] else L`, and the unit copy
 * reads like any other. Not where the same test, on an arm that leaves,
 * already stands ahead of the loop: there it cannot hold.
 */
function versionUnitStride(node, parent, idx, captured) {
  const body = node[4]
  if (some(body, n => n[0] === '=>')) return false
  const names = new Set()
  const stmts = stmtList(body) ?? [body]
  for (let at = 0; at < stmts.length; at++) {
    const st = stmts[at], name = strideOf(st)
    if (name == null) continue
    if (ctx.scope.globals.has(name) || ctx.scope.globals.has(st[1]) || captured.has(name) || captured.has(st[1]) || writes(node, name)) return false
    // a cursor indexes an array; an accumulator stepped by a parameter (`acc = acc + p`) is none
    if (!stmts.some((r, j) => j !== at && some(r, n => n[0] === '[]' && n.length === 3 && mentions(n[2], st[1])))) continue
    if (!stmts.every((r, j) => j === at || indexOnly(r, st[1]))) continue
    names.add(name)
  }
  if (!names.size) return false
  const key = [...names].sort().join()
  if (Array.isArray(parent) && parent[0] === ';') for (let j = 1; j < idx; j++) {
    const st = parent[j]
    if (Array.isArray(st) && st[0] === 'if' && [...guarded(st[1]).entries()].filter(([, v]) => v === 1).map(([n]) => n).sort().join() === key && alwaysLeaves(st[2])) return false
  }
  const consts = new Map([...names].map(n => [n, 1]))
  const unit = substitute(cloneNode(node), consts)
  const test = [...names].map(n => ['===', n, lit(1)]).reduce((l, r) => ['&&', l, r])
  parent[idx] = ['if', test, ['{}', [';', unit]], ['{}', [';', node]]]
  return true
}

// ── one form for a loop that steps a name ───────────────────────────────────

const STEPS = new Set(['++', '--', '+=', '-='])
const isNum = (n) => Array.isArray(n) && n[0] == null && typeof n[1] === 'number'
/** The name the statement `s` steps, or null. */
const stepped = (s) => Array.isArray(s) && STEPS.has(s[0]) && typeof s[1] === 'string' ? s[1] : null
/** Whether a comparison of the test `t` has `name` for a side. */
const compares = (t, name) => some(t, n => n.length === 3 && COMPARE_OPS.has(n[0]) && (n[1] === name || n[2] === name))
/** The steps a round ends with, of names the test reads: by a number, or, as its very last, by a value where the test
 *  compares the name. A step by a number moves past another's. */
const lastSteps = (test, stmts) => {
  const out = []
  let passed = false
  for (let k = stmts.length - 1; k > 0 && stepped(stmts[k]) != null; k--) {
    const s = stmts[k], byNumber = s.length === 2 || isNum(s[2])
    if ((byNumber ? mentions(test, s[1]) : !passed && compares(test, s[1])) && !out.some(o => o[1] === s[1])) out.unshift(s)
    else if (byNumber) passed = true
    else break
  }
  return out
}
/** What an init of assignments alone gives, in its order: `i = 0, j = n`. Null for another. */
const givenBy = (init) => {
  const list = Array.isArray(init) && init[0] === ',' ? init.slice(1) : [init]
  return list.every((d, k) => Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' && !list.some((e, j) => j < k && e[1] === d[1])) ? list : null
}

const declares = (s) => Array.isArray(s) && (s[0] === 'let' || s[0] === 'const')
/** The last statement ahead of `list[at]` that gives `name` a value and does not read it there: its place, the
 *  declarator or assignment, and whether one after it writes the name. Null where the list gives none. */
const givenAhead = (list, at, name) => {
  let written = false
  for (let k = at - 1; k > 0; k--) {
    const s = list[k], decl = declares(s)
    for (let j = decl ? s.length - 1 : 0; j >= (decl ? 1 : 0); j--) {
      const d = decl ? s[j] : s
      if (decl && d === name || Array.isArray(d) && d[0] === '=' && d[1] === name && !mentions(d[2], name)) return { k, j, d, written, moves: false }
      if (writes(d, name)) written = true
    }
  }
  return null
}
/** Something of `root` beside the nodes `but` assigns `name`. */
const assignedBeside = (root, but, name) => {
  let found = false
  walkAst(root, { enter: n => {
    if (found || but.includes(n)) return false
    if (n[0] === '=' && n[1] === name) found = true
  } })
  return found
}

/**
 * A loop that steps a name takes one of two forms, the ones every later reading knows. Where nothing reads the name
 * past the loop, no closure holds it and a statement of the loop's own list gave it its value, the loop is a `for` that
 * declares the counter; else it is a `while` over the outer name, its steps the round's last:
 *
 *   let i = 0; while (i < n) { B; i++ }   →   for (let i = 0; i < n; i++) B      i read nowhere past the loop
 *   for (; i < n; i++) B                  →   while (i < n) { B; i++ }           i read past it
 *
 * The value goes into the loop's head where only values that go there too stand ahead of the loop, or where it is a
 * number nothing between reads. The name goes with it where nothing else assigns it; else, and where the value stays,
 * the head declares a name of its own, given the number or the outer name, and the outer one stands declared. A `continue` passes a `while`'s last steps
 * by and not a `for`'s, so a loop with one keeps the form it has; a name its loop may start from an earlier run's value
 * is read past the loop, by that run. A loop whose test compares a name it steps by a value (`i += 2 * d`) is a
 * `while` wherever the name is read: what bounds such a name is a test of it each round (integral-loops.js, the box).
 */
function settleCounters(node, parent, idx, root, captured, local) {
  const isFor = node[0] === 'for', test = node[isFor ? 2 : 1], body = node[isFor ? 4 : 2], init = isFor ? node[1] : null
  const given = init == null || declares(init) ? [] : givenBy(init)
  if (test == null || given == null || init?.[0] === 'const') return false
  const passedBy = () => hasOwnContinue(body) || parent[0] === 'label' && some(body, n => n[0] === 'continue' && typeof n[1] === 'string')
  const stmts = body == null ? [] : stmtList(body) ?? [body]
  const steps = !isFor ? passedBy() ? [] : lastSteps(test, stmts) : node[3] == null ? [] : Array.isArray(node[3]) && node[3][0] === ',' ? node[3].slice(1) : [node[3]]
  const byValue = steps.some(s => s?.length > 2 && !isNum(s[2]) && intOf(s[2]) == null && stepped(s) != null && compares(test, s[1]))
  if (byValue && (!isFor || passedBy() || declares(init) && init.slice(1).some(d => captured.has(typeof d === 'string' ? d : d[1])))) return false
  const free = (name, between) => !captured.has(name) && local(name) && !occursOutside(root, node, name, between)
  // (an init that starts a counter from its own value, or from one it gives later, reads what the outer name holds)
  const owns = !byValue && given.length > 0 && given.every(([, name], k) => free(name) && given.every((d, j) => j > k || !mentions(d[2], name)))
  // what the loop's own list gave each other name it steps (a read between that and the loop sees what the list gave)
  const own = new Map()
  if (!byValue && parent[0] === ';' && (owns || !given.length)) for (const s of steps) {
    const name = stepped(s), def = name == null || own.has(name) || given.some(d => d[1] === name) || mentions(init, name) ? null : givenAhead(parent, idx, name)
    if (def && free(name, [...parent.slice(def.k + 1, idx), ...parent[def.k].slice(def.j ? def.j + 1 : parent[def.k].length)])) own.set(name, def)
  }
  if (!isFor && own.size < steps.length) for (const s of steps) if (s.length > 2 && !isNum(s[2])) own.delete(s[1])
  if (!own.size && !owns) {
    if (!isFor || declares(init) && !byValue || passedBy()) return false
    const loop = noted(node, ['while', test, noted(body ?? [], [';', ...stmts, ...steps])]), ahead = declares(init) ? [init] : given
    if (parent[0] === ';') parent.splice(idx, 1, ...ahead, loop)
    else parent[idx] = ahead.length ? ['{}', [';', ...ahead, loop]] : loop
    return true
  }
  // read back from the loop: which of the values go into its head (a declaration that carries a note stays with it)
  const defs = [...own].sort(([, a], [, b]) => a.k - b.k || a.j - b.j), stay = []
  for (let k = idx - 1; defs.length && k >= defs[0][1].k; k--) {
    const s = parent[k], decl = declares(s)
    for (let j = decl ? s.length - 1 : 0; j >= (decl ? 1 : 0); j--) {
      const d = decl ? s[j] : s, at = defs.find(([, def]) => def.k === k && def.j === j)
      if (at && Array.isArray(d) && !at[1].written && Object.keys(s).every(key => key < s.length || key === 'loc') &&
          (isNum(d[2]) ? !stay.some(n => mentions(n, at[0])) : !stay.length)) at[1].moves = true
      else stay.push(d)
    }
  }
  const names = new Map(given.map(([, name]) => [name, fresh(name)]))
  for (const [name, def] of defs) if (!def.moves || !def.j || assignedBeside(root, [node, def.d], name)) names.set(name, fresh(name))
  const under = (n) => names.size ? cloneWithSubst(n, new Map(), names) : n
  const heads = isFor ? steps : steps.filter(s => own.has(s[1]))
  const loop = under(isFor ? node : noted(node, ['for', null, test, heads.length > 1 ? [',', ...heads] : heads[0], noted(body, [';', ...stmts.filter(s => !heads.includes(s))])]))
  loop[1] = ['let', ...defs.map(([name, { d, moves, written }]) => moves ? under(d) : ['=', names.get(name), !written && isNum(d[2]) ? cloneNode(d[2]) : name]),
    ...(declares(init) ? loop[1].slice(1) : given.map(under))]
  parent[idx] = loop
  for (let n = defs.length - 1; n >= 0; n--) {
    const [name, { k, j, moves }] = defs[n]
    if (!moves) continue
    // (a name something past the loop gives a value, read or not, stays declared)
    if (j && names.has(name)) parent[k] = noted(parent[k], parent[k].map((d, i) => i === j ? name : d))
    else if (j && parent[k].length > 2) parent[k] = noted(parent[k], parent[k].filter((_, i) => i !== j))
    else parent.splice(k, 1)
  }
  return true
}

/** Every loop of one body in its form (closures inside it are bodies of their own;
 *  `frame`, the body beside the parameter defaults that run before it). */
const settleIn = (body, local, frame) => {
  const captured = closureCensus(frame).mentioned
  // (innermost first: an outer loop's copy then carries its inner loops as they settled)
  const loops = []
  walkAst(body, { enter: (node, parent, idx) => {
    if (node[0] === '=>') return false
    if ((node[0] === 'for' && node.length === 5 || node[0] === 'while' && node.length === 3) && parent) loops.push([node, parent, idx])
  } })
  let changed = false
  for (let n = loops.length - 1; n >= 0; n--) {
    // (a loop past it may have taken a declaration ahead of it)
    const [node, parent] = loops[n], idx = parent.indexOf(node)
    if (idx > 0 && settleCounters(node, parent, idx, body, captured, local)) changed = true
  }
  return changed
}

/** The names a closure binds itself: its parameters and its body's declarations
 *  (prepare names each binding once), not what it captures. */
const closureNames = (arrow) => {
  const names = collectParamNames(extractParams(arrow[1]))
  walkAst(arrow[2], { enter: n => {
    if (n[0] === '=>') return false
    if (n[0] === 'let' || n[0] === 'const' || n[0] === 'var')
      for (let i = 1; i < n.length; i++) { const d = n[i]; if (typeof d === 'string') names.add(d); else if (Array.isArray(d) && d[0] === '=') collectParamName(d[1], names) }
  } })
  return names
}

/** Plan sweep, before the summary: every loop that steps a name in the one form or the other
 *  (settleCounters), in a function and in every closure, wherever the closure is written (a
 *  parameter's default among them). A closure's counter may be a parameter of its own: a call's
 *  argument there is never read where the loop's start is written first. */
export const settleLoopCounters = (ast) => {
  let changed = false
  const arrows = new Set()
  const closures = (root) => walkAst(root, { enter: n => { if (n[0] === '=>') arrows.add(n) } })
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue
    if (settleIn(func.body, name => !ctx.scope.globals.has(name), frameNode(func))) changed = true
    for (const root of frameRoots(func)) closures(root)
  }
  for (const root of [...(ctx.module.moduleInits || []), ast]) if (root) closures(root)
  for (const arrow of arrows) {
    if (!Array.isArray(arrow[2]) || arrow[2][0] !== '{}') continue
    const own = closureNames(arrow)
    if (settleIn(arrow[2], name => own.has(name), [';', arrow[1], arrow[2]])) changed = true
  }
  return changed
}

export const canonicalizeCountedLoops = () => {
  const cfg = ctx.transform.optimize
  if (!cfg || !cfg.countedLoops) return false
  // A rolled reduction adds term by term where the source added their sum: `s + (t0 + t1)` becomes
  // `(s + t0) + t1`, another rounding, which a float sum may take only where its lanes may
  // (relaxedFloat, README "Float sums in lanes"). Rolled at level 2, stdlib's ddot answered other
  // than JavaScript on any input but integers.
  sums = !!cfg.relaxedFloat && !!cfg.vectorizeLaneLocal && !cfg.noSimd
  let changed = false
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue
    const census = closureCensus(frameNode(func)), captured = census.mentioned, guarded = new Set()
    let protectedDepth = 0
    const strided = []
    walkAst(func.body, { enter: (node, parent, idx) => {
      if (node[0] === '=>') return false
      if (TRY.has(node[0])) protectedDepth++
      if (node[0] === 'for' && node.length === 5 && parent) {
        // An exception bypasses delayed cursor writeback; its handler must
        // observe every update made before the throwing operation.
        if (protectedDepth) guarded.add(node)
        else strided.push([node, parent, idx])
      }
    }, exit: node => { if (TRY.has(node[0])) protectedDepth-- } })
    // a version is a copy: past its growth budget a function versions its kernel loops alone (src/growth.js)
    let size = nodeSize(func.body)
    for (const [node, parent, idx] of strided) {
      if (size > SOURCE_FULL && !kernelLoop(node)) continue
      if (parent[idx] === node && versionUnitStride(node, parent, idx, captured)) { size += nodeSize(node); changed = true }
    }
    const loops = []
    let around = 0   // (the loops round a node, of every kind: each runs the loop in it again)
    walkAst(func.body, { enter: (node, parent, idx) => {
      if (node[0] === '=>') return false
      if (guarded.has(node)) return false
      if (node[0] === 'for' && node.length === 5 && parent) loops.push([node, parent, idx, around > 0])
      if (AROUND.has(node[0])) around++
    }, exit: node => { if (AROUND.has(node[0])) around-- } })
    let levels = null
    const view = loops.length ? ctx.summary.at(func.sig) : null
    for (const [node] of loops) if (offsetTest(node, func, () => levels ??= bindingNumbers(func), census.assigned)) changed = true
    // innermost first: an outer loop is matched over its rewritten body
    for (let n = loops.length - 1; n >= 0; n--) {
      const [node, parent, idx, nested] = loops[n]
      if (parent[idx] !== node) continue
      // a cursor lives on when anything outside the loop names it, or an enclosing loop runs the loop again
      const live = (name) => nested || occursOutside(func.body, node, name)
      if (canonicalize(node, parent, idx, live, captured, view)) changed = true
    }
  }
  return changed
}

/** A jump out of a round of the loop with the body `n`: its own `break` or `continue`, or one to a label. */
const jumps = (n, inner = false) => Array.isArray(n) && n[0] !== '=>' && (n[0] === 'break' || n[0] === 'continue' ? !inner || typeof n[1] === 'string'
  : n.some(c => jumps(c, inner || n[0] === 'for' || n[0] === 'while')))
/** The names of `func` that hold counts: every write an integer literal, a word, another count, or a step by an integer
 *  (what a call gives a parameter may be anything). A count is an integer, and no run steps one past 2^53. Each name to
 *  whether it holds words alone, no step among its writes. */
const countsOf = (func, captured, view) => {
  const writes = new Map(), put = (name, v) => { const l = writes.get(name); if (l) l.push(v); else writes.set(name, [v]) }, STEP = true
  for (const p of func.sig.params) put(p.name, null)
  walkAst(func.body, { enter: n => {
    if (n[0] === 'let' || n[0] === 'const') { for (let j = 1; j < n.length; j++) if (typeof n[j] === 'string') put(n[j], null) }
    else if (MUTATE_OPS.has(n[0]) && typeof n[1] === 'string') put(n[1], n[0] === '=' ? n[2] : stepOf(n, n[1]) ? STEP : null)
  } })
  // (a bitwise operator over BigInts answers one)
  const word = (v) => isInt(v) && !Object.is(v[1], -0) || Array.isArray(v) && WORD_OPS.has(v[0]) && view?.kindOfExpr(v) === NUMBER
  // those of `names` whose every write is such a value, or another of them
  const settle = (names, holds) => {
    for (let n = -1; n !== names.size;) {
      n = names.size
      for (const name of [...names]) if (!writes.get(name).every(v => holds(v) || typeof v === 'string' && names.has(v))) names.delete(name)
    }
    return names
  }
  const counts = settle(new Set([...writes.keys()].filter(name => !captured.has(name) && !ctx.scope.globals.has(name))), v => v === STEP || word(v))
  const words = settle(new Set(counts), word)
  return new Map([...counts].map(name => [name, words.has(name)]))
}
/** The step of a name an integer copy holds as a word, `k = (k + 3) | 0`: 3, or 0 (integral-loops.js). */
const wordStep = (s, name) => {
  const v = Array.isArray(s) && s[0] === '=' && s[1] === name && Array.isArray(s[2]) && s[2][0] === '|' && intOf(s[2][2]) === 0 ? s[2][1] : null
  const k = Array.isArray(v) && (v[0] === '+' || v[0] === '-') && v[1] === name ? intOf(v[2]) : null
  return k == null || Math.abs(k) > 2 ** 20 ? 0 : v[0] === '+' ? k : -k
}
/**
 * A tally: a count a loop steps once a round and reads nowhere, `while (i < n) { s += x[i]; k++; i++ }`. It ends on what
 * the loop's own counter moved by: `k += i - i0` past the loop, exact where the counter is an integer below 2^52 by
 * proof (a count held as a word wraps as its steps do: under 2^32 rounds of a step to 2^20, an exact sum), and the
 * loop's rounds carry the work alone, which lanes take. The loop has one way out, its test, and the counter one step of
 * one, a statement of the round (a word's is no wrap where the test holds it below its bound).
 *
 * A Number of no known value (`loose`: a count of the module's, a parameter) is stepped once where a test past the loop
 * finds it an integer below 2^52, and as often as the loop went round where it is not, in a loop of its own.
 */
function settleTally(node, parent, idx, counts, numberOf, view, loose) {
  const isFor = node[0] === 'for', init = isFor ? node[1] : null, test = node[isFor ? 2 : 1], body = node[isFor ? 4 : 2]
  const stmts = stmtList(body)
  const count = (s) => typeof s?.[1] === 'string' && (!!stepOf(s, s[1]) && (counts.has(s[1]) || loose(s[1])) || counts.get(s[1]) === true && !!wordStep(s, s[1]))
  if (!stmts || !Array.isArray(test) || parent[0] !== ';' || !stmts.some(count) || jumps(body)) return false
  const steps = [...stmts, ...isFor && node[3] != null ? Array.isArray(node[3]) && node[3][0] === ',' ? node[3].slice(1) : [node[3]] : []]
  const near = (name) => { const r = numberOf(name); return !!r && r.whole && Math.max(Math.abs(r.lo), Math.abs(r.hi)) < 2 ** 52 }
  const once = (name) => { let k = 0; walkAst(node, { enter: n => { if (MUTATE_OPS.has(n[0]) && n[1] === name) k++ } }); return k === 1 }
  const own = isFor && init != null ? test[1] : steps.find(s => (stepOf(s, s?.[1]) || ((test[0] === '<' || test[0] === '<=') && test[1] === s?.[1] ? wordStep(s, s[1]) : 0)) === 1 && mentions(test, s[1]) && once(s[1]))?.[1]
  if (typeof own !== 'string' || ctx.scope.globals.has(own)) return false
  // the rounds: what the counter of a `while` moved by; a head's, its bound less its start
  let rounds, before = null, ends = false
  if (isFor && init != null) {
    const b = test[2], start = init[0] === 'let' && init.length === 2 && init[1]?.[1] === own ? init[1][2] : null
    // (a value the loop leaves alone; the start an integer: a literal, a name of one, or a word of such)
    const still = (e) => intOf(e) != null || typeof e === 'string' && !ctx.scope.globals.has(e) && !writes(node, e), from = Array.isArray(start) && start[0] === '|' && intOf(start[2]) === 0 ? start[1] : start
    if (test[0] !== '<' && test[0] !== '<=' || !still(from) || intOf(from) == null && !near(from) || stepOf(node[3], own) !== 1 || writes(body, own) || !still(b)) return false
    const whole = intOf(b) != null || near(b), up = test[0] === '<'
    if (!whole && view?.kindOfExpr(b) !== NUMBER) return false
    if (!whole) includeModule('math')
    ends = whole
    const last = whole ? b : callNode(up ? 'math.ceil' : 'math.floor', b), past = up ? last : ['+', last, lit(1)]
    rounds = () => ['?:', [test[0], cloneNode(start), cloneNode(b)], intOf(start) === 0 ? cloneNode(past) : ['-', cloneNode(past), cloneNode(start)], lit(0)]
  } else {
    if (!near(own)) return false
    const from = fresh('clf')
    before = ['let', ['=', from, own]]
    rounds = () => ['-', own, from]
  }
  const tallies = stmts.filter(s => count(s) && s[1] !== own && [test, node[isFor ? 3 : 1], ...stmts].every(n => n === s || !mentions(n, s[1])))
  if (!tallies.length) return false
  node[isFor ? 4 : 2] = noted(body, [';', ...stmts.filter(s => !tallies.includes(s))])
  // (rounds that only counted, to a whole bound by a counter of the head's own: none is left to run)
  parent.splice(idx, 1, ...before ? [before] : [], ...ends && tallies.length === stmts.length ? [] : [node], ...tallies.flatMap(s => {
    const name = s[1], K = stepOf(s, name)
    if (!K) return [['=', name, ['|', ['+', name, scale(wordStep(s, name), rounds())], lit(0)]]]
    if (counts.has(name)) return [['+=', name, scale(K, rounds())]]
    const went = fresh('clr'), left = fresh('clq'), each = [';', ['+=', name, lit(K)]]
    const alone = ['for', ['let', ['=', left, went]], ['>', left, lit(0)], ['-=', left, lit(1)], each]
    alone.cold = each.cold = true
    includeModule('math')
    const whole = ['&&', ['&&', ['>', went, lit(0)], ['===', callNode('math.floor', name), name]], ['<', callNode('math.abs', name), lit(2 ** 52)]]
    return [['let', ['=', went, rounds()]], ['if', whole, ['+=', name, scale(K, went)], alone]]
  }))
  return true
}
/** Plan sweep, after the integral copies, whose counters are words: every tally past its loop (settleTally). */
export const settleTallies = () => {
  let changed = false
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue
    const loops = []
    let guarded = 0
    // (a loop a `try` guards may leave by a throw, its tallies read past it)
    walkAst(func.body, { enter: (node, parent) => {
      if (node[0] === '=>') return false
      if (TRY.has(node[0])) guarded++
      if (!guarded && !node.cold && (node[0] === 'for' && node.length === 5 || node[0] === 'while' && node.length === 3) && parent) loops.push([node, parent])
    }, exit: node => { if (TRY.has(node[0])) guarded-- } })
    if (!loops.length) continue
    let counts = null, levels = null
    const captured = closureCensus(frameNode(func)).mentioned, view = ctx.summary?.at(func.sig)
    // (for the lanes the loop may take without it: its test and its loop are more text than its step)
    const loose = (name) => !!ctx.transform.optimize?.vectorizeLaneLocal && !captured.has(name) && !ctx.scope.globals.has(name) && view?.kindOfExpr(name) === NUMBER
    for (let n = loops.length - 1; n >= 0; n--) {
      const [node, parent] = loops[n]
      if (settleTally(node, parent, parent.indexOf(node), counts ??= countsOf(func, captured, view), (name) => (levels ??= bindingNumbers(func)).get(name), view, loose)) changed = true
    }
  }
  return changed
}

/**
 * Plan sweep, after the integral copies: a copy from the start's word to the bound's for every loop that counts
 * down from a start or to a bound no form makes a word (wordStart). After them: a loop an integral copy runs over
 * words has its start and its bound among integers already, a `while` of it that steps at its end is its `for`
 * here, a counter of it that starts one below the words takes its copy inside, and the loop left as written
 * beside such a copy (cold) runs where the words failed.
 */
export const wordStarts = () => {
  const cfg = ctx.transform.optimize
  if (!cfg || !cfg.countedLoops) return false
  let changed = false
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body) continue
    const loops = []
    let protectedDepth = 0, around = 0
    // (a loop a `try` guards is left: a throw from the copy would pass the counter's landing)
    walkAst(func.body, { enter: (node, parent, idx) => {
      if (node[0] === '=>') return false
      if (TRY.has(node[0])) protectedDepth++
      if (!protectedDepth && !node.cold && (node[0] === 'for' && node.length === 5 || node[0] === 'while' && node.length === 3) && parent) loops.push([node, parent, idx, around > 0])
      if (AROUND.has(node[0])) around++
    }, exit: node => { if (TRY.has(node[0])) protectedDepth--; if (AROUND.has(node[0])) around-- } })
    if (!loops.length) continue
    const captured = closureCensus(frameNode(func)).mentioned, view = ctx.summary.at(func.sig)
    let levels = null
    // innermost first: an outer loop is copied with its inner loops as they stand
    for (let n = loops.length - 1; n >= 0; n--) {
      const [node, parent, idx, nested] = loops[n]
      if (parent[idx] !== node) continue
      const live = (name) => nested || occursOutside(func.body, node, name)
      if (wordStart(node, parent, idx, live, captured, view, (name) => (levels ??= bindingNumbers(func)).get(name))) changed = true
    }
  }
  return changed
}

/**
 * `for (let i = a; i + c < n; i++)`, a an integer literal at least 0, c an
 * integer, n a length (a typed array's of a program that resizes no buffer, or a name only ever given one) or an
 * integer the walk holds within 2^52 with c so held (`m = n >> 6` under a lag
 * `0 <= d < 64`); or `<=`, or `c + i`: the test is `i < n − c`, the
 * difference taken once as the loop begins. Then the counter's own bound
 * is a length less a loop constant, the form the extent proofs and the lane
 * recognizers read, where the sum was a new value each trip. Exact: while
 * the loop runs i + c is at most n, below 2^53, and n − c is below 2^53 too,
 * so neither side rounds; where it never runs (c at least n − a) both fail
 * the first test, and a NaN or an infinite c decides both alike. Neither c
 * nor n is written in the loop, by a closure, or anywhere a call reaches (a
 * global), so the difference is what every trip computed. A name c whose
 * hull the walk does not hold so that n − c is an int32 (`d | 0` under `m |
 * 0`) is left to the integral copy, which tests the difference within the
 * word and counts in words: taken here, it is a wide integer, and so is the
 * counter tested against it.
 */
function offsetTest(node, func, levels, closureAssigned) {
  const [, init, test, step, body] = node
  if (!Array.isArray(init) || init[0] !== 'let' || !Array.isArray(init[1]) || init[1][0] !== '=' || typeof init[1][1] !== 'string') return false
  const i = init[1][1], a = init[1][2]
  if (!isInt(a) || a[1] < 0) return false
  if (!Array.isArray(step) || step[0] !== '++' || step[1] !== i) return false
  if (!Array.isArray(test) || (test[0] !== '<' && test[0] !== '<=') || !Array.isArray(test[1]) || test[1][0] !== '+' || test[1].length !== 3) return false
  const c = test[1][1] === i ? test[1][2] : test[1][2] === i ? test[1][1] : null, n = test[2]
  if (c == null || writes(body, i)) return false
  // loop constants: a local no write in the loop, no closure and no call reaches
  const steady = (name) => typeof name === 'string' && name !== i && !ctx.scope.globals.has(name) && !writes(body, name) && !closureAssigned.has(name)
  if (!(isInt(c) || (steady(c) && levels().get(c)?.whole))) return false
  // a length: a name every write of which is one, or a typed array's (a list's grows)
  const isLength = (e) => Array.isArray(e) && e[0] === '.' && e[2] === 'length' && typeof e[1] === 'string'
  // an integer within 2^52 by the walk's hull of every value the name holds
  const near = (e) => { const r = typeof e === 'string' ? levels().get(e) : null; return !!r && r.whole && Math.max(Math.abs(r.lo), Math.abs(r.hi)) < 2 ** 52 }
  // A named offset whose difference from the bound the hulls do not hold within the word is the
  // integral copy's (plan/integral-loops.js): its guard tests the difference there, where the
  // difference taken here would be a wide integer and the counter tested against it one too.
  const word = (lo, hi) => { const r = levels().get(c); return !!r && lo - r.hi >= -(2 ** 31) && hi - r.lo <= 2 ** 31 - 1 }
  if (steady(n) && near(n) && (isInt(c) ? Math.abs(c[1]) < 2 ** 52 : near(c) && word(levels().get(n).lo, levels().get(n).hi))) {
    // held: n − c and every sum i + c are integers below 2^53
  } else if (!isInt(c) && !word(0, 2 ** 31 - 1)) {
    return false
  } else if (isLength(n)) {
    const k = ctx.summary?.at(func.sig)?.kindOf(n[1])
    if (ctx.features.resizable || !steady(n[1]) || k == null || tagOf(core(k)) !== K.TYPED) return false
  } else {
    if (!steady(n)) return false
    let defs = 0, lengths = 0
    const declared = new Set()
    walkAst(func.body, { enter: (m) => {
      if (m[0] === 'let' || m[0] === 'const') for (let j = 1; j < m.length; j++) {
        const d = m[j]
        if (d === n) defs++
        else if (Array.isArray(d) && d[0] === '=' && d[1] === n) { declared.add(d); defs++; if (isLength(d[2])) lengths++ }
      }
      else if (MUTATE_OPS.has(m[0]) && m[1] === n && !declared.has(m)) defs++
    } })
    if (defs === 0 || defs !== lengths) return false
  }
  const lim = fresh('clb')
  node[1] = noted(init, [...init, ['=', lim, ['-', cloneNode(n), cloneNode(c)]]])
  node[2] = noted(test, [test[0], i, lim])
  return true
}

/** `name` is read or stepped in `root` outside `loop` and the statements `between`; what a declaration or a plain
 *  write gives it is no read. */
export function occursOutside(root, loop, name, between = []) {
  let seen = 0
  const visit = (n, declared) => {
    if (n === loop || Array.isArray(n) && between.includes(n)) return
    if (typeof n === 'string') { if (n === name && !declared) seen++; return }
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return
    if (n[0] === '.') { visit(n[1], false); return }
    if (n[0] === 'let' || n[0] === 'const') {
      for (let j = 1; j < n.length; j++) {
        const d = n[j]
        if (typeof d === 'string') continue
        if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') visit(d[2], false)
        else visit(d, false)
      }
      return
    }
    // the value a plain write stores is no read of the name it writes
    if (n[0] === '=' && n[1] === name) { visit(n[2], false); return }
    for (let j = 1; j < n.length; j++) visit(n[j], false)
  }
  visit(root, false)
  return seen > 0
}
