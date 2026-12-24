// An accepted in-place element replacement also contributes its field writes to the existing
// property-mutation census. Constant object factories of that shape must allocate per evaluation;
// sharing their static payload would retain a prior call's replacements.

import { OPTF } from '../ctx.js'
/**
 * Assignment IR helpers — element writes (`arr[i] = v`), property writes
 * (`obj.p = v`), and the binding-persist discipline for helpers that may
 * relocate a header (`__arr_set_idx_ptr`, `__arr_grow`, `__hash_set`).
 *
 * Extracted from emit.js along its section banner; calls back into the
 * dispatcher through bridge.js (the same pattern module/*.js uses), so the
 * import graph stays acyclic: emit.js → emit-assign.js → bridge → emit.
 *
 * @module compile/emit-assign
 */

import { primitiveKind } from '../evaluation-effects.js'
import { ctx, err, strictCode, inc, warnDeopt, holds, exprText, PTR, LAYOUT, setLinkDemand } from '../ctx.js'
import { T, ACCESSOR_GET, ACCESSOR_SET, callNode } from '../ast.js'
import { classAccessor, classesWith, lacksSlot } from './emit/class-dispatch.js'
import { staticPropertyKey, staticIndexKey, staticObjectProps, inlineArraySid, structLiteralFields, inplaceKey, intExprRange } from '../static.js'
import { packedI32, structInline } from '../abi/index.js'
import { i64Hex, encodePtrHi, OBJECT_SCHEMA_HI_MASK, objectSchemaGuardHex, ARRAY_RAW } from '../../layout.js'
import { recordDynFnTableWrite, recordImperativeClosureTableWrite } from './dyn-closure-tables.js'
import { isPresentNumber, valTypeOf, shapeOf } from '../kind.js'
import { K, NUMBER, kindOfVal, bitOf as summaryBitOf, tagOf as summaryTagOf, tagsOf as summaryTagsOf, NULL_BITS as SUMMARY_NULL_BITS } from '../summary/kind.js'
import { errorCodeLiteral, ERR } from '../../err-codes.js'
import { unbounded } from '../summary/contract.js'
import { VAL, lookupValType, repOf, builderCapacity, keptLen } from '../reps.js'
import {
  typed, asF64, asI32, asI64, keyIndex, temp, tempI32, tempI64, withTemp, block64,
  ptrOffsetIR, fwdOffsetIR, ptrTypeEq, boxedAddr, writeVar, isGlobal, isBoundName, isLiteralStr,
  usesDynProps, needsDynShadow, mkPtrIR, undefExpr,
  freshId, boxBigInt, fromI64, unboxBigInt, isNullish, isUndef, throwTypeErrorIR, throwErrorIR, throwCodeIR, capturedCellSave, cellSnap, cloneIR, lenWord, storeLen,
} from '../ir.js'
import { emit, idx as emitIndex, storedValue, storedValueNarrow, storedFieldValue, flatStoredValue } from '../bridge.js'
import { REP_EDGE_REJECT, representationStorageWriteAction } from './representation-plan.js'
import { plannedTypedStorageInfo, plannedTypedPayloadInfo } from './typed-storage-plan.js'
import { typedIdxProven, inBoundsArrIdx, kindInBounds, wholeKey, idxKey } from '../type.js'
import { trySlotUpdate } from './slot-update.js'
import { durableArrSnapNode, durableObjSnapNode, hasDurableReset, madeByCall } from '../../module/collection/durable.js'
import { demandHostReceiver } from './func-exports.js'
import { arrayRecordSlot } from './array-records.js'
import { numericArrayExpr, numericArraysOn, builtCount } from './numeric-arrays.js'
import { markElem, markField } from '../ir/mem-alias.js'

// Boxed-bool-aware store value: booleans persist as their tagged atom. Now
// THE chokepoint, promoted to bridge.js (research.md §Carrier invariant) — every
// module/*.js consumer imports the same `storedValue` this file does, instead
// of hand-reimplementing the unsound `carrierF64(node, emit(node))` half.

// Updating an existing object's tagged slot may install a value the reset must
// take back: a pointer into this round's arena, a string, an atom. Save durable
// slots before that first store; a number the field keeps (README, Memory), and
// raw BigInt carriers must never be interpreted as tags.
function storeObjectField(base, slot, value, source, sid = null, receiver = null) {
  const kind = valTypeOf(source)
  if (!hasDurableReset() || typeof receiver === 'string' && ctx.func.freshObjects?.has(receiver) || kind === VAL.NUMBER ||
      sid != null && ctx.schema.slotRawBigint.get(sid)?.has(slot))
    return markField(ctx.abi.object.ops.store(base, slot, value), receiver, slot)
  const off = tempI32('ob')
  inc('__durable_obj_snap')
  return ['block', ['local.set', `$${off}`, base],
    durableObjSnapNode(off, value, slot),
    markField(ctx.abi.object.ops.store(['local.get', `$${off}`], slot, value), receiver, slot)]
}

/** The test a store makes of a receiver whose memory it writes. A store into
 *  null or undefined throws a TypeError once its value is evaluated, before
 *  anything is written (ES PutValue), so a receiver the summary does not prove
 *  present is tested there, by the read's rule (module/core.js dotRead): for
 *  undefined alone where absence is its one missing value, and none for an
 *  element the interval prover puts in bounds of an array with no hole
 *  (type/canonical-bounds.js kindInBounds). Returns the test of the
 *  receiver's value, `(v) => stmt`, or null where the receiver is present: its
 *  kind has no missing part, a test on this path proved it (refinements), or
 *  it is an unboxed pointer (`recv`, its emitted value, or the name's rep). A
 *  receiver of no kind the summary bounds (a temp a compound assignment stages
 *  its receiver in) is its stage's to test, as for a read. */
/** The summary holds the value an array or a missing value, and no other. */
const arrayWherePresent = (obj) => summaryTagOf(ctx.summary?.at(ctx.func.current).kindOfExpr(obj) ?? 0) === K.ARRAY
function missingTest(obj, recv = null) {
  if (recv?.ptrKind != null) return null
  if (typeof obj === 'string') {
    const held = ctx.func.refinements?.get(obj)
    if (held?.notNullish || held?.val != null || repOf(obj)?.ptrKind != null) return null
  }
  const k = kindInBounds(ctx, obj, ctx.summary?.at(ctx.func.current).kindOfExpr(obj))
  if (k != null && ((k & SUMMARY_NULL_BITS) === 0 || unbounded(k))) return null
  // The block emitter holds a name tested here present past this statement (dispatch.js emitBlockBody).
  if (typeof obj === 'string') (ctx.func.checkedRecv ??= []).push(obj)
  const missing = k != null && (k & summaryBitOf(K.NULLISH)) === 0 ? isUndef : isNullish
  return (v) => ['if', missing(typed(v, 'f64')), ['then', ['drop', throwTypeErrorIR()]]]
}

// Integer array-index key: '3' → 3; rejects non-canonical and 2³²−1.
function arrayIndexKey(key) {
  const n = Number(key)
  const u = n >>> 0
  return String(u) === key && u !== 0xffffffff ? u : null
}

/** Write a (possibly relocated) f64 pointer back to its binding, honoring the
 *  same cell-vs-global-vs-local discipline as writeVar. Returns the store IR
 *  for the given f64 `ptr` expression; used as a callback by helpers that may
 *  relocate the array header (`__arr_set_idx_ptr`, `__arr_set_length`,
 *  `__arr_grow`, `__hash_set`). */
function persistBindingPtr(name, ptr) {
  // A staged receiver (emit/assignment.js stagedReference) holds what its
  // binding held as the reference was taken. The binding still naming that
  // block follows the move; one the right side rebound keeps its value.
  const bound = ctx.func.stagedBindings?.get(name)
  if (bound !== undefined) {
    const moved = temp('spm')
    return ['block',
      ['local.set', `$${moved}`, ptr],
      ['if', ['i64.eq', asI64(asF64(emit(bound))), ['i64.reinterpret_f64', ['local.get', `$${name}`]]],
        ['then', persistBindingPtr(bound, ['local.get', `$${moved}`])]],
      ['local.set', `$${name}`, ['local.get', `$${moved}`]]]
  }
  // A NaN-boxed pointer never lands in an i32-narrowed cell: cellTypes requires
  // intCertain (integer-valued defs only), and a binding that receives array/hash
  // pointers is never integer-certain — so the f64 width is always right here.
  if (ctx.func.boxed?.has(name)) {
    if (!capturedCellSave(name, null)) return ['f64.store', boxedAddr(name), ptr]
    // a cell a closure captured is saved before it names the grown storage (ir/vars.js capturedCellSave)
    const t = temp()
    return ['block', ['local.set', `$${t}`, ptr], cellSnap(ctx.func.boxed.get(name), ['local.get', `$${t}`]), ['f64.store', boxedAddr(name), ['local.get', `$${t}`]]]
  }
  if (isGlobal(name)) return ['global.set', `$${name}`, ptr]
  return ['local.set', `$${name}`, ptr]
}
/** Curried form for call sites that pass a persist callback. */
const persistBinding = name => ptr => persistBindingPtr(name, ptr)

/** Emit an ARRAY element write via `__arr_set_idx_ptr`. The helper may relocate
 *  the array header (capacity grow); `persist` writes the new pointer back to
 *  the receiver binding after it. Returns the stored value as the block result.
 *  An index proven inside the length stores in place at every tier: the header
 *  is left alone and the pointer stays. Any other index, in the speed tiers,
 *  stores in place where it is inside the length, so the call is only for an
 *  index at or past the end (`out[dst++] = v` filling an array it grew last
 *  round); the size tier calls the helper for it. `test` (missingTest) tests
 *  a receiver that may be missing once the value is evaluated.
 *  `key` says what the key is: 'index', an element index below 2^31 (keyIndex
 *  names it); 'wide', an element index that may pass 2^31, which saturates
 *  there, past every length an array reaches, so the helper's grow throws (an
 *  array holds fewer than 2^29 elements); 'num', any Number: the inline arm
 *  stores at the index it names inside the length (keyIndex: -1 for none,
 *  which no length holds), and the call (`__arr_set_num`, module/collection.js)
 *  takes the rest, an element past the length or the property any other
 *  Number names. */
function storeArrayPayload(arrExpr, idxNode, valueExpr, persist, inBounds = false, arrName = null, test = null, key = 'index') {
  const arrTmp = `${T}asi${freshId(ctx)}`
  const idxTmp = `${T}asj${freshId(ctx)}`
  const valTmp = `${T}asv${freshId(ctx)}`
  ctx.func.locals.set(arrTmp, 'f64')
  ctx.func.locals.set(idxTmp, 'i32')
  ctx.func.locals.set(valTmp, 'f64')
  const lean = !!ctx.transform.optimize?.leanRuntime
  const arrG = ['local.get', `$${arrTmp}`], idxG = ['local.get', `$${idxTmp}`], valG = ['local.get', `$${valTmp}`]
  const keyTmp = key === 'num' ? temp('ask') : null
  const helper = () => keyTmp
    ? (inc('__arr_set_num'), ['local.set', `$${arrTmp}`, ['call', '$__arr_set_num', ['i64.reinterpret_f64', arrG], ['local.get', `$${keyTmp}`], valG]])
    : (inc('__arr_set_idx_ptr'), ['local.set', `$${arrTmp}`, ['call', '$__arr_set_idx_ptr', ['i64.reinterpret_f64', arrG], idxG, valG]])
  // (a grown array moves: the binding takes the move after the call alone)
  const slow = () => persist && !inBounds ? [helper(), persist(arrG)] : [helper()]
  const index = keyTmp ? keyIndex(typed(['local.get', `$${keyTmp}`], 'f64'))
    : key === 'wide' && !(Array.isArray(idxNode) && idxNode[0] === 'f64.convert_i32_s') ? typed(['i32.trunc_sat_f64_s', asF64(idxNode)], 'i32')
    : keyIndex(typed(idxNode, 'f64'))
  // (an in-bounds store of a named binding reads the binding for its hop: no
  // temp, so a loop's hoist (optimize/licm.js presentPtr, hoistParamPtrOffset) can lift the hop)
  const direct = inBounds && arrName != null
  const body = [
    ...(direct ? [] : [['local.set', `$${arrTmp}`, arrExpr]]),
    ...(keyTmp ? [['local.set', `$${keyTmp}`, asF64(idxNode)]] : []),
    ['local.set', `$${idxTmp}`, index],
    ['local.set', `$${valTmp}`, valueExpr],
  ]
  if (test) body.push(test(direct ? cloneIR(arrExpr) : arrG))
  if (lean && !inBounds) body.push(...slow())
  else {
    const base = tempI32('asb'), baseG = ['local.get', `$${base}`]
    // (a binding the loop around saved for the reset ahead of it needs no snapshot test here: control-flow.js durableLoopArrays)
    const held = arrName != null ? ctx.func.refinements?.get(arrName) : null
    const saved = hasDurableReset() && !held?.saved && !madeByCall(arrName) ? [durableArrSnapNode(base, ['i64.reinterpret_f64', direct ? cloneIR(arrExpr) : arrG])] : []
    if (saved.length) inc('__durable_arr_snap')
    // (the size tier asks the offset of its helper, the speed tiers hop inline)
    const recv = typed(direct ? arrExpr : arrG, 'f64')
    const at = lean ? ptrOffsetIR(recv, VAL.ARRAY) : fwdOffsetIR(recv)
    // An index proven inside the length (type/canonical-bounds.js
    // inBoundsArrIdx) stores in place alone: the header stays, nothing grows,
    // and the element's address reads the hop (a hoist lifts it out of a loop whole).
    if (inBounds && !saved.length) body.push(ctx.abi.array.ops.store(at, idxG, valG))
    else body.push(['local.set', `$${base}`, at])
    if (inBounds && saved.length) body.push(...saved, ctx.abi.array.ops.store(baseG, idxG, valG))
    // (the arm that grows the array or names a property is the runtime's: a specialized loop's
    // copy leaves there, `slowElse`, optimize/specialize.js, and stores in place alone)
    else if (!inBounds) body.push(Object.assign(['if', ['i32.lt_u', idxG, lenWord(baseG)],
        ['then', ...saved, ctx.abi.array.ops.store(baseG, idxG, valG)],
        ['else', ...slow()]], { slowElse: true }))
  }
  body.push(['local.get', `$${valTmp}`])
  return block64(...body)
}

