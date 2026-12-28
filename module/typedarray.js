// Clamping requires the original signed magnitude; a Uint32 word with its high bit set cannot use
// the signed-word clamp.
//
// A one-argument `new Uint8Array(x)` reads as `new Uint8Array(x, 0)` there (prepare/entry.js), so a
// typed array over a resizable buffer is always a view, never the buffer's own header, whose
// properties word the mark holds. The decode pass, the loop versioning of a nest that calls
// anything and the descriptor-word motion of LICM are off, since a call may resize a view's buffer.

import { OPTF } from '../src/ctx.js'
import print from 'watr/print'
/**
 * TypedArray module — Float64Array, Float32Array, Int32Array, etc.
 * SIMD auto-vectorization for .map() on recognized patterns.
 *
 * Type=3 (TYPED): aux=elemType (3 bits), length in memory header [-8:len][-4:cap].
 *
 * @module typed
 */

import { typed, asF64, asI32, asI32Sat, asI64, toInt32, i32Narrowed, i32Word, f64Range, toNumF64, coerceNullishToNum, coerceAtomsToNum, numberNanIR, canonicalNumberIR, numberOfCanonIR, uncanonIR, NULL_NAN, UNDEF_NAN, TOMB_NAN, TRUE_NAN, FALSE_NAN, allocPtr, walk, boxBigInt, rawBigInt, deferBigintBox, ownBigintBox, behind, isBigIntBox, mkPtrIR, ptrOffsetIR, ptrTypeEq, boxedPtrTypeEq, temp, tempI32, tempI64, undefExpr, throwTypeErrorIR, throwCodeIR as throwCodeCall, truthyIR, isLit, isConst, isPureIR, litVal, freshId, readI64, unboxBigInt, maybeUnboxBigInt, fromI64, isNullish, isUndef, lenWord, storeLen } from '../src/ir.js'
import { isReassigned, T, ASSIGN_OPS, walkAst, some, every, REFS_THROUGH_ARROWS, nodeKey, callNode } from '../src/ast.js'
import { emit, storedValue, idx, deps, call, positionArgs } from '../src/bridge.js'
import { markTyped, markHeader } from '../src/ir/mem-alias.js'
import { strHashLiteral, durableLenLogIR } from './collection.js'
import { hasDurableReset } from './collection/durable.js'
import { valTypeOf } from '../src/kind.js'
import { K, NUMBER, STRING, BIGINT, NULLISH, ANY, hasTag, tagOf, tagsOf, bitOf, typedElemKind, unknownKind } from '../src/summary/kind.js'
import { typedIdxProven, typedIdxWhole, heldElemLen, idxKey, exprType } from '../src/type.js'
import { constIntExpr, intExprRange } from '../src/static.js'
import { VAL, lookupValType, repOf, intCertainOf } from '../src/reps.js'
import { nanPrefixHex, TYPED_ELEM_NAMES, TYPED_ELEM_CODE, TYPED_ELEM_VIEW_FLAG, TYPED_ELEM_BIGINT_FLAG, TYPED_ELEM_F16_FLAG, TYPED_ELEM_CLAMPED_FLAG, DATA_VIEW_AUX, DATA_VIEW_FLAG, encodeTypedElemAux, RESIZABLE_MARK, VIEW_TRACKS, VIEW_CLASS_SHIFT, VIEW_HI_MASK, encodePtrHi } from '../layout.js'
import { ctx as ctxRef, err, inc, PTR, LAYOUT, HEAP, registerGetter, setLinkDemand, getFactStore } from '../src/ctx.js'
import { errorCodeLiteral, ERR } from '../err-codes.js'
import { representationProgramHasBigint } from '../src/compile/representation-plan.js'
import { runsOnce } from '../src/compile/flow-state.js'
import { plannedTypedStorageCtor, plannedTypedStorageInfo, plannedTypedPayloadInfo } from '../src/compile/typed-storage-plan.js'
import { copyReceiverFacts, isSideEffectFree } from '../src/compile/emit/shared.js'
import { withRefinements } from '../src/compile/flow-types.js'
import { isNullable, receiverMayMiss } from '../src/summary/kind.js'
import { activeBoundsAssumption, activeBoundsFrame } from '../src/type/canonical-bounds.js'
import { frameNode } from '../src/function.js'
import { requireReceiverWat, throwCodeName } from './core/error-object.js'
import { captureCallback, makeCallback, numberOf, callbackElem, idxArg, arrArg, roundsInside, sortComparator } from './array/callback.js'
import { runsInPlace } from '../src/compile/in-place.js'
import { typedStoreHeadWat } from './array.js'
import { heapScratch, mergeSortIR } from './array/sort.js'
import { callbackSetup, isUndefinedNode, mapFnMayMiss } from './array/from.js'
import { TO_PRIMITIVE, primitiveKind } from '../src/evaluation-effects.js'

const _NAN_BITS = nanPrefixHex()

// Wide keys are captured once by emitIndex. Their unsigned comparison rejects
// negative and overflowing indices without first clamping to a signed word.
const indexInRange = (wide, index, len) => wide
  ? ['i64.lt_u', wide, ['i64.extend_i32_u', len]]
  : ['i32.lt_u', index, len]

// A proved miss evaluates the reference and keeps undefined, including its
// miss bit when the value serves as another typed array's index.
const missingElementRead = (bigint, receiver, index) => {
  const rd = typed(['block', ['result', 'f64'], ['drop', receiver], ['drop', index], undefExpr()], 'f64')
  rd.indexValid = ['i32.const', 0]
  // (no Number arm: nothing to normalize; no BigInt either, so undefined is what a slot of any kind takes)
  if (!bigint) rd.checkedNumRead = rd.numberArmsCanonical = true
  else ownBigintBox(rd)
  return rd
}


const typedAux = (name, isView = false) => encodeTypedElemAux(name, isView)
// The element kind of an aux: every bit but the view bit (the DataView bit stays,
// a DataView is no element kind).
const TYPED_KIND_MASK = 0x7FFF & ~TYPED_ELEM_VIEW_FLAG
// Per constructor: copy an Array's elements into a fresh typed array.
const fromArrayOf = new Map()
import { STRIDE, SHIFT, LOAD, STORE } from './typedarray/elem-tables.js'
// Every integer element store (SetValueInBuffer) converts through toInt32: exact
// ES ToInt32 for any f64, the narrower store keeping the low bits — the
// narrower modulus. Plain `i32.trunc_f64_*` trapped out of range and the
// saturating `asI32` clamped (4e9 must wrap to -294967296, not INT32_MAX).

import { dataAlign, dataPush, dataLen, dataRecord } from '../src/static-data.js'
import { nonNegIntLiteral, int32 } from '../src/static.js'

// Static typed storage: a constant-length typed array constructed at module
// scope, in straight-line init (not inside a module-level loop), is built
// exactly once, so it lives in the data segment instead of the heap. The
// 16-byte header matches __alloc_hdr_n (props word, byteLen, byteLen); the
// zero payload is data the packer elides; the base is a literal offset inside
// the __mkptr call, which the static-prefix strip rebases like every other
// static pointer and hoistConstGlobalInits then freezes into the binding's
// own declaration. A program whose only storage is static keeps no allocator
// and no start function. Capped so an un-optimized build (no packer) never
// carries more than 64 KiB of zeros per array.
const STATIC_TYPED_MAX_BYTES = 65536
// The largest element count a typed array of `shift` may have: its byte count
// stays an i32 the allocator can add without wrapping (module/core.js __alloc).
// An unsigned compare rejects a negative count in the same instruction. A count
// the guard rejects is a RangeError: ToIndex's for a negative one (ECMA-262
// 7.1.22, 23.2.5.1.1), an allocation's for bytes the memory cannot address.
const MAX_TYPED_BYTES = 0x7FFFFFF8
const typedLenThrow = () => ['drop', throwCodeCall(ERR.TYPED_LENGTH)]
const typedLenGuard = (lenLocal, shift) =>
  ['if', ['i32.ge_u', ['local.get', `$${lenLocal}`], ['i32.const', MAX_TYPED_BYTES >>> shift]], ['then', typedLenThrow()]]
const staticStorageLen = (ctx, lenExpr) => {
  if (!runsOnce() || ctx.memory.shared) return null
  return nonNegIntLiteral(lenExpr)
}
const staticStoragePtr = (aux, byteLen, slot) => {
  if (slot?.offset != null) return mkPtrIR(PTR.TYPED, aux, ['i32.const', slot.offset])
  dataAlign(16)
  // A block of 4 KiB or more starts at the next quarter-page colour, as the
  // heap places them (module/core.js __alloc): the zero gap is elided data.
  if (byteLen + 16 >= 4096 && ctxRef.transform.optimize?.placeLargeBlocks) {
    const r = ctxRef.runtime, gap = (r.dataColor - dataLen() % 4096 + 4096) % 4096
    if (gap) dataPush(new Uint8Array(gap))
    r.dataColor = (r.dataColor + 1024) % 4096
  }
  const hdrOff = dataLen()
  const hdr = new Uint8Array(16), dv = new DataView(hdr.buffer)
  dv.setInt32(8, byteLen, true); dv.setInt32(12, byteLen, true)
  dataPush(hdr)
  dataPush(new Uint8Array(byteLen))
  dataRecord(hdrOff, dataLen(), true)
  if (slot) slot.offset = hdrOff + 16
  return mkPtrIR(PTR.TYPED, aux, ['i32.const', hdrOff + 16])
}


// The errors of a view a buffer cannot hold and of a resizable buffer: codes, each
// thrown by one shared helper that allocates nothing (module/core/error-object.js
// throwCodeName), a catch materializing the Error (the program then holds no Error
// object a generic read must answer, and a fixed-memory export keeps its proof).
const VIEW_ERRORS = {
  offsetBounds: ERR.TYPED_OFFSET_BOUNDS,
  offsetAlign: ERR.TYPED_OFFSET_ALIGN,
  lengthAlign: ERR.TYPED_LENGTH_ALIGN,
  lengthBounds: ERR.TYPED_LENGTH_BOUNDS,
  notBuffer: ERR.DATAVIEW_NOT_BUFFER,
  maxLength: ERR.BUFFER_MAX_LENGTH,
  resizeLength: ERR.BUFFER_RESIZE_LENGTH,
  notResizable: ERR.BUFFER_NOT_RESIZABLE,
  viewOut: ERR.VIEW_OUT_OF_BOUNDS,
  arrayOut: ERR.TYPED_OUT_OF_BOUNDS,
  setOffset: ERR.TYPED_SET_OFFSET,
  notNumbers: ERR.LIST_NOT_NUMBERS,
  mixed: ERR.BIGINT_UNDEF_MIX,
}

