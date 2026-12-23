/**
 * What memory a load or a store reaches, as the emitter knew it where it made the
 * access.
 *
 * The emitter marks the instruction node (`node.mem`) where the program summary
 * names what the access touches:
 *   - `e<cell>`: an element of an array of the summary's allocation cell `cell`
 *     (the class of the constructions a value may come from: src/summary). Arrays of
 *     two cells are two allocations, so their elements never overlap: an array of
 *     Numbers and an array of the objects that hold it, two arrays of Numbers made at
 *     two literals. `e<cell>@<k>`: element `k`, a literal index. Two arrays of one cell
 *     are one array or two allocations, each element an eight-byte cell of its own array
 *     (src/abi/array.js taggedLinear), so elements of two literal indices never overlap
 *     either: `te[0] = …` leaves `ae[4]` alone whether `te` is `ae` or not (three.js's
 *     `multiplyMatrices(a, b)`, which `this.multiplyMatrices(this, m)` calls in place).
 *   - `f<slot>:<sid,…>`: field `slot` of an object of one of the layouts `sid,…`. An
 *     object keeps one layout and its fields keep their slots for its life, so two
 *     fields share bytes only at one slot of one object: the same slot, and a layout
 *     both may have.
 *   - `h`: the length word of an array's header or a typed array's, a view's own among them,
 *     read for `a.length`. A header is no element and no field, and jz writes one with a word
 *     store alone (the allocator's, a push's, a length's assignment), so a store of a wider
 *     type never changes it (optimize/address.js HEADER_STORE_FREE) wherever its address came
 *     from: a loop that stores Numbers into an array's cells reads the array's length once.
 *   - `t`: an element of a typed array, a view of a buffer's bytes and of nothing else
 *     (module/typedarray.js `$__ta_view`: any other source is copied). Two views may share
 *     a buffer, so two such accesses may meet.
 *   - `c<frame>:<name>`: the cell of a variable closures share (ir/vars.js boxedAddr), an
 *     allocation of its own. Two variables of one function are two cells; a name says
 *     nothing in another function, where the cell may have come under another.
 * An array's elements, an object's fields, a buffer's bytes and a cell are never one
 * allocation. Every other access stays unmarked and may touch anything: a header another
 * way, a dictionary's table, a struct-inlined array's cells, the runtime's own memory. A
 * pass that rebuilds a marked access carries its mark over (optimize/address.js `carry`); one
 * dropped is the unmarked answer, and fails under JZ_DEBUG_INVARIANTS (optimize/driver.js).
 *
 * Whether two accesses may reach the same bytes is optimize/address.js's (`marksMeet`
 * over two marks, `mayAlias` over two accesses), which every memory pass asks.
 *
 * @module ir/mem-alias
 */
import { ctx } from '../ctx.js'

const isArr = Array.isArray

/** Mark `node`, an element load or store, with the cell of the array `arr` reads and, where
 *  `at` (the index the carrier's address took: a JS integer or an IR node) is a literal, the
 *  element's index; returns `node`. */
export const markElem = (node, arr, at = null) => {
  if (!isArr(node) || arr == null) return node
  let cell = null
  try { cell = ctx.summary?.at?.(ctx.func.current)?.arrayCellOf(arr) } catch { cell = null }
  if (cell == null) return node
  const k = literalIndex(at)
  node.mem = 'e' + cell + (k == null ? '' : '@' + k)
  return node
}
// (an index that is a literal: a JS integer, or `(i32.const k)`; k at or past 0)
const literalIndex = (at) => {
  const v = typeof at === 'number' ? at : isArr(at) && at[0] === 'i32.const' && at.length === 2 ? Number(at[1]) : NaN
  return Number.isInteger(v) && v >= 0 && v <= 0x7fffffff ? v : null
}

/** Mark `node`, a load or store of a typed array's element; returns `node`. */
export const markTyped = (node) => { node.mem = 't'; return node }

/** Mark `node`, a load or store of the cell of `name`, a variable closures share; returns `node`. */
export const markCell = (node, name) => { node.mem = 'c' + (ctx.func.cellScope ??= ctx.transform.cellScopeId++) + ':' + name; return node }

/** Mark `node`, the load of an array's length word; returns `node`. */
export const markHeader = (node) => { if (isArr(node)) node.mem = 'h'; return node }

/** Whether a layout's fields may live outside a heap object of its own: in an array's
 *  struct-inlined cells (the Array<S> carrier), in a union's packed cells. */
const inlined = (sid) => !!ctx.schema.inlineArray?.has(sid) ||
  [...(ctx.schema.inlineUnion?.values?.() ?? [])].some(u => u?.sids?.includes(sid))

/** Mark `node`, a load or store of field `slot` of the object `obj` holds, with the
 *  layouts the summary gives it; returns `node`. A receiver of no named layout, or of
 *  one a struct-inlined array may hold in its cells, stays unmarked. */
export const markField = (node, obj, slot) => {
  if (!isArr(node) || obj == null || !(slot >= 0)) return node
  let sids = null
  try { sids = ctx.summary?.at?.(ctx.func.current)?.shapesOfExpr(obj) } catch { sids = null }
  if (!sids?.length || sids.some(s => s == null || inlined(s))) return node
  node.mem = 'f' + slot + ':' + [...sids].sort((a, b) => a - b).join(',')
  return node
}