/** `arr[index] = value` where the receiver's length is fixed and holds the
 *  index (the summary's `lens`): nothing in the program grows or relocates the
 *  array, so the cell is at the raw base and the header is left alone. A
 *  receiver that may be missing throws as the store would; a durable array is
 *  saved for the reset before its first store of a round. */
function storeFixedElement(arr, index, valueExpr, nullable) {
  const held = typeof arr === 'string' ? ctx.func.refinements?.get(arr) : null
  const base = tempI32('fb'), recv = nullable && !held?.notNullish ? temp('fr') : null
  // A store of this block already saved the array (dispatch.js emitBlockBody).
  // (the pointer in a local where the save reads its aux: an array of raw Numbers logs a raw record)
  const snap = hasDurableReset() && !held?.saved && !madeByCall(arr)
  const pin = snap && !recv && numericArraysOn() ? temp('fp') : recv
  const saved = snap ? [durableArrSnapNode(base, pin ? ['i64.reinterpret_f64', ['local.get', `$${pin}`]] : null)] : []
  if (saved.length) { inc('__durable_arr_snap'); if (typeof arr === 'string') (ctx.func.savedStores ??= []).push(arr) }
  const ptr = pin ? typed(['local.get', `$${pin}`], 'f64') : asF64(emit(arr))
  if (recv && typeof arr === 'string') (ctx.func.checkedRecv ??= []).push(arr)
  return withTemp(valueExpr, t => [
    ...(recv ? [['local.set', `$${recv}`, asF64(emit(arr))], ['if', isNullish(ptr), ['then', ['drop', throwTypeErrorIR()]]]] : pin ? [['local.set', `$${pin}`, asF64(emit(arr))]] : []),
    ['local.set', `$${base}`, ['i32.wrap_i64', ['i64.and', ['i64.reinterpret_f64', ptr], ['i64.const', LAYOUT.OFFSET_MASK]]]],
    ...saved,
    markElem(ctx.abi.array.ops.store(['local.get', `$${base}`], index, ['local.get', `$${t}`]), arr, index),
    ['local.get', `$${t}`]])
}

/** The store of a loop that fills the array its function builds, the build's room reserved at
 *  its literal (reps.js builderCapacity): the cell's own store, and the length the stored index
 *  and one where the array is shorter (the loop fills from 0; a fill after it stores below a
 *  length it must not take back). The block is the function's own and never moves. */
function storeFilledElement(arr, index, valueExpr) {
  const base = tempI32('fb'), at = tempI32('fi')
  // (an array made at its built length, numeric-arrays.js builtCount: the cell's store alone)
  if (builtCount(arr) != null) return withTemp(valueExpr, t => [
    ['local.set', `$${base}`, ['i32.wrap_i64', ['i64.and', ['i64.reinterpret_f64', asF64(emit(arr))], ['i64.const', LAYOUT.OFFSET_MASK]]]],
    markElem(ctx.abi.array.ops.store(['local.get', `$${base}`], index, ['local.get', `$${t}`]), arr, index),
    ['local.get', `$${t}`]])
  return withTemp(valueExpr, t => [
    ['local.set', `$${base}`, ['i32.wrap_i64', ['i64.and', ['i64.reinterpret_f64', asF64(emit(arr))], ['i64.const', LAYOUT.OFFSET_MASK]]]],
    ['local.set', `$${at}`, index],
    markElem(ctx.abi.array.ops.store(['local.get', `$${base}`], ['local.get', `$${at}`], ['local.get', `$${t}`]), arr, index),
    ['if', ['i32.ge_u', ['local.get', `$${at}`], lenWord(['local.get', `$${base}`])],
      ['then', storeLen(['local.get', `$${base}`], ['i32.add', ['local.get', `$${at}`], ['i32.const', 1]])]],
    ['local.get', `$${t}`]])
}

/** Strict-mode guard for dynamic property writes — emitted in branches that
 *  fall through to `__dyn_set` or its key-kind dispatch. */
// A receiver a `delete` can reach (the summary's deletable shapes): a known
// shape marked deletable, a shape set with a deletable member, or a shape the
// summary cannot name. Its field stores keep the presence mask (`__dyn_set`).
function mayBeDeleted(obj) {
  const sum = ctx.summary
  if (!sum?.deletableSchema) return true
  const sid = ctx.schema.idOf(obj)
  if (sid != null) return sum.deletableSchema(sid)
  const shapes = sum.at(ctx.func.current).shapesOfExpr(obj)
  return !shapes || shapes.some(s => sum.deletableSchema(s))
}
// A name, or a member chain over one: reading it twice has no effect.
const isPureChain = (n) => typeof n === 'string' || (Array.isArray(n) && (n[0] === '.' || n[0] === '?.') && typeof n[2] === 'string' && isPureChain(n[1]))
// (`advise` false: a known array under a Number, whose element arm stores
// inline and whose property arm, the only dynamic one, is out of line)
function ensureDynSetAllowed(arr, advise = true) {
  const arrLabel = exprText(arr) ?? '<expr>'
  if (advise) warnDeopt('deopt-dyn-write', `dynamic property write \`${arrLabel}[…] = …\` couldn't resolve a static type — it falls back to a runtime hash store (~2× slower than a typed/slot write, far worse in a hot loop). Use a literal key, a numeric typed-array index, or a Map for genuinely dynamic keys.`)
  if (!strictCode()) return
  err(`strict mode: dynamic property assignment \`${arrLabel}[<expr>] = ...\` falls back to __dyn_set. Use a literal key or known array/typed-array numeric index, or pass { strict: false }.`)
}

/** Last-resort dynamic property write through `__dyn_set`. Receiver-value contract:
 *  a HASH local dictWalkI32 proved i32-lean (ctx.func.i32HashLocals — every read
 *  bitwise-coerced, every write discarded; see analyze.js) stores its VALUES as raw
 *  i32 bits in the slot's low 32 bits, not NaN-boxed f64 — the read fast path
 *  (module/array.js's i32HashLocals arm) does a bare `i32.wrap_i64` with no
 *  unboxing. trySlotUpdate (slot-update.js) honors this for `o[k]=f(o[k])`
 *  writes; a PLAIN write `o[k]=v` (no self-read, so RMW fusion declines) used to
 *  fall through here and box `v` as f64 regardless — write/read format mismatch,
 *  silently truncating every stored value to its low 32 bits reinterpreted as
 *  raw int (`o[k]=7` unreadable: __hash_get_local_h under `i32.wrap_i64` sees the
 *  f64 box's low word, 0). Every write path for an i32-lean receiver must agree
 *  with the read's raw-i32 contract, so this is the single choke point (dynSetCall
 *  is also step 7b's HASH fallback) that applies it uniformly. */
