/**
 * A test the summary decided takes one arm on every run (summary/index.js
 * `decided`: a member of a primitive, a nullish comparison, `instanceof` of a
 * built-in class, Array.isArray, typeof, and their `!`, `&&`, `||`). The
 * summary walked that arm alone; the other is dead, and left in place it
 * compiles as code of no known kind, a call in it keeping alive a function
 * nothing live calls (a stream path beside the batch one every caller takes).
 * The plan drops it. A decision leaves the test's own evaluation to run: it
 * goes with the dead arm only where evaluating it can do nothing.
 *
 * An arm that leaves (`if (out) { …; return } return …` where `out` is always
 * there) ends its list: what stood after it goes too (prepare/const-fold.js
 * truncateUnreachable). Left in place it was read as code that runs: the escape
 * of a store in it, which the emitter never reached, was one at no instruction,
 * and every call of the function kept all its caller had made.
 *
 * The same holds of the tests a name's kind decides inside an expression:
 * `p ?? e`, `p || e`, `p && e` and the assignments `p ??= e`, `p ||= e`,
 * `p &&= e` keep their left operand alone where the right never runs, and
 * `x?.p` is `x.p` where `x` is never nullish (summary `rightRuns`, the
 * optional member's decision).
 *
 * @module compile/plan/fold-kind-tests
 */
import { ctx } from '../../ctx.js'
import { RELATIONAL_OPS } from '../../ast.js'
import { truncateUnreachable } from '../../prepare/const-fold.js'
import { primitiveKind, runsImplicitly } from '../../evaluation-effects.js'

const isArr = Array.isArray
const isLit = (e) => isArr(e) && (e[0] == null || e[0] === 'str' || e[0] === 'bool' || e[0] === 'nan')
const isNullishLit = (e) => isArr(e) && e[0] == null && e[1] == null
// `(a, b)` as one value: a bare comma where a call's sole argument stood
// would read as two arguments (`h(x.isV ? 1 : 2)` passing `x.isV` and 2)
const seq = (a, b) => ['(', [',', a, b]]
const LOGICAL = new Set(['&&', '||', '??'])
const LOGICAL_ASSIGN = new Set(['&&=', '||=', '??='])

// What a node the summary decided by `runs` becomes, or undefined where it
// stays: a logical operator whose right operand never runs is its left, one
// whose right always runs the two in turn; a logical assignment whose store
// never runs reads its target, one to a name whose store always runs is a
// store; an optional member of a receiver never nullish is a member.
const folded = (c, runs, view) => {
  if (c[0] === '?.') return runs === false ? ['.', c[1], c[2]] : undefined
  if (LOGICAL.has(c[0])) return runs === false ? c[1] : inert(c[1], view) ? c[2] : seq(c[1], c[2])
  if (runs === false) return c[1]
  return typeof c[1] === 'string' ? ['=', c[1], c[2]] : undefined
}

// A test whose evaluation can do nothing: a name, a literal, a field of an
// object that is there (read by no accessor), typeof, instanceof or
// Array.isArray of names, a strict comparison of such, a loose one that
// converts nothing (against a nullish literal, or of two strings) or an order,
// of primitives, and !, && and || of these. Any other still runs where its test
// stood: a call's effect, the throw of a member read through a missing receiver.
const inert = (e, view) => {
  if (!isArr(e) || isLit(e)) return true
  const op = e[0], every = (from) => { for (let i = from; i < e.length; i++) if (!inert(e[i], view)) return false; return true }
  if (op === 'typeof') return typeof e[1] === 'string'
  if (op === 'instanceof') return typeof e[1] === 'string' && typeof e[2] === 'string'
  if (op === '()') return e.length === 2 ? inert(e[1], view) : e[1] === 'Array.isArray' && e.length === 3 && typeof e[2] === 'string'
  if (op === '.') return inert(e[1], view) && view?.mayBeNullishExpr(e[1]) === false && !runsImplicitly(view, e)
  if (op === '!' || op === '&&' || op === '||' || op === '===' || op === '!==') return every(1)
  if (op === '==' || op === '!=') {
    const strish = (x) => isLit(x) || (isArr(x) && x[0] === 'typeof')
    return every(1) && (isNullishLit(e[1]) || isNullishLit(e[2]) || (strish(e[1]) && strish(e[2])))
  }
  return RELATIONAL_OPS.has(op) && every(1) && primitiveKind(view, e[1]) && primitiveKind(view, e[2])
}

// The arm left standing for a function's whole body, one expression: an object literal there would read as a block.
const bodyOf = (e) => isArr(e) && e[0] === '{}' ? ['{}', [';', ['return', e]]] : e

/** Fold every decided `if` and `?:` in the program's functions. Returns whether any folded. */
export const foldKindTests = () => {
  const summary = ctx.summary
  if (!summary?.decisionOf) return false
  let changed = false, view = null
  const walk = (n) => {
    if (!isArr(n)) return
    const outer = view, arrow = n[0] === '=>'
    let settled = false
    if (arrow) view = summary.at(n[1])
    for (let j = 1; j < n.length; j++) {
      const c = n[j]
      if (!isArr(c)) continue
      if (c[0] === 'if' || c[0] === '?:' || c[0] === '?') {
        const t = summary.decisionOf(c)
        if (t != null) {
          // the arm taken, or an empty statement (`null`) for an `if` with none,
          // after the test where evaluating it may do something; an empty
          // statement leaves a sequence that keeps another
          const arm = (t ? c[2] : c[3]) ?? null
          const out = inert(c[1], view) ? arm : c[0] !== 'if' ? seq(c[1], arm) : arm == null ? c[1] : ['{}', [';', c[1], arm]]
          if (out == null && n[0] === ';' && n.length > 2) n.splice(j, 1)
          else n[j] = arrow && j === 2 ? bodyOf(out) : out
          changed = settled = true
          j--
          continue
        }
      }
      if (c[0] === '?.' || LOGICAL.has(c[0]) || LOGICAL_ASSIGN.has(c[0])) {
        const t = summary.decisionOf(c), out = t == null ? undefined : folded(c, t, view)
        if (out !== undefined) { n[j] = arrow && j === 2 ? bodyOf(out) : out; changed = true; j--; continue }
      }
      walk(c)
    }
    if (settled && n[0] === ';') n.length = truncateUnreachable(n.slice(1)).length + 1
    view = outer
  }
  for (const f of ctx.funcs.list) if (f.body && !f.raw) { const fn = ['=>', f.sig, f.body]; walk(fn); f.body = fn[2] }
  return changed
}
