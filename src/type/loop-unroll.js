/**
 * Loop-unroll AST predicates and trip-count arithmetic: generic shape tests
 * (`containsNestedClosure`, `containsDeclOf`, …) plus `smallConstForTripCount`/
 * `nestedSmallLoopBudget`, the budget math emit.js and plan/literals.js consult
 * before cloning a loop body per iteration. Independent of every other `type/`
 * bounds-proof family — a true leaf.
 *
 * @module type/loop-unroll
 */
import { some } from '../ast.js'
import { ctx } from '../ctx.js'
import { intLiteralValue } from '../static.js'

// === Loop unroll / AST transforms (emit + plan) ===

export const MAX_SMALL_FOR_UNROLL = 8
export const MAX_NESTED_FOR_UNROLL = 64

export function containsNestedClosure(body) {
  return some(body, n => n[0] === '=>')
}

export function containsNestedLoop(body) {
  return some(body, n => n[0] === 'for' || n[0] === 'while')
}

export function nestedSmallLoopBudget(body) {
  if (!Array.isArray(body)) return 1
  if (body[0] === '=>') return 1
  if (body[0] === 'for') {
    const [, init, cond, step, loopBody] = body
    const n = smallConstForTripCount(init, cond, step)
    return n == null ? MAX_NESTED_FOR_UNROLL + 1 : n * nestedSmallLoopBudget(loopBody)
  }
  let max = 1
  for (let i = 1; i < body.length; i++) max = Math.max(max, nestedSmallLoopBudget(body[i]))
  return max
}

export function containsDeclOf(body, name) {
  return some(body, n => {
    if (n[0] !== 'let' && n[0] !== 'const') return false
    for (let i = 1; i < n.length; i++) {
      const d = n[i]
      if (d === name) return true
      if (Array.isArray(d) && d[0] === '=' && d[1] === name) return true
    }
    return false
  })
}

export function containsKnownTypedArrayIndex(body) {
  return some(body, n => n[0] === '[]' && typeof n[1] === 'string' && ctx.func.typedElem?.has(n[1]))
}

/** Whether `body` sums typed elements into several names declared outside it
 *  (`sr += src[p]; sg += src[p + 1]`): one reduction per channel. */
export function sumsTypedElements(body) {
  const sums = new Set()
  some(body, n => { if (n[0] === '+=' && typeof n[1] === 'string' && !containsDeclOf(body, n[1]) && containsKnownTypedArrayIndex(n[2])) sums.add(n[1]); return false })
  return sums.size > 1
}

// The operators a lane does as the scalar does: word and float arithmetic, bitwise, shifts.
const LANE_OPS = new Set(['+', '-', '*', '|', '&', '^', '<<', '>>', '>>>', 'u-', '~'])
const LANE_UPDATES = new Set(['=', '+=', '-=', '*=', '|=', '&=', '^='])
/** Whether a counted loop of `trips` rounds over the counter `name` is a lane kernel: each
 *  statement stores a typed element at the counter (`qm[i] -= dx[i]`) or folds into one word
 *  declared outside it (`sum = sum + Math.imul(dl[i], qm[i]) | 0`), every typed element it
 *  touches is at the bare counter, and nothing in it branches, calls but `Math.imul`, declares
 *  or loops. The lane lift (optimize/vectorize) does such a loop in trips / lanes operations, the
 *  lanes those of its widest element (`width(array)`, its bytes, null for no typed array); its
 *  copies would be `trips` scalar rounds it cannot lift. */
export function laneKernel(body, name, trips, width) {
  let widest = 0
  const elem = (n) => {
    if (n[2] !== name || typeof n[1] !== 'string') return false
    const w = width(n[1])
    if (w == null) return false
    widest = Math.max(widest, w)
    return true
  }
  const value = (n) => {
    if (typeof n === 'string') return n !== name
    if (typeof n === 'number') return true
    if (!Array.isArray(n)) return false
    if (n[0] == null) return typeof n[1] === 'number'
    if (n[0] === '[]') return elem(n)
    if (n[0] === '()') return n[1] === 'math.imul' && Array.isArray(n[2]) && n[2][0] === ',' && n[2].length === 3 && value(n[2][1]) && value(n[2][2])
    return LANE_OPS.has(n[0]) && n.length <= 3 && n.slice(1).every(value)
  }
  // a word folded across the rounds: `s = (s op e) | 0`, its one operand the name
  const folds = (n) => typeof n[1] === 'string' && n[0] === '=' && Array.isArray(n[2]) && n[2][0] === '|' && intLiteralValue(n[2][2]) === 0 &&
    Array.isArray(n[2][1]) && (n[2][1][0] === '+' || n[2][1][0] === '^' || n[2][1][0] === '|' || n[2][1][0] === '&') &&
    (n[2][1][1] === n[1] ? value(n[2][1][2]) && !mentions(n[2][1][2], n[1]) : n[2][1][2] === n[1] && value(n[2][1][1]) && !mentions(n[2][1][1], n[1]))
  const stmt = (n) => {
    if (!Array.isArray(n)) return false
    if (n[0] === ';' || n[0] === '{}') return n.slice(1).every(s => s == null || stmt(s))
    if (!LANE_UPDATES.has(n[0]) || n.length !== 3) return false
    if (Array.isArray(n[1]) && n[1][0] === '[]') return elem(n[1]) && value(n[2])
    return n[1] !== name && folds(n)
  }
  if (!stmt(body) || !widest) return false
  const lanes = 16 / widest
  return trips >= lanes && trips % lanes === 0
}
const mentions = (n, name) => n === name || Array.isArray(n) && n.some((c, i) => i > 0 && mentions(c, name))

/** Trip count for `for (let i=0; i<N; i++)` when structurally obvious, else null. */
export function smallConstForTripCount(init, cond, step, maxEnd = MAX_SMALL_FOR_UNROLL) {
  if (!Array.isArray(init) || init[0] !== 'let' || init.length !== 2) return null
  const decl = init[1]
  if (!Array.isArray(decl) || decl[0] !== '=' || typeof decl[1] !== 'string') return null
  const name = decl[1]
  const start = intLiteralValue(decl[2])
  if (start !== 0) return null
  if (!Array.isArray(cond) || cond[0] !== '<' || cond[1] !== name) return null
  const end = intLiteralValue(cond[2])
  if (end == null || end < 0 || end > maxEnd) return null
  const stepOk = Array.isArray(step) && (
    (step[0] === '++' && step[1] === name) ||
    (step[0] === '-' && Array.isArray(step[1]) && step[1][0] === '++' && step[1][1] === name && intLiteralValue(step[2]) === 1)
  )
  return stepOk ? end : null
}

/** Does `body` always exit via return/throw/break/continue? */
export function isTerminator(body) {
  if (!Array.isArray(body)) return false
  const op = body[0]
  if (op === 'return' || op === 'throw' || op === 'break' || op === 'continue') return true
  if (op === '{}' || op === ';') {
    for (let i = body.length - 1; i >= 1; i--) {
      const s = body[i]
      if (s == null) continue
      return isTerminator(s)
    }
    return false
  }
  return false
}