function dynSetCall(arr, keyExpr, valueExpr, receiver = null) {
  ensureDynSetAllowed(arr)
  if (valTypeOf(arr) == null) demandHostReceiver()
  const setter = valTypeOf(arr) === VAL.HASH ? '__hash_set_value' : '__dyn_set'
  inc(setter)
  // A computed key can name `length` or an index and relocate an array.
  // Like the numeric writer, refresh its binding after the dynamic setter;
  // own-current reads rely on every grow doing this. The key/value may have
  // rebound a non-owned receiver, in which case that newer binding wins.
  if (typeof arr === 'string' && valTypeOf(arr) === VAL.ARRAY) {
    const recvTmp = temp('dsa'), valTmp = temp('dsv')
    const recv = typed(['local.get', `$${recvTmp}`], 'f64')
    // (the pointer rebuilt keeps its aux: ARRAY_RAW where the binding's cell keeps raw Numbers, which names every array it holds)
    const persist = persistBindingPtr(arr, mkPtrIR(PTR.ARRAY, numericArrayExpr(arr) ? ARRAY_RAW : 0, fwdOffsetIR(recv)))
    return block64(
      ['local.set', `$${recvTmp}`, receiver ?? asF64(emit(arr))],
      ['local.set', `$${valTmp}`, ['f64.reinterpret_i64', ['call', `$${setter}`, asI64(recv), asI64(keyExpr), asI64(valueExpr)]]],
      repOf(arr)?.ownCurrent ? persist
        : ['if', ['i64.eq', asI64(asF64(emit(arr))), asI64(recv)], ['then', persist]],
      ['local.get', `$${valTmp}`])
  }
  if (typeof arr === 'string' && ctx.func.i32HashLocals?.has(arr)) {
    const valTmp = temp()
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${valTmp}`, valueExpr],
      ['drop', ['call', `$${setter}`, asI64(receiver ?? emit(arr)), asI64(keyExpr),
        ['i64.extend_i32_u', asI32(typed(['local.get', `$${valTmp}`], 'f64'))]]],
      ['local.get', `$${valTmp}`]], 'f64')
  }
  return typed(['f64.reinterpret_i64', ['call', `$${setter}`, asI64(receiver ?? emit(arr)), asI64(keyExpr), asI64(valueExpr)]], 'f64')
}

/** Keys outside the nonnegative word-index domain retain ToPropertyKey. */
function dispatchByKeyKind(arr, keyExpr, valueExpr, numericIR) {
  ensureDynSetAllowed(arr)
  ctx.module.include('collection')
  const objTmp = temp('dko'), keyTmp = temp()
  const receiver = typed(['local.get', `$${objTmp}`], 'f64')
  return block64(
    ['local.set', `$${objTmp}`, asF64(emit(arr))],
    ['local.set', `$${keyTmp}`, keyExpr],
    ['if', ['result', 'f64'], ['i32.lt_s', keyIndex(typed(['local.get', `$${keyTmp}`], 'f64')), ['i32.const', 0]],
      ['then', dynSetCall(arr, typed(['local.get', `$${keyTmp}`], 'f64'), valueExpr, receiver)],
      ['else', numericIR(['local.get', `$${keyTmp}`], receiver)]])
}

/** Outlined runtime element store for an opaque receiver. The helper owns the
 * ARRAY relocation, packed TypedArray width and ordinary own-property storage;
 * keeping that fork out of a hot loop also gives the
 * Float64 unswitch one canonical call shape to eliminate. */
function emitPolymorphicElementStore(arrExpr, index, valueExpr, valueDomain, persist, mayBeObject) {
  if (mayBeObject) demandHostReceiver()
  ctx.module.include('typedarray')
  setLinkDemand('typedarray')
  setLinkDemand('typedRuntime')
  if (valueDomain !== 2) inc('__typed_set_idx_tagged')
  const runtimeStore = mayBeObject ? '__arr_typed_obj_set_idx' : '__arr_typed_set_idx'
  if (mayBeObject) ctx.module.include('collection')
  inc(runtimeStore)
  const objTmp = temp('asu'), idxTmp = tempI32('asi'), ptrTmp = temp('asp'), valTmp = temp()
  return block64(
    ['local.set', `$${objTmp}`, asF64(arrExpr)],
    ['local.set', `$${idxTmp}`, keyIndex(index)],
    ['local.set', `$${valTmp}`, valueExpr],
    ['local.set', `$${ptrTmp}`, ['call', `$${runtimeStore}`,
      ['i64.reinterpret_f64', ['local.get', `$${objTmp}`]],
      ['local.get', `$${idxTmp}`], ['local.get', `$${valTmp}`],
      ['i32.const', valueDomain]]],
    ...(persist ? [persist(['local.get', `$${ptrTmp}`])] : []),
    ['local.get', `$${valTmp}`])
}

/** Element assignment: `arr[idx] = val`. Linear strategy chain — first match wins.
 *  Order matters: literal-key fast paths shadow generic stores; SRoA shadow before
 *  schema; typed-array element write before generic f64.store. */
export { persistBindingPtr }

/** A store that wrote numbers into cells its receiver had already: it hands the
 *  receiver nothing a call made and allocates nothing, so its site lowers no
 *  escape flag (emit/dispatch.js). */
const inPlace = (ir) => { ir.inPlace = true; return ir }

/** In-place replace-store: `arr[i] = {lit}` at a site the whole-program alias
 *  sweep proved safe (src/compile/inplace-store.js) overwrites the OLD
 *  element's payload slots instead of allocating a fresh object — the
 *  immutable-update idiom's per-step allocation churn goes to zero. Runtime
 *  guard: the old element's box must carry OBJECT tag + this literal's
 *  schemaId (one masked i64 compare — the emitSchemaSlotGuarded pattern);
 *  anything else (UNDEF from an out-of-bounds read, an alien schema, a
 *  non-object) takes the generic fresh-alloc arm, so semantics stay bit-exact.
 *  Literal values spill to temps FIRST — they may read the old element
 *  (`arr[i] = { x: p.y, y: p.x }` swaps). Fast-arm result is the old box:
 *  in place, the old object IS the new object (the array store is elided). */
function tryInplaceReplaceStore(arr, idx, val) {
  if (!Array.isArray(val) || val[0] !== '{}' || typeof arr !== 'string') return null
  // content key — see scanInplaceStores: node identity doesn't survive the
  // per-function body transforms between the sweep and emit
  const key = inplaceKey(arr, val)
  const entry = ctx.schema.inplaceStores?.get(key)
  if (!entry) return null
  if (valTypeOf(arr) !== VAL.ARRAY) return null
  const idxNumeric = valTypeOf(idx) === VAL.NUMBER && isPresentNumber(ctx, idx)
  if (!idxNumeric) return null
  const parsed = staticObjectProps(val.slice(1))
  if (!parsed || !parsed.values.every(v => valTypeOf(v) === VAL.NUMBER)) return null
  const sid = ctx.schema.register(parsed.names, parsed.brand)
  const schema = ctx.schema.list?.[sid]
  const ops = ctx.abi.object?.ops
  if (!schema || !ops) return null
  // Target-binding reuse (sweep-proven): the tracked alias `const p = arr[i]`
  // IS the current element — skip the `__arr_idx` re-read (forwarding follow +
  // bounds check per store) and guard/overwrite through the binding directly.
  const aliasOk = entry.alias && typeof idx === 'string' && idx === entry.idx
    && !ctx.func.boxed?.has(entry.alias)
  const aliasType = aliasOk ? ctx.func.locals.get(entry.alias) : null
  const vTs = parsed.values.map(() => temp('ipv'))
  const slots = parsed.names.map(nm => schema.indexOf(nm))
  // Strongest form: unboxablePtrs already narrowed the alias to a raw OBJECT
  // pointer of THIS schema — the runtime guard is statically discharged, the
  // whole store is bare slot overwrites (the immutable-update idiom's floor:
  // spill values, N stores, done).
  if (aliasType === 'i32' && repOf(entry.alias)?.ptrKind === VAL.OBJECT
      && (ctx.schema.vars.get(entry.alias) ?? repOf(entry.alias)?.schemaId) === sid) {
    // The alias came from `arr[idx]`; an index nobody proved in-bounds reads
    // `undefined` past the length, which the raw pointer carries as 0. A
    // store through it would write address 0 and never extend the array: the
    // in-place stores run only behind a non-null test, and a miss takes the
    // generic store (fresh object, array-extend) — the same JS result at every
    // tier. A proven read needs no test.
    const provenRead = (typeof idx === 'string' && inBoundsArrIdx(ctx).has(arr + '\x00' + idx))
      || (repOf(arr)?.arrayLen != null && typedIdxProven(arr, idx))
    const spill = parsed.values.map((v, i) => ['local.set', `$${vTs[i]}`, storedValue(v)])
    const stores = slots.map((slot, i) => ops.store(['local.get', `$${entry.alias}`], slot, ['local.get', `$${vTs[i]}`]))
    const ptr = mkPtrIR(PTR.OBJECT, sid, ['local.get', `$${entry.alias}`])
    if (provenRead) return inPlace(typed(['block', ['result', 'f64'], ...spill, ...stores, ptr], 'f64'))
    inc('__alloc_hdr')
    const hT = tempI32('iph'), kT = tempI32('ipk'), aTb = temp('ipa')
    const miss = ['block', ['result', 'f64'],
      ['local.set', `$${aTb}`, asF64(emit(arr))],
      ['local.set', `$${kT}`, emitIndex(idx)],
      ['local.set', `$${hT}`, ['call', '$__alloc_hdr', ['i32.const', 0], ['i32.const', ops.allocSlots(schema.length)]]],
      ...slots.map((slot, i) => ops.store(['local.get', `$${hT}`], slot, ['local.get', `$${vTs[i]}`])),
      storeArrayPayload(typed(['local.get', `$${aTb}`], 'f64'), ['f64.convert_i32_s', ['local.get', `$${kT}`]],
        mkPtrIR(PTR.OBJECT, sid, ['local.get', `$${hT}`]), persistBinding(arr))]
    return typed(['block', ['result', 'f64'], ...spill,
      ['if', ['result', 'f64'], ['local.get', `$${entry.alias}`],
        ['then', ...stores, ptr],
        ['else', miss]]], 'f64')
  }
  const reuse = aliasOk && aliasType === 'f64' ? ['local.get', `$${entry.alias}`] : null
  inc('__alloc_hdr')
  if (!reuse) inc('__arr_idx')
  const kT = tempI32('ipk'), eT = temp('ipe'), oT = tempI32('ipo'), hT = tempI32('iph'), aTb = temp('ipa')
  const bitsE = () => ['i64.reinterpret_f64', ['local.get', `$${eT}`]]
  const fast = ['block', ['result', 'f64'],
    ['local.set', `$${oT}`, ['i32.wrap_i64', bitsE()]],
    ...slots.map((slot, i) => ops.store(['local.get', `$${oT}`], slot, ['local.get', `$${vTs[i]}`])),
    ['local.get', `$${eT}`]]
  const slow = ['block', ['result', 'f64'],
    ['local.set', `$${hT}`, ['call', '$__alloc_hdr', ['i32.const', 0], ['i32.const', ops.allocSlots(schema.length)]]],
    ...slots.map((slot, i) => ops.store(['local.get', `$${hT}`], slot, ['local.get', `$${vTs[i]}`])),
    storeArrayPayload(typed(['local.get', `$${aTb}`], 'f64'), ['f64.convert_i32_s', ['local.get', `$${kT}`]],
      mkPtrIR(PTR.OBJECT, sid, ['local.get', `$${hT}`]), persistBinding(arr))]
  // JS member-store order: GetValue(base), then the property key, then the RHS
  // values — `a[i++] = {x: i}`'s x must see the incremented i while the store
  // still lands at the old index (caught by a differential probe; the values-
  // first order shipped that divergence at every optimize level).
  return typed(['block', ['result', 'f64'],
    ['local.set', `$${aTb}`, asF64(emit(arr))],
    ['local.set', `$${kT}`, emitIndex(idx)],
    ...parsed.values.map((v, i) => ['local.set', `$${vTs[i]}`, storedValue(v)]),
    ['local.set', `$${eT}`, reuse ?? ['call', '$__arr_idx', ['i64.reinterpret_f64', ['local.get', `$${aTb}`]], ['local.get', `$${kT}`]]],
    ['if', ['result', 'f64'],
      ['i64.eq',
        ['i64.and', bitsE(), ['i64.const', '0xFFFFFFFF00000000']],
        ['i64.const', i64Hex(BigInt(encodePtrHi(PTR.OBJECT, sid)) << 32n)]],
      ['then', fast],
      ['else', slow]]], 'f64')
}

/** structInline Array<S> wholesale element replace `a[i] = {S-literal}` — K
 *  f64 cell stores into the element's inline cells: no allocation, no box
 *  read, no identity guard (cells cannot hold aliens — the layout is fixed by
 *  structInlinePass's whole-program proof, which accepted this store via
 *  the inplace sweep's alias-liveness + reuse verdicts).
 *
 *  Evaluation order (JS: member target before RHS): the index and — on the
 *  non-cursor path — the receiver box spill FIRST, then the slot values (they
 *  may read the old element's fields: `a[i] = {x: p.y, y: p.x}` swaps).
 *
 *  Bounds: admission proves the saved element present, or requires an
 *  unconditional projection before replacement that throws if it is absent:
 *  either way the element the cursor read exists when the store runs. Nothing
 *  between them calls or writes the array or the index (the sweep's reuse,
 *  inplace-store.js), and such an array never shrinks (no method but push, no
 *  length write), so a store through the cursor replaces its cell untested; one
 *  through the receiver's box takes one `cellIdx < physLen` u-compare. Thus a
 *  completed RHS can only replace a cell; appends and side-property writes keep
 *  the boxed layout and its generic store. No grow call exists in the arm, so
 *  loop-invariant base hoists stay sound.
 *
 *  Address: with the sweep's target-binding reuse, the cursor IS the cell
 *  address — base derives as `cursor − cellIdx*8` (pure arith); otherwise via
 *  __ptr_offset on the spilled box. */
function tryStructInlineReplaceStore(arr, idx, val) {
  if (typeof arr !== 'string') return null
  const sid = inlineArraySid(arr)
  if (sid == null) return null
  const schema = ctx.schema.list[sid]
  const fields = structLiteralFields(val, sid)
  // structInlinePass accepted every store site for this sid — a shape this
  // arm cannot lower here means the phases disagree; never fall through to a
  // boxed store on cell memory.
  if (!fields) err(`structInline replace-store expects { ${schema.join(', ')} } literal`)
  const void_ = ctx.func._expect === 'void'
  const K = schema.length
  const packed = ctx.schema.inlineCellI32?.has(sid)
  const cpe = structInline(K, packed).cpe   // physical 8-byte cells per element
  const ops = packed ? packedI32.ops : ctx.abi.object.ops
  const entry = ctx.schema.inplaceStores?.get(inplaceKey(arr, val))
  // Cursor reuse under the same conditions as tryInplaceReplaceStore's
  // strongest form: the tracked alias is an unboxed i32 OBJECT pointer of this
  // schema reading the same index — for the inline carrier that IS the cell
  // address (array.js '[]' structInline arm).
  const alias = entry?.alias && typeof idx === 'string' && idx === entry.idx &&
    !ctx.func.boxed?.has(entry.alias) && ctx.func.locals.get(entry.alias) === 'i32' &&
    repOf(entry.alias)?.ptrKind === VAL.OBJECT &&
    (ctx.schema.vars.get(entry.alias) ?? repOf(entry.alias)?.schemaId) === sid
    ? entry.alias : null
  const kT = tempI32('sik'), cT = tempI32('sic'), bT = tempI32('sib'), aT = tempI32('sia')
  const vTs = fields.map(() => packed ? tempI32('siv') : temp('siv'))
  const boxT = alias ? null : temp('sit')
  if (!alias) inc('__ptr_offset')
  const cellIdx = cpe === 1 ? ['local.get', `$${kT}`] : ['i32.mul', ['local.get', `$${kT}`], ['i32.const', cpe]]
  const body = [
    ['local.set', `$${kT}`, emitIndex(idx)],
    ...(boxT ? [['local.set', `$${boxT}`, asF64(emit(arr))]] : []),
    // packed values are int32-exact by the slotI32Certain census. Non-packed
    // cells: CARRIER PROGRAM §15/§16 — the same per-schema slotBigintBoxedBySid
    // fact the other three write sites use (module/object.js construction/
    // spread, this function's own dot-assign branches), not an unconditional
    // storedValue. structInline element writes have their OWN dedicated read
    // arm (emitSchemaSlotRead, module/core.js, reached via the `.cellI32`/
    // ptrAux-tagged cursor path in emitPropAccess) — pairing this write with
    // that SAME fact is what makes the read side's unconditional unbox sound
    // for an inline-array element exactly as it is for a standalone `{S}`
    // object of the same schema (structInline's own analysis note: standalone
    // objects of a structInline-eligible schema are independent and can
    // coexist). No-op under CARRIER_BOX=off (byte-identical either way).
    ...fields.map((v, i) => ['local.set', `$${vTs[i]}`, packed ? asI32(emit(v))
      : storedFieldValue(v, sid, schema[i])]),
    ['local.set', `$${cT}`, cellIdx],
    ['local.set', `$${bT}`, alias
      ? ['i32.sub', ['local.get', `$${alias}`], ['i32.shl', ['local.get', `$${cT}`], ['i32.const', 3]]]
      : ['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${boxT}`]]]],
  ]
  const inBounds = ['i32.lt_u', ['local.get', `$${cT}`],
    lenWord(['local.get', `$${bT}`])]
  const stores = [
    ['local.set', `$${aT}`, ['i32.add', ['local.get', `$${bT}`], ['i32.shl', ['local.get', `$${cT}`], ['i32.const', 3]]]],
    ...fields.map((v, i) => ops.store(['local.get', `$${aT}`], i, ['local.get', `$${vTs[i]}`])),
  ]
  const numbers = packed || fields.every(v => valTypeOf(v) === VAL.NUMBER)
  const stored = (ir) => numbers ? inPlace(ir) : ir
  if (void_) return stored(typed(['block', ...body, ...(alias ? stores : [['if', inBounds, ['then', ...stores]]])], 'void'))
  // Value position is analyzer-poisoned (sweep candidates are statement-only);
  // belt for exotic statement shapes: yield the element as a boxed pointer —
  // under the inline carrier the cell address IS the object identity. A
  // PACKED cell address cannot be boxed (slot reads through a box assume f64
  // cells), so the phases disagreeing there is a compile error, not bytes.
  if (packed) err('structInline packed replace-store in value position — structInlinePass must poison this shape')
  if (alias) return stored(typed(['block', ['result', 'f64'], ...body, ...stores, mkPtrIR(PTR.OBJECT, sid, ['local.get', `$${aT}`])], 'f64'))
  return stored(typed(['block', ['result', 'f64'], ...body,
    ['if', ['result', 'f64'], inBounds,
      ['then', ...stores, mkPtrIR(PTR.OBJECT, sid, ['local.get', `$${aT}`])],
      ['else', undefExpr()]]], 'f64'))
}

