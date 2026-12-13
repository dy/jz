/**
 * program-facts split — cross-family primitives shared by two otherwise-
 * independent fact builders, so neither module owns them outright (mirrors
 * `analyze/trackers.js`'s identical reason for existing). See
 * `../program-facts.js` for the full module map and build order.
 *   - `ARR_RESIZE_METHODS`: walk-facts.js's `observeNodeFacts` (arrResized)
 *     and param-never-grown.js's `analyzeParamNeverGrown` (growth-freedom scan).
 *   - `collectBodyElemSids`: slot-write-hazards.js's `collectSlotWriteHazards`
 *     and slot-int-census.js's `analyzeSchemaSlotIntCertain` (late-mode
 *     body-local element-alias sids — both must resolve receivers identically
 *     or the hazard scan poisons slots the census just proved).
 * @module program-facts/shared
 */
import { walkAst, isReassigned } from '../../ast.js'
import { analyzeValueFacts } from '../analyze.js'
import { VAL } from '../../reps.js'
import { isExported } from '../func-exports.js'
import { ctx } from '../../ctx.js'

// Array methods that can change length or relocate the payload (grow copies to a
// new arena block and forwards the header). sort/reverse/fill/copyWithin mutate
// elements IN PLACE — base and len stay put — so they are deliberately absent.
export const ARR_RESIZE_METHODS = new Set(['push', 'pop', 'shift', 'unshift', 'splice'])
/** Body-local receiver sids: single-`=` bindings whose init is a whole
 *  element read of an array with a known element schema (local decl facts, a
 *  narrowed param's arrayElemSchema — the latter exists only post-narrowing —
 *  or the summary's element kind of the array, a hole or a stored nullish
 *  aside: `chans[c]` of an `Array(n)` filled slot by slot, bench/decode-tta's
 *  channels, is a record of that schema or undefined, and a store through
 *  undefined throws before it writes a slot; the emitter, which must read a
 *  present record, never sees this answer),
 *  and the parameters narrowing pinned to one schema that the body never
 *  rebinds (`decodeValue(br, ch, …)` storing `ch.k0`: the store writes the
 *  slot of the schema every caller passes, as the emitter lowers it).
 *  Shared by the late slot-int census and the hazard scan so both resolve
 *  receivers equally (a hazard scan weaker than the census would poison the
 *  very slots the census just proved). */
export function collectBodyElemSids(func, paramReps) {
  if (!paramReps || !func?.body || func.raw) return null
  const facts = analyzeValueFacts(func.body)
  const reps = paramReps.get(func.name)
  const params = func.sig?.params || []
  const paramIdx = new Map(params.map((p, k) => [p.name, k]))
  const held = ctx.summary?.at(func.body)
  const elemSidOf = (arr) => facts.arrElemSchemas?.get(arr)
    ?? (paramIdx.has(arr) ? reps?.get(paramIdx.get(arr))?.arrayElemSchema : null)
    ?? held?.heldElemSidOf(arr)
  const sids = new Map(), writes = new Map()
  const scan = (n) => walkAst(n, { enter: n => {
    if (n[0] === '=' && typeof n[1] === 'string') {
      writes.set(n[1], (writes.get(n[1]) || 0) + 1)
      const rhs = n[2]
      if (Array.isArray(rhs) && rhs[0] === '[]' && rhs.length === 3 && typeof rhs[1] === 'string') {
        const sid = elemSidOf(rhs[1])
        if (sid != null) sids.set(n[1], sid)
      }
    }
  } })
  scan(func.body)
  for (const [name, c] of writes) if (c > 1) sids.delete(name)
  // (an exported function's parameters hold what the host passes)
  if (!isExported(func)) for (let k = 0; k < params.length; k++) {
    const r = reps?.get(k), name = params[k].name
    if (r?.val === VAL.OBJECT && r.schemaId != null && !r.schemaIdSet && !isReassigned(func.body, name)) sids.set(name, r.schemaId)
  }
  return sids.size ? sids : null
}
