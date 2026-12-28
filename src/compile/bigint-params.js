/**
 * How a function's parameters take a BigInt: in bits or in a box (ir/bigint.js), and what of one an export takes from
 * the host.
 *
 * A parameter holds bits (`bits` of its record in the signature, which every caller of the function reads,
 * emit/dispatch.js coerceArg) where every call is a call by name that hands it a BigInt, and the body gives it no other
 * value. An export's, a default's, a parameter of a function the program takes as a value and of a dispatcher take the
 * value of any kind that callers nobody lists hand them, a BigInt in a box.
 *
 * @module compile/bigint-params
 */

import { ctx } from '../ctx.js'
import { MUTATE_OPS, RELATIONAL_OPS, EQUALITY_OPS, COMPOUND_OPS, callArgs, effectiveWriteValue, isNumberGuard, isReassigned, localClosures, some, REFS_THROUGH_ARROWS } from '../ast.js'
import { frameNode } from '../function.js'
import { valTypeOf } from '../kind.js'
import { VAL, updateRep } from '../reps.js'
import { BIGINT, K, hasTag, unknownKind } from '../summary/kind.js'
import { isExported } from './func-exports.js'

/** Settle which parameters of `func`, the active function, hold a BigInt's bits. `records`: its parameters' facts
 *  (programFacts.paramReps), by position. */
export function settleBigintParams(func, records) {
  const { sig, name } = func, view = ctx.summary?.at(sig), body = frameNode(func)
  const listed = !isExported(func) && !sig.dispatcher && !ctx.plans.programIndex.addressTaken.has(name)
  const written = []
  sig.params.forEach((p, k) => {
    const r = records?.get(k)
    p.bits = listed && p.type === 'f64' && p.ptrKind == null && !(func.rest && k === sig.params.length - 1) && func.defaults?.[p.name] == null &&
      r?.val === VAL.BIGINT && !r.nullable && !r.mayBeUndefined
    // (a kind copy's parameters bear its origin's names, whose kind is that of every caller of either)
    if (p.bits && view?.bindingKindOf(p.name) !== BIGINT && isReassigned(body, p.name)) written.push(p)
    if (p.bits) updateRep(p.name, { val: VAL.BIGINT })
  })
  for (let lost; (lost = written.filter(p => p.bits && !givenBigints(body, p.name))).length;)
    for (const p of lost) { p.bits = false; updateRep(p.name, { val: undefined }) }
}
// Whether every write of `name` in `body` gives it a BigInt, where it holds one.
const givenBigints = (body, name) => !some(body, (n) => MUTATE_OPS.has(n[0]) && n[1] === name && n[0] !== '++' && n[0] !== '--' &&
  valTypeOf(effectiveWriteValue(n[0], name, n[2])) !== VAL.BIGINT, REFS_THROUGH_ARROWS)

/** Whether the host may hand parameter `i` of the export `func` a BigInt: in any slot that takes a value of any kind, in
 *  a program that holds BigInts; the wrapper's side boxes it (compile/boundary-wrap.js, interop.js). */
export const hostBoxesParam = (func, i) => ctx.plans.bigint && isExported(func) && !func.sig.params[i].jsstring && func.sig.params[i].boundaryI64 === true

const OPERATORS = new Set([...COMPOUND_OPS.values(), ...RELATIONAL_OPS, ...EQUALITY_OPS])
/** Whether the export `func` uses its parameter `name` as one that may be a BigInt: asks its type, converts it, sets it
 *  beside a BigInt, keeps it where one may be kept, or hands it to a function that does. Any other the host's ToNumber
 *  settles, where the parameter is used as a number alone. */
export const takesBigint = (func, name) => ctx.plans.bigint && takes(func.body, name, ctx.summary?.at(func.sig), localClosures(func.body), new Set())

function takes(body, name, view, closures, seen) {
  const big = (k) => k != null && !unknownKind(k) && hasTag(k, K.BIGINT), lists = (n) => big(view?.kindOfExpr(n))
  const walk = (n, view) => {
    // (a loop copy's guard, plan/integral-loops.js, is the compiler asking, not the program)
    if (!Array.isArray(n) || isNumberGuard(n)) return false
    const op = n[0]
    if ((op === 'typeof' || op === 'u+') && n[1] === name) return true
    if (op === '()' && typeof n[1] === 'string') {
      const args = callArgs(n)
      if ((n[1] === 'Number' || n[1] === 'BigInt') && args.includes(name)) return true
      if (args.includes(name) && !seen.has(n[1])) {
        const local = closures.get(n[1]), callee = local ? null : ctx.funcs.map.get(n[1])
        const params = local ? local.params : callee?.body ? callee.sig.params.map(p => p.name) : []
        const inner = local ? local.body : callee?.body, within = new Set(seen).add(n[1])
        if (params.some((p, k) => args[k] === name && takes(inner, p, ctx.summary?.at(local ? local.body : callee.sig), local ? closures : localClosures(inner), within))) return true
      }
    }
    if (n.length === 3 && (OPERATORS.has(op) || COMPOUND_OPS.has(op)) && (n[1] === name && lists(n[2]) || n[2] === name && lists(n[1]))) return true
    if (op === '=' && (n[2] === name && typeof n[1] === 'string' && big(view?.bindingKindOf(n[1])) || n[1] === name && lists(n[2]))) return true
    const inside = op === '=>' ? ctx.summary?.at(n[2]) ?? view : view
    for (let i = 1; i < n.length; i++) if (walk(n[i], inside)) return true
    return false
  }
  return walk(body, view)
}