// A store on a primitive throws in strict code (every jz module is strict):
// the receiver, the key and the value evaluate, then the TypeError. A receiver
// the summary proves a Number, String, Boolean or BigInt (or nullish) throws
// here; a receiver that may also be an object decides in __dyn_set.
const PRIMITIVE_TAGS = summaryBitOf(K.NUMBER) | summaryBitOf(K.STRING) | summaryBitOf(K.BOOL) | summaryBitOf(K.BIGINT)
function primitiveStore(obj, key, val) {
  const view = ctx.summary?.at(ctx.func.current)
  let k = view?.kindOfExpr(obj)
  // A staged reference is an emitter temp outside the source summary. Its
  // existing value-kind overlay still proves a primitive target. What the
  // summary holds, a binding or an expression, is what it says, any value
  // included: the value type a method's name suggests (`ops.charCodeAt(i)`,
  // a String's) proves nothing to throw on.
  const outside = !view || typeof obj === 'string' && view.keyOfName(obj) === null
  if (outside && (k == null || k === 0 || summaryTagOf(k) === K.ANY)) k = kindOfVal(valTypeOf(obj))
  if (summaryTagOf(k) === K.ANY) return null
  const tags = summaryTagsOf(k) & ~SUMMARY_NULL_BITS
  if (!tags || (tags & ~PRIMITIVE_TAGS)) return null
  ctx.runtime.throws = true
  const code = errorCodeLiteral(ERR.PRIMITIVE_PROPERTY)
  const converts = key != null && !primitiveKind(ctx.summary?.at(ctx.func.current), key)
  const recv = converts ? temp('pr') : null, heldKey = converts ? temp('pk') : null
  if (converts) inc('__to_key')
  return typed(['block', ['result', 'f64'],
    recv ? ['local.set', `$${recv}`, asF64(emit(obj))] : ['drop', asF64(emit(obj))],
    ...(key == null ? [] : [heldKey ? ['local.set', `$${heldKey}`, storedValue(key)] : ['drop', asF64(emit(key))]]),
    ['drop', storedValue(val)],
    // PutValue rejects a nullish base first. Other primitives still perform
    // ToPropertyKey, whose user code/error precedes the strict write error.
    ...(converts ? [['if', ['i32.eqz', isNullish(typed(['local.get', `$${recv}`], 'f64'))], ['then',
      ['drop', ['call', '$__to_key', ['i64.reinterpret_f64', ['local.get', `$${heldKey}`]]]]]]] : []),
    ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', code]]],
    ['throw', '$__jz_err', ['f64.const', code]]], 'f64')
}

// Host property reads copy ordinary arrays. Keep the mutated copy on its
// captured owner; native containers already share their storage.
function externalFieldWriteback(obj, prop, value) {
  if (ctx.transform.targetProfile.envImports) setLinkDemand('external')
  inc('__hash_set')
  const owner = asF64(emit(obj))
  return ['if', ptrTypeEq(owner, PTR.EXTERNAL), ['then',
    ['drop', ['call', '$__hash_set', asI64(owner), asI64(emit(['str', prop])), asI64(emit(value))]]]]
}

export function emitElementAssign(arr, idx, val, node = null) {
  const out = emitElementStore(arr, idx, val, node)
  const owner = ctx.func.externalFieldRefs?.get(arr)
  if (!owner) return out
  const post = externalFieldWriteback(owner[0], owner[1], arr)
  if (out?.type === 'void') return typed(['block', out, post], 'void')
  const result = temp('ear')
  return block64(['local.set', `$${result}`, asF64(out)], post, ['local.get', `$${result}`])
}

