/**
 * Flat (SRoA) slots: an object or small array literal dissolved into one
 * local per field (analyze-scans.js flatObjectCandidate). A slot is storage
 * like a heap field, and its carrier is decided by every value it can hold.
 *
 * @module compile/flat-slots
 */
import { ctx } from '../ctx.js'
import { staticIndexKey } from '../static.js'
import { isLiteralStr } from '../ast.js'
import { BIGINT, NUMBER } from '../summary/kind.js'
import { rawBigInt, typed } from '../ir/tag.js'

/** The slot a read or write of a flat (SRoA) literal names: `o.k`, `o['k']`
 *  or `a[2]` where the binding dissolved into `name#i` locals
 *  (analyze-scans.js flatObjectCandidate); null for any other node. */
export const flatSlotOf = node => {
  if (!Array.isArray(node) || typeof node[1] !== 'string' || (node[0] !== '.' && node[0] !== '[]')) return null
  const flat = ctx.func.flatObjects?.get(node[1])
  if (!flat) return null
  const key = node[0] === '.' ? node[2] : isLiteralStr(node[2]) ? node[2][1] : staticIndexKey(node[2])
  return key != null && flat.names.includes(key) ? { name: node[1], key } : null
}

/** A flat slot holds raw BigInt bits only where every value it can hold, the
 *  literal's and each write's, is a BigInt and nothing else, a missing one neither, by the summary
 *  (its kinds are its nodes' own, the same wherever the question is asked).
 *  Any other slot is tagged storage (ADR-0001): a BigInt write boxes, a BigInt
 *  read unboxes by tag, and no read of it claims the BigInt kind. */
export const flatSlotRaw = (name, key) => {
  const flat = ctx.func.flatObjects?.get(name), i = flat ? flat.names.indexOf(key) : -1
  const view = i >= 0 ? ctx.summary?.at(ctx.func.current) : null
  return !!view && flat.values[i] !== undefined && view.kindOfExpr(flat.values[i]) === BIGINT &&
    (flat.writes?.get(key) ?? []).every(w => view.kindOfExpr(w) === BIGINT)
}

/** The read of the slot `i` of the flat literal `name`: a raw one's says that it is a BigInt's bits. */
export const flatSlotRead = (name, i) => {
  const read = typed(['local.get', `$${name}#${i}`], 'f64')
  return flatSlotRaw(name, ctx.func.flatObjects.get(name).names[i]) ? rawBigInt(read) : read
}

/** A read of a flat slot is a Number's and nothing else's, by the summary: it takes a NaN of any bits. */
export const flatSlotNumber = (name, key) => {
  const read = ctx.func.flatObjects?.get(name)?.array ? ['[]', name, [null, +key]] : ['.', name, key]
  return ctx.summary?.at(ctx.func.current).kindOfExpr(read) === NUMBER
}
