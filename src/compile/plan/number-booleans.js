/**
 * A Boolean no read tells from its number is that number.
 *
 *   c = a >>> 0 < b >>> 0          c = +(a >>> 0 < b >>> 0)
 *   h = c + (x + y | 0) | 0        h = c + (x + y | 0) | 0
 *
 * A compiler that writes JavaScript keeps a comparison's result, a carry above all, in a variable of
 * integers, and one name then holds words and Booleans: a value of two kinds, boxed, each of its reads a
 * conversion that asks which. Where every read converts it anyway (compile/number-reads.js `told`: none is
 * `===`, `typeof`, a key, a sum that may join strings, or out of sight) the conversion is made where the
 * Boolean is written, and the name holds numbers.
 *
 * A name that holds Booleans alone is no mix, and stays; so does one the value given to which may be
 * missing beside the Boolean (`x == null` tells NaN from undefined).
 *
 * @module compile/plan/number-booleans
 */
import { commaList, noted } from '../../ast.js'
import { K, TAGS, bitOf, hasTag } from '../../summary/kind.js'
import { ctx } from '../../ctx.js'
import { programSlots } from '../narrow/words.js'
import { numberFrames, programNumberReads } from './scope.js'

const NUMBER = bitOf(K.NUMBER), BOOL = bitOf(K.BOOL)
const isMix = (kind) => kind != null && hasTag(kind, K.BOOL) && hasTag(kind, K.NUMBER)
const isTruth = (kind) => kind != null && (kind & BOOL) !== 0 && (kind & TAGS & ~(NUMBER | BOOL)) === 0

/** The writes that give a mixed name a Boolean: the name, the node, the value's place in it, and the
 *  function where the name is its parameter. */
export function booleanWrites(ast) {
  const writes = []
  const walk = (view, n) => {
    if (!Array.isArray(n) || n[0] === 'str' || n[0] == null) return
    if (n[0] === '=' && typeof n[1] === 'string') { if (isMix(view.kindOf(n[1])) && isTruth(view.kindOfExpr(n[2]))) writes.push([n[1], n, 2, null]) }
    else if (n[0] === '()' && typeof n[1] === 'string' && ctx.funcs.map.has(n[1])) {
      const func = ctx.funcs.map.get(n[1]), own = func.sig ? ctx.summary.at(func.sig) : null
      const args = commaList(n[2]), listed = Array.isArray(n[2]) && n[2][0] === ','
      if (own && !args.some(a => Array.isArray(a) && a[0] === '...')) for (let k = 0; k < args.length && k < func.sig.params.length; k++) {
        const { name } = func.sig.params[k]
        if (isMix(own.paramKindOf(name)) && isTruth(view.kindOfExpr(args[k]))) writes.push(listed ? [name, n[2], k + 1, n[1]] : [name, n, 2, n[1]])
      }
    }
    for (let i = 1; i < n.length; i++) walk(view, n[i])
  }
  for (const { body, view } of numberFrames(ast)) if (view) walk(view, body)
  return writes
}

/** The conversion moved to those writes, where every read of the name makes it. Whether any was. */
export function numberBooleans(ast, { callSites, addressTakenNames }) {
  const { params, results } = programSlots(callSites, addressTakenNames ?? new Set())
  const { told } = programNumberReads(ast, params, results, true)
  let any = false
  for (const [name, n, i, callee] of booleanWrites(ast)) if (!told.has(name) && (callee === null || params.get(callee)?.includes(name))) { n[i] = noted(n[i], ['u+', n[i]]); any = true }
  return any
}