function emitElementStore(arr, idx, val, node) {
  const prim = primitiveStore(arr, idx, val)
  if (prim) return prim
  const indexRange = intExprRange(idx)
  // Canonical array loops prove an element key even on tiers that skip the
  // interval solve. An ordinary array's wasm32 cells also bound it below i32.
  // (a key of the counter, `out[o + 2]` under `const o = i * 6`, by its node: idxKey)
  // (or one whose range is inside the length the array was built to, summary/query.js steadyLenOf: nothing grows it
  // there, and the block, which may have moved while it was built, is where the store's hop finds it)
  // (but for the store that fills the array, which makes that length: summary/query.js arrayFill)
  const view = ctx.summary?.at(ctx.func.current), built = typeof arr === 'string' && !(node != null && view?.arrayFill(node)) ? view?.steadyLenOf(arr) : null
  const boundedArray = typeof arr === 'string' && valTypeOf(arr) === VAL.ARRAY && (inBoundsArrIdx(ctx).has(idxKey(arr, idx)) ||
    built != null && indexRange != null && indexRange[0] >= 0 && indexRange[1] < built)
  const whole = isPresentNumber(ctx, idx) && wholeKey(idx)
  const indexOnly = whole && (boundedArray || indexRange != null && indexRange[0] >= 0 && indexRange[1] <= 0x7fffffff)
  // An array index past 2^31 too, below 2^32 - 1 (storeArrayPayload 'wide')
  const arrayIndex = indexOnly || whole && indexRange != null && indexRange[0] >= 0 && indexRange[1] <= 0xfffffffe
  // Static object fields, array length and a name some accessor has use the same
  // carrier, setter and resize semantics as dot syntax, including expression receivers.
  if (isLiteralStr(idx) && (idx[1] === 'length' || ctx.transform.accessorNames?.has(idx[1]) && arrayIndexKey(idx[1]) == null ||
    ctx.summary?.at(ctx.func.current).objectSidOfExpr(arr) != null)) return emitPropertyAssign(arr, idx[1], val)
  // 0. `obj.prop[idx] = val` where `obj`'s type is fully unknown (so `obj`
  // could be a host EXTERNAL object at runtime) — `__ext_get` (interop.js)
  // always re-marshals a FRESH, disconnected copy of a container-valued
  // property (`wrapVal` deep-copies an array into fresh wasm memory, no
  // identity preserved with the host), so an index-write through THAT read —
  // whichever branch below performs it — mutates a copy nobody keeps; the
  // host object's own property is never touched, and a later read starts
  // over from the original, unmutated value. Recurse first with `arr`
  // replaced by a temp holding the (already-read) property value: every
  // existing branch (ARRAY/TYPED/HASH/OBJECT/polymorphic) applies to it
  // unchanged, including array-grow relocation (persistBinding keeps the temp
  // current). Then write the (possibly-relocated) mutated container back onto
  // the SAME property via `__hash_set` — the same general dynamic-property-set
  // primitive a plain `obj.prop = val` on an unknown-type receiver already
  // uses below. Only EXTERNAL owners need this write-back: native property
  // reads already share storage, and invoking their setters would be wrong.
  // `mem.read` (interop.js)
  // already recursively decodes an ARRAY pointer back to a real JS array on
  // the host side, so this round-trips correctly, including one level of
  // array-of-arrays nesting.
  if (Array.isArray(arr) && arr[0] === '.' && typeof arr[2] === 'string' && valTypeOf(arr[1]) == null) {
    const [, obj, prop] = arr
    const objTmp = temp('eao'), arrTmp = temp('eaf'), resultTmp = temp('ear')
    holds(objTmp, obj)
    ctx.func.locals.set(objTmp, 'f64')
    ctx.func.locals.set(arrTmp, 'f64')
    ctx.func.locals.set(resultTmp, 'f64')
    const storeIR = emitElementAssign(arrTmp, idx, val)
    return block64(
      ['local.set', `$${objTmp}`, asF64(emit(obj))],
      ['local.set', `$${arrTmp}`, asF64(emit(['.', objTmp, prop]))],
      ['local.set', `$${resultTmp}`, storeIR],
      externalFieldWriteback(objTmp, prop, arrTmp),
      ['local.get', `$${resultTmp}`])
  }
  // structInline receivers first: once structInlinePass committed the sid
  // to the inline-cell layout, a boxed store (generic/inplace paths below)
  // would corrupt cell memory — this arm is the only sound lowering.
  const sIn = tryStructInlineReplaceStore(arr, idx, val)
  if (sIn) return sIn
  const rmw = trySlotUpdate(arr, idx, val)
  if (rmw) return rmw
  const inplace = indexOnly && (ctx.transform.optFlags & OPTF.inplaceStore) ? tryInplaceReplaceStore(arr, idx, val) : null
  if (inplace) return inplace
  // SRoA flat object/array: `o['k'] = x` / `a[2] = x` → `local.set $o#i` (no
  // heap store). Checked EARLY, before keyExpr/valueExpr below, so `val`
  // emits exactly once, in the slot's own carrier (bridge.js
  // flatStoredValue: a BigInt raw only in a slot of BigInts alone). Key resolution
  // mirrors the original `litKey ?? staticIndexKey(idx)` fallback chain
  // exactly (a literal string key, else a static property key for an
  // OBJECT-typed receiver, else a bare integer index) — `litKey` itself is
  // computed further below only for the OTHER (non-flat) branches.
  if (typeof arr === 'string' && ctx.func.flatObjects?.has(arr)) {
    const fo = ctx.func.flatObjects.get(arr)
    const flatLitKey = isLiteralStr(idx) ? idx[1] : lookupValType(arr) === VAL.OBJECT ? staticPropertyKey(idx) : null
    const flatKey = flatLitKey != null ? flatLitKey : staticIndexKey(idx)
    const fi = flatKey != null ? fo.names.indexOf(flatKey) : -1
    if (fi >= 0) return withTemp(flatStoredValue(arr, flatKey, val), t => [
      ['local.set', `$${arr}#${fi}`, ['local.get', `$${t}`]],
      ['local.get', `$${t}`]])
  }
  // _expect is clobbered by every sub-emit() — capture statement-position hint
  // up front so the typed-array element-write path can elide the value materialize.
  const void_ = ctx.func._expect === 'void'
  const keyType = valTypeOf(idx)
  const numericKey = keyType === VAL.NUMBER && isPresentNumber(ctx, idx)
  // Only proved element indices bypass property-key dispatch. A numeric
  // payload can be fractional, negative, wide or absent.
  const useRuntimeKeyDispatch = (!numericKey || !indexOnly && valTypeOf(arr) !== VAL.TYPED) && keyType !== VAL.STRING
  if ((!numericKey || useRuntimeKeyDispatch) && (valTypeOf(arr) === VAL.TYPED || valTypeOf(arr) == null)) {
    ctx.module.include('typedarray')
    ctx.module.include('collection')
    ctx.module.include('string')
    setLinkDemand('typedProperties')
  }
  // storedValue (not asF64(emit(idx))): the universal computed-key emit site
  // feeding $__dyn_set — an 18th unswept MECHANISM A site (.work/archive/todo.md
  // §deletion-sweep). storedValue already returns f64-typed IR in every
  // branch, so no asF64 wrap is needed; the non-ambiguous fallback
  // (carrierF64) is byte-identical to the asF64(emit(idx)) call it replaces.
  const keyExpr = storedValue(idx)
  // Boxed-bool-aware: `o[k] = false` through every receiver path (slot, SRoA,
  // array payload, __dyn_set) keeps boolean identity. The one representation-
  // sensitive consumer is the typed-array route — __typed_set_idx ToNumbers
  // NaN-boxed values (spec ToNumber for typed element writes), so a boxed
  // bool stores 0/1 there, never raw atom bits.
  //
  // An array element is a tagged slot whatever the census says of the
  // array's elements: a BigInt is stored boxed here as by push/unshift/
  // fill/map (the plan's storage-write edge), and every read of it unboxes
  // at its i64 consumer (ir/bigint.js readI64MayUnbox, isTaggedElemRead).
  // BigInt retirement Slice 1 (.work/archive/bigint-retirement-design.md §4): a
  // PROVEN TYPED receiver (BigInt64Array/BigUint64Array, `lookupValType(arr)
  // === 'typed'`, mirroring branch 5's own proven-ctor check below) is the
  // design's own explicit exemption — "each element's kind is fixed by the
  // array's ctor at every read... needs no boxing today and needs none
  // after retirement either." `valueExpr` is computed here, BEFORE branch 5
  // decides whether it even needs it (its own fast path — ctx.core.emit
  // ['.typed:[]='] — re-emits `val` independently and never reads
  // `valueExpr` at all) — so an unconditional `storedValue` here would
  // refuse to compile `arr[0] = BigInt(x)` for a freshly-constructed,
  // statically-known BigInt64Array even though nothing ambiguous is
  // happening. `storedValueNarrow` never fires for an inline expression,
  // only for a bare name independently proven boxed elsewhere.
  const arrProvenTyped = numericKey && valTypeOf(arr) === VAL.TYPED && plannedTypedStorageInfo(ctx, arr) != null
  // An array whose elements are raw Numbers (compile/numeric-arrays.js) takes the value's bits as they are.
  const valueExpr = arrProvenTyped || numericKey && numericArrayExpr(arr) ? storedValueNarrow(val) : storedValue(val)
  // A runtime-typed destination needs a self-describing value. A definite
  // BigInt source the plan does not cover may stay raw, so materialize the
  // PTR.BIGINT tag specifically for the polymorphic typed writer. A source the
  // plan covers arrives tagged through storedValue: boxed by its edge (BOX) or
  // by its producer (KEEP, a mixed sum's runtime BigInt arm), never twice.
  const valueVT = valTypeOf(val)
  const valueDomain = valueVT === VAL.NUMBER ? 2 : valueVT === VAL.BIGINT ? 1 : valueVT != null ? 0 : -1
  const taggedValueExpr = () => valueVT === VAL.BIGINT &&
      representationStorageWriteAction(ctx, val) === REP_EDGE_REJECT
    ? boxBigInt(asI64(valueExpr)) : valueExpr
  const runtimeTypedValueExpr = taggedValueExpr
  // dyn-closure-tables.js: `arr[idx] = val` into a proven-safe candidate closure
  // table — record this write's provenance (direct closure literal, or a call
  // to a function resolveDynFnTables can later prove is a closure factory) for
  // the program-wide same-body devirt proof. A no-op for every other array.
  // Staging changes the runtime receiver to a saved temporary, but this is
  // still the original source write for the all-writers census.
  const tableName = typeof node?.[1] === 'string' ? node[1] : arr
  if (typeof tableName === 'string' && ctx.scope.dynFnTableCandidates?.has(tableName))
    recordDynFnTableWrite(tableName, val, valueExpr)
  // Closure-TABLE call-site PARAM lattice, IMPERATIVE-CONSTRUCTION class
  // (dyn-closure-tables.js scanImperativeClosureTableLatticeCandidates):
  // this write's emitted value IS the member resolveClosureTableParamLattice
  // merges call-site evidence into.
  if (typeof tableName === 'string' && ctx.scope.imperativeClosureTableLatticeCandidates?.has(tableName))
    recordImperativeClosureTableWrite(tableName, valueExpr)
  // Literal string key, or schema-known object receiver with a static key expression.
  const litKey = isLiteralStr(idx) ? idx[1]
    : typeof arr === 'string' && lookupValType(arr) === VAL.OBJECT ? staticPropertyKey(idx)
    : null

  // 1. SRoA flat object/array — moved above (before keyExpr/valueExpr) so
  // `val` emits once through storedValueNarrow instead of the shared
  // storedValue; see that early check's own comment.
  // 2. Schema field literal key → direct payload-slot write. The slot is the
  // field's only home (module/collection.js buildObjectSchemaSetArm): a
  // dynamic read finds it through the schema arm.
  if (litKey != null && typeof arr === 'string' && ctx.schema.slotOf) {
    const slot = ctx.schema.slotOf(arr, litKey)
    if (slot >= 0 && !(ctx.types.anyDelete && mayBeDeleted(arr))) {
      const va = emit(arr), test = missingTest(arr, va)
      return withTemp(valueExpr, t => [
        ...(test ? [test(cloneIR(asF64(va)))] : []),
        storeObjectField(ptrOffsetIR(asF64(va), lookupValType(arr) || VAL.OBJECT), slot, ['local.get', `$${t}`], val, null, arr),
        ['local.get', `$${t}`]])
    }
  }
  // 2b. A receiver of a few possible shapes (the summary's shape set, module/
  // core.js emitSchemaSlotGuardedMulti): the slot of the shape a masked compare
  // proves, else the dynamic store. The receiver is a pure read, emitted per
  // use (no frame temp); the value is evaluated once, after it.
  if (litKey != null && ctx.schema.guardsFor && !ctx.transform.optimize?.leanRuntime && isPureChain(arr) && !(ctx.types.anyDelete && mayBeDeleted(arr))) {
    // (a receiver that is one of its layouts and nothing else, module/schema.js closedGuardsFor:
    // the last layout's store stands where the dynamic one would)
    const closed = ctx.schema.closedGuardsFor(arr, litKey, shapesOf(arr))
    const guards = closed ?? ctx.schema.guardsFor(shapesOf(arr), litKey)
    if (guards) {
      if (!closed) { ensureDynSetAllowed(arr); inc('__dyn_set') }
      const bits = () => asI64(asF64(emit(arr)))
      return withTemp(valueExpr, t => {
        const val = () => ['local.get', '$' + t]
        const offset = () => ['i32.wrap_i64', ['i64.and', bits(), ['i64.const', LAYOUT.OFFSET_MASK]]]
        const last = closed ? guards[guards.length - 1] : null
        let chain = last ? storeObjectField(offset(), last.slot, val(), null, null, arr)
          : ['drop', ['call', '$__dyn_set', bits(), asI64(keyExpr), ['i64.reinterpret_f64', val()]]]
        for (let i = guards.length - (last ? 2 : 1); i >= 0; i--) {
          const { sid, slot } = guards[i]
          chain = ['if',
            ['i64.eq', ['i64.and', bits(), ['i64.const', OBJECT_SCHEMA_HI_MASK]], ['i64.const', objectSchemaGuardHex(sid)]],
            ['then', storeObjectField(offset(), slot, val(), null, null, arr)],
            ['else', chain]]
        }
        return [chain, val()]
      })
    }
  }
  const arrIndex = litKey != null ? arrayIndexKey(litKey) : null
  // 3. A literal index inside a receiver of fixed length → the cell's own store.
  const litIndex = arrIndex ?? (Array.isArray(idx) && idx[0] == null && Number.isInteger(idx[1]) && idx[1] >= 0 ? idx[1] : null)
  if (litIndex != null) {
    if (litIndex < (keptLen(arr) ?? -1)) return storeFixedElement(arr, litIndex, valueExpr, view.mayBeNullishExpr(arr))
  } else if (numericKey && typeof arr === 'string') {
    // 3a. An index held inside the length the array keeps, by the loop around it or by the range
    //     solver (a callee's `out[offset + stride]` once its arguments' constants flow in): the
    //     cell's own store at the computed offset, no length test.
    const len = keptLen(arr)
    // (or one the summary's walk holds there: a parameter whose every argument is an integer of the length, query.js presentArrayStore)
    if (len > 0) { const r = intExprRange(idx); if (boundedArray || r && r[0] >= 0 && r[1] < len || node != null && view.presentArrayStore(node)) return storeFixedElement(arr, asI32(emit(idx)), valueExpr, view.mayBeNullishExpr(arr)) }
  }
  // 3c. The store that fills an array its function builds (summary arrayFill), in the room its literal reserved.
  if (numericKey && typeof arr === 'string' && node != null && view?.arrayFill(node) && builderCapacity(arr) != null)
    return storeFilledElement(arr, asI32(emit(idx)), valueExpr)
  // 3b. Known-ARRAY receiver + literal numeric key → __arr_set_idx_ptr.
  if (arrIndex != null && typeof arr === 'string' && valTypeOf(arr) === VAL.ARRAY) {
    const va = emit(arr)
    return storeArrayPayload(asF64(va), typed(['f64.const', arrIndex], 'f64'), valueExpr, persistBinding(arr), false, null, missingTest(arr, va))
  }

  // 4. Known non-number keys require ToPropertyKey, after RHS evaluation.
  // A receiver union must not send an object/boolean key through index truncation.
  if (keyType != null && keyType !== VAL.NUMBER) return dynSetCall(arr, keyExpr, valueExpr)

  // 5. Typed-array receiver → __typed_set_idx (or per-ctor element write).
  //    Also fires for a nested `arr[c]` receiver whose array's elements are typed
  //    arrays of a known ctor (codec `ch[c][i] = …` channelData scatter) — the
  //    `.typed:[]=` emitter resolves the element ctor and inlines the store.
  const plannedTypedReceiver = plannedTypedStorageInfo(ctx, arr) ?? plannedTypedPayloadInfo(ctx, arr)
  const typedReceiver = valTypeOf(arr) === VAL.TYPED || plannedTypedReceiver
  // A guard can be the program's only mention of a typed array (`a instanceof
  // Int32Array`, no constructor anywhere): the store emitter lives in the
  // module a constructor would have included. Without it the store fell to the
  // raw f64 slot below, eight bytes over a four-byte element.
  if (typedReceiver && !ctx.core.emit['.typed:[]=']) ctx.module.include('typedarray')
  if (ctx.core.emit['.typed:[]='] && typedReceiver) {
    if (!numericKey) {
      const slow = dynSetCall(arr, keyExpr, taggedValueExpr())
      // A stable dynamic key keeps the numeric RMW path behind a key guard.
      // The other arm retains named-property semantics and the original facts.
      if (void_ && !plannedTypedReceiver?.isBigInt && valTypeOf(val) === VAL.NUMBER &&
          (keyType == null || keyType === VAL.NUMBER) && typeof idx === 'string') {
        const overlay = ctx.func.localValTypesOverlay, old = overlay.get(idx)
        let fast
        overlay.set(idx, NUMBER)
        try { fast = ctx.core.emit['.typed:[]='](arr, idx, val, true, node) }
        finally { if (old === undefined) overlay.delete(idx); else overlay.set(idx, old) }
        if (fast) return typed(['if', ['f64.eq', asF64(keyExpr), ['f64.trunc', asF64(keyExpr)]],
          ['then', fast], ['else', ['drop', asF64(slow)]]], 'void')
      }
      return slow
    }
    const r = ctx.core.emit['.typed:[]=']?.(arr, idx, val, void_, node)
    if (r) return r
    // Element ctor unknown — runtime aux-byte dispatch over the generic tagged
    // value channel. Numeric and BigInt destinations validate/coerce without
    // guessing from raw payload magnitude.
    inc('__typed_set_idx_tagged')
    return typed(['call', '$__typed_set_idx_tagged',
      asI64(emit(arr)), emitIndex(idx), runtimeTypedValueExpr(), ['i32.const', valueDomain]], 'f64')
  }

  // 6. Boxed schema array — payload pointer is stored at the receiver's payload offset.
  if (typeof arr === 'string' && ctx.schema.isBoxed?.(arr)) {
    const arrVT = lookupValType(arr) || VAL.OBJECT
    const storeNumeric = (keyNode, receiver = asF64(emit(arr))) => {
      const offset = ptrOffsetIR(receiver, arrVT)
      return storeArrayPayload(typed(['f64.load', offset], 'f64'), keyNode, valueExpr,
        ptr => ['f64.store', offset, ptr])
    }
    if (useRuntimeKeyDispatch) return dispatchByKeyKind(arr, keyExpr, valueExpr, storeNumeric)
    return typed(storeNumeric(keyExpr), 'f64')
  }

  // 6b. A receiver that is an array where it is present (`params.memory`,
  //     held or not yet) with a proven index: a nullish one throws as the
  //     store would, a present one stores as a known array.
  if (typeof arr === 'string' && valTypeOf(arr) == null && numericKey && ctx.func.localReps?.get(arr)?.presentVal === VAL.ARRAY && !ctx.func.boxed?.has(arr) && !ctx.transform.optimize?.leanRuntime) {
    const held = ctx.func.refinements?.get(arr), recv = temp('pr')
    const ptr = typed(['local.get', `$${recv}`], 'f64')
    // (the key's kind as a known array takes it, case 7: a Number that names no element names a property)
    const key = indexOnly ? 'index' : arrayIndex ? 'wide' : 'num'
    if (key === 'num') { ensureDynSetAllowed(arr, false); ctx.module.include('collection'); ctx.module.include('string') }
    return block64(
      ['local.set', `$${recv}`, asF64(emit(arr))],
      ...(held?.notNullish ? [] : [['if', isNullish(ptr), ['then', ['drop', throwTypeErrorIR()]]]]),
      storeArrayPayload(ptr, keyExpr, valueExpr, persistBinding(arr), false, null, null, key))
  }
  // 7. Known-ARRAY receiver. A Number key stores in place where it names an
  //    element inside the length; the rest is one call (storeArrayPayload's
  //    `key`): growth past the length for an index, the named property any
  //    other Number names. A receiver of an expression keeps no binding to
  //    move: a grow leaves the forward its readers follow. A key of no known
  //    kind converts first (dispatchByKeyKind).
  //    A receiver that is no name and an array wherever it is present
  //    (`this.piles[i] = v`, a field that holds nothing until a method gives it
  //    one) is the same store behind its missing test.
  if ((valTypeOf(arr) === VAL.ARRAY || typeof arr !== 'string' && arrayWherePresent(arr)) && numericKey) {
    const named = typeof arr === 'string', va = emit(arr)
    const key = indexOnly ? 'index' : arrayIndex ? 'wide' : 'num'
    if (key === 'num') { ensureDynSetAllowed(arr, false); ctx.module.include('collection'); ctx.module.include('string') }
    return storeArrayPayload(asF64(va), keyExpr, valueExpr, named ? persistBinding(arr) : null, boundedArray, named ? arr : null, missingTest(arr, va), key)
  }
  if (typeof arr === 'string' && valTypeOf(arr) === VAL.ARRAY) {
    const persist = persistBinding(arr)
    return dispatchByKeyKind(arr, keyExpr, valueExpr, (keyNode, receiver) =>
      storeArrayPayload(receiver, keyNode, valueExpr, ptr =>
        ['if', ['i64.eq', asI64(asF64(emit(arr))), asI64(receiver)], ['then', persist(ptr)]], false, arr, missingTest(arr)))
  }

  // A local the dictionary census classified (lean or i32-lean) is a HASH whatever
  // the frame's value facts carry: a specialized variant reaches this store without
  // the plan's HASH stamp, and its reads already take the dictionary path.
  const knownArrVT = typeof arr === 'string'
    ? lookupValType(arr) ?? (ctx.func.i32HashLocals?.has(arr) || ctx.func.leanHashLocals?.has(arr) ? VAL.HASH : null) : null
  const arrVT = knownArrVT || VAL.OBJECT

  // 7b. Known-OBJECT receiver with a non-static key. The schema-slot (step 2) and
  //     string-key (step 4) fast paths already returned, so the key here is a numeric
  //     or runtime-unknown expression. A raw indexed f64.store (steps 8–9 / the default
  //     below) would compute `ptrOffset(o) + i*8` into an allocation sized for schema
  //     slots only — silent slot corruption at small i, an out-of-bounds memory trap at
  //     large i. Route to __dyn_set (the per-OBJECT propsPtr hash sidecar), mirroring
  //     emitPropertyAssign's OBJECT dot-write path; __dyn_get reads it back. This closes
  //     the `o.prop=v` vs `o[expr]=v` asymmetry that faulted the self-compile.
  //     A known-HASH receiver (dictionary-mode `{}`) is the same class: a raw
  //     indexed store would scribble into probe-table slots — ToPropertyKey says
  //     o[97] addresses the '97' string slot. __dyn_set stringifies and probes.
  //     A CLOSURE has no elements either, a local closure or a function's own
  //     name (emitPropertyAssign's `g.tag = v` receiver rule): every key addresses
  //     its property bag (__dyn_set rekeys a closure receiver), and the element
  //     store's relocation write-back would store an f64 into the unboxed i32
  //     closure local, or into a function name that is no binding at all.
  const closureReceiver = knownArrVT === VAL.CLOSURE ||
    (typeof arr === 'string' && knownArrVT == null && ctx.funcs.names.has(arr) && !isBoundName(arr))
  if (knownArrVT === VAL.OBJECT || knownArrVT === VAL.HASH || usesDynProps(knownArrVT) || closureReceiver)
    return dynSetCall(arr, keyExpr, valueExpr)

  // Exclude objects only when every call site proves ARRAY or TYPED, the same
  // class proof used by element reads. Write syntax's weaker `notString`
  // fact says nothing about dictionaries, which also accept numeric keys.
  const mayBeObject = typeof arr !== 'string' || repOf(arr)?.recvArrTyped !== true

  // 8. Polymorphic + runtime key dispatch — key kind unknown, receiver shape
  //    unproven. "Not statically ARRAY" (Step 7 already caught the PROVEN
  //    case: a named local whose VAL is known ARRAY) is NOT "never ARRAY at
  //    runtime" — an opaque/property-chain receiver (`o.inner.arr[k] = v`,
  //    no locally-typed ARRAY binding for Step 7 to catch) routinely IS an
  //    ARRAY pointer at runtime. This used to hand-roll a TYPED-only 2-fork
  //    (ARRAY never checked) that silently raw-stored ARRAY receivers here —
  //    skipping __arr_grow and the length-header bump __arr_set_idx_ptr does,
  //    so `arr[arr.length] = x` on any receiver Step 7 couldn't statically
  //    prove ARRAY corrupted the array instead of growing it (write landed,
  //    `.length` never moved — the array read back unchanged/empty forever).
  //    Reuses emitPolymorphicElementStore's full ARRAY/TYPED/OBJECT-HASH/raw
  //    fork instead, closing the gap at its root: one dispatch, no receiver
  //    shape special-cased out of the ARRAY check again by omission.
  if (useRuntimeKeyDispatch) {
    return dispatchByKeyKind(arr, keyExpr, valueExpr, (keyNode, receiver) =>
      emitPolymorphicElementStore(receiver, keyIndex(typed(keyNode, 'f64')), runtimeTypedValueExpr(), valueDomain,
        typeof arr === 'string' ? ptr => ['if', ['i64.eq', asI64(asF64(emit(arr))), asI64(receiver)],
          ['then', persistBindingPtr(arr, ptr)]] : null, mayBeObject))
  }

  // 9. Opaque receiver (non-string expr) or string-named with unknown VT — pure
  //    __ptr_type dispatch (no key-kind fork: key is provably numeric here).
  if (typeof arr !== 'string')
    return emitPolymorphicElementStore(emit(arr), emitIndex(idx), runtimeTypedValueExpr(), valueDomain, null, mayBeObject)
  if (knownArrVT == null)
    return emitPolymorphicElementStore(emit(arr), emitIndex(idx), runtimeTypedValueExpr(), valueDomain, persistBinding(arr), mayBeObject)

  // Default: known-VT receiver that isn't ARRAY/TYPED/OBJECT special — raw f64.store.
  return withTemp(valueExpr, t => [
    ['f64.store', ['i32.add', ptrOffsetIR(asF64(emit(arr)), arrVT), ['i32.shl', asI32(emit(idx)), ['i32.const', 3]]], ['local.get', `$${t}`]],
    ['local.get', `$${t}`]])
}