export default (ctx) => {
  const thrower = (key) => throwCodeName(ctx, VIEW_ERRORS[key])
  const throwWat = (key) => `(call $${thrower(key)}) (unreachable)`
  // Whether an element of the kind may be a box that converts by more than an atom's value: text, an object, or nothing known (null).
  const ATOMS = bitOf(K.NUMBER) | bitOf(K.ABSENT) | bitOf(K.NULLISH) | bitOf(K.BOOL) | bitOf(K.ANY)
  const mayBox = (el) => el === null || (tagsOf(el) & ~ATOMS) !== 0
  // The program makes a resizable buffer (prepare's `new ArrayBuffer(n, options)`):
  // views bound themselves by their buffer (`$__view_bytes`); a program that
  // makes none compiles as if resizing did not exist.
  const rz = () => !!ctx.features.resizable
  // A view's descriptor has its fourth word written where the program asks it (layout.js VIEW_TRACKS,
  // VIEW_CLASS_SHIFT); a new view is an instance of no class until its class's constructor names it.
  const worded = () => rz() || !!ctx.features.viewClass
  // The tracking bit of that word (an expression in text, a node in IR), told from the class where a program has both.
  const tracksWat = (word) => ctx.features.viewClass ? `(i32.and ${word} (i32.const ${VIEW_TRACKS}))` : word
  const tracksIR = (word) => ctx.features.viewClass ? ['i32.and', word, ['i32.const', VIEW_TRACKS]] : word
  // Whether the program itself may have made what converts to a number by more than an atom's value: some binding holds text,
  // JSON is parsed, an object names its conversion. Where nothing does, such a value is the host's.
  const makesBoxes = () => ctx.summary.holdsKind(K.STRING) || ctx.module.demanded.has('json') || ctx.funcs.runtimeRoots.has(TO_PRIMITIVE.number)
  // The function that makes a number of the box an element of kind `el` is (null: nothing is known of it): by the full
  // conversion, or, where only the host can have put text or an object there, one that throws at it and links no parser.
  const elemToNum = (el) => {
    ctx.module.include('number')
    if (el !== null || makesBoxes()) inc('__to_num')
    else ctx.runtime.throws = true
    inc('__list_num')
    return '$__list_num'
  }
  // what `__list_of` may meet: text, and an object that holds a `length`
  const listsText = () => ctx.core.includes.has('__to_num')
  const listsObjects = () => ctx.core.stdlib['__dyn_get_any_t'] != null && ctx.core.objectsHoldLength()
  // The array of what a value of kind `k` lists (`__list_of`), where it may be an object the program made with a length.
  const listOf = (k, bits) => {
    if (ctx.summary.objectHolds('length') && (unknownKind(k) || hasTag(k, K.OBJECT)) || hasTag(k, K.HASH) && (!unknownKind(k) || ctx.summary.holdsKind(K.HASH) || ctx.module.demanded.has('json')))
      ctx.module.include('collection')
    inc('__list_of')
    return ['call', '$__list_of', bits, ['call', '$__ptr_type', bits]]
  }
  // the tagged store's whole body (its tail, or the helper itself at the size tier)
  const TYPED_SET_TAGGED_DEPS = ['__typed_set_idx', '__is_nullish', '__ptr_aux', '__len', '__to_num', '__to_bigint_strict']
  deps({
    __byte_offset: () => ['__ptr_type', '__ptr_offset', '__ptr_aux', ...(rz() ? ['__dv_bytes', '__view_offset'] : [])],
    __typed_prop_get: ['__len', '__byte_length', '__byte_offset', '__to_buffer', '__typed_shift', '__ptr_aux', '__key_eq', '__mkptr'],
    __to_buffer: ['__ptr_type', '__ptr_offset', '__ptr_aux', '__mkptr'],
    __typed_set_idx: () => ['__ptr_aux', '__ptr_type', '__to_int32',
      ...(ctx.linkDemand.f16 ? ['__f64_to_f16'] : []), ...(ctx.linkDemand.clamped ? ['__u8_clamp'] : [])],
    __typed_set_idx_tagged: () => [...(ctx.transform.optimize?.leanRuntime ? TYPED_SET_TAGGED_DEPS : ['__typed_set_idx_tagged_tail']), ...(rz() ? ['__view_bytes'] : [])],
    __typed_set_idx_tagged_tail: TYPED_SET_TAGGED_DEPS,
    __typed_get_idx: () => ['__ptr_aux', ...(ctx.linkDemand.f16 ? ['__f16_to_f64'] : [])],
    __typed_elem_arg: ['__ptr_aux', '__box_bigint'],
    __typed_value: ['__ptr_aux', '__to_num', '__to_bigint_strict'],
    // __clamp_idx is body-called by every range op (fill/copyWithin/subarray/slice), and each
    // lists it. resolveIncludes' scan finds the call in the hosted compiler as in the native
    // one, so these edges repeat the scan. test/self-compile-includes.js does not require
    // them: the inline range emitters inc() the helper, which exempts it there.
    __typed_fill: ['__len', '__typed_set_idx', '__clamp_idx', '__typed_shift', '__typed_data', '__ptr_aux'],
    __typed_reverse: ['__len', '__typed_get_idx', '__typed_set_idx'],
    __typed_copyWithin: ['__len', '__clamp_idx', '__ptr_aux', '__typed_shift', '__typed_data'],
    __typed_set_rt: () => ['__len', '__ptr_type', '__ptr_aux', '__is_nullish', '__throw_property_nullish', thrower('setOffset'), '__list_of',
      '__typed_same_bytes', '__typed_shift', '__typed_data', '__typed_set_idx', ...(representationProgramHasBigint(ctx) ? ['__typed_idx_tagged', '__typed_value', thrower('mixed')] : ['__typed_idx', '__list_num'])],
    __list_num: () => [ctx.core.includes.has('__to_num') ? '__to_num' : thrower('notNumbers')],
    __list_of: () => [...(listsText() ? ['__str_len', '__str_idx'] : [thrower('notNumbers')]), ...(listsObjects() ? ['__length.value', '__to_num', '__dyn_get_any_t'] : []),
      ...(listsText() || listsObjects() ? ['__dense_check', '__alloc_hdr', '__mkptr'] : [])],
    __typed_sort: ['__len', '__typed_isort', '__typed_rsort', '__ptr_aux', '__typed_data'],
    __typed_rsort: ['__typed_sort_digit', '__typed_shift', '__alloc'],
    __typed_isort: ['__len', '__typed_get_idx', '__typed_set_idx'],
    __subarray: ['__ptr_aux', '__ptr_offset', '__typed_shift', '__typed_data', '__len', '__mkptr', '__alloc', '__clamp_idx'],
    __typed_slice_rt: ['__ptr_aux', '__typed_shift', '__typed_data', '__len', '__mkptr', '__alloc_hdr_n', '__clamp_idx'],
    __ta_as_view: ['__ptr_aux', '__ptr_offset', '__alloc', '__mkptr'],
    __ta_whole: () => [thrower('lengthAlign')],
    __ta_view: () => ['__ptr_offset', '__alloc', '__mkptr', thrower('offsetBounds'),
      ...(ctx.runtime.views & 1 ? [thrower('offsetAlign'), thrower('lengthAlign')] : []), ...(ctx.runtime.views & 2 ? [thrower('lengthBounds')] : [])],
    __byte_length: () => ['__ptr_type', '__ptr_offset', '__ptr_aux', ...(rz() ? ['__view_bytes', '__dv_bytes'] : [])],
    __dv_bytes: () => ['__view_out', '__view_bytes', thrower('viewOut')],
    __view_offset: ['__view_out'],
    __ab_resizable: ['__ptr_offset'],
    __ab_max: ['__ptr_offset'],
    __ab_new: () => ['__alloc_hdr_n', '__mkptr', thrower('maxLength')],
    __ab_resizable_check: () => ['__ptr_type', '__ab_resizable', thrower('notResizable')],
    __ab_resize: () => ['__ptr_offset', thrower('resizeLength'), ...(hasDurableReset() ? ['__durable_fwd_log'] : [])],
    __ta_valid: () => ['__ptr_type', '__ptr_aux', '__view_out', thrower('arrayOut')],
  })

  // .map/.forEach/.find/.some/.every/.filter/.findIndex invoke with
  // (item, idx). Reduce has the full ECMAScript callback contract:
  // (accumulator, item, index, typedArray). Keep the uniform closure signature
  // wide enough even when no source callback declares all four parameters.
  ctx.closure.floor = Math.max(ctx.closure.floor ?? 0, 4)

  inc('__mkptr', '__alloc', '__len')

  const buf = call('__to_buffer', 'I')
  const blen = call('__byte_length', 'I', 'i32')
  const boff = call('__byte_offset', 'I', 'i32')

  // Unknown receiver for a buffer-family accessor: only BUFFER/TYPED own
  // `.buffer`/`.byteLength`/`.byteOffset` in JS — on everything else the name
  // is an ordinary own property (or undefined). Same dispatch shape as
  // collection.js's `.size` (the dot-name hijack class, see .work/archive/todo.md):
  // a PROVEN BUFFER/TYPED receiver keeps the direct helper call;
  // otherwise tag-dispatch at runtime — the NaN-check guards real numbers
  // whose bit pattern could false-match the tag compare, and the prehashed
  // dyn dispatcher covers OBJECT schema slots, HASH keys, sidecars, and
  // primitives (→ undefined).
  const bufAccessorDyn = (prop, helper, direct) => (obj) => {
    const vt = valTypeOf(obj)
    if (vt === VAL.BUFFER || vt === VAL.TYPED) return direct(obj)
    // Dynamic fallback emits a string key and collection-owned dyn-get helper.
    ctx.module.include('collection')
    ctx.module.include('array')
    inc('__ptr_type', '__dyn_get_expr_t_h', helper)
    const o = temp('bad'), t = tempI32('badt')
    const og = ['local.get', `$${o}`]
    const helperCall = ['call', `$${helper}`, ['i64.reinterpret_f64', og]]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${o}`, asF64(emit(obj))],
      ['local.set', `$${t}`, ['call', '$__ptr_type', ['i64.reinterpret_f64', og]]],
      ['if', ['result', 'f64'],
        ['i32.and',
          ['f64.ne', og, og],
          ['i32.or',
            ['i32.eq', ['local.get', `$${t}`], ['i32.const', PTR.BUFFER]],
            ['i32.eq', ['local.get', `$${t}`], ['i32.const', PTR.TYPED]]]],
        ['then', helper === '__to_buffer' ? typed(helperCall, 'f64') : ['f64.convert_i32_s', helperCall]],
        ['else', ['f64.reinterpret_i64', ['call', '$__dyn_get_expr_t_h',
          ['i64.reinterpret_f64', og], asI64(emit(['str', prop])), ['local.get', `$${t}`],
          ['i32.const', strHashLiteral(prop)]]]]]], 'f64')
  }
  const bufDyn = bufAccessorDyn('buffer', '__to_buffer', buf)
  const blenDyn = bufAccessorDyn('byteLength', '__byte_length', blen)
  const boffDyn = bufAccessorDyn('byteOffset', '__byte_offset', boff)

  // Fixed-length ArrayBuffer proposal accessors. JZ rejects growth options,
  // so resizable/growable are always false and maxByteLength equals byteLength.
  // Non-buffer receivers keep ordinary property lookup instead of having these
  // names hijacked globally.
  const bufferOnlyDyn = (prop, direct) => (obj) => {
    if (valTypeOf(obj) === VAL.BUFFER) return direct(asF64(emit(obj)))
    ctx.module.include('collection')
    ctx.module.include('array')
    inc('__ptr_type', '__dyn_get_expr_t_h', '__len')
    const o = temp('bop'), t = tempI32('bot')
    const og = ['local.get', `$${o}`]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${o}`, asF64(emit(obj))],
      ['local.set', `$${t}`, ['call', '$__ptr_type', ['i64.reinterpret_f64', og]]],
      ['if', ['result', 'f64'],
        ['i32.and', ['f64.ne', og, og], ['i32.eq', ['local.get', `$${t}`], ['i32.const', PTR.BUFFER]]],
        ['then', direct(og)],
        ['else', ['f64.reinterpret_i64', ['call', '$__dyn_get_expr_t_h',
          ['i64.reinterpret_f64', og], asI64(emit(['str', prop])), ['local.get', `$${t}`],
          ['i32.const', strHashLiteral(prop)]]]]]], 'f64')
  }
  const fixedBufferFalse = value => typed(['block', ['result', 'f64'], ['drop', value], ['f64.const', `nan:${FALSE_NAN}`]], 'f64')
  const fixedBufferMax = value => typed(['f64.convert_i32_s', ['call', '$__len', ['i64.reinterpret_f64', value]]], 'f64')
  // A program that makes a resizable buffer reads the mark of its header (layout.js RESIZABLE_MARK).
  const bufferResizable = value => (inc('__ab_resizable'), typed(['select', ['f64.const', `nan:${TRUE_NAN}`], ['f64.const', `nan:${FALSE_NAN}`],
    ['call', '$__ab_resizable', ['i64.reinterpret_f64', value]]], 'f64'))
  const bufferMax = value => (inc('__ab_max'), typed(['f64.convert_i32_u', ['call', '$__ab_max', ['i64.reinterpret_f64', value]]], 'f64'))
  registerGetter('.resizable', obj => bufferOnlyDyn('resizable', rz() ? bufferResizable : fixedBufferFalse)(obj))
  registerGetter('.growable', bufferOnlyDyn('growable', fixedBufferFalse))
  registerGetter('.maxByteLength', obj => bufferOnlyDyn('maxByteLength', rz() ? bufferMax : fixedBufferMax)(obj))

  // === Runtime helpers: byte length, buffer coerce ===
  // __typed_shift lives in core (needed by __len/__cap).

  // __byte_length(ptr) — byte size for BUFFER/TYPED; 0 otherwise.
  // BUFFER and owned TYPED store byteLen at [-8]. TYPED view (aux bit 3) stores byteLen
  // at descriptor[0].
  ctx.core.stdlib['__byte_length'] = () => `(func $__byte_length (param $ptr i64) (result i32)
    (local $t i32) (local $off i32)
    (local.set $t (call $__ptr_type (local.get $ptr)))
    (if (result i32)
      (i32.or
        (i32.eq (local.get $t) (i32.const ${PTR.BUFFER}))
        (i32.eq (local.get $t) (i32.const ${PTR.TYPED})))
      (then
        (local.set $off (call $__ptr_offset (local.get $ptr)))
        (if (result i32)
          (i32.and
            (i32.eq (local.get $t) (i32.const ${PTR.TYPED}))
            (i32.ne (i32.and (call $__ptr_aux (local.get $ptr)) (i32.const 8)) (i32.const 0)))
          (then ${rz() ? `(if (result i32) (i32.and (call $__ptr_aux (local.get $ptr)) (i32.const ${DATA_VIEW_FLAG}))
            (then (call $__dv_bytes (local.get $off))) (else (call $__view_bytes (local.get $off))))` : '(i32.load (local.get $off))'})
          (else (i32.load (i32.sub (local.get $off) (i32.const 8))))))
      (else (i32.const 0))))`

  // A program that makes resizable buffers (ctx.features.resizable) bounds a view
  // by its buffer: a view of a fixed buffer has the length it was made with; one
  // of a resizable buffer the length its descriptor tracks (layout.js VIEW_TRACKS:
  // to the buffer's end) or holds, and none while the buffer ends before it
  // (IsTypedArrayOutOfBounds / IsViewOutOfBounds). `$__view_bytes` answers that
  // length, 0 out of bounds; `$__dv_bytes` throws a DataView's TypeError there;
  // `$__view_offset` is a typed array's byteOffset, 0 out of bounds.
  ctx.core.stdlib['__view_bytes'] = () => `(func $__view_bytes (param $d i32) (result i32)
    (local $root i32) (local $n i32) (local $len i32) (local $off i32)
    (local.set $root (i32.load offset=8 (local.get $d)))
    (local.set $n (i32.load (local.get $d)))
    (if (i64.ne (i64.load (i32.sub (local.get $root) (i32.const 16))) (i64.const ${RESIZABLE_MARK}))
      (then (return (local.get $n))))
    (local.set $len (i32.load (i32.sub (local.get $root) (i32.const 8))))
    (local.set $off (i32.sub (i32.load offset=4 (local.get $d)) (local.get $root)))
    (if (result i32) ${tracksWat('(i32.load offset=12 (local.get $d))')}
      (then (select (i32.sub (local.get $len) (local.get $off)) (i32.const 0) (i32.le_u (local.get $off) (local.get $len))))
      (else (select (local.get $n) (i32.const 0) (i32.le_u (i32.add (local.get $off) (local.get $n)) (local.get $len))))))`
  ctx.core.stdlib['__view_out'] = () => `(func $__view_out (param $d i32) (result i32)
    (local $root i32) (local $len i32) (local $off i32)
    (local.set $root (i32.load offset=8 (local.get $d)))
    (if (i64.ne (i64.load (i32.sub (local.get $root) (i32.const 16))) (i64.const ${RESIZABLE_MARK}))
      (then (return (i32.const 0))))
    (local.set $len (i32.load (i32.sub (local.get $root) (i32.const 8))))
    (local.set $off (i32.sub (i32.load offset=4 (local.get $d)) (local.get $root)))
    (select (i32.gt_u (local.get $off) (local.get $len))
      (i32.gt_u (i32.add (local.get $off) (i32.load (local.get $d))) (local.get $len))
      ${tracksWat('(i32.load offset=12 (local.get $d))')}))`
  // ValidateTypedArray: a typed array its resizable buffer ends before is a
  // TypeError for the %TypedArray%.prototype methods (a view of a DataView or
  // an owned array never is).
  ctx.core.stdlib['__ta_valid'] = `(func $__ta_valid (param $p i64)
    (local $aux i32)
    (if (i32.ne (call $__ptr_type (local.get $p)) (i32.const ${PTR.TYPED})) (then (return)))
    (local.set $aux (call $__ptr_aux (local.get $p)))
    (if (i32.or (i32.and (local.get $aux) (i32.const ${DATA_VIEW_FLAG})) (i32.eqz (i32.and (local.get $aux) (i32.const 8)))) (then (return)))
    (if (call $__view_out (i32.wrap_i64 (local.get $p))) (then ${throwWat('arrayOut')})))`
  ctx.core.stdlib['__dv_bytes'] = `(func $__dv_bytes (param $d i32) (result i32)
    (if (call $__view_out (local.get $d)) (then ${throwWat('viewOut')}))
    (call $__view_bytes (local.get $d)))`
  ctx.core.stdlib['__view_offset'] = `(func $__view_offset (param $d i32) (result i32)
    (select (i32.const 0)
      (i32.sub (i32.load offset=4 (local.get $d)) (i32.load offset=8 (local.get $d)))
      (call $__view_out (local.get $d))))`
  // A buffer's resizability and maximum (`.resizable`, `.maxByteLength`).
  ctx.core.stdlib['__ab_resizable'] = `(func $__ab_resizable (param $buf i64) (result i32)
    (i64.eq (i64.load (i32.sub (call $__ptr_offset (local.get $buf)) (i32.const 16))) (i64.const ${RESIZABLE_MARK})))`
  ctx.core.stdlib['__ab_max'] = `(func $__ab_max (param $buf i64) (result i32)
    (local $off i32)
    (local.set $off (call $__ptr_offset (local.get $buf)))
    (i32.load (i32.sub (local.get $off)
      (select (i32.const 4) (i32.const 8) (i64.eq (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const ${RESIZABLE_MARK}))))))`

  // __to_buffer(ptr) — return a BUFFER aliasing the same bytes (zero-copy view).
  // BUFFER: passthrough.
  // Owned TYPED: retag as BUFFER at same offset — the byteLen header is shared.
  // TYPED view: retag as BUFFER at the parent data offset (descriptor[8]) — reconstructs
  // the root ArrayBuffer so its own header supplies byteLength.
  ctx.core.stdlib['__to_buffer'] = `(func $__to_buffer (param $ptr i64) (result f64)
    (local $t i32) (local $off i32)
    (local.set $t (call $__ptr_type (local.get $ptr)))
    (if (result f64) (i32.eq (local.get $t) (i32.const ${PTR.BUFFER}))
      (then (f64.reinterpret_i64 (local.get $ptr)))
      (else
        (local.set $off (call $__ptr_offset (local.get $ptr)))
        (if (result f64)
          (i32.and
            (i32.eq (local.get $t) (i32.const ${PTR.TYPED}))
            (i32.ne (i32.and (call $__ptr_aux (local.get $ptr)) (i32.const 8)) (i32.const 0)))
          (then (call $__mkptr (i32.const ${PTR.BUFFER}) (i32.const 0)
                  (i32.load (i32.add (local.get $off) (i32.const 8)))))
          (else (call $__mkptr (i32.const ${PTR.BUFFER}) (i32.const 0) (local.get $off)))))))`

  // __subarray(ptr, begin, end, useEnd) — runtime-dispatched `.subarray(...)` for
  // when the receiver's elem type / view-ness isn't statically known (a binding
  // reassigned owned→view: `let c = new T(d); c = c.subarray(n)`). Reads elem type
  // and the view bit off the aux byte, so it is correct whether `ptr` is an owned
  // typed array or an existing view. Mirrors the static `.typed:subarray` emitter:
  // builds the 16-byte descriptor [byteLen][dataOff][rootOff] and tags TYPED|view.
  // Cold path (slicing, not per-element) — correctness over speed.
  ctx.core.stdlib['__subarray'] = () => `(func $__subarray (param $ptr i64) (param $begin i32) (param $end i32) (param $useEnd i32) (result f64)
    (local $aux i32) (local $shift i32) (local $off i32) (local $data i32) (local $root i32)
    (local $len i32) (local $lo i32) (local $hi i32) (local $n i32) (local $desc i32)
    (local.set $aux (call $__ptr_aux (local.get $ptr)))
    (local.set $shift (call $__typed_shift (i32.and (local.get $aux) (i32.const 7))))
    (local.set $off (call $__ptr_offset (local.get $ptr)))
    (local.set $data (call $__typed_data (local.get $ptr)))
    (local.set $root
      (if (result i32) (i32.and (local.get $aux) (i32.const 8))
        (then (i32.load (i32.add (local.get $off) (i32.const 8))))
        (else (local.get $off))))
    (local.set $len (call $__len (local.get $ptr)))
    (local.set $lo (call $__clamp_idx (local.get $begin) (local.get $len)))
    (if (local.get $useEnd)
      (then
        (local.set $hi (call $__clamp_idx (local.get $end) (local.get $len))))
      (else (local.set $hi (local.get $len))))
    (local.set $n (select (i32.sub (local.get $hi) (local.get $lo)) (i32.const 0) (i32.gt_s (local.get $hi) (local.get $lo))))
    (local.set $desc (call $__alloc (i32.const 16)))
    (i32.store (local.get $desc) (i32.shl (local.get $n) (local.get $shift)))
    (i32.store (i32.add (local.get $desc) (i32.const 4)) (i32.add (local.get $data) (i32.shl (local.get $lo) (local.get $shift))))
    (i32.store (i32.add (local.get $desc) (i32.const 8)) (local.get $root))
    ${rz() ? `;; a view that tracks its buffer gives one that tracks where no end is given (%TypedArray%.prototype.subarray)
    (i32.store offset=12 (local.get $desc) (if (result i32) (i32.and (i32.eqz (local.get $useEnd)) (i32.ne (i32.and (local.get $aux) (i32.const 8)) (i32.const 0)))
      (then ${tracksWat('(i32.load offset=12 (local.get $off))')}) (else (i32.const 0))))` : worded() ? '(i32.store offset=12 (local.get $desc) (i32.const 0))' : ''}
    (call $__mkptr (i32.const ${PTR.TYPED}) (i32.or (local.get $aux) (i32.const 8)) (local.get $desc)))`

  // __typed_slice_rt(ptr, begin, end, useEnd) — runtime-dispatched `.slice(...)` for
  // a receiver whose elem type / view-ness isn't statically known. Unlike subarray
  // this returns a fresh OWNED copy (bit-exact memory.copy, so bigint-safe too). Reads
  // elem type + data address off the aux byte. Cold path — correctness over speed.
  ctx.core.stdlib['__typed_slice_rt'] = `(func $__typed_slice_rt (param $ptr i64) (param $begin i32) (param $end i32) (param $useEnd i32) (result f64)
    (local $aux i32) (local $et i32) (local $shift i32) (local $src i32)
    (local $len i32) (local $lo i32) (local $hi i32) (local $n i32) (local $byteLen i32) (local $dst i32)
    (local.set $aux (call $__ptr_aux (local.get $ptr)))
    (local.set $et (i32.and (local.get $aux) (i32.const 7)))
    (local.set $shift (call $__typed_shift (local.get $et)))
    (local.set $src (call $__typed_data (local.get $ptr)))
    (local.set $len (call $__len (local.get $ptr)))
    (local.set $lo (call $__clamp_idx (local.get $begin) (local.get $len)))
    (if (local.get $useEnd)
      (then
        (local.set $hi (call $__clamp_idx (local.get $end) (local.get $len))))
      (else (local.set $hi (local.get $len))))
    (local.set $n (select (i32.sub (local.get $hi) (local.get $lo)) (i32.const 0) (i32.gt_s (local.get $hi) (local.get $lo))))
    (local.set $byteLen (i32.shl (local.get $n) (local.get $shift)))
    (local.set $dst (call $__alloc_hdr_n (local.get $byteLen) (local.get $byteLen) (i32.const 1)))
    (memory.copy (local.get $dst) (i32.add (local.get $src) (i32.shl (local.get $lo) (local.get $shift))) (local.get $byteLen))
    (call $__mkptr (i32.const ${PTR.TYPED}) (i32.and (local.get $aux) (i32.const 119)) (local.get $dst)))`

  // A declaration's proved scratch placement uses the same static writer as
  // module state. Clear at the construction site, preserving JS zeroing, but
  // for a read buffer (plan/read-buffers.js), whose stale bytes no read reaches.
  ctx.core.emit['#fixedTyped'] = (name, slot, noFill = false) => {
    const bytes = slot.len * STRIDE[TYPED_ELEM_CODE[name]]
    if (bytes > STATIC_TYPED_MAX_BYTES) return null
    setLinkDemand('typedarray')
    if (name === 'Float16Array') setLinkDemand('f16')
    if (name === 'Uint8ClampedArray') setLinkDemand('clamped')
    const ptr = () => staticStoragePtr(typedAux(name), bytes, slot)
    // Distinct IR nodes per use: the static-prefix pass rebases each pointer
    // in place, so sharing one subtree would shift later slots twice.
    if (noFill) return typed(ptr(), 'f64')
    return typed(['block', ['result', 'f64'],
      ['memory.fill', ptrOffsetIR(ptr(), VAL.TYPED), ['i32.const', 0], ['i32.const', bytes]], ptr()], 'f64')
  }

  // A parameter every call passes one placed array (compile/fixed-memory.js
  // planStaticLocals) reads the array's static address.
  ctx.core.emit['#fixedTypedPtr'] = (slot) => {
    setLinkDemand('typedarray')
    if (slot.ctor === 'Float16Array') setLinkDemand('f16')
    if (slot.ctor === 'Uint8ClampedArray') setLinkDemand('clamped')
    return staticStoragePtr(typedAux(slot.ctor), slot.bytes, slot)
  }

  // The view `new T(x.buffer, x.byteOffset, n)` makes of a typed array x lies in x's own
  // bytes where its n elements of T take no more of them than x has: n is `x.length` or
  // `x.length * k` (k elements of T to one of x's, the reinterpretation idiom:
  // bench/_lib/benchlib.js checksumF64, plan/guard-views.js) or `x.byteLength / w`
  // (`>> s`, `>>> s`) with w no narrower than T's elements, or, for T of a byte (a
  // DataView's idiom), `x.byteLength` or no length, to the buffer's end. x's offset is on
  // T's grid where x's elements are no narrower than T's. x is read thrice, one value where
  // it is a name or an element of an array at a name or a literal.
  const sameRead = (x) => typeof x === 'string' || Array.isArray(x) && x[0] === '[]' && x.length === 3 && typeof x[1] === 'string' &&
    lookupValType(x[1]) === VAL.ARRAY && (typeof x[2] === 'string' || Array.isArray(x[2]) && x[2][0] == null)
  const literal = (n) => Array.isArray(n) && n[0] == null && n.length === 2 && Number.isInteger(n[1]) && n[1] > 0 ? n[1] : 0
  const ownBytes = (buf, off, len, stride) => {
    const member = (n, prop) => Array.isArray(n) && n[0] === '.' && n[2] === prop ? n[1] : null
    const x = member(buf, 'buffer'), key = x != null && sameRead(x) ? nodeKey(x) : null
    if (key == null || nodeKey(member(off, 'byteOffset')) !== key) return false
    const r = resolveElem(x)
    if (r == null) return false
    const named = (n, prop) => nodeKey(member(n, prop)) === key, w = STRIDE[r.et]
    const op = Array.isArray(len) && len.length === 3 ? len[0] : null, a = op && len[1], b = op && len[2]
    // (the bytes of x one element of the view stands for)
    const per = len == null || named(len, 'byteLength') ? 1
      : named(len, 'length') ? w
      : op === '*' && named(a, 'length') && literal(b) ? w / literal(b)
      : op === '*' && named(b, 'length') && literal(a) ? w / literal(a)
      : op === '/' && named(a, 'byteLength') ? literal(b)
      : (op === '>>' || op === '>>>') && named(a, 'byteLength') && literal(b) && literal(b) < 31 ? 1 << literal(b)
      : 0
    return per >= stride && w >= stride
  }
  // `x.buffer` of an owned typed array shares x's data offset: read it from
  // x directly (an unboxed typed binding is its offset) instead of boxing a
  // BUFFER pointer and chasing forwarding it can never carry. (`ownedElem`: x's
  // element code, its buffer's bytes a whole number of x's elements; else null.)
  const ownedElem = (buf) => Array.isArray(buf) && buf[0] === '.' && buf[2] === 'buffer'
    ? (c => c?.startsWith('new.') && !c.endsWith('.view') ? TYPED_ELEM_CODE[c.slice(4)] ?? null : null)(plannedTypedStorageCtor(ctx, buf[1])) : null
  const ownedBufferBase = (buf) => ownedElem(buf) != null ? ptrOffsetIR(emit(buf[1]), VAL.TYPED) : null
  // A buffer viewed whole, `new T(buf)`: a RangeError where its byte length is off T's
  // element grid (23.2.5.1.3 InitializeTypedArrayFromArrayBuffer, step 9.a.i), unless it is
  // resizable, whose view tracks its length (step 8). `grid`: T's element bytes less one, 0
  // where nothing is to test (an element of a byte, or an owned array's buffer whose elements
  // are no narrower than T's); `root`, the buffer's data offset, which the test gives back.
  const wholeGrid = (buf, stride) => stride > 1 && !(ownedElem(buf) != null && STRIDE[ownedElem(buf)] >= stride) ? stride - 1 : 0
  const onGrid = (grid, root) => grid ? (inc('__ta_whole'), ['call', '$__ta_whole', root, ['i32.const', grid]]) : root
  // Such a view (or a guard's, plan/guard-views.js), in range by construction: its 16-byte
  // descriptor [byteLen:i32][dataOff:i32][parentOff:i32][track] written in place behind a
  // TYPED pointer of aux `aux` (an element code | 8, or a DataView's). Reads and writes
  // alias the parent, .buffer reconstructs the root BUFFER, .byteOffset = dataOff - parentOff.
  // Without a length (a DataView's alone) it runs to the buffer's end, whose byte length
  // the buffer's header holds, from `off` or 0, and a resizable buffer's view tracks it.
  const viewInPlace = (buf, off, len, stride, aux) => {
    setLinkDemand('typedView')  // subview aliases the parent buffer — SLP must not assume disjoint bases
    const src = temp('tvs'), parentOff = tempI32('tvp'), byteLen = tempI32('tvb'), dst = tempI32('tvd')
    const at = len == null ? tempI32('tvo') : null
    // (the pieces of this view's own kind, built before the nested emits below: a sibling
    // constructor they recurse into, `new Int32Array(buf, 0, new Float64Array(3).length)`,
    // must not change them, .work/archive/todo.md §TYPED-INDEX / §KERNEL LEG ZERO FAILS)
    const strideConst = ['i32.const', stride], tagIR = mkPtrIR(PTR.TYPED, aux, ['local.get', `$${dst}`])
    const bytes = (n) => stride === 1 ? n : ['i32.mul', n, strideConst]
    const ownedBase = ownedBufferBase(buf)
    return typed(['block', ['result', 'f64'],
      ...(ownedBase ? [['local.set', `$${parentOff}`, ownedBase]] : [
        ['local.set', `$${src}`, asF64(emit(buf))],
        ['local.set', `$${parentOff}`, ptrOffsetIR(['local.get', `$${src}`], typeof buf === 'string' ? lookupValType(buf) : valTypeOf(buf))]]),
      ...(at ? [['local.set', `$${at}`, off == null ? ['i32.const', 0] : asI32(emit(off))],
        ['local.set', `$${byteLen}`, ['i32.sub', lenWord(['local.get', `$${parentOff}`]), ['local.get', `$${at}`]]]]
        : [['local.set', `$${byteLen}`, bytes(asI32(emit(len)))]]),
      ['local.set', `$${dst}`, ['call', '$__alloc', ['i32.const', 16]]],
      ['i32.store', ['local.get', `$${dst}`], ['local.get', `$${byteLen}`]],
      ['i32.store', ['i32.add', ['local.get', `$${dst}`], ['i32.const', 4]],
        ['i32.add', ['local.get', `$${parentOff}`], at ? ['local.get', `$${at}`] : asI32(emit(off))]],
      ['i32.store', ['i32.add', ['local.get', `$${dst}`], ['i32.const', 8]], ['local.get', `$${parentOff}`]],
      ...(worded() ? [['i32.store', 'offset=12', ['local.get', `$${dst}`], ['i32.const', at && rz() ? VIEW_TRACKS : 0]]] : []),
      tagIR], 'f64')
  }
  // An offset or a length as the number `__ta_view` takes it (its ToIndex is the helper's):
  // ToNumber in place. The full conversion links the string formatting chain, so it serves a
  // value known to be no number, or a program that links it already; a value of open kind in
  // any other converts in place, as the one-argument size does (a box reads as 0, `true` as 1).
  const indexArg = (t, kind) => {
    const v = typed(['local.get', `$${t}`], 'f64')
    if (kind === VAL.NUMBER) return v
    if (kind != null || ctx.core.includes.has('__to_num')) return toNumF64(t, v)
    return ['select', v, ['f64.convert_i32_s', ['i64.eq', ['i64.reinterpret_f64', v], ['i64.const', TRUE_NAN]]], ['f64.eq', v, v]]
  }
  // A length as `__ta_view` takes it: absent (undefined: the view runs to the buffer's end) or a number.
  const lengthArg = (t, kind) => kind === VAL.NUMBER ? indexArg(t, kind)
    : typed(['if', ['result', 'f64'], isUndef(typed(['local.get', `$${t}`], 'f64')),
      ['then', ['local.get', `$${t}`]], ['else', indexArg(t, kind)]], 'f64')

  // Constructor: new Float64Array(len) | new F64Array(arr) | new F64Array(buf) | new F64Array(buf, off, len)
  for (const [name, elemType] of Object.entries(TYPED_ELEM_CODE)) {
    const aux = typedAux(name)
    const stride = STRIDE[elemType]
    ctx.core.emit[`new.${name}`] = (lenExpr, offsetExpr, lenExpr2, ofClass) => {
      // a class's constructor: the view, then the class it is an instance of
      if (ofClass != null) {
        inc('__view_of_class')
        const v = temp('tvc')
        return typed(['block', ['result', 'f64'],
          ['local.set', `$${v}`, asF64(ctx.core.emit[`new.${name}`](lenExpr, offsetExpr, lenExpr2))],
          ['call', '$__view_of_class', ['i64.reinterpret_f64', ['local.get', `$${v}`]], asI32(emit(ofClass))],
          ['local.get', `$${v}`]], 'f64')
      }
      // the declarator's marks on this construction, taken before any nested emit can see
      // them: a read buffer's (no zero fill) and a guard's view's (its source's own bytes)
      const decl = ctx.func.declInit
      ctx.func.declInit = null
      const fill = decl?.noFill !== true, own = decl?.own === true
      setLinkDemand('typedarray')
      if (name === 'Float16Array') setLinkDemand('f16')
      if (name === 'Uint8ClampedArray') setLinkDemand('clamped')
      // This constructor's element kind, in resolveElem's shape, read from the
      // loop's captures before any nested emit (the closure-capture hazard below).
      const elem = { et: elemType, name, isBigInt: name === 'BigInt64Array' || name === 'BigUint64Array',
        isF16: name === 'Float16Array', isClamped: name === 'Uint8ClampedArray' }
      const srcType = typeof lenExpr === 'string' ? lookupValType(lenExpr) : valTypeOf(lenExpr)
      // A view of a typed array's own bytes (`ownBytes`, or a guard's view, `own`) is built
      // in place (`viewInPlace`); any other (source, offset, length) is the general form below.
      // (The view's stride and aux are read from this closure's captures before any nested
      // emit: a sibling constructor's would otherwise show once this file is kernel-compiled.)
      if (offsetExpr != null && lenExpr2 != null && (own || ownBytes(lenExpr, offsetExpr, lenExpr2, stride)))
        return viewInPlace(lenExpr, offsetExpr, lenExpr2, stride, typedAux(name, true))
      // TypedArray(typedArray) COPIES into fresh storage with element conversion —
      // spec: only (buffer[, off, len]) constructs a view. A source of the same
      // byte layout (sameBytes) is one memory.copy; a source of another static
      // kind converts through inline loads; a typed source of unknown kind (`s`
      // null) asks its aux byte at runtime, then copies, or converts through
      // the in-bounds typed reader. An argument whose kind is open altogether (`probe` false:
      // the runtime dispatch below, one arm of four) only converts: the probe
      // would weigh on every `new Float64Array(n)` sized by a parameter. Stores
      // convert to THIS constructor's kind: `new Float64Array(int32Arr)` converts.
      const copyFromTyped = (srcTemp, s, probe = true) => {
        inc('__len')
        const k = SHIFT[elemType]
        const cl = tempI32('tcl'), ci = tempI32('tci')
        const out = allocPtr({ type: PTR.TYPED, aux, len: ['i32.shl', ['local.get', `$${cl}`], ['i32.const', k]], stride: 1, tag: 'tc' })
        const srcIR = typed(['local.get', `$${srcTemp}`], 'f64'), srcPtr = ['i64.reinterpret_f64', srcIR]
        const at = (base, shift) => ['i32.add', ['local.get', `$${base}`], ['i32.shl', ['local.get', `$${ci}`], ['i32.const', shift]]]
        const copy = (srcData) => ['memory.copy', ['local.get', `$${out.local}`], srcData, ['i32.shl', ['local.get', `$${cl}`], ['i32.const', k]]]
        const loop = (srcElem) => walk(ci, ['local.get', `$${cl}`], [elemStoreIR(elem, at(out.local, k), srcElem)])
        let body
        // (Numbers and BigInts do not mix, 23.2.5.1.2: a source of the other content throws)
        const mixed = throwCodeIR(ERR.BIGINT_UNDEF_MIX)
        if (s && s.isBigInt !== elem.isBigInt) { ctx.runtime.throws = true; return ['block', ['result', 'f64'], ...mixed] }
        if (s && sameBytes(elem, s)) body = [copy(typedDataAddr(srcIR, s.isView))]
        else if (s) {
          const sp = tempI32('tcp')
          body = [['local.set', `$${sp}`, typedDataAddr(srcIR, s.isView)], ...loop(typed(elemLoadIR(s, at(sp, SHIFT[s.et])), 'f64'))]
        } else {
          // The receiver is typed on this arm and the loop owns its fixed
          // extent; only aux/element dispatch remains, including view offsets.
          inc('__typed_get_idx')
          const convert = loop(typed(['call', '$__typed_get_idx', srcPtr, ['local.get', `$${ci}`]], 'f64'))
          if (!probe) body = convert
          else {
            inc('__typed_same_bytes', '__ptr_aux', '__typed_data')
            body = [['if', ['call', '$__typed_same_bytes', ['i32.const', aux], ['call', '$__ptr_aux', srcPtr]],
              ['then', copy(['call', '$__typed_data', srcPtr])],
              ['else', ...convert]]]
          }
        }
        const mixes = !s && representationProgramHasBigint(ctx)
        if (mixes) { ctx.runtime.throws = true; inc('__ptr_aux') }
        return ['block', ['result', 'f64'],
          ...(mixes ? [['if', ['i32.ne', ['i32.and', ['call', '$__ptr_aux', srcPtr], ['i32.const', TYPED_ELEM_BIGINT_FLAG]], ['i32.const', elem.isBigInt ? TYPED_ELEM_BIGINT_FLAG : 0]],
            ['then', ...mixed]]] : []),
          ['local.set', `$${cl}`, ['call', '$__len', srcPtr]],
          out.init,
          ...body,
          out.ptr]
      }
      // An argument of open kind dispatches at run time: a primitive sizes an
      // owned array, an array or a typed array is copied, a buffer is viewed
      // (`viewArm`, given the temp holding it; the bare retag by default), a
      // Set, a Map or an array-like object is iterated. `pre` runs after the
      // source is evaluated and before the dispatch: a later argument's own
      // evaluation (`new Uint8Array(src, byteOffset)`).
      const runtimeSource = (lenExpr, viewArm = null, pre = []) => {
        setLinkDemand('typedView')  // unknown arg: runtime may take the buffer zero-copy-view branch

        // Runtime dispatch: number → allocate; array/typed → copy elements; buffer → zero-copy view.
        const src = temp('ts')
        const len = tempI32('tl')
        const shift = SHIFT[elemType]
        const numBytes = ['i32.shl', ['local.get', `$${len}`], ['i32.const', shift]]
        const numAlloc = allocPtr({ type: PTR.TYPED, aux, len: numBytes, stride: 1, tag: 'ta' })
        // Build the elemType-closing branches BEFORE emit(lenExpr) — same
        // self-compile closure-capture-after-nested-emit hazard as the srcType===
        // VAL.TYPED branch above (a nested `new.${name}` instance inside
        // lenExpr can corrupt this closure's own captured elemType/aux/name
        // once compiled by the kernel); both calls already ran unconditionally
        // at this point in source order (JS builds the whole if/else IR tree
        // regardless of which runtime branch fires), so hoisting them earlier
        // changes nothing about which compile-time calls happen — only their
        // order relative to emit(lenExpr).
        const view = ctx.summary.at(ctx.func.current), argKind = view.kindOfExpr(lenExpr), open = unknownKind(argKind), names = (tag) => !open && hasTag(argKind, tag)
        // What is no array and no primitive lands in a fresh array first, and the array copy takes it from there: a Set or a Map
        // by the collection module's normalizer, where the argument's own kind names one or some binding of the program holds
        // one, which pays that module already (a host object arrives as an external value, never as one of these); anything
        // else by what it lists.
        const collections = ctx.core.emit['__iter_arr'] && (names(K.SET) || names(K.MAP) || open && (ctx.summary.holdsKind(K.SET) || ctx.summary.holdsKind(K.MAP)))
        const objects = open || (tagsOf(argKind) & ~(ATOMS | bitOf(K.STRING) | bitOf(K.BIGINT) | bitOf(K.ARRAY) | bitOf(K.TYPED) | bitOf(K.BUFFER))) !== 0
        const elem = open && ctx.summary.holdsKind(K.MAP) ? ANY : view.listElemOf(lenExpr)
        const fromArrIR = fromArrayOf.get(name)(src, elem)
        const copyTypedIR = copyFromTyped(src, null, false)
        // The argument's kind decides (23.2.5.1): a number, or any primitive
        // (a string, a boolean, a nullish atom) sizes a fresh array through
        // ToIndex, whose ToNumber converts a string and rejects a BigInt or a
        // Symbol; an array, a typed array and a buffer copy or view; a Set or
        // a Map iterates; any other object is an array-like (Array.from).
        const isKind = (k) => ptrTypeEq(['local.get', `$${src}`], k)
        const srcBits = ['i64.reinterpret_f64', ['local.get', `$${src}`]]
        // The primitive's ToNumber: the saturating truncation reads undefined, null and false as 0 already, and `true` adds its
        // 1. Text and a BigInt go through the conversion an element takes.
        const boxedSize = open || names(K.STRING) || names(K.BIGINT)
        const lenOf = boxedSize
          ? ['i32.trunc_sat_f64_s', ['if', ['result', 'f64'],
              ['f64.eq', ['local.get', `$${src}`], ['local.get', `$${src}`]],
              ['then', ['local.get', `$${src}`]],
              ['else', ['call', elemToNum(open ? null : STRING), srcBits]]]]
          : ['i32.add', ['i32.trunc_sat_f64_s', ['local.get', `$${src}`]], ['i64.eq', srcBits, ['i64.const', TRUE_NAN]]]
        const sizeIR = ['block', ['result', 'f64'],
          ['local.set', `$${len}`, lenOf],
          typedLenGuard(len, shift),
          numAlloc.init,
          numAlloc.ptr]
        const viewIR = viewArm ? viewArm(src) : mkPtrIR(PTR.TYPED, aux, onGrid(shift ? (1 << shift) - 1 : 0, ['call', '$__ptr_offset', srcBits]))
        // Built before emit(lenExpr), like fromArrIR and copyTypedIR (the closure-capture hazard above).
        const lists = [], becomes = (test, value) => lists.push(['if', test, ['then', ['local.set', `$${src}`, value]]])
        if (collections) becomes(['i32.or', isKind(PTR.SET), isKind(PTR.MAP)], asF64(emit(['()', '__iter_arr', ['__raw_local', src]])))
        if (objects) becomes(['i32.eqz', ['i32.and', ['i32.shl', ['i32.const', 1], ['call', '$__ptr_type', srcBits]],
          ['i32.const', 1 << PTR.ATOM | 1 << PTR.STRING | 1 << PTR.BIGINT | 1 << PTR.ARRAY | 1 << PTR.TYPED | 1 << PTR.BUFFER]]], ['f64.reinterpret_i64', listOf(argKind, srcBits)])
        const listed = lists.length ? [['if', ['f64.ne', ['local.get', `$${src}`], ['local.get', `$${src}`]], ['then', ...lists]]] : []
        const copied = ['i32.or', isKind(PTR.ARRAY), ['i32.or', isKind(PTR.TYPED), isKind(PTR.BUFFER)]]
        return typed(['block', ['result', 'f64'],
          ['local.set', `$${src}`, asF64(emit(lenExpr))],
          ...pre,
          ...listed,
          ['if', ['result', 'f64'],
            ['i32.or', ['f64.eq', ['local.get', `$${src}`], ['local.get', `$${src}`]], ['i32.eqz', copied]],
            ['then', sizeIR],
            ['else', ['if', ['result', 'f64'], isKind(PTR.ARRAY),
              ['then', fromArrIR],
              ['else', ['if', ['result', 'f64'], isKind(PTR.TYPED), ['then', copyTypedIR], ['else', viewIR]]]]]]], 'f64')
      }
      // (source, byteOffset[, length]): a buffer is viewed from that offset, to its end
      // or for that many elements (InitializeTypedArrayFromArrayBuffer, `__ta_view`);
      // anything else is what the one-argument form makes of it, the offset and the
      // length evaluated and unused. The plan holds a three-argument construction a view
      // (typed-provenance.js typedElemCtor), so there the copy is viewed whole
      // (`__ta_as_view`): one array to JavaScript, a view's descriptor to its accesses.
      if (offsetExpr != null) {
        const whole = (ir) => lenExpr2 == null ? ir : (inc('__ta_as_view'), typed(['call', '$__ta_as_view', ['i64.reinterpret_f64', asF64(ir)]], 'f64'))
        // a source that is no buffer ignores arguments whose evaluation does nothing
        const inert = (e) => e == null || typeof e === 'string' || Array.isArray(e) && (e[0] == null || e[0] === 'str')
        if (srcType != null && srcType !== VAL.BUFFER && inert(offsetExpr) && inert(lenExpr2))
          return whole(ctx.core.emit[`new.${name}`](lenExpr))
        setLinkDemand('typedView')
        ctx.runtime.throws = true
        inc('__ta_view')
        const viewAux = typedAux(name, true), shiftConst = ['i32.const', SHIFT[elemType]]
        const at = temp('tvo'), n = lenExpr2 != null ? temp('tvn') : null
        ctx.runtime.views |= (SHIFT[elemType] ? 1 : 0) | (n ? 2 : 0)
        const offsetKind = valTypeOf(offsetExpr), lengthKind = n && valTypeOf(lenExpr2)
        const viewArm = (s) => typed(['call', '$__ta_view', ['i64.reinterpret_f64', ['local.get', `$${s}`]],
          indexArg(at, offsetKind), n ? lengthArg(n, lengthKind) : undefExpr(), shiftConst, ['i32.const', viewAux]], 'f64')
        const pre = [['local.set', `$${at}`, asF64(emit(offsetExpr))], ...(n ? [['local.set', `$${n}`, asF64(emit(lenExpr2))]] : [])]
        if (srcType !== VAL.BUFFER) return whole(runtimeSource(lenExpr, viewArm, pre))
        const s = temp('tvs')
        return typed(['block', ['result', 'f64'], ['local.set', `$${s}`, asF64(emit(lenExpr))], ...pre, viewArm(s)], 'f64')
      }
      // Single arg array-like source: copy elements instead of treating the pointer as a length.
      if (srcType === VAL.ARRAY && fromArrayOf.has(name))
        return fromArrayOf.get(name)(lenExpr)
      if (srcType === VAL.TYPED) {
        const src = temp('ts')
        // Build copyFromTyped's IR BEFORE emit(lenExpr) recurses into a sibling
        // new.${name} closure instance (composing typed-array ctors, e.g.
        // `new Int32Array(new Float64Array(...))`) — self-compile closure-capture-
        // after-nested-emit class (.work/archive/todo.md §TYPED-INDEX KERNEL
        // MISCOMPILE): a free variable this closure captures (elemType/aux/
        // stride/name, from the `for (const [name, elemType] of ...)` loop
        // above) read AFTER a nested emit() call can observe the OTHER
        // iteration's values once this file is compiled by the kernel — native
        // (interpreted) execution never exposes it. copyFromTyped(src) only
        // needs src's temp NAME (already allocated), not its emitted value, so
        // building it first is behavior-identical — same IR tree, reassembled.
        const copyIR = copyFromTyped(src, resolveElem(lenExpr))
        return typed(['block', ['result', 'f64'],
          ['local.set', `$${src}`, asF64(emit(lenExpr))],
          copyIR], 'f64')
      }
      // Reinterpret on a buffer: zero-copy view. TYPED retagged at the same offset —
      // the byteLen header is shared with the parent. __len(view) = byteLen >> shift
      // computes elemCount for this view's elemType.
      if (srcType === VAL.BUFFER) {
        setLinkDemand('typedView')  // zero-copy reinterpret aliases the source — SLP must not pack across it
        const grid = wholeGrid(lenExpr, stride)  // (read before the nested emit, like the view's stride)
        return mkPtrIR(PTR.TYPED, aux, onGrid(grid, ownedBufferBase(lenExpr) ?? ['call', '$__ptr_offset', ['i64.reinterpret_f64', asF64(emit(lenExpr))]]))
      }
      // A Set or a Map iterates, any other object is an array-like (23.2.5.1
      // steps 6-8); both land in a fresh array the copy takes from there.
      if ((srcType === VAL.SET || srcType === VAL.MAP) && fromArrayOf.has(name))
        return fromArrayOf.get(name)(callNode('__iter_arr', lenExpr), ctx.summary.at(ctx.func.current).listElemOf(lenExpr))
      if ((srcType === VAL.OBJECT || srcType === VAL.HASH) && fromArrayOf.has(name))
        return fromArrayOf.get(name)(callNode('Array.from', lenExpr), ANY)
      // (a Date and a regular expression have no length)
      if (srcType === VAL.DATE || srcType === VAL.REGEX) return ctx.core.emit[`new.${name}`]([',', lenExpr, [null, 0]])
      if (srcType == null && fromArrayOf.has(name)) return runtimeSource(lenExpr)
      // Normal: allocate fresh typed array (lenExpr is numeric size). Header stores byteLen.
      // The size is ToIndex: NaN is 0, a fraction truncates, and a negative or a
      // byte count past the heap's i32 span is a RangeError (typedLenGuard), where
      // the shifted count would otherwise wrap into a short or corrupt allocation.
      const shift = SHIFT[elemType]
      const staticLen = staticStorageLen(ctx, lenExpr)
      const staticBytes = staticLen == null ? null : staticLen * (2 ** shift)
      if (staticBytes != null && staticBytes <= STATIC_TYPED_MAX_BYTES)
        return typed(staticStoragePtr(aux, staticBytes), 'f64')
      const lenL = tempI32('tan')
      const out = allocPtr({ type: PTR.TYPED, aux,
        len: ['i32.shl', ['local.get', `$${lenL}`], ['i32.const', shift]], stride: 1, tag: 'ta', fill })
      // ToIndex: a proven number truncates in place (a literal folds to its
      // constant), anything else converts first (a string parses, a BigInt throws).
      const lenIR = asI32Sat(valTypeOf(lenExpr) === VAL.NUMBER ? emit(lenExpr) : toNumF64(lenExpr, emit(lenExpr)))
      const known = lenIR[0] === 'i32.const' && typeof lenIR[1] === 'number' ? lenIR[1] >>> 0 : null
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${lenL}`, lenIR],
        ...(known == null ? [typedLenGuard(lenL, shift)] : known >= MAX_TYPED_BYTES >>> shift ? [typedLenThrow()] : []),
        out.init,
        out.ptr], 'f64')
    }
  }

  // === ArrayBuffer (PTR.BUFFER) and DataView ===
  // ArrayBuffer: first-class byte storage with [-8:byteLen][-4:byteCap][bytes].
  // DataView: passthrough ptr to the same BUFFER — DataView methods operate on raw bytes via offset.

  // ToIndex + allocation-ceiling for ArrayBuffer byte lengths: ToInteger (NaN→0,
  // trunc toward zero), then a RangeError for negatives and for any size jz
  // cannot represent as an i32 byte count. The ceiling sits just below 2^31 so
  // the trunc never traps and leaves room for the 8-byte buffer header — this
  // also rejects the spec's ≥2^53 case and genuinely un-allocatable sizes.
  ctx.core.stdlib['__ab_len'] = `(func $__ab_len (param $n f64) (result i32)
    (if (f64.ne (local.get $n) (local.get $n)) (then (local.set $n (f64.const 0))))
    (local.set $n (f64.trunc (local.get $n)))
    (if (i32.or
          (f64.lt (local.get $n) (f64.const 0))
          (f64.ge (local.get $n) (f64.const 2147483640)))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.ARRAY_BUFFER_LENGTH)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.ARRAY_BUFFER_LENGTH)}))))
    (i32.trunc_f64_s (local.get $n)))`

  // new TypedArray(buffer), the buffer viewed whole (`onGrid`): its data offset, past the test
  // of its byte length against the element grid (`$mask`, the element's bytes less one).
  ctx.core.stdlib['__ta_whole'] = () => `(func $__ta_whole (param $root i32) (param $mask i32) (result i32)
    (if (i32.and (i32.load (i32.sub (local.get $root) (i32.const 8))) (local.get $mask))
      (then ${rz() ? `(if (i64.ne (i64.load (i32.sub (local.get $root) (i32.const 16))) (i64.const ${RESIZABLE_MARK}))
        (then ${throwWat('lengthAlign')}))` : throwWat('lengthAlign')}))
    (local.get $root))`

  // new TypedArray(buffer, byteOffset[, length]) and new DataView(buffer[, byteOffset[,
  // byteLength]]): the view of `buffer` from byteOffset, to its end where the length is
  // undefined, else for that many elements (InitializeTypedArrayFromArrayBuffer, the
  // DataView constructor; its caller has the buffer). ToIndex the offset and a RangeError
  // for an offset off the element grid; then, to the end, a
  // RangeError for a buffer byte length off it or an offset past the end; for a length,
  // ToIndex it and a RangeError where the view's bytes run past the buffer's. `$shift`
  // is the element's (0 for a DataView), `$aux` the view's own (element code | view).
  // The tests are those the program's views can fail (`ctx.runtime.views`): the grid's
  // where an element is wider than a byte, the length's where a call gives one.
  ctx.core.stdlib['__ta_view'] = () => {
    const grid = ctx.runtime.views & 1, sized = ctx.runtime.views & 2
    const toEnd = `${rz() ? `;; a resizable buffer's view tracks its length, which need not fill the element grid
        (local.set $track (i64.eq (i64.load (i32.sub (local.get $root) (i32.const 16))) (i64.const ${RESIZABLE_MARK})))
        ${grid ? `(if (i32.and (i32.eqz (local.get $track)) (i32.ne (i32.and (local.get $len) (local.get $mask)) (i32.const 0)))
          (then ${throwWat('lengthAlign')}))` : ''}` : grid ? `(if (i32.and (local.get $len) (local.get $mask)) (then ${throwWat('lengthAlign')}))` : ''}
        (if (i32.gt_u (local.get $off) (local.get $len)) (then ${throwWat('offsetBounds')}))
        (local.set $bytes (i32.sub (local.get $len) (local.get $off)))`
    return `(func $__ta_view (param $buf i64) (param $o f64) (param $n f64) (param $shift i32) (param $aux i32) (result f64)
    (local $off i32) (local $mask i32) (local $root i32) (local $len i32) (local $desc i32) (local $track i32) (local $bytes i32)
    (if (f64.ne (local.get $o) (local.get $o)) (then (local.set $o (f64.const 0))))
    (local.set $o (f64.trunc (local.get $o)))
    (if (i32.or (f64.lt (local.get $o) (f64.const 0)) (f64.ge (local.get $o) (f64.const 2147483640)))
      (then ${throwWat('offsetBounds')}))
    (local.set $off (i32.trunc_f64_u (local.get $o)))
    (local.set $mask (i32.sub (i32.shl (i32.const 1) (local.get $shift)) (i32.const 1)))
    ${grid ? `(if (i32.and (local.get $off) (local.get $mask)) (then ${throwWat('offsetAlign')}))` : ''}
    (local.set $root (call $__ptr_offset (local.get $buf)))
    (local.set $len (i32.load (i32.sub (local.get $root) (i32.const 8))))
    ${sized ? `(if (i64.eq (i64.reinterpret_f64 (local.get $n)) (i64.const ${UNDEF_NAN}))
      (then ${toEnd})
      (else
        (if (f64.ne (local.get $n) (local.get $n)) (then (local.set $n (f64.const 0))))
        (local.set $n (f64.trunc (local.get $n)))
        (if (i32.or (f64.lt (local.get $n) (f64.const 0))
              (f64.gt (f64.add (f64.convert_i32_u (local.get $off)) (f64.mul (local.get $n) (f64.convert_i32_u (i32.add (local.get $mask) (i32.const 1)))))
                (f64.convert_i32_u (local.get $len))))
          (then ${throwWat('lengthBounds')}))
        (local.set $bytes (i32.shl (i32.trunc_f64_u (local.get $n)) (local.get $shift)))))` : toEnd}
    (local.set $desc (call $__alloc (i32.const 16)))
    (i32.store (local.get $desc) (local.get $bytes))
    (i32.store offset=4 (local.get $desc) (i32.add (local.get $root) (local.get $off)))
    (i32.store offset=8 (local.get $desc) (local.get $root))
    ${worded() ? '(i32.store offset=12 (local.get $desc) (local.get $track))' : ''}
    (call $__mkptr (i32.const ${PTR.TYPED}) (local.get $aux) (local.get $desc)))`
  }

  // new ArrayBuffer(n) → allocate n bytes, return as BUFFER pointer.
  // Length is ToNumber-coerced (ToIndex) so a Symbol length raises a TypeError;
  // __ab_len then throws a RangeError on a negative or oversized request.
  const arrayBufferCtor = (sizeExpr, optsExpr) => {
    ctx.runtime.throws = true
    inc('__ab_len')
    if (optsExpr === undefined) {
      const n = typed(['call', '$__ab_len', toNumF64(sizeExpr, emit(sizeExpr))], 'i32')
      const out = allocPtr({ type: PTR.BUFFER, len: n, stride: 1, tag: 'ab' })
      return typed(['block', ['result', 'f64'], out.init, out.ptr], 'f64')
    }
    // new ArrayBuffer(length, options) (25.1.4.1): both arguments evaluate, then
    // ToIndex(length), then options.maxByteLength where options is an object.
    // Absent or undefined, the buffer is fixed; else a resizable one reserves
    // ToIndex of it (`$__ab_new`), a RangeError below the length. A literal
    // object's entries evaluate in place: reading one of them runs nothing.
    const s = temp('abs'), mv = temp('abm'), n = tempI32('abn')
    const pre = [['local.set', `$${s}`, asF64(emit(sizeExpr))]]
    const entries = Array.isArray(optsExpr) && optsExpr[0] === '{}' ? literalOptionEntries(optsExpr) : null
    if (entries) {
      let found = false
      for (const [key, value] of entries) {
        const v = asF64(emit(value))
        if (key === 'maxByteLength') { pre.push(['local.set', `$${mv}`, v]); found = true }
        else pre.push(['drop', v])
      }
      if (!found) pre.push(['local.set', `$${mv}`, undefExpr()])
    } else {
      const o = temp('abo')
      pre.push(['local.set', `$${o}`, asF64(emit(optsExpr))])
      // Get happens after ToIndex(length); a nullish options names nothing
      pre.push(['local.set', `$${n}`, ['call', '$__ab_len', toNumF64(s, typed(['local.get', `$${s}`], 'f64'))]],
        ['local.set', `$${mv}`, ['if', ['result', 'f64'], isNullish(typed(['local.get', `$${o}`], 'f64')),
          ['then', undefExpr()], ['else', asF64(emit(['.', ['__raw_local', o], 'maxByteLength']))]]])
    }
    if (entries) pre.push(['local.set', `$${n}`, ['call', '$__ab_len', toNumF64(s, typed(['local.get', `$${s}`], 'f64'))]])
    const out = allocPtr({ type: PTR.BUFFER, len: ['local.get', `$${n}`], stride: 1, tag: 'ab' })
    if (!rz()) {
      // the program names no maxByteLength (prepare): the options read nothing a fixed buffer needs
      return typed(['block', ['result', 'f64'], ...pre, out.init, out.ptr], 'f64')
    }
    inc('__ab_new')
    return typed(['block', ['result', 'f64'], ...pre,
      ['if', ['result', 'f64'], isUndef(typed(['local.get', `$${mv}`], 'f64')),
        ['then', ['block', ['result', 'f64'], out.init, out.ptr]],
        ['else', ['call', '$__ab_new', ['local.get', `$${n}`], toNumF64(mv, typed(['local.get', `$${mv}`], 'f64'))]]]], 'f64')
  }
  ctx.core.emit['new.ArrayBuffer'] = arrayBufferCtor
  // A literal options object's [key, value] entries, or null where one is not plain.
  const literalOptionEntries = (node) => {
    const list = node.length === 2 && Array.isArray(node[1]) && (node[1][0] === ',' || node[1][0] === ';') ? node[1].slice(1) : node.slice(1).filter(e => e != null)
    const out = []
    for (const e of list) {
      if (!Array.isArray(e) || e[0] !== ':') return null
      const k = typeof e[1] === 'string' ? e[1] : Array.isArray(e[1]) && e[1][0] === 'str' ? e[1][1] : null
      // an accessor (jzify's `name__get` slot) runs on the read: the generic read keeps its order
      if (k == null || /__(get|set)$/.test(k)) return null
      out.push([k, e[2]])
    }
    return out
  }

  // A resizable ArrayBuffer (layout.js RESIZABLE_MARK): ToIndex its maximum, a
  // RangeError past wasm32's reach or below the length; the block reserves the
  // maximum, zeroed, and its header names the current length.
  ctx.core.stdlib['__ab_new'] = `(func $__ab_new (param $n i32) (param $max f64) (result f64)
    (local $m i32) (local $p i32)
    (if (f64.ne (local.get $max) (local.get $max)) (then (local.set $max (f64.const 0))))
    (local.set $max (f64.trunc (local.get $max)))
    (if (i32.or (f64.lt (local.get $max) (f64.const 0)) (f64.ge (local.get $max) (f64.const 2147483640)))
      (then ${throwWat('maxLength')}))
    (local.set $m (i32.trunc_f64_u (local.get $max)))
    (if (i32.gt_u (local.get $n) (local.get $m)) (then ${throwWat('maxLength')}))
    (local.set $p (call $__alloc_hdr_n (local.get $n) (local.get $m) (i32.const 1)))
    (i64.store (i32.sub (local.get $p) (i32.const 16)) (i64.const ${RESIZABLE_MARK}))
    (call $__mkptr (i32.const ${PTR.BUFFER}) (i32.const 0) (local.get $p)))`

  // buffer.resize(newLength) (25.1.6.6): a TypeError for a fixed buffer, before
  // the length converts; then ToIndex, a RangeError past the maximum. Growth
  // zeroes the bytes it reveals (shrinking left them in the reservation).
  ctx.core.stdlib['__ab_resizable_check'] = `(func $__ab_resizable_check (param $buf i64)
    (if (i32.or (i32.ne (call $__ptr_type (local.get $buf)) (i32.const ${PTR.BUFFER})) (i32.eqz (call $__ab_resizable (local.get $buf))))
      (then ${throwWat('notResizable')})))`
  ctx.core.stdlib['__ab_resize'] = `(func $__ab_resize (param $buf i64) (param $v f64)
    (local $off i32) (local $n i32) (local $len i32)
    (local.set $off (call $__ptr_offset (local.get $buf)))
    (if (f64.ne (local.get $v) (local.get $v)) (then (local.set $v (f64.const 0))))
    (local.set $v (f64.trunc (local.get $v)))
    (if (i32.or (f64.lt (local.get $v) (f64.const 0)) (f64.gt (local.get $v) (f64.convert_i32_u (i32.load (i32.sub (local.get $off) (i32.const 4))))))
      (then ${throwWat('resizeLength')}))
    (local.set $n (i32.trunc_f64_u (local.get $v)))
    (local.set $len (i32.load (i32.sub (local.get $off) (i32.const 8))))
    (if (i32.gt_u (local.get $n) (local.get $len))
      (then (memory.fill (i32.add (local.get $off) (local.get $len)) (i32.const 0) (i32.sub (local.get $n) (local.get $len)))))
    ;; a buffer the module made at its start takes back its length at memory.reset
    ${durableLenLogIR('off')}
    (i32.store (i32.sub (local.get $off) (i32.const 8)) (local.get $n)))`
  ctx.core.emit['.buffer:resize'] = (obj, len) => {
    ctx.runtime.throws = true
    inc('__ab_resizable_check', '__ab_resize')
    const b = temp('abr'), v = temp('abv')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${b}`, asF64(emit(obj))],
      ['local.set', `$${v}`, asF64(emit(len ?? [, undefined]))],
      ['call', '$__ab_resizable_check', ['i64.reinterpret_f64', ['local.get', `$${b}`]]],
      ['call', '$__ab_resize', ['i64.reinterpret_f64', ['local.get', `$${b}`]], toNumF64(v, typed(['local.get', `$${v}`], 'f64'))],
      undefExpr()], 'f64')
  }

  // The class a view is an instance of, by its number: named by its constructor, and asked of any value, 0 for one
  // that is no instance of a class over a typed array (jzify/classes.js).
  ctx.core.stdlib['__view_of_class'] = `(func $__view_of_class (param $p i64) (param $id i32)
    (local $d i32)
    (local.set $d (i32.wrap_i64 (local.get $p)))
    (i32.store offset=12 (local.get $d) (i32.or (i32.load offset=12 (local.get $d)) (i32.shl (local.get $id) (i32.const ${VIEW_CLASS_SHIFT})))))`
  ctx.core.stdlib['__class_of_view'] = `(func $__class_of_view (param $v i64) (result i32)
    (if (result i32) (i32.eq (i32.and (i32.wrap_i64 (i64.shr_u (local.get $v) (i64.const 32))) (i32.const ${VIEW_HI_MASK})) (i32.const ${encodePtrHi(PTR.TYPED, TYPED_ELEM_VIEW_FLAG) | 0}))
      (then (i32.shr_u (i32.load offset=12 (i32.wrap_i64 (local.get $v))) (i32.const ${VIEW_CLASS_SHIFT})))
      (else (i32.const 0))))`

  // A typed array as a view: an owned one viewed whole, its descriptor over its own bytes
  // (byteOffset 0, its buffer its own); a view as it is.
  ctx.core.stdlib['__ta_as_view'] = () => `(func $__ta_as_view (param $p i64) (result f64)
    (local $aux i32) (local $data i32) (local $desc i32)
    (local.set $aux (call $__ptr_aux (local.get $p)))
    (if (i32.and (local.get $aux) (i32.const ${TYPED_ELEM_VIEW_FLAG})) (then (return (f64.reinterpret_i64 (local.get $p)))))
    (local.set $data (call $__ptr_offset (local.get $p)))
    (local.set $desc (call $__alloc (i32.const 16)))
    (i32.store (local.get $desc) (i32.load (i32.sub (local.get $data) (i32.const 8))))
    (i32.store offset=4 (local.get $desc) (local.get $data))
    (i32.store offset=8 (local.get $desc) (local.get $data))
    ${worded() ? '(i32.store offset=12 (local.get $desc) (i32.const 0))' : ''}
    (call $__mkptr (i32.const ${PTR.TYPED}) (i32.or (local.get $aux) (i32.const ${TYPED_ELEM_VIEW_FLAG})) (local.get $desc)))`

  // new DataView(buffer, byteOffset?, byteLength?) — a first-class view object,
  // represented exactly like a typed-array subview: a 16-byte descriptor
  // [byteLen:i32][dataOff:i32][parentOff:i32][track] behind a TYPED|view pointer,
  // made by `__ta_view` at an element of one byte (the RangeErrors of an offset or a
  // length past its end), after the TypeError of a source that is no buffer, or in place
  // over a typed array's own bytes (`viewInPlace`). Because the
  // view extent lives in the descriptor, .byteLength/.byteOffset/.buffer and the
  // get/set bounds checks all read it at runtime — correct regardless of how the
  // receiver variable was assigned, and ArrayBuffer.isView(dv) is true.
  ctx.core.emit['new.DataView'] = (bufExpr, offExpr, lenExpr) => {
    setLinkDemand('typedarray')
    setLinkDemand('typedView')
    // (in range by construction: a buffer whole, `new DataView(buf)`, or a typed array's own
    // bytes, `new DataView(x.buffer, x.byteOffset[, x.byteLength])`)
    if (offExpr == null ? lenExpr == null && valTypeOf(bufExpr) === VAL.BUFFER : ownBytes(bufExpr, offExpr, lenExpr, 1))
      return viewInPlace(bufExpr, offExpr, lenExpr, 1, DATA_VIEW_AUX)
    ctx.runtime.throws = true
    inc('__ta_view')
    const src = temp('dvs'), at = offExpr != null ? temp('dvo') : null, n = lenExpr != null ? temp('dvn') : null
    if (n) ctx.runtime.views |= 2
    const bits = ['i64.reinterpret_f64', ['local.get', `$${src}`]]
    let kindTest = []
    if (valTypeOf(bufExpr) !== VAL.BUFFER) {
      const fail = thrower('notBuffer')
      inc(fail, '__ptr_type')
      kindTest = [['if', ['i32.ne', ['call', '$__ptr_type', bits], ['i32.const', PTR.BUFFER]], ['then', ['call', `$${fail}`], ['unreachable']]]]
    }
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${src}`, asF64(emit(bufExpr))],
      ...(at ? [['local.set', `$${at}`, asF64(emit(offExpr))]] : []),
      ...(n ? [['local.set', `$${n}`, asF64(emit(lenExpr))]] : []),
      ...kindTest,
      ['call', '$__ta_view', ['i64.reinterpret_f64', ['local.get', `$${src}`]],
        at ? indexArg(at, valTypeOf(offExpr)) : ['f64.const', 0],
        n ? lengthArg(n, valTypeOf(lenExpr)) : undefExpr(),
        ['i32.const', 0], ['i32.const', DATA_VIEW_AUX]]], 'f64')
  }

  // .buffer — always aliased (zero-copy). BUFFER: passthrough.
  // Owned TYPED: retag as BUFFER at same offset — the byteLen header is shared.
  // TYPED view (incl. DataView): BUFFER at descriptor[8] (root parent data offset).
  registerGetter('.buffer', (obj) => {
    {
      const ctor = plannedTypedStorageCtor(ctx, obj)
      if (ctor === 'new.ArrayBuffer') return asF64(emit(obj))
      if (ctor?.startsWith('new.')) {
        const isView = ctor.endsWith('.view')
        const name = isView ? ctor.slice(4, -5) : ctor.slice(4)
        if (TYPED_ELEM_CODE[name] != null) {
          const parentOff = isView
            ? ['i32.load', ['i32.add', ptrOffsetIR(emit(obj), VAL.TYPED), ['i32.const', 8]]]
            : ptrOffsetIR(emit(obj), VAL.TYPED)
          return mkPtrIR(PTR.BUFFER, 0, parentOff)
        }
      }
    }
    return bufDyn(obj)
  })

  // .byteLength — BUFFER: raw __len. Owned TYPED: elemCount * stride.
  // View TYPED (incl. DataView): descriptor[0], via the __byte_length fallback.
  registerGetter('.byteLength', (obj) => {
    {
      const ctor = plannedTypedStorageCtor(ctx, obj)
      if (ctor === 'new.ArrayBuffer') {
        return typed(['f64.convert_i32_s', ['call', '$__len', ['i64.reinterpret_f64', asF64(emit(obj))]]], 'f64')
      }
      if (ctor && ctor.startsWith('new.')) {
        const isView = ctor.endsWith('.view')
        const name = isView ? ctor.slice(4, -5) : ctor.slice(4)
        const et = TYPED_ELEM_CODE[name]
        if (et != null) {
          if (isView) {
            return typed(['f64.convert_i32_s',
              rz() ? (inc('__view_bytes'), ['call', '$__view_bytes', ptrOffsetIR(emit(obj), VAL.TYPED)])
                : ['i32.load', ptrOffsetIR(emit(obj), VAL.TYPED)]], 'f64')
          }
          // Same literal-size fact `.length` folds on (module/core.js).
          const known = typeof obj === 'string' ? ctx.func.typedLen?.get(obj) ?? ctx.scope?.globalTypedLen?.get(obj) : null
          if (known != null) return typed(['f64.const', known << SHIFT[et]], 'f64')
          return typed(['f64.convert_i32_s',
            ['i32.shl', ['call', '$__len', ['i64.reinterpret_f64', asF64(emit(obj))]], ['i32.const', SHIFT[et]]]], 'f64')
        }
      }
    }
    return blenDyn(obj)
  })

  // .byteOffset — owned: 0. View: descriptor[4] - descriptor[8].
  registerGetter('.byteOffset', (obj) => {
    {
      const ctor = plannedTypedStorageCtor(ctx, obj)
      if (ctor?.endsWith('.view') && rz()) {
        inc('__view_offset')
        return typed(['f64.convert_i32_s', ['call', '$__view_offset', ptrOffsetIR(emit(obj), VAL.TYPED)]], 'f64')
      }
      if (ctor?.endsWith('.view')) {
        const t = tempI32('bo')
        return typed(['block', ['result', 'f64'],
          ['local.set', `$${t}`, ptrOffsetIR(emit(obj), VAL.TYPED)],
          ['f64.convert_i32_s',
            ['i32.sub',
              ['i32.load', ['i32.add', ['local.get', `$${t}`], ['i32.const', 4]]],
              ['i32.load', ['i32.add', ['local.get', `$${t}`], ['i32.const', 8]]]]]], 'f64')
      }
      if (ctor?.startsWith('new.') && TYPED_ELEM_CODE[ctor.slice(4)] != null) return typed(['f64.const', 0], 'f64')
    }
    return boffDyn(obj)
  })

  // .BYTES_PER_ELEMENT — a typed array's element width: its constructor's where
  // the plan names it, the element code's at run time (a DataView has none).
  // Any other receiver reads the name as an ordinary property.
  registerGetter('.BYTES_PER_ELEMENT', (obj) => {
    const ctor = plannedTypedStorageCtor(ctx, obj)
    const et = ctor?.startsWith('new.') ? TYPED_ELEM_CODE[ctor.endsWith('.view') ? ctor.slice(4, -5) : ctor.slice(4)] : null
    if (et != null) return typed(['block', ['result', 'f64'], ['drop', asF64(emit(obj))], ['f64.const', 1 << SHIFT[et]]], 'f64')
    ctx.module.include('collection')
    ctx.module.include('array')
    inc('__ptr_type', '__ptr_aux', '__typed_shift', '__dyn_get_expr_t_h')
    const o = temp('bpe'), t = tempI32('bpet')
    const og = ['local.get', `$${o}`], bits = ['i64.reinterpret_f64', og]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${o}`, asF64(emit(obj))],
      ['local.set', `$${t}`, ['call', '$__ptr_type', bits]],
      ['if', ['result', 'f64'],
        ['i32.and', ['i32.and', ['f64.ne', og, og], ['i32.eq', ['local.get', `$${t}`], ['i32.const', PTR.TYPED]]],
          ['i32.eqz', ['i32.and', ['call', '$__ptr_aux', bits], ['i32.const', DATA_VIEW_FLAG]]]],
        ['then', ['f64.convert_i32_s', ['i32.shl', ['i32.const', 1], ['call', '$__typed_shift', ['i32.and', ['call', '$__ptr_aux', bits], ['i32.const', 7]]]]]],
        ['else', ['f64.reinterpret_i64', ['call', '$__dyn_get_expr_t_h', bits, asI64(emit(['str', 'BYTES_PER_ELEMENT'])), ['local.get', `$${t}`],
          ['i32.const', strHashLiteral('BYTES_PER_ELEMENT')]]]]]], 'f64')
  })

  // Runtime fallback for .byteOffset when variable view-ness is unknown.
  ctx.core.stdlib['__byte_offset'] = () => `(func $__byte_offset (param $ptr i64) (result i32)
    (local $off i32)
    (if (result i32)
      (i32.and
        (i32.eq (call $__ptr_type (local.get $ptr)) (i32.const ${PTR.TYPED}))
        (i32.ne (i32.and (call $__ptr_aux (local.get $ptr)) (i32.const 8)) (i32.const 0)))
      (then
        (local.set $off (call $__ptr_offset (local.get $ptr)))
        ${rz() ? `(if (i32.and (call $__ptr_aux (local.get $ptr)) (i32.const ${DATA_VIEW_FLAG}))
          (then (drop (call $__dv_bytes (local.get $off)))))
        (call $__view_offset (local.get $off))` : `(i32.sub
          (i32.load (i32.add (local.get $off) (i32.const 4)))
          (i32.load (i32.add (local.get $off) (i32.const 8))))`})
      (else (i32.const 0))))`

  // Inherited accessors, reached only after an own-property lookup misses.
  // Match content after the hash: a colliding or NUL-extended key is not a field.
  ctx.core.stdlib['__typed_prop_get'] = () => {
    const start = dataLen()
    const body = `(func $__typed_prop_get
    (param $ptr i64) (param $key i64) (param $h i32) (param $miss i64) (result i64)
    ${[
      ['length', '(f64.convert_i32_u (call $__len (local.get $ptr)))'],
      ['byteLength', '(f64.convert_i32_u (call $__byte_length (local.get $ptr)))'],
      ['byteOffset', '(f64.convert_i32_u (call $__byte_offset (local.get $ptr)))'],
      ['buffer', '(call $__to_buffer (local.get $ptr))'],
      ['BYTES_PER_ELEMENT', '(f64.convert_i32_u (i32.shl (i32.const 1) (call $__typed_shift (i32.and (call $__ptr_aux (local.get $ptr)) (i32.const 7)))))'],
    ].map(([name, value]) => {
      const key = print(asI64(emit(['str', name])))
      return `(if (i32.eq (local.get $h) (i32.const ${strHashLiteral(name)}))
        (then (if (call $__key_eq (local.get $key) ${key})
          (then ${name === 'length' || name === 'BYTES_PER_ELEMENT' ? `(if (i32.and (call $__ptr_aux (local.get $ptr)) (i32.const ${DATA_VIEW_FLAG}))
            (then (return (local.get $miss))))` : ''}
            (return (i64.reinterpret_f64 ${value}))))))`
    }).join('\n')}
    (local.get $miss))`
    if (dataLen() > start) ctx.runtime.reclaimSpans.push({ fn: '$__typed_prop_get', start, end: dataLen() })
    return body
  }

  // ArrayBuffer.isView(x) — true iff x is a TYPED pointer. Typed arrays and
  // DataViews are both TYPED-tagged (a DataView is a TYPED|view descriptor), so
  // both report true; a bare ArrayBuffer is BUFFER-tagged and reports false.
  ctx.core.emit['ArrayBuffer.isView'] = (v) => {
    if (v === undefined) return typed(['f64.const', 0], 'f64')
    const va = asF64(emit(v))
    return typed(['f64.convert_i32_s', boxedPtrTypeEq(va, PTR.TYPED)], 'f64')
  }

  // buf.slice(begin?, end?) on a BUFFER → fresh BUFFER with the byte range copied.
  // Dispatches statically for proven buffer receivers, including expressions.
  // Indices normalize through __clamp_idx (negative wraps from the end, then
  // clamp to [0, byteLength]) — the same bounds dance as every other range op.
  ctx.core.emit['.buffer:slice'] = (obj, ...args) => {
    const receiver = asF64(emit(obj)), positions = positionArgs(args)
    inc('__clamp_idx')
    const src = temp('bss')
    const beg = tempI32('bsb')
    const end = tempI32('bse')
    const bytes = tempI32('bsn')
    const out = allocPtr({ type: PTR.BUFFER, len: ['local.get', `$${bytes}`], stride: 1, tag: 'bsd' })
    const lenWat = ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${src}`]]]
    const beginWat = positions.index(0)
    const endWat = positions.index(1, lenWat)
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${src}`, receiver],
      ...positions.setup,
      ['local.set', `$${beg}`, ['call', '$__clamp_idx', beginWat, lenWat]],
      ['local.set', `$${end}`, ['call', '$__clamp_idx', endWat, lenWat]],
      ['local.set', `$${bytes}`, ['i32.sub', ['local.get', `$${end}`], ['local.get', `$${beg}`]]],
      ['if',
        ['i32.lt_s', ['local.get', `$${bytes}`], ['i32.const', 0]],
        ['then', ['local.set', `$${bytes}`, ['i32.const', 0]]]],
      out.init,
      ['memory.copy',
        ['local.get', `$${out.local}`],
        ['i32.add', ['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${src}`]]], ['local.get', `$${beg}`]],
        ['local.get', `$${bytes}`]],
      out.ptr], 'f64')
  }

  ctx.core.emit['.buffer:slice'].argc = 3

  // DataView endianness — wasm memory is natively little-endian. The DV `littleEndian`
  // arg defaults to `false` per ECMA-262 (big-endian); when LE is false we have to
  // byte-swap. `staticLE` peels a literal `[null, x]` AST node and returns:
  //   true/false  — known endianness, no runtime branch needed
  //   null        — dynamic, emit `if le (native) else (bswap)`
  // We treat `undefined`/`null`/`0`/`''` as falsy (BE) per ToBoolean.
  const staticLE = (node) => {
    if (node === undefined) return false                              // arg omitted → BE
    // Prepare lowers a literal `true`/`false` endianness flag to `['bool', 0|1]`;
    // fold it so `dv.getInt16(p, true)` is one native load (no per-access LE branch
    // + dead byte-swap arm — the dominant overhead in DataView codec loops).
    if (Array.isArray(node) && node[0] === 'bool') return !!node[1]
    if (Array.isArray(node) && node[0] == null) {
      // [] → undefined, [null, x] → literal x
      if (node.length === 1) return false
      const v = node[1]
      if (v === undefined || v === null) return false
      if (typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') return !!v
    }
    return null  // dynamic
  }

  // bswap16: i32 bytes [b0 b1] → [b1 b0]. Result is unsigned 16-bit; signed-16
  // sign-extension is applied by the load op (i32.load16_s) at the call site.
  const bswap16I32 = (v) => {
    const t = tempI32('bs16')
    return ['block', ['result', 'i32'],
      ['local.set', `$${t}`, v],
      ['i32.or',
        ['i32.shl', ['i32.and', ['local.get', `$${t}`], ['i32.const', 0xff]], ['i32.const', 8]],
        ['i32.and', ['i32.shr_u', ['local.get', `$${t}`], ['i32.const', 8]], ['i32.const', 0xff]]]]
  }

  // bswap32: i32 bytes [b0 b1 b2 b3] → [b3 b2 b1 b0]. Symmetric — used for both
  // load (after native LE load) and store (before native LE store).
  const bswap32I32 = (v) => {
    const t = tempI32('bs32')
    return ['block', ['result', 'i32'],
      ['local.set', `$${t}`, v],
      ['i32.or',
        ['i32.or',
          ['i32.shl', ['local.get', `$${t}`], ['i32.const', 24]],
          ['i32.shl', ['i32.and', ['local.get', `$${t}`], ['i32.const', 0xff00]], ['i32.const', 8]]],
        ['i32.or',
          ['i32.and', ['i32.shr_u', ['local.get', `$${t}`], ['i32.const', 8]], ['i32.const', 0xff00]],
          ['i32.and', ['i32.shr_u', ['local.get', `$${t}`], ['i32.const', 24]], ['i32.const', 0xff]]]]]
  }

  // bswap64: rotate bytes via two 32-bit halves. We need a runtime helper because
  // i64 doesn't have inline byte-swap and we'd otherwise emit a 64-line tree.
  ctx.core.stdlib['__bswap64'] = `(func $__bswap64 (param $v i64) (result i64)
    (local $r i64)
    (local.set $r (i64.shl (i64.and (local.get $v) (i64.const 0xff)) (i64.const 56)))
    (local.set $r (i64.or (local.get $r) (i64.shl (i64.and (local.get $v) (i64.const 0xff00)) (i64.const 40))))
    (local.set $r (i64.or (local.get $r) (i64.shl (i64.and (local.get $v) (i64.const 0xff0000)) (i64.const 24))))
    (local.set $r (i64.or (local.get $r) (i64.shl (i64.and (local.get $v) (i64.const 0xff000000)) (i64.const 8))))
    (local.set $r (i64.or (local.get $r) (i64.shr_u (i64.and (local.get $v) (i64.const 0xff00000000)) (i64.const 8))))
    (local.set $r (i64.or (local.get $r) (i64.shr_u (i64.and (local.get $v) (i64.const 0xff0000000000)) (i64.const 24))))
    (local.set $r (i64.or (local.get $r) (i64.shr_u (i64.and (local.get $v) (i64.const 0xff000000000000)) (i64.const 40))))
    (local.set $r (i64.or (local.get $r) (i64.shr_u (local.get $v) (i64.const 56))))
    (local.get $r))`
  const bswap64I64 = (v) => { inc('__bswap64'); return ['call', '$__bswap64', v] }

  // A float payload can collide with a positive quiet pointer box. Preserve its
  // Number domain before a DataView result reaches a generic value consumer.
  ctx.core.stdlib['__canon_nan'] = `(func $__canon_nan (param $v f64) (result f64)
    (select
      (f64.reinterpret_i64 (i64.const ${_NAN_BITS}))
      (local.get $v)
      (f64.ne (local.get $v) (local.get $v))))`
  // Inline the NaN-canonicalization select rather than a call — a DataView float
  // read runs this per sample in codec loops, and the inlined `(select nan v (v≠v))`
  // is the exact idiom the auto-vectorizer recognizes (vs an opaque call).
  const canonNaN = (vIR) => {
    const t = temp('cn')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${t}`, vIR],
      ['select',
        ['f64.reinterpret_i64', ['i64.const', _NAN_BITS]],
        ['local.get', `$${t}`],
        ['f64.ne', ['local.get', `$${t}`], ['local.get', `$${t}`]]]], 'f64')
  }

  // ToIndex for DataView byte offsets (spec 25.1.2.x getViewValue/setViewValue):
  // ToIntegerOrInfinity then reject negatives and >2^53-1 with a RangeError. The
  // throw rides jz's $__jz_err tag so a user `try/catch` (or assert.throws) sees it.
  // trunc_sat keeps a huge-but-passing index from trapping the conversion — the
  // subsequent memory access fails the same way an oversized index always has.
  ctx.core.stdlib['__dv_index'] = `(func $__dv_index (param $idx f64) (result i32)
    (if (f64.ne (local.get $idx) (local.get $idx)) (then (local.set $idx (f64.const 0))))
    (local.set $idx (f64.trunc (local.get $idx)))
    (if (i32.or
          (f64.lt (local.get $idx) (f64.const 0))
          (f64.gt (local.get $idx) (f64.const 9007199254740991)))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.DATAVIEW_INDEX_RANGE)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.DATAVIEW_INDEX_RANGE)}))))
    (i32.trunc_sat_f64_u (local.get $idx)))`

  // ToIndex the DV byte offset, throwing RangeError on a negative/oversized value.
  // The offset is ToNumber-coerced first (per ToIndex) so a Symbol byte offset
  // raises a TypeError instead of silently truncating to 0.
  const dvIndex = (offNode, value = emit(offNode)) => {
    ctx.runtime.throws = true
    // (a sum of two words, exact in an i64: what passes its sign test is below 2^32, an unsigned word)
    if (value.wordSum) return typed(['block', ['result', 'i32'],
      ['if', ['i64.lt_s', value, ['i64.const', 0]],
        ['then', ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', errorCodeLiteral(ERR.DATAVIEW_INDEX_RANGE)]]],
          ['throw', '$__jz_err', ['f64.const', errorCodeLiteral(ERR.DATAVIEW_INDEX_RANGE)]]]],
      ['i32.wrap_i64', value]], 'i32')
    if (value.type === 'i32' && !value.unsigned &&
        (valTypeOf(offNode) === VAL.NUMBER || valTypeOf(offNode) === VAL.BOOL)) {
      const name = tempI32('dvi')
      return typed(['block', ['result', 'i32'], ['local.set', `$${name}`, value],
        ['if', ['i32.lt_s', ['local.get', `$${name}`], ['i32.const', 0]],
          ['then', ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', errorCodeLiteral(ERR.DATAVIEW_INDEX_RANGE)]]],
            ['throw', '$__jz_err', ['f64.const', errorCodeLiteral(ERR.DATAVIEW_INDEX_RANGE)]]]],
        ['local.get', `$${name}`]], 'i32')
    }
    inc('__dv_index')
    return typed(['call', '$__dv_index', toNumF64(offNode, value)], 'i32')
  }

  // Argument evaluation finishes before ToIndex/ToNumber/ToBigInt. A temporary
  // holding a generic value uses its own boxed facts, not the source's raw ABI.
  const dvArgument = (node, bigint = false) => {
    node ??= [, undefined]
    const numeric = valTypeOf(node) === VAL.NUMBER || valTypeOf(node) === VAL.BOOL
    // An offset summing two Numbers that are signed words (`o + 4`, a cursor and a
    // field's width), which the emitter's sum widens to a float, is exact in an i64.
    if (!bigint && Array.isArray(node) && (node[0] === '+' || node[0] === '-') && node.length === 3 &&
        valTypeOf(node[1]) === VAL.NUMBER && valTypeOf(node[2]) === VAL.NUMBER) {
      const a = emit(node[1]), b = emit(node[2])
      const word = (v) => v.type === 'i32' && !v.unsigned ? v : Array.isArray(v) && v[0] === 'f64.convert_i32_s' ? v[1] : null
      const wa = word(a), wb = word(b), wide = wa != null && wb != null, name = wide ? tempI64('dva') : temp('dva')
      const value = typed(['local.get', `$${name}`], wide ? 'i64' : 'f64')
      if (wide) value.wordSum = true
      return { node, raw: false, value,
        setup: ['local.set', `$${name}`, wide ? [node[0] === '+' ? 'i64.add' : 'i64.sub', ['i64.extend_i32_s', wa], ['i64.extend_i32_s', wb]]
          : [node[0] === '+' ? 'f64.add' : 'f64.sub', asF64(a), asF64(b)]] }
    }
    const raw = bigint && tagsOf(ctx.summary?.at(ctx.func.current).kindOfExpr(node) ?? 0) === bitOf(K.BIGINT)
    const value = raw ? readI64(node, emit(node)) : numeric ? emit(node) : storedValue(node)
    const word = numeric && value.type === 'i32' && !value.unsigned
    const name = raw ? tempI64('dva') : word ? tempI32('dva') : temp('dva')
    return { node: numeric ? node : name, raw,
      setup: ['local.set', `$${name}`, raw || word ? value : asF64(value)],
      value: typed(['local.get', `$${name}`], raw ? 'i64' : word ? 'i32' : 'f64') }
  }
  const dvBounds = (index, size, viewSize) => ['if', ['i32.or',
    ['i32.lt_u', viewSize, ['i32.const', size]],
    ['i32.gt_u', index, ['i32.sub', viewSize, ['i32.const', size]]]],
    ['then', ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', errorCodeLiteral(ERR.DATAVIEW_OFFSET_OOB)]]],
      ['throw', '$__jz_err', ['f64.const', errorCodeLiteral(ERR.DATAVIEW_OFFSET_OOB)]]]]

  // A DataView receiver resolves to its 16-byte descriptor pointer
  // [byteLen:i32][dataOff:i32][parentOff:i32]. get/set hoist this once, then
  // read dataOff (desc[4]) for the access address and byteLen (desc[0]) as the
  // view size for the bounds check.
  const dvDescriptor = (dv) => ptrOffsetIR(emit(dv), VAL.TYPED)
  const dvDataOff = (descLocal) => ['i32.load', ['i32.add', ['local.get', `$${descLocal}`], ['i32.const', 4]]]
  const dvViewSize = (descLocal) => rz() ? (inc('__dv_bytes'), ['call', '$__dv_bytes', ['local.get', `$${descLocal}`]])
    : ['i32.load', ['local.get', `$${descLocal}`]]

  // ToIndex the DV byte offset, then bounds-check `getIndex + elementSize > viewSize`
  // (spec 25.3.1.1 GetViewValue / SetViewValue step 13) — a RangeError when the
  // access would run past the view. elementSize moves to the static side of the
  // compare so a saturated/huge index can't overflow the i32 addition. viewSize is
  // read live from the descriptor, so the check holds for every DataView receiver.
  const dvIndexChecked = (offNode, size, viewSize, value) => {
    const idxT = tempI32('dvb')
    return typed(['block', ['result', 'i32'],
      ['local.set', `$${idxT}`, dvIndex(offNode, value)],
      dvBounds(['local.get', `$${idxT}`], size, viewSize),
      ['local.get', `$${idxT}`]], 'i32')
  }

  // DataView set methods: extract i32 offset from f64 ptr, optionally byte-swap, store.
  // 8-bit ops ignore the LE arg entirely (single byte — no swap possible).
  const DV_SET = {
    setInt8: ['i32.store8', 'i32', 1],   setUint8: ['i32.store8', 'i32', 1],
    setInt16: ['i32.store16', 'i32', 2], setUint16: ['i32.store16', 'i32', 2],
    setInt32: ['i32.store', 'i32', 4],   setUint32: ['i32.store', 'i32', 4],
    setFloat16: ['i32.store16', 'f16', 2],
    setFloat32: ['f32.store', 'f32', 4], setFloat64: ['f64.store', 'f64', 8],
    setBigInt64: ['i64.store', 'i64', 8], setBigUint64: ['i64.store', 'i64', 8],
  }
  for (const [method, [storeOp, valType, size]] of Object.entries(DV_SET)) {
    ctx.core.emit[`.${method}`] = (dv, off, val, leNode, ...ignored) => {
      // Snapshot loop captures before a nested argument emitter can re-enter.
      const op = storeOp, half = valType === 'f16', vt = half ? 'i32' : valType, sz = size
      const desc = tempI32('dvD'), index = tempI32('dvi')
      const receiver = dvDescriptor(dv)
      const offset = dvArgument(off), input = dvArgument(val, vt === 'i64'), endian = dvArgument(leNode)
      const extras = ignoredArguments(ignored)
      let v
      if (vt === 'i64') {
        if (input.raw) v = input.value
        else {
          ctx.module.include('number'); ctx.runtime.throws = true; inc('__to_bigint_strict')
          v = ['i64.reinterpret_f64', ['call', '$__to_bigint_strict', asI64(input.value)]]
        }
      } else {
        const number = asF64(toNumF64(input.node, input.value))
        if (half) { inc('__f64_to_f16'); v = ['call', '$__f64_to_f16', number] }
        else if (vt === 'f64') v = number
        else if (vt === 'f32') v = ['f32.demote_f64', number]
        else v = toInt32(number)
      }
      const value = vt === 'i64' ? tempI64('dvsv') : vt === 'i32' ? tempI32('dvsv') : temp('dvsv')
      if (vt === 'f32') ctx.func.locals.set(value, 'f32')
      const get = typed(['local.get', `$${value}`], vt)
      const swap = bits => sz === 2 ? bswap16I32(bits) : sz === 4 ? bswap32I32(bits) : bswap64I64(bits)
      const swapped = () => vt === 'f32' ? ['f32.reinterpret_i32', swap(['i32.reinterpret_f32', get])]
        : vt === 'f64' ? ['f64.reinterpret_i64', swap(['i64.reinterpret_f64', get])] : swap(get)
      const addr = ['i32.add', dvDataOff(desc), ['local.get', `$${index}`]]
      const le = staticLE(leNode)
      const store = sz === 1 || le === true ? [op, addr, get] : le === false ? [op, addr, swapped()]
        : ['if', truthyIR(endian.value), ['then', [op, addr, get]], ['else', [op, addr, swapped()]]]
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${desc}`, receiver], offset.setup, input.setup, endian.setup, ...extras,
        ['local.set', `$${index}`, dvIndex(offset.node, offset.value)],
        ['local.set', `$${value}`, v],
        dvBounds(['local.get', `$${index}`], sz, dvViewSize(desc)), store, undefExpr()], 'f64')
    }
  }

  // DataView get methods: extract i32 offset, load value, optionally byte-swap, return as f64.
  // 8-bit ops ignore the LE arg entirely (single byte).
  const DV_GET = {
    getInt8: ['i32.load8_s', 'i32', 1, true],  getUint8: ['i32.load8_u', 'i32', 1, false],
    getInt16: ['i32.load16_s', 'i32', 2, true], getUint16: ['i32.load16_u', 'i32', 2, false],
    getInt32: ['i32.load', 'i32', 4, true],    getUint32: ['i32.load', 'i32', 4, false],
    getFloat32: ['f32.load', 'f32', 4, false], getFloat64: ['f64.load', 'f64', 8, false],
    getBigInt64: ['i64.load', 'i64', 8, true], getBigUint64: ['i64.load', 'i64', 8, false],
  }
  for (const [method, [loadOp, resultType, size, signed]] of Object.entries(DV_GET)) {
    ctx.core.emit[`.${method}`] = (dv, off, leNode, ...ignored) => {
      // Snapshot this closure's OWN captures into locals BEFORE any nested emit
      // call below (emit(off)/emit(leNode)) can recurse into a SIBLING DataView
      // closure from the SAME Object.entries(DV_GET) loop (e.g.
      // `dv.getFloat64(dv.getInt32(0), dv.getUint8(4))`) — self-compile closure-
      // capture-after-nested-emit class (.work/archive/todo.md §TYPED-INDEX /
      // §KERNEL LEG ZERO FAILS): a captured loadOp/resultType/size/
      // signed re-read after a nested emit() can observe the OTHER iteration's
      // values once this file is kernel-compiled. toF64/beLoad below close over
      // these locals, never the free variables, so they are immune regardless of
      // what off/leNode nest.
      const op = loadOp, rt = resultType, sz = size, sg = signed
      // Resolve the receiver's descriptor once; the load reads dataOff/byteLen from it.
      const desc = tempI32('dvD'), receiver = dvDescriptor(dv)
      const offset = dvArgument(off), endian = dvArgument(leNode), extras = ignoredArguments(ignored)
      const fin = (body) => {
        const out = typed(['block', ['result', 'f64'],
          ['local.set', `$${desc}`, receiver], offset.setup, endian.setup, ...extras, asF64(body)], 'f64')
        return rt === 'i64' ? rawBigInt(out) : out
      }
      const addr = ['i32.add', dvDataOff(desc), dvIndexChecked(offset.node, sz, dvViewSize(desc), offset.value)]

      // Convert a wasm-typed raw value back into the f64 ABI return. Float reads
      // canonicalize NaN (see __canon_nan) so downstream `v !== v` works.
      const toF64 = (raw) => {
        if (rt === 'f64') return canonNaN(raw)
        if (rt === 'f32') return canonNaN(typed(['f64.promote_f32', raw], 'f64'))
        if (rt === 'i64') return typed(['f64.reinterpret_i64', raw], 'f64')
        return typed(sg ? ['f64.convert_i32_s', raw] : ['f64.convert_i32_u', raw], 'f64')
      }

      if (sz === 1) return fin(toF64(typed([op, addr], rt)))

      // LE path: native wasm load is already little-endian.
      // BE path: load as raw int (always little-endian on wasm), byte-swap, then
      //          reinterpret to the requested type so sign-extension matches.
      // For unsigned 16-bit, bswap16 only spans the low half — no extra masking needed.
      // For signed 16-bit BE, swap then sign-extend via `i32.extend16_s`.
      const beLoad = () => {
        if (sz === 2) {
          const rawU = bswap16I32(typed(['i32.load16_u', addr], 'i32'))
          return toF64(typed(sg ? ['i32.extend16_s', rawU] : rawU, 'i32'))
        }
        if (sz === 4) {
          if (rt === 'f32') {
            return toF64(typed(['f32.reinterpret_i32', bswap32I32(typed(['i32.load', addr], 'i32'))], 'f32'))
          }
          return toF64(typed(bswap32I32(typed(['i32.load', addr], 'i32')), 'i32'))
        }
        // size === 8 (f64 or i64).
        if (rt === 'f64') {
          return toF64(typed(['f64.reinterpret_i64', bswap64I64(typed(['i64.load', addr], 'i64'))], 'f64'))
        }
        return typed(['f64.reinterpret_i64', bswap64I64(typed(['i64.load', addr], 'i64'))], 'f64')
      }

      const le = staticLE(leNode)
      if (le === true) return fin(toF64(typed([op, addr], rt)))
      if (le === false) return fin(beLoad())
      // Dynamic LE: hoist addr, branch on leNode at runtime.
      const aT = tempI32('dvga')
      const leT = tempI32('dvgle')
      return fin(typed(['block', ['result', 'f64'],
        ['local.set', `$${aT}`, addr],
        ['local.set', `$${leT}`, truthyIR(endian.value)],
        ['if', ['result', 'f64'],
          ['local.get', `$${leT}`],
          ['then', asF64(toF64(typed([op, ['local.get', `$${aT}`]], rt)))],
          ['else', asF64((() => {
            // Replicate beLoad but using hoisted addr.
            const a = ['local.get', `$${aT}`]
            if (sz === 2) {
              const rawU = bswap16I32(typed(['i32.load16_u', a], 'i32'))
              return toF64(typed(sg ? ['i32.extend16_s', rawU] : rawU, 'i32'))
            }
            if (sz === 4) {
              if (rt === 'f32') {
                return toF64(typed(['f32.reinterpret_i32', bswap32I32(typed(['i32.load', a], 'i32'))], 'f32'))
              }
              return toF64(typed(bswap32I32(typed(['i32.load', a], 'i32')), 'i32'))
            }
            if (rt === 'f64') {
              return toF64(typed(['f64.reinterpret_i64', bswap64I64(typed(['i64.load', a], 'i64'))], 'f64'))
            }
            return typed(['f64.reinterpret_i64', bswap64I64(typed(['i64.load', a], 'i64'))], 'f64')
          })())]]], 'f64'))
    }
  }

  // DataView.getFloat16 / setFloat16 (ES2025) — the 2-byte binary16 payload
  // around the same descriptor/bounds/LE machinery as get/setUint16, with the
  // core conversion kernels at the value edge.
  ctx.core.emit['.getFloat16'] = (dv, off, leNode, ...ignored) => {
    inc('__f16_to_f64')
    const desc = tempI32('dvD'), receiver = dvDescriptor(dv)
    const offset = dvArgument(off), endian = dvArgument(leNode), extras = ignoredArguments(ignored)
    const addr = ['i32.add', dvDataOff(desc), dvIndexChecked(offset.node, 2, dvViewSize(desc), offset.value)]
    const cvt = (raw16) => typed(['call', '$__f16_to_f64', raw16], 'f64')
    const le = staticLE(leNode)
    let body
    if (le === true) body = cvt(['i32.load16_u', addr])
    else if (le === false) body = cvt(bswap16I32(typed(['i32.load16_u', addr], 'i32')))
    else {
      const aT = tempI32('dvga'), leT = tempI32('dvgle')
      body = typed(['block', ['result', 'f64'],
        ['local.set', `$${aT}`, addr],
        ['local.set', `$${leT}`, truthyIR(endian.value)],
        ['if', ['result', 'f64'], ['local.get', `$${leT}`],
          ['then', cvt(['i32.load16_u', ['local.get', `$${aT}`]])],
          ['else', cvt(bswap16I32(typed(['i32.load16_u', ['local.get', `$${aT}`]], 'i32')))]]], 'f64')
    }
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${desc}`, receiver], offset.setup, endian.setup, ...extras,
      asF64(body)], 'f64')
  }


  // TypedArray.from(arr) — convert regular array to typed array
  for (const [name, elemType] of Object.entries(TYPED_ELEM_CODE)) {
    const aux = typedAux(name)
    const stride = STRIDE[elemType], store = STORE[elemType]
    const bigint = name.startsWith('Big')   // BigInt lanes share code 7; their values convert with ToBigInt
    // TypedArray.from(source, mapfn, thisArg) (ECMA-262 23.2.2.1): arguments
    // first, mapfn checked callable, the source's values taken as a list, then
    // each value mapped and converted into its element in turn.
    const fromMapped = (src, mapFn, thisArg, fl) => {
      if (bigint) err(`${name}.from with a map function is not supported: its elements convert with ToBigInt`)
      ctx.module.include('number')
      inc('__ptr_offset', '__len', '__to_num')
      const s = temp('tmsrc'), list = tempI32('tml'), n = tempI32('tmn'), i = tempI32('tmi')
      const view = ctx.summary.at(ctx.func.current)
      const srcIR = asF64(emit(src))
      const cb = makeCallback(mapFn, [null, { val: VAL.NUMBER }], null, thisArg)
      view.alias(s, src, false)
      let listIR
      try { listIR = asF64(ctx.core.emit['Array.from'](s)) } finally { view.unalias(s) }
      const out = allocPtr({ type: PTR.TYPED, aux, len: ['i32.mul', ['local.get', `$${n}`], ['i32.const', stride]], stride: 1, tag: 'tm' })
      const item = typed(['f64.load', ['i32.add', ['local.get', `$${list}`], ['i32.shl', ['local.get', `$${i}`], ['i32.const', 3]]]], 'f64')
      const mapped = typed(['call', '$__to_num', ['i64.reinterpret_f64', asF64(cb.stored([item, idxArg(cb, i)]))]], 'f64')
      const dst = ['i32.add', ['local.get', `$${out.local}`], ['i32.mul', ['local.get', `$${i}`], ['i32.const', stride]]]
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${s}`, srcIR],
        ...callbackSetup(cb),
        ['local.set', `$${list}`, ['call', '$__ptr_offset', ['i64.reinterpret_f64', listIR]]],
        ['local.set', `$${n}`, lenWord(['local.get', `$${list}`])],
        out.init,
        ...walk(i, ['local.get', `$${n}`], [elemStoreIR(fl, dst, mapped)]),
        out.ptr], 'f64')
    }
    // An Array's elements copied into a fresh typed array.
    const copyArray = (src, fl, elemHint) => {
      const srcL = temp('tfs')
      const len = tempI32('tfl'), i = tempI32('tfi'), off = tempI32('tfo')
      const out = allocPtr({ type: PTR.TYPED, aux,
        len: ['i32.mul', ['local.get', `$${len}`], ['i32.const', stride]], stride: 1, tag: 'tf' })
      const t = out.local
      // Each slot converts with ToNumber (arraySlotNumber), or in a BigInt lane
      // with ToBigInt: an Array's slot holds a BigInt as its box, as every
      // ordinary storage slot does, so the strict conversion reads it.
      const slot = ['f64.load', ['i32.add', ['local.get', `$${off}`], ['i32.shl', ['local.get', `$${i}`], ['i32.const', 3]]]]
      if (bigint) { ctx.module.include('number'); ctx.runtime.throws = true; inc('__to_bigint_strict') }
      const srcF64 = bigint ? ['call', '$__to_bigint_strict', ['i64.reinterpret_f64', slot]] : arraySlotNumber(src, slot, elemHint)
      const dstAddr = ['i32.add', ['local.get', `$${t}`], ['i32.mul', ['local.get', `$${i}`], ['i32.const', stride]]]
      const storeExprs = (fl.isF16 || fl.isClamped)
        ? [elemStoreIR(fl, dstAddr, srcF64)]
        : [[store, dstAddr, elemType <= 5 ? toInt32(srcF64) : elemType === 6 ? ['f32.demote_f64', srcF64] : srcF64]]
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${srcL}`, asF64(emit(src))],
        ['local.set', `$${off}`, ['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${srcL}`]]]],
        ['local.set', `$${len}`, ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${srcL}`]]]],
        out.init,
        ...walk(i, ['local.get', `$${len}`], storeExprs),
        out.ptr], 'f64')
    }
    // An Array source (the constructor's copy, and from() once its source is
    // one): a bare literal builds in place, any other copies its slots.
    const fromArray = (src, fl, elemHint) => {
      // Bare array-literal source (`Int32Array.from([…])`, `new Int32Array([…])`): build the
      // typed array directly — alloc + one native-typed store per element — instead of
      // materializing an intermediate f64 ARRAY (every element a 9-byte f64.const) plus a
      // per-element f64→elem copy loop. For an integer view each element then stores as an
      // i32.const (2 B for small values), so a constant program / lookup table stops
      // round-tripping through the boxed-f64 array. Fresh alloc per evaluation, so identity
      // and mutation semantics are unchanged. BigInt views (code 7 as well) build here too.
      if (Array.isArray(src) && src[0] === '[' && elemType <= 7
          && !src.slice(1).some(e => Array.isArray(e) && e[0] === '...')) {
        const elems = src.slice(1)
        const out = allocPtr({ type: PTR.TYPED, aux, len: ['i32.const', elems.length * stride], stride: 1, tag: 'tf' })
        const body = [out.init]
        // Snapshot this closure's OWN captures into locals BEFORE the loop below:
        // each `emit(elems[k])` can recurse into a SIBLING `${name2}.from`/
        // `new.${name2}` closure instance from the SAME Object.entries
        // (TYPED_ELEM_CODE) loop (e.g. `Float64Array.from([Int32Array.from([1])[0]])`),
        // and re-reading `stride`/`store`/`elemType` for a LATER element after that
        // nested emit would risk observing the OTHER iteration's values once this
        // file is kernel-compiled — self-compile closure-capture-after-nested-emit
        // class (.work/archive/todo.md §TYPED-INDEX / §KERNEL LEG ZERO FAILS). The
        // loop below reads these locals, never the free variables.
        const strideS = stride, storeS = store, elemTypeS = elemType, bigintS = bigint
        // A BigInt view's element converts with ToBigInt (ECMA-262 7.1.13) as a store's
        // does (typedValue): a value proven a BigInt is its own bits, any other is taken
        // as stored and converts through __to_bigint_strict (a Number, undefined or null
        // a TypeError, a string parsed, an object through its valueOf).
        const view = ctx.summary.at(ctx.func.current)
        const isBig = (e) => tagsOf(view.kindOfExpr(e) ?? 0) === bitOf(K.BIGINT)
        const input = (e) => !bigintS ? asF64(emit(e)) : asF64(isBig(e) ? readI64(e, emit(e)) : storedValue(e))
        const bigBits = (e, v) => {
          if (isBig(e)) return v
          ctx.module.include('number')
          ctx.runtime.throws = true
          inc('__to_bigint_strict')
          return typed(['call', '$__to_bigint_strict', ['i64.reinterpret_f64', v]], 'f64')
        }
        // The literal is evaluated whole before an element converts (ECMA-262 23.2.5.1.2
        // InitializeTypedArrayFromList takes the list): where the conversion of an element
        // with another after it may run a valueOf or throw, every element is held in a
        // local in turn and converts after the last is evaluated. ToNumber runs code only
        // in a program with a valueOf or toString, and throws on a BigInt; ToBigInt is
        // free only for a BigInt; a constant has no effect.
        const runsCode = ctx.funcs.runtimeRoots?.has(TO_PRIMITIVE.number), bigints = representationProgramHasBigint(ctx)
        const mayBeBig = (e) => { const k = view.kindOfExpr(e) ?? 0; return tagsOf(k) === 0 || hasTag(k, K.BIGINT) }
        const late = bigintS ? (e) => !isBig(e) : (e) => runsCode && !primitiveKind(view, e) || bigints && mayBeBig(e)
        const hold = elems.some((e, k) => k < elems.length - 1 && late(e))
        const held = []
        if (hold) for (let k = 0; k < elems.length; k++) {
          const e = elems[k]
          if (!Array.isArray(e) && typeof e !== 'string' || Array.isArray(e) && (e[0] == null || e[0] === 'str')) continue
          const t = temp('tfe')
          body.push(['local.set', `$${t}`, input(e)])
          held[k] = typed(['local.get', `$${t}`], 'f64')
        }
        for (let k = 0; k < elems.length; k++) {
          const addr = k === 0 ? ['local.get', `$${out.local}`]
            : ['i32.add', ['local.get', `$${out.local}`], ['i32.const', k * strideS]]
          // Each element converts with ToNumber, or ToBigInt in a BigInt view, first (free for a Number or a proven BigInt).
          const value = (e) => held[k] ?? emit(e)
          const num = (e) => bigintS ? bigBits(e, held[k] ?? input(e)) : asF64(toNumF64(e, value(e)))
          if (fl.isF16 || fl.isClamped) { body.push(elemStoreIR(fl, addr, num(elems[k]))); continue }
          if (elemTypeS <= 5) {
            // ES ToIntN, not saturation: a constant wraps exactly at compile time
            // (including magnitudes outside i64 during self-hosting; store8/16
            // keeps the narrower modulo); a runtime element converts exactly too.
            const e = num(elems[k])
            body.push([storeS, addr, isLit(e) ? ['i32.const', int32(litVal(e))] : toInt32(e)])
            continue
          }
          const v = elemTypeS === 6 ? ['f32.demote_f64', num(elems[k])]
            : num(elems[k])
          body.push([storeS, addr, v])
        }
        body.push(out.ptr)
        return typed(['block', ['result', 'f64'], ...body], 'f64')
      }
      return copyArray(src, fl, elemHint)
    }
    fromArrayOf.set(name, (src, elemHint) => fromArray(src, { et: elemType, isF16: name === 'Float16Array', isClamped: name === 'Uint8ClampedArray' }, elemHint))
    ctx.core.emit[`${name}.from`] = (src, mapFn, thisArg) => {
      setLinkDemand('typedarray')
      if (name === 'Float16Array') setLinkDemand('f16')
      if (name === 'Uint8ClampedArray') setLinkDemand('clamped')
      const fl = { et: elemType, isF16: name === 'Float16Array', isClamped: name === 'Uint8ClampedArray' }
      if (!isUndefinedNode(mapFn)) return mapFnMayMiss(src, mapFn, thisArg, (s, m, that) => m === undefined ? ctx.core.emit[`${name}.from`](s) : fromMapped(s, m, that, fl))
        ?? fromMapped(src, mapFn, thisArg, fl)
      if (thisArg !== undefined) {
        const s = temp('tfsrc'), value = asF64(emit(src)), ignored = asF64(emit(thisArg))
        const view = ctx.summary.at(ctx.func.current)
        view.alias(s, src, false)
        try { return typed(['block', ['result', 'f64'], ['local.set', `$${s}`, value], ['drop', ignored], ctx.core.emit[`${name}.from`](s)], 'f64') }
        finally { view.unalias(s) }
      }
      // An Array copies; any other source's values as Array.from lists them:
      // a typed array's elements, a string's characters, an iterable's values.
      const view = ctx.summary.at(ctx.func.current), kind = view.kindOfExpr(src)
      if (tagOf(kind) === K.ARRAY && !isNullable(kind)) return fromArray(src, fl)
      // A typed array of this view's family lists its elements: the constructor's
      // copy of it, one memory.copy or one conversion loop, with no list between.
      if (tagOf(kind) === K.TYPED && !isNullable(kind) && typedElemKind(kind) === (bigint ? BIGINT : NUMBER)) return ctx.core.emit[`new.${name}`](src)
      ctx.module.include('array')
      const t = tagOf(kind)
      return fromArray(callNode('Array.from', src), fl, t === K.TYPED ? view.elemOfKind(kind) : view.listElemOf(src))
    }
  }

  // .length handled by ptr.js's __len (reads from memory header [-8:len])

  /** Resolve element type + view-ness for a known TypedArray expression.
   *  Returns { et, isView, isBigInt } or null. Delegates constructors,
   *  aliases, copy-producing chains, receiver-returning mutators, and
   *  subarray views to the frozen TypedStoragePlan authority. */
  const resolveElem = (arr, payload = false) => {
    // `payload`: the access rejects a missing receiver itself, so a receiver
    // that is one constructor or missing answers with the constructor.
    const info = payload ? plannedTypedPayloadInfo(ctx, arr) : plannedTypedStorageInfo(ctx, arr)
    if (!info) return null
    if (info.isF16) setLinkDemand('f16')
    if (info.isClamped) setLinkDemand('clamped')
    return { et: info.elem, isView: info.isView, name: info.name,
      isBigInt: info.isBigInt, isF16: info.isF16, isClamped: info.isClamped }
  }

  // Canonical element accessors — the ONE home for kind-aware load/store IR.
  // r is a resolveElem result (or {et,...} with optional flags). f16 rides the
  // u16 slot with a conversion kernel each way; clamped is a u8 with the
  // ToUint8Clamp store. Everything else keeps the exact historical opcodes.
  // Each access carries the mark of an element's (src/ir/mem-alias.js).
  const elem = (...access) => markTyped(access)
  const elemLoadIR = (r, off) => {
    if (r.isBigInt) return ['f64.reinterpret_i64', elem('i64.load', off)]
    if (r.isF16) { inc('__f16_to_f64'); return ['call', '$__f16_to_f64', elem('i32.load16_u', off)] }
    if (r.et === 7) return elem('f64.load', off)
    if (r.et === 6) return ['f64.promote_f32', elem('f32.load', off)]
    return [(r.et & 1) ? 'f64.convert_i32_u' : 'f64.convert_i32_s', elem(LOAD[r.et], off)]
  }
  const elemStoreIR = (r, off, valF64) => {
    if (r.isBigInt) return elem('i64.store', off, ['i64.reinterpret_f64', valF64])
    if (r.isF16) { inc('__f64_to_f16'); return elem('i32.store16', off, ['call', '$__f64_to_f16', valF64]) }
    // ToUint8Clamp (ES2026 §7.1.12) inline: the value clamped to [0, 255] and
    // rounded half to even is `f64.nearest`, whose saturating unsigned
    // truncation takes NaN to 0 as the clamp does; a word (an i32, an integer
    // element's read) clamps in i32 by two selects. No call per pixel of an
    // ImageData (its data is a Uint8ClampedArray).
    if (r.isClamped) {
      if (Array.isArray(valF64) && valF64[0] === 'f64.const' && typeof valF64[1] === 'number') {
        const v = valF64[1], f = Math.floor(v)
        return elem('i32.store8', off, ['i32.const', v !== v ? 0 : v <= 0 ? 0 : v >= 255 ? 255 : f + 0.5 < v ? f + 1 : v < f + 0.5 ? f : f % 2 === 0 ? f : f + 1])
      }
      const word = i32Word(valF64)
      if (word) {
        const t = tempI32('clamp')
        // (the tee is the first read of the word: operands evaluate in order)
        return elem('i32.store8', off, ['select', ['i32.const', 0], ['select', ['i32.const', 255], ['local.tee', `$${t}`, word], ['i32.gt_s', ['local.get', `$${t}`], ['i32.const', 255]]], ['i32.lt_s', ['local.get', `$${t}`], ['i32.const', 0]]])
      }
      return elem('i32.store8', off, ['i32.trunc_sat_f64_u', ['f64.nearest', ['f64.min', ['f64.max', valF64, ['f64.const', 0]], ['f64.const', 255]]]])
    }
    if (r.et === 7) return elem('f64.store', off, valF64)
    if (r.et === 6) return elem('f32.store', off, ['f32.demote_f64', valF64])
    // Integer kinds: exact ES ToIntN — the old plain i32.trunc_f64_* trapped on
    // out-of-range values (`t.set([4e9])`, `.map` results). valF64 may be any
    // node (a user-callback call in .typed:map); the conversion evaluates it once.
    return elem(STORE[r.et], off, toInt32(valF64))
  }

  // Two element kinds store the same bytes for every element the source holds:
  // the same kind, or two plain integer kinds of one width (ToIntN and ToUintN
  // agree on the low N bits of an integer). A copy between them is a byte copy.
  // The kind is the aux without its view bit; $__typed_same_bytes is the twin
  // on runtime aux bytes.
  const kindOf = (r) => r.et | (r.isBigInt ? TYPED_ELEM_BIGINT_FLAG : 0) | (r.isF16 ? TYPED_ELEM_F16_FLAG : 0) | (r.isClamped ? TYPED_ELEM_CLAMPED_FLAG : 0)
  const sameBytes = (a, b) => (a = kindOf(a), b = kindOf(b), a === b || ((a | b) < 6 && (a >> 1) === (b >> 1)))
  ctx.core.stdlib['__typed_same_bytes'] = `(func $__typed_same_bytes (param $a i32) (param $b i32) (result i32)
    (local.set $a (i32.and (local.get $a) (i32.const ${TYPED_KIND_MASK})))
    (local.set $b (i32.and (local.get $b) (i32.const ${TYPED_KIND_MASK})))
    (i32.or (i32.eq (local.get $a) (local.get $b))
      (i32.and (i32.lt_u (i32.or (local.get $a) (local.get $b)) (i32.const 6))
        (i32.eq (i32.shr_u (local.get $a) (i32.const 1)) (i32.shr_u (local.get $b) (i32.const 1))))))`

  // The two statements of a runtime throw by code: record it, raise $__jz_err.
  const throwCodeIR = (code) => [
    ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', errorCodeLiteral(code)]]],
    ['throw', '$__jz_err', ['f64.const', errorCodeLiteral(code)]]]

  // .set(source, offset) for a receiver or a source of unknown kind: the aux
  // bytes decide at runtime. A typed source of the same byte layout is one
  // memory.copy (memmove, so a view of the receiver copies right); a typed
  // source of another kind or a plain array converts element by element.
  // A negative offset or a source past the receiver's end throws the
  // RangeError of 23.2.3.26.
  ctx.core.stdlib['__typed_set_rt'] = () => {
    const bigint = representationProgramHasBigint(ctx), slot = `(call $${bigint ? '__typed_idx_tagged' : '__typed_idx'} (local.get $src) (local.get $i))`
    const bits = `(i64.reinterpret_f64 ${slot})`
    return `(func $__typed_set_rt (param $dst i64) (param $src i64) (param $off i32)
    (local $n i32) (local $i i32) (local $k i32) (local $t i32)
    (if (i32.lt_s (local.get $off) (i32.const 0)) (then ${throwWat('setOffset')}))
    ;; (a Number is no pointer)
    (local.set $t (select (i32.const -1) (call $__ptr_type (local.get $src))
      (f64.eq (f64.reinterpret_i64 (local.get $src)) (f64.reinterpret_i64 (local.get $src)))))
    (if (i32.eqz (i32.or (i32.eq (local.get $t) (i32.const ${PTR.ARRAY})) (i32.eq (local.get $t) (i32.const ${PTR.TYPED}))))
      (then
        (if (call $__is_nullish (local.get $src)) (then (call $__throw_property_nullish) (unreachable)))
        (local.set $src (call $__list_of (local.get $src) (local.get $t)))
        (local.set $t (i32.const ${PTR.ARRAY}))))
    ${bigint ? `;; Numbers and BigInts do not mix (23.2.3.26.1)
    (if (i32.eq (local.get $t) (i32.const ${PTR.TYPED})) (then (if (i32.and (i32.xor (call $__ptr_aux (local.get $dst)) (call $__ptr_aux (local.get $src))) (i32.const ${TYPED_ELEM_BIGINT_FLAG}))
      (then ${throwWat('mixed')}))))` : ''}
    (local.set $n (call $__len (local.get $src)))
    (if (i32.gt_u (i32.add (local.get $off) (local.get $n)) (call $__len (local.get $dst))) (then ${throwWat('setOffset')}))
    (if (i32.and (i32.eq (local.get $t) (i32.const ${PTR.TYPED}))
          (call $__typed_same_bytes (call $__ptr_aux (local.get $dst)) (call $__ptr_aux (local.get $src))))
      (then
        (local.set $k (call $__typed_shift (i32.and (call $__ptr_aux (local.get $dst)) (i32.const 7))))
        (memory.copy (i32.add (call $__typed_data (local.get $dst)) (i32.shl (local.get $off) (local.get $k)))
          (call $__typed_data (local.get $src)) (i32.shl (local.get $n) (local.get $k)))
        (return)))
    (block $done (loop $more
      (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
      (drop (call $__typed_set_idx (local.get $dst) (i32.add (local.get $off) (local.get $i))
        ${bigint ? `(call $__typed_value (local.get $dst) ${bits})` : `(call $__list_num ${bits})`}))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $more))))`
  }

  // ToNumber of an element as its list stores it: a hole is undefined. Where the program links no conversion of text and
  // objects, an atom converts, and text or an object the host put there throws rather than read as NaN.
  ctx.core.stdlib['__list_num'] = () => {
    const get = '(f64.reinterpret_i64 (local.get $v))', is = (atom) => `(i64.eq (local.get $v) (i64.const ${atom}))`
    return `(func $__list_num (param $v i64) (result f64)
    ${ctx.core.includes.has('__to_num') ? `(if (result f64) ${is(TOMB_NAN)} (then (f64.const nan)) (else (call $__to_num (local.get $v))))` : `(if (f64.eq ${get} ${get}) (then (return ${get})))
    (if ${is(TRUE_NAN)} (then (return (f64.const 1))))
    (if (i32.or ${is(FALSE_NAN)} ${is(NULL_NAN)}) (then (return (f64.const 0))))
    (if (i32.eqz (i32.or (i32.or ${is(UNDEF_NAN)} ${is(TOMB_NAN)}) ${print(numberNanIR(['f64.reinterpret_i64', ['local.get', '$v']]))})) (then ${throwWat('notNumbers')}))
    (f64.const nan)`})`
  }

  // The array of what a value that is no array and no typed array lists by a length and whole-number keys (ECMA-262 7.3.18):
  // text's units, an object's elements. A value of any other kind (`$t`: its pointer's kind) lists nothing: 0, in which no
  // reader of an array finds an element.
  ctx.core.stdlib['__list_of'] = () => {
    const text = listsText(), objects = listsObjects()
    const is = (kinds) => kinds.map(k => `(i32.eq (local.get $t) (i32.const ${k}))`).reduce((a, b) => `(i32.or ${a} ${b})`)
    const strange = text ? '' : `(if ${is([PTR.STRING])} (then ${throwWat('notNumbers')}))`
    if (!text && !objects) return `(func $__list_of (param $v i64) (param $t i32) (result i64) ${strange} (i64.const 0))`
    const listed = [...(text ? [PTR.STRING] : []), ...(objects ? [PTR.OBJECT, PTR.HASH] : []), ...(objects && ctx.linkDemand.external ? [PTR.EXTERNAL] : [])]
    const either = (type, ofText, ofObject) => !objects ? ofText : !text ? ofObject : `(if (result ${type}) ${is([PTR.STRING])} (then ${ofText}) (else ${ofObject}))`
    return `(func $__list_of (param $v i64) (param $t i32) (result i64)
    (local $n i32) (local $i i32) (local $out i32)${objects ? ' (local $len f64)' : ''}
    ${strange}
    (if (i32.eqz ${is(listed)}) (then (return (i64.const 0))))
    (local.set $n ${either('i32', '(call $__str_len (local.get $v))', `(block (result i32)
      (local.set $len (call $__to_num (i64.reinterpret_f64 (call $__length.value (local.get $v)))))
      (select (i32.trunc_sat_f64_s (local.get $len)) (i32.const 0) (f64.gt (local.get $len) (f64.const 0))))`)})
    (call $__dense_check (local.get $n))
    (local.set $out (call $__alloc_hdr (local.get $n) (local.get $n)))
    (block $done (loop $more
      (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
      (f64.store (i32.add (local.get $out) (i32.shl (local.get $i) (i32.const 3)))
        ${either('f64', '(call $__str_idx (local.get $v) (local.get $i))',
          '(f64.reinterpret_i64 (call $__dyn_get_any_t (local.get $v) (i64.reinterpret_f64 (f64.convert_i32_s (local.get $i))) (local.get $t)))')})
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $more)))
    (i64.reinterpret_f64 (call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0) (local.get $out))))`
  }

  /** Emit the real data byte-address for a typed array IR node.
   *  Owned: low 32 bits of the NaN-box (or the unboxed local directly).
   *  View: load descriptor[4]. Uses ptrOffsetIR so unboxed-TYPED locals pass through
   *  without a rebox-then-unbox round trip, and globals fold to inline bit-extract. */
  // A typed array (Float64Array/Int32Array/…) is a FIXED-SIZE allocation — it has no
  // grow op, so it can never relocate, so its base needs no realloc-forwarding follow.
  // An already-unboxed pointer is the offset itself; a boxed f64 pointer extracts its
  // low-32 offset directly — no __ptr_offset call. (The general ptrOffsetIR keeps the
  // forwarding follow because ARRAY/HASH/SET/MAP relocate and an *inferred* OBJECT can
  // alias a relocated ARRAY — but VAL.TYPED is a narrow type that can only be a real
  // typed array, so the follow is provably dead here.)
  const typedBase = (objIR) => objIR.ptrKind != null && objIR.ptrKind !== VAL.ARRAY
    ? objIR
    : ['i32.wrap_i64', ['i64.and', ['i64.reinterpret_f64', asF64(objIR)], ['i64.const', LAYOUT.OFFSET_MASK]]]
  // A receiver that may be owned or a view (isView null) reads its view bit
  // off the pointer, which such a receiver always keeps boxed (layout.js
  // TYPED_ELEM_ANY_VIEW_FLAG): `pick(base, view)` builds from the offset and
  // that bit, the pointer read once.
  const anyView = (objIR, pick) => {
    const once = Array.isArray(objIR) && (objIR[0] === 'local.get' || objIR[0] === 'global.get') && objIR.length === 2
    const t = once ? null : tempI64('tav')
    const bits = () => once ? ['i64.reinterpret_f64', asF64(typed([objIR[0], objIR[1]], objIR.type ?? 'f64'))] : ['local.get', `$${t}`]
    const ir = pick(() => ['i32.wrap_i64', ['i64.and', bits(), ['i64.const', LAYOUT.OFFSET_MASK]]],
      () => ['i32.and', ['i32.wrap_i64', ['i64.shr_u', bits(), ['i64.const', 32]]], ['i32.const', TYPED_ELEM_VIEW_FLAG]])
    return once ? ir : ['block', ['result', 'i32'], ['local.set', `$${t}`, ['i64.reinterpret_f64', asF64(objIR)]], ir]
  }
  // The data: at the offset, or at a view descriptor's word at 4 (an owned
  // array's select loads from address 0, its value dropped).
  const typedDataAddr = (objIR, isView) => isView == null
    ? anyView(objIR, (base, view) => ['select', ['i32.load', ['select', ['i32.add', base(), ['i32.const', 4]], ['i32.const', 0], view()]], base(), view()])
    : isView ? ['i32.load', ['i32.add', typedBase(objIR), ['i32.const', 4]]]
    : typedBase(objIR)
  // The byte length's word: 8 below the data, or a view descriptor's first.
  const byteLenAddr = (objIR, isView) => isView == null
    ? anyView(objIR, (base, view) => ['select', base(), ['i32.sub', base(), ['i32.const', 8]], view()])
    : isView ? typedBase(objIR) : ['i32.sub', typedBase(objIR), ['i32.const', 8]]
  // The byte length itself: the word, or where the program resizes buffers, a
  // view's as its buffer bounds it (`$__view_bytes`).
  const byteLenIR = (objIR, isView) => {
    if (!rz() || isView === false) return markHeader(['i32.load', byteLenAddr(objIR, isView)])
    inc('__view_bytes')
    return isView ? ['call', '$__view_bytes', typedBase(objIR)]
      : anyView(objIR, (base, view) => ['if', ['result', 'i32'], view(),
        ['then', ['call', '$__view_bytes', base()]], ['else', lenWord(base())]])
  }

  // A typed array's length where its element kind is known (resolveElem: a
  // name or any expression the plan types, present): the byte length's word,
  // shifted by the element width. A DataView or an open kind keeps __length.
  ctx.core.emit['__typed_len'] = (arr) => {
    const r = resolveElem(arr)
    if (!r) return null
    return typed(['f64.convert_i32_s', ['i32.shr_u', byteLenIR(emit(arr), r.isView), ['i32.const', SHIFT[r.et]]]], 'f64')
  }
  const typedLen = (objIR, et, isView) => ['i32.shr_u', byteLenIR(objIR, isView), ['i32.const', SHIFT[et]]]

  // Whether two typed arrays' bytes miss each other (compile/loop-cells.js): each
  // one's data and byte length, an owned array's or a view's, the two spans apart.
  // Asked of receivers that are there (the test before it rejects a missing one);
  // one the plan does not type answers that they may meet.
  ctx.core.emit['__typed_apart'] = (a, b) => {
    const ra = resolveElem(a, true), rb = resolveElem(b, true)
    if (!ra || !rb) return typed(['i32.const', 0], 'i32')
    const pa = tempI32('apa'), pb = tempI32('apb')
    return typed(['i32.or',
      ['i32.ge_u', ['local.tee', `$${pa}`, typedDataAddr(emit(a), ra.isView)],
        ['i32.add', ['local.tee', `$${pb}`, typedDataAddr(emit(b), rb.isView)], byteLenIR(emit(b), rb.isView)]],
      ['i32.ge_u', ['local.get', `$${pb}`], ['i32.add', ['local.get', `$${pa}`], byteLenIR(emit(a), ra.isView)]]], 'i32')
  }

  // A typed receiver never relocates: decode its offset directly, then use
  // aux for element width and view indirection in both raw readers and writers.
  // For TYPED views (aux bit 3), $off indirects through descriptor[4] to real data.
  ctx.core.stdlib['__typed_set_idx'] = () => `(func $__typed_set_idx (param $ptr i64) (param $i i32) (param $v f64) (result f64)
    (local $off i32) (local $aux i32) (local $et i32) (local $bits i32) (local $vb i64)
    (local.set $aux (call $__ptr_aux (local.get $ptr)))
    (if (i32.and (local.get $aux) (i32.const ${DATA_VIEW_FLAG}))
      (then
        (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.DATAVIEW_INDEX_WRITE)})))
        (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.DATAVIEW_INDEX_WRITE)}))))
    (local.set $off (i32.wrap_i64 (local.get $ptr)))
    (if (i32.ne (i32.and (local.get $aux) (i32.const 8)) (i32.const 0))
      (then (local.set $off (i32.load (i32.add (local.get $off) (i32.const 4))))))
    (local.set $et (i32.and (local.get $aux) (i32.const 7)))
    (if (i32.and (local.get $aux) (i32.const ${TYPED_ELEM_BIGINT_FLAG}))
      (then (i64.store (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 3))) (i64.reinterpret_f64 (local.get $v))))
      (else
        ;; Numeric TypedArrays reject a BigInt value. Unknown-receiver stores
        ;; box a statically BigInt RHS before this generic helper; silently
        ;; ToNumber-ing that pointer used to store 0 instead of throwing.
        (if (i32.and
              (f64.ne (local.get $v) (local.get $v))
              (i32.eq (call $__ptr_type (i64.reinterpret_f64 (local.get $v))) (i32.const ${PTR.BIGINT})))
          (then
            (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.BIGINT_UNDEF_MIX)})))
            (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.BIGINT_UNDEF_MIX)}))))
        ;; ToNumber for NaN-boxed values (spec: typed element writes coerce).
        ;; true/false/null atoms store 1/0/0; other boxes (undefined, string,
        ;; object) store canonical NaN. Skipped on the BigInt arm above — raw
        ;; bigint i64 bits legitimately look like NaN through the f64 param.
        (if (f64.ne (local.get $v) (local.get $v))
          (then
            (local.set $vb (i64.reinterpret_f64 (local.get $v)))
            (local.set $v (f64.const nan))
            (if (i64.eq (local.get $vb) (i64.const ${TRUE_NAN}))
              (then (local.set $v (f64.const 1))))
            (if (i32.or (i64.eq (local.get $vb) (i64.const ${FALSE_NAN}))
                        (i64.eq (local.get $vb) (i64.const ${NULL_NAN})))
              (then (local.set $v (f64.const 0))))))
        ${ctx.linkDemand.f16 ? `(if (i32.and (local.get $aux) (i32.const 32)) (then
          (i32.store16 (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1)))
            (call $__f64_to_f16 (local.get $v)))
          (return (local.get $v))))` : ''}
        ${ctx.linkDemand.clamped ? `(if (i32.and (local.get $aux) (i32.const 64)) (then
          (i32.store8 (i32.add (local.get $off) (local.get $i))
            (call $__u8_clamp (local.get $v)))
          (return (local.get $v))))` : ''}
        (if (i32.eq (local.get $et) (i32.const 7))
          (then (f64.store (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 3))) (local.get $v)))
          (else
            (if (i32.eq (local.get $et) (i32.const 6))
              (then (f32.store (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 2))) (f32.demote_f64 (local.get $v))))
              (else
                ;; ES ToIntN: the low word of the exact conversion, narrowed by the store.
                (local.set $bits (call $__to_int32 (local.get $v)))
                (if (i32.ge_u (local.get $et) (i32.const 4))
                  (then (i32.store (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 2))) (local.get $bits)))
                  (else (if (i32.ge_u (local.get $et) (i32.const 2))
                    (then (i32.store16 (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1))) (local.get $bits)))
                    (else (i32.store8 (i32.add (local.get $off) (local.get $i)) (local.get $bits))))))))))))
    (local.get $v))`

  // The dynamic writer receives tagged values: domain 1 proves BigInt,
  // 2 proves Number, and other values need runtime ToNumber/ToBigInt
  // conversion. Conversion precedes the bounds check and keeps the RHS value.
  // The raw writer above serves same-element copy/reverse/sort operations.
  // The head stores into a numeric typed array in bounds (module/array.js
  // typedStoreHeadWat); `__typed_set_idx_tagged_tail` is the whole store.
  ctx.core.stdlib['__typed_set_idx_tagged'] = () => ctx.transform.optimize?.leanRuntime ? typedSetTaggedBody('__typed_set_idx_tagged') : `(func $__typed_set_idx_tagged (param $ptr i64) (param $i i32) (param $val f64) (param $domain i32) (result f64)
    (local $off i32) (local $aux i32) (local $et i32) (local $s i32)
    ${typedStoreHeadWat('(local.get $val)')}
    (call $__typed_set_idx_tagged_tail (local.get $ptr) (local.get $i) (local.get $val) (local.get $domain)))`
  ctx.core.stdlib['__typed_set_idx_tagged_tail'] = () => typedSetTaggedBody('__typed_set_idx_tagged_tail')
  const typedSetTaggedBody = (name) => `(func $${name} (param $ptr i64) (param $i i32) (param $v f64) (param $domain i32) (result f64)
    (local $aux i32) (local $raw f64)
    ${requireReceiverWat('(local.get $ptr)')}
    (local.set $aux (call $__ptr_aux (local.get $ptr)))
    (if (i32.and (local.get $aux) (i32.const ${DATA_VIEW_FLAG}))
      (then
        (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.DATAVIEW_INDEX_WRITE)})))
        (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.DATAVIEW_INDEX_WRITE)}))))
    (local.set $raw (local.get $v))
    (if (i32.and (local.get $aux) (i32.const ${TYPED_ELEM_BIGINT_FLAG}))
      (then (local.set $raw (call $__to_bigint_strict (i64.reinterpret_f64 (local.get $v)))))
      (else
        (if (i32.eq (local.get $domain) (i32.const 1))
          (then
            (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.BIGINT_UNDEF_MIX)})))
            (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.BIGINT_UNDEF_MIX)}))))
        (if (i32.ne (local.get $domain) (i32.const 2))
          (then (local.set $raw (call $__to_num (i64.reinterpret_f64 (local.get $v))))))))
    (if (i32.lt_u (local.get $i) (call $__len (local.get $ptr)))
      (then (drop (call $__typed_set_idx (local.get $ptr) (local.get $i) (local.get $raw)))))
    (local.get $v))`

  ctx.core.stdlib['__typed_value'] = `(func $__typed_value (param $ptr i64) (param $v i64) (result f64)
    (if (result f64) (i32.and (call $__ptr_aux (local.get $ptr)) (i32.const ${TYPED_ELEM_BIGINT_FLAG}))
      (then (call $__to_bigint_strict (local.get $v)))
      (else (call $__to_num (local.get $v)))))`

  // .fill(value, start?, end?) for typed arrays. The plain-array __arr_fill gates
  // on PTR.ARRAY and silently no-ops a typed receiver (the storage layout and
  // element width differ). The first element goes through the element-width-
  // aware __typed_set_idx (its conversion, its kind, its throw); the rest are
  // its bytes: one memory.fill when they are all one byte (0, -1, NaN of an
  // integer kind, any byte element), else each copy doubles the filled run,
  // log2(n) copies for n elements. One body for every element kind (u8…f64, BigInt).
  // start/end default 0/length, accept negatives, and clamp to [0, length].
  ctx.core.stdlib['__typed_fill'] = `(func $__typed_fill (param $ptr i64) (param $val f64) (param $start i32) (param $end i32) (result f64)
    (local $len i32) (local $a i32) (local $n i32) (local $k i32) (local $rest i32) (local $w i32) (local $q i64)
    (local.set $len (call $__len (local.get $ptr)))
    (local.set $start (call $__clamp_idx (local.get $start) (local.get $len)))
    (local.set $end (call $__clamp_idx (local.get $end) (local.get $len)))
    (if (i32.lt_s (local.get $start) (local.get $end))
      (then
        (drop (call $__typed_set_idx (local.get $ptr) (local.get $start) (local.get $val)))
        (local.set $k (call $__typed_shift (i32.and (call $__ptr_aux (local.get $ptr)) (i32.const 7))))
        (local.set $a (i32.add (call $__typed_data (local.get $ptr)) (i32.shl (local.get $start) (local.get $k))))
        (local.set $n (i32.shl (i32.sub (local.get $end) (local.get $start)) (local.get $k)))
        (local.set $k (i32.shl (i32.const 1) (local.get $k)))
        (if (if (result i32) (i32.eq (local.get $k) (i32.const 1)) (then (i32.const 1))
              (else (if (result i32) (i32.eq (local.get $k) (i32.const 2))
                (then (local.set $w (i32.load16_u (local.get $a)))
                  (i32.eq (i32.and (local.get $w) (i32.const 255)) (i32.shr_u (local.get $w) (i32.const 8))))
                (else (if (result i32) (i32.eq (local.get $k) (i32.const 4))
                  (then (local.set $w (i32.load (local.get $a)))
                    (i32.eq (local.get $w) (i32.rotl (local.get $w) (i32.const 8))))
                  (else (local.set $q (i64.load (local.get $a)))
                    (i64.eq (local.get $q) (i64.rotl (local.get $q) (i64.const 8)))))))))
          (then (memory.fill (local.get $a) (i32.load8_u (local.get $a)) (local.get $n)))
          (else (block $done (loop $more
            (br_if $done (i32.ge_u (local.get $k) (local.get $n)))
            (local.set $rest (i32.sub (local.get $n) (local.get $k)))
            (memory.copy (i32.add (local.get $a) (local.get $k)) (local.get $a)
              (select (local.get $k) (local.get $rest) (i32.le_u (local.get $k) (local.get $rest))))
            (local.set $k (i32.shl (local.get $k) (i32.const 1)))
            (br $more)))))))
    (f64.reinterpret_i64 (local.get $ptr)))`

  // Element-width/-kind-aware read: arr[i] → f64, the read mirror of __typed_set_idx.
  // Integers convert by signedness (et&1 ⇒ unsigned); BigInt returns the raw i64 bits
  // reinterpreted as f64 so a get→set roundtrip is bit-exact (set_idx stores the bits
  // back unchanged); a float's NaN is the one NaN, its payload may spell a box that
  // set_idx would take for a BigInt and a callback for its kind (ir/sentinels.js
  // canonicalNumberIR). Used by the in-place algorithms below for random-access reads.
  ctx.core.stdlib['__typed_get_idx'] = () => `(func $__typed_get_idx (param $ptr i64) (param $i i32) (result f64)
    (local $off i32) (local $aux i32) (local $et i32) (local $fv f64)
    (local.set $aux (call $__ptr_aux (local.get $ptr)))
    (local.set $off (i32.wrap_i64 (local.get $ptr)))
    (if (i32.and (local.get $aux) (i32.const 8))
      (then (local.set $off (i32.load (i32.add (local.get $off) (i32.const 4))))))
    (local.set $et (i32.and (local.get $aux) (i32.const 7)))
    (if (result f64) (i32.and (local.get $aux) (i32.const ${TYPED_ELEM_BIGINT_FLAG}))
      (then (f64.reinterpret_i64 (i64.load (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 3))))))
      (else (if (result f64) (i32.eq (local.get $et) (i32.const 7))
        (then (select (f64.const nan) (local.tee $fv (f64.load (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 3))))) (f64.ne (local.get $fv) (local.get $fv))))
        (else (if (result f64) (i32.eq (local.get $et) (i32.const 6))
          (then (select (f64.const nan) (local.tee $fv (f64.promote_f32 (f32.load (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 2)))))) (f64.ne (local.get $fv) (local.get $fv))))
          (else (if (result f64) (i32.ge_u (local.get $et) (i32.const 4))
            (then (if (result f64) (i32.and (local.get $et) (i32.const 1))
              (then (f64.convert_i32_u (i32.load (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 2))))))
              (else (f64.convert_i32_s (i32.load (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 2))))))))
            (else (if (result f64) (i32.ge_u (local.get $et) (i32.const 2))
              (then ${ctx.linkDemand.f16 ? `(if (result f64) (i32.and (local.get $aux) (i32.const 32))
                (then (call $__f16_to_f64 (i32.load16_u (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1))))))
                (else ` : ''}(if (result f64) (i32.and (local.get $et) (i32.const 1))
                (then (f64.convert_i32_u (i32.load16_u (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1))))))
                (else (f64.convert_i32_s (i32.load16_s (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1)))))))${ctx.linkDemand.f16 ? '))' : ''})
              (else (if (result f64) (i32.and (local.get $et) (i32.const 1))
                (then (f64.convert_i32_u (i32.load8_u (i32.add (local.get $off) (local.get $i)))))
                (else (f64.convert_i32_s (i32.load8_s (i32.add (local.get $off) (local.get $i)))))))))))))))))`

  // .reverse() — in-place, element-kind-agnostic via get/set (bit-exact for BigInt).
  ctx.core.stdlib['__typed_reverse'] = `(func $__typed_reverse (param $ptr i64) (result f64)
    (local $len i32) (local $i i32) (local $j i32) (local $t f64)
    (local.set $len (call $__len (local.get $ptr)))
    (local.set $i (i32.const 0))
    (local.set $j (i32.sub (local.get $len) (i32.const 1)))
    (block $done (loop $rev
      (br_if $done (i32.ge_s (local.get $i) (local.get $j)))
      (local.set $t (call $__typed_get_idx (local.get $ptr) (local.get $i)))
      (drop (call $__typed_set_idx (local.get $ptr) (local.get $i) (call $__typed_get_idx (local.get $ptr) (local.get $j))))
      (drop (call $__typed_set_idx (local.get $ptr) (local.get $j) (local.get $t)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (local.set $j (i32.sub (local.get $j) (i32.const 1)))
      (br $rev)))
    (f64.reinterpret_i64 (local.get $ptr)))`

  // .copyWithin(target, start, end): an in-place move. Indices accept negatives
  // (from end) and clamp to [0, len]; count = min(end-start, len-target). One
  // memory.copy of the bytes: it moves as memmove, so overlapping ranges keep
  // every unread source element, and every element kind moves alike.
  ctx.core.stdlib['__typed_copyWithin'] = `(func $__typed_copyWithin (param $ptr i64) (param $target i32) (param $start i32) (param $end i32) (result f64)
    (local $len i32) (local $count i32) (local $k i32) (local $a i32)
    (local.set $len (call $__len (local.get $ptr)))
    (local.set $target (call $__clamp_idx (local.get $target) (local.get $len)))
    (local.set $start (call $__clamp_idx (local.get $start) (local.get $len)))
    (local.set $end (call $__clamp_idx (local.get $end) (local.get $len)))
    (local.set $count (i32.sub (local.get $end) (local.get $start)))
    (if (i32.gt_s (local.get $count) (i32.sub (local.get $len) (local.get $target)))
      (then (local.set $count (i32.sub (local.get $len) (local.get $target)))))
    (if (i32.gt_s (local.get $count) (i32.const 0))
      (then
        (local.set $k (call $__typed_shift (i32.and (call $__ptr_aux (local.get $ptr)) (i32.const 7))))
        (local.set $a (call $__typed_data (local.get $ptr)))
        (memory.copy (i32.add (local.get $a) (i32.shl (local.get $target) (local.get $k)))
          (i32.add (local.get $a) (i32.shl (local.get $start) (local.get $k)))
          (i32.shl (local.get $count) (local.get $k)))))
    (f64.reinterpret_i64 (local.get $ptr)))`

  // A known element width sorts short arrays directly, without dispatching
  // each load/store. Longer arrays share the stable radix kernel below.
  const SORT_SMALL = 32
  const intSort = (sfx, shift, load, store, gt) => ({ sfx, shift, T: 'i32', load, store,
    after: (a, b) => `(i32.${gt} ${a} ${b})` })
  // Past the NaNs: greater, or equal with the greater bits (+0 after -0).
  const floatSort = (T, I, shift) => ({ sfx: T, shift, T, load: `${T}.load`, store: `${T}.store`, nan: true,
    after: (a, b) => `(i32.or (${T}.gt ${a} ${b}) (i32.and (${T}.eq ${a} ${b}) (${I}.gt_s (${I}.reinterpret_${T} ${a}) (${I}.reinterpret_${T} ${b}))))` })
  // Indexed by the element code (layout.js TYPED_ELEM_CODE); the BigInt body last.
  const SORTS = [
    intSort('i8', 0, 'i32.load8_s', 'i32.store8', 'gt_s'), intSort('u8', 0, 'i32.load8_u', 'i32.store8', 'gt_s'),
    intSort('i16', 1, 'i32.load16_s', 'i32.store16', 'gt_s'), intSort('u16', 1, 'i32.load16_u', 'i32.store16', 'gt_s'),
    intSort('i32', 2, 'i32.load', 'i32.store', 'gt_s'), intSort('u32', 2, 'i32.load', 'i32.store', 'gt_u'),
    floatSort('f32', 'i32', 2), floatSort('f64', 'i64', 3),
    { sfx: 'i64', shift: 3, T: 'i64', load: 'i64.load', store: 'i64.store', after: (a, b) => `(i64.gt_s ${a} ${b})` },
  ]
  const sortDeps = {}
  for (const [code, k] of SORTS.entries()) {
    const at = (i) => k.shift ? `(i32.add (local.get $p) (i32.shl ${i} (i32.const ${k.shift})))` : `(i32.add (local.get $p) ${i})`
    const get = (i) => `(${k.load} ${at(i)})`, set = (i, v) => `(${k.store} ${at(i)} ${v})`
    const L = (n) => `(local.get $${n})`, dec = (n) => `(local.set $${n} (i32.sub ${L(n)} (i32.const 1)))`
    sortDeps[`__typed_sort_${k.sfx}`] = ['__typed_rsort']
    ctx.core.stdlib[`__typed_sort_${k.sfx}`] = `(func $__typed_sort_${k.sfx} (param $p i32) (param $n i32)
    (local $i i32) (local $j i32) (local $v ${k.T}) (local $w ${k.T})
    (if (i32.gt_u ${L('n')} (i32.const ${SORT_SMALL}))
      (then (call $__typed_rsort ${L('p')} ${L('n')} (i32.const ${code < 8 ? code : 7 | TYPED_ELEM_BIGINT_FLAG})) (return)))
    ${k.nan ? `(local.set $i ${L('n')})
    (block $nd (loop $nl
      (br_if $nd (i32.eqz ${L('i')}))
      ${dec('i')}
      (local.set $v ${get(L('i'))})
      (if (${k.T}.ne ${L('v')} ${L('v')})
        (then
          ${dec('n')}
          ${set(L('i'), get(L('n')))}
          ${set(L('n'), L('v'))}))
      (br $nl)))` : ''}
    (if (i32.le_s ${L('n')} (i32.const ${SORT_SMALL}))
      (then
        (local.set $i (i32.const 1))
        (block $od (loop $ol
          (br_if $od (i32.ge_s ${L('i')} ${L('n')}))
          (local.set $v ${get(L('i'))})
          (local.set $j ${L('i')})
          (block $id (loop $il
            (br_if $id (i32.eqz ${L('j')}))
            (local.set $w ${get(`(i32.sub ${L('j')} (i32.const 1))`)})
            (br_if $id (i32.eqz ${k.after(L('w'), L('v'))}))
            ${set(L('j'), L('w'))}
            ${dec('j')}
            (br $il)))
          ${set(L('j'), L('v'))}
          (local.set $i (i32.add ${L('i')} (i32.const 1)))
          (br $ol)))
        (return)))
    )`
  }
  const leanSort = () => !!ctx.transform.optimize?.leanRuntime
  deps(sortDeps)

  // .sort(): default numeric order, stable: NaN sorts to the end, -0 before +0,
  // BigInt arrays compare as signed i64 on their exact bits. A user comparator is
  // handled inline by the .typed:sort emitter (this helper is the no-argument path).
  // A short array takes the insertion sort below. A longer one sorts by a byte-wise
  // LSD radix over a key that orders the raw bits as the values: an integer as
  // itself (a signed one with its sign bit flipped), a float with its sign bit set
  // when positive and every bit flipped when negative, a NaN above everything. Each
  // pass moves the elements stably between the array and a scratch copy on the heap,
  // which own memory takes back after; a byte every element shares is no pass.
  const heapTop = ctx.memory.shared ? `(i32.load (i32.const ${HEAP.PTR_ADDR}))` : '(global.get $__heap)'
  const heapSet = (v) => ctx.memory.shared ? '' : `(global.set $__heap ${v})`
  ctx.core.stdlib['__typed_sort'] = `(func $__typed_sort (param $ptr i64) (result f64)
    (local $len i32)
    (local.set $len (call $__len (local.get $ptr)))
    (if (i32.le_s (local.get $len) (i32.const 32)) (then (return (call $__typed_isort (local.get $ptr)))))
    (call $__typed_rsort (call $__typed_data (local.get $ptr)) (local.get $len) (call $__ptr_aux (local.get $ptr)))
    (f64.reinterpret_i64 (local.get $ptr)))`

  ctx.core.stdlib['__typed_rsort'] = `(func $__typed_rsort (param $a i32) (param $len i32) (param $aux i32)
    (local $sh i32) (local $w i32) (local $code i32) (local $kind i32)
    (local $src i32) (local $dst i32) (local $cnt i32) (local $save i32)
    (local $pass i32) (local $i i32) (local $d i32) (local $sum i32) (local $t i32)
    (local $x i64) (local $k i64) (local $sign i64) (local $mask i64) (local $abs i64) (local $inf i64)
    (local.set $code (i32.and (local.get $aux) (i32.const 7)))
    (local.set $sh (call $__typed_shift (local.get $code)))
    (local.set $w (i32.shl (i32.const 1) (local.get $sh)))
    ;; kind: 0 unsigned, 1 signed, 2 float
    (local.set $kind
      (if (result i32) (i32.and (local.get $aux) (i32.const ${TYPED_ELEM_F16_FLAG})) (then (i32.const 2))
        (else (if (result i32) (i32.and (local.get $aux) (i32.const ${TYPED_ELEM_BIGINT_FLAG})) (then (i32.const 1))
          (else (if (result i32) (i32.ge_u (local.get $code) (i32.const 6)) (then (i32.const 2))
            (else (i32.xor (i32.and (local.get $code) (i32.const 1)) (i32.const 1)))))))))
    (local.set $sign (i64.shl (i64.const 1) (i64.extend_i32_u (i32.sub (i32.shl (local.get $w) (i32.const 3)) (i32.const 1)))))
    (local.set $mask (i64.sub (i64.shl (local.get $sign) (i64.const 1)) (i64.const 1)))
    (if (i32.eq (local.get $w) (i32.const 8)) (then (local.set $mask (i64.const -1))))
    ;; the float's infinity: its exponent bits all set, no mantissa
    (local.set $inf (if (result i64) (i32.eq (local.get $w) (i32.const 8)) (then (i64.const 0x7FF0000000000000))
      (else (if (result i64) (i32.eq (local.get $w) (i32.const 4)) (then (i64.const 0x7F800000)) (else (i64.const 0x7C00))))))
    (local.set $save ${heapTop})
    (local.set $dst (call $__alloc (i32.shl (local.get $len) (local.get $sh))))
    (local.set $cnt (call $__alloc (i32.const 1024)))
    (local.set $src (local.get $a))
    (block $passes (loop $next
      (br_if $passes (i32.ge_u (local.get $pass) (local.get $w)))
      (memory.fill (local.get $cnt) (i32.const 0) (i32.const 1024))
      ;; count the digits of this pass
      (local.set $i (i32.const 0))
      (block $cd (loop $cl
        (br_if $cd (i32.ge_u (local.get $i) (local.get $len)))
        (local.set $d (call $__typed_sort_digit (local.get $src) (local.get $i) (local.get $sh) (local.get $kind) (local.get $sign) (local.get $mask) (local.get $inf) (local.get $pass)))
        (local.set $t (i32.add (local.get $cnt) (i32.shl (local.get $d) (i32.const 2))))
        (i32.store (local.get $t) (i32.add (i32.load (local.get $t)) (i32.const 1)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $cl)))
      ;; a digit every element shares moves nothing
      (if (i32.ne (i32.load (i32.add (local.get $cnt) (i32.shl (local.get $d) (i32.const 2)))) (local.get $len))
        (then
          ;; counts to starting offsets
          (local.set $sum (i32.const 0)) (local.set $i (i32.const 0))
          (block $pd (loop $pl
            (br_if $pd (i32.ge_u (local.get $i) (i32.const 256)))
            (local.set $t (i32.add (local.get $cnt) (i32.shl (local.get $i) (i32.const 2))))
            (local.set $d (i32.load (local.get $t)))
            (i32.store (local.get $t) (local.get $sum))
            (local.set $sum (i32.add (local.get $sum) (local.get $d)))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $pl)))
          ;; move each element to its digit's next slot, in order
          (local.set $i (i32.const 0))
          (block $md (loop $ml
            (br_if $md (i32.ge_u (local.get $i) (local.get $len)))
            (local.set $d (call $__typed_sort_digit (local.get $src) (local.get $i) (local.get $sh) (local.get $kind) (local.get $sign) (local.get $mask) (local.get $inf) (local.get $pass)))
            (local.set $t (i32.add (local.get $cnt) (i32.shl (local.get $d) (i32.const 2))))
            (memory.copy (i32.add (local.get $dst) (i32.shl (i32.load (local.get $t)) (local.get $sh)))
              (i32.add (local.get $src) (i32.shl (local.get $i) (local.get $sh))) (local.get $w))
            (i32.store (local.get $t) (i32.add (i32.load (local.get $t)) (i32.const 1)))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $ml)))
          (local.set $t (local.get $src)) (local.set $src (local.get $dst)) (local.set $dst (local.get $t))))
      (local.set $pass (i32.add (local.get $pass) (i32.const 1)))
      (br $next)))
    (if (i32.ne (local.get $src) (local.get $a))
      (then (memory.copy (local.get $a) (local.get $src) (i32.shl (local.get $len) (local.get $sh)))))
    ${heapSet('(local.get $save)')}
    )`

  // The byte of an element's sort key a radix pass reads (see __typed_sort).
  ctx.core.stdlib['__typed_sort_digit'] = `(func $__typed_sort_digit (param $base i32) (param $i i32) (param $sh i32) (param $kind i32)
    (param $sign i64) (param $mask i64) (param $inf i64) (param $pass i32) (result i32)
    (local $at i32) (local $x i64)
    (local.set $at (i32.add (local.get $base) (i32.shl (local.get $i) (local.get $sh))))
    (local.set $x
      (if (result i64) (i32.eq (local.get $sh) (i32.const 3)) (then (i64.load (local.get $at)))
        (else (if (result i64) (i32.eq (local.get $sh) (i32.const 2)) (then (i64.load32_u (local.get $at)))
          (else (if (result i64) (i32.eq (local.get $sh) (i32.const 1)) (then (i64.load16_u (local.get $at)))
            (else (i64.load8_u (local.get $at)))))))))
    (local.set $x
      (if (result i64) (i32.eq (local.get $kind) (i32.const 1)) (then (i64.xor (local.get $x) (local.get $sign)))
        (else (if (result i64) (i32.eqz (local.get $kind)) (then (local.get $x))
          (else (if (result i64) (i64.gt_u (i64.and (local.get $x) (i64.xor (local.get $sign) (local.get $mask))) (local.get $inf))
            (then (local.get $mask))
            (else (if (result i64) (i64.ne (i64.and (local.get $x) (local.get $sign)) (i64.const 0))
              (then (i64.and (i64.xor (local.get $x) (i64.const -1)) (local.get $mask)))
              (else (i64.or (local.get $x) (local.get $sign)))))))))))
    (i32.wrap_i64 (i64.and (i64.shr_u (local.get $x) (i64.extend_i32_u (i32.shl (local.get $pass) (i32.const 3)))) (i64.const 255))))`

  ctx.core.stdlib['__typed_isort'] = `(func $__typed_isort (param $ptr i64) (result f64)
    (local $isbig i32) (local $len i32) (local $i i32) (local $j i32) (local $saved f64) (local $nb f64)
    (local.set $isbig (i32.and (call $__ptr_aux (local.get $ptr)) (i32.const ${TYPED_ELEM_BIGINT_FLAG})))
    (local.set $len (call $__len (local.get $ptr)))
    (local.set $i (i32.const 1))
    (block $od (loop $ol
      (br_if $od (i32.ge_s (local.get $i) (local.get $len)))
      (local.set $saved (call $__typed_get_idx (local.get $ptr) (local.get $i)))
      (local.set $j (i32.sub (local.get $i) (i32.const 1)))
      (block $id (loop $il
        (br_if $id (i32.lt_s (local.get $j) (i32.const 0)))
        (local.set $nb (call $__typed_get_idx (local.get $ptr) (local.get $j)))
        (br_if $id (i32.eqz
          (if (result i32) (local.get $isbig)
            (then (i64.gt_s (i64.reinterpret_f64 (local.get $nb)) (i64.reinterpret_f64 (local.get $saved))))
            (else (if (result i32) (f64.ne (local.get $nb) (local.get $nb))
              (then (i32.eqz (f64.ne (local.get $saved) (local.get $saved))))
              (else (if (result i32) (f64.ne (local.get $saved) (local.get $saved))
                (then (i32.const 0))
                (else (if (result i32) (f64.gt (local.get $nb) (local.get $saved))
                  (then (i32.const 1))
                  (else (if (result i32) (f64.lt (local.get $nb) (local.get $saved))
                    (then (i32.const 0))
                    (else (i64.gt_s (i64.reinterpret_f64 (local.get $nb)) (i64.reinterpret_f64 (local.get $saved)))))))))))))))
        (drop (call $__typed_set_idx (local.get $ptr) (i32.add (local.get $j) (i32.const 1)) (local.get $nb)))
        (local.set $j (i32.sub (local.get $j) (i32.const 1)))
        (br $il)))
      (drop (call $__typed_set_idx (local.get $ptr) (i32.add (local.get $j) (i32.const 1)) (local.get $saved)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $ol)))
    (f64.reinterpret_i64 (local.get $ptr)))`

  const ignoredArguments = args => args.length ? args.map(arg => ['drop', asF64(emit(arg))]) : args

  // Capture a value with its element-conversion authority before later argument
  // emissions change flow facts. Unknown families retain the tagged value until
  // the receiver chooses ToNumber or ToBigInt at runtime.
  const typedValue = (r, source, receiver) => {
    const value = temp('tv'), numeric = r ? !r.isBigInt : !representationProgramHasBigint(ctx)
    const bigint = r?.isBigInt && tagsOf(ctx.summary?.at(ctx.func.current).kindOfExpr(source) ?? 0) === bitOf(K.BIGINT)
    const input = bigint ? asF64(readI64(source, emit(source))) : asF64(numeric ? emit(source) : storedValue(source))
    const get = typed(['local.get', `$${value}`], 'f64')
    let converted
    if (bigint) converted = get
    else if (numeric) converted = asF64(toNumF64(source, get))
    else {
      ctx.module.include('number')
      ctx.runtime.throws = true
      inc(r?.isBigInt ? '__to_bigint_strict' : '__typed_value')
      converted = r?.isBigInt
        ? ['call', '$__to_bigint_strict', ['i64.reinterpret_f64', get]]
        : ['call', '$__typed_value', receiver, ['i64.reinterpret_f64', get]]
    }
    return { setup: ['local.set', `$${value}`, input], converted }
  }

  ctx.core.emit['.typed:fill'] = (arr, val, start, end, ...ignored) => {
    inc('__typed_fill')
    const r = resolveElem(arr), recv = temp('tfr'), receiver = asF64(emit(arr))
    const ptr = ['i64.reinterpret_f64', ['local.get', `$${recv}`]]
    const value = typedValue(r, val ?? [, undefined], ptr), positions = positionArgs([start, end]), effects = ignoredArguments(ignored)
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${recv}`, receiver], value.setup, ...positions.setup, ...effects,
      ['call', '$__typed_fill', ptr, value.converted,
        positions.index(0), positions.index(1, ['i32.const', 0x7FFFFFFF])]], 'f64')
  }

  // .reverse() / .copyWithin(...) for typed arrays. The plain-array helpers gate on
  // PTR.ARRAY and silently no-op a typed receiver; these go through the element-kind-
  // aware get/set helpers so every width and signedness reverses/moves correctly.
  ctx.core.emit['.typed:reverse'] = (arr) => {
    inc('__typed_reverse')
    return typed(['call', '$__typed_reverse', asI64(emit(arr))], 'f64')
  }

  ctx.core.emit['.typed:copyWithin'] = (arr, target, start, end, ...ignored) => {
    inc('__typed_copyWithin')
    const recv = temp('tcr'), receiver = asF64(emit(arr)), positions = positionArgs([target, start, end]), effects = ignoredArguments(ignored)
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${recv}`, receiver],
      ...positions.setup, ...effects,
      ['call', '$__typed_copyWithin', ['i64.reinterpret_f64', ['local.get', `$${recv}`]],
        positions.index(0), positions.index(1), positions.index(2, ['i32.const', 0x7FFFFFFF])]], 'f64')
  }

  // .sort(compareFn?) for typed arrays. No argument → the numeric __typed_sort helper
  // (typed-array default is NUMERIC, unlike Array.sort's lexicographic default — so it
  // must NOT route through the plain-array string comparator). With a comparator, an
  // insertion sort is emitted inline, calling the closure per neighbor compare; a
  // positive return shifts (same convention as Array.prototype.sort).
  // Sort the typed array VALUE `arrValIR` in place and return it. Factored out so
  // .typed:sort sorts the receiver and .typed:toSorted sorts a fresh copy with one body.
  // The default numeric order of the typed array VALUE `arrValIR`.
  const defaultTypedSort = (arrValIR, r) => {
    // A receiver of known kind calls that kind's body: the program links one
    // sort, not the nine the dispatch reaches.
    const kind = !r || r.isF16 || ctx.transform.optimize?.leanRuntime ? null : r.isBigInt ? SORTS[8] : SORTS[r.et]
    if (kind) {
      // The receiver's kind is known: its data and length read from its header.
      inc(`__typed_sort_${kind.sfx}`)
      const t = temp('tsr')
      const recv = () => typed(['local.get', `$${t}`], 'f64')
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${t}`, asF64(arrValIR)],
        ['call', `$__typed_sort_${kind.sfx}`, typedDataAddr(recv(), r.isView), typedLen(recv(), r.et, r.isView)],
        ['local.get', `$${t}`]], 'f64')
    }
    inc('__typed_sort')
    return typed(['call', '$__typed_sort', asI64(arrValIR)], 'f64')
  }
  const emitTypedSort = (arr, arrValIR, fn, r = null) => {
    const cmp = sortComparator(fn)
    if (cmp == null) return defaultTypedSort(arrValIR, r)
    // With a comparator: the elements out into a scratch of doubles, merge
    // sorted stably by the comparator (module/array/sort.js), and written back.
    // One the summary cannot prove callable is tested first: undefined takes
    // the default order, any other non-function throws a TypeError.
    const arrL = temp('tsa'), cb = cmp.callable ? typedCallback(arr, cmp.fn, temp('tsf')) : captureCallback(cmp.fn)
    const len = tempI32('tsn'), i = tempI32('tsi'), buf = tempI32('tsb'), tmp = tempI32('tst'), data = tempI32('tsp')
    const get = (n) => ['local.get', `$${n}`], recv = () => typed(get(arrL), 'f64')
    const ptr = () => ['i64.reinterpret_f64', get(arrL)]
    // A receiver of one kind of Number reads and writes its elements where they lie (one a resizable buffer
    // may shorten under the comparator by the runtime's accessors, as one of open kind).
    const own = r && !r.isBigInt && !ctx.features.resizable
    if (!own) inc('__len', '__typed_get_idx', '__typed_elem_arg', '__typed_set_idx')
    // The comparator's operands enter its slots as closure arguments (a BigInt boxed).
    const argOf = a => { const v = typed(['f64.load', a], 'f64'); return own ? v : typedElemArg(ptr(), v) }
    const at = (k) => ['i32.add', get(buf), ['i32.shl', get(k), ['i32.const', 3]]]
    const cell = () => ['i32.add', get(data), ['i32.shl', get(i), ['i32.const', SHIFT[r.et]]]]
    const load = own ? staticElemArg(r, typed(elemLoadIR(r, cell()), 'f64')) : ['call', '$__typed_get_idx', ptr(), get(i)]
    const store = own ? elemStoreIR(r, cell(), typed(['f64.load', at(i)], 'f64'))
      : ['drop', ['call', '$__typed_set_idx', ptr(), get(i), ['f64.load', at(i)]]]
    const scratch = heapScratch(buf, ['i32.shl', get(len), ['i32.const', 4]])
    const each = (body) => walk(i, get(len), body)
    const base = own ? [['local.set', `$${data}`, typedDataAddr(recv(), r.isView)]] : []
    const sorted = [
      ['local.set', `$${len}`, own ? typedLen(recv(), r.et, r.isView) : ['call', '$__len', ptr()]],
      ['if', ['i32.gt_s', get(len), ['i32.const', 1]], ['then',
        ...scratch.take,
        ['local.set', `$${tmp}`, ['i32.add', get(buf), ['i32.shl', get(len), ['i32.const', 3]]]],
        ...base, ...each([['f64.store', at(i), load]]),
        mergeSortIR(buf, tmp, len, 3, (a, b) => ['f64.gt', cb.num([argOf(a), argOf(b)]), ['f64.const', 0]]),
        ...base, ...each([store]),
        scratch.release]],
      get(arrL)]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${arrL}`, asF64(arrValIR)],
      cb.setup,
      ...(cmp.callable ? sorted : [['if', ['result', 'f64'], isUndef(cb.value),
        ['then', defaultTypedSort(recv(), r)],
        ['else', cb.check, ...sorted]]])], 'f64')
  }
  // `a.subarray(lo, hi).sort()` as a statement: the view is made to be sorted
  // and read by nobody, so its range sorts where it lies and no view is made.
  const sortRange = (arr) => {
    if (!Array.isArray(arr) || arr[0] !== '()' || !Array.isArray(arr[1]) || arr[1][0] !== '.' || arr[1][2] !== 'subarray') return null
    const src = arr[1][1], r = resolveElem(src)
    if (!r || r.isF16 || ctx.transform.optimize?.leanRuntime || lookupValType(src) !== VAL.TYPED) return null
    const kind = r.isBigInt ? SORTS[8] : SORTS[r.et]
    const args = arr[2] == null ? [] : Array.isArray(arr[2]) && arr[2][0] === ',' ? arr[2].slice(1) : [arr[2]]
    if (!kind || args.length > 2) return null
    inc(`__typed_sort_${kind.sfx}`, '__clamp_idx')
    const recv = temp('tsr'), len = tempI32('tsl'), lo = tempI32('tslo'), hi = tempI32('tshi')
    const value = () => typed(['local.get', `$${recv}`], 'f64')
    const receiver = asF64(emit(src)), positions = positionArgs(args)
    const start = positions.index(0)
    return typed(['block',
      ['local.set', `$${recv}`, receiver],
      ...positions.setup,
      ['local.set', `$${len}`, typedLen(value(), r.et, r.isView)],
      ['local.set', `$${lo}`, start[0] === 'i32.const' && start[1] === 0 ? start : ['call', '$__clamp_idx', start, ['local.get', `$${len}`]]],
      ['local.set', `$${hi}`, ['call', '$__clamp_idx', positions.index(1, ['local.get', `$${len}`]), ['local.get', `$${len}`]]],
      ['call', `$__typed_sort_${kind.sfx}`,
        ['i32.add', typedDataAddr(value(), r.isView), ['i32.shl', ['local.get', `$${lo}`], ['i32.const', SHIFT[r.et]]]],
        ['select', ['i32.sub', ['local.get', `$${hi}`], ['local.get', `$${lo}`]], ['i32.const', 0],
          ['i32.gt_s', ['local.get', `$${hi}`], ['local.get', `$${lo}`]]]]], 'void')
  }
  ctx.core.emit['.typed:sort'] = (arr, fn) => (fn == null && ctx.func._expect === 'void' ? sortRange(arr) : null) ??
    emitTypedSort(arr, emit(arr), fn, resolveElem(arr))

  // Type-aware TypedArray read: arr[i]. The DIRECT unchecked load is gated on the
  // structural in-bounds proof (inBoundsArrIdx — the same canonical `for (i=C≥0;
  // i<arr.length; i++)` scan the generic ARRAY read uses), which keeps every proven
  // hot loop byte-identical (the vectorizer's shapes). An UNPROVEN index takes the
  // checked form: JS reads `undefined` past the end — the unchecked load read
  // ADJACENT HEAP or trapped past memory (the Root F silent-corruption class).
  // `i32.lt_u` folds the negative case in (a negative i32 is a huge u32). The
  // checked result is number|undefined, so it carries NO valKind tag.
  // Elem-count for a checked site. A TypedArray's length is immutable, so for
  // a stable PARAM receiver (readable after its default, never reassigned)
  // the shifted count materializes ONCE as a function-entry local shared by
  // every checked read/write guard of that receiver — the size-tier
  // complement of the speed tier's loop hoists (drained by collectParamInits,
  // the probeHoist mechanism). Non-params (mid-body inits) and reassigned
  // names keep the inline header load.
  const staticTypedLen = (arr) => typeof arr !== 'string' ? null
    : ctx.func.typedLen?.get(arr) ?? ctx.scope?.globalTypedLen?.get(arr) ?? heldElemLen(arr)
  const leanLen = (arr, et, isView) => {
    const staticLen = staticTypedLen(arr)
    if (staticLen != null) return ['i32.const', staticLen]
    const lenIR = () => ['i32.shr_u', byteLenIR(emit(arr), isView), ['i32.const', SHIFT[et]]]
    if (!(ctx.transform.optFlags & OPTF.leanCheckedIdx) ||
        typeof arr !== 'string' ||
        !ctx.func.current?.params?.some(p => p.name === arr) ||
        !ctx.func.body) return lenIR()
    const func = ctx.funcs.map.get(ctx.closure.emitting)
    if (func?.sig !== ctx.func.current || isReassigned(frameNode(func), arr)) return lenIR()
    // A body guard can prove presence only after entry. The cache reads the
    // header in the prologue, so require the frozen incoming/default kind.
    const kind = ctx.summary?.at(func.sig).paramKindOf(arr)
    if (kind == null || tagOf(kind) !== K.TYPED || isNullable(kind)) return lenIR()
    const memo = (ctx.func.lenHoist ??= new Map())
    const key = `${arr} ${SHIFT[et]}${isView == null ? 'a' : isView ? 'v' : ''}`
    let h = memo.get(key)
    if (!h) {
      h = { arr, t: tempI32('tlen'), init: lenIR() }
      memo.set(key, h)
    }
    return ['local.get', `$${h.t}`]
  }
  // Coalesce the checked fetch bundle of an interpreter/decoder loop. For
  // `while (pc < N) { o = pc*W; x=code[o]; y=code[o+1]; … }`, a static
  // `code.length >= N*W` means every fetch is in-bounds whenever pc>=0. One
  // signed guard can therefore feed the whole adjacent bundle; negative pc
  // still yields each read's normal undefined arm. The dispatch/state body is
  // NOT cloned (unlike whole-loop versioning), so V8 sees one compact loop.
  // Memoised per body (AdHocMemo retirement — .work/archive/ctxfunc-survey.md §2/§5: WeakMap
  // on body identity, getFactStore().typedBundleGuards, same idiom as
  // src/type.js's inBoundsCharCodeAt — was ctx.func._typedBundleBody/
  // _typedBundleGuards). A non-array body can't be a WeakMap key and can't
  // hold a bundle-guardable loop anyway.
  const typedBundleGuard = (arr, i) => {
    if (typeof arr !== 'string') return null
    const body = ctx.func.body
    if (!Array.isArray(body)) return null
    const store = getFactStore().typedBundleGuards
    if (!store.has(body)) {
      const guards = new Map()
      const stmtsOf = (b) => {
        while (Array.isArray(b) && b[0] === '{}' && b.length === 2) b = b[1]
        return Array.isArray(b) && (b[0] === ';' || b[0] === '{}') ? b.slice(1) : [b]
      }
      const declsIn = (s) => {
        const out = []
        if (Array.isArray(s) && (s[0] === 'let' || s[0] === 'const'))
          for (let k = 1; k < s.length; k++) if (Array.isArray(s[k]) && s[k][0] === '=' && typeof s[k][1] === 'string') out.push(s[k])
        return out
      }
      const hasWrite = (n, name) =>
        some(n, x => (ASSIGN_OPS.has(x[0]) || x[0] === '++' || x[0] === '--') && x[1] === name, REFS_THROUGH_ARROWS)
      walkAst(body, { enter: n => {
        if (n[0] === '=>') return false
        if (n[0] === 'while' && Array.isArray(n[1]) && n[1][0] === '<' && typeof n[1][1] === 'string') {
          const pc = n[1][1], bound = constIntExpr(n[1][2]), stmts = stmtsOf(n[2])
          if (bound != null && bound > 0) {
            for (const s of stmts) for (const d of (Array.isArray(s) && s[0] === 'const' ? declsIn(s) : [])) {
              const rhs = d[2]
              if (!(Array.isArray(rhs) && rhs[0] === '*' && rhs.length === 3)) continue
              const c1 = constIntExpr(rhs[1]), c2 = constIntExpr(rhs[2])
              const width = rhs[1] === pc ? c2 : rhs[2] === pc ? c1 : null
              if (width == null || width < 1) continue
              const base = d[1], groups = new Map(), bad = new Set()
              let pcWritten = false
              const walkReads = (x, visit) => walkAst(x, { enter: n => {
                if (n[0] === '=>') return false
                if (n[0] === '[]' && typeof n[1] === 'string') {
                  let off = null
                  if (n[2] === base) off = 0
                  else if (Array.isArray(n[2]) && n[2][0] === '+' && n[2].length === 3) {
                    if (n[2][1] === base) off = constIntExpr(n[2][2])
                    else if (n[2][2] === base) off = constIntExpr(n[2][1])
                  }
                  if (off != null && off >= 0 && off < width) visit(n[1], off, idxKey(n[1], n[2]))
                }
              } })
              for (const st of stmts) {
                const directDecl = Array.isArray(st) && (st[0] === 'let' || st[0] === 'const')
                const writesPcHere = hasWrite(st, pc)
                walkReads(st, (recv, off, key) => {
                  if (pcWritten || writesPcHere || !directDecl) bad.add(recv)
                  else {
                    let g = groups.get(recv)
                    if (!g) groups.set(recv, g = { offsets: [], keys: [] })
                    if (!g.offsets.includes(off)) { g.offsets.push(off); g.keys.push(key) }
                  }
                })
                if (hasWrite(st, pc)) pcWritten = true
              }
              for (const [recv, g] of groups) {
                const len = staticTypedLen(recv)
                if (bad.has(recv) || g.keys.length < 2 || len == null || len < bound * width) continue
                const guard = { pc, primary: g.keys[0], temp: null }
                for (const key of g.keys) guards.set(key, guard)
              }
            }
          }
        }
      } })
      store.set(body, guards)
    }
    const key = idxKey(arr, i), g = store.get(body).get(key)
    if (!g) return null
    if (!g.temp) g.temp = tempI32('tbg')
    // The iv's CELL may be f64 (a maybe-miss def widened it — `pc = code[t]`
    // where the read can miss). Compare in the cell's own type: f64.ge(NaN, 0)
    // is false, so an undefined-flow iv correctly takes the checked path.
    const sign = ctx.func.locals.get(g.pc) === 'f64'
      ? ['f64.ge', ['local.get', `$${g.pc}`], ['f64.const', 0]]
      : ['i32.ge_s', ['local.get', `$${g.pc}`], ['i32.const', 0]]
    return key === g.primary
      ? ['local.tee', `$${g.temp}`, sign]
      : ['local.get', `$${g.temp}`]
  }

  // Prepared postfix indices have the canonical i32 form `(++i) - 1`.
  // Materialize the old value and advance separately: this preserves JS's
  // reference-before-RHS order while avoiding add→sub cancellation plus two
  // tees at every codec byte access.
  const postIncI32Index = (i) => {
    if (!(Array.isArray(i) && i[0] === '-' && constIntExpr(i[2]) === 1 &&
        Array.isArray(i[1]) && i[1][0] === '++' && typeof i[1][1] === 'string')) return null
    const name = i[1][1], old = emit(name)
    if (old?.type !== 'i32') return null
    const t = tempI32('tpi')
    return {
      pre: [['local.set', `$${t}`, old], emit(['++', name], 'void')],
      value: ['local.get', `$${t}`],
    }
  }

  ctx.core.emit['.typed:[]'] = (arr, i, node = null) => {
    // Under a versioning guard the receiver is present (the guard tested it):
    // one that may be missing reads as its payload's kind.
    const boundsOwner = typeof arr === 'string' ? activeBoundsFrame(ctx, arr, i) : null
    const r = resolveElem(arr, boundsOwner != null)
    if (r == null) return null // open ctor: array.js uses the tagged runtime reader
    const { et, isView, isBigInt } = r
    // idxKey builds a string (JSON.stringify for expression indices) — price
    // it only when an RMW map is actually populated; the maps are empty on
    // every non-fused read, and the per-read concat+hash was a measurable
    // slice of the self-compile warm ratio (the optFlags cost class).
    const key = ctx.types.rmwReads?.size || ctx.types.rmwBounds?.size ? idxKey(arr, i) : null
    const rmwRead = key != null ? ctx.types.rmwReads?.get(key) : undefined
    if (rmwRead && et <= 5) {
      const rd = typed([(et & 1) ? 'f64.convert_i32_u' : 'f64.convert_i32_s',
        ['local.get', `$${rmwRead}`]], 'f64')
      rd.valKind = VAL.NUMBER
      return rd
    }
    const integral = exprType(i, ctx.func.locals) === 'i32' || (typeof i === 'string' && intCertainOf(i)) || intExprRange(i) != null
    const proven = typedIdxProven(arr, i, node) || (integral && key != null && ctx.types.rmwBounds?.has(key))
    const loadOf = (off) => elemLoadIR(r, off)
    // A read that may miss joins its Number to the miss's undefined: there a NaN of
    // any bits is the one NaN (ir/sentinels.js canonicalNumberIR; an integer's
    // conversion carries none). A BigInt's hit is its box, made apart.
    const hitOf = (load) => isBigInt ? load : canonicalNumberIR(typed(load, 'f64'))
    const checked = (rd) => { if (!isBigInt) { rd.checkedNumRead = true; rd.numberArmsCanonical = true } return rd }
    if (!proven) {
      const recvKind = typeof arr === 'string' ? ctx.summary?.at(ctx.func.current).kindOfExpr(arr) : null
      const presentName = recvKind != null && tagOf(recvKind) === K.TYPED && !isNullable(recvKind)
      const len = staticTypedLen(arr), range = exprType(i, ctx.func.locals) === 'i32' ? intExprRange(i) : null
      if (presentName && len != null && range && (range[1] < 0 || range[0] >= len))
        return missingElementRead(isBigInt, emit(arr), emit(i))
      const bundleIn = integral ? typedBundleGuard(arr, i) : null
      // (A $__typed_idx call per site was tried for the size tier and REVERTED:
      // the helper + its __len/__ptr_offset chain cost ~+900 B while these
      // kernels have 1-3 unproven sites — inline wins until many sites share it.)
      // Size tier: IF-form checked read — guard hits load DIRECTLY (no address
      // clamp, no select pair), guard misses yield undefined. ~6 ops/site
      // leaner than the branchless form below, whose only reason is keeping
      // SPEED-tier kernel bodies branch-free for the SIMD lift (off at -Os).
      // Dependent index reads are scalar gathers: a branch avoids the extra
      // address clamp on their serial load chain.
      if ((ctx.transform.optFlags & OPTF.leanCheckedIdx) || ctx.types.indexConsumer) {
        const ti = tempI32('tbi')
        const off = ['i32.add', typedDataAddr(emit(arr), isView),
          ['i32.shl', ['local.get', `$${ti}`], ['i32.const', SHIFT[et]]]]
        // Build the load IR BEFORE the index emission below: `idx(i)` recurses
        // into the emitter (the index may itself be a typed read), and under
        // self-compile the deferred `loadOf` closure re-reading `r` after that
        // nested emit picked up the INNER array's element kind — `t[p[0]]` on a
        // Float64Array loaded with the Uint32Array's opcode (i32.load+convert,
        // value garbage). Eager construction pins the receiver's own kind.
        const loadIR = loadOf(off)
        // Preserve the old zero-metadata path for ordinary reads. Only a read
        // currently serving as another index pays to materialize its miss bit.
        if (!ctx.types.indexConsumer) {
          const innerIdx = idx(i, false, true)
          if (presentName && innerIdx.indexValid?.[0] === 'i32.const' && innerIdx.indexValid[1] === 0)
            return missingElementRead(isBigInt, emit(arr), innerIdx)
          const valid = bundleIn
            ? ['block', ['result', 'i32'], ['local.set', `$${ti}`, innerIdx], bundleIn]
            : innerIdx.indexWide
              ? ['block', ['result', 'i32'], ['local.set', `$${ti}`, innerIdx],
                indexInRange(innerIdx.indexWide, ['local.get', `$${ti}`], leanLen(arr, et, isView))]
              : ['i32.lt_u', ['local.tee', `$${ti}`, innerIdx], leanLen(arr, et, isView)]
          const condition = innerIdx.indexWide && innerIdx.indexValid ? ['i32.and', valid, innerIdx.indexValid] : valid
          const makeRead = value => typed(['if', ['result', 'f64'], condition,
            ['then', value], ['else', undefExpr()]], 'f64')
          const rd = checked(makeRead(hitOf(loadIR)))
          if (isBigInt) deferBigintBox(rd, () => makeRead(boxBigInt(asI64(typed(loadIR, 'f64')))))
          return rd
        }
        const tin = tempI32('tbn'), innerIdx = idx(i, false, true), innerValid = innerIdx.indexValid
        if (presentName && innerValid?.[0] === 'i32.const' && innerValid[1] === 0)
          return missingElementRead(isBigInt, emit(arr), innerIdx)
        const ownValid = bundleIn || indexInRange(innerIdx.indexWide, ['local.get', `$${ti}`], leanLen(arr, et, isView))
        const condition = innerValid ? ['i32.and', innerValid, ownValid] : ownValid
        const makeRead = value => typed(['block', ['result', 'f64'],
          ['local.set', `$${ti}`, innerIdx],
          ['local.set', `$${tin}`, condition],
          ['if', ['result', 'f64'], ['local.get', `$${tin}`], ['then', value], ['else', undefExpr()]],
        ], 'f64')
        const rd = checked(makeRead(hitOf(loadIR)))
        rd.indexValid = ['local.get', `$${tin}`]
        // number|undefined with the undefined confined to a CONST arm — a numeric
        // consumer (toNumF64) folds ToNumber into that arm statically
        if (isBigInt) deferBigintBox(rd, () => makeRead(boxBigInt(asI64(typed(loadIR, 'f64')))))
        return rd
      }
      // BRANCHLESS checked read: `select(load(in ? idx : 0), undefined, in)`. The
      // address clamp makes the load unconditionally safe (index 0 of the data
      // region is mapped arena even for a 0-length array — the loaded value is
      // select-discarded), and the branch-free shape keeps checked reads inside
      // straight-line kernel bodies the SIMD recognizers can still lift.
      // len inlines to one header load for a RESOLVED elem type (no call — the
      // SIMD recognizers require call-free kernel bodies): owned byteLen at
      // base-8, view byteLen at descriptor[0]; elemCount = byteLen >> shift.
      // A length the binding fixes (staticTypedLen) is its constant, as in leanLen.
      const ti = tempI32('tbi'), tin = tempI32('tbn')
      const staticLen = staticTypedLen(arr)
      const lenIR = staticLen != null ? ['i32.const', staticLen] : ['i32.shr_u',
        byteLenIR(emit(arr), isView), ['i32.const', SHIFT[et]]]
      const off = ['i32.add', typedDataAddr(emit(arr), isView),
        ['i32.shl', ['select', ['local.get', `$${ti}`], ['i32.const', 0], ['local.get', `$${tin}`]],
          ['i32.const', SHIFT[et]]]]
      // Eager load-IR: see the leanCheckedIdx comment above — the nested
      // `idx(i)` emit below must not run before the receiver's load op is built.
      const loadIR = loadOf(off)
      // The index emission (emitIndex) demanded the inner read's miss bit for
      // the nested-read shape; an absent inner index is no element here either.
      const innerIdx = idx(i, false, true)
      const innerValid = innerIdx.indexValid ?? null
      if (presentName && innerValid?.[0] === 'i32.const' && innerValid[1] === 0)
        return missingElementRead(isBigInt, emit(arr), innerIdx)
      const ownValid = bundleIn || indexInRange(innerIdx.indexWide, ['local.get', `$${ti}`], lenIR)
      const setup = [
        ['local.set', `$${ti}`, innerIdx],
        ['local.set', `$${tin}`, innerValid ? ['i32.and', innerValid, ownValid] : ownValid],
      ]
      const rd = checked(typed(['block', ['result', 'f64'], ...setup,
        ['select', hitOf(loadIR), undefExpr(), ['local.get', `$${tin}`]]], 'f64'))
      if (ctx.types.indexConsumer) rd.indexValid = ['local.get', `$${tin}`]
      if (isBigInt) deferBigintBox(rd, () => typed(['block', ['result', 'f64'], ...setup,
        ['if', ['result', 'f64'], ['local.get', `$${tin}`],
          ['then', boxBigInt(asI64(typed(loadIR, 'f64')))], ['else', undefExpr()]]], 'f64'))
      return rd
    }
    const objIR = emit(arr), post = postIncI32Index(i)
    // A proven range still reads undefined for a key that names no element
    // (emitIndex's bit): a nested read's miss, a fraction, NaN. The fourth
    // argument combines this occurrence's extent proof with whole-key proof.
    let vi = post?.value ?? idx(i, typedIdxWhole(arr, i, node), false, true), indexPre = null, indexValid = vi.indexValid ?? null
    if (!post && indexValid) {
      const ti = tempI32('tbi')
      indexPre = ['local.set', `$${ti}`, vi]
      vi = ['local.get', `$${ti}`]
    }
    const off = ['i32.add', typedDataAddr(objIR, isView), ['i32.shl', vi, ['i32.const', SHIFT[et]]]]
    const loadIR = loadOf(off)
    // This guard proves the cell throughout its owning loop body. Motion may
    // leave an inner loop, but must stop inside this exact emitted owner.
    // (the loads optimize/licm.js moves: a word's, a float's)
    if (et >= 4 && !isBigInt && !indexValid && boundsOwner) {
      ctx.func.boundsMotion = boundsOwner.boundsMotion = true
      const load = et === 7 ? loadIR : loadIR[1]
      load.boundsOwner = boundsOwner.loop
    }
    // A post-increment read of an integer element keeps the convert outermost
    // (`convert(block (result i32) pre… load)`), so an integer store or `|0`
    // consumer peels it back to the raw i32 exactly as for a plain read.
    const intElem = et <= 5 && !isBigInt && !r.isF16
    const value = post ? (intElem
        ? [(et & 1) ? 'f64.convert_i32_u' : 'f64.convert_i32_s', ['block', ['result', 'i32'], ...post.pre, elem(LOAD[et], off)]]
        : ['block', ['result', 'f64'], ...post.pre, loadIR])
      : indexPre ? ['block', ['result', 'f64'], indexPre,
          ['if', ['result', 'f64'], indexValid, ['then', hitOf(loadIR)], ['else', undefExpr()]]]
      : loadIR
    if (isBigInt) {
      const rd = typed(value, 'f64')
      if (indexPre) deferBigintBox(rd, () => typed(['block', ['result', 'f64'], indexPre,
        ['if', ['result', 'f64'], indexValid,
          ['then', boxBigInt(asI64(typed(loadIR, 'f64')))], ['else', undefExpr()]]], 'f64'))
      return indexPre ? rd : rawBigInt(rd)
    }
    // Non-bigint typed elements are plain NUMBERS — tag the load so numeric-arm
    // predicates (isNumArm: `+` dispatch numSide, ?:/?? canon) skip box guards.
    // A proven read is also present: the binding it initializes holds a Number.
    const t = typed(value, 'f64')
    if (indexValid) checked(t)
    else { t.valKind = VAL.NUMBER; t.presentNumRead = true }
    return t
  }

  // Relative index read, with element-width dispatch and a checked BigInt arm.
  ctx.core.emit['.typed:at'] = (arr, ...args) => {
    const r = resolveElem(arr)
    const receiver = asF64(emit(arr)), positions = positionArgs(args)
    const t = tempI32('tai'), len = tempI32('tal')
    const oob = ['i32.or', ['i32.lt_s', ['local.get', `$${t}`], ['i32.const', 0]],
      ['i32.ge_s', ['local.get', `$${t}`], ['local.get', `$${len}`]]]
    const relIdxSetup = [
      ['local.set', `$${t}`, positions.index(0)],
      ['if', ['i32.lt_s', ['local.get', `$${t}`], ['i32.const', 0]],
        ['then', ['local.set', `$${t}`, ['i32.add', ['local.get', `$${t}`], ['local.get', `$${len}`]]]]],
    ]
    if (r) {
      const { et, isView } = r
      const av = temp('taa'), va = typed(['local.get', `$${av}`], 'f64')
      const ptr = tempI32('tap')
      const off = ['i32.add', ['local.get', `$${ptr}`], ['i32.shl', ['local.get', `$${t}`], ['i32.const', SHIFT[et]]]]
      const loadIR = elemLoadIR(r, off)
      const setup = [
        ['local.set', `$${av}`, receiver],
        ...positions.setup,
        ['local.set', `$${ptr}`, typedDataAddr(va, isView)],
        ['local.set', `$${len}`, ['call', '$__len', ['i64.reinterpret_f64', asF64(va)]]],
        ...relIdxSetup,
      ]
      // (the element beside undefined: its NaN the one NaN, as an index read's)
      const rd = typed(['block', ['result', 'f64'], ...setup,
        ['if', ['result', 'f64'], oob, ['then', undefExpr()], ['else', r.isBigInt ? loadIR : canonicalNumberIR(typed(loadIR, 'f64'))]]], 'f64')
      // Keep the proven-present hot path raw. A tagged consumer can invoke the
      // branch-aware recipe, which boxes only the successful BigInt arm.
      if (r.isBigInt) deferBigintBox(rd, () => typed(['block', ['result', 'f64'], ...setup,
        ['if', ['result', 'f64'], oob, ['then', undefExpr()],
          ['else', boxBigInt(asI64(typed(loadIR, 'f64')))]]], 'f64'))
      return rd
    }
    // Element kind not provable statically (opaque flow) — same runtime aux-tag
    // dispatch as typedLoop's dynamic fallback, correct for any concrete kind
    // including BigInt. The source may name no ctor at all (host-provided
    // receiver), so emission itself must retain the full width/f16 helper.
    setLinkDemand('typedarray')
    setLinkDemand('typedRuntime')
    const runtimeRead = representationProgramHasBigint(ctx) ? '__typed_idx_tagged' : '__typed_idx'
    inc(runtimeRead, '__len')
    const av = temp('taa')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${av}`, receiver],
      ...positions.setup,
      ['local.set', `$${len}`, ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${av}`]]]],
      ...relIdxSetup,
      ['if', ['result', 'f64'], oob, ['then', undefExpr()],
        ['else', ['call', `$${runtimeRead}`, ['i64.reinterpret_f64', ['local.get', `$${av}`]], ['local.get', `$${t}`]]]]], 'f64')
  }

  ctx.core.emit['.typed:at'].argc = 2

  // A store value that can evaluate INSIDE the bounds guard when the assignment
  // is a statement (void): pure reads/arithmetic — including a checked-read
  // if-form and compiler-owned tees (the ${'$'}+T temp namespace; their writes are
  // site-private) — but never calls or writes to user-visible names. Spec-wise
  // the RHS evaluates regardless of bounds; for a PURE value that is
  // unobservable, and dropping the temp+set per site is the -Os win on codec
  // kernels (out[op+k] = pure-int-expr).
  const PURE_STORE_OP = /^(i32|i64|f32|f64)\.(load(8_[su]|16_[su]|32_[su])?|const|add|sub|mul|div(_[su])?|and|or|xor|shl|shr_[su]|rotl|rotr|eqz|eq|ne|[lg][te](_[su])?|clz|ctz|popcnt|convert_i(32|64)_[su]|promote_f32|demote_f64|reinterpret_(i32|i64|f32|f64)|trunc_sat_f(32|64)_[su]|wrap_i64|extend(8|16|32)?_(s|i32_[su])|neg|abs|min|max|sqrt|ceil|floor|trunc|nearest|copysign)$/
  const pureStorable = (n) => {
    if (!Array.isArray(n)) return true
    const op = n[0]
    if (op === 'local.get' || op === 'global.get') return typeof n[1] === 'string'
    if (op === 'local.tee' || op === 'local.set') return typeof n[1] === 'string' && n[1].startsWith('$' + T) && pureStorable(n[2])
    if (op === 'select' || op === 'if' || op === 'block' || op === 'then' || op === 'else' || op === 'result')
      return n.slice(1).every(pureStorable)
    if (PURE_STORE_OP.test(op)) return n.slice(1).every(pureStorable)
    return false
  }
  // A float slot holds any NaN, and a read folds it to the one NaN where it joins another
  // kind (`hitOf`; kind/payload.js: raw ingress to every reader). So a value a float store
  // alone takes goes in without its canonical-NaN step, a compare and a select on every
  // store of a clip or a root: the step of a minimum, a maximum, a root or a negation
  // (uncanonIR) and the step of a read handed on (canonicalNumberIR).
  const rawFloat = (v) => { const n = numberOfCanonIR(v); return n ? typed(n, 'f64') : uncanonIR(v) }

  // Type-aware TypedArray write: arr[i] = val. Same proof gate as the read: proven
  // indexes keep the direct unchecked store byte-identical; unproven ones evaluate
  // the RHS (its effects and the assignment's value are unconditional per spec),
  // then store only when `i u< len` — JS silently IGNORES out-of-bounds typed
  // writes, where the unchecked store corrupted adjacent heap (Root F).
  ctx.core.emit['.typed:[]='] = (arr, i, val, void_ = false, node = null) => {
    // The store rejects a missing receiver below (`nullable`), so the payload's
    // kind serves. A BigInt element keeps the runtime writer: the value an
    // assignment yields is boxed there.
    const known = resolveElem(arr), payload = known ? null : resolveElem(arr, true)
    const r = known ?? (payload?.isBigInt ? null : payload)
    if (r == null) return null
    const { et, isView, isBigInt } = r
    const proven = typedIdxProven(arr, i, node)
    const nullable = !known || receiverMayMiss(ctx.summary?.at(ctx.func.current).kindOfExpr(arr)) &&
      !(typeof arr === 'string' && (repOf(arr)?.ptrKind != null || ctx.func.refinements?.get(arr)?.val != null || activeBoundsAssumption(ctx, arr, i)))
    const nestedIndex = Array.isArray(i) && i[0] === '[]'
    const pre = []
    const post = postIncI32Index(i)
    let vi, indexEffects = false
    if (!proven) inc('__len')
    if (post) { pre.push(...post.pre); vi = post.value }
    else if (proven) {
      // A proven range still needs the key to name an element (emitIndex):
      // the store runs behind the key's own bit, read after the index. Only
      // the extent and whole-key proofs together admit low-word addressing.
      vi = idx(i, typedIdxWhole(arr, i, node), false, true)
      if (vi.indexValid) {
        const ti = tempI32('tbi'), valid = vi.indexValid
        pre.push(['local.set', `$${ti}`, vi])
        vi = ['local.get', `$${ti}`]
        vi.indexValid = valid
      }
    }
    else {
      const ti = tempI32('tbi'), emittedIdx = idx(i, false, true)
      indexEffects = !pureStorable(emittedIdx)
      pre.push(['local.set', `$${ti}`, emittedIdx])
      vi = ['local.get', `$${ti}`]
      if ((nestedIndex || emittedIdx.indexWide) && emittedIdx.indexValid) vi.indexValid = emittedIdx.indexValid
      if (emittedIdx.indexWide) vi.indexWide = emittedIdx.indexWide
    }
    // Wrap a store statement in the bounds guard on the unproven path. The value
    // temp is set OUTSIDE the guard (spec: RHS evaluates regardless).
    const inheritedValid = vi.indexValid, wideIndex = vi.indexWide
    let savedLength
    const guard = (store) => {
      if (proven && !inheritedValid) return store
      const inRange = proven ? inheritedValid : indexInRange(wideIndex, vi, savedLength ?? leanLen(arr, et, isView))
      const condition = inheritedValid && !proven ? ['i32.and', inheritedValid, inRange] : inRange
      return ['if', condition, ['then', store]]
    }
    let objIR = emit(arr)
    // Checked typed-array read/modify/write fusion. A statement such as
    // `a[i] = (a[i] + x) | 0` used to emit TWO guards (one for the RHS read,
    // one for the store), two length loads, and duplicate address arithmetic.
    // With a stable bare receiver/index and a side-effect-free i32 RHS, JS's
    // OOB behavior is equivalent to skipping the whole operation: the read's
    // undefined is consumed only by pure arithmetic and the write is ignored.
    // Emit one guard around a direct read + store. The temporary proof is
    // lexical to RHS emission; no other site or later statement inherits it.
    const sameIdx = (n) => Array.isArray(n) && n[0] === '[]' && n[1] === arr && idxKey(arr, n[2]) === idxKey(arr, i)
    // every-predicate (walk-count design's typedarray follow-up, .work/archive/pipeline-minimality.md
    // batch-2 item (b)): a call node stops the generic fold short — it recurses ONLY its first
    // argument (an imul's second operand and any callee besides math.imul/Math.imul are never safe
    // to fuse into the guard's own read, so neither is checked) — expressed as a `boundary` so
    // `every`'s own child loop doesn't also re-walk them.
    const isImulCallee = (callee) => callee === 'math.imul' ||
      (Array.isArray(callee) && callee[0] === '.' && callee[1] === 'Math' && callee[2] === 'imul')
    const safeRmwAst = (n) => every(n, (x) => {
      if (sameIdx(x)) return true
      const op = x[0]
      if (op === '()' && x.length > 2) return isImulCallee(x[1]) && safeRmwAst(x[2])
      return !(op === '[]' || op === '.' || op === 'new' || op === '=>' ||
        op === '++' || op === '--' || ASSIGN_OPS.has(op))
    }, { boundary: (x) => sameIdx(x) || (x[0] === '()' && x.length > 2) })
    const hasSameRead = (n) => some(n, sameIdx, REFS_THROUGH_ARROWS)
    // An update's step (`h[k]++`, `h[k] += d`, `h[k] -= d`) is one too: the store
    // truncates the sum to its element's word, and two words' sum is exact in a
    // Number, so the word is the i32 sum's (i32Narrowed below has the last say).
    const i32Rhs = sameIdx(val) || (Array.isArray(val) &&
      (val[0] === '&' || val[0] === '|' || val[0] === '^' || val[0] === '<<' || val[0] === '>>' || val[0] === '>>>' ||
       val[0] === '+1' || val[0] === '-1' || val[0] === '+' || val[0] === '-' ||
       (val[0] === '()' && val.length > 2 && (val[1] === 'math.imul' ||
         (Array.isArray(val[1]) && val[1][0] === '.' && val[1][1] === 'Math' && val[1][2] === 'imul')))))
    // A key with no effect is taken once, into the index the store tests (`h[(x[i] * 32) | 0]++`):
    // the right side writes nothing (safeRmwAst), so the read names the element the store does.
    const rmwKey = typeof arr === 'string' && (typeof i === 'string' || Array.isArray(i) && !post && !indexEffects) ? idxKey(arr, i) : null
    let rmwCandidate = !nullable && !proven && void_ && et <= 5 && !r.isClamped && rmwKey != null &&
      i32Rhs && hasSameRead(val) && safeRmwAst(val)
    // A BigInt by the summary, or by the emitter's own typing: an update's
    // staged sum (`ref[k] + 1n`) names temps the summary never saw.
    const bigintValue = isBigInt && (valTypeOf(val) === VAL.BIGINT ||
      tagsOf(ctx.summary?.at(ctx.func.current).kindOfExpr(val) ?? 0) === bitOf(K.BIGINT))
    let valIR, rmwAddr = null, rmwValue = null
    if (rmwCandidate) {
      rmwAddr = tempI32('tra')
      rmwValue = tempI32('trv')
      const forced = (ctx.types.rmwBounds ??= new Set())
      const reads = (ctx.types.rmwReads ??= new Map())
      forced.add(rmwKey)
      reads.set(rmwKey, rmwValue)
      try { valIR = emit(val) } finally { forced.delete(rmwKey); reads.delete(rmwKey) }
      // The emitted RHS can still need a coercion call. A rejected candidate
      // must restore checked reads instead of using its unloaded RMW scratch.
      const word = i32Narrowed(valIR)
      if (!word || !pureStorable(word)) { rmwCandidate = false; valIR = emit(val) }
    } else valIR = isBigInt && !bigintValue ? storedValue(val) : emit(val)
    // PutValue reads the key before the value. A key that reads what the value's
    // effects may store to (a global or an element a call changes, a local the
    // value assigns) is taken first: `OUT[ at ] = step()` stores where `at` was.
    if (some(vi, read => read[0] === 'local.get' && some(valIR, w => (w[0] === 'local.set' || w[0] === 'local.tee') && w[1] === read[1]) ||
        (read[0] === 'global.get' || typeof read[0] === 'string' && read[0].includes('.load')) &&
          some(valIR, w => typeof w[0] === 'string' && (w[0].startsWith('call') || w[0] === 'global.set' || w[0].includes('.store'))))) {
      const key = tempI32('tkey'), valid = vi.indexValid
      pre.push(['local.set', `$${key}`, vi])
      vi = ['local.get', `$${key}`]
      if (valid) vi.indexValid = valid
    }
    // PutValue uses the receiver evaluated before the index and RHS. Calls or
    // assignments in the RHS may replace its binding, but not that reference.
    if (nullable || !isConst(arr) && (indexEffects || !pureStorable(vi) || !pureStorable(valIR))) {
      const effects = ['block', ...pre, vi, valIR]
      const stableValue = !nullable && isPureIR(objIR) && !some(objIR, read =>
        read[0] === 'local.get' && some(effects, write =>
          (write[0] === 'local.set' || write[0] === 'local.tee') && write[1] === read[1]) ||
        read[0] === 'global.get' && some(effects, write =>
          write[0] === 'global.set' && write[1] === read[1] || write[0].startsWith('call')))
      if (!stableValue) {
        const receiver = temp('tref')
        pre.unshift(['local.set', `$${receiver}`, asF64(objIR)])
        objIR = typed(['local.get', `$${receiver}`], 'f64')
        savedLength = ['i32.shr_u', byteLenIR(objIR, isView), ['i32.const', SHIFT[et]]]
      }
    }
    if (nullable) {
      // PutValue rejects the captured receiver after key/RHS evaluation, but
      // before element coercion or even a length-header load. Keep the direct
      // store paths below; the RHS temp still carries its original value.
      // A void integer store keeps the word its value narrows to (i32Narrowed,
      // as the store below): converting a number the check could precede is no
      // effect, and the temp would hide the value's shape from the narrowing.
      // A clamped store keeps a word alone (an i32, an element's read: the clamp
      // rounds a fraction the ring would drop); a constant needs no temp.
      const word = void_ && !isBigInt && !r.isF16 ? (r.isClamped ? i32Word(valIR) : et <= 5 ? i32Narrowed(valIR) : null) : null
      const constant = Array.isArray(valIR) && valIR[0] === 'f64.const' && typeof valIR[1] === 'number'
      const key = tempI32('tkey'), value = constant ? null : word ? tempI32('tval') : temp('tval')
      pre.push(['local.set', `$${key}`, vi], ...(constant ? [] : [['local.set', `$${value}`, word ?? asF64(valIR)]]),
        ['if', isNullish(objIR), ['then', ['drop', throwTypeErrorIR()]]])
      vi = ['local.get', `$${key}`]
      if (!constant) valIR = typed(['local.get', `$${value}`], word ? 'i32' : 'f64')
    }
    const off = ['i32.add', typedDataAddr(objIR, isView), ['i32.shl', vi, ['i32.const', SHIFT[et]]]]
    // The stored value's number (ToNumber, a valueOf's among them) for every
    // element kind, taken before the index is tested as a store takes it; the
    // assignment's own value is the value before it. Null where the value is
    // a number already.
    const numberOf = (reread) => toNumF64(val, valIR) === valIR ? null : ctx.core.stdlib['__to_num'] ? toNumF64(val, reread) : coerceNullishToNum(reread)
    if (r.isF16 || r.isClamped) {
      const word = void_ && r.isClamped ? i32Word(valIR) : null
      if (word) {
        const v32 = tempI32('tw')
        return typed(['block', ...pre, ['local.set', `$${v32}`, word], guard(elemStoreIR(r, off, typed(['local.get', `$${v32}`], 'i32')))], 'void')
      }
      if (void_ && Array.isArray(valIR) && valIR[0] === 'f64.const' && typeof valIR[1] === 'number')
        return typed(['block', ...pre, guard(elemStoreIR(r, off, valIR))], 'void')
      // conversion is not a truncation — always through the kernel (RTNE /
      // ToUint8Clamp); the i32Backed shortcut below would store raw low bits
      const vt = temp('tw'), nt = temp('twn'), number = numberOf(typed(['local.get', `$${vt}`], 'f64'))
      const conv = elemStoreIR(r, off, ['local.get', `$${number ? nt : vt}`])
      const take = [['local.set', `$${vt}`, asF64(valIR)], ...(number ? [['local.set', `$${nt}`, asF64(number)]] : [])]
      return typed(void_ ? ['block', ...pre, ...take, guard(conv)]
        : ['block', ['result', 'f64'], ...pre, ...take, guard(conv), ['local.get', `$${vt}`]], void_ ? 'void' : 'f64')
    }
    if (isBigInt) {
      // Only a proved BigInt owns raw i64 bits. Every other value uses the
      // same ToBigInt conversion as fill/with, before the bounds guard; the
      // assignment still yields its original, once-evaluated RHS.
      if (!bigintValue) {
        ctx.module.include('number')
        ctx.runtime.throws = true
        inc('__to_bigint_strict')
        const vt = temp('tw'), bits = temp('twb')
        const get = ['local.get', `$${vt}`]
        const take = [
          ['local.set', `$${vt}`, asF64(valIR)],
          ['local.set', `$${bits}`, ['call', '$__to_bigint_strict', ['i64.reinterpret_f64', get]]],
          guard(elem('i64.store', off, ['i64.reinterpret_f64', ['local.get', `$${bits}`]])),
        ]
        return typed(void_ ? ['block', ...pre, ...take]
          : ['block', ['result', 'f64'], ...pre, ...take, get], void_ ? 'void' : 'f64')
      }
      if (void_ && (ctx.transform.optFlags & OPTF.leanCheckedIdx) && pureStorable(valIR)) return typed(['block', ...pre,
        guard(elem('i64.store', off, readI64(val, asF64(valIR))))], 'void')
      const vt = temp('tw')
      return typed(void_ ? ['block', ...pre,
        ['local.set', `$${vt}`, asF64(valIR)],
        guard(elem('i64.store', off, readI64(val, typed(['local.get', `$${vt}`], 'f64'))))]
        : ['block', ['result', 'f64'], ...pre,
        ['local.set', `$${vt}`, asF64(valIR)],
        guard(elem('i64.store', off, readI64(val, typed(['local.get', `$${vt}`], 'f64')))),
        ['local.get', `$${vt}`]], void_ ? 'void' : 'f64')
    }
    if (et === 7) { // Float64Array
      // ToNumber on the STORED value (spec: TypedArray stores coerce). Via
      // toNumF64, so a provably-numeric RHS keeps the raw store byte-identical
      // and a checked-read RHS folds its sentinel arm statically — raw sentinel
      // BITS in an f64 slot read back as `undefined` at the boundary where JS
      // stores (and reads back) NaN. The assignment's own VALUE (non-void
      // result) is the RHS pre-coercion per spec, so that path coerces a COPY
      // without replacing the original RHS. Effectful conversion must precede
      // the bounds check even when that check drops the store.
      const stored = toNumF64(val, valIR)
      if (void_) {
        const raw = rawFloat(stored)
        if ((ctx.transform.optFlags & OPTF.leanCheckedIdx) && pureStorable(raw)) return typed(['block', ...pre,
          guard(elem('f64.store', off, asF64(raw)))], 'void')
        const vt = temp('tw')
        return typed(['block', ...pre,
          ['local.set', `$${vt}`, asF64(raw)],
          guard(elem('f64.store', off, ['local.get', `$${vt}`]))], 'void')
      }
      const vt = temp('tw')
      const reread = typed(['local.get', `$${vt}`], 'f64')
      const storeV = stored === valIR ? reread
        : ctx.core.stdlib['__to_num'] ? toNumF64(val, reread)
        : coerceNullishToNum(reread)
      const nt = pureStorable(storeV) ? null : temp('twn')
      return typed(['block', ['result', 'f64'], ...pre,
        ['local.set', `$${vt}`, asF64(valIR)],
        ...(nt ? [['local.set', `$${nt}`, asF64(storeV)]] : []),
        guard(elem('f64.store', off, nt ? ['local.get', `$${nt}`] : asF64(storeV))),
        ['local.get', `$${vt}`]], 'f64')
    }
    if (et === 6) { // Float32Array
      // The stored value's number, as for a Float64Array: the payload of a
      // missing element survives the demotion and the promotion of a read, so
      // the raw value would read back undefined where JS reads NaN.
      const stored = toNumF64(val, valIR)
      if (void_) {
        const raw = rawFloat(stored)
        if ((ctx.transform.optFlags & OPTF.leanCheckedIdx) && pureStorable(raw)) return typed(['block', ...pre,
          guard(elem('f32.store', off, ['f32.demote_f64', asF64(raw)]))], 'void')
        const vt = temp('tw')
        return typed(['block', ...pre,
          ['local.set', `$${vt}`, asF64(raw)],
          guard(elem('f32.store', off, ['f32.demote_f64', ['local.get', `$${vt}`]]))], 'void')
      }
      const vt = temp('tw')
      const reread = typed(['local.get', `$${vt}`], 'f64')
      const storeV = stored === valIR ? reread
        : ctx.core.stdlib['__to_num'] ? toNumF64(val, reread)
        : coerceNullishToNum(reread)
      const nt = pureStorable(storeV) ? null : temp('twn')
      return typed(['block', ['result', 'f64'], ...pre,
        ['local.set', `$${vt}`, asF64(valIR)],
        ...(nt ? [['local.set', `$${nt}`, asF64(storeV)]] : []),
        guard(elem('f32.store', off, ['f32.demote_f64', nt ? ['local.get', `$${nt}`] : asF64(storeV)])),
        ['local.get', `$${vt}`]], 'f64')
    }
    // Integer store: a value the integer ring holds stores its low bits, with no
    // f64 detour (a sign branch, an i64 trunc and a wrap on every write) and no
    // ToInt32 call: an i32 (bitwise ops, `|0`, a known-i32 var), an integer
    // element read whose convert peels back to its load (`dst[i] = src[j]`,
    // `out[i] = table[in[j]]`: base64, qoi, wav, blur), a checked read of one
    // (the hit arm its raw load, the undefined miss ToInt32's 0: the codec
    // byte-transform class, `px[i] = lut[ink[i]]`), an exact-int tree, a bounded
    // f64 tree. i32Narrowed is the narrowing toInt32 itself starts with; here it
    // sees the value before a temp would hide it. `store8/16` mask the low bits.
    // An observed assignment keeps the original value and signedness through
    // the shared conversion path below, including objects and missing reads.
    const vi32 = void_ ? i32Narrowed(valIR) : null
    if (vi32) {
      if (rmwCandidate && pureStorable(vi32))
        return typed(['block', ...pre, guard(['block',
          ['local.set', `$${rmwAddr}`, off],
          ['local.set', `$${rmwValue}`, elem(LOAD[et], ['local.get', `$${rmwAddr}`])],
          elem(STORE[et], ['local.get', `$${rmwAddr}`], vi32)])], 'void')
      // lean (-Os) widens "cheap" to any pure value (inline into the guard, no
      // temp); SPEED tiers keep the narrow form — the temp'd store is the shape
      // the SIMD widening/in-place recognizers pattern-match (battery-caught).
      const cheap = (ctx.transform.optFlags & OPTF.leanCheckedIdx) ? pureStorable(vi32)
        : Array.isArray(vi32) &&
          ((vi32[0] === 'local.get' && typeof vi32[1] === 'string') ||
           (vi32[0] === 'i32.const' && (typeof vi32[1] === 'number' || typeof vi32[1] === 'string')))
      if (cheap && proven) return typed(pre.length
        ? ['block', ...pre, elem(STORE[et], off, vi32)]
        : elem(STORE[et], off, vi32), 'void')
      if (cheap) return typed(['block', ...pre, guard(elem(STORE[et], off, vi32))], 'void')
      const v32 = tempI32('tw')
      return typed(['block', ...pre,
        ['local.set', `$${v32}`, vi32],
        guard(elem(STORE[et], off, ['local.get', `$${v32}`]))], 'void')
    }
    // The conversion reads the value's temp, which knows no range; the value
    // itself may (an integer element's difference, a miss arm's NaN): within
    // ±2^63 the inline wrap is exact ToInt32 (ir/numeric.js toInt32).
    const vt = temp('tw'), get = ['local.get', `$${vt}`], range = f64Range(asF64(valIR), null, true)
    if (range) get.range = range
    const number = numberOf(typed(['local.get', `$${vt}`], 'f64')), nt = number ? temp('twn') : null
    const i32val = toInt32(number ? ['local.get', `$${nt}`] : get)
    const take = [['local.set', `$${vt}`, asF64(valIR)], ...(number ? [['local.set', `$${nt}`, asF64(number)]] : [])]
    return typed(void_ ? ['block', ...pre, ...take, guard(elem(STORE[et], off, i32val))]
      : ['block', ['result', 'f64'], ...pre, ...take, guard(elem(STORE[et], off, i32val)), ['local.get', `$${vt}`]], void_ ? 'void' : 'f64')
  }

  // An Array's slot as the Number ToNumber makes of it, by the kind of the array's elements (`listElemOf`): a Number as it is, a
  // nullish or boolean atom converted in place, anything else by the conversion of a box.
  const arraySlotNumber = (src, slot, el = ctx.summary.at(ctx.func.current).listElemOf(src)) => {
    if (el === NUMBER) return slot
    const v = temp('tfv')
    if (!mayBox(el) && !ctx.core.includes.has('__to_num')) return ['block', ['result', 'f64'], ['local.set', `$${v}`, slot], coerceAtomsToNum(typed(['local.get', `$${v}`], 'f64'))]
    return ['if', ['result', 'f64'], ['f64.eq', ['local.tee', `$${v}`, slot], ['local.get', `$${v}`]],
      ['then', ['local.get', `$${v}`]], ['else', ['call', elemToNum(el), ['i64.reinterpret_f64', ['local.get', `$${v}`]]]]]
  }

  // TypedArray.prototype.set(source, offset = 0). A typed source of the same byte
  // layout (sameBytes) is one memory.copy, which moves as memmove and so serves
  // a source view of the receiver itself. A typed source of another kind
  // converts element by element through inline loads and stores; a plain-array
  // source reads through __typed_idx. When the receiver's or the source's kind
  // is not static (a channel array's element; sibling-scope decls poisoning the
  // typedElem, as v128const's hoisted `num===16 ? Uint8Array : Uint32Array`
  // beside a plain `new Uint8Array(16)`), or the source is no array (`__list_of`),
  // or one of them holds BigInts and the other's elements convert, the aux bytes
  // decide at runtime in __typed_set_rt. Every path throws the TypeError of a
  // source that is null or undefined and the RangeError of a negative offset or a
  // source past the receiver's end (23.2.3.26).
  ctx.core.emit['.typed:set'] = (arr, src, offset, ...ignored) => {
    ctx.runtime.throws = true
    const r = resolveElem(arr), s = src === undefined ? null : resolveElem(src)
    const srcKind = src === undefined ? null : typeof src === 'string' ? lookupValType(src) : valTypeOf(src)
    const view = ctx.summary.at(ctx.func.current)
    const arrT = temp('tsa'), srcT = temp('tss'), off = tempI32('tso')
    const arrIR = typed(['local.get', `$${arrT}`], 'f64'), srcIR = typed(['local.get', `$${srcT}`], 'f64')
    const arrPtr = ['i64.reinterpret_f64', arrIR], srcPtr = ['i64.reinterpret_f64', srcIR]
    const receiver = asF64(emit(arr)), source = src === undefined ? undefExpr() : asF64(emit(src))
    const positions = positionArgs([offset]), effects = ignoredArguments(ignored)
    const setup = [
      ['local.set', `$${arrT}`, receiver],
      ['local.set', `$${srcT}`, source],
      ...positions.setup, ...effects,
      // ToIntegerOrInfinity offset follows evaluation of both arguments.
      ['local.set', `$${off}`, positions.index(0)]]
    if (!r || (!s && srcKind !== VAL.ARRAY) || (r.isBigInt || s?.isBigInt) && !(s && sameBytes(r, s))) {
      const el = src === undefined ? NUMBER : view.listElemOf(src)
      if (mayBox(el)) elemToNum(el)
      listOf(src === undefined ? NULLISH : view.kindOfExpr(src), srcPtr)
      inc('__typed_set_rt')
      return typed(['block', ['result', 'f64'], ...setup,
        ['call', '$__typed_set_rt', arrPtr, srcPtr, ['local.get', `$${off}`]],
        undefExpr()], 'f64')
    }
    inc('__len')
    const n = tempI32('tsn'), dst = tempI32('tsd'), i = tempI32('tsi')
    const shift = SHIFT[r.et]
    const guard = [
      // (a negative offset throws ahead of it)
      ...(view.mayBeNullishExpr(src) ? [['if', ['i32.and', isNullish(srcIR), ['i32.ge_s', ['local.get', `$${off}`], ['i32.const', 0]]], ['then', ['drop', throwTypeErrorIR()]]]] : []),
      ['local.set', `$${n}`, ['call', '$__len', srcPtr]],
      ['if', ['i32.or', ['i32.lt_s', ['local.get', `$${off}`], ['i32.const', 0]],
          ['i32.gt_u', ['i32.add', ['local.get', `$${off}`], ['local.get', `$${n}`]], ['call', '$__len', arrPtr]]],
        ['then', ...throwCodeIR(ERR.TYPED_SET_OFFSET)]],
      ['local.set', `$${dst}`, ['i32.add', typedDataAddr(arrIR, r.isView), ['i32.shl', ['local.get', `$${off}`], ['i32.const', shift]]]]]
    if (s && sameBytes(r, s))
      return typed(['block', ['result', 'f64'], ...setup, ...guard,
        ['memory.copy', ['local.get', `$${dst}`], typedDataAddr(srcIR, s.isView), ['i32.shl', ['local.get', `$${n}`], ['i32.const', shift]]],
        undefExpr()], 'f64')
    const at = (base, k) => ['i32.add', ['local.get', `$${base}`], ['i32.shl', ['local.get', `$${i}`], ['i32.const', k]]]
    let val, srcBase = []
    if (s) {
      const sp = tempI32('tsp')
      srcBase = [['local.set', `$${sp}`, typedDataAddr(srcIR, s.isView)]]
      val = typed(elemLoadIR(s, at(sp, SHIFT[s.et])), 'f64')
    } else {
      inc('__typed_idx')
      // (an Array's element stores as its Number: `t.set([true, '3'])` is 1, 3)
      val = typed(arraySlotNumber(src, ['call', '$__typed_idx', srcPtr, ['local.get', `$${i}`]]), 'f64')
    }
    return typed(['block', ['result', 'f64'], ...setup, ...guard, ...srcBase,
      ...walk(i, ['local.get', `$${n}`], [elemStoreIR(r, at(dst, shift), val)]),
      undefExpr()], 'f64')
  }

  // .map: the walk of the receiver's own kind, each value stored as `out[i] = v` stores it: the loop a source
  // loop makes, for whatever reads one (the vectorizer among them). A BigInt element kind takes the run-time
  // walk below, whose tagged store is right for its species.
  ctx.core.emit['.typed:map'] = (arr, fn, thisArg) => {
    const r = resolveElem(arr)
    if (r && !r.isBigInt) {
      const callback = typedCallback(arr, fn, temp('tmc'), thisArg), shift = ['i32.const', SHIFT[r.et]]
      let dst
      const loop = typedLoop(arr, (load, i, len, _ptr, _exit, receiver, argOf) => {
        // (every element is written before the view is anyone's to read: no zero fill)
        dst ??= allocPtr({ type: PTR.TYPED, aux: typedAux(r.name), len: ['i32.shl', ['local.get', `$${len}`], shift], stride: 1, tag: 'tmo', fill: false })
        const at = ['i32.add', ['local.get', `$${dst.local}`], ['i32.shl', ['local.get', `$${i}`], shift]]
        return callback.into(itemArgs(callback, argOf(load()), i, receiver), (node, v) =>
          [elemStoreIR(r, at, node != null && r.et >= 6 && !r.isF16 ? asF64(rawFloat(toNumF64(node, v))) : numberOf(node, v))])
      }, false, callback)
      const [recv, ptr, len, ...rounds] = loop.setup
      return typed(['block', ['result', 'f64'], recv, callback.setup, callback.check, ptr, len, dst.init, ...rounds, dst.ptr], 'f64')
    }

    // Reached by TWO receiver shapes, both requiring the same runtime dance:
    //  (1) Unknown typed array type at compile time (r == null) — runtime
    //      aux-dispatch loop, NOT a fall-through to generic (Array.prototype)
    //      .map. A generic map materializes a plain f64-slotted ARRAY and
    //      reads the receiver through array.js's ARRAY-only header/stride
    //      assumptions — for a receiver that's actually TYPED (reached here
    //      via the dyn-field / host-provided-param / opaque-polymorphic-ctor
    //      fork shapes, the same class `.typed:filter`'s `!r` branch closed
    //      just above) that's not merely "double-width", it misreads the
    //      byte-length header as an element count AND the base offset —
    //      confirmed empirically as outright garbage (denormal
    //      `2.5e-316`-class values reading adjacent heap bytes), not a
    //      plausible wrong number.
    //  (2) Statically-KNOWN BigInt64Array/BigUint64Array (r.isBigInt, excluded
    //      from the scalar branch above) — the SIMD/scalar branches above
    //      already declined it. This used to short-circuit to generic
    //      Array.prototype.map instead (a different species bug: the 8-byte
    //      payload round-trips intact through a plain f64 ARRAY by
    //      coincidence of matching width, but `ArrayBuffer.isView()` on the
    //      result reports false and the result is a plain Array, not a
    //      BigInt64Array/BigUint64Array — wrong species, same defect class as
    //      (1) just at a different resolution stage). __typed_get_idx/
    //      __typed_set_idx already roundtrip BigInt elements bit-exact
    //      (f64.reinterpret_i64 of the raw i64 bits — see their own comments),
    //      so routing BigInt through this SAME loop needs no separate code.
    //
    // JS requires the SAME species with per-element coercion:
    // `new Int8Array([100,100]).map(x=>x*2)` wraps to `Int8Array[-56,-56]`
    // (ECMA-262 ToInt8, 7.1.11 — mod 256, two's-complement); Uint8Array wraps
    // too (ToUint8, 7.1.10 — mod 256, NOT saturating) — only
    // Uint8ClampedArray's element WRITES clamp (ToUint8Clamp, 7.1.12).
    //
    // Mirrors `.typed:filter`'s `!r || r.isBigInt` branch (agent/typed-decline-b):
    // the SAME __typed_get_idx/__typed_set_idx runtime aux-tag-dispatch helpers
    // typedLoop's own dynamic branch and .typed:set's `!r` branch already
    // lean on unconditionally, and the SAME __ptr_aux/__typed_shift/
    // __alloc_hdr_n/__mkptr allocation shape for a correctly-strided,
    // correctly-tagged output — simpler than filter's version since .map's
    // output length is always EXACTLY the input length (no worst-case-then-
    // patch-the-count dance; one-shot alloc, like __typed_slice_rt's own
    // shape). Calling convention matches the scalar-fallback branch just
    // above — (item, idx), with the receiver omitted — so the two branches
    // must stay semantically identical; only which
    // one a given receiver reaches (compile-time-known-non-BigInt vs
    // runtime-resolved-or-BigInt element kind) differs.
    // No extra scoping block around the locals below (matches `.typed:filter`'s
    // `!r` branch just above, which is flat too) — NOT just style: a bare
    // identifier call statement (`inc(...)`) directly followed by a `{`
    // block statement mis-prepares as a labeled statement in this compiler's
    // own self-hosted subset (confirmed in isolation — `x()\n{ return 1 }`
    // throws "labeled statements not supported"; `arr.push(x)\n{ … }`, a
    // MEMBER-call callee, does not; neither does inserting a `;`). Real,
    // narrow, pre-existing parser gap, unrelated to this fix — avoided here
    // by construction rather than chased, since these `const`s are the LAST
    // statements on this path (every earlier branch already returned) and
    // need no extra scope.
    inc('__len', '__typed_get_idx', '__typed_elem_arg', '__typed_set_idx', '__typed_set_idx_tagged', '__ptr_aux', '__typed_shift', '__alloc_hdr_n', '__mkptr')
    const cbLoc = temp('tmrc'), arrLoc = temp('tmra'), dstLoc = temp('tmrd')
    const callback = typedCallback(arr, fn, cbLoc, thisArg)
    const len = tempI32('tmrl'), i = tempI32('tmri')
    const aux = tempI32('tmrx'), shift = tempI32('tmrsh'), byteLen = tempI32('tmrb')
    const srcPtr64 = ['i64.reinterpret_f64', ['local.get', `$${arrLoc}`]]
    const dstPtr64 = ['i64.reinterpret_f64', ['local.get', `$${dstLoc}`]]
    // The element enters the callback's slot as a closure argument (a BigInt boxed).
    const mapped = asF64(callback.call(
      [typedElemArg(srcPtr64, typed(['call', '$__typed_get_idx', srcPtr64, ['local.get', `$${i}`]], 'f64')),
       typed(['f64.convert_i32_s', ['local.get', `$${i}`]], 'f64'), typed(['f64.reinterpret_i64', srcPtr64], 'f64')]))
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${arrLoc}`, asF64(emit(arr))],
      callback.setup, callback.check,
      ['local.set', `$${len}`, ['call', '$__len', srcPtr64]],
      // Non-view aux (mask off bit 3, keeps the BigInt flag bit — a REAL
      // typed-BigInt receiver reaches this branch now, per this function's own
      // isBigInt routing above; the mask still applies unconditionally so a
      // dynamically-unknown-but-actually-BigInt receiver, which always
      // reached here, keeps working the same way): the fresh OWNED result is
      // never mistagged as a view onto the source, but stays tagged the same
      // element kind (BigInt flag included).
      ['local.set', `$${aux}`, ['i32.and', ['call', '$__ptr_aux', srcPtr64], ['i32.const', 119]]],
      ['local.set', `$${shift}`, ['call', '$__typed_shift', ['i32.and', ['local.get', `$${aux}`], ['i32.const', 7]]]],
      ['local.set', `$${byteLen}`, ['i32.shl', ['local.get', `$${len}`], ['local.get', `$${shift}`]]],
      ['local.set', `$${dstLoc}`, ['call', '$__mkptr', ['i32.const', PTR.TYPED], ['local.get', `$${aux}`],
        ['call', '$__alloc_hdr_n', ['local.get', `$${byteLen}`], ['local.get', `$${byteLen}`], ['i32.const', 1]]]],
      // The callback's result crosses the closure ABI as an any value (a
      // BigInt boxed: the closure's result contract); the tagged writer
      // unboxes it into a BigInt element and rejects a Number there.
      ...walk(i, ['local.get', `$${len}`], [['drop', ['call', '$__typed_set_idx_tagged', dstPtr64, ['local.get', `$${i}`], mapped, ['i32.const', -1]]]]),
      ['local.get', `$${dstLoc}`]], 'f64')
  }

  // The closure-argument form of a typed element: a BigInt element boxes into
  // the callback's any slot (the closure-arg edge every closure caller
  // applies), a numeric one passes as itself, decided on the receiver's aux
  // at runtime (__typed_elem_arg) for the loops whose element kind is not
  // static; the static loops are numeric and pass their elements as they are.
  ctx.core.stdlib['__typed_elem_arg'] = `(func $__typed_elem_arg (param $ptr i64) (param $v f64) (result f64)
    (if (i32.and (call $__ptr_aux (local.get $ptr)) (i32.const ${TYPED_ELEM_BIGINT_FLAG}))
      (then (return (call $__box_bigint (local.get $v)))))
    (local.get $v))`
  const typedElemArg = (ptr64, v) => typed(['call', '$__typed_elem_arg', ptr64, v], 'f64')
  // The same of a static element kind: a float element a callback or a found
  // value takes is a Number with the one NaN, its payload may spell a box the
  // body would read as one; a body that only computes with it leaves the canon
  // to nan-canon (ir/sentinels.js canonicalNumberIR).
  const staticElemArg = (r, v) => !r.isBigInt && r.et >= 6 ? canonicalNumberIR(v) : v

  // === Shared typed iteration core ===
  //
  // typedLoop(arr, bodyFn, reverse?) emits the common shape every typed iteration
  // method needs: resolve elemType from the receiver's tracked ctor, set up
  // (ptr, len, i) locals, walk i in [0, len) (src/ir/arrays.js walk, the
  // source loop's form, bounded by the length a `.length` read gives), per
  // iteration load arr[i] as f64 and pass it to bodyFn. Returns the IR setup
  // statements.
  //
  // bodyFn(loadElem, i, len, ptr, exitLabel, receiver, argOf) returns IR
  // statements. loadElem is a function (called lazily so it isn't materialized
  // for unused-item paths) returning f64 IR for the current element. `exitLabel`
  // lets the body break out of the loop (e.g. `.find` after a hit,
  // `.some`/`.every` on early resolution). `i`/`len`/`ptr` are i32 local-name
  // strings. `argOf(elemIR)` is the element's closure-argument form
  // (typedElemArg): a BigInt element boxes into the closure ABI's any slot, a
  // numeric one passes as itself.
  const typedLoop = (arr, bodyFn, reverse = false, callback = null) => {
    const r = resolveElem(arr)
    const id = freshId(ctx)
    const exit = `$brk${id}`
    const len = tempI32('tll'), i = tempI32('tli')
    // The visit sees the counter inside the count, as a source loop's body
    // sees its counter (compile/loop-model.js counterRefinements).
    const visit = (count, ...args) => withRefinements(new Map([[i, { rlo: 0, rhi: Math.max(0, (count ?? MAX_TYPED_BYTES) - 1) }]]), null, () => bodyFn(...args))
    // Static fast path: concrete element kind (and non-BigInt-ness) proven at
    // compile time — direct-typed load, no per-element dispatch.
    if (r && !r.isBigInt) {
      const { et, isView } = r
      const va = emit(arr), arrLoc = temp('tla')
      const arrValue = typed(['local.get', `$${arrLoc}`], 'f64')
      // (the count a `.length` read of the name folds to, module/core.js: a
      // binding every definition sizes alike, the tracker dropping a redefined one)
      const known = typeof arr === 'string' ? ctx.func.typedLen?.get(arr) ?? ctx.scope?.globalTypedLen?.get(arr) ?? repOf(arr)?.arrayLen : null
      const ptr = tempI32('tlp')
      const loadElem = () => {
        const off = ['i32.add', ['local.get', `$${ptr}`], ['i32.shl', ['local.get', `$${i}`], ['i32.const', SHIFT[et]]]]
        return typed(elemLoadIR(r, off), 'f64')
      }
      const argOf = v => staticElemArg(r, v)
      const setup = [
        ['local.set', `$${arrLoc}`, asF64(va)],
        ['local.set', `$${ptr}`, typedDataAddr(arrValue, isView)],
        ['local.set', `$${len}`, known != null ? ['i32.const', known] : typedLen(arrValue, et, isView)],
        ...roundsInside(callback, ['local.get', `$${len}`], () => walk(i, known != null ? ['i32.const', known] : ['local.get', `$${len}`],
          visit(known, loadElem, i, len, ptr, exit, arrValue, argOf), { reverse, id }))]
      return { setup, ptr, len, i, exit, et, isView, loadElem }
    }
    // Dynamic fallback: concrete element kind (or BigInt-ness) isn't provable
    // statically — `resolveElem` only tracks a receiver traced back to a bare
    // `new XArray(...)` binding, so a TYPED value that instead flowed through
    // an object field, a return value, or any other opaque path (still proven
    // *some* typed array — that's how it dispatched here at all — just not
    // WHICH one) has no ctor to key off. Read every element through
    // __typed_get_idx: the SAME runtime aux-tag dispatch .reverse/.sort/.fill/
    // .copyWithin already use UNCONDITIONALLY (module/core.js), correct for
    // any concrete kind including BigInt, one indirect call slower per
    // element than the static path above. This used to `return null`, which
    // every caller propagated as "unsupported" up to emitMethodCall — for a
    // receiver already proven VAL.TYPED that either crashed downstream (null
    // IR reaching a consumer) or, if a caller "fell back to the generic array
    // emitter" instead, would misread the typed array's packed native bytes
    // as 8-byte f64 slots (module/array.js's arrayLoop is ARRAY-only) —
    // silent corruption, not a fallback. This is the sound one.
    inc('__typed_get_idx', '__typed_elem_arg', '__len')
    const av = temp('tla')
    const loadElem = () => typed(['call', '$__typed_get_idx',
      ['i64.reinterpret_f64', ['local.get', `$${av}`]], ['local.get', `$${i}`]], 'f64')
    const argOf = v => typedElemArg(['i64.reinterpret_f64', ['local.get', `$${av}`]], v)
    const setup = [
      ['local.set', `$${av}`, asF64(emit(arr))],
      ['local.set', `$${len}`, ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${av}`]]]],
      ...walk(i, ['local.get', `$${len}`], visit(null, loadElem, i, len, null, exit, typed(['local.get', `$${av}`], 'f64'), argOf), { reverse, id })]
    return { setup, ptr: null, len, i, exit, et: null, isView: false, loadElem }
  }

  // === Typed iteration emitters ===
  //
  // Each emitter dispatches via the `.typed:method` key on `ctx.core.emit`.
  // emit.js:2211 picks `.typed:<m>` over `.${m}` when the receiver's val type
  // is VAL.TYPED ('typed'), so a user-visible `arr.forEach(...)` on a tracked
  // typed-array binding routes here automatically.
  //
  // Calling convention: ordinary iteration callbacks receive (item, idx).
  // Reduce receives (accumulator, item, index, typedArray), matching ECMAScript.
  // Closure invocation goes through `ctx.closure.call` directly.
  // The element-type-name list is needed by allocPtr for typedAux:
  const ET_NAME = TYPED_ELEM_NAMES

  // A receiver of a static numeric element kind hands its callback numbers as
  // they are: an arrow makeCallback can inline runs in the loop, its parameters
  // read as the summary binds them (summary/index.js arrayCallback,
  // reduceResult), as an array's does. A BigInt or open element kind keeps the
  // closure ABI and its argument boxing (argOf). `lead` counts the parameters
  // before the element (reduce's accumulator).
  // An arrow that runs in place (compile/in-place.js) over a receiver the
  // summary holds to Numbers runs inline over the runtime walk too.
  const typedCallback = (arr, fn, cbLoc, thisArg, lead = []) => {
    const r = resolveElem(arr), view = r ? null : ctx.summary?.at(ctx.func.current)
    return (r ? !r.isBigInt : runsInPlace(fn) && view?.valOfExpr(arr) === VAL.TYPED && typedElemKind(view.kindOfExpr(arr)) === NUMBER)
      ? makeCallback(fn, [...lead, { val: VAL.NUMBER }, { val: VAL.NUMBER }, { val: VAL.TYPED }], callbackElem(arr, lead.length), thisArg)
      : captureCallback(fn, cbLoc, thisArg)
  }
  // The callback's (item, index, typedArray), each left out where an inlined
  // arrow never reads it.
  const itemArgs = (cb, item, i, receiver, at = 0) =>
    [item, idxArg(cb, i, at + 1), arrArg(cb, receiver, at + 2)]

  // .forEach: callback (item, idx, typedArray). Its value is undefined.
  // Pre-allocate locals BEFORE typedLoop — bodyFn captures `cbLoc` by closure;
  // TDZ would fire if we declared it after.
  ctx.core.emit['.typed:forEach'] = (arr, fn, thisArg) => {
    const cbLoc = temp('tfc')
    const callback = typedCallback(arr, fn, cbLoc, thisArg)
    const loop = typedLoop(arr, (load, i, _len, _ptr, _exit, receiver, argOf) =>
      callback.run(itemArgs(callback, argOf(load()), i, receiver)), false, callback)
    if (!loop) return null
    return typed(['block', ['result', 'f64'],
      loop.setup[0], callback.setup, callback.check,
      ...loop.setup.slice(1),
      undefExpr()], 'f64')
  }

  // .reduce / .reduceRight: callback (acc, item, index, typedArray) → acc.
  // Without init, the first element visited (index 0, or len-1 walking right
  // to left) seeds acc and the callback skips it.
  const reduceCommon = (arr, fn, init, reverse) => {
    const cbLoc = temp('trc'), acc = temp('trv'), seeded = init !== undefined
    const callback = typedCallback(arr, fn, cbLoc, undefined, [{ tagged: true }])
    // The accumulator lives in the closure ABI's any slot the whole loop (the
    // seed as a closure argument, a BigInt element boxed, the callback's own
    // boxed result), so the callback sees each value as the kind it is. The
    // reduce result leaves that slot once, through a tag unbox: the raw
    // carrier every reader of a typed method result expects (ir/bigint.js
    // isBoxedStorageMethodRead), every other value passing as itself.
    // (a program with no BigInt has no box to take it out of)
    const inDomain = value => representationProgramHasBigint(ctx) ? fromI64(maybeUnboxBigInt(value)) : value
    const loop = typedLoop(arr, (load, i, len, _ptr, _exit, receiver, argOf) => {
      const step = ['local.set', `$${acc}`, asF64(callback.stored(
        [typed(['local.get', `$${acc}`], 'f64'), ...itemArgs(callback, argOf(load()), i, receiver, 1)]))]
      if (seeded) return [step]
      // Unseeded: the first iteration just stashes the value into acc.
      return [
        ['if', reverse ? ['i32.eq', ['local.get', `$${i}`], ['i32.sub', ['local.get', `$${len}`], ['i32.const', 1]]]
          : ['i32.eqz', ['local.get', `$${i}`]],
          ['then', ['local.set', `$${acc}`, argOf(load())]],
          ['else', step]]]
    }, reverse, callback)
    if (!loop) return null
    const out = typed(['block', ['result', 'f64'],
      loop.setup[0], // receiver before callback and initial-value arguments
      callback.setup,
      ['local.set', `$${acc}`, seeded ? asF64(ctx.closure.argIR(init)) : undefExpr()],
      callback.check,
      ...loop.setup.slice(1),
      ...(!seeded ? [['if', ['i32.eqz', ['local.get', `$${loop.len}`]],
        ['then', ['drop', throwTypeErrorIR()]]]] : []),
      inDomain(typed(['local.get', `$${acc}`], 'f64'))], 'f64')
    // A receiver of no static element kind (the runtime fork's typed arm, a
    // BigInt64Array) hands a consumer of tagged values the accumulator as the
    // closure ABI holds it, a BigInt boxed (ir/bigint.js deferBigintBox).
    return loop.et == null ? deferBigintBox(out, () => typed([...out.slice(0, -1), typed(['local.get', `$${acc}`], 'f64')], 'f64')) : out
  }
  ctx.core.emit['.typed:reduce'] = (arr, fn, init) => reduceCommon(arr, fn, init, false)
  ctx.core.emit['.typed:reduceRight'] = (arr, fn, init) => reduceCommon(arr, fn, init, true)

  // .indexOf: scalar value-equality search. Returns -1 on miss. Compare on f64
  // — Array.prototype.indexOf uses strict equality (NaN ≠ NaN).
  // Effective start index for a fromIndex arg: negative counts from the end. The match
  // guard is `i >= start` and i ≥ 0, so a start below 0 needs no clamp (always passes).
  // fromIndex is emitted via asI32Sat (not asI32) at every call site below — a
  // ToIntegerOrInfinity position arg (23.2.3.15/.19/.20 step 3ish across indexOf/
  // lastIndexOf/includes): Infinity must saturate to INT32_MAX so `i >= start` never
  // matches (correctly "not found" — spec's fromIndex≥len short-circuit), not asI32's
  // wrap-to -1 (silently treated as `len-1`, matching only the last element — confirmed
  // live before this fix).
  const fromStart = (fiL, len) => ['if', ['result', 'i32'],
    ['i32.lt_s', ['local.get', `$${fiL}`], ['i32.const', 0]],
    ['then', ['i32.add', ['local.get', `$${fiL}`], ['local.get', `$${len}`]]],
    ['else', ['local.get', `$${fiL}`]]]

  const typedSearchMatch = (r, load, needle, receiver, nanEqual = false) => {
    const get = typed(['local.get', `$${needle}`], 'f64')
    const number = nanEqual ? ['i32.or', ['f64.eq', load(), get],
      ['i32.and', ['f64.ne', load(), load()], numberNanIR(get)]] : ['f64.eq', load(), get]
    if (r && !r.isBigInt) return number
    const bigint = ['if', ['result', 'i32'], isBigIntBox(get),
      ['then', ['i64.eq', ['i64.reinterpret_f64', load()], unboxBigInt(get)]], ['else', ['i32.const', 0]]]
    if (r?.isBigInt) return bigint
    inc('__ptr_aux')
    return ['if', ['result', 'i32'], ['i32.and', ['call', '$__ptr_aux', asI64(receiver)], ['i32.const', TYPED_ELEM_BIGINT_FLAG]],
      ['then', bigint], ['else', number]]
  }

  ctx.core.emit['.typed:indexOf'] = (arr, val, fromIndex, ...ignored) => {
    const r = resolveElem(arr), found = tempI32('tif'), needle = temp('tin'), fiL = tempI32('tifx')
    const loop = typedLoop(arr, (load, i, len, _ptr, exit, receiver) => {
      const matched = typedSearchMatch(r, load, needle, receiver)
      const cond = fromIndex == null ? matched
        : ['i32.and', ['i32.ge_s', ['local.get', `$${i}`], fromStart(fiL, len)], matched]
      return [['if', cond, ['then',
        ['local.set', `$${found}`, ['local.get', `$${i}`]], ['br', exit]]]]
    })
    if (!loop) return null
    const input = asF64(storedValue(val ?? [, undefined])), positions = positionArgs([fromIndex]), effects = ignoredArguments(ignored)
    return typed(['block', ['result', 'f64'],
      loop.setup[0],
      ['local.set', `$${needle}`, input],
      ...positions.setup, ...effects,
      ['local.set', `$${found}`, ['i32.const', -1]],
      ...loop.setup.slice(1, -1),
      // Empty searches evaluate fromIndex but do not coerce it.
      ...(fromIndex == null ? [] : [['if', ['local.get', `$${loop.len}`],
        ['then', ['local.set', `$${fiL}`, positions.index(0)]]]]),
      loop.setup[loop.setup.length - 1],
      ['f64.convert_i32_s', ['local.get', `$${found}`]]], 'f64')
  }

  // .lastIndexOf(val): the last index whose element strictly-equals val, else -1.
  // Was unimplemented for typed arrays (threw). A forward scan that keeps the latest
  // match needs no reverse iteration — equivalent for the no-fromIndex form, which is
  // the common case. With a fromIndex the matcher additionally bounds i ≤ fromIndex
  // (negative counts from the end, resolved against the typedLoop len). NaN never
  // strict-equals (f64.eq), matching JS.
  ctx.core.emit['.typed:lastIndexOf'] = (arr, val, fromIndex, ...ignored) => {
    const r = resolveElem(arr), found = tempI32('tlf'), needle = temp('tln'), fiL = tempI32('tlfi')
    const loop = typedLoop(arr, (load, i, len, _ptr, _exit, receiver) => {
      const matched = typedSearchMatch(r, load, needle, receiver)
      if (fromIndex == null)
        return [['if', matched, ['then', ['local.set', `$${found}`, ['local.get', `$${i}`]]]]]
      return [['if', ['i32.and', ['i32.le_s', ['local.get', `$${i}`], fromStart(fiL, len)], matched],
        ['then', ['local.set', `$${found}`, ['local.get', `$${i}`]]]]]
    })
    if (!loop) return null
    const input = asF64(storedValue(val ?? [, undefined])), positions = positionArgs([fromIndex]), effects = ignoredArguments(ignored)
    return typed(['block', ['result', 'f64'],
      loop.setup[0],
      ['local.set', `$${needle}`, input],
      ...positions.setup, ...effects,
      ['local.set', `$${found}`, ['i32.const', -1]],
      ...loop.setup.slice(1, -1),
      // Empty searches evaluate fromIndex but do not coerce it.
      ...(fromIndex == null ? [] : [['if', ['local.get', `$${loop.len}`],
        ['then', ['local.set', `$${fiL}`, positions.index(0)]]]]),
      loop.setup[loop.setup.length - 1],
      ['f64.convert_i32_s', ['local.get', `$${found}`]]], 'f64')
  }

  // .includes uses SameValueZero: genuine Number NaNs match each other,
  // while a boxed primitive or object remains a different value.
  ctx.core.emit['.typed:includes'] = (arr, val, fromIndex, ...ignored) => {
    const r = resolveElem(arr), found = tempI32('thf'), needle = temp('thn'), fiL = tempI32('thx')
    const loop = typedLoop(arr, (load, i, len, _ptr, exit, receiver) => {
      const matched = typedSearchMatch(r, load, needle, receiver, true)
      const cond = fromIndex == null ? matched
        : ['i32.and', ['i32.ge_s', ['local.get', `$${i}`], fromStart(fiL, len)], matched]
      return [['if', cond, ['then', ['local.set', `$${found}`, ['i32.const', 1]], ['br', exit]]]]
    })
    if (!loop) return null
    const input = asF64(storedValue(val ?? [, undefined])), positions = positionArgs([fromIndex]), effects = ignoredArguments(ignored)
    return typed(['block', ['result', 'f64'],
      loop.setup[0],
      ['local.set', `$${needle}`, input],
      ...positions.setup, ...effects,
      ['local.set', `$${found}`, ['i32.const', 0]],
      ...loop.setup.slice(1, -1),
      // Empty searches evaluate fromIndex but do not coerce it.
      ...(fromIndex == null ? [] : [['if', ['local.get', `$${loop.len}`],
        ['then', ['local.set', `$${fiL}`, positions.index(0)]]]]),
      loop.setup[loop.setup.length - 1],
      ['f64.convert_i32_s', ['local.get', `$${found}`]]], 'f64')
  }

  // .find / .findIndex: linear scan, first truthy callback wins. Miss returns
  // undefined / -1 respectively.
  const findCommon = (arr, fn, returnIndex, reverse, thisArg) => {
    const cbLoc = temp('tfc'), result = temp('tfr'), foundIdx = tempI32('tfi')
    const callback = typedCallback(arr, fn, cbLoc, thisArg)
    // (the element found beside undefined: a float's NaN the one NaN, as an index read's)
    const r = returnIndex ? null : resolveElem(arr)
    const found = (v) => r ? staticElemArg(r, v) : v
    // (no static element kind: a hit also marks its index, for the boxed recipe below)
    let elemArg = null
    const loop = typedLoop(arr, (load, i, _len, ptr, exit, receiver, argOf) => {
      const itemLoc = temp('tfit')
      if (ptr == null) elemArg = argOf
      return [
        ['local.set', `$${itemLoc}`, load()],
        ['if', truthyIR(callback.call(itemArgs(callback, argOf(typed(['local.get', `$${itemLoc}`], 'f64')), i, receiver))),
          ['then',
            ...(returnIndex || elemArg ? [['local.set', `$${foundIdx}`, ['local.get', `$${i}`]]] : []),
            ...(returnIndex ? [] : [['local.set', `$${result}`, found(typed(['local.get', `$${itemLoc}`], 'f64'))]]),
            ['br', exit]]]
      ]
    }, reverse, callback)
    if (!loop) return null
    const out = typed(['block', ['result', 'f64'],
      loop.setup[0], callback.setup, callback.check,
      ...(returnIndex || elemArg ? [['local.set', `$${foundIdx}`, ['i32.const', -1]]] : []),
      ...(returnIndex ? [] : [['local.set', `$${result}`, undefExpr()]]),
      ...loop.setup.slice(1),
      returnIndex
        ? typed(['f64.convert_i32_s', ['local.get', `$${foundIdx}`]], 'f64')
        : typed(['local.get', `$${result}`], 'f64')], 'f64')
    // A receiver of no static element kind hands a consumer of tagged values a
    // found element in its closure-argument form, a BigInt boxed (deferBigintBox).
    return returnIndex || !elemArg ? out : deferBigintBox(out, () => typed([...out.slice(0, -1),
      typed(['if', ['result', 'f64'], ['i32.ge_s', ['local.get', `$${foundIdx}`], ['i32.const', 0]],
        ['then', elemArg(typed(['local.get', `$${result}`], 'f64'))], ['else', typed(['local.get', `$${result}`], 'f64')]], 'f64')], 'f64'))
  }
  ctx.core.emit['.typed:find'] = (arr, fn, thisArg) => findCommon(arr, fn, false, false, thisArg)
  ctx.core.emit['.typed:findIndex'] = (arr, fn, thisArg) => findCommon(arr, fn, true, false, thisArg)

  ctx.core.emit['.typed:findLast'] = (arr, fn, thisArg) => findCommon(arr, fn, false, true, thisArg)
  ctx.core.emit['.typed:findLastIndex'] = (arr, fn, thisArg) => findCommon(arr, fn, true, true, thisArg)

  // .some / .every: short-circuit boolean reduction. some=∃, every=∀.
  const anyAllCommon = (arr, fn, isEvery, thisArg) => {
    const cbLoc = temp('tac'), result = tempI32('tar')
    const callback = typedCallback(arr, fn, cbLoc, thisArg)
    const loop = typedLoop(arr, (load, i, _len, _ptr, exit, receiver, argOf) => {
      const test = truthyIR(callback.call(itemArgs(callback, argOf(load()), i, receiver)))
      // every: exit on falsy with result=0. some: exit on truthy with result=1.
      return [
        ['if', isEvery ? ['i32.eqz', test] : test,
          ['then', ['local.set', `$${result}`, ['i32.const', isEvery ? 0 : 1]], ['br', exit]]]
      ]
    }, false, callback)
    if (!loop) return null
    return typed(['block', ['result', 'f64'],
      loop.setup[0], callback.setup, callback.check,
      ['local.set', `$${result}`, ['i32.const', isEvery ? 1 : 0]],
      ...loop.setup.slice(1),
      ['f64.convert_i32_s', ['local.get', `$${result}`]]], 'f64')
  }
  ctx.core.emit['.typed:some'] = (arr, fn, thisArg) => anyAllCommon(arr, fn, false, thisArg)
  ctx.core.emit['.typed:every'] = (arr, fn, thisArg) => anyAllCommon(arr, fn, true, thisArg)

  // .filter: produces a TYPED array of the same element type. Allocates worst-
  // case (len slots) then patches the byte-count header at the end with the
  // actual passed count. Mirrors .filter in array.js but with typed-aware
  // load/store.
  ctx.core.emit['.typed:filter'] = (arr, fn, thisArg) => {
    const r = resolveElem(arr)
    if (!r || r.isBigInt) {
      // Elem type unresolved, OR resolved-but-BigInt: unlike .typed:slice (a raw
      // memory.copy, no element interpretation needed), filter must run the user
      // callback per element — so it can't just extend __typed_slice_rt. Instead:
      // the SAME __typed_get_idx/__typed_set_idx runtime helpers typedLoop's own
      // dynamic branch (below) and .typed:set's `!r` branch already lean on
      // unconditionally, one call per element, correct for any concrete kind
      // including BigInt (view-indirection + width dispatch happen INSIDE those
      // helpers, off the aux byte, at runtime). The output allocation mirrors
      // __typed_slice_rt's own runtime-aux-dispatch shape: read the source's aux/
      // shift at runtime, allocate worst-case (srcLen), patch the true count after.
      // Audit finding (agent/typed-decline-b): this used to `return null` for both
      // conditions — see .typed:slice's comment above for why a bare decline here
      // is unsafe once a caller embeds the raw IR unguarded (dispatchByPtrType,
      // the .set fork) instead of treating falsy as "try the next strategy".
      inc('__len', '__typed_get_idx', '__typed_elem_arg', '__typed_set_idx', '__ptr_aux', '__typed_shift', '__alloc_hdr_n', '__mkptr')
      const cbLoc = temp('tfrc'), arrLoc = temp('tfra'), dstLoc = temp('tfrd')
      const callback = typedCallback(arr, fn, cbLoc, thisArg)
      const srcLen = tempI32('tfrl'), srci = tempI32('tfri'), count = tempI32('tfrn')
      const aux = tempI32('tfrx'), shift = tempI32('tfrsh'), dstOff = tempI32('tfro')
      const srcPtr64 = ['i64.reinterpret_f64', ['local.get', `$${arrLoc}`]]
      const dstPtr64 = ['i64.reinterpret_f64', ['local.get', `$${dstLoc}`]]
      const loadAt = () => typed(['call', '$__typed_get_idx', srcPtr64, ['local.get', `$${srci}`]], 'f64')
      // The element enters the callback's slot as a closure argument (a BigInt boxed).
      const passes = truthyIR(callback.call(
        [typedElemArg(srcPtr64, loadAt()), typed(['f64.convert_i32_s', ['local.get', `$${srci}`]], 'f64'), typed(['f64.reinterpret_i64', srcPtr64], 'f64')]))
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${arrLoc}`, asF64(emit(arr))],
        callback.setup, callback.check,
        ['local.set', `$${srcLen}`, ['call', '$__len', srcPtr64]],
        // Non-view aux (mask off bit 3, keeps the BigInt flag bit): mirrors
        // __typed_slice_rt's own `aux & 119` so the fresh OWNED result is never
        // mistagged as a view onto the source, but still tagged the same element kind.
        ['local.set', `$${aux}`, ['i32.and', ['call', '$__ptr_aux', srcPtr64], ['i32.const', 119]]],
        ['local.set', `$${shift}`, ['call', '$__typed_shift', ['i32.and', ['local.get', `$${aux}`], ['i32.const', 7]]]],
        ['local.set', `$${dstOff}`, ['call', '$__alloc_hdr_n',
          ['i32.shl', ['local.get', `$${srcLen}`], ['local.get', `$${shift}`]],
          ['i32.shl', ['local.get', `$${srcLen}`], ['local.get', `$${shift}`]],
          ['i32.const', 1]]],
        ['local.set', `$${dstLoc}`, ['call', '$__mkptr', ['i32.const', PTR.TYPED], ['local.get', `$${aux}`], ['local.get', `$${dstOff}`]]],
        ['local.set', `$${count}`, ['i32.const', 0]],
        ...walk(srci, ['local.get', `$${srcLen}`], [['if', passes,
          ['then',
            ['drop', ['call', '$__typed_set_idx', dstPtr64, ['local.get', `$${count}`], loadAt()]],
            ['local.set', `$${count}`, ['i32.add', ['local.get', `$${count}`], ['i32.const', 1]]]]]]),
        // Patch byte-count header exactly like the static path below — __alloc_hdr_n
        // wrote the worst-case srcLen; the true passed count is only known now.
        storeLen(['local.get', `$${dstOff}`],
          ['i32.shl', ['local.get', `$${count}`], ['local.get', `$${shift}`]]),
        ['local.get', `$${dstLoc}`]], 'f64')
    }
    const { et, isView } = r
    const cbLoc = temp('tfc'), arrLoc = temp('tfa')
    const callback = typedCallback(arr, fn, cbLoc, thisArg)
    const count = tempI32('tfn'), maxLen = tempI32('tfm')
    const srcPtr = tempI32('tfsp'), srcLen = tempI32('tfsl'), srci = tempI32('tfi')
    inc('__len')
    const loadAt = (ptrLoc, iLoc) => {
      const off = ['i32.add', ['local.get', `$${ptrLoc}`], ['i32.shl', ['local.get', `$${iLoc}`], ['i32.const', SHIFT[et]]]]
      return typed(elemLoadIR(r, off), 'f64')
    }
    const storeAt = (ptrLoc, iLoc, valF64) => {
      const off = ['i32.add', ['local.get', `$${ptrLoc}`], ['i32.shl', ['local.get', `$${iLoc}`], ['i32.const', SHIFT[et]]]]
      return elemStoreIR(r, off, valF64)
    }
    const dst = allocPtr({ type: PTR.TYPED, aux: typedAux(r.name || ET_NAME[et]),
      len: ['i32.shl', ['local.get', `$${maxLen}`], ['i32.const', SHIFT[et]]],
      stride: 1, tag: 'tfd' })
    const passes = () => truthyIR(callback.call(itemArgs(callback, staticElemArg(r, loadAt(srcPtr, srci)), srci, typed(['local.get', `$${arrLoc}`], 'f64'))))
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${arrLoc}`, asF64(emit(arr))],
      callback.setup, callback.check,
      ['local.set', `$${srcPtr}`, typedDataAddr(typed(['local.get', `$${arrLoc}`], 'f64'), isView)],
      ['local.set', `$${srcLen}`, ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${arrLoc}`]]]],
      ['local.set', `$${maxLen}`, ['local.get', `$${srcLen}`]],
      dst.init,
      ['local.set', `$${count}`, ['i32.const', 0]],
      ...roundsInside(callback, ['local.get', `$${srcLen}`], () => walk(srci, ['local.get', `$${srcLen}`], [['if', passes(),
        ['then',
          storeAt(dst.local, count, loadAt(srcPtr, srci)),
          ['local.set', `$${count}`, ['i32.add', ['local.get', `$${count}`], ['i32.const', 1]]]]]])),
      // Patch byte-count header — __len reads from -8 then __typed_shift's by
      // the typed-elem stride, so we store `count * stride` bytes here.
      storeLen(['local.get', `$${dst.local}`],
        ['i32.shl', ['local.get', `$${count}`], ['i32.const', SHIFT[et]]]),
      dst.ptr], 'f64')
  }

  // .slice(start, end): produces TYPED array of same element type. Mirrors JS
  // semantics — negative indices wrap from end, out-of-range clamps to len.
  // Bulk copy via `memory.copy`.
  ctx.core.emit['.typed:slice'] = (arr, ...args) => {
    const r = resolveElem(arr)
    const receiver = asF64(emit(arr)), positions = positionArgs(args)
    // A byte copy preserves BigInt payloads; unknown layouts use runtime aux dispatch.
    if (!r || r.isBigInt) {
      // Dispatch off the runtime aux byte instead of crashing on empty IR.
      inc('__typed_slice_rt')
      const arrT = temp('tsra'), len = tempI32('tsrl')
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${arrT}`, receiver],
        ...positions.setup,
        ['local.set', `$${len}`, ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${arrT}`]]]],
        ['call', '$__typed_slice_rt', ['i64.reinterpret_f64', ['local.get', `$${arrT}`]],
          positions.index(0), positions.index(1, ['local.get', `$${len}`]), ['i32.const', 1]]], 'f64')
    }
    const { et, isView } = r
    const arrLoc = temp('tsa'), srcPtr = tempI32('tssp'), srcLen = tempI32('tssl')
    const lo = tempI32('tslo'), hi = tempI32('tshi'), n = tempI32('tsn')
    inc('__len', '__clamp_idx')
    const dst = allocPtr({ type: PTR.TYPED, aux: typedAux(r.name || ET_NAME[et]),
      len: ['i32.shl', ['local.get', `$${n}`], ['i32.const', SHIFT[et]]],
      stride: 1, tag: 'tsd' })
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${arrLoc}`, receiver],
      ...positions.setup,
      ['local.set', `$${srcPtr}`, typedDataAddr(typed(['local.get', `$${arrLoc}`], 'f64'), isView)],
      ['local.set', `$${srcLen}`, ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${arrLoc}`]]]],
      ['local.set', `$${lo}`, ['call', '$__clamp_idx', positions.index(0), ['local.get', `$${srcLen}`]]],
      ['local.set', `$${hi}`, ['call', '$__clamp_idx', positions.index(1, ['local.get', `$${srcLen}`]), ['local.get', `$${srcLen}`]]],
      ['local.set', `$${n}`,
        ['select',
          ['i32.sub', ['local.get', `$${hi}`], ['local.get', `$${lo}`]],
          ['i32.const', 0],
          ['i32.gt_s', ['local.get', `$${hi}`], ['local.get', `$${lo}`]]]],
      dst.init,
      // memory.copy dst, src+lo*stride, n*stride
      ['memory.copy',
        ['local.get', `$${dst.local}`],
        ['i32.add', ['local.get', `$${srcPtr}`], ['i32.shl', ['local.get', `$${lo}`], ['i32.const', SHIFT[et]]]],
        ['i32.shl', ['local.get', `$${n}`], ['i32.const', SHIFT[et]]]],
      dst.ptr], 'f64')
  }

  ctx.core.emit['.typed:slice'].argc = 3

  // .toReversed() — a reversed COPY (receiver unchanged): full slice-copy, then reverse
  // the copy in place, retaining the element type.
  ctx.core.emit['.typed:toReversed'] = (arr) => {
    const copy = ctx.core.emit['.typed:slice'](arr)
    if (!copy) return null
    inc('__typed_reverse')
    const c = temp('ttv')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${c}`, asF64(copy)],
      ['call', '$__typed_reverse', ['i64.reinterpret_f64', ['local.get', `$${c}`]]]], 'f64')
  }

  // .toSorted(fn?) — a sorted COPY (receiver unchanged): slice-copy, then sort in place.
  // The copy owns its data whether or not the receiver is a view.
  ctx.core.emit['.typed:toSorted'] = (arr, fn) => {
    const copy = ctx.core.emit['.typed:slice'](arr), r = resolveElem(arr)
    return copy ? emitTypedSort(arr, copy, fn, r && { ...r, isView: false }) : null
  }

  // .with(index, value) — a COPY with one element replaced (receiver unchanged). Negative
  // index counts from the end; out of range throws RangeError ($__jz_err), per spec.
  ctx.core.emit['.typed:with'] = (arr, index, value, ...ignored) => {
    ctx.runtime.throws = true
    inc('__len', '__typed_slice_rt', '__typed_set_idx')
    const r = resolveElem(arr), recv = temp('twr'), c = temp('twc'), v = temp('twv')
    const idx = tempI32('twi'), len = tempI32('twl'), receiver = asF64(emit(arr))
    const ptr = ['i64.reinterpret_f64', ['local.get', `$${recv}`]]
    const positions = positionArgs([index]), replacement = typedValue(r, value ?? [, undefined], ptr), effects = ignoredArguments(ignored)
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${recv}`, receiver], ...positions.setup, replacement.setup, ...effects,
      ['local.set', `$${len}`, ['call', '$__len', ptr]],
      ['local.set', `$${idx}`, positions.index(0)],
      // The replacement converts even for an invalid index; copying follows
      // both conversions, so their writes remain visible in untouched elements.
      ['local.set', `$${v}`, replacement.converted],
      ['if', ['i32.lt_s', ['local.get', `$${idx}`], ['i32.const', 0]],
        ['then', ['local.set', `$${idx}`, ['i32.add', ['local.get', `$${idx}`], ['local.get', `$${len}`]]]]],
      ['if', ['i32.or', ['i32.lt_s', ['local.get', `$${idx}`], ['i32.const', 0]],
          ['i32.ge_u', ['local.get', `$${idx}`], ['local.get', `$${len}`]]],
        ['then', ...throwCodeIR(ERR.TYPED_WITH_INDEX)]],
      ['local.set', `$${c}`, ['call', '$__typed_slice_rt', ptr,
        ['i32.const', 0], ['local.get', `$${len}`], ['i32.const', 1]]],
      ['drop', ['call', '$__typed_set_idx', ['i64.reinterpret_f64', ['local.get', `$${c}`]],
        ['local.get', `$${idx}`], ['local.get', `$${v}`]]],
      ['local.get', `$${c}`]], 'f64')
  }

  // .subarray(begin, end) — a zero-copy VIEW sharing the receiver's buffer (writes alias,
  // NOT a copy). Builds the 16-byte descriptor [byteLen][dataOff][parentOff] and tags the
  // TYPED ptr with aux|view, exactly like new TypedArray(buffer, byteOffset, length).
  ctx.core.emit['.typed:subarray'] = (arr, ...args) => {
    setLinkDemand('typedView')  // zero-copy view aliases the receiver — covers inline `a.subarray(1)[i]=…` the bound-decl path in analyze.js misses
    // no end given: a view of a view that tracks its buffer tracks it too
    const endAbsent = args[1] === undefined || isUndefinedNode(args[1])
    const r = resolveElem(arr)
    const receiver = asF64(emit(arr)), positions = positionArgs(args)
    if (!r) {
      // Elem type / view-ness not statically known (owned→view reassigned binding).
      // Dispatch off the runtime aux byte instead of crashing on empty IR.
      inc('__subarray')
      const arrT = temp('tura'), len = tempI32('turl')
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${arrT}`, receiver],
        ...positions.setup,
        ['local.set', `$${len}`, ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${arrT}`]]]],
        ['call', '$__subarray', ['i64.reinterpret_f64', ['local.get', `$${arrT}`]],
          positions.index(0), positions.index(1, ['local.get', `$${len}`]), ['i32.const', rz() && endAbsent ? 0 : 1]]], 'f64')
    }
    const { et, isView, name } = r
    const shift = SHIFT[et]
    const viewAux = typedAux(name, true)
    const arrL = temp('tua'), srcOff = tempI32('tuo'), data = tempI32('tud'), root = tempI32('tur')
    const len = tempI32('tul'), lo = tempI32('tulo'), hi = tempI32('tuhi'), n = tempI32('tun'), desc = tempI32('tude')
    inc('__clamp_idx')
    const off4 = (o) => ['i32.load', ['i32.add', ['local.get', `$${srcOff}`], ['i32.const', o]]]
    // A start of literal zero clamps to zero for every length.
    const start = positions.index(0)
    const lower = start[0] === 'i32.const' && start[1] === 0 ? start : ['call', '$__clamp_idx', start, ['local.get', `$${len}`]]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${arrL}`, receiver],
      ...positions.setup,
      ['local.set', `$${srcOff}`, typedBase(typed(['local.get', `$${arrL}`], 'f64'))],
      ['local.set', `$${data}`, typedDataAddr(typed(['local.get', `$${arrL}`], 'f64'), isView)],
      ['local.set', `$${root}`, isView == null
        ? anyView(typed(['local.get', `$${arrL}`], 'f64'), (base, view) => ['select', ['i32.load', ['select', ['i32.add', base(), ['i32.const', 8]], ['i32.const', 0], view()]], base(), view()])
        : isView ? off4(8) : ['local.get', `$${srcOff}`]],
      ['local.set', `$${len}`, typedLen(typed(['local.get', `$${arrL}`], 'f64'), et, isView)],
      ['local.set', `$${lo}`, lower],
      ['local.set', `$${hi}`, ['call', '$__clamp_idx', positions.index(1, ['local.get', `$${len}`]), ['local.get', `$${len}`]]],
      ['local.set', `$${n}`, ['select',
        ['i32.sub', ['local.get', `$${hi}`], ['local.get', `$${lo}`]], ['i32.const', 0],
        ['i32.gt_s', ['local.get', `$${hi}`], ['local.get', `$${lo}`]]]],
      ['local.set', `$${desc}`, ['call', '$__alloc', ['i32.const', 16]]],
      ['i32.store', ['local.get', `$${desc}`], ['i32.shl', ['local.get', `$${n}`], ['i32.const', shift]]],
      ['i32.store', ['i32.add', ['local.get', `$${desc}`], ['i32.const', 4]],
        ['i32.add', ['local.get', `$${data}`], ['i32.shl', ['local.get', `$${lo}`], ['i32.const', shift]]]],
      ['i32.store', ['i32.add', ['local.get', `$${desc}`], ['i32.const', 8]], ['local.get', `$${root}`]],
      ...(rz() ? [['i32.store', 'offset=12', ['local.get', `$${desc}`], !endAbsent || isView === false ? ['i32.const', 0]
        : isView ? tracksIR(['i32.load', 'offset=12', ['local.get', `$${srcOff}`]])
        : ['if', ['result', 'i32'], ['i32.ne', ['local.get', `$${root}`], ['local.get', `$${srcOff}`]],
          ['then', tracksIR(['i32.load', 'offset=12', ['local.get', `$${srcOff}`]])], ['else', ['i32.const', 0]]]]]
        : worded() ? [['i32.store', 'offset=12', ['local.get', `$${desc}`], ['i32.const', 0]]] : []),
      mkPtrIR(PTR.TYPED, viewAux, ['local.get', `$${desc}`])], 'f64')
  }

  ctx.core.emit['.typed:subarray'].argc = 3

  // === ES2026 Uint8Array base64/hex codecs ===
  // Kernels live in module/string.js (byte↔text is string domain); these
  // emitters wire the typed-array surface: u8.toBase64()/toHex()/setFrom*()
  // and the Uint8Array.fromBase64/fromHex statics. Options are compile-time
  // literals (jz doctrine: no per-call option-bag parsing) — alphabet
  // 'base64'|'base64url', omitPadding, and lastChunkHandling:'loose' (the
  // default; other modes are rejected with a clean error).
  const codecOpts = (node, method, allowPad) => {
    let url = 0, pad = 1
    if (node === undefined) return { url, pad }
    if (!Array.isArray(node) || node[0] !== '{}')
      err(`${method} options must be a literal object — jz resolves codec options at compile time`)
    // prepared literals arrive as ['{}'|'{', ...entries] (entries may also ride
    // a single ','/';' wrapper node)
    const entries = node.length === 2 && Array.isArray(node[1]) && (node[1][0] === ',' || node[1][0] === ';')
      ? node[1].slice(1) : node.slice(1).filter(e => e != null)
    const lit = (v) => Array.isArray(v) && v[0] === 'str' ? v[1]
      : Array.isArray(v) && v[0] === 'bool' ? !!v[1]
      : Array.isArray(v) && v[0] == null ? v[1] : undefined
    for (const it of entries) {
      if (!Array.isArray(it) || it[0] !== ':') err(`${method} options must use literal keys and values`)
      const k = typeof it[1] === 'string' ? it[1] : Array.isArray(it[1]) && it[1][0] === 'str' ? it[1][1] : null
      const v = lit(it[2])
      if (k === 'alphabet') {
        if (v === 'base64url') url = 1
        else if (v !== 'base64') err(`${method}: unknown alphabet ${JSON.stringify(v)} — 'base64' or 'base64url'`)
      } else if (k === 'omitPadding' && allowPad) pad = v ? 0 : 1
      else if (k === 'lastChunkHandling') {
        if (v !== 'loose') err(`${method}: only lastChunkHandling:'loose' (the default) is supported`)
      } else err(`${method}: unsupported option '${k}'`)
    }
    return { url, pad }
  }

  // {read, written} result record for setFromBase64/setFromHex — a one-shot
  // dictionary (HASH) object, same shape TextEncoder.encodeInto returns.
  const readWrittenHash = (rwIR) => {
    inc('__hash_new', '__hash_set')
    const rw = tempI64('sfrw'), h = temp('sfh')
    const hI64 = ['i64.reinterpret_f64', ['local.get', `$${h}`]]
    const field = (hi) => ['i64.reinterpret_f64', ['f64.convert_i32_s',
      ['i32.wrap_i64', hi ? ['i64.shr_u', ['local.get', `$${rw}`], ['i64.const', 32]] : ['local.get', `$${rw}`]]]]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${rw}`, rwIR],
      ['local.set', `$${h}`, ['call', '$__hash_new']],
      ['local.set', `$${h}`, ['f64.reinterpret_i64',
        ['call', '$__hash_set', hI64, asI64(emit(['str', 'read'])), field(true)]]],
      ['local.set', `$${h}`, ['f64.reinterpret_i64',
        ['call', '$__hash_set', hI64, asI64(emit(['str', 'written'])), field(false)]]],
      ['local.get', `$${h}`]], 'f64')
  }

  const emitToBase64 = (arr, opts) => {
    const { url, pad } = codecOpts(opts, 'toBase64', true)
    ctx.runtime.throws = true
    inc('__u8_data', '__b64_enc', '__len')
    const t = temp('tb64')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${t}`, asF64(emit(arr))],
      ['call', '$__b64_enc',
        ['call', '$__u8_data', ['i64.reinterpret_f64', ['local.get', `$${t}`]]],
        ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${t}`]]],
        ['i32.const', url], ['i32.const', pad]]], 'f64')
  }
  ctx.core.emit['.typed:toBase64'] = ctx.core.emit['.toBase64'] = emitToBase64

  const emitToHex = (arr) => {
    ctx.runtime.throws = true
    inc('__u8_data', '__hex_enc', '__len')
    const t = temp('thex')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${t}`, asF64(emit(arr))],
      ['call', '$__hex_enc',
        ['call', '$__u8_data', ['i64.reinterpret_f64', ['local.get', `$${t}`]]],
        ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]]], 'f64')
  }
  ctx.core.emit['.typed:toHex'] = ctx.core.emit['.toHex'] = emitToHex

  const emitSetFromBase64 = (arr, str, opts) => {
    const { url } = codecOpts(opts, 'setFromBase64', false)
    ctx.runtime.throws = true
    inc('__b64_set')
    return readWrittenHash(['call', '$__b64_set', asI64(emit(arr)), asI64(emit(str)), ['i32.const', url]])
  }
  ctx.core.emit['.typed:setFromBase64'] = ctx.core.emit['.setFromBase64'] = emitSetFromBase64

  const emitSetFromHex = (arr, str) => {
    ctx.runtime.throws = true
    inc('__hex_set')
    return readWrittenHash(['call', '$__hex_set', asI64(emit(arr)), asI64(emit(str))])
  }
  ctx.core.emit['.typed:setFromHex'] = ctx.core.emit['.setFromHex'] = emitSetFromHex

  ctx.core.emit['Uint8Array.fromBase64'] = (str, opts) => {
    const { url } = codecOpts(opts, 'fromBase64', false)
    ctx.runtime.throws = true
    setLinkDemand('typedarray')
    inc('__b64_from')
    return typed(['call', '$__b64_from', asI64(emit(str)), ['i32.const', url]], 'f64')
  }

  ctx.core.emit['Uint8Array.fromHex'] = (str) => {
    ctx.runtime.throws = true
    setLinkDemand('typedarray')
    inc('__hex_from')
    return typed(['call', '$__hex_from', asI64(emit(str))], 'f64')
  }

  // Where the program resizes buffers, each %TypedArray%.prototype method
  // validates its receiver first (ValidateTypedArray, `$__ta_valid`): a view its
  // buffer ends before throws where it would act on no elements. An element
  // read or write and subarray take such a view as empty, as JavaScript does.
  // (and the generic ones a typed receiver takes: its iterators)
  const SHARED = new Set(['.keys', '.values', '.entries'])
  for (const name of Object.keys(ctx.core.emit)) {
    if (!(name.startsWith('.typed:') || SHARED.has(name)) || name === '.typed:[]' || name === '.typed:[]=' || name === '.typed:subarray') continue
    const method = ctx.core.emit[name]
    const validated = (arr, ...args) => {
      if (!rz()) return method(arr, ...args)
      const ctor = plannedTypedStorageCtor(ctx, arr)
      // an owned typed array, or a receiver of another kind, has no buffer to end before it
      if (ctor?.startsWith('new.') && !ctor.endsWith('view')) return method(arr, ...args)
      const vt = valTypeOf(arr)
      if (vt && vt !== VAL.TYPED) return method(arr, ...args)
      // The receiver, then the arguments, before the check, as JavaScript
      // evaluates them before the call: a name or a literal reads again, a
      // callback stays the method's to inline, any other expression is held.
      const held = [], aliased = [], view = ctx.summary?.at(ctx.func.current)
      const stay = (n) => n == null || typeof n === 'string' || isSideEffectFree(n) || Array.isArray(n) && n[0] === '=>'
      const hold = (n) => {
        if (stay(n)) return n
        const t = temp('tav')
        held.push(['local.set', `$${t}`, asF64(emit(n))])
        copyReceiverFacts(n, t)
        view?.alias(t, n, false); aliased.push(t)
        return t
      }
      let ir = null, recv = arr
      try { recv = hold(arr); const given = args.map(hold); ir = method(recv, ...given) }
      finally { for (const t of aliased) view.unalias(t) }
      if (ir == null) return ir
      ctx.runtime.throws = true
      inc('__ta_valid')
      const check = ['call', '$__ta_valid', ['i64.reinterpret_f64', recv === arr ? asF64(emit(recv)) : ['local.get', `$${recv}`]]]
      return behind([...held, check], ir)
    }
    validated.argc = method.argc ?? method.length   // the arguments the dispatch hands it (ctx.js emitArity)
    ctx.core.emit[name] = validated
  }
}