/** Property assignment: `obj.prop = val`. Strategies (first match wins):
 *    - `arr.length = N` resize (ARRAY or unknown receiver)
 *    - SRoA flat-object property
 *    - Schema-known field (with dyn shadow if needed)
 *    - OBJECT / dyn-props receiver → __dyn_set
 *    - Hoisted-but-not-declared binding (treat as dyn)
 *    - Non-string receiver expr → __dyn_set
 *    Default: __hash_set on a string-named receiver. */
// Accessor dispatch for stores, the write side of module/core.js accessorRead:
// `o.x = v` on an OBJECT/unknown receiver calls the `x__set` slot when the
// schema is known to carry it, or probes for it at runtime and falls back to
// the plain store (`.raw` target). The expression's value stays `v`.
function classSetterStore(obj, prop, val) {
  if (!classesWith(prop + ACCESSOR_SET).length) return undefined
  // a receiver the summary types as instances without the setter (a `this`
  // of another class, its field) stores plainly, as itself: held in a local
  // it would lose its type, and the slot store its offset
  if (lacksSlot(obj, prop + ACCESSOR_SET)) return undefined
  const void_ = ctx.func._expect === 'void'
  const vT = temp('accv')
  // JS order: the receiver, then the value; the expression's value stays `v`
  const rT = temp('acc')
  // the fallback store is a value here whatever the statement expects; the void form is applied below
  const store = classAccessor(obj, prop + ACCESSOR_SET, [vT], (recv) => { ctx.func._expect = null; return accessorStore(recv, prop, vT) ?? emit(['=', ['__raw_prop', recv, prop], vT]) }, rT)
  if (store === undefined) return undefined
  const pre = [['local.set', `$${rT}`, asF64(emit(obj))], ['local.set', `$${vT}`, storedValue(val)]]
  if (void_) return typed(['block', ...pre, ['drop', asF64(store)]], 'void')
  return typed(['block', ['result', 'f64'], ...pre, ['drop', asF64(store)], ['local.get', `$${vT}`]], 'f64')
}

function accessorStore(obj, prop, val) {
  const vt = typeof obj === 'string' ? lookupValType(obj) : valTypeOf(obj)
  if (vt != null && vt !== VAL.OBJECT && vt !== VAL.CLOSURE) return null
  const setter = prop + ACCESSOR_SET, getter = prop + ACCESSOR_GET
  // a schema carrying the slot calls it statically; a literal without the slot
  // stores plainly; anything else probes (see module/core.js accessorRead)
  const sid = typeof obj === 'string' ? ctx.schema.idOf(obj) : null
  // an object literal's accessor a `delete` may have removed stores dynamically (collection.js __view_set)
  const deletable = ctx.types.anyDelete && ctx.transform.literalAccessorNames?.has(prop)
  const known = sid != null && ctx.schema.slotOf(obj, setter) >= 0 && !deletable
  if (Array.isArray(obj) && obj[0] === '{}') return null
  // A literal's getter without a setter beside it (jzify/classes.js
  // literalGetterOnly): the store throws, as one to a getter-only property
  // does in strict code, the receiver and the value evaluated first.
  const readOnly = `Cannot set property ${prop} of #<Object> which has only a getter`
  if (sid != null && !known && !deletable && ctx.schema.slotOf(obj, getter) >= 0) {
    const pre = [['drop', asF64(emit(obj))], ['drop', asF64(emit(val))]]
    return ctx.func._expect === 'void' ? typed(['block', ...pre, ['drop', throwErrorIR('TypeError', readOnly)]], 'void')
      : typed(['block', ['result', 'f64'], ...pre, throwErrorIR('TypeError', readOnly)], 'f64')
  }
  // a schema without the slot holds it only when a derived class installs it
  // dynamically; a scalar-replaced literal never leaves its function
  if (sid != null && !known && !ctx.transform.dynamicAccessorNames?.has(prop)) return null
  if (typeof obj === 'string' && ctx.func.flatObjects?.has(obj)) return null
  // a receiver that is no instance of a class with the accessor (the class
  // dispatch tested each) carries it only as a slot of an object literal's
  // schema or as a static pair on a class value: with neither, the store is
  // plain (a literal's getter alone makes it throw)
  const getterOnly = ctx.transform.literalGetterOnly?.has(prop)
  if (!known && !ctx.transform.dynamicAccessorNames?.has(prop) && !ctx.schema.list.some(s => s?.includes(setter) || getterOnly && s?.includes(getter))) return null
  // the summary's layouts say the same for a receiver it types (module/core.js slotAccessorRead)
  if (!known && lacksSlot(obj, setter) && !(getterOnly && !lacksSlot(obj, getter))) return null
  const void_ = ctx.func._expect === 'void'
  // JS order: the receiver, then the value
  const pre = []
  let recv = obj
  if (!known && typeof obj !== 'string') { recv = temp('acc'); pre.push(['local.set', `$${recv}`, asF64(emit(obj))]) }
  const vT = temp('accv')
  pre.push(['local.set', `$${vT}`, storedValue(val)])
  const call = callNode(['.', recv, setter], vT)
  const isFn = (slot) => asI32(emit(['===', ['typeof', ['.', recv, slot]], ['str', 'function']]))
  const plain = () => asF64(emit(['=', ['__raw_prop', recv, prop], vT]))
  // a receiver that holds a literal's getter and no setter throws (above)
  const body = known ? asF64(emit(call))
    : ['if', ['result', 'f64'], isFn(setter), ['then', asF64(emit(call))],
      ['else', getterOnly ? ['if', ['result', 'f64'], isFn(getter), ['then', throwErrorIR('TypeError', readOnly)], ['else', plain()]] : plain()]]
  if (void_) return typed(['block', ...pre, ['drop', body]], 'void')
  return typed(['block', ['result', 'f64'], ...pre, ['drop', body], ['local.get', `$${vT}`]], 'f64')
}

/** `obj.prop = val` into the record slot of the layout the receiver's arrays
 *  have (compile/array-records.js), where the receiver may be such an array:
 *  any other receiver takes the store's dynamic path inside the helper
 *  (module/collection/record.js `__rec_set`). */
function recordStore(obj, prop, val) {
  const vt = valTypeOf(obj)
  if (vt != null && vt !== VAL.ARRAY) return null
  if (typeof obj === 'string' && (ctx.schema.slotOf?.(obj, prop) >= 0 || ctx.func.flatObjects?.has(obj))) return null
  const r = arrayRecordSlot(obj, prop)
  if (!r) return null
  // a receiver of unknown kind may be the host's: the dynamic store behind the slot links its dispatch
  if (vt == null && ctx.transform.targetProfile.envImports) setLinkDemand('external')
  ctx.module.include('array')
  ctx.module.include('collection')
  inc('__rec_set')
  const record = (bits, value) => ['call', '$__rec_set', bits, asI64(emit(['str', prop])), ['i64.reinterpret_f64', value],
    ['i32.const', r.rid], ['i32.const', (r.slot << 8) | r.n]]
  return guardedFieldStore(obj, prop, val, record) ??
    typed(['f64.reinterpret_i64', record(asI64(emit(obj)), storedValue(val))], 'f64')
}

/** \`obj.prop = val\` through a receiver whose layout the store cannot name
 *  (one the summary lost, or of no known kind): the slot of the layout a
 *  masked compare proves, as a read through such a receiver takes it
 *  (module/core.js \`guarded\`: the one layout holding the name, else the
 *  receiver's few shapes), and the store's own dynamic path (\`slow\`, given
 *  the receiver's bits and the stored value) for any other receiver. A schema
 *  slot is its field's only home (module/collection.js
 *  buildObjectSchemaSetArm): where the guard holds, the slot store is what
 *  the dynamic store does. The receiver is read once, before the value. Null
 *  where no layout holds the name, the receiver may meet a delete (the
 *  presence mask is the dynamic store's), or the size tier links no guards. */
// The shapes a store's receiver may be: the summary's of the expression, or those a
// compound assignment's temp was staged with (emit/assignment.js stagedReference).
const shapesOf = (obj) => (typeof obj === 'string' ? ctx.func.refinements?.get(obj)?.shapes : null) ?? ctx.summary?.at(ctx.func.current).shapesOfExpr(obj)
function guardedFieldStore(obj, prop, val, slow) {
  if (ctx.transform.optimize?.leanRuntime || ctx.types.anyDelete && mayBeDeleted(obj)) return null
  // (a receiver that is one of its layouts and nothing else, module/schema.js closedGuardsFor:
  // the last layout's store stands where the dynamic one would)
  const closed = ctx.schema.closedGuardsFor(obj, prop, shapesOf(obj))
  const one = closed ? null : ctx.schema.guardedSlotOf?.(prop)
  const all = closed ?? (one ? [one] : ctx.schema.guardsFor(shapesOf(obj), prop))
  // a slot holding a raw BigInt carrier takes its value through the dynamic store's conversion
  const guards = all?.filter(({ sid, slot }) => !ctx.schema.slotRawBigint?.get(sid)?.has(slot))
  if (!guards?.length) return null
  const r = tempI64('gsr'), v = temp('gsv')
  const bits = () => ['local.get', `$${r}`], value = () => typed(['local.get', `$${v}`], 'f64')
  const store = ({ sid, slot }) => storeObjectField(['i32.wrap_i64', ['i64.and', bits(), ['i64.const', LAYOUT.OFFSET_MASK]]], slot, value(), val, sid)
  const last = closed && guards.length === closed.length ? guards[guards.length - 1] : null
  let chain = last ? store(last) : ['drop', slow(bits(), value())]
  for (let i = guards.length - (last ? 2 : 1); i >= 0; i--) {
    chain = ['if', ['i64.eq', ['i64.and', bits(), ['i64.const', OBJECT_SCHEMA_HI_MASK]], ['i64.const', objectSchemaGuardHex(guards[i].sid)]],
      ['then', store(guards[i])],
      ['else', chain]]
  }
  return block64(['local.set', `$${r}`, asI64(asF64(emit(obj)))], ['local.set', `$${v}`, storedValue(val)], chain, value())
}

/**
 * A length store's value `v` (its emitted Number) as an integer word, where it
 * is one: a literal array index, or a word the emitter converted to a Number
 * (`f64.convert_i32_s`). The resize takes the word (`__arr_set_len`), past the
 * two ToNumber conversions and the integer test ArraySetLength makes of any
 * other value; of a word the test fails only below zero, the RangeError it
 * throws. Returns { setup, n, check, value } (`value` the store's result), or null.
 */
const lengthWord = (v, val) => {
  if (!Array.isArray(v) || v.length !== 2) return null
  if (v[0] === 'f64.const') {
    const c = Number(v[1])
    return Number.isInteger(c) && c >= 0 && c < 2147483648 && !Object.is(c, -0)
      ? { setup: [], n: ['i32.const', c], check: [], value: typed(['f64.const', c], 'f64') } : null
  }
  if (v[0] !== 'f64.convert_i32_s') return null
  const t = tempI32('alw'), n = ['local.get', `$${t}`], range = intExprRange(val)
  return {
    setup: [['local.set', `$${t}`, v[1]]], n,
    check: range && range[0] >= 0 ? [] : [['if', ['i32.lt_s', n, ['i32.const', 0]], ['then', ['drop', throwCodeIR(ERR.ARRAY_LENGTH)]]]],
    value: typed(['f64.convert_i32_s', n], 'f64'),
  }
}

export function emitPropertyAssign(obj, prop, val, raw = false) {
  const void_ = ctx.func._expect === 'void'
  const prim = primitiveStore(obj, null, val)
  if (prim) return prim
  // What a slot's store is worth: the value as a read of the slot answers it, a BigInt's bits where
  // the slot holds BigInts alone, in boxes (module/schema.js slotBigintProvenBySid).
  const worth = (sid, held) => !void_ && ctx.schema.slotBigintProvenBySid(sid, prop) ? fromI64(unboxBigInt(held)) : held
  if (!raw && ctx.transform.accessorNames?.has(prop)) {
    // a class's setter is a function of the receiver (class-dispatch.js);
    // any other receiver keeps the slot paths of accessorStore
    const cls = classSetterStore(obj, prop, val)
    if (cls !== undefined) return cls
    const acc = accessorStore(obj, prop, val)
    if (acc) return acc
  }
  // arr.length = N — array resize. Intercept before the schema/object paths
  // (`length` is never a schema field). An ARRAY receiver resizes; a known
  // OBJECT/Map/etc. keeps `.length =` as a plain property write below; an
  // unknown receiver decides at runtime: an array resizes, anything else
  // takes the plain property write (`__dyn_set`) with the value as written.
  // The expression value is N.
  if (prop === 'length') {
    const recvVt = valTypeOf(obj)
    if (recvVt === VAL.TYPED) err(`Typed arrays are fixed-size — cannot assign to \`${typeof obj === 'string' ? obj : '<expr>'}.length\` — allocate a new typed array of the desired length instead`)
    if (recvVt == null) {
      const recvTmp = temp('aln')
      const recv = ['local.get', `$${recvTmp}`], recvIR = asF64(emit(obj)), v = storedValue(val), word = lengthWord(v, val)
      if (word) {
        // An array resizes to the word; anything else takes the word's Number as written.
        inc('__arr_set_len', '__dyn_set', '__ptr_type')
        return block64(
          ['local.set', `$${recvTmp}`, recvIR],
          ...word.setup,
          ['if', ['i32.and', ['f64.ne', recv, recv], ptrTypeEq(recv, PTR.ARRAY)],
            ['then', ...word.check, ['drop', ['call', '$__arr_set_len', ['i64.reinterpret_f64', recv], word.n]]],
            ['else', ['drop', ['call', '$__dyn_set', ['i64.reinterpret_f64', recv], asI64(emit(['str', prop])), ['i64.reinterpret_f64', word.value]]]]],
          word.value)
      }
      inc('__arr_set_length', '__dyn_set', '__ptr_type')
      const valTmp = temp('alv'), value = ['local.get', `$${valTmp}`]
      return block64(
        ['local.set', `$${recvTmp}`, recvIR],
        ['local.set', `$${valTmp}`, v],
        ['if', ['i32.and', ['f64.ne', recv, recv], ptrTypeEq(recv, PTR.ARRAY)],
          ['then', ['drop', ['call', '$__arr_set_length', ['i64.reinterpret_f64', recv], ['i64.reinterpret_f64', value]]]],
          ['else', ['drop', ['call', '$__dyn_set', ['i64.reinterpret_f64', recv], asI64(emit(['str', prop])), ['i64.reinterpret_f64', value]]]]],
        value)
    }
    if (recvVt === VAL.ARRAY) {
      const arrTmp = `${T}aln${freshId(ctx)}`
      ctx.func.locals.set(arrTmp, 'f64')
      // Write the relocated pointer back to a simple var receiver so later
      // reads skip the forwarding hop; complex receivers stay correct via it.
      const persist = typeof obj === 'string' ? persistBindingPtr(obj, ['local.get', `$${arrTmp}`]) : null
      const arr = ['local.get', `$${arrTmp}`], va = emit(obj), recvIR = asF64(va), v = storedValue(val), word = lengthWord(v, val)
      // (the resize leaves a value that is no array as it is: a missing one throws first)
      const test = missingTest(obj, va), tested = test ? [test(arr)] : []
      let body, value
      // `a.length = 0` stores the word: nothing to fill, room for it, no move.
      if (word?.n[0] === 'i32.const' && Number(word.n[1]) === 0) {
        inc('__arr_clear')
        if (test) return block64(['local.set', `$${arrTmp}`, recvIR], ...tested, ['call', '$__arr_clear', asI64(arr)], word.value)
        return block64(['call', '$__arr_clear', asI64(recvIR)], word.value)
      }
      if (word) {
        inc('__arr_set_len')
        body = [['local.set', `$${arrTmp}`, recvIR], ...word.setup, ...tested, ...word.check,
          ['local.set', `$${arrTmp}`, ['call', '$__arr_set_len', ['i64.reinterpret_f64', arr], word.n]]]
        value = word.value
      } else {
        inc('__arr_set_length')
        const nTmp = `${T}alv${freshId(ctx)}`
        ctx.func.locals.set(nTmp, 'f64')
        body = [['local.set', `$${arrTmp}`, recvIR], ['local.set', `$${nTmp}`, v], ...tested,
          ['local.set', `$${arrTmp}`, ['call', '$__arr_set_length', ['i64.reinterpret_f64', arr], ['i64.reinterpret_f64', ['local.get', `$${nTmp}`]]]]]
        value = ['local.get', `$${nTmp}`]
      }
      if (persist) body.push(persist)
      body.push(value)
      return block64(...body)
    }
  }
  // SRoA flat object: `o.prop = x` → `local.set $o#i` (no heap store), in the
  // slot's own carrier (bridge.js flatStoredValue).
  const flatW = typeof obj === 'string' ? ctx.func.flatObjects?.get(obj) : null
  if (flatW) {
    const fi = flatW.names.indexOf(prop)
    if (fi >= 0) return withTemp(flatStoredValue(obj, prop, val), t => [
      ['local.set', `$${obj}#${fi}`, ['local.get', `$${t}`]],
      ['local.get', `$${t}`]])
  }
  // An array whose named properties the program fixes keeps them in a record
  // (compile/array-records.js): a slot store where the site names its layout.
  const record = recordStore(obj, prop, val)
  if (record) return record
  // A deletion can reach this receiver through an alias. Let the schema writer
  // update presence as well as the payload, including a rewrite to undefined.
  if (ctx.types.anyDelete && (valTypeOf(obj) == null || valTypeOf(obj) === VAL.OBJECT) && mayBeDeleted(obj)) {
    inc('__dyn_set')
    return typed(['f64.reinterpret_i64', ['call', '$__dyn_set',
      asI64(emit(obj)), asI64(emit(['str', prop])),
      ['i64.reinterpret_f64', storedValue(val)]]], 'f64')
  }
  // Unboxed OBJECT-pointer receiver carrying its own schema on the value (ptrAux):
  // resolve the field slot directly, mirroring emitPropAccess (core.js). A param /
  // struct cell narrowed to an unboxed OBJECT ptr keeps its schema as `ptrAux`, not
  // in ctx.schema.vars under the name — so schema.slotOf(name) misses and the write
  // would fall to __dyn_set (propsPtr) while the READ resolves the slot via ptrAux,
  // targeting different memory (write lost). Match the read. The slot is the
  // field's only home (module/collection.js buildObjectSchemaSetArm): a
  // dynamic read finds the stored value through the schema arm.
  {
    const vaProbe = emit(obj)
    // A cursor into packed i32 cells that may be missing (`const p = ps[i]`, the
    // read not proven inside the length) keeps its OBJECT box (ir/vars.js
    // readVar's `.cellI32`): the field is a raw i32 at +slot*4 of the address the
    // box holds, as the read unboxes it (module/core.js emitPropAccess). The
    // schema's f64 slot store wrote eight bytes over two cells.
    if (vaProbe?.cellI32 && vaProbe.ptrKind == null && vaProbe.type === 'f64' && typeof obj === 'string' && vaProbe.unionKey == null) {
      const sid = ctx.schema.idOf(obj), si = sid != null ? ctx.schema.list[sid]?.indexOf(prop) ?? -1 : -1
      if (si >= 0) {
        const t = tempI32('pcw'), test = missingTest(obj, vaProbe)
        const base = typed(['i32.wrap_i64', ['i64.reinterpret_f64', asF64(emit(obj))]], 'i32')
        return block64(
          ['local.set', `$${t}`, asI32(emit(val))],
          ...(test ? [test(cloneIR(vaProbe))] : []),
          packedI32.ops.store(base, si, ['local.get', `$${t}`]),
          ['f64.convert_i32_s', ['local.get', `$${t}`]])
      }
    }
    if (vaProbe?.ptrKind === VAL.OBJECT && vaProbe.ptrAux != null) {
      const sch = ctx.schema.list[vaProbe.ptrAux]
      const si = sch ? sch.indexOf(prop) : -1
      if (si >= 0) {
        // Packed i32 cells (structInline cursor, `.cellI32` node tag): the
        // field is a raw i32 at +si*4 — i32.store, no f64 boxing. The store
        // value is int32-exact by the slotI32Certain census (packing
        // precondition); the expression result converts back at one op.
        if (vaProbe.cellI32) {
          const t = tempI32('pcw')
          return block64(
            ['local.set', `$${t}`, asI32(emit(val))],
            packedI32.ops.store(ptrOffsetIR(vaProbe, VAL.OBJECT), si, ['local.get', `$${t}`]),
            ['f64.convert_i32_s', ['local.get', `$${t}`]])
        }
        // CARRIER PROGRAM §15/§16: the BIGINT-boxing choice derives from the
        // per-schema slotBigintBoxedBySid fact (module/object.js's
        // construction comment has the full granularity rationale). No-op
        // under CARRIER_BOX=off (storedValue/storedValueNarrow are
        // byte-identical then).
        const boxed = ctx.schema.slotBigintBoxedBySid?.(vaProbe.ptrAux, prop)
        return withTemp(storedFieldValue(val, vaProbe.ptrAux, prop, boxed), t => [
          storeObjectField(ptrOffsetIR(asF64(emit(obj)), VAL.OBJECT), si, ['local.get', `$${t}`], val, vaProbe.ptrAux, obj),
          worth(vaProbe.ptrAux, ['local.get', `$${t}`])])
      }
    }
  }
  // Schema-based object → f64.store at fixed offset.
  if (typeof obj === 'string' && ctx.schema.slotOf) {
    const idx = ctx.schema.slotOf(obj, prop)
    if (idx >= 0) {
      // The slot is the field's only home (module/collection.js
      // buildObjectSchemaSetArm): a dynamic read finds the stored value
      // through the schema arm, so the carrier stays wide whenever such a
      // reader may exist — this receiver's dyn reach, or any dynamic write in
      // the build (an alias does not inherit the root binding's reach fact).
      // sid (CARRIER PROGRAM §15/§16): the BIGINT-boxing decision derives from
      // the per-schema slotBigintBoxedBySid fact (module/object.js's
      // construction comment has the granularity rationale); when
      // `ctx.schema.slotOf` resolved `idx` through its structural fallback
      // with no precise idOf (a poisoned/ambiguous binding), needsDynShadow
      // (obj, null) falls back to the raw anyDynKey/dynKeyVars answer and the
      // carrier follows it — one sid, one fallback. storedValueNarrow
      // otherwise: `let o = {n: 4611686018427387903n}; o.n += 1n` boxed the
      // RHS unconditionally once, then the next `f64.load` at this fixed
      // offset read the pointer's bits raw.
      const sid = ctx.schema.idOf(obj)
      const wide = needsDynShadow(obj, sid) || (ctx.core.includes.has('__dyn_set') || ctx.core.includes.has('__dyn_set_own'))
      const boxed = wide || (sid != null && ctx.schema.slotBigintBoxedBySid?.(sid, prop))
      const va = emit(obj), vv = storedFieldValue(val, sid, prop, boxed), t = temp(), test = missingTest(obj, va)
      return block64(
        ['local.set', `$${t}`, vv],
        ...(test ? [test(cloneIR(asF64(va)))] : []),
        storeObjectField(ptrOffsetIR(asF64(va), lookupValType(obj) || VAL.OBJECT), idx, ['local.get', `$${t}`], val, sid, obj),
        worth(sid, ['local.get', `$${t}`]))
    }
  }
  // Chained receiver (`a.b.c = v`): resolve the holder's static shape so the
  // write targets the SAME fixed slot the READ path uses (emitPropAccess →
  // shapeOf, core.js). Without this the write fell to __dyn_set (per-OBJECT
  // propsPtr) while `a.b.c` reads the schema slot — different memory, so the
  // value was lost (read returned the stale slot). This is what corrupted the
  // self-compile `ctx.func.X = …` writes (e.g. finallyStack), dropping try/finally.
  // A binding the summary shapes but that may be nullish (an element of a
  // holey array) holds no layout of its own; its reads take the summary's
  // with a nullish test, and so does its write. So does a binding prepare
  // could bind to no one literal (`let s = m.get(k); if (!s) s = {…}`, a
  // poisoned name): the summary's layout is the one every value it holds has,
  // the layout its reads take.
  const nameSid = typeof obj === 'string' && ctx.schema.idOf(obj) == null
    ? ctx.summary?.at(ctx.func.current).objectSidOfExpr(obj) : null
  if (typeof obj !== 'string' || nameSid != null) {
    const sid = typeof obj === 'string' ? nameSid : ctx.summary?.at(ctx.func.current).objectSidOfExpr(obj)
    const sh = typeof obj === 'string' ? null : shapeOf(obj)
    const names = sid != null ? ctx.schema.list[sid] : sh?.val === VAL.OBJECT ? sh.names : null
    if (names) {
      const i = names.indexOf(prop)
      // The slot is the field's only home (module/collection.js
      // buildObjectSchemaSetArm): a dynamic read finds it through the schema arm.
      if (i >= 0) {
        const receiver = temp('ref'), value = temp()
        const get = () => typed(['local.get', `$${receiver}`], 'f64')
        // a binding's carrier stays wide where a dynamic reader may meet it, as the layout's own path above keeps it
        const wide = typeof obj === 'string' && (needsDynShadow(obj, sid) || ctx.core.includes.has('__dyn_set')) ? true : undefined
        // (the receiver is asked after the value is emitted, as this store always asked it)
        const va = emit(obj), vv = sid != null ? storedFieldValue(val, sid, prop, wide) : storedValue(val), test = missingTest(obj, va)
        return block64(
          ['local.set', `$${receiver}`, asF64(va)],
          ['local.set', `$${value}`, vv],
          ...(test ? [test(get())] : []),
          storeObjectField(ptrOffsetIR(get(), VAL.OBJECT), i, ['local.get', `$${value}`], val, sid, obj),
          worth(sid, ['local.get', `$${value}`]))
      }
    }
  }
  if (typeof obj === 'string') {
    const objType = valTypeOf(obj)
    // OBJECT receivers (incl. JSON.parse-derived bindings) with off-schema
    // properties go through __dyn_set, which writes to the per-OBJECT
    // propsPtr at off-16 — same path as object-literal dyn shadow writes
    // (module/object.js). __hash_set assumes HASH bucket layout and would
    // corrupt OBJECT memory.
    if (usesDynProps(objType) || objType === VAL.OBJECT || (ctx.funcs.names.has(obj) && !isBoundName(obj))) {
      // Builtin property names can preload only their method owner. A dynamic
      // store also needs the array-index arm of __dyn_set, even on a Map.
      ctx.module.include('array')
      ctx.module.include('collection')
      inc('__dyn_set')
      const guarded = objType === VAL.OBJECT ? guardedFieldStore(obj, prop, val, (bits, value) => ['call', '$__dyn_set', bits, asI64(emit(['str', prop])), ['i64.reinterpret_f64', value]]) : null
      return guarded ?? typed(['f64.reinterpret_i64', ['call', '$__dyn_set', asI64(emit(obj)), asI64(emit(['str', prop])), asI64(storedValue(val))]], 'f64')
    }
    if (objType == null && ctx.transform.targetProfile.envImports) {
      setLinkDemand('external')
    }
    const setter = objType === VAL.HASH ? '__hash_set_local' : '__hash_set'
    inc(setter)
    // `__hash_set` returns the (possibly reallocated) HASH pointer, which must be
    // written back into `obj`. But JS `(obj.prop = v)` evaluates to `v`, not the
    // object — so capture the value and return it. This only diverges in value
    // position: postfix `o.p++` lowers to `(o.p = o.p+1) - 1`, `a = (o.p = v)`,
    // `f(o.p = v)`. Returning the pointer there computes `object - 1` → garbage
    // (the self-compile regex `c.labelId++` bug). Void position discards the tail.
    const keyBits = asI64(emit(['str', prop]))
    return withTemp(storedValue(val), t => {
      const tget = ['local.get', `$${t}`]
      const setCall = typed(['f64.reinterpret_i64',
        ['call', `$${setter}`, asI64(emit(obj)), keyBits, ['i64.reinterpret_f64', tget]]], 'f64')
      const writeback = isGlobal(obj) ? ['global.set', `$${obj}`, setCall]
        // Closure-captured (boxed) locals store at the cell address, not the slot.
        : ctx.func.boxed?.has(obj) ? writeVar(obj, setCall, true)
        : ['local.set', `$${obj}`, setCall]
      return [writeback, tget]
    })
  }
  if (ctx.transform.targetProfile.envImports) setLinkDemand('external')
  inc('__dyn_set')
  return guardedFieldStore(obj, prop, val, (bits, value) => ['call', '$__dyn_set', bits, asI64(emit(['str', prop])), ['i64.reinterpret_f64', value]]) ??
    typed(['f64.reinterpret_i64', ['call', '$__dyn_set', asI64(emit(obj)), asI64(emit(['str', prop])), asI64(storedValue(val))]], 'f64')
}
