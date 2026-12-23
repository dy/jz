// Unsigned word values must saturate as positive positions, never unwrap to a negative signed word.
//
// A hot runtime helper answers its common case in a head small enough for V8's inliner and leaves
// the rest to a tail, as `__rem` leaves its long division to `__rem_div` (`module/core.js`): V8
// inlines a wasm callee of at most 500 bytes, ranked by call count, within a budget that grows with
// the caller (about a tenth of a large caller's size), so a helper of several hundred bytes, or a
// chain of them, stays a call in a hot loop. Each tail is the helper's whole old body, pinned out
// of line (`optimize/watr-tail.js` `OUT_OF_LINE`) against watr's single-caller inliner; the size
// tier (`leanRuntime`) links that body alone under the helper's name.

import { numericArraysOn } from '../src/compile/numeric-arrays.js'
import { OPTF } from '../src/ctx.js'
import print from 'watr/print'
/**
 * Core module — NaN-boxing, bump allocator, property dispatch.
 *
 * Foundation for all heap types. Every module depends on this.
 * NaN-boxing: see LAYOUT in src/ctx.js for the canonical bit layout.
 *
 * Auto-included by array/object/string modules.
 *
 * @module core
 */

import { typed, asF64, asI32, asI64, NULL_NAN, UNDEF_NAN, TOMB_NAN, FALSE_NAN, TRUE_NAN, temp, tempI32, usesDynProps, isBoundName, ptrOffsetIR, ptrTypeEq, boxedPtrTypeEq, isNullish, isUndef, valKindToPtr, undefExpr, cloneIR, boxBigInt, unboxBigInt, deferBigintBox, isPlanTaggedBigint, throwTypeErrorIR, throwCodeIR, valueTruthyIR, numberNanIR, numberCarrierIR } from '../src/ir.js'
import { emit, emitReference, emitIdentitySafe, storedValue, deps, general, wat } from '../src/bridge.js'
import { valTypeOf, shapeOf, hasAmbiguousBoolMerge } from '../src/kind.js'
import { ACCESSOR_GET, COMPARE_OPS, isBrand, isArrayIndexKey } from '../src/ast.js'
import { PROMISE_KEYS } from '../src/std/async.js'
import { classAccessor, classMethodValue, classHasMember, noOwnProps } from '../src/compile/emit/class-dispatch.js'
import { copyReceiverFacts, isPresentArrayElement } from '../src/compile/emit/shared.js'
import { restViewLength } from '../src/compile/rest-view.js'
import { inlineArraySid, inlineArrayUnion } from '../src/static.js'
import { packedI32, structInline } from '../src/abi/index.js'
import { VAL, lookupValType, repOf } from '../src/reps.js'
import { ctx, err, inc, warnDeopt, holds, exprText, PTR, LAYOUT, HEAP, FORWARDING_MASK, emitArity, followForwardingWat, declGlobal, registerGetter, setLinkDemand } from '../src/ctx.js'
import { ptrOffsetFwdWat, deletedMaskWat, SYMBOL_MIN, HIDDEN_PROPERTY_SEQ, ssoBitI64Hex, numTypedWat, numTypedBytesWat, numTypedBytesRzWat, numTypedElemWat, ptrIsWat, ptrTagWat } from '../layout.js'
import { nanPrefixHex, nanPrefixMaskHex, OBJECT_SCHEMA_HI_MASK, objectSchemaGuardHex, TYPED_ELEM_BIGINT_FLAG, DATA_VIEW_FLAG, i64Hex, ARRAY_RAW } from '../layout.js'
import { schemaValueIR, initSchema } from './schema.js'
import { strHashLiteral, heapResetWat, durableLenLogIR, durableArrSnapIR, LENGTH_SSO_I64, MAP_ENTRY, collectionLaneBytes, stringIndexWat } from './collection.js'
import { hasDurableReset } from './collection/durable.js'
import { ordUsedAddrWat } from './collection/ordered.js'
import { eqIdentityChain } from '../layout-kinds.js'
import { registerF16 } from './core/f16.js'
import { registerErrorClasses, throwCodeWat, throwCodeName, requireReceiverWat, throwHelperName } from './core/error-object.js'
import { registerDurableLog } from './core/durable-log.js'
import { symbolFork } from './symbol.js'
import { registerReach, registerIterRelease, reachOn, belowLog, REACH_DEPS } from './core/reach.js'
import { registerCompact, COMPACT_DEPS, compactOn, declarePin } from './core/compact.js'
import { hasExternalIngress, mayHoldHostValue } from '../src/compile/func-exports.js'
import { arrayRecordSlot } from '../src/compile/array-records.js'
import { representationProgramHasBigint } from '../src/compile/representation-plan.js'
import { liftedPropOf } from '../src/compile/analyze/func-namespaces.js'
import { errorCodeLiteral, ERR } from '../err-codes.js'
import { hasTag, isNullable, onlyMissing, K, NUMBER, tagOf as summaryTagOf, core as summaryCore, primitiveLacks } from '../src/summary/kind.js'
import { unbounded, unboundedPresent } from '../src/summary/contract.js'
import { kindInBounds } from '../src/type/canonical-bounds.js'
import { sidecarOverride } from '../src/compile/emit/own-method.js'
import { markField, markHeader } from '../src/ir/mem-alias.js'

const NAN_BITS = nanPrefixHex()
// The RangeError of an allocation linear memory cannot hold: the code goes to
// the marker the host decodes (interop.js decodeThrown), then the throw.
export const HEAP_EXHAUSTED_THROW = `(global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.HEAP_EXHAUSTED)})))
  (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.HEAP_EXHAUSTED)}))`

// Element count from a validated TYPED offset and decoded aux bits.
// Views carry byte length in their descriptor; DataView has no indexed elements.
// Where the program resizes buffers, a view's buffer bounds it (layout.js numTypedBytesRzWat).
const typedLengthWat = () => `(if (result i32) (i32.and (local.get $aux) (i32.const ${DATA_VIEW_FLAG}))
  (then (i32.const 0))
  (else (i32.shr_u
    ${ctx.features.resizable ? numTypedBytesRzWat : `(i32.load (select (local.get $off) (i32.sub (local.get $off) (i32.const 8))
      (i32.and (local.get $aux) (i32.const 8))))`}
    (call $__typed_shift (i32.and (local.get $aux) (i32.const 7))))))`
// A view's length helper, where those bodies call it.
const VIEW_DEPS = () => ctx.features.resizable ? ['__view_bytes'] : []
const typedBytesWat = () => ctx.features.resizable ? numTypedBytesRzWat : numTypedBytesWat

// A typed array may reach the runtime: the program makes one or takes one from its host.
const typedLinked = () => ctx.linkDemand.typedarray || ctx.linkDemand.external
// The size tier links each headed helper as its one whole body (the head is speed for size).
const leanRuntime = () => !!ctx.transform.optimize?.leanRuntime

// The dependencies of the headed helpers' whole bodies (their tails, or the helper itself at
// the size tier) and of the read's head.
const LEN_DEPS = ['__typed_shift', '__ptr_offset', '__ptr_offset_fwd']
const TYPED_IDX_TAIL_DEPS = () => ['__typed_shift', '__ptr_offset_fwd', '__arr_value', arrCellHelper(), ...(ctx.linkDemand.f16 ? ['__f16_to_f64'] : [])]
const TYPED_IDX_TAGGED_DEPS = ['__typed_idx', '__typed_data', '__len', '__ptr_type', '__ptr_aux', '__alloc', '__mkptr']
const typedIdxDeps = () => !typedLinked() ? ['__len', '__ptr_offset', '__ptr_offset_fwd', '__arr_value', arrCellHelper()]
  : leanRuntime() ? TYPED_IDX_TAIL_DEPS() : ['__typed_idx_tail', '__ptr_offset_fwd', '__arr_value', arrCellHelper()]

// The most eight-byte slots an array holds, 2^29 - 1024: its 16-byte header and
// slots are a size under 2^32 - 4104 bytes, which __alloc's wraparound test
// answers exactly whatever its placement gap. Every length or capacity of an
// array is held to it where it comes in (`__dense_check`: new Array, a length
// store, an index store and the grow, a length taken from a typed array or a
// string, a parse or a regex split that doubles its room; Array.from's own), so
// the shared allocators need no test of their own; JavaScript's sparse arrays
// reach 2^32 - 1 (README: no holes).
export const DENSE_MAX = 0x1ffffc00
// The most slots a hash table takes (`__table_check`), each at most 32 bytes:
// 2^26, under 2^31 bytes. A rehash past it needs the old table besides, more
// than wasm32's memory holds.
export const TABLE_MAX = 0x4000000

// An element of the array `$ptr` as a value (`load` its cell): where the program
// keeps an array's elements raw (compile/numeric-arrays.js) `__arr_cell` reads
// the pointer's aux first, so that no Number's bits read as a hole.
export const arrCellHelper = () => numericArraysOn() ? '__arr_cell' : '__arr_value'
export const arrCellWat = (load) => numericArraysOn() ? `(call $__arr_cell (local.get $ptr) ${load})` : `(call $__arr_value ${load})`

// The element read's head (layout.js numTypedWat): an array's element in bounds,
// behind any forwarding, and a numeric typed array's, each by its own load. A
// missing index, a BigInt element or any other receiver falls through to the
// helper's tail. Reads `$ptr $i`; locals `$off $aux $et $s`.
// A float element read for a generic value (an open receiver's): its NaN the one NaN,
// no box's bits (ir/sentinels.js canonicalNumberIR). `$fv` an f64 local of the reader.
const canonElemWat = (x) => `(select (f64.const nan) (local.tee $fv ${x}) (f64.ne (local.get $fv) (local.get $fv)))`
const elemReadHeadWat = () => {
  const load = (x) => `(if (result i32) (i32.eq (local.get $s) (i32.const 2))
              (then (i32.load (local.get $off)))
              (else (if (result i32) (local.get $s)
                (then (i32.load16_${x} (local.get $off)))
                (else (i32.load8_${x} (local.get $off))))))`
  return `(if (i32.and ${ptrIsWat(PTR.ARRAY)} (i32.ge_u (local.tee $off (i32.wrap_i64 (local.get $ptr))) (i32.const 8)))
      (then
        ${followForwardingWat('$off', { lowGuard: false })}
        (if (i32.lt_u (local.get $i) (i32.load (i32.sub (local.get $off) (i32.const 8))))
          (then (return ${arrCellWat('(f64.load (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 3))))')})))))
    ${numTypedElemWat(`(return (if (result f64) (i32.ge_u (local.get $et) (i32.const 6))
              (then ${canonElemWat(`(if (result f64) (i32.and (local.get $et) (i32.const 1))
                (then (f64.load (local.get $off)))
                (else (f64.promote_f32 (f32.load (local.get $off)))))`)})
              (else (if (result f64) (i32.and (local.get $et) (i32.const 1))
                (then (f64.convert_i32_u ${load('u')}))
                (else (f64.convert_i32_s ${load('s')}))))))`, ctx.features.resizable)}`
}

// A never-relocated (neverGrown) or own-name-current (ownCurrent) array binding
// always holds the live pointer: its base is the raw offset, no forwarding follow
// (scanObjectArrayFacts, module/array.js currentBinding for the reader).
const liveArrayBinding = (name) => {
  const r = ctx.func.localReps?.get(name)
  return r?.neverGrown === true || r?.ownCurrent === true
}
const arrayBaseIR = (obj) => typeof obj === 'string' && liveArrayBinding(obj)
  ? ['i32.wrap_i64', ['i64.and', ['i64.reinterpret_f64', asF64(emit(obj))], ['i64.const', LAYOUT.OFFSET_MASK]]]
  : ptrOffsetIR(asF64(emit(obj)), VAL.ARRAY)

export default (ctx) => {
  const lane = collectionLaneBytes()
  // the length dispatchers' whole bodies (`__length.value` reads a property arm, `__length` its Number)
  const LENGTH_VALUE_DEPS = () => ['__str_len', '__len', '__throw_property_nullish',
    ...lengthPropDeps()]
  const LENGTH_DEPS = ['__str_len', '__len', '__throw_property_nullish', '__length_prop_num']
  deps({
    __same_ref: () => [leanRuntime() ? '__ptr_offset' : '__ptr_offset_fwd'],
    __eq: () => ['__str_eq', '__ptr_type', '__is_nullish', '__same_ref', ...(representationProgramHasBigint(ctx) ? ['__bigint_eq', '__ptr_offset'] : []),
      ...(ctx.core.stdlib['__to_num'] ? ['__to_num'] : []), ...(ctx.core.stdlib['__to_str'] ? ['__is_object', '__to_prim_dflt'] : [])],
    __to_prim_dflt: ['__ptr_type', '__ptr_aux', '__to_str'],
    __to_prim_num: ['__ptr_type', '__ptr_aux', '__to_str'],
    __cmp: () => ['__is_object', '__ptr_type', '__ptr_aux', '__to_prim_num', '__is_str_key', '__str_cmp', '__to_num', ...(representationProgramHasBigint(ctx) ? ['__is_bigint_box', '__cmp_i64', '__cmp_bigint_with', '__ptr_offset'] : [])],
    __cmp_bigint_with: ['__to_num', '__is_str_key', '__str_to_bigint', '__cmp_i64', '__cmp_i64_num'],
    __is_bigint_box: ['__ptr_type'],
    __cmp_i64_num: ['__cmp_i64'],
    __add_slow: () => ['__ptr_type', '__is_object', '__to_prim_dflt', '__is_str_key', '__str_concat_fresh',
      ...(representationProgramHasBigint(ctx) ? ['__box_bigint', '__ptr_offset'] : [])],
    __eq_strict: ['__str_eq', '__ptr_type', '__ptr_offset', '__same_ref'],
    __eq_num: () => ['__ptr_type', ...(representationProgramHasBigint(ctx) ? ['__bigint_eq_num', '__ptr_offset'] : []), ...(ctx.core.stdlib['__to_num'] ? ['__to_num'] : []), ...(ctx.core.stdlib['__to_str'] ? ['__is_object', '__to_prim_dflt'] : [])],
    __typeof: ['__ptr_type', '__is_nullish'],
    __len: () => [...(leanRuntime() ? LEN_DEPS : ['__len_tail', '__ptr_offset_fwd']), ...VIEW_DEPS()],
    __len_tail: () => [...LEN_DEPS, ...VIEW_DEPS()],
    __cap: () => ['__typed_shift', '__ptr_type', '__ptr_offset', '__ptr_aux', ...VIEW_DEPS()],
    __typed_data: ['__ptr_aux'],
    __arr_value: [],
    __arr_cell: [],
    __typed_idx: () => [...typedIdxDeps(), ...VIEW_DEPS()],
    __typed_idx_tail: () => [...TYPED_IDX_TAIL_DEPS(), ...VIEW_DEPS()],
    __typed_idx_tagged: () => [...(leanRuntime() ? TYPED_IDX_TAGGED_DEPS : ['__typed_idx_tagged_tail', '__ptr_offset_fwd', '__arr_value', arrCellHelper()]), ...VIEW_DEPS()],
    __typed_idx_tagged_tail: () => [...TYPED_IDX_TAGGED_DEPS, ...VIEW_DEPS()],
    __box_bigint: ['__alloc', '__mkptr'],
    __ptr_offset: ['__ptr_offset_fwd'],
    __esc_val: () => ['__esc_at', ...(reachOn() ? ['__root'] : [])],
    __esc_elem: () => ['__esc_at', ...(reachOn() ? ['__root'] : [])],
    __esc_put: ['__esc_new', '__esc_val'],
    __esc_put_elem: ['__esc_new', '__esc_elem'],
    ...REACH_DEPS,
    ...COMPACT_DEPS,
    __ptr_offset_fwd: [],
    __is_str_key: ['__ptr_type'],
    __is_truthy: () => representationProgramHasBigint(ctx) ? ['__ptr_type', '__ptr_offset'] : [],
    __str_len: ['__ptr_type', '__ptr_offset', '__ptr_aux'],
    // '__durable_fwd_log'/'__durable_arr_snap' are explicit edges (mirrors
    // array.js's arrayGrowDeps comment): __set_len's body calls durableLenLogIR
    // (TYPED/HASH/SET/MAP branch — in-place, non-relocating length-write heal)
    // and durableArrSnapIR (ARRAY branch — pop()'s len-1 write, header+data heal)
    // directly. resolveIncludes' scan finds both calls in the hosted compiler as in the
    // native one; test/self-compile-includes.js requires the '__durable_fwd_log' edge besides.
    __set_len: () => ['__ptr_offset_fwd', ...(hasDurableReset() ? ['__durable_fwd_log', '__durable_arr_snap'] : [])],
    // Property-fallback arm (`.length` as an ordinary own key on OBJECT/HASH
    // receivers) needs the dyn dispatcher — but only when the program can even
    // HOLD such a property (a schema'd object or dyn/hash machinery exists);
    // string/array-only programs keep the lean undefined arm.
    '__length.value_tail': () => LENGTH_VALUE_DEPS(),
    __length_tail: LENGTH_DEPS,
    '__length.value': () => [...(leanRuntime() ? LENGTH_VALUE_DEPS() : ['__length.value_tail', '__ptr_offset_fwd', '__str_len']), ...VIEW_DEPS()],
    __length: () => [...(leanRuntime() ? LENGTH_DEPS : ['__length_tail', '__ptr_offset_fwd', '__str_len']), ...VIEW_DEPS()],
    __length_prop_num: () => ['__to_num',
      ...lengthPropDeps()],
    // the long division is its own function, the common case answered inline
    __rem: () => leanRuntime() ? [] : ['__rem_div'],
    __rem_v: ['__rem'],
    __alloc: ['__memgrow'],
    __alloc_hdr: ['__alloc'],
    __alloc_hdr_n: ['__alloc'],
    __hash_keys_ro: ['__ptr_offset', '__prop_order', '__alloc_hdr', '__mkptr'],
    __coll_order: ['__alloc'],
    __own_order: () => ['__alloc', '__order_sort', '__is_str_key', ...(ctx.core.stdlib['__char_at'] ? ['__str_index_key'] : [])],
    __prop_order: () => ['__alloc', '__order_sort', '__is_str_key', ...(ctx.core.stdlib['__char_at'] ? ['__str_index_key'] : [])],
    __order_sort: ['__alloc'],
    __str_index_key: ['__str_length'],
    // Durable-receiver global-table merge (see __obj_clone's body) pulls in
    // __ihash_get_local/__is_nullish only when collection.js's dyn-props
    // machinery is actually part of this build (mirrors json.js's __json_obj
    // and array.js's needsArrayDynMove-gated deps thunks).
    __obj_clone: () => ['__ptr_type', '__ptr_aux', '__ptr_offset', '__len', '__cap', '__alloc_hdr', '__alloc_hdr_n', '__mkptr',
      ...(ctx.scope.globals.has('__dyn_props') ? ['__ihash_get_local', '__is_nullish'] : [])],
    __durable_fwd_log: ['__alloc'],
    __durable_fwd_heal: [],
    // (the inline site lowers the flag after the call: module/collection/durable.js durableArrSnapNode)
    __durable_arr_snap: () => ['__alloc', ...(ctx.scope.globals.has('__esc') ? ['__esc_at'] : [])],
    __durable_obj_snap: () => ['__alloc', ...(ctx.scope.globals.has('__esc') ? ['__esc_at'] : [])],
    __durable_cell_snap: ['__durable_obj_snap'],
    __durable_tbl_snap: ['__durable_words_snap'],
    __durable_words_snap: () => ['__alloc', ...(ctx.scope.globals.has('__esc') ? ['__esc_at'] : [])],
    __durable_arr_heal: () => ctx.core.includes.has('__durable_obj_snap') ? ['__is_eph_bits'] : [],
    __is_eph_bits: [],
    __heap_mark: [],
    __heap_large: [],
    __park_begin: ['__memgrow'],
    __park_room: [],
    __park_take: [],
    __park_write_u8: ['__park_room'],
    __park_write_u32: ['__park_room'],
    __park_write_f64: ['__park_room'],
    __park_write_i64: ['__park_room'],
    __park_write_str: ['__park_room', '__str_length', '__str_copy'],
    __park_finish: [],
    __park_read_u8: ['__park_take'],
    __park_read_u32: ['__park_take'],
    __park_read_f64: ['__park_take'],
    __park_read_i64: ['__park_take'],
    __park_read_str: ['__park_take', '__alloc', '__mkptr', '__sso_norm'],
    __park_rewind: ['__clear'],
    __park_mark: [],
    __durable_state: [],
    __park_enter: [],
    __park_low_enter: [],
    __park_base_enter: [],
    __park_safe: [],
    __esc_get: [],
    __park_worth: [],
    __park_end: [],
    __heap_since: [],
    __park_write_ref: ['__park_room'],
    __park_read_ref: ['__park_take'],
    __park_write_bytes: ['__park_room'],
    __park_read_bytes: ['__park_take'],
    __park_rewind_to: ['__durable_state'],
    __gc_phase: ['__gc_begin', '__gc_push', '__gc_walk', '__gc_fwd', '__gc_move'],
  })

  ctx.core.stdlib['__is_nullish'] = `(func $__is_nullish (param $v i64) (result i32)
    (i32.or
      (i64.eq (local.get $v) (i64.const ${NULL_NAN}))
      (i64.eq (local.get $v) (i64.const ${UNDEF_NAN}))))`

  ctx.core.stdlib['__arr_value'] = `(func $__arr_value (param $v f64) (result f64)
    (select (f64.const nan:${UNDEF_NAN}) (local.get $v)
      (i64.eq (i64.reinterpret_f64 (local.get $v)) (i64.const ${TOMB_NAN}))))`
  // An element of the array \`ptr\` as a value: a hole reads undefined, unless
  // the array keeps raw Numbers (its aux ARRAY_RAW, compile/numeric-arrays.js),
  // which holds none, so that no Number's bits read as one.
  // (its own test, not a call of __arr_value: a select runs both its arms, and
  // spliced into a loop the call stayed one an element)
  ctx.core.stdlib['__arr_cell'] = `(func $__arr_cell (param $ptr i64) (param $v f64) (result f64)
    (select (f64.const nan:${UNDEF_NAN}) (local.get $v)
      (i32.and
        (i64.eq (i64.reinterpret_f64 (local.get $v)) (i64.const ${TOMB_NAN}))
        (i32.eqz (i32.wrap_i64 (i64.and (i64.shr_u (local.get $ptr) (i64.const 32)) (i64.const ${ARRAY_RAW})))))))`

  // "$x holds a PTR.BIGINT box": a NaN-box with the BIGINT tag. The NaN test
  // comes first, as everywhere (a Number's bits spell any tag: 12.0 reads
  // BIGINT), so the content arm below never dereferences a Number. $fa/$fb
  // are read after __eq's boolean conversion, and an atom is not a box.
  const isBox = (f, t) => `(i32.and (f64.ne (local.get $${f}) (local.get $${f})) (i32.eq (local.get $${t}) (i32.const ${PTR.BIGINT})))`
  // Exactly one operand is a box. Only a program that can hold a box links
  // the arm; the plan boxes every BigInt that reaches a dynamic edge, so the
  // partner's raw f64 is a genuine Number.
  const oneBox = () => `(i32.ne ${isBox('fa', 'ta')} ${isBox('fb', 'tb')})`
  // Loose `==` with a BigInt on one side (IsLooselyEqual steps 8-14: a Number
  // mathematically, a boolean as 0 or 1, a string through StringToBigInt).
  // The partner's own bits go to __bigint_eq ($a/$b, not the converted
  // $fa/$fb): it reads the boolean atoms itself.
  const bigintMixedArm = () => representationProgramHasBigint(ctx) ? `
            (if ${oneBox()}
              (then (return
                (if (result i32) ${isBox('fa', 'ta')}
                  (then (call $__bigint_eq (i64.load (call $__ptr_offset (local.get $a))) (local.get $b)))
                  (else (call $__bigint_eq (i64.load (call $__ptr_offset (local.get $b))) (local.get $a)))))))` : ''

  // Two boxes of one growable value (ARRAY/HASH/SET/MAP, layout.js
  // FORWARDING_MASK): a reference taken before the value grew and moved holds
  // the old offset, whose header forwards to the new one. One value has one
  // high word (tag and aux) and one live offset. Reached only where the bits
  // differ (identity's fast path is bit equality).
  // Two live headers are two values: only a stub (cap -1) forwards, followed
  // inline (the size tier calls the forwarding reader).
  ctx.core.stdlib['__same_ref'] = () => `(func $__same_ref (param $a i64) (param $b i64) (result i32)
    (local $x i32) (local $y i32)
    (if (i64.ne (i64.shr_u (local.get $a) (i64.const 32)) (i64.shr_u (local.get $b) (i64.const 32)))
      (then (return (i32.const 0))))
    (if (i32.eqz (i32.and
          (i32.shl (i32.const 1) (i32.wrap_i64 (i64.and (i64.shr_u (local.get $a) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
          (i32.const ${FORWARDING_MASK})))
      (then (return (i32.const 0))))
    ${ctx.transform.optimize?.leanRuntime ? `(i32.eq (call $__ptr_offset (local.get $a)) (call $__ptr_offset (local.get $b)))` : `
    (local.set $x (i32.wrap_i64 (i64.and (local.get $a) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $y (i32.wrap_i64 (i64.and (local.get $b) (i64.const ${LAYOUT.OFFSET_MASK}))))
    ${followForwardingWat('$x')}
    ${followForwardingWat('$y')}
    (i32.eq (local.get $x) (local.get $y))`})`
  // The arm of the dynamic comparisons that asks it, once $ta/$tb are read.
  const sameRefArm = () => `(if (i32.and (i32.shr_u (i32.const ${FORWARDING_MASK}) (local.get $ta)) (i32.eq (local.get $ta) (local.get $tb)))
              (then (return (call $__same_ref (local.get $a) (local.get $b)))))`

  ctx.core.stdlib['__eq'] = () => `(func $__eq (param $a i64) (param $b i64) (result i32)
    (local $fa f64) (local $fb f64) (local $ta i32) (local $tb i32)
    ;; Fast path: bit equality covers identical pointers AND interned/SSO strings (same content
    ;; → same bits). Numeric NaNs remain unequal even when their payloads match;
    ;; generic BigInts already use the ordinary tagged carrier.
    (if (result i32) (i64.eq (local.get $a) (local.get $b))
      (then (i32.eqz ${print(numberNanIR(['f64.reinterpret_i64', ['local.get', '$a']]))}))
      (else
        ;; Bits differ. JS loose ==: null == undefined is TRUE even though they're
        ;; bit-DISTINCT NaN-box sentinels (NULL_NAN ≠ UNDEF_NAN) — the fast bit-equality
        ;; check above can't catch it, and neither can the numeric/string paths below
        ;; (both operands read back as NaN, neither is a STRING pointer, so without this
        ;; check they fall through to the final "unequal" default). Checked before the
        ;; numeric path so a nullish/nullish pair never even computes fa/fb.
        (if (result i32)
          (i32.and (call $__is_nullish (local.get $a)) (call $__is_nullish (local.get $b)))
          (then (i32.const 1))
          (else
        ;; Numeric path covers -0/+0 and any normal numeric inequality.
        (local.set $fa (f64.reinterpret_i64 (local.get $a)))
        (local.set $fb (f64.reinterpret_i64 (local.get $b)))
        ;; A boolean beside a number converts (ToNumber: true is 1, false is 0),
        ;; as the static BOOL arm of \`==\` does.
        (if (i64.eq (local.get $a) (i64.const ${TRUE_NAN})) (then (local.set $fa (f64.const 1))))
        (if (i64.eq (local.get $a) (i64.const ${FALSE_NAN})) (then (local.set $fa (f64.const 0))))
        (if (i64.eq (local.get $b) (i64.const ${TRUE_NAN})) (then (local.set $fb (f64.const 1))))
        (if (i64.eq (local.get $b) (i64.const ${FALSE_NAN})) (then (local.set $fb (f64.const 0))))
        (if (result i32)
          (i32.and
            (f64.eq (local.get $fa) (local.get $fa))
            (f64.eq (local.get $fb) (local.get $fb)))
          (then (f64.eq (local.get $fa) (local.get $fb)))
          (else
            ;; At least one operand is a NaN-box (the && above failed). For both to
            ;; be strings BOTH must be NaN-boxed: tag bits are only meaningful on a
            ;; NaN-box, so a normal number whose exponent bits happen to alias the
            ;; STRING tag (e.g. ASCII content read as f64) must NOT route to __str_eq
            ;; — that would deref garbage. number-vs-string is simply false.
            (local.set $ta (i32.wrap_i64 (i64.and (i64.shr_u (local.get $a) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
            (local.set $tb (i32.wrap_i64 (i64.and (i64.shr_u (local.get $b) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
            ${ctx.core.stdlib['__to_num'] ? `;; IsLooselyEqual steps 6-7 (a boolean already read as its number above):
            ;; a number beside a string compares with ToNumber(string).
            (if (i32.and (f64.eq (local.get $fa) (local.get $fa)) (i32.eq (local.get $tb) (i32.const ${PTR.STRING})))
              (then (return (f64.eq (local.get $fa) (call $__to_num (local.get $b))))))
            (if (i32.and (f64.eq (local.get $fb) (local.get $fb)) (i32.eq (local.get $ta) (i32.const ${PTR.STRING})))
              (then (return (f64.eq (call $__to_num (local.get $a)) (local.get $fb)))))` : ''}
            ${ctx.core.stdlib['__to_str'] ? `;; steps 10-11: an object beside a string, number or boolean compares as its primitive
            (if (i32.and (call $__is_object (local.get $a))
                         (i32.and (i32.eqz (call $__is_object (local.get $b))) (i32.eqz (call $__is_nullish (local.get $b)))))
              (then (return (call $__eq (call $__to_prim_dflt (local.get $a)) (local.get $b)))))
            (if (i32.and (call $__is_object (local.get $b))
                         (i32.and (i32.eqz (call $__is_object (local.get $a))) (i32.eqz (call $__is_nullish (local.get $a)))))
              (then (return (call $__eq (local.get $a) (call $__to_prim_dflt (local.get $b))))))` : ''}
            ;; Object-to-primitive effects above still run beside a numeric NaN.
            (if (i32.or ${print(numberNanIR(['local.get', '$fa']))} ${print(numberNanIR(['local.get', '$fb']))})
              (then (return (i32.const 0))))${bigintMixedArm()}
            ${sameRefArm()}
            ;; CARRIER PROGRAM Slice 3 — registry-derived 'eq-identity' arm
            ;; (layout-kinds.js KIND_REGISTRY.BIGINT / FINDINGS[eq-identity]):
            ;; two independently-boxed BigInts compare by PAYLOAD content, not
            ;; pointer bits — the content-compare REF_EQ_KINDS' own comment
            ;; (src/compile/emit.js) already documents as the intent, closing
            ;; the gap where the promised fallback never existed.
            ${eqIdentityChain()}))))))))`

  // IsStrictlyEqual for the fully-dynamic case emitStrictEq delegates to:
  // identical bits (unless the number NaN), two Numbers by value (-0 is +0),
  // two BigInts or two strings by content. No conversion of any kind: a
  // boolean atom beside a number, a BigInt beside a number or a string, and
  // null beside undefined are the loose exceptions __eq alone implements.
  ctx.core.stdlib['__eq_strict'] = () => `(func $__eq_strict (param $a i64) (param $b i64) (result i32)
    (local $fa f64) (local $fb f64) (local $ta i32) (local $tb i32)
    (if (result i32) (i64.eq (local.get $a) (local.get $b))
      (then (i32.eqz ${print(numberNanIR(['f64.reinterpret_i64', ['local.get', '$a']]))}))
      (else
        (local.set $fa (f64.reinterpret_i64 (local.get $a)))
        (local.set $fb (f64.reinterpret_i64 (local.get $b)))
        (if (i32.or ${print(numberNanIR(['local.get', '$fa']))} ${print(numberNanIR(['local.get', '$fb']))})
          (then (return (i32.const 0))))
        (if (result i32)
          (i32.and
            (f64.eq (local.get $fa) (local.get $fa))
            (f64.eq (local.get $fb) (local.get $fb)))
          (then (f64.eq (local.get $fa) (local.get $fb)))
          (else
            (local.set $ta (i32.wrap_i64 (i64.and (i64.shr_u (local.get $a) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
            (local.set $tb (i32.wrap_i64 (i64.and (i64.shr_u (local.get $b) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))${representationProgramHasBigint(ctx) ? `
            (if ${oneBox()} (then (return (i32.const 0))))` : ''}
            ${sameRefArm()}
            ${eqIdentityChain()})))))`

  // Loose `==` of a Number $n against a carrier the lowering could not kind:
  // a Number by value, a boolean as its ToNumber, a boxed BigInt
  // mathematically, a string through ToNumber when the program parses
  // strings at all; null, undefined and every heap kind are unequal. The
  // static lowering compares a genuine number inline and calls this for the
  // NaN-boxed remainder.
  ctx.core.stdlib['__eq_num'] = () => `(func $__eq_num (param $n f64) (param $v i64) (result i32)
    (local $f f64) (local $t i32)
    (local.set $f (f64.reinterpret_i64 (local.get $v)))
    (if (f64.eq (local.get $f) (local.get $f)) (then (return (f64.eq (local.get $n) (local.get $f)))))
    (if ${print(numberNanIR(['local.get', '$f']))} (then (return (i32.const 0))))
    (if (i64.eq (local.get $v) (i64.const ${TRUE_NAN})) (then (return (f64.eq (local.get $n) (f64.const 1)))))
    (if (i64.eq (local.get $v) (i64.const ${FALSE_NAN})) (then (return (f64.eq (local.get $n) (f64.const 0)))))
    (local.set $t (call $__ptr_type (local.get $v)))${representationProgramHasBigint(ctx) ? `
    (if (i32.eq (local.get $t) (i32.const ${PTR.BIGINT}))
      (then (return (call $__bigint_eq_num (i64.load (call $__ptr_offset (local.get $v))) (local.get $n)))))` : ''}${ctx.core.stdlib['__to_num'] ? `
    (if (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
      (then (return (f64.eq (local.get $n) (call $__to_num (local.get $v))))))` : ''}${ctx.core.stdlib['__to_str'] ? `
    ;; an object compares as its primitive (IsLooselyEqual step 11)
    (if (call $__is_object (local.get $v))
      (then (return (call $__eq_num (local.get $n) (call $__to_prim_dflt (local.get $v))))))` : ''}
    (i32.const 0))`

  ctx.core.stdlib['__is_null'] = `(func $__is_null (param $v i64) (result i32)
    (i64.eq (local.get $v) (i64.const ${NULL_NAN})))`

  // Truthy check: handles regular numbers AND NaN-boxed pointers
  // Falsy: 0, -0, NaN, null, undefined, "" (empty SSO)
  // The representation proof includes BigInt typed arrays and DataView reads,
  // not just BigInt syntax. Scalar-only programs retain their memory-free path.
  ctx.core.stdlib['__is_truthy'] = () => `(func $__is_truthy (param $v i64) (result i32)
    (local $f f64)
    (local.set $f (f64.reinterpret_i64 (local.get $v)))
    ${print(valueTruthyIR(['local.get', '$f'], representationProgramHasBigint(ctx)))})`

  ctx.core.stdlib['__is_str_key'] = `(func $__is_str_key (param $v i64) (result i32)
    (local $f f64)
    (local.set $f (f64.reinterpret_i64 (local.get $v)))
    (if (result i32) (f64.eq (local.get $f) (local.get $f))
      (then (i32.const 0))
      (else
        (i32.eq (call $__ptr_type (i64.reinterpret_f64 (local.get $f))) (i32.const ${PTR.STRING})))))`


  // User Symbols are atom identities, distinct from reserved nullish/boolean atoms.
  ctx.core.stdlib.__is_symbol = `(func $__is_symbol (param $v i64) (result i32)
    (i32.and ${print(boxedPtrTypeEq(['f64.reinterpret_i64', ['local.get', '$v']], PTR.ATOM))}
      (i32.and (i64.ne (local.get $v) (i64.const ${TOMB_NAN}))
        (i32.ge_u (i32.wrap_i64 (i64.shr_u (local.get $v) (i64.const ${LAYOUT.AUX_SHIFT})))
          (i32.const ${((LAYOUT.NAN_PREFIX << 16) | SYMBOL_MIN) >>> 0}))))))`

  // Default dynamic-property helpers are harmless stubs. The collection module
  // overrides them with the real sidecar-property implementation.
  ctx.core.stdlib['__dyn_get'] = `(func $__dyn_get (param $obj i64) (param $key i64) (result i64)
    (i64.const ${UNDEF_NAN}))`
  ctx.core.stdlib['__dyn_get_or'] = `(func $__dyn_get_or (param $obj i64) (param $key i64) (param $fallback i64) (result i64)
    (local.get $fallback))`
  // Sidecar probe entry (sidecarOverride / the builtin-shadow method fork): with
  // no dyn-props module there are no own props — the probe always misses and the
  // builtin arm runs, which is exactly the stub-world semantics.
  ctx.core.stdlib['__dyn_get_expr'] = `(func $__dyn_get_expr (param $obj i64) (param $key i64) (result i64)
    (i64.const ${UNDEF_NAN}))`
  ctx.core.stdlib['__dyn_set'] = `(func $__dyn_set (param $obj i64) (param $key i64) (param $val i64) (result i64)
    (local.get $val))`
  // Signature must match collection.js's real __dyn_move (i32 result: 1 = an
  // entry was found+rekeyed, 0 = no-op) — array.js's grow/shift call sites are
  // built once and call whichever version ends up registered.
  ctx.core.stdlib['__dyn_move'] = `(func $__dyn_move (param $oldOff i32) (param $newOff i32) (result i32)
    (i32.const 0))`

  // Memory section auto-enabled: compile.js checks ctx.module.modules.ptr

  // === NaN-boxing: encode/decode ===

  ctx.core.stdlib['__mkptr'] = `(func $__mkptr (param $type i32) (param $aux i32) (param $offset i32) (result f64)
    (f64.reinterpret_i64 (i64.or
      (i64.const ${NAN_BITS})
      (i64.or
        (i64.shl (i64.and (i64.extend_i32_u (local.get $type)) (i64.const ${LAYOUT.TAG_MASK})) (i64.const ${LAYOUT.TAG_SHIFT}))
        (i64.or
          (i64.shl (i64.and (i64.extend_i32_u (local.get $aux)) (i64.const ${LAYOUT.AUX_MASK})) (i64.const ${LAYOUT.AUX_SHIFT}))
          (i64.and (i64.extend_i32_u (local.get $offset)) (i64.const ${LAYOUT.OFFSET_MASK})))))))`

  // Relative-index clamp to `[0, len]` — the JS `RelativeIndex`/`ToIntegerOrInfinity`
  // bounds dance shared by slice/subarray/fill/copyWithin (string + typed + array).
  // Single shared body so N method bodies don't each inline the same six branches.
  wat('__clamp_idx', `(func $__clamp_idx (param $v i32) (param $len i32) (result i32)
    (if (i32.lt_s (local.get $v) (i32.const 0)) (then (local.set $v (i32.add (local.get $v) (local.get $len)))))
    (if (i32.lt_s (local.get $v) (i32.const 0)) (then (local.set $v (i32.const 0))))
    (if (i32.gt_s (local.get $v) (local.get $len)) (then (local.set $v (local.get $len))))
    (local.get $v))`)

  // Polymorphic element read for any heap-indexable (ARRAY or TYPED). The one
  // home for `arr[i]` lowering: ARRAY and typed reads both route here, plain-array
  // programs get the ARRAY-only collapse, typed programs the full elem dispatch.
  ctx.core.stdlib['__typed_idx'] = () => {
    if (!ctx.linkDemand.typedarray && !ctx.linkDemand.external) {
      return `(func $__typed_idx (param $ptr i64) (param $i i32) (result f64)
    (local $len i32)
    ${requireReceiverWat('(local.get $ptr)')}
    (local.set $len (call $__len (local.get $ptr)))
    (if (result f64)
      (i32.ge_u (local.get $i) (local.get $len))
      (then (f64.const nan:${UNDEF_NAN}))
      (else (call $__arr_value (f64.load (i32.add (call $__ptr_offset (local.get $ptr)) (i32.shl (local.get $i) (i32.const 3))))))))`
    }
    // Hot (~37M calls in watr self-compile). `__typed_idx_tail` is the whole read.
    if (leanRuntime()) return typedIdxBody('__typed_idx')
    return `(func $__typed_idx (param $ptr i64) (param $i i32) (result f64)
    (local $off i32) (local $aux i32) (local $et i32) (local $s i32) (local $fv f64)
    ${elemReadHeadWat()}
    (call $__typed_idx_tail (local.get $ptr) (local.get $i)))`
  }

  ctx.core.stdlib['__typed_idx_tail'] = () => typedIdxBody('__typed_idx_tail')
  const typedIdxBody = (name) => {
    return `(func $${name} (param $ptr i64) (param $i i32) (result f64)
    (local $t i32) (local $off i32) (local $et i32) (local $aux i32) (local $fv f64)
    (local.set $t (i32.wrap_i64 (i64.and (i64.shr_u (local.get $ptr) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (local.set $off (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK}))))
    ;; ARRAY fast path: follow forwarding inline, bounds-check against header len, f64.load — no $__len call.
    (if (i32.and (i32.eq (local.get $t) (i32.const ${PTR.ARRAY})) (i32.ge_u (local.get $off) (i32.const 8)))
      (then
        ${followForwardingWat('$off', { lowGuard: false })}
        (return (if (result f64)
          (i32.lt_u (local.get $i) (i32.load (i32.sub (local.get $off) (i32.const 8))))
          (then (call $__arr_value (f64.load (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 3))))))
          (else (f64.const nan:${UNDEF_NAN}))))))
    ${requireReceiverWat('(local.get $ptr)')}
    (if (i32.or (i32.ne (local.get $t) (i32.const ${PTR.TYPED}))
          (i32.lt_u (local.get $off) (i32.const 8)))
      (then (return (f64.const nan:${UNDEF_NAN}))))
    ;; Keep the descriptor offset until the bounds check has consumed its length.
    (local.set $aux (i32.wrap_i64 (i64.shr_u (local.get $ptr) (i64.const ${LAYOUT.AUX_SHIFT}))))
    (if (i32.ge_u (local.get $i) ${typedLengthWat()})
      (then (return (f64.const nan:${UNDEF_NAN}))))
    ${ctx.linkDemand.typedView ? `(if (i32.and (local.get $aux) (i32.const 8))
      (then (local.set $off (i32.load (i32.add (local.get $off) (i32.const 4))))))` : ''}
    (local.set $et (i32.and (local.get $aux) (i32.const 7)))
    (if (result f64) (i32.ge_u (local.get $et) (i32.const 6))
      (then ${canonElemWat(`(if (result f64) (i32.eq (local.get $et) (i32.const 7))
        (then (f64.load (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 3)))))
        (else (f64.promote_f32 (f32.load (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 2)))))))`)})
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
            (else (f64.convert_i32_s (i32.load8_s (i32.add (local.get $off) (local.get $i)))))))))))))`
  }

  // Representation-safe sibling for an element read whose concrete typed
  // constructor is not closed at compile time. Numeric arrays retain the
  // plain f64 result. A BigInt64/BigUint64 element is boxed so a downstream
  // generic value can distinguish its i64 payload from an arbitrary Number
  // bit pattern. The explicit bounds test is necessary: UNDEF_NAN itself is a
  // valid i64 BigInt payload, so inspecting the returned bits cannot tell an
  // OOB miss from an in-range value.
  // The head is the plain read's (elemReadHeadWat): a BigInt element is not a
  // numeric typed array's, so its box is the tail's.
  ctx.core.stdlib['__typed_idx_tagged'] = () => leanRuntime() ? typedIdxTaggedBody('__typed_idx_tagged') : `(func $__typed_idx_tagged (param $ptr i64) (param $i i32) (result f64)
    (local $off i32) (local $aux i32) (local $et i32) (local $s i32) (local $fv f64)
    ${elemReadHeadWat()}
    (call $__typed_idx_tagged_tail (local.get $ptr) (local.get $i)))`
  ctx.core.stdlib['__typed_idx_tagged_tail'] = () => typedIdxTaggedBody('__typed_idx_tagged_tail')
  const typedIdxTaggedBody = (name) => `(func $${name} (param $ptr i64) (param $i i32) (result f64)
    (local $off i32)
    ;; Only BigInt elements need a tagged result. All other reads retain the
    ;; ordinary helper's own bounds check, without a second length lookup.
    ;; The tag and the flag come straight off the box: an array (the common
    ;; receiver) pays two masks, no calls.
    (if (i32.and
        (i64.eq (i64.and (local.get $ptr) (i64.const ${i64Hex(BigInt(LAYOUT.TAG_MASK) << BigInt(LAYOUT.TAG_SHIFT))})) (i64.const ${i64Hex(BigInt(PTR.TYPED) << BigInt(LAYOUT.TAG_SHIFT))}))
        (i64.ne (i64.and (local.get $ptr) (i64.const ${i64Hex(BigInt(TYPED_ELEM_BIGINT_FLAG) << BigInt(LAYOUT.AUX_SHIFT))})) (i64.const 0)))
      (then
        (if (i32.ge_u (local.get $i) (call $__len (local.get $ptr)))
          (then (return (f64.const nan:${UNDEF_NAN}))))
        (local.set $off (call $__alloc (i32.const 8)))
        (i64.store (local.get $off) (i64.load
          (i32.add (call $__typed_data (local.get $ptr))
            (i32.shl (local.get $i) (i32.const 3)))))
        (return (call $__mkptr (i32.const ${PTR.BIGINT}) (i32.const 0) (local.get $off)))))
    (call $__typed_idx (local.get $ptr) (local.get $i)))`

  ctx.core.stdlib['__ptr_offset_fwd'] = ptrOffsetFwdWat()

  // (the size tier leaves the walk its tests: it makes them all)
  ctx.core.stdlib['__ptr_offset'] = () => leanRuntime() ? `(func $__ptr_offset (param $ptr i64) (result i32)
    (if (result i32) (i32.and (i32.shl (i32.const 1) (i32.wrap_i64 (i64.and (i64.shr_u (local.get $ptr) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK})))) (i32.const ${FORWARDING_MASK}))
      (then (call $__ptr_offset_fwd (i32.wrap_i64 (local.get $ptr))))
      (else (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK}))))))` : `(func $__ptr_offset (param $ptr i64) (result i32)
    (local $bits i64) (local $off i32) (local $t i32)
    (local.set $bits (local.get $ptr))
    (local.set $off (i32.wrap_i64 (i64.and (local.get $bits) (i64.const ${LAYOUT.OFFSET_MASK}))))
    ;; ARRAY/SET/MAP/HASH can be reallocated on growth; follow the forwarding pointer
    ;; (cap=-1 sentinel at -4, new offset at -8). Other types never forward, so they skip
    ;; the loop; a well-formed ptr without forwarding pays one bounds + cap check per hop.
    (local.set $t (i32.wrap_i64 (i64.and (i64.shr_u (local.get $bits) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (if (i32.and (i32.shl (i32.const 1) (local.get $t)) (i32.const ${FORWARDING_MASK}))
      (then
        ${followForwardingWat('$off', { lowGuard: true })}))
    (local.get $off))`

  ctx.core.stdlib['__ptr_aux'] = `(func $__ptr_aux (param $ptr i64) (result i32)
    (i32.wrap_i64 (i64.and (i64.shr_u (local.get $ptr) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK}))))`

  // Exact JS `%` (fmod) for the f64 path. wasm has no f64 remainder, and the
  // textbook `a - b*trunc(a/b)` is both INEXACT (rounding in trunc/mul/sub for
  // large a/b) and WRONG on the IEEE edges. This does the spec exactly:
  //   NaN if a or b is NaN, a is ±Inf, or b is 0; a if b is ±Inf or |a|<|b|;
  //   otherwise binary long division — scale |b| up to ≤|a|, then subtract-and-
  //   halve back down to |b|. Every step (×2, ×0.5, aligned subtraction) is
  //   exact in f64, so the remainder is bit-identical to JS. Sign follows the
  //   dividend (copysign), matching `(-5)%3 === -2`, `5%(-3) === 2`, `-0%3 === -0`.
  // `__rem` itself answers a dividend below twice the divisor, a ring buffer's
  // wrap (`(p + 1) % n`, `(x % n + n) % n`): below it the dividend, from it one
  // subtraction, exact since |b| <= |a| <= 2|b|. A NaN, an infinity or a zero
  // divisor fails both tests. Small enough for the engine to inline, it leaves
  // the division to `__rem_div`.
  // (the size tier keeps the long division alone, which answers every operand)
  const remDivide = `(block $up (loop $ul
      (br_if $up (f64.gt (f64.mul (local.get $y) (f64.const 2)) (local.get $x)))
      (local.set $y (f64.mul (local.get $y) (f64.const 2)))
      (br $ul)))
    (block $dn (loop $dl
      (br_if $dn (f64.lt (local.get $y) (f64.abs (local.get $b))))
      (if (f64.ge (local.get $x) (local.get $y)) (then (local.set $x (f64.sub (local.get $x) (local.get $y)))))
      (local.set $y (f64.mul (local.get $y) (f64.const 0.5)))
      (br $dl)))
    (f64.copysign (local.get $x) (local.get $a))`
  const remEdges = `(if (f64.ne (local.get $a) (local.get $a)) (then (return (local.get $a))))
    (if (f64.ne (local.get $b) (local.get $b)) (then (return (local.get $b))))
    (local.set $x (f64.abs (local.get $a)))
    (local.set $y (f64.abs (local.get $b)))
    (if (i32.or (f64.eq (local.get $x) (f64.const inf)) (f64.eq (local.get $y) (f64.const 0)))
      (then (return (f64.div (f64.const 0) (f64.const 0)))))
    (if (i32.or (f64.eq (local.get $y) (f64.const inf)) (f64.lt (local.get $x) (local.get $y)))
      (then (return (local.get $a))))`
  ctx.core.stdlib['__rem'] = () => leanRuntime() ? `(func $__rem (param $a f64) (param $b f64) (result f64)
    (local $x f64) (local $y f64)
    ${remEdges}
    ${remDivide})` : `(func $__rem (param $a f64) (param $b f64) (result f64)
    (local $x f64) (local $y f64)
    (if (f64.lt (local.tee $x (f64.abs (local.get $a))) (local.tee $y (f64.abs (local.get $b))))
      (then (return (local.get $a))))
    (if (f64.lt (local.get $x) (f64.mul (local.get $y) (f64.const 2)))
      (then (return (f64.copysign (f64.sub (local.get $x) (local.get $y)) (local.get $a)))))
    (call $__rem_div (local.get $a) (local.get $b)))`
  // `__rem` two lanes wide for the lane vectorizer (PPC_CALL2): both lanes below twice
  // their divisors take its own two answers, the dividend or one exact subtraction with
  // the dividend's sign; any other pair takes `__rem` a lane. Bit for bit the scalar.
  ctx.core.stdlib['__rem_v'] = `(func $__rem_v (param $a v128) (param $b v128) (result v128)
    (local $x v128) (local $y v128)
    (local.set $x (f64x2.abs (local.get $a)))
    (local.set $y (f64x2.abs (local.get $b)))
    (if (result v128) (i64x2.all_true (f64x2.lt (local.get $x) (f64x2.mul (local.get $y) (f64x2.splat (f64.const 2)))))
      (then (v128.bitselect (local.get $a)
        (v128.or (f64x2.sub (local.get $x) (local.get $y)) (v128.and (local.get $a) (i64x2.splat (i64.const 0x8000000000000000))))
        (f64x2.lt (local.get $x) (local.get $y))))
      (else (f64x2.replace_lane 1
        (f64x2.splat (call $__rem (f64x2.extract_lane 0 (local.get $a)) (f64x2.extract_lane 0 (local.get $b))))
        (call $__rem (f64x2.extract_lane 1 (local.get $a)) (f64x2.extract_lane 1 (local.get $b)))))))`
  ctx.core.stdlib['__rem_div'] = `(func $__rem_div (param $a f64) (param $b f64) (result f64)
    (local $x f64) (local $y f64)
    ${remEdges}
    ;; integers, the dividend below 2^53 (a ring buffer's index, a counter by a runtime
    ;; length): x − trunc(x/y)·y is exact. The quotient's rounding error is below
    ;; x·2^-53/y < 1/y, the least distance from x/y to an integer it is not, so
    ;; trunc takes the true quotient's, and the product and difference are integers
    ;; below 2^53. From 2^53 up to 2^64 (a generator's (s * A + C) % M in numbers,
    ;; its product past what a number holds whole): the remainder of the two as
    ;; integers, a number as every remainder of two numbers is (a multiple of the
    ;; divisor's last place, below the divisor).
    (if (i32.and (f64.lt (local.get $x) (f64.const 18446744073709551616))
          (i32.and (f64.eq (f64.trunc (local.get $x)) (local.get $x)) (f64.eq (f64.trunc (local.get $y)) (local.get $y))))
      (then (return (f64.copysign
        (if (result f64) (f64.lt (local.get $x) (f64.const 9007199254740992))
          (then (f64.sub (local.get $x) (f64.mul (f64.trunc (f64.div (local.get $x) (local.get $y))) (local.get $y))))
          (else (f64.convert_i64_u (i64.rem_u (i64.trunc_sat_f64_u (local.get $x)) (i64.trunc_sat_f64_u (local.get $y))))))
        (local.get $a)))))
    ${remDivide})`


  // A raw BigInt payload boxed: an 8-byte PTR.BIGINT cell (the emitters'
  // boxBigInt inline; this is the runtime form for a cold arm: a closure
  // ABI slot receiving a typed BigInt element, a raw result crossing a
  // named function's trampoline).
  ctx.core.stdlib['__box_bigint'] = `(func $__box_bigint (param $v f64) (result f64)
    (local $off i32)
    (local.set $off (call $__alloc (i32.const 8)))
    (i64.store (local.get $off) (i64.reinterpret_f64 (local.get $v)))
    (call $__mkptr (i32.const ${PTR.BIGINT}) (i32.const 0) (local.get $off)))`

  // (of any value: a Number's bits are no box, and answer no tag, layout.js ptrTagWat)
  ctx.core.stdlib['__ptr_type'] = `(func $__ptr_type (param $ptr i64) (result i32) ${ptrTagWat()})`

  // The escape flag lowered to an address (optimize/arena-rewind.js): memory
  // at it was handed a value that may have been allocated after it. `__esc_at`
  // takes the address. `__esc_val` takes the value written into: the address
  // its pointer names where it is a heap value, zero where it is the host's
  // (the host keeps what it is handed), nothing where it holds none (a number,
  // a string, null). `__esc_elem` is the same for a store a typed array or a
  // buffer turns into numbers: they hold none either. The pointer's own
  // address, not the one a relocation forwards it to: storage is never older
  // than the pointer that first named it, and the forwarding word a growth
  // writes lands in the block the pointer names.
  ctx.core.stdlib['__esc_at'] = `(func $__esc_at (param $a i32)
    (if (i32.lt_u (local.get $a) (global.get $__esc)) (then (global.set $__esc (local.get $a)))))`
  // A receiver older than every frame reading the flag is a way into what
  // they made: where a frame walks from its escapes, the log takes it
  // (module/core/reach.js), unless it took the same one last: a loop storing
  // into one receiver logs once.
  const escOf = (name, holdsNone) => () => `(func $${name} (param $v f64)
    (local $b i64) (local $t i32) (local $a i32)
    (if (f64.eq (local.get $v) (local.get $v)) (then (return)))
    (local.set $b (i64.reinterpret_f64 (local.get $v)))
    (local.set $t (i32.wrap_i64 (i64.and (i64.shr_u (local.get $b) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (if (i32.and (i32.shl (i32.const 1) (local.get $t)) (i32.const ${holdsNone})) (then (return)))
    (if (i32.eq (local.get $t) (i32.const ${PTR.EXTERNAL})) (then (global.set $__esc (i32.const 0)) (return)))
    (local.set $a (i32.wrap_i64 (local.get $b)))
    (call $__esc_at (local.get $a))${reachOn() ? `
    (if (i64.ne (local.get $b) (global.get $__rootl))
      (then (if ${belowLog('(local.get $a)')}
        (then (if (i32.ne (global.get $__base) (i32.const -1)) (then (call $__root (local.get $b))))))))` : ''})`
  const HOLDS_NONE = (1 << PTR.ATOM) | (1 << PTR.STRING) | (1 << PTR.BIGINT)
  ctx.core.stdlib['__esc_val'] = escOf('__esc_val', HOLDS_NONE)
  ctx.core.stdlib['__esc_elem'] = escOf('__esc_elem', HOLDS_NONE | (1 << PTR.TYPED) | (1 << PTR.BUFFER))
  // A store of the value `v` into the receiver `r`, in one call (emit/dispatch.js whereNew): the
  // flag goes down to the receiver where a running call made the value (`__esc_new`). Two
  // answers come first, each a test or two, after the one the store asks itself (a number names
  // no memory: it makes no call). A value made no later than
  // its receiver opens no way in: every reader asks of a mark whether memory below it took a
  // value made at or above it (a frame's release, a loop's release of its iterations, the walk
  // from the log), and no mark lies above the receiver and at or below the value, each read by
  // the address its pointer first named, as `__esc_new` and `escOf` read them. And a receiver
  // the flag already stands at or below, which is no way in or is the one the log took last, has
  // nothing to be told: `escOf` would change nothing. A scheduler passing packets between tasks,
  // a tower moving disks between piles, made three calls a store for those answers. The host's
  // receiver is no address: it keeps what it is handed, and is always asked.
  const hostTag = (b) => `(i64.eq (i64.and ${b} (i64.const ${i64Hex(BigInt(LAYOUT.TAG_MASK) << BigInt(LAYOUT.TAG_SHIFT))})) (i64.const ${i64Hex(BigInt(PTR.EXTERNAL) << BigInt(LAYOUT.TAG_SHIFT))}))`
  const putOf = (name, lowers) => () => `(func $${name} (param $v f64) (param $r f64)
    (local $h i64) (local $a i32)
    (local.set $a (i32.wrap_i64 (local.tee $h (i64.reinterpret_f64 (local.get $r)))))
    (if (i32.eqz ${hostTag('(local.get $h)')})
      (then
        (if (i32.le_u (i32.wrap_i64 (i64.reinterpret_f64 (local.get $v))) (local.get $a)) (then (return)))
        (if (i32.ge_u (local.get $a) (global.get $__esc))
          (then ${reachOn() ? `(if (i32.or (i64.eq (local.get $h) (global.get $__rootl)) (i32.eqz ${belowLog('(local.get $a)')})) (then (return)))` : '(return)'}))))
    (if (call $__esc_new (local.get $v)) (then (call $${lowers} (local.get $r)))))`
  ctx.core.stdlib['__esc_put'] = putOf('__esc_put', '__esc_val')
  ctx.core.stdlib['__esc_put_elem'] = putOf('__esc_put_elem', '__esc_elem')
  // Whether a stored value may have been allocated by a call still running: a
  // pointer into the heap at or above `__base`, the mark of the outermost
  // frame that reads the flag. A value made before that frame outlives every
  // frame whatever holds it: a buffer swapped for another, a string of the
  // module's own. A number, an atom, a host's value and a string held in the
  // pointer itself name no heap storage.
  ctx.core.stdlib['__esc_new'] = `(func $__esc_new (param $v f64) (result i32)
    (local $b i64) (local $t i32)
    (if (f64.eq (local.get $v) (local.get $v)) (then (return (i32.const 0))))
    (local.set $b (i64.reinterpret_f64 (local.get $v)))
    (local.set $t (i32.wrap_i64 (i64.and (i64.shr_u (local.get $b) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (if (i32.and (i32.shl (i32.const 1) (local.get $t)) (i32.const ${(1 << PTR.ATOM) | (1 << PTR.EXTERNAL)})) (then (return (i32.const 0))))
    (if (i32.and (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
          (i64.ne (i64.and (local.get $b) (i64.const ${ssoBitI64Hex()})) (i64.const 0)))
      (then (return (i32.const 0))))
    (i32.ge_u (i32.wrap_i64 (local.get $b)) (global.get $__base)))`
  // The note of the keys the tables take as new entries (module/collection/upsert.js noteKey): the
  // highest address among those that name heap storage, as `__esc_new` reads a value. A store's
  // site reads it against `__base` and clears it (emit/dispatch.js keyNoted).
  ctx.core.stdlib['__ink_note'] = `(func $__ink_note (param $b i64)
    (local $t i32) (local $a i32)
    (if (f64.eq (f64.reinterpret_i64 (local.get $b)) (f64.reinterpret_i64 (local.get $b))) (then (return)))
    (local.set $t (i32.wrap_i64 (i64.and (i64.shr_u (local.get $b) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (if (i32.and (i32.shl (i32.const 1) (local.get $t)) (i32.const ${(1 << PTR.ATOM) | (1 << PTR.EXTERNAL)})) (then (return)))
    (if (i32.and (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
          (i64.ne (i64.and (local.get $b) (i64.const ${ssoBitI64Hex()})) (i64.const 0)))
      (then (return)))
    (if (i32.gt_u (local.tee $a (i32.wrap_i64 (local.get $b))) (global.get $__ink))
      (then (global.set $__ink (local.get $a)))))`
  // Whether a frame's result names memory the frame made, at or above its
  // mark: the caller's then, and the frame gives back nothing
  // (optimize/arena-rewind.js). What `__esc_new` asks, of one frame.
  ctx.core.stdlib['__made'] = `(func $__made (param $v f64) (param $mark i32) (result i32)
    (local $b i64) (local $t i32)
    (if (f64.eq (local.get $v) (local.get $v)) (then (return (i32.const 0))))
    (local.set $b (i64.reinterpret_f64 (local.get $v)))
    (local.set $t (i32.wrap_i64 (i64.and (i64.shr_u (local.get $b) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (if (i32.and (i32.shl (i32.const 1) (local.get $t)) (i32.const ${(1 << PTR.ATOM) | (1 << PTR.EXTERNAL)})) (then (return (i32.const 0))))
    (if (i32.and (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
          (i64.ne (i64.and (local.get $b) (i64.const ${ssoBitI64Hex()})) (i64.const 0)))
      (then (return (i32.const 0))))
    (i32.ge_u (i32.wrap_i64 (local.get $b)) (local.get $mark)))`
  registerReach()
  registerIterRelease()

  // True iff a NaN-boxed value is a non-primitive (heap object) — tag is neither
  // ATOM (null/undefined/boolean/symbol), STRING or BIGINT. A genuine f64 Number is
  // never NaN-boxed, so `f64.eq(x,x)` holding proves it a primitive. Drives the
  // shared OrdinaryToPrimitive chain (compile/emit/to-primitive.js).
  // ToPrimitive with the default hint (ES2024 7.1.1): a user valueOf/toString
  // through the prelude (compile/emit/to-primitive.js) when the program has
  // one, else the kind's inherited string. Callers pass a heap value. A
  // program with a `[Symbol.toPrimitive]` has the default hint's own prelude,
  // which takes a Date too.
  ctx.core.stdlib['__to_prim_dflt'] = () => ctx.funcs.runtimeRoots.has('__jz_tp_dflt') ? `(func $__to_prim_dflt (param $v i64) (result i64)
    (if (i32.or (i32.eq (call $__ptr_type (local.get $v)) (i32.const ${PTR.OBJECT}))
      (i32.eq (call $__ptr_type (local.get $v)) (i32.const ${PTR.HASH})))
      (then (return (i64.reinterpret_f64 (call $__jz_tp_dflt (f64.reinterpret_i64 (local.get $v)))))))
    (call $__to_str (local.get $v)))` : `(func $__to_prim_dflt (param $v i64) (result i64)
    ${ctx.module.required.has('date') && ctx.schema.dateSid != null ? `(if (i32.and
      (i32.eq (call $__ptr_type (local.get $v)) (i32.const ${PTR.OBJECT}))
      (i32.eq (call $__ptr_aux (local.get $v)) (i32.const ${ctx.schema.dateSid})))
      (then (return ${ctx.funcs.runtimeRoots.has('__jz_tp_str')
        ? '(i64.reinterpret_f64 (call $__jz_tp_str (f64.reinterpret_i64 (local.get $v))))'
        : '(call $__to_str (local.get $v))'})))` : ''}
    ${ctx.funcs.runtimeRoots.has('__jz_tp_num') ? `(if (i32.or (i32.eq (call $__ptr_type (local.get $v)) (i32.const ${PTR.OBJECT}))
      (i32.eq (call $__ptr_type (local.get $v)) (i32.const ${PTR.HASH})))
      (then
        (return (i64.reinterpret_f64 (call $__jz_tp_num (f64.reinterpret_i64 (local.get $v)))))))` : ''}
    (call $__to_str (local.get $v)))`

  // Number-hint ToPrimitive. A program with user methods uses the prepared
  // lookup chain; the direct Date time is only the no-override fallback.
  ctx.core.stdlib['__to_prim_num'] = () => `(func $__to_prim_num (param $v i64) (result i64)
    ${ctx.funcs.runtimeRoots.has('__jz_tp_num') ? `(if (i32.or (i32.eq (call $__ptr_type (local.get $v)) (i32.const ${PTR.OBJECT}))
      (i32.eq (call $__ptr_type (local.get $v)) (i32.const ${PTR.HASH})))
      (then (return (i64.reinterpret_f64 (call $__jz_tp_num (f64.reinterpret_i64 (local.get $v)))))))`
      : ctx.module.required.has('date') && ctx.schema.dateSid != null ? `(if (i32.and
          (i32.eq (call $__ptr_type (local.get $v)) (i32.const ${PTR.OBJECT}))
          (i32.eq (call $__ptr_aux (local.get $v)) (i32.const ${ctx.schema.dateSid})))
          (then (return (i64.load (i32.wrap_i64 (local.get $v))))))` : ''}
    (call $__to_str (local.get $v)))`

  // Relational slow path: evaluate both operands before entering, then
  // ToPrimitive left-to-right with the number hint. NaN preserves unordered
  // comparisons for all four operators; equal infinities compare as zero.
  ctx.core.stdlib['__cmp'] = () => `(func $__cmp (param $a i64) (param $b i64) (result f64)
    (local $x f64) (local $y f64)
    ${['a', 'b'].map(v => `
    (if (call $__is_object (local.get $${v}))
      (then (local.set $${v} (call $__to_prim_num (local.get $${v})))))`).join('')}
    (if (i32.and (call $__is_str_key (local.get $a)) (call $__is_str_key (local.get $b)))
      (then (return (f64.convert_i32_s (call $__str_cmp (local.get $a) (local.get $b))))))
    ${representationProgramHasBigint(ctx) ? `(if (call $__is_bigint_box (local.get $a))
      (then (return (if (result f64) (call $__is_bigint_box (local.get $b))
        (then (call $__cmp_i64 (i64.load (call $__ptr_offset (local.get $a))) (i64.load (call $__ptr_offset (local.get $b)))))
        (else (call $__cmp_bigint_with (i64.load (call $__ptr_offset (local.get $a))) (local.get $b)))))))
    (if (call $__is_bigint_box (local.get $b))
      (then (return (f64.neg (call $__cmp_bigint_with (i64.load (call $__ptr_offset (local.get $b))) (local.get $a))))))` : ''}
    (local.set $x (call $__to_num (local.get $a)))
    (local.set $y (call $__to_num (local.get $b)))
    (if (f64.eq (local.get $x) (local.get $y)) (then (return (f64.const 0))))
    (if (f64.lt (local.get $x) (local.get $y)) (then (return (f64.const -1))))
    (if (f64.gt (local.get $x) (local.get $y)) (then (return (f64.const 1))))
    (f64.const nan))`

  // A BigInt's box, as the relational path tests it.
  ctx.core.stdlib['__is_bigint_box'] = `(func $__is_bigint_box (param $v i64) (result i32)
    (i32.and (f64.ne (f64.reinterpret_i64 (local.get $v)) (f64.reinterpret_i64 (local.get $v)))
      (i32.eq (call $__ptr_type (local.get $v)) (i32.const ${PTR.BIGINT}))))`
  ctx.core.stdlib['__cmp_i64'] = `(func $__cmp_i64 (param $x i64) (param $y i64) (result f64)
    (if (result f64) (i64.lt_s (local.get $x) (local.get $y)) (then (f64.const -1))
      (else (f64.convert_i32_u (i64.gt_s (local.get $x) (local.get $y))))))`
  // A BigInt's payload `x` against a primitive that is no BigInt (ES2024 7.2.13
  // steps 3-4): a string through StringToBigInt, exactly, one it does not parse
  // unordered (`10n < '1e1'`, `'Infinity'`, `'1.0'` are false both ways); any other
  // primitive as its number, null 0 and undefined NaN.
  ctx.core.stdlib['__cmp_bigint_with'] = `(func $__cmp_bigint_with (param $x i64) (param $v i64) (result f64)
    (local $p i64) (local $st i32)
    (if (call $__is_str_key (local.get $v))
      (then
        (call $__str_to_bigint (local.get $v))
        (local.set $st)
        (local.set $p)
        (return (if (result f64) (local.get $st) (then (f64.const nan)) (else (call $__cmp_i64 (local.get $x) (local.get $p)))))))
    (call $__cmp_i64_num (local.get $x) (call $__to_num (local.get $v))))`
  // A BigInt against a number, exactly (ES2024 7.2.13 step 4): NaN is unordered, a
  // number past the i64 range is beyond every BigInt jz holds, else the integer
  // parts compare and then the number's fraction.
  ctx.core.stdlib['__cmp_i64_num'] = `(func $__cmp_i64_num (param $x i64) (param $y f64) (result f64)
    (local $t f64) (local $k i64)
    (if (f64.ne (local.get $y) (local.get $y)) (then (return (f64.const nan))))
    (if (f64.ge (local.get $y) (f64.const 9223372036854775808)) (then (return (f64.const -1))))
    (if (f64.lt (local.get $y) (f64.const -9223372036854775808)) (then (return (f64.const 1))))
    (local.set $t (f64.trunc (local.get $y)))
    (local.set $k (i64.trunc_f64_s (local.get $t)))
    (if (i64.ne (local.get $x) (local.get $k)) (then (return (call $__cmp_i64 (local.get $x) (local.get $k)))))
    (f64.neg (f64.copysign (f64.convert_i32_u (f64.ne (local.get $y) (local.get $t))) (f64.sub (local.get $y) (local.get $t)))))`

  // The `+` operator for two carriers that are not both numbers (ES2024
  // 13.15.3): ToPrimitive both, concatenate if either is a string, else add
  // their numbers or BigInt payloads, rejecting mixed numeric domains.
  // A primitive's number: true 1, false 0, null 0, any other atom NaN — the
  // atom ladder every dynamic `+` site carried inline before this helper.
  const atomNumWat = (v) => `(if (result f64) (f64.eq (f64.reinterpret_i64 ${v}) (f64.reinterpret_i64 ${v}))
      (then (f64.reinterpret_i64 ${v}))
      (else (select (f64.const 1)
        (select (f64.const 0) (f64.const nan)
          (i32.or (i64.eq ${v} (i64.const ${FALSE_NAN})) (i64.eq ${v} (i64.const ${NULL_NAN}))))
        (i64.eq ${v} (i64.const ${TRUE_NAN})))))`
  ctx.core.stdlib['__add_slow'] = () => `(func $__add_slow (param $a i64) (param $b i64) (result f64)
    ${representationProgramHasBigint(ctx) ? '(local $ab i32) (local $bb i32)' : ''}
    (if (call $__is_object (local.get $a))
      (then (local.set $a (call $__to_prim_dflt (local.get $a)))))
    (if (call $__is_object (local.get $b))
      (then (local.set $b (call $__to_prim_dflt (local.get $b)))))
    (if (i32.or (call $__is_str_key (local.get $a)) (call $__is_str_key (local.get $b)))
      (then (return (call $__str_concat_fresh (local.get $a) (local.get $b)))))
    ${representationProgramHasBigint(ctx) ? `
    (local.set $ab (i32.and
      (f64.ne (f64.reinterpret_i64 (local.get $a)) (f64.reinterpret_i64 (local.get $a)))
      (i32.eq (call $__ptr_type (local.get $a)) (i32.const ${PTR.BIGINT}))))
    (local.set $bb (i32.and
      (f64.ne (f64.reinterpret_i64 (local.get $b)) (f64.reinterpret_i64 (local.get $b)))
      (i32.eq (call $__ptr_type (local.get $b)) (i32.const ${PTR.BIGINT}))))
    (if (i32.ne (local.get $ab) (local.get $bb)) (then
      (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.BIGINT_UNDEF_MIX)})))
      (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.BIGINT_UNDEF_MIX)}))))
    (if (local.get $ab) (then (return (call $__box_bigint (f64.reinterpret_i64
      (i64.add (i64.load (call $__ptr_offset (local.get $a)))
        (i64.load (call $__ptr_offset (local.get $b)))))))))` : ''}
    (f64.add ${atomNumWat('(local.get $a)')} ${atomNumWat('(local.get $b)')}))`

  // `+` of two carriers no string, object or BigInt reaches (a Number, a
  // Boolean, null, undefined): their numbers added, __add_slow's last step.
  // __add_slow answers the same for them: the size tier calls it instead
  // where the program reaches it anyway.
  ctx.core.stdlib['__add_atoms'] = () => `(func $__add_atoms (param $a i64) (param $b i64) (result f64)
    (f64.add ${atomNumWat('(local.get $a)')} ${atomNumWat('(local.get $b)')}))`
  general({ __add_atoms: ['__add_slow'] })

  ctx.core.stdlib['__is_object'] = `(func $__is_object (param $p i64) (result i32)
    (local $t i32)
    (if (i64.ne (i64.and (local.get $p) (i64.const ${nanPrefixMaskHex()})) (i64.const ${NAN_BITS}))
      (then (return (i32.const 0))))
    (local.set $t (call $__ptr_type (local.get $p)))
    (i32.eqz (i32.and
      (i32.const ${(1 << PTR.ATOM) | (1 << PTR.STRING) | (1 << PTR.BIGINT)})
      (i32.shl (i32.const 1) (local.get $t)))))`

  // === Bump allocator ===

  // Heap-base watermark: gates header-backed propsPtr fast paths so static-data
  // OBJECT slots (offsets < heap base) don't misread arbitrary memory at off-16.
  // Updated by optimizeModule() when data segment exceeds HEAP.START bytes.
  declGlobal('__heap_start', 'i32', HEAP.START)
  // Current memory limit in BYTES — __alloc's inline fast-path check
  // (`next > __heap_end` → slow __memgrow call) replaces a per-alloc call whose
  // page math always concluded "no grow" (jessie: 1.1M entries/run). __memgrow
  // updates it after any growth; stale-LOW is safe (one extra slow call) and
  // wasm memory never shrinks. A 65536-page (4 GiB) memory, whose end wraps
  // the shl to 0, holds the top address instead: an allocation's end never
  // passes it. Seeded 0: first alloc pays once.
  declGlobal('__heap_end', 'i32', 0)
  // i64 twin of __heap_end, for the CORRECTNESS-sensitive forwarding-chase bound
  // (layout.js's followForwardingWat/ptrOffsetFwdWat, and their inline collection.js
  // dyn-props copies): those checks gate whether a relocated ARRAY/SET/MAP/HASH's
  // forwarding header gets followed at all, so the __heap_end wraparound-to-0 at the
  // wasm32 4 GiB ceiling — benign for __alloc's slow-path retry — would there instead
  // silently disable forwarding forever (every off > 0 reads as "out of bounds", so the
  // cap=-1 sentinel of an abandoned block is never re-chased and gets misread as a real
  // capacity). __memgrow updates this alongside __heap_end so every hot dereference site
  // pays one $__heap_end64 global read instead of recomputing i64.shl(memory.size,16).
  // Stale-low is not safe here: it starts at the memory's initial size, set where the
  // memory is declared (wat/assemble/stdlib-pull.js), not at __heap_end's 0.
  declGlobal('__heap_end64', 'i64', 0)

  // Shared memory keeps the heap pointer in linear memory (memory[HEAP.PTR_ADDR]):
  // wasm globals are per-instance, so threads sharing one memory must share one
  // pointer cell. Non-shared memory (incl. alloc:false) uses the `$__heap`
  // global — exported so the JS-side adapter (memory.String etc) bumps the same
  // pointer (alloc:false keeps it private; the host then claims no cell until it
  // allocates, interop.js). Storing it in memory would collide with the static
  // data section whenever the data exceeds HEAP.PTR_ADDR bytes.
  // Geometric memory growth shared by `__alloc` and the in-place string
  // bump-extend paths (string.js). Ensures linear memory covers byte offset
  // `$next`, growing when short. Growing one page at a time turns a long-running
  // embedding (watr called thousands of times) into O(n²) — each memory.grow may
  // relocate and copy the whole heap — so we request at least the current size
  // (≥2× total) in one shot; only on hitting the declared maximum do we fall back
  // to the bare minimum. `$need` is the TOTAL pages required to cover $next,
  // computed as a page count (`next >>> 16` plus a partial page) so nothing
  // overflows i32 at the wasm32 max of 65536 pages (4 GiB); the byte capacity
  // itself lives in the i64 `__heap_end64`. This sum is at most 65536:
  // allocation's byte-addition guard, not a page-count check, detects overflow.
  // Memory that cannot grow (its declared maximum, wasm32's 4 GiB or the
  // engine's limit) throws the RangeError a JS engine throws for an allocation
  // it cannot make, through the coded-error marker the host decodes; the heap
  // pointer has not moved, so a caller that catches it, or the host after a
  // `memory.reset()`, finds the heap as it was.
  ctx.core.stdlib['__memgrow'] = `(func $__memgrow (param $next i32)
    (local $cur i32) (local $need i32) (local $floor i32)
    (local.set $need (i32.add (i32.shr_u (local.get $next) (i32.const 16)) (i32.ne (i32.and (local.get $next) (i32.const 65535)) (i32.const 0))))
    (if (i32.gt_u (local.get $need) (memory.size))
      (then
        (local.set $cur (i32.sub (local.get $need) (memory.size)))            ;; minimum delta
        ;; Geometric floor: 2x below 2048 pages (128 MiB), 1.5x to 4096 pages
        ;; (256 MiB), 1.0625x (1/16) above. Committed memory is a high-water
        ;; mark (wasm never shrinks), so the LAST floor-driven grow bounds the
        ;; whole compile's footprint at need x factor — above 256 MiB precision
        ;; beats amortization (a 1.5x tier committed 432 MB against jessie's
        ;; measured 274 MB ceiling; a coarse 1.25x tier measured WORSE, 450 MB,
        ;; because interleaved exact-fit lane grows shift the geometric path).
        ;; Grow calls stay O(log n) (~45 across 4 GiB at 1/16), and 64-bit
        ;; engines reserve wasm address space up front, so memory.grow commits
        ;; pages without copying — the old per-page O(n^2) hazard this floor
        ;; exists to avoid never involved copy-free growth counts this small.
        (local.set $floor (i32.shr_u (memory.size)
          (select (i32.const 4)
            (i32.ge_u (memory.size) (i32.const 2048))
            (i32.ge_u (memory.size) (i32.const 4096)))))
        (if (i32.lt_u (local.get $cur) (local.get $floor)) (then (local.set $cur (local.get $floor))))  ;; geometric
        ;; a floor past the wasm32 ceiling or the engine's limit fails; the exact delta retries
        (if (i32.eq (memory.grow (local.get $cur)) (i32.const -1))
          (then (if (i32.eq (memory.grow (i32.sub (local.get $need) (memory.size))) (i32.const -1))
            (then ${HEAP_EXHAUSTED_THROW}))))))
    ;; a 4 GiB memory's end does not fit an i32: the top address stands for it,
    ;; which no allocation's end exceeds (its own wraparound test throws first);
    ;; the size tier keeps the wrap, every allocation there asking
    (global.set $__heap_end ${ctx.transform.optimize?.leanRuntime ? '(i32.shl (memory.size) (i32.const 16))'
      : '(select (i32.const -1) (i32.shl (memory.size) (i32.const 16)) (i32.ge_u (memory.size) (i32.const 65536)))'})
    (global.set $__heap_end64 (i64.shl (i64.extend_i32_u (memory.size)) (i64.const 16))))`

  if (ctx.memory.shared) {
    // Heap offset stored at memory[HEAP.PTR_ADDR] (i32), just before heap start at
    // HEAP.START. Threads sharing one memory must share one pointer cell.
    // TRULY-shared memory (opts.sharedMemory → ctx.memory.atomic): the bump is a
    // CAS retry loop — a plain load/store pair would hand two racing threads the
    // same block. Plain imported memory keeps the cheap non-atomic bump.
    // $next's `(ptr+bytes+7)&~7` is plain i32 math. Check this addition before
    // __memgrow receives the already-wrapped offset. Unsigned wraparound
    // (next < ptr) would corrupt the bump
    // pointer backward and hand out a ptr the caller then writes past. The classic
    // unsigned-overflow idiom (`sum < addend` ⇒ wrapped) catches it for one cheap
    // extra compare on the hot path, and
    // this is the ONLY overflow-prone add in __alloc (bytes/ptr are both already
    // valid non-negative i32 offsets, so `next < ptr` cannot false-positive).
    ctx.core.stdlib['__alloc'] = ctx.memory.atomic ? `(func $__alloc (param $bytes i32) (result i32)
      (local $ptr i32) (local $next i32)
      (block $done (loop $retry
        (local.set $ptr (i32.atomic.load (i32.const ${HEAP.PTR_ADDR})))
        (local.set $next (i32.and (i32.add (i32.add (local.get $ptr) (local.get $bytes)) (i32.const 7)) (i32.const -8)))
        (if (i32.lt_u (local.get $next) (local.get $ptr)) (then ${HEAP_EXHAUSTED_THROW}))
        (if (i32.gt_u (local.get $next) (global.get $__heap_end))
          (then (call $__memgrow (local.get $next))))
        (br_if $done (i32.eq
          (i32.atomic.rmw.cmpxchg (i32.const ${HEAP.PTR_ADDR}) (local.get $ptr) (local.get $next))
          (local.get $ptr)))
        (br $retry)))
      (local.get $ptr))` : `(func $__alloc (param $bytes i32) (result i32)
      (local $ptr i32) (local $next i32)
      (local.set $ptr (i32.load (i32.const ${HEAP.PTR_ADDR})))
      (local.set $next (i32.and (i32.add (i32.add (local.get $ptr) (local.get $bytes)) (i32.const 7)) (i32.const -8)))
      (if (i32.lt_u (local.get $next) (local.get $ptr)) (then ${HEAP_EXHAUSTED_THROW}))
      (if (i32.gt_u (local.get $next) (global.get $__heap_end))
        (then (call $__memgrow (local.get $next))))
      (i32.store (i32.const ${HEAP.PTR_ADDR}) (local.get $next))
      (local.get $ptr))`
    // NOTE: shared memory rewinds to the raw HEAP.START, NOT a post-init high-water
    // mark — so a shared module whose `__start` heap-allocates (strPool memory.init,
    // module-init state) loses that state on `_clear`. Pre-existing; unlike the owned
    // path below it has no `__heap_reset` analogue because the rewind target would need
    // a reserved low-memory cell (the [0,HEAP.START) region is already spoken for —
    // clock at 0, heap ptr at HEAP.PTR_ADDR). Owned memory (the self-compile + default
    // case) is the one fixed below; revisit shared if a thread-pooled reset hits it.
    ctx.core.stdlib['__clear'] = `(func $__clear
      (${ctx.memory.atomic ? 'i32.atomic.store' : 'i32.store'} (i32.const ${HEAP.PTR_ADDR}) (i32.const ${HEAP.START})))`
  } else {
    // Own memory: heap offset in a global, exported so the JS-side adapter
    // (alloc:false, no `_alloc` export) shares the pointer.
    declGlobal('__heap', 'i32', HEAP.START, { export: '__jz_heap' })
    // `__clear` rewinds to the *post-module-init* high-water mark, not the static
    // data end: a module whose top-level code heap-allocates (e.g. the self-compile
    // compiler building its GLOBALS/atom tables in `__start`) leaves live state
    // above the data segment that a reset must preserve. `__heap_reset` is seeded
    // to the data end (assemble.js heapBase patch) and overwritten by `__start`'s
    // tail with the heap top after init runs (buildStartFn) — so for a module with
    // no init allocations it equals the data end, and for self-compile it spares the
    // compiler's init state. (Distinct from `__heap_start`, the propsPtr watermark,
    // which must stay at the data end or init-time heap objects misread as static.)
    declGlobal('__heap_reset', 'i32', HEAP.START)
    // Placement of large blocks (optimize.placeLargeBlocks). A bump allocator
    // packs arrays back to back, so two arrays whose sizes are multiples of
    // 4 KiB start 16 bytes (the header) apart in their low twelve address
    // bits. A kernel streaming both stores to one and, an element later,
    // loads the other at the same low bits: the core cannot tell the load
    // from the in-flight store until its full address resolves (4K
    // aliasing), and every iteration stalls (fft: 1.3x on AMD Zen 3). A
    // block of 4 KiB or more starts instead where its address mod 4096 is
    // the next of four quarter-page colours: any four consecutive large
    // blocks sit at least 1 KiB apart there. The gap before each is under
    // 4 KiB; a compaction, which slides blocks together, drops it.
    const place = !!ctx.transform.optimize?.placeLargeBlocks
    if (place) declGlobal('__heap_color', 'i32', 0)
    // Own-memory twin: reject unsigned wraparound here too, before __memgrow
    // sees an offset that has already wrapped below the live heap (with the
    // gap, against the top before it: gap and size stay under 2^32).
    ctx.core.stdlib['__alloc'] = `(func $__alloc (param $bytes i32) (result i32)
      (local $ptr i32) (local $next i32)
      (local.set $ptr (global.get $__heap))${place ? `
      (if (i32.ge_u (local.get $bytes) (i32.const 4096))
        (then
          (local.set $ptr (i32.add (local.get $ptr) (i32.and (i32.sub (global.get $__heap_color) (local.get $ptr)) (i32.const 4095))))
          (global.set $__heap_color (i32.and (i32.add (global.get $__heap_color) (i32.const 1024)) (i32.const 4095)))))` : ''}
      (local.set $next (i32.and (i32.add (i32.add (local.get $ptr) (local.get $bytes)) (i32.const 7)) (i32.const -8)))
      (if (i32.lt_u (local.get $next) (${place ? 'global.get $__heap' : 'local.get $ptr'})) (then ${HEAP_EXHAUSTED_THROW}))
      (if (i32.gt_u (local.get $next) (global.get $__heap_end))
        (then (call $__memgrow (local.get $next))))
      (global.set $__heap (local.get $next))
      (local.get $ptr))`
    // __clear rewinds the bump arena, but __dyn_props/__dyn_get_cache_* (declared
    // unconditionally whenever the collection module loads — module/collection.js)
    // cache pointers/offsets INTO that arena across calls, so a warm compile-clear-
    // compile loop needs them reset too — see the post-hoc patch in
    // src/wat/assemble.js (search "__dyn_props reset") for WHY this can't gate on
    // `ctx.scope.globals.has(...)` at declaration time: that's true whenever
    // collection is loaded AT ALL, even for a program that never touches dynamic
    // props, and __clear's own resolved text is scanned by reachableStdlib — an
    // unconditional `global.set $__dyn_props` line here would leak that (dead,
    // for this program) name into non-dyn-prop output, both wasting bytes and
    // (worse) tripping WAT-substring test assertions like
    // `!/__dyn_get/.test(wat)` (test/closures.js) since __dyn_get_cache_off/props
    // contain that substring. The real gate — whether __dyn_set (the only writer
    // of __dyn_props) is actually reachable — isn't known until AFTER
    // reachableStdlib runs, so the reset is injected post-hoc once that's settled.
    ctx.core.stdlib['__clear'] = `(func $__clear
      (global.set $__heap (global.get $__heap_reset)))`

    registerDurableLog()
    registerCompact()

    // Compiler-only one-shot checkpoint. A large self-hosted compile writes
    // its final WAT tree into a compact binary lane above the low heap, rewinds
    // all dead analysis state, then rehydrates only the encoder input.
    const PARK_GAP = 64 * 1024 * 1024
    const PARK_END = 0xFFFFFFF0 | 0
    declGlobal('__park_base', 'i32', 0)
    declGlobal('__park_cursor', 'i32', 0)
    declGlobal('__park_read', 'i32', 0)
    ctx.core.stdlib['__heap_mark'] = `(func $__heap_mark (result i32)
      (global.get $__heap))`
    ctx.core.stdlib['__heap_large'] = `(func $__heap_large (param $mark i32) (result i32)
      (i32.gt_u (i32.sub (global.get $__heap) (local.get $mark)) (i32.const 1073741824)))`
    ctx.core.stdlib['__park_begin'] = `(func $__park_begin (result f64)
      (local $base i32)
      (local.set $base (i32.and
        (i32.add (global.get $__heap) (i32.const ${PARK_GAP + 7}))
        (i32.const -8)))
      (if (i32.or
            (i32.lt_u (local.get $base) (global.get $__heap))
            (i32.gt_u (local.get $base) (i32.const ${PARK_END})))
        (then ${HEAP_EXHAUSTED_THROW}))
      (call $__memgrow (i32.const ${PARK_END}))
      (global.set $__park_base (local.get $base))
      (global.set $__park_cursor (local.get $base))
      (f64.const nan:${UNDEF_NAN}))`
    // Check before touching the lane: a wrapped cursor can overwrite the
    // static data and diagnostic records long before __park_finish runs.
    ctx.core.stdlib['__park_room'] = `(func $__park_room (param $bytes i64)
      (if (i32.or (i32.eqz (global.get $__park_base))
        (i32.gt_u (global.get $__heap) (global.get $__park_base)))
        (then (unreachable)))
      (if (i32.or
        (i32.lt_u (global.get $__park_cursor) (global.get $__park_base))
        (i64.gt_u (i64.add (i64.extend_i32_u (global.get $__park_cursor)) (local.get $bytes))
          (i64.const ${PARK_END >>> 0})))
        (then (unreachable))))`
    ctx.core.stdlib['__park_take'] = `(func $__park_take (param $bytes i64) (result i32)
      (local $p i32) (local $end i64)
      (local.set $p (global.get $__park_read))
      (if (i32.gt_u (global.get $__heap) (local.get $p)) (then (unreachable)))
      (local.set $end (i64.add (i64.extend_i32_u (local.get $p)) (local.get $bytes)))
      (if (i32.or
        (i32.lt_u (local.get $p) (global.get $__park_base))
        (i64.gt_u (local.get $end) (i64.extend_i32_u (global.get $__park_cursor))))
        (then (unreachable)))
      (global.set $__park_read (i32.wrap_i64 (local.get $end)))
      (local.get $p))`
    ctx.core.stdlib['__park_write_u8'] = `(func $__park_write_u8 (param $v i32) (result f64)
      (call $__park_room (i64.const 1))
      (i32.store8 (global.get $__park_cursor) (local.get $v))
      (global.set $__park_cursor (i32.add (global.get $__park_cursor) (i32.const 1)))
      (f64.const nan:${UNDEF_NAN}))`
    // Unsigned LEB128: tree lengths, intern indexes and most integer payloads
    // use one or two bytes. Reserve the complete encoding before its first store.
    ctx.core.stdlib['__park_write_u32'] = `(func $__park_write_u32 (param $v i32) (result f64)
      (local $n i32)
      (local.set $n (i32.div_u (i32.add (i32.sub (i32.const 32) (i32.clz (local.get $v))) (i32.const 6)) (i32.const 7)))
      (call $__park_room (i64.extend_i32_u (select (local.get $n) (i32.const 1) (local.get $n))))
      (loop $write
        (i32.store8 (global.get $__park_cursor)
          (i32.or (i32.and (local.get $v) (i32.const 127))
            (select (i32.const 128) (i32.const 0) (i32.gt_u (local.get $v) (i32.const 127)))))
        (global.set $__park_cursor (i32.add (global.get $__park_cursor) (i32.const 1)))
        (local.set $v (i32.shr_u (local.get $v) (i32.const 7)))
        (br_if $write (local.get $v)))
      (f64.const nan:${UNDEF_NAN}))`
    ctx.core.stdlib['__park_write_f64'] = `(func $__park_write_f64 (param $v f64) (result f64)
      (call $__park_room (i64.const 8))
      (f64.store (global.get $__park_cursor) (local.get $v))
      (global.set $__park_cursor (i32.add (global.get $__park_cursor) (i32.const 8)))
      (f64.const nan:${UNDEF_NAN}))`
    ctx.core.stdlib['__park_write_i64'] = `(func $__park_write_i64 (param $v i64) (result f64)
      (call $__park_room (i64.const 8))
      (i64.store (global.get $__park_cursor) (local.get $v))
      (global.set $__park_cursor (i32.add (global.get $__park_cursor) (i32.const 8)))
      (f64.const nan:${UNDEF_NAN}))`
    ctx.core.stdlib['__park_write_str'] = `(func $__park_write_str (param $s i64) (result f64)
      (local $len i32) (local $dst i32)
      (local.set $len (call $__str_length (local.get $s)))
      (call $__park_room (i64.add (i64.const 4)
        (i64.shl (i64.extend_i32_u (local.get $len)) (i64.const 1))))
      (local.set $dst (i32.add (global.get $__park_cursor) (i32.const 4)))
      (i32.store (global.get $__park_cursor) (local.get $len))
      (call $__str_copy (local.get $s) (local.get $dst) (local.get $len))
      (global.set $__park_cursor (i32.add (local.get $dst) (i32.shl (local.get $len) (i32.const 1))))
      (f64.const nan:${UNDEF_NAN}))`
    ctx.core.stdlib['__park_finish'] = `(func $__park_finish (result f64)
      (if (i32.gt_u (global.get $__heap) (global.get $__park_base)) (then (unreachable)))
      (if (i32.or
            (i32.lt_u (global.get $__park_cursor) (global.get $__park_base))
            (i32.gt_u (global.get $__park_cursor) (i32.const ${PARK_END})))
        (then (unreachable)))
      (f64.const nan:${UNDEF_NAN}))`
    ctx.core.stdlib['__park_read_u8'] = `(func $__park_read_u8 (result i32)
      (i32.load8_u (call $__park_take (i64.const 1))))`
    ctx.core.stdlib['__park_read_u32'] = `(func $__park_read_u32 (result i32)
      (local $v i32) (local $b i32) (local $shift i32)
      (loop $read
        (local.set $b (i32.load8_u (call $__park_take (i64.const 1))))
        (if (i32.and (i32.eq (local.get $shift) (i32.const 28)) (i32.gt_u (local.get $b) (i32.const 15)))
          (then (unreachable)))
        (local.set $v (i32.or (local.get $v)
          (i32.shl (i32.and (local.get $b) (i32.const 127)) (local.get $shift))))
        (local.set $shift (i32.add (local.get $shift) (i32.const 7)))
        (br_if $read (i32.and (local.get $b) (i32.const 128))))
      (local.get $v))`
    ctx.core.stdlib['__park_read_f64'] = `(func $__park_read_f64 (result f64)
      (f64.load (call $__park_take (i64.const 8))))`
    ctx.core.stdlib['__park_read_i64'] = `(func $__park_read_i64 (result i64)
      (i64.load (call $__park_take (i64.const 8))))`
    ctx.core.stdlib['__park_read_str'] = `(func $__park_read_str (result f64)
      (local $len i32) (local $src i32) (local $ptr i32)
      (local.set $len (i32.load (call $__park_take (i64.const 4))))
      (local.set $src (call $__park_take (i64.shl (i64.extend_i32_u (local.get $len)) (i64.const 1))))
      (if (i64.gt_u
        (i64.add (i64.extend_i32_u (global.get $__heap))
          (i64.add (i64.const 8) (i64.shl (i64.extend_i32_u (local.get $len)) (i64.const 1))))
        (i64.extend_i32_u (local.get $src))) (then (unreachable)))
      (local.set $ptr (call $__alloc (i32.add (i32.shl (local.get $len) (i32.const 1)) (i32.const 8))))
      (i32.store (local.get $ptr) (i32.const 0))
      (i32.store offset=4 (local.get $ptr) (local.get $len))
      (local.set $ptr (i32.add (local.get $ptr) (i32.const 8)))
      (memory.copy (local.get $ptr) (local.get $src) (i32.shl (local.get $len) (i32.const 1)))
      (call $__sso_norm
        (call $__mkptr (i32.const ${PTR.STRING}) (i32.const 0) (local.get $ptr))))`
    ctx.core.stdlib['__park_rewind'] = `(func $__park_rewind (result f64)
      (local $base i32) (local $end i32)
      (local.set $base (global.get $__park_base))
      (local.set $end (global.get $__park_cursor))
      (call $__clear)
      (global.set $__park_base (local.get $base))
      (global.set $__park_cursor (local.get $end))
      (global.set $__heap_end (i32.sub (local.get $base) (i32.const 8)))
      (global.set $__heap_end64 (i64.extend_i32_u (i32.sub (local.get $base) (i32.const 8))))
      (global.set $__park_read (local.get $base))
      (f64.const nan:${UNDEF_NAN}))`
    // A phase checkpoint (scripts/self.js checkpointPhase): the mark at a
    // phase's start, the growth since it, whether the phase kept its memory
    // to itself, a heap value kept by reference (its bits), and the rewind to
    // the mark once the phase's result is parked. Phases nest: what a mark
    // saves goes back to the caller's locals, never to a global.
    // The phase reads the escape flag as a rewound frame does
    // (optimize/arena-rewind.js): `__park_enter` saves the flag, hands it to
    // the lowest and clears it; `__park_low_enter` saves the lowest and starts
    // it afresh, as the outermost frame does, so a handler inside the phase
    // takes the lowest since the mark; `__park_base_enter` saves the base and
    // enters the mark as it, so that every censused store of a value made
    // since the mark into storage from before it lowers the flag below the
    // mark. An exception that leaves the phase skips `__park_end`, as it skips
    // a frame's epilogue: the compile it ends resets the globals.
    // `__park_safe` is the flag at or above the mark: the phase wrote into
    // nothing older than itself, and what it allocated goes with it.
    // `__park_end` hands the lower of the flag and the saved one, and of the
    // lowest and the saved one, to the frame around, and gives the base back. `__park_worth`: the parked bytes are
    // under half the growth, so the rewind frees more than the copy costs.
    // The rewind keeps everything below the mark. `__clear`'s durable heals
    // and global restores undo a round, not a phase: a phase's rewind resets
    // only the caches that may name memory above the mark (the dynamic-property
    // and enumeration caches, injected as `__clear` has them:
    // src/wat/assemble/stdlib-pull.js). The released memory is filled with
    // 0xFF, so a pointer into it that something kept traps at its first use
    // instead of reading the next phase's allocations. A durable log that grew
    // during the phase (`__durable_state`, the logs' counts and head) names the
    // phase's memory and its heal at `__clear` would read the release: the
    // rewind refuses it.
    ctx.core.stdlib['__park_mark'] = `(func $__park_mark (result i32)
      (global.get $__heap))`
    ctx.core.stdlib['__durable_state'] = `(func $__durable_state (result i64)
      (i64.or (i64.extend_i32_u (global.get $__durable_arr_log))
        (i64.shl (i64.extend_i32_u (global.get $__durable_fwd_n)) (i64.const 32))))`
    ctx.core.stdlib['__park_enter'] = `(func $__park_enter (result i32)
      (local $esave i32)
      (local.set $esave (global.get $__esc))
      (if (i32.lt_u (local.get $esave) (global.get $__esc_low)) (then (global.set $__esc_low (local.get $esave))))
      (global.set $__esc (i32.const -1))
      (local.get $esave))`
    ctx.core.stdlib['__park_low_enter'] = `(func $__park_low_enter (result i32)
      (local $lsave i32)
      (local.set $lsave (global.get $__esc_low))
      (global.set $__esc_low (i32.const -1))
      (local.get $lsave))`
    ctx.core.stdlib['__park_base_enter'] = `(func $__park_base_enter (param $mark i32) (result i32)
      (local $bsave i32)
      (local.set $bsave (global.get $__base))
      (global.set $__base (select (local.get $mark) (local.get $bsave) (i32.lt_u (local.get $mark) (local.get $bsave))))
      (local.get $bsave))`
    ctx.core.stdlib['__park_safe'] = `(func $__park_safe (param $mark i32) (result i32)
      (i32.ge_u (global.get $__esc) (local.get $mark)))`
    // The flag as it stands, for a diagnostic host.
    ctx.core.stdlib['__esc_get'] = `(func $__esc_get (result i32)
      (global.get $__esc))`
    ctx.core.stdlib['__park_worth'] = `(func $__park_worth (param $mark i32) (result i32)
      (i32.lt_u (i32.shl (i32.sub (global.get $__park_cursor) (global.get $__park_base)) (i32.const 1))
        (i32.sub (global.get $__heap) (local.get $mark))))`
    ctx.core.stdlib['__park_end'] = `(func $__park_end (param $esave i32) (param $bsave i32) (param $lsave i32) (result f64)
      (if (i32.lt_u (local.get $esave) (global.get $__esc)) (then (global.set $__esc (local.get $esave))))
      (if (i32.lt_u (local.get $lsave) (global.get $__esc_low)) (then (global.set $__esc_low (local.get $lsave))))
      (global.set $__base (local.get $bsave))
      (f64.const nan:${UNDEF_NAN}))`
    ctx.core.stdlib['__heap_since'] = `(func $__heap_since (param $mark i32) (result f64)
      (f64.convert_i32_u (i32.sub (global.get $__heap) (local.get $mark))))`
    ctx.core.stdlib['__park_write_ref'] = `(func $__park_write_ref (param $v f64) (result f64)
      (call $__park_room (i64.const 8))
      (i64.store (global.get $__park_cursor) (i64.reinterpret_f64 (local.get $v)))
      (global.set $__park_cursor (i32.add (global.get $__park_cursor) (i32.const 8)))
      (f64.const nan:${UNDEF_NAN}))`
    ctx.core.stdlib['__park_read_ref'] = `(func $__park_read_ref (result f64)
      (f64.load (call $__park_take (i64.const 8))))`
    // A typed array's bytes (the tape's columns, scripts/self.js park), copied whole.
    ctx.core.stdlib['__park_write_bytes'] = `(func $__park_write_bytes (param $src i32) (param $len i32) (result f64)
      (call $__park_room (i64.extend_i32_u (local.get $len)))
      (memory.copy (global.get $__park_cursor) (local.get $src) (local.get $len))
      (global.set $__park_cursor (i32.add (global.get $__park_cursor) (local.get $len)))
      (f64.const nan:${UNDEF_NAN}))`
    ctx.core.stdlib['__park_read_bytes'] = `(func $__park_read_bytes (param $dst i32) (param $len i32) (result f64)
      (memory.copy (local.get $dst) (call $__park_take (i64.extend_i32_u (local.get $len))) (local.get $len))
      (f64.const nan:${UNDEF_NAN}))`
    // A phase that wrote into storage older than itself keeps what it made
    // reachable and no more (scripts/self.js checkpointPhase): the compaction
    // (module/core/compact.js) over the phase's memory, the mark its floor,
    // with the module's roots, the phase's result and the phase itself (what
    // its closure captured) for roots. The phase could write only into
    // storage it reached, through module state or what it captured, and the
    // walk reaches below the floor whatever these reach, so every pointer
    // into the phase's memory is found and forwarded. The frames around the
    // phase hold nothing it made: their locals were written before it began.
    // The lane is idle between checkpoints (each park is read back at once),
    // so the scratch may take the memory past the heap. A phase that grew
    // less than half of what the last compaction walked keeps its memory: the
    // walk is of all the module holds, and that holds the walks to twice the
    // memory they examine. Past half the wasm32 address space every phase
    // compacts: there the memory left bounds the compile, not the walks.
    // Answers the result, forwarded. The move leaves the log of what escapes
    // wrote into full (module/core/compact.js `__gc_move`), and the frames
    // around the phase keep all as they return.
    ctx.core.stdlib['__gc_phase'] = () => `(func $__gc_phase (param $mark i32) (param $out f64) (param $run f64) (result f64)
      (if (i32.and
            (i32.lt_u (i32.sub (global.get $__heap) (local.get $mark)) (i32.shr_u (global.get $__g_cost) (i32.const 1)))
            (i32.lt_u (global.get $__heap) (i32.const -2147483648)))
        (then (return (local.get $out))))
      (global.set $__park_base (i32.const 0))
      (global.set $__park_cursor (i32.const 0))
      (global.set $__park_read (i32.const 0))
      (if (i32.eqz (call $__gc_begin (local.get $mark) (i32.const 0))) (then (return (local.get $out))))
      (call $__gc_push (i64.reinterpret_f64 (local.get $out)))
      (call $__gc_push (i64.reinterpret_f64 (local.get $run)))
      (call $__gc_walk)
      (local.set $out (f64.reinterpret_i64 (call $__gc_fwd (i64.reinterpret_f64 (local.get $out)))))
      (drop (call $__gc_move))
      (local.get $out))`
    ctx.core.stdlib['__park_rewind_to'] = `(func $__park_rewind_to (param $mark i32) (param $state i64) (result f64)
      (if (i32.or
            (i32.lt_u (local.get $mark) (global.get $__heap_reset))
            (i32.gt_u (local.get $mark) (global.get $__heap)))
        (then (unreachable)))
      (if (i64.ne (local.get $state) (call $__durable_state)) (then (unreachable)))
      (memory.fill (local.get $mark) (i32.const 255) (i32.sub (global.get $__heap) (local.get $mark)))
      (global.set $__heap (local.get $mark))
      (global.set $__heap_end (i32.sub (global.get $__park_base) (i32.const 8)))
      (global.set $__heap_end64 (i64.extend_i32_u (i32.sub (global.get $__park_base) (i32.const 8))))
      (global.set $__park_read (global.get $__park_base))
      (f64.const nan:${UNDEF_NAN}))`

  }

  // Build an insertion-ordered list of live slot offsets for a backing table at
  // $off (cap slots of $stride bytes): `__coll_order` a Set's or a Map's, whose
  // table already holds its entries in order (module/collection/ordered.js),
  // `__prop_order`/`__own_order` a HASH's, whose table places its entries by
  // hash. Returns a fresh i32 array (live-count entries) of slot offsets; a
  // HASH's are sorted by packed sequence (the insertion counter rides in each
  // entry's hash-word high 32 bits: collection/upsert.js's seqStore).
  // Every order-sensitive iteration (keys/values/entries, for-in, spread,
  // JSON, Map copy) walks this instead of raw slot order, so jz matches the JS
  // spec's insertion order. Lives in core (not collection) because object and
  // json iterate HASH tables without pulling the collection module. A HASH's
  // slots come in no order: up to ORDER_SORT_MIN entries an insertion sort
  // orders them, past it a radix sort (`__order_sort`), linear in the entries
  // where the insertion sort's work grows with their square.
  //
  // $__coll_order_n: the buffer's REAL live-entry extent, stamped into this global
  // right before return. Every caller that treats the returned buffer as a bound
  // list MUST read this (not the table's own header length word at off-8) as its
  // iteration bound — the header and the real gathered count are NOT guaranteed to
  // agree (audit: .work/evidence.md §Region arena's 5e77f814 entry — a `new
  // Map(existingMap)` copy trusting the header length read a zeroed slot past
  // __coll_order's actual output, decoding the kernel's own static string-table
  // data at address 0). A single caller-local capture right after the call (the
  // existing pattern every site already uses for its OWN loop-bound local) is
  // reentrancy-safe: nested __coll_order calls from within the loop body (e.g.
  // structuredClone/region-copy recursing into a nested Set/Map) only clobber the
  // global AFTER the outer bound is already captured into its own local.
  declGlobal('__coll_order_n', 'i32')
  // `propKeys`: the table holds property keys (a HASH, an object's dyn-prop
  // sidecar), which enumerate in [[OwnPropertyKeys]] order (10.1.11.1): array
  // indices ascending before the string keys in insertion order. A Map/Set
  // uses its existing sequence directly, with no rank buffer. Property ranks are computed once per slot
  // (u64: an index key is its index, any other key is 2^32 | sequence) into a
  // parallel buffer the sort moves alongside the slot offsets.
  const indexRank = () => ctx.core.stdlib['__char_at'] ? `(if (call $__is_str_key (i64.load offset=8 (local.get $slot)))
          (then
            (local.set $ix (call $__str_index_key (i64.load offset=8 (local.get $slot))))
            (if (i32.ne (local.get $ix) (i32.const -1)) (then (local.set $rank (i64.extend_i32_u (local.get $ix)))))))` : ''
  // the most entries the insertion sort orders; past it the radix sort's
  // passes cost less than its moves (__order_sort below)
  const ORDER_SORT_MIN = 64
  // A Set's or a Map's live entries: its table keeps them in insertion order
  // (module/collection/ordered.js), so the list is a walk of the appended
  // entries past the tombstones, sized by the appended count (never below the
  // live one), with no ranks and no sort.
  ctx.core.stdlib['__coll_order'] = () => `(func $__coll_order (param $off i32) (param $cap i32) (param $stride i32) (result i32)
    (local $i i32) (local $n i32) (local $slot i32) (local $buf i32) (local $used i32)
    (global.set $__coll_order_n (i32.const 0))
    (if (i32.lt_u (local.get $off) (i32.const ${HEAP.START})) (then (return (call $__alloc (i32.const 0)))))
    (local.set $used (i32.load ${ordUsedAddrWat('(local.get $off)', '(local.get $cap)', '(local.get $stride)')}))
    (local.set $buf (call $__alloc (i32.shl (local.get $used) (i32.const 2))))
    (block $done (loop $each
      (br_if $done (i32.ge_u (local.get $i) (local.get $used)))
      (local.set $slot (i32.add (local.get $off) (i32.mul (local.get $i) (local.get $stride))))
      (if (i64.ne (i64.load offset=8 (local.get $slot)) (i64.const ${TOMB_NAN}))
        (then
          (i32.store (i32.add (local.get $buf) (i32.shl (local.get $n) (i32.const 2))) (local.get $slot))
          (local.set $n (i32.add (local.get $n) (i32.const 1)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $each)))
    (global.set $__coll_order_n (local.get $n))
    (local.get $buf))`
  for (const [name, propKeys, symbols] of [['__prop_order', true, false], ['__own_order', true, true]])
  ctx.core.stdlib[name] = () => `(func $${name} (param $off i32) (param $cap i32) (param $stride i32) (result i32)
    (local $i i32) (local $n i32) (local $slot i32) (local $buf i32) (local $rk i32) ${propKeys ? '(local $ix i32)' : ''}
    (local $j i32) (local $k i32) (local $cur i32) (local $rank i64)
    ;; A null/empty backing pointer (off below the heap base) has no live slots —
    ;; ordering it yields the empty list. Guard before the $off-8 length read so a
    ;; degenerate receiver returns an empty buffer instead of faulting on load(-8).
    (global.set $__coll_order_n (i32.const 0))
    (if (i32.lt_u (local.get $off) (i32.const ${HEAP.START})) (then (return (call $__alloc (i32.const 0)))))
    (local.set $buf (call $__alloc (i32.shl (i32.load (i32.sub (local.get $off) (i32.const 8))) (i32.const 2))))
    ${propKeys ? '(local.set $rk (call $__alloc (i32.shl (i32.load (i32.sub (local.get $off) (i32.const 8))) (i32.const 3))))' : ''}
    ;; gather live slot offsets (occupied ⇔ hash word ≠ 0) and their ranks
    (block $gd (loop $gl
      (br_if $gd (i32.ge_s (local.get $i) (local.get $cap)))
      (local.set $slot (i32.add (local.get $off) (i32.mul (local.get $i) (local.get $stride))))
      (if ${propKeys && !symbols ? '(i32.and (call $__is_str_key (i64.load offset=8 (local.get $slot)))' : ''}(i32.and
            (i64.ne (i64.load (local.get $slot)) (i64.const 0))
            ;; skip healed zombie entries (durable-slot heal: key = TOMB sentinel)
            ${ctx.linkDemand.hiddenMembers ? `(i32.and (i32.ne (i32.load offset=4 (local.get $slot)) (i32.const ${HIDDEN_PROPERTY_SEQ}))` : ''}
            (i64.ne (i64.load (i32.add (local.get $slot) (i32.const 8))) (i64.const ${TOMB_NAN}))${ctx.linkDemand.hiddenMembers ? ')' : ''})${propKeys && !symbols ? ')' : ''}
        (then
          ${propKeys ? `(local.set $rank (i64.or ${symbols ? '(select (i64.const 0x100000000) (i64.const 0x200000000) (call $__is_str_key (i64.load offset=8 (local.get $slot))))' : '(i64.const 0x100000000)'} (i64.shr_u (i64.load (local.get $slot)) (i64.const 32))))
          ${indexRank()}` : ''}
          (i32.store (i32.add (local.get $buf) (i32.shl (local.get $n) (i32.const 2))) (local.get $slot))
          ${propKeys ? '(i64.store (i32.add (local.get $rk) (i32.shl (local.get $n) (i32.const 3))) (local.get $rank))' : ''}
          (local.set $n (i32.add (local.get $n) (i32.const 1)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $gl)))
    ;; past the bound a radix sort orders buf[0..n) by rank (core.js __order_sort)
    (if (i32.gt_u (local.get $n) (i32.const ${ORDER_SORT_MIN}))
      (then
        (call $__order_sort (local.get $buf) (local.get $rk) (local.get $n))
        (global.set $__coll_order_n (local.get $n))
        (return (local.get $buf))))
    ;; insertion-sort buf[0..n) ascending by rank (rk moves alongside)
    (local.set $j (i32.const 1))
    (block $sd (loop $sl
      (br_if $sd (i32.ge_s (local.get $j) (local.get $n)))
      (local.set $cur (i32.load (i32.add (local.get $buf) (i32.shl (local.get $j) (i32.const 2)))))
      (local.set $rank ${propKeys ? '(i64.load (i32.add (local.get $rk) (i32.shl (local.get $j) (i32.const 3))))' : '(i64.shr_u (i64.load (local.get $cur)) (i64.const 32))'})
      (local.set $k (i32.sub (local.get $j) (i32.const 1)))
      (block $id (loop $il
        (br_if $id (i32.lt_s (local.get $k) (i32.const 0)))
        (br_if $id (i64.le_u ${propKeys ? '(i64.load (i32.add (local.get $rk) (i32.shl (local.get $k) (i32.const 3))))' : '(i64.shr_u (i64.load (i32.load (i32.add (local.get $buf) (i32.shl (local.get $k) (i32.const 2))))) (i64.const 32))'} (local.get $rank)))
        (i32.store (i32.add (local.get $buf) (i32.shl (i32.add (local.get $k) (i32.const 1)) (i32.const 2)))
          (i32.load (i32.add (local.get $buf) (i32.shl (local.get $k) (i32.const 2)))))
        ${propKeys ? `(i64.store (i32.add (local.get $rk) (i32.shl (i32.add (local.get $k) (i32.const 1)) (i32.const 3)))
          (i64.load (i32.add (local.get $rk) (i32.shl (local.get $k) (i32.const 3)))))` : ''}
        (local.set $k (i32.sub (local.get $k) (i32.const 1)))
        (br $il)))
      (i32.store (i32.add (local.get $buf) (i32.shl (i32.add (local.get $k) (i32.const 1)) (i32.const 2))) (local.get $cur))
      ${propKeys ? '(i64.store (i32.add (local.get $rk) (i32.shl (i32.add (local.get $k) (i32.const 1)) (i32.const 3))) (local.get $rank))' : ''}
      (local.set $j (i32.add (local.get $j) (i32.const 1)))
      (br $sl)))
    (global.set $__coll_order_n (local.get $n))
    (local.get $buf))`
  // The order of n > ORDER_SORT_MIN gathered entries: an LSD radix sort of
  // buf[0..n) (slot offsets) by rank, a byte of `rank - lowest` a pass, as many
  // passes as the ranks' range has bytes, a pass whose byte every rank shares
  // skipped. Each pass is stable, so the passes compose: 2n + 256 steps a pass,
  // at most eight, where the insertion sort takes some n²/4 moves on slots in
  // hash order. `rk` holds the ranks beside the offsets (a property table's);
  // 0 reads each rank off its slot, the insertion sequence in the hash word's
  // high half (a Map's or a Set's). The order ends in the caller's buffer, and
  // the arena takes the scratch back, as typedarray.js __typed_rsort's does: an
  // enumeration keeps its buffer and no more.
  ctx.core.stdlib['__order_sort'] = () => {
    const heapTop = ctx.memory.shared ? `(i32.load (i32.const ${HEAP.PTR_ADDR}))` : '(global.get $__heap)'
    const at = (base, scale) => `(i32.add (local.get ${base}) (i32.shl (local.get $i) (i32.const ${scale})))`
    const rank = (b, r) => `(if (result i64) (local.get $rk) (then (i64.load ${at(r, 3)})) (else (i64.shr_u (i64.load (i32.load ${at(b, 2)})) (i64.const 32))))`
    const bucket = `(i32.add (local.get $cnt) (i32.shl (i32.wrap_i64 (i64.and (i64.shr_u (i64.sub (local.get $key) (local.get $lo)) (local.get $shift)) (i64.const 255))) (i32.const 2)))`
    return `(func $__order_sort (param $buf i32) (param $rk i32) (param $n i32)
    (local $i i32) (local $key i64) (local $lo i64) (local $hi i64) (local $shift i64)
    (local $sb i32) (local $sr i32) (local $db i32) (local $dr i32) (local $cnt i32) (local $d i32) (local $t i32) (local $sum i32) (local $save i32)
    (local.set $sb (local.get $buf)) (local.set $sr (local.get $rk))
    ;; the ranks' range
    (local.set $lo (i64.const -1))
    (block $md (loop $ml
      (br_if $md (i32.ge_u (local.get $i) (local.get $n)))
      (local.set $key ${rank('$sb', '$sr')})
      (if (i64.lt_u (local.get $key) (local.get $lo)) (then (local.set $lo (local.get $key))))
      (if (i64.gt_u (local.get $key) (local.get $hi)) (then (local.set $hi (local.get $key))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $ml)))
    (local.set $save ${heapTop})
    (local.set $db (call $__alloc (i32.shl (local.get $n) (i32.const 2))))
    (if (local.get $rk) (then (local.set $dr (call $__alloc (i32.shl (local.get $n) (i32.const 3))))))
    (local.set $cnt (call $__alloc (i32.const 1024)))
    (block $pd (loop $pl
      (br_if $pd (i64.ge_u (local.get $shift) (i64.const 64)))
      (br_if $pd (i64.eqz (i64.shr_u (i64.sub (local.get $hi) (local.get $lo)) (local.get $shift))))
      ;; each bucket's count
      (memory.fill (local.get $cnt) (i32.const 0) (i32.const 1024))
      (local.set $i (i32.const 0))
      (block $cd (loop $cl
        (br_if $cd (i32.ge_u (local.get $i) (local.get $n)))
        (local.set $key ${rank('$sb', '$sr')})
        (local.set $d ${bucket})
        (i32.store (local.get $d) (i32.add (i32.load (local.get $d)) (i32.const 1)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $cl)))
      (if (i32.ne (i32.load (local.get $d)) (local.get $n))
        (then
          ;; each bucket's first place, then every entry to its bucket's next one
          (local.set $sum (i32.const 0))
          (local.set $i (i32.const 0))
          (block $sd (loop $sl
            (br_if $sd (i32.ge_u (local.get $i) (i32.const 256)))
            (local.set $d ${at('$cnt', 2)})
            (local.set $t (i32.load (local.get $d)))
            (i32.store (local.get $d) (local.get $sum))
            (local.set $sum (i32.add (local.get $sum) (local.get $t)))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $sl)))
          (local.set $i (i32.const 0))
          (block $xd (loop $xl
            (br_if $xd (i32.ge_u (local.get $i) (local.get $n)))
            (local.set $key ${rank('$sb', '$sr')})
            (local.set $d ${bucket})
            (local.set $t (i32.load (local.get $d)))
            (i32.store (local.get $d) (i32.add (local.get $t) (i32.const 1)))
            (i32.store (i32.add (local.get $db) (i32.shl (local.get $t) (i32.const 2))) (i32.load ${at('$sb', 2)}))
            (if (local.get $rk) (then (i64.store (i32.add (local.get $dr) (i32.shl (local.get $t) (i32.const 3))) (local.get $key))))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $xl)))
          ;; the pass's order is the next pass's input
          (local.set $t (local.get $sb)) (local.set $sb (local.get $db)) (local.set $db (local.get $t))
          (local.set $t (local.get $sr)) (local.set $sr (local.get $dr)) (local.set $dr (local.get $t))))
      (local.set $shift (i64.add (local.get $shift) (i64.const 8)))
      (br $pl)))
    (if (i32.ne (local.get $sb) (local.get $buf))
      (then (memory.copy (local.get $buf) (local.get $sb) (i32.shl (local.get $n) (i32.const 2)))))${ctx.memory.shared ? '' : `
    (global.set $__heap (local.get $save))`})`
  }
  // Canonical array-index parse of a property key (-1 for any other key).
  ctx.core.stdlib['__str_index_key'] = stringIndexWat('__str_index_key', 4294967294)

  // for-in's HASH key enumeration with a 1-slot enum cache (V8's EnumCache analog).
  // A for-in over an unchanged dict re-derives the same key array every entry —
  // __coll_order buffer + out-array alloc + cap scan + sort per loop entry (the
  // dominant cost of any per-call `for (k in cfg)` pattern: jessie's comment
  // wrapper paid this per TOKEN). Cache the boxed key array keyed by
  // (table off, live len): an insert changes len, so it misses naturally with no
  // insert-side hook; the only len-preserving key-set change is delete-then-insert,
  // so HASH delete and table reuse (collection.js) clear the cache unconditionally;
  // `__clear` resets it (arena rewind can re-issue the cached off to a new table).
  // Grow/remint relocation is safe hook-free: reads resolve forwarding to the new
  // off (≠ cached), and a husk off is never re-issued within an arena epoch.
  // ONLY sound for for-in (`__keys_ro`), whose result is read-only by construction —
  // Object.keys must keep fresh-array semantics (callers may mutate the result).
  // $n (the table's own header length) stays the CACHE KEY — cheap, read before
  // __coll_order even runs, gating the whole fast path — but the OUTPUT array's
  // size and the fill loop's bound use $realN (__coll_order's own live-gathered
  // count) instead: a header/real-occupancy desync must not leave the returned
  // array's tail uninitialized (over-alloc from a stale-high header) or read past
  // __coll_order's actual buffer (see __coll_order's own header comment).
  ctx.core.stdlib['__hash_keys_ro'] = `(func $__hash_keys_ro (param $hbits i64) (result f64)
    (local $off i32) (local $n i32) (local $realN i32) (local $ord i32) (local $i i32) (local $out i32)
    (local.set $off (call $__ptr_offset (local.get $hbits)))
    ;; degenerate/null backing (off below heap base): empty result, uncached
    (if (i32.lt_u (local.get $off) (i32.const ${HEAP.START}))
      (then (return (call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0) (call $__alloc_hdr (i32.const 0) (i32.const 0))))))
    (local.set $n (i32.load (i32.sub (local.get $off) (i32.const 8))))
    (if (i32.and (i32.and (i32.eq (local.get $off) (global.get $__enumc_off))
                          (i32.eq (local.get $n) (global.get $__enumc_len)))
                 (i32.eq (global.get $__enumc_ep) (global.get $__enumc_epoch)))
      (then (return (global.get $__enumc_arr))))
    (local.set $ord (call $__prop_order (local.get $off)
      (i32.load (i32.sub (local.get $off) (i32.const 4))) (i32.const 24)))
    (local.set $realN (global.get $__coll_order_n))
    (local.set $out (call $__alloc_hdr (local.get $realN) (local.get $realN)))
    (block $brk (loop $l
      (br_if $brk (i32.ge_s (local.get $i) (local.get $realN)))
      (i64.store (i32.add (local.get $out) (i32.shl (local.get $i) (i32.const 3)))
        (i64.load (i32.add (i32.load (i32.add (local.get $ord) (i32.shl (local.get $i) (i32.const 2)))) (i32.const 8))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (global.set $__enumc_off (local.get $off))
    (global.set $__enumc_len (local.get $n))
    (global.set $__enumc_ep (global.get $__enumc_epoch))
    (global.set $__enumc_arr (call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0) (local.get $out)))
    (global.get $__enumc_arr))`

  // === Memory-based length/cap helpers (C-style headers) ===

  // Array/TypedArray/Buffer: [-8:len(i32)][-4:cap(i32)][data...]
  // For ARRAY/HASH/SET/MAP: len is element count.
  // For BUFFER: len is byte count. For owned TYPED: header stores byte count; len
  // is derived as byteLen >> log2(stride) so reinterpret views share their parent
  // BUFFER's header (zero-copy aliasing).
  // For TYPED subviews (aux bit 3 set): offset points to a 16-byte descriptor
  //   [0:byteLen(i32)][4:dataOff(i32)][8:parentOff(i32)][12:pad]
  // elemType = aux & 7, isView = aux & 8.
  // Callers mask to the eight element codes: shifts 0,0,1,1,2,2,2,3.
  // Only Float32 (code 6) differs from code >> 1.
  ctx.core.stdlib['__typed_shift'] = `(func $__typed_shift (param $et i32) (result i32)
    (i32.sub (i32.shr_u (local.get $et) (i32.const 1))
      (i32.eq (local.get $et) (i32.const 6))))`

  // Real data address for any TYPED ptr: owned → offset, view → [offset+4].
  ctx.core.stdlib['__typed_data'] = `(func $__typed_data (param $ptr i64) (result i32)
    (local $off i32)
    (local.set $off (i32.wrap_i64 (local.get $ptr)))
    (if (result i32) (i32.and (call $__ptr_aux (local.get $ptr)) (i32.const 8))
      (then (i32.load (i32.add (local.get $off) (i32.const 4))))
      (else (local.get $off))))`

  registerF16()

  // ToUint8Clamp (Uint8ClampedArray stores): NaN → 0, clamp [0,255],
  // round-half-to-even — f64.nearest IS ties-to-even.
  ctx.core.stdlib['__u8_clamp'] = `(func $__u8_clamp (param $v f64) (result i32)
    (if (f64.ne (local.get $v) (local.get $v)) (then (return (i32.const 0))))
    (i32.trunc_sat_f64_u (f64.nearest (f64.min (f64.max (local.get $v) (f64.const 0)) (f64.const 255)))))`

  // ES ToInt32 of any f64 (integer element stores, DataView setters, Atomics
  // values; String.fromCharCode masks its low 16 bits): the value mod 2^32 as a
  // signed word, NaN and ±Infinity → 0. Below 2^63 in magnitude the saturating
  // i64 truncation is exact and the wrap is the modulus. Otherwise split on the
  // biased IEEE exponent: from 1107 (|x| ≥ 2^84) every finite double is a
  // multiple of 2^32, and NaN/Infinity (2047) share that zero arm; between, the
  // low word is the significand's low bits shifted by exponent − 1075 (11..31)
  // — the implicit leading bit lands at 52 + shift, above the word — negated
  // for a negative sign. A narrower store keeps this word's low 8/16 bits: the
  // narrower modulus.
  ctx.core.stdlib['__to_int32'] = `(func $__to_int32 (param $x f64) (result i32)
    (local $bits i64) (local $exp i32) (local $v i32)
    (if (f64.lt (f64.abs (local.get $x)) (f64.const 9223372036854775808))
      (then (return (i32.wrap_i64 (i64.trunc_sat_f64_s (local.get $x))))))
    (local.set $bits (i64.reinterpret_f64 (local.get $x)))
    (local.set $exp (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bits) (i64.const 52))) (i32.const 2047)))
    (if (i32.ge_u (local.get $exp) (i32.const 1107)) (then (return (i32.const 0))))
    (local.set $v (i32.shl (i32.wrap_i64 (local.get $bits)) (i32.sub (local.get $exp) (i32.const 1075))))
    (select (i32.sub (i32.const 0) (local.get $v)) (local.get $v) (i64.lt_s (local.get $bits) (i64.const 0))))`

  // Hot (~85M calls in watr self-compile; nodes?.length, out.length …). The head
  // answers an array, its header length behind any forwarding, and a numeric typed
  // array, its byte length shifted by the element width (layout.js numTypedWat);
  // `__len_tail` is the whole length, for every other receiver.
  ctx.core.stdlib['__len'] = () => leanRuntime() ? lenBody('__len') : `(func $__len (param $ptr i64) (result i32)
    (local $off i32) (local $aux i32) (local $et i32) (local $s i32)
    (if (i32.and ${ptrIsWat(PTR.ARRAY)} (i32.ge_u (local.tee $off (i32.wrap_i64 (local.get $ptr))) (i32.const 8)))
      (then
        ${followForwardingWat('$off', { lowGuard: false })}
        (return (i32.load (i32.sub (local.get $off) (i32.const 8))))))
    ${typedLinked() ? numTypedWat(`(return (i32.shr_u ${typedBytesWat()} (local.get $s)))`) : ''}
    (call $__len_tail (local.get $ptr)))`

  ctx.core.stdlib['__len_tail'] = () => lenBody('__len_tail')
  const lenBody = (name) => `(func $${name} (param $ptr i64) (result i32)
    (local $bits i64) (local $t i32) (local $off i32) (local $aux i32)
    (local.set $bits (local.get $ptr))
    (local.set $t (i32.wrap_i64 (i64.and (i64.shr_u (local.get $bits) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (local.set $off (i32.wrap_i64 (i64.and (local.get $bits) (i64.const ${LAYOUT.OFFSET_MASK}))))
    ;; ARRAY fast path: follow forwarding inline, then load len at off-8.
    (if (result i32)
      (i32.and (i32.eq (local.get $t) (i32.const 1)) (i32.ge_u (local.get $off) (i32.const 8)))
      (then
        ${followForwardingWat('$off', { lowGuard: false })}
        (i32.load (i32.sub (local.get $off) (i32.const 8))))
      (else
        (if (result i32)
          (i32.and
            (i32.ge_u (local.get $off) (i32.const 8))
            (i32.or
              (i32.eq (local.get $t) (i32.const 3))
              (i32.or (i32.eq (local.get $t) (i32.const ${PTR.BUFFER}))
                (i32.or (i32.eq (local.get $t) (i32.const 7))
                  (i32.or (i32.eq (local.get $t) (i32.const 8)) (i32.eq (local.get $t) (i32.const 9)))))))
          (then
            (if (result i32) (i32.eq (local.get $t) (i32.const 3))
              (then
                (local.set $aux (i32.wrap_i64 (i64.and (i64.shr_u (local.get $bits) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK}))))
                ${typedLengthWat()})
              ;; HASH/SET/MAP/BUFFER: re-resolve offset so grown SET/MAP follow the
              ;; forwarding chain (HASH/BUFFER never forward → same inline offset).
              (else (i32.load (i32.sub (call $__ptr_offset (local.get $ptr)) (i32.const 8))))))
          (else (i32.const 0))))))`

  ctx.core.stdlib['__cap'] = () => `(func $__cap (param $ptr i64) (result i32)
    (local $t i32) (local $off i32) (local $aux i32)
    (local.set $t (call $__ptr_type (local.get $ptr)))
    (local.set $off (call $__ptr_offset (local.get $ptr)))
    (if (result i32)
      (i32.and
        (i32.ge_u (local.get $off) (i32.const 4))
        (i32.or
          (i32.or
            (i32.or (i32.eq (local.get $t) (i32.const 1)) (i32.eq (local.get $t) (i32.const 3)))
            (i32.eq (local.get $t) (i32.const ${PTR.BUFFER})))
          (i32.or (i32.eq (local.get $t) (i32.const 7))
            (i32.or (i32.eq (local.get $t) (i32.const 8)) (i32.eq (local.get $t) (i32.const 9))))))
      (then
        (if (result i32) (i32.eq (local.get $t) (i32.const 3))
          (then
            (local.set $aux (call $__ptr_aux (local.get $ptr)))
            (if (result i32) (i32.and (local.get $aux) (i32.const 8))
              ;; views are non-growable: cap = len (byteLen at [off])
              (then (i32.shr_u ${ctx.features.resizable ? '(call $__view_bytes (local.get $off))' : '(i32.load (local.get $off))'}
                               (call $__typed_shift (i32.and (local.get $aux) (i32.const 7)))))
              (else (i32.shr_u (i32.load (i32.sub (local.get $off) (i32.const 4)))
                               (call $__typed_shift (i32.and (local.get $aux) (i32.const 7)))))))
          (else (i32.load (i32.sub (local.get $off) (i32.const 4))))))
      (else (i32.const 0))))`

  // String length (UTF-16 code-unit count). Heap: [-4:len(i32)][chars...]; SSO (7-bit codec):
  // len at aux bits 10-12 (= payload bits 42-44). See module/string.js codec.
  ctx.core.stdlib['__str_len'] = `(func $__str_len (param $ptr i64) (result i32)
    (local $off i32) (local $aux i32)
    (if (i32.ne (call $__ptr_type (local.get $ptr)) (i32.const ${PTR.STRING}))
      (then (return (i32.const 0))))
    (local.set $aux (call $__ptr_aux (local.get $ptr)))
    (if (i32.and (local.get $aux) (i32.const ${LAYOUT.SSO_BIT}))
      (then (return (i32.and (i32.shr_u (local.get $aux) (i32.const 10)) (i32.const 7)))))
    (if (i32.and (local.get $aux) (i32.const ${LAYOUT.SLICE_BIT}))
      (then (return (i32.and (local.get $aux) (i32.const ${LAYOUT.SLICE_LEN_MASK})))))
    (local.set $off (call $__ptr_offset (local.get $ptr)))
    (if (result i32) (i32.ge_u (local.get $off) (i32.const 4))
      (then (i32.load (i32.sub (local.get $off) (i32.const 4))))
      (else (i32.const 0))))`

  // Set len in memory (for push/pop). Hot (~42M calls in watr self-compile).
  // Type/offset extraction inlined; forwarding loop only entered for ARRAY.
  ctx.core.stdlib['__set_len'] = () => `(func $__set_len (param $ptr i64) (param $len i32)
    (local $bits i64) (local $t i32) (local $off i32)
    (local.set $bits (local.get $ptr))
    (local.set $t (i32.wrap_i64 (i64.and (i64.shr_u (local.get $bits) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (local.set $off (i32.wrap_i64 (i64.and (local.get $bits) (i64.const ${LAYOUT.OFFSET_MASK}))))
    ;; Only ARRAY (1), TYPED (3), HASH (7), SET (8), MAP (9) carry an 8-byte header.
    ;; Of those, only ARRAY can be forwarded — follow the chain inline.
    (if
      (i32.and
        (i32.ge_u (local.get $off) (i32.const 8))
        (i32.or
          (i32.or (i32.eq (local.get $t) (i32.const 1)) (i32.eq (local.get $t) (i32.const 3)))
          (i32.or (i32.eq (local.get $t) (i32.const 7))
            (i32.or (i32.eq (local.get $t) (i32.const 8)) (i32.eq (local.get $t) (i32.const 9))))))
      (then
        (if (i32.eq (local.get $t) (i32.const 1))
          (then
            ${followForwardingWat('$off', { lowGuard: true })}
            ${durableArrSnapIR('off', 'ptr')})
          (else
            ${durableLenLogIR('off')}))
        (i32.store (i32.sub (local.get $off) (i32.const 8)) (local.get $len)))))`

  // Alloc header(16) + data(cap*stride). Layout: [propsPtr@-16(f64=0), len@-8, cap@-4],
  // data starts at returned offset. propsPtr at -16 holds a per-object dynamic-property hash
  // (NaN-boxed PTR.HASH) for ARRAY/HASH/MAP/SET; 0 means "no dyn props yet". This lets
  // __dyn_get_t / __dyn_set sidestep the global __dyn_props lookup on the hot path.
  // Read offsets relative to the returned data ptr stay unchanged (-8 len, -4 cap).
  // Default stride=8 (f64 NaN-boxed slot) — used by every Array/HASH/OBJECT alloc.
  // Specialized over a generic (len, cap, stride) helper to drop a fat (i32.const 8)
  // immediate at every call site (~20+) plus a param/local.get pair in the body.
  // Non-8 strides (Set: 16, Map/HASH probe: 24, TypedArray raw: 1) use __alloc_hdr_n.
  // A capacity is held to DENSE_MAX where it comes in, not here (module/array.js).
  // The RangeError of an allocation for a length or a table past its limit,
  // tested where it comes in (DENSE_MAX, TABLE_MAX).
  ctx.core.stdlib['__dense_check'] = `(func $__dense_check (param $n i32)
    (if (i32.gt_u (local.get $n) (i32.const ${DENSE_MAX})) (then ${HEAP_EXHAUSTED_THROW})))`
  ctx.core.stdlib['__table_check'] = `(func $__table_check (param $cap i32)
    (if (i32.gt_u (local.get $cap) (i32.const ${TABLE_MAX})) (then ${HEAP_EXHAUSTED_THROW})))`
  ctx.core.stdlib['__alloc_hdr'] = `(func $__alloc_hdr (param $len i32) (param $cap i32) (result i32)
    (local $ptr i32)
    (local.set $ptr (call $__alloc (i32.add (i32.const 16) (i32.shl (local.get $cap) (i32.const 3)))))
    (i64.store (local.get $ptr) (i64.const 0))
    (i32.store offset=8 (local.get $ptr) (local.get $len))
    (i32.store offset=12 (local.get $ptr) (local.get $cap))
    (i32.add (local.get $ptr) (i32.const 16)))`

  // Generic header allocator for non-8 strides: Set (16), Map probe (24), TypedArray raw (1).
  // Same 16-byte header layout as __alloc_hdr; per-entry stride is passed dynamically.
  // Header (16B) + cap*stride slots. Collections (Set/Map/HASH) key "empty slot"
  // off a zero hash word, so the slot region MUST start zeroed. The bump allocator
  // reuses memory after a heap reset (__clear) without re-zeroing, so we cannot
  // lean on fresh-page zeroing here — clear the slots explicitly. Also covers the
  // grow path, which rehashes into a freshly-allocated table expecting empties.
  ctx.core.stdlib['__alloc_hdr_n'] = `(func $__alloc_hdr_n (param $len i32) (param $cap i32) (param $stride i32) (result i32)
    (local $ptr i32)
    (local.set $ptr (call $__alloc (i32.add (i32.const 16) (i32.mul (local.get $cap) (local.get $stride)))))
    (i64.store (local.get $ptr) (i64.const 0))
    (i32.store offset=8 (local.get $ptr) (local.get $len))
    (i32.store offset=12 (local.get $ptr) (local.get $cap))
    (memory.fill (i32.add (local.get $ptr) (i32.const 16)) (i32.const 0) (i32.mul (local.get $cap) (local.get $stride)))
    (i32.add (local.get $ptr) (i32.const 16)))`

  // Shallow clone of an OBJECT or HASH, preserving its runtime type — the copy
  // semantics of a single unknown spread `{ ...src }` (module/object.js). Without
  // this, `{ ...src }` aliases src, so any later write to the result mutates the
  // source (a real bug: jz's own narrow.js had to route around it). Per JS spread,
  // the clone is SHALLOW: scalar slots are copied by value; nested object/string
  // pointers are shared (immutable strings; nested objects are aliased as in V8).
  //
  //  - OBJECT: alloc a fresh header'd object with the same schemaId and copy its N
  //    schema slots (N = key count of __schema_tbl[sid], robust to static-segment
  //    sources that carry no len/cap header). Then deep-copy the per-instance
  //    dyn-props HASH (base-16) so `o[k]=v` keys added before the spread carry over
  //    independently — heap objects only; static-segment objects have no header.
  //  - HASH: copy header + every probe slot wholesale (entries hold immutable
  //    string keys + scalar/pointer values — a byte copy is an independent dict).
  //  - anything else (primitive): nothing to clone, return as-is.
  // Thunked (not a plain template string) so heapResetWat()/the __dyn_props
  // presence check below read the FINAL declaration state — see collection.js's
  // heapResetWat comment for why.
  ctx.core.stdlib['__obj_clone'] = () => `(func $__obj_clone (param $v f64) (result f64)
    (local $bits i64) (local $t i32) (local $sid i32) (local $n i32) (local $cap i32)
    (local $src i32) (local $dst i32) (local $props i64)
    (local.set $bits (i64.reinterpret_f64 (local.get $v)))
    (local.set $t (call $__ptr_type (local.get $bits)))
    (if (i32.eq (local.get $t) (i32.const ${PTR.OBJECT}))
      (then
        (local.set $sid (call $__ptr_aux (local.get $bits)))
        (local.set $src (call $__ptr_offset (local.get $bits)))
        (local.set $n (i32.const 0))
        (if (i32.ne (global.get $__schema_tbl) (i32.const 0))
          (then (local.set $n (call $__len
            (i64.load (i32.add (global.get $__schema_tbl) (i32.shl (local.get $sid) (i32.const 3))))))))
        (local.set $cap (i32.add (local.get $n) (i32.eqz (local.get $n))))
        (local.set $dst (call $__alloc_hdr (i32.const 0) (local.get $cap)))
        (memory.copy (local.get $dst) (local.get $src) (i32.shl (local.get $n) (i32.const 3)))
        ;; the deleted-slot mask (layout.js) travels with the slots: a field deleted
        ;; from the source is absent from the clone
        (i32.store (i32.sub (local.get $dst) (i32.const 8)) ${deletedMaskWat('$src')})
        ;; Dyn-props (off-schema keys added by o[k]=v): heap-allocated sources
        ;; (src >= __heap_start) carry them at src-16 as a HASH sidecar
        ;; (populated by an init-time write, or by any write at all on an
        ;; EPHEMERAL source) and/or in the global __dyn_props table (populated
        ;; by a RUNTIME/post-init write on a DURABLE source — see
        ;; collection.js's heapResetWat for the full policy). Static-segment
        ;; sources (src < __heap_start) have no header — both checks below
        ;; are gated on src >= __heap_start so neither reads neighbor static
        ;; data. Prefers the sidecar when present (authoritative for a
        ;; DURABLE source's untouched init-time keys, and the only source for
        ;; an ephemeral one); falls back to the global entry otherwise. A
        ;; source with keys split across BOTH (some at init, more added at
        ;; runtime) clones only the sidecar's — a known narrow gap versus
        ;; Object.keys/JSON.stringify's full merge, accepted here because a
        ;; spread of such a genuinely mixed durable dict is materially rarer.
        (local.set $props (i64.load (i32.sub (local.get $src) (i32.const 16))))
        (if (i32.and (i32.ge_u (local.get $src) (global.get $__heap_start))
                     (i32.eq (call $__ptr_type (local.get $props)) (i32.const ${PTR.HASH})))
          (then (i64.store (i32.sub (local.get $dst) (i32.const 16))
            (i64.reinterpret_f64 (call $__obj_clone (f64.reinterpret_i64 (local.get $props))))))${ctx.scope.globals.has('__dyn_props') ? `
          (else
            (if (i32.and (i32.ge_u (local.get $src) (global.get $__heap_start))
                         (i32.lt_u (local.get $src) ${heapResetWat()}))
              (then
                (if (f64.ne (global.get $__dyn_props) (f64.const 0))
                  (then
                    (local.set $props (call $__ihash_get_local (i64.reinterpret_f64 (global.get $__dyn_props)) (i64.reinterpret_f64 (f64.convert_i32_s (local.get $src)))))
                    (if (i32.eqz (call $__is_nullish (local.get $props)))
                      (then (i64.store (i32.sub (local.get $dst) (i32.const 16))
                        (i64.reinterpret_f64 (call $__obj_clone (f64.reinterpret_i64 (local.get $props))))))))))))` : ''})
        (return (call $__mkptr (i32.const ${PTR.OBJECT}) (local.get $sid) (local.get $dst)))))
    (if (i32.eq (local.get $t) (i32.const ${PTR.HASH}))
      (then
        (local.set $cap (call $__cap (local.get $bits)))
        (local.set $src (call $__ptr_offset (local.get $bits)))
        ;; Copy the complete table layout: entries plus the optional fast lane.
        (local.set $dst (call $__alloc_hdr_n (i32.const 0) (local.get $cap) (i32.const ${MAP_ENTRY + lane})))
        (memory.copy
          (i32.sub (local.get $dst) (i32.const 16))
          (i32.sub (local.get $src) (i32.const 16))
          (i32.add (i32.const 16) (i32.mul (local.get $cap) (i32.const ${MAP_ENTRY + lane}))))
        (return (call $__mkptr (i32.const ${PTR.HASH}) (i32.const 0) (local.get $dst)))))
    (local.get $v))`

  // Allocator + exports are deferred: only included when memory is actually needed.
  // Any module using allocPtr/inc('__alloc') pulls these in via ctx.core.stdlibDeps.
  // compile.js emits _alloc/_clear exports + memory section only when __alloc is in includes.
  // Both wrappers now carry an explicit `$name` — previously anonymous
  // `(func (export …) …)`, which watr's printer renders `(func\n  (export …) …)`
  // (no space after `func`, since there's no name token to follow it). That's
  // valid WAT, but it breaks any naive `(func ` (trailing-space) text-boundary
  // split that treats every function as greppable-by-name — including several
  // test/optimizer.js WAT-shape probes (`wat.split('(func ').find(c =>
  // /^\$main\b/.test(c))`), which would silently vacuum this wrapper's own body
  // into whatever function happened to print immediately before it. Named
  // `$_alloc$exp`/`$_clear$exp` — the SAME `$name$exp` convention
  // src/compile/index.js uses for every other boundary-export wrapper (e.g.
  // `$main$exp`) — deliberately NOT `$__`-prefixed: test/minimal-output.js's
  // `deadInternalFuncs` treats any `$__foo` referenced exactly once in the module
  // text (its own definition — an export wrapper is never internally `call`ed,
  // only invoked by the host via its export string) as dead compiler
  // boilerplate, the same reason it hand-excludes `$__start`.
  ctx.core._allocRawFuncs = [
    '(func $_alloc$exp (export "__jz_alloc") (param $bytes i32) (result i32) (call $__alloc (local.get $bytes)))',
    '(func $_clear$exp (export "__jz_clear") (call $__clear))',
  ]

  // Not-nullish check: f64 WAT node is neither NULL_NAN nor UNDEF_NAN.
  // Routes through isNullish() so peepholes (ptrKind, NaN-boxed literal, local.get inline)
  // apply — otherwise this would always emit a __is_nullish call even for provable cases.
  const notNullish = v => ['i32.eqz', isNullish(v)]

  // Optional-chain wrapper: eval guard, if non-nullish emit access, else `undefined`.
  // Per spec, `null?.a` and `undefined?.a` both short-circuit to undefined, not null.
  const emitNullishGuarded = (guard, access) => typed(['if', ['result', 'f64'],
    notNullish(guard),
    ['then', access],
    ['else', ['f64.const', `nan:${UNDEF_NAN}`]]], 'f64')

  // === Shared dispatch helpers ===

  /** Emit .length access for a WASM f64 node. Monomorphize by vt, or runtime dispatch.
   *  ARRAY length is i32 at offset-8 — inline that load directly instead of calling
   *  __len which re-dispatches on type. ptrOffsetIR handles
   *  ARRAY forwarding (non-ARRAY skips the forwarding loop). Generic TYPED may
   *  be a DataView, whose byte bounds do not imply a length property. */
  function emitLengthAccess(va, vt, arrayOrTyped = false) {
    // jsstring carrier: receiver is an externref slot (boundary param tagged
    // `jsstring` by narrow.js phase J). Route to the `wasm:js-string` length
    // builtin directly — no SSO unbox, zero copy.
    if (va?.type === 'externref') {
      ctx.core.jsstring.add('length')
      return typed(['f64.convert_i32_s', ['call', '$__jss_length', va]], 'f64')
    }
    if (vt === VAL.ARRAY) {
      const off = ptrOffsetIR(va, vt)
      return typed(['f64.convert_i32_s', ['i32.load', ['i32.sub', off, ['i32.const', 8]]]], 'f64')
    }
    // Set/Map have no .length in JS — their count is `.size`. (The former
    // shared-layout __len shortcut returned the entry count here.)
    if (vt === VAL.SET || vt === VAL.MAP) return undefExpr()
    // Known string → byteLen via the active string rep. Pass the slot
    // carrier (f64 under nanbox-sso) — the rep op handles internal
    // reinterpret/wrap. The `?.` call site passes a bare `['local.get', $t]`
    // without a `.type` tag, so coerce defensively to f64.
    if (vt === VAL.STRING) {
      const f64Va = va?.type === 'f64' ? va : typed(va, 'f64')
      return typed(['f64.convert_i32_s', ctx.abi.string.ops.length(f64Va, ctx)], 'f64')
    }
    // Keep the DataView distinction even for a closed ARRAY|TYPED union.
    if (vt === VAL.TYPED || arrayOrTyped) {
      inc('__length.value')
      setLinkDemand('typedarray')
      return typed(['call', '$__length.value', ['i64.reinterpret_f64', va]], 'f64')
    }
    // Unknown → runtime dispatch via stdlib. Set/Map dispatch arms are pulled
    // only when user code actually constructs Set/Map (collection.js sets the
    // feature flags at the construction site); otherwise dispatch falls through
    // to ARRAY/STRING/TYPED. typedarray stays on because typed arrays are
    // commonly passed from JS via jz.memory.* without an in-program constructor.
    //
    // An unresolved receiver may be an internal object/HASH, host EXTERNAL,
    // array/typed/string, primitive, or nullish. __length owns that complete
    // runtime dispatch, including the shared nullish TypeError thrower.
    ctx.module.include('collection')
    ctx.module.include('array')
    ctx.runtime.schemaTblConsumed = true
    if (ctx.transform.targetProfile.envImports) setLinkDemand('external')
    inc('__length.value')
    setLinkDemand('typedarray')
    ctx.runtime.throws = true
    if (ctx.transform.optimize?.leanRuntime)
      return typed(['call', '$__length.value', ['i64.reinterpret_f64', va]], 'f64')
    // The array arm inline ahead of the dispatcher (an AST node under a
    // walker is the receiver at nearly every unresolved `.length`): the tag
    // test, one forwarding hop, the header word. Everything else dispatches.
    const t = temp('ln'), off = tempI32('lo')
    inc('__ptr_offset_fwd')
    const arm = helper => typed(['block', ['result', 'f64'],
      ['local.set', `$${t}`, va],
      ['if', ['result', 'f64'],
        ['i32.and', ptrTypeEq(['local.get', `$${t}`], PTR.ARRAY),
          ['i32.ge_u', ['local.tee', `$${off}`, ['i32.wrap_i64', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]], ['i32.const', 8]]],
        ['then',
          ['if', ['i32.eq', ['i32.load', ['i32.sub', ['local.get', `$${off}`], ['i32.const', 4]]], ['i32.const', -1]],
            ['then', ['local.set', `$${off}`, ['call', '$__ptr_offset_fwd', ['local.get', `$${off}`]]]]],
          ['f64.convert_i32_s', ['i32.load', ['i32.sub', ['local.get', `$${off}`], ['i32.const', 8]]]]],
        ['else', ['call', `$${helper}`, ['i64.reinterpret_f64', ['local.get', `$${t}`]]]]]], 'f64')
    const node = arm('__length.value')
    // A numeric consumer (src/ir/coerce.js toNumF64) takes the same arms
    // over the numeric helper, as it does for the bare `__length.value` call.
    node.numericLength = () => arm('__length')
    return node
  }

  // What the slot census holds a named receiver's field to: a signed word, a word of
  // either sign, nothing.
  const SLOT_WORD = 2, SLOT_EITHER_WORD = 1
  const EITHER_WORD_HULL = Object.freeze({ lo: -0x80000000, hi: 0xffffffff, int: true, nz: true, raw: null })
  const slotWordAt = (obj, prop) => typeof obj !== 'string' ? 0
    : ctx.schema.slotI32CertainAt?.(obj, prop) ? SLOT_WORD : ctx.schema.slotEitherWordAt?.(obj, prop) ? SLOT_EITHER_WORD : 0
  const slotWordBySid = (sid, prop) => ctx.schema.slotI32CertainBySid?.(sid, prop) ? SLOT_WORD : ctx.schema.slotEitherWordBySid?.(sid, prop) ? SLOT_EITHER_WORD : 0

  // Known-schema fields live in the object payload. Dynamic sidecars are only
  // for ad-hoc props on pointer-backed values, so schema reads should bypass it.
  // Slot val-types reach the emit-time consumer via valTypeOf → ctx.schema.slotVT
  // (read on the AST `.prop` node), not via tagging this IR node.
  // `obj`: the receiver expression, whose layouts mark the load for the optimizer's alias
  // test (src/ir/mem-alias.js); a packed union cell's read stays unmarked.
  // `word`: what the slot census holds the slot to (SLOT_WORD, SLOT_EITHER_WORD, 0).
  function emitSchemaSlotRead(baseExpr, idx, word, bigintProven, obj = null) {
    // An unboxed proven-non-ARRAY pointer (a structInline element cell, a narrowed local)
    // reaches ptrOffsetIR raw so it returns the offset directly — no `__ptr_offset` call.
    // Pre-boxing via asF64 strips ptrKind and forces every field read onto the call path
    // (the dcbb433 perf cliff on object/struct kernels — `p.x,p.y,p.z` per loop iteration).
    // A NaN-box or untyped value still routes through f64 for the reinterpret/forwarding path.
    const base = (baseExpr?.ptrKind != null && baseExpr.ptrKind !== VAL.ARRAY)
      ? baseExpr
      : (baseExpr?.type === 'f64' ? baseExpr : asF64(baseExpr))
    // Packed i32 cells (structInline + inlineCellI32, flag rides the cursor
    // node): the field IS a raw i32 at +idx*4 — one i32.load, no trunc_sat.
    // A BIGINT slot is never i32-certain (census invariant, program-facts.js
    // analyzeSchemaSlotIntCertain) and inlineCellI32 requires EVERY slot
    // i32-certain — bigintProven and cellI32 are mutually exclusive by
    // construction, so this arm never needs to consult bigintProven at all.
    if (baseExpr?.cellI32) return typed(packedI32.ops.load(ptrOffsetIR(base, VAL.OBJECT), idx), 'i32')
    const load = markField(ctx.abi.object.ops.load(ptrOffsetIR(base, VAL.OBJECT), idx), obj, idx)
    // Strict-int32 slot (ctx.schema.slotI32CertainAt — every censused write is
    // exactly-int32, never -0): land the value directly in i32. trunc_sat of
    // such an f64 is a value-exact round-trip, and every int consumer skips
    // the ToInt32 guard/convert battery the f64 route pays (the immutable
    // kernel's per-field cost). A float consumer reads the load itself
    // (ir/numeric.js asF64, `wordOf`), not the truncation converted back.
    if (word === SLOT_WORD) return Object.assign(typed(['i32.trunc_sat_f64_s', load], 'i32'), { wordOf: typed(load, 'f64') })
    // A word of either sign (every censused write an integer from -2^31 to 2^32 - 1,
    // never -0) stays the float it is stored as, bounded: its ToInt32 is its low word
    // with no test, and a sum of such under ToInt32 adds words (ir/numeric.js hullWord,
    // narrowI32).
    if (word === SLOT_EITHER_WORD) return Object.assign(typed(load, 'f64'), { numHull: EITHER_WORD_HULL })
    // CARRIER PROGRAM §15/§16: the third read surface Slice 3's arm inventory
    // never enumerated. A PROVEN-BIGINT slot (ctx.schema.slotBigintProvenAt/
    // BySid, module/schema.js — every write to this slot is proven BIGINT
    // AND the schema's write side boxes it) is UNCONDITIONALLY boxed by
    // construction (module/object.js's literal/spread construction, this
    // file's dot-assign and structInline element-store arms all derive from
    // the SAME per-schema fact) — a static read may unbox it directly instead
    // of handing a registry-only box pointer to every consumer as if it were
    // the field's raw value (the original §15 corruption: `LAYOUT.
    // NAN_PREFIX_BITS`'s bare f64.load fed a boxed pointer's own bits straight
    // into arithmetic). Returns the raw i64 payload — typed 'i64', mirroring
    // readI64/unboxBigInt's own convention (src/ir.js): a generic consumer
    // (asF64) reinterprets those bits into the SAME opaque f64 carrier every
    // OTHER unboxed BigInt value uses by default in this compiler, and any
    // consumer that reaches a genuine W-sink re-boxes fresh via carrierF64's
    // unconditional inline-expression fallback (this `.` node is an Array,
    // valTypeOf resolves BIGINT via slotVT) — exactly how every other inline
    // BIGINT expression already round-trips. UNPROVEN reads (bigintProven
    // false) fall through unchanged: the box keeps flowing as an opaque f64
    // value, which registry-aware consumers ($__dyn_get/$__typeof/$__to_num/
    // $__eq) already handle correctly per Slice 3.
    if (bigintProven) return unboxBigInt(typed(load, 'f64'))
    return typed(load, 'f64')
  }

  // Top 32 bits of the i64 NaN-box carrier: NAN_PREFIX | PTR tag (TAG_SHIFT=47)
  // | schemaId aux (AUX_SHIFT=32) — layout.js packs all three above bit 31, so
  // masking the whole high word and comparing to encodePtrHi(OBJECT, sid) proves
  // "is an OBJECT" AND "is exactly this schema" in one i64 compare; the low
  // word (this instance's heap offset) is irrelevant and stays unmasked.
  // (OBJECT_SCHEMA_HI_MASK / objectSchemaGuardHex now live in layout.js — shared
  // with src/ir.js's Error-schema toStrI64 guard, same encoding, one definition.)

  /** Devirtualization-guard eligibility for emitSchemaSlotGuarded's `va`
   *  receiver — the STRUCTURAL precondition behind the historical incidental
   *  `va.type === 'f64'` call-site check (bc48ac02), enumerated once and
   *  enforced explicitly: both call sites below consult it before even
   *  building a guard, and emitSchemaSlotGuarded itself asserts it at entry
   *  (.work/evidence.md §lane-4 re-land spec) so a future third call site
   *  can't silently reopen the gap. `va` must be a genuine per-instance
   *  NaN-boxed carrier — the ONE representation `ctx.schema.guardedSlotOf`'s
   *  mask compare and the write-side slot census (module/object.js's
   *  literal/spread construction) were proven against:
   *
   *   - va.type !== 'f64': anything not already a plain boxed f64 value.
   *     emitSchemaSlotGuarded's own `va?.type ? va : typed(va, 'f64')` trusts
   *     an already-tagged node's `.type` verbatim, so an untagged node whose
   *     real wasm-level type is i32 gets force-relabeled 'f64' and reaches a
   *     bit-preserving `i64.reinterpret_f64` over what is actually an
   *     i32 operand — invalid wasm. Found empirically self-compiling jz's
   *     own ~50K-line source (npm run build; bc48ac02) — the two bench
   *     specimens and the unit/differential suite never produced the shape.
   *   - va.ptrKind != null: an unboxed pointer-narrowed local/global/element
   *     cell (i32-typed — ir.js's boxPtrIR documents "f64-typed nodes are
   *     never ptrKind-tagged", which already implies this from the va.type
   *     check above; kept explicit so this contract does not silently ride
   *     on that OTHER invariant holding forever). The one instance of this
   *     shape that IS soundly devirtualizable — a narrowed pointer whose
   *     `.ptrAux` names the exact schema — already resolves BETTER, one
   *     level up in emitPropAccess (the `va.ptrAux != null` short-circuit
   *     straight into emitSchemaSlotRead: zero runtime check, vs. this
   *     guard's one compare). Any ptrKind receiver that still reaches THIS
   *     arm has already failed that short-circuit — either its schema is
   *     known but provably lacks `prop` (the guard, aimed at a DIFFERENT
   *     schema by construction, can then only ever miss — sound but dead
   *     weight, not worth special-casing) or it has no resolvable schema
   *     at all, which in practice today means the case below.
   *   - va.cellI32: a packed struct/union-cell address riding the uniform
   *     f64 ABI in disguise (module/array.js's union-inline cursor
   *     construction; src/ir.js readVar's "Union-cursor PARAM" arm — a
   *     cursor whose callee couldn't be carrier-specialized, per
   *     src/compile/narrow.js specializeUnionCursorParams's own doc: "The
   *     f64 original keeps the generic body for any caller specialization
   *     can't see"). These carry NO real per-instance schema id: the cell
   *     never gets `.ptrAux` set at construction (module/array.js), so
   *     boxing it (asF64's `n.ptrAux || 0` fallback) NaN-boxes it with a
   *     PLACEHOLDER aux of 0. The guard's mask compare can then spuriously
   *     match whichever schema happens to be id 0, regardless of the
   *     cursor's actual member — and even on a genuine match, `fast`'s
   *     `ctx.abi.object.ops.load` uses the wrong (ordinary per-schema
   *     f64-slot) layout for what is actually a packed i32 cell. Silent
   *     wrong-value, not something wasm validation can catch. */
  // A guard reads the receiver once per arm: it must be a read that repeats
  // without effect (a local, a global, a load, address arithmetic), never a
  // call whose repetition would rerun the callee.
  const REPEATABLE_OPS = new Set(['local.get', 'global.get', 'i32.const', 'i64.const', 'f64.const',
    'f64.load', 'i64.load', 'i32.load', 'i64.reinterpret_f64', 'f64.reinterpret_i64', 'i32.wrap_i64', 'i64.extend_i32_u', 'i64.extend_i32_s',
    'i64.and', 'i64.or', 'i64.shl', 'i64.shr_u', 'i32.and', 'i32.or', 'i32.add', 'i32.sub', 'i32.shl', 'i32.shr_u'])
  const isRepeatableRead = (n) => Array.isArray(n) && REPEATABLE_OPS.has(n[0]) && n.slice(1).every(c => !Array.isArray(c) || isRepeatableRead(c))
  function schemaGuardOk(va) {
    return va?.type === 'f64' && va.ptrKind == null && !va.cellI32 && isRepeatableRead(va)
  }

  /** Monomorphic schema-slot devirtualization for a receiver whose static type
   *  is fully unknown (emitPropAccess's `vt == null` case, the __dyn_get_any_t_h
   *  path). `guard` (from ctx.schema.guardedSlotOf) proves `prop` names a field
   *  on exactly one registered schema program-wide: the subscript dispatch-
   *  descriptor pattern (`d.op`/`d.l`/`d.word`) and jz's own emit-table/IR-node
   *  reads under self-compile are both a hot dot-read whose receiver is ALWAYS
   *  that one schema in practice, even though it flows through a parameter or
   *  array element the static analysis never pins to VAL.OBJECT.
   *
   *  Emits a single masked i64 compare (OBJECT_SCHEMA_HI_MASK) then a direct
   *  payload-slot load; any other receiver (a different schema, or not an
   *  OBJECT at all) falls to `slow()` — the exact call this site would have
   *  emitted with no guard at all, so this can only ever be as fast, never
   *  wrong. Soundness: collection.js's __dyn_set schema arm
   *  (buildObjectSchemaSetArm) mirrors every dynamic write to a schema-named
   *  key into the payload slot, so the slot stays authoritative even after an
   *  `obj[k] = v` write through the dyn-props sidecar/global table — schema
   *  fields are never shadowed by a dynamic write. */
  /** A read through a receiver of a few possible shapes (the summary's shape
   *  set): one masked compare per shape that names the field, its slot load on
   *  a hit, `slow()` (the exact dynamic read) when none matches. No frame
   *  temp: a read emitted here may be hoisted into another frame (a module
   *  initializer), so the receiver, a pure read, is cloned per use as in
   *  emitSchemaSlotGuarded. Every arm is bit-identical to the dynamic read for
   *  the shape it proves, so this can only be as fast, never wrong. */
  function emitSchemaSlotGuardedMulti(va, guards, slow, prop) {
    if (!schemaGuardOk(va))
      err(`compiler internal: emitSchemaSlotGuardedMulti requires a plain NaN-boxed f64 receiver for '${prop}'`)
    const bits = () => asI64(typed(cloneIR(va), 'f64'))
    let chain = asF64(slow())
    for (let i = guards.length - 1; i >= 0; i--) {
      const { sid, slot } = guards[i]
      const off = ['i32.wrap_i64', ['i64.and', bits(), ['i64.const', LAYOUT.OFFSET_MASK]]]
      chain = typed(['if', ['result', 'f64'],
        ['i64.eq', ['i64.and', bits(), ['i64.const', OBJECT_SCHEMA_HI_MASK]], ['i64.const', objectSchemaGuardHex(sid)]],
        ['then', schemaValueIR(cloneIR(va), slot, typed(ctx.abi.object.ops.load(off, slot), 'f64'), sid)],
        ['else', chain]], 'f64')
    }
    return chain
  }
  // The shape-set guard chain serves where devirtSchemaReads (optimize/devirt.js)
  // does not run: the size tier keeps the shared dispatcher, and the pass, when
  // on, dispatches a program of few schemas itself (with a sid cache and
  // duplicate-read reuse this chain lacks).
  const shapeGuardsOn = () => !ctx.transform.optimize?.leanRuntime &&
    !(ctx.transform.optimize?.devirtSchemaReads !== false && (ctx.transform.optFlags & OPTF.devirtDynProps) && ctx.schema.list.length <= 24)
  const shapeGuards = (va, obj, prop) => schemaGuardOk(va) && !ctx.func._schemaSpecSlow && shapeGuardsOn()
    ? ctx.schema.guardsFor(ctx.summary?.at(ctx.func.current).shapesOfExpr(obj), prop) : null
  ctx.schema.shapeGuardsOn = shapeGuardsOn
  function emitSchemaSlotGuarded(va, guard, slow, prop) {
    // Structural precondition (schemaGuardOk's doc, above): every caller MUST
    // pre-check this — asserted again here, not just trusted, so a future
    // call site that forgets fails LOUD (a clear compiler-internal error) at
    // the exact emit point instead of silently miscompiling, only catchable
    // by exhaustive self-compilation (the way bc48ac02's original gate gap
    // was actually found).
    if (!schemaGuardOk(va))
      err(`compiler internal: emitSchemaSlotGuarded requires a plain NaN-boxed f64 receiver for '${prop}' (schemaGuardOk) — got type=${va?.type ?? '<untyped>'} ptrKind=${va?.ptrKind ?? 'null'} cellI32=${!!va?.cellI32}`)
    // Clone: `slow` is a closure the CALLER built over the same `va` object
    // (emitPropAccess's `const slow = () => …emitDynGetAnyTyped(va, …)`), so this
    // function's own use of `va` below and the caller's use inside `slow()` would
    // otherwise be the SAME node appearing twice in the final if/then/else tree —
    // one logical read, but two tree positions. A later pass that walks the tree
    // once per node identity (not per position) — e.g. local-slot lifetime/reuse
    // analysis — sees only the FIRST occurrence's use and can free/reassign the
    // local behind the second, producing whatever locals happen to be resident at
    // that point (see cloneIR's doc; ir.js). va is a pure receiver read (a local/
    // cell load), safe to duplicate as long as each occurrence is its own object.
    va = cloneIR(va)
    const bits = asI64(va?.type ? va : typed(va, 'f64'))
    const cond = ['i64.eq',
      ['i64.and', bits, ['i64.const', OBJECT_SCHEMA_HI_MASK]],
      ['i64.const', objectSchemaGuardHex(guard.sid)]]
    // PTR.OBJECT never forwards (FORWARDING_MASK — ctx.js — only ARRAY/HASH/
    // SET/MAP headers relocate on growth), so once the guard above has proven
    // the tag, the payload offset is a bare mask: no __ptr_offset call needed.
    // ptrOffsetIR (src/ir.js) always emits that call for an untyped node — it
    // has no way to know the forwarding check is dead here — so this inlines
    // the same extraction __ptr_offset itself would perform for an OBJECT tag.
    const off = ['i32.wrap_i64', ['i64.and', bits, ['i64.const', LAYOUT.OFFSET_MASK]]]
    // CARRIER PROGRAM §15/§16 (verified, not threaded — unlike emitSchemaSlotRead's
    // other call sites): `slow()` is a GENUINE dynamic dispatch whose receiver
    // could be any schema or none — it always returns the box itself (a valid
    // NaN-boxed f64), never an unboxed payload, because a registry-aware reader
    // can't statically prove a uniform kind. `fast`, below, must produce the
    // exact SAME representation: a wasm `if` requires both arms to share one
    // value type, and any downstream consumer of this merged result (readI64,
    // carrierF64) needs ONE consistent contract across both arms, not "box on
    // miss, raw payload on hit". So even when guard.sid/guard.slot IS a proven-
    // BIGINT-boxed slot (ctx.schema.slotBigintProvenBySid), `fast`'s plain load
    // is already correct AS-IS: it returns the box, matching `slow()` exactly —
    // no unbox belongs here. (A future dedicated arm COULD unbox both sides at
    // once by wrapping the whole `if` post-hoc, but no such consumer exists
    // today — left as a documented no-op rather than adding unused plumbing.)
    // CONSERVATIVE PAIRING (coordinator ruling, .work/archive/context-sensitivity-
    // survey.md) — re-verified, explicitly excluded, not just left alone:
    // this arm's OWN output stays box-or-raw either way (unchanged above),
    // and the new dispatch lives one layer up, at readI64 (src/ir.js) — it
    // consults the ORIGINAL source AST node (`.prop`), not which internal
    // branch (this guard, or a plain schema read) produced the value, so a
    // guarded read's combined fast/slow result is already covered by readI64
    // once IT fires — no separate wiring needed here. It structurally never
    // fires for THIS site's own `obj` though: readI64's predicate needs
    // `obj` itself bound to a resolvable schemaId (ctx.schema.slotBigintBoxedAt),
    // and this whole function only runs when `obj`'s kind is fully unknown
    // (emitPropAccess's `vt == null` branch) — the same "structural fallback
    // gets false" scope-out §16 already established for the chain-receiver
    // case, not a new gap.
    const fast = schemaValueIR(cloneIR(va), guard.slot, typed(ctx.abi.object.ops.load(off, guard.slot), 'f64'), guard.sid)
    const ir = typed(['if', ['result', 'f64'],
      cond,
      ['then', fast],
      ['else', slow()]], 'f64')
    // Slot-kind stamp for ToNumber sinking (toNumF64): when the ONE schema
    // this guard proves censuses the slot as NUMBER — and the prop is never
    // written anywhere (a write could store any kind) — the guard-HIT arm's
    // raw load is already a plain number. toNumF64 then coerces only the
    // dyn-miss arm instead of wrapping the whole read in __to_num — the
    // shapes-dispatch pattern's per-field coercion collapses on the hot path.
    if (ctx.schema.slotVTBySid(guard.sid, prop) === VAL.NUMBER
        && ctx.types.writtenProps && !ctx.types.writtenProps.has(prop))
      ir.guardedNumSlot = true
    return ir
  }

  function emitHashGetLocalConst(base, key, prop) {
    inc('__hash_get_local_h')
    const receiver = asI64(base?.type ? base : typed(base, 'f64'))
    return typed(['f64.reinterpret_i64', ['call', '$__hash_get_local_h', receiver, key, ['i32.const', strHashLiteral(prop)]]], 'f64')
  }

  // Every call site embeds `receiver` a SECOND time directly (as the dyn-get
  // call's own receiver arg) alongside this function's result — clone so the two
  // occurrences are distinct node objects (see emitSchemaSlotGuarded's comment /
  // cloneIR's doc for why aliased IR nodes are unsound to leave standing).
  function emitTypeTag(receiver, vt) {
    const p = valKindToPtr(vt)
    if (p != null) return ['i32.const', p]
    inc('__ptr_type')
    return ['call', '$__ptr_type', cloneIR(receiver)]
  }

  // Typed dynamic dispatch consumes an unknown receiver twice: once as the
  // value and once to read its tag. Leaf reads are safe to clone. Effectful
  // receivers use an untyped wrapper that computes the tag from its parameter.
  const repeatableReceiver = receiver => {
    let node = receiver
    if (Array.isArray(node) && node[0] === 'i64.reinterpret_f64') node = node[1]
    return Array.isArray(node) && (node[0] === 'local.get' || node[0] === 'global.get' ||
      node[0] === 'i64.const' || node[0] === 'f64.const' || node[0] === 'i32.const')
  }
  const withReceiverTag = (base, vt, useTyped, useUntyped) => {
    const receiver = asI64(base?.type ? base : typed(base, 'f64'))
    return valKindToPtr(vt) != null || repeatableReceiver(receiver)
      ? useTyped(receiver, emitTypeTag(receiver, vt))
      : useUntyped(receiver)
  }

  function emitDynGetExprTyped(base, key, vt, prop) {
    ctx.module.include('collection')
    // Constant string key: fold the FNV hash at compile time and call the
    // prehashed body — no __str_hash on every access. A key that is a canonical
    // index ('1') takes the run-time entry, the one that reads a string's unit
    // there (module/collection.js __dyn_get_t): the prehashed read holds none.
    if (typeof prop === 'string' && !isArrayIndexKey(prop)) {
      ctx.module.include('array')
      inc('__dyn_get_expr_t_h')
      return withReceiverTag(base, vt, (receiver, typeTag) => {
        const call = ['call', '$__dyn_get_expr_t_h', receiver, key, typeTag, ['i32.const', strHashLiteral(prop)]]
        // Schema-set devirt marker, with the same contract as emitDynGetAnyTyped below
        // (identical 4-arg layout); without it the wasi host (linkDemand.external
        // off routes reads here) never devirtualizes megamorphic prop reads.
        // A branch-versioned fallback is already dominated by a failed exact-sid
        // guard; rebuilding per-read schema tables there is dead overhead.
        if ((ctx.transform.optFlags & OPTF.devirtDynProps) && !ctx.func._schemaSpecSlow) {
          call.dvProp = prop
          call.dvObject = vt === VAL.OBJECT
        }
        return typed(['f64.reinterpret_i64', call], 'f64')
      }, receiver => {
        inc('__dyn_get_expr_h')
        return typed(['f64.reinterpret_i64', ['call', '$__dyn_get_expr_h', receiver, key,
          ['i32.const', strHashLiteral(prop)]]], 'f64')
      })
    }
    inc('__dyn_get_expr_t')
    return withReceiverTag(base, vt, (receiver, typeTag) =>
      typed(['f64.reinterpret_i64', ['call', '$__dyn_get_expr_t', receiver, key, typeTag]], 'f64'),
    receiver => {
      inc('__dyn_get_expr')
      return typed(['f64.reinterpret_i64', ['call', '$__dyn_get_expr', receiver, key]], 'f64')
    })
  }

  function emitDynGetAnyTyped(base, key, vt, prop, devirt = true) {
    // The dispatchers live in the collection module, as emitDynGetExprTyped's do.
    ctx.module.include('collection')
    // Constant string key: fold the FNV hash at compile time and call the
    // prehashed body — no __str_hash on every access (hot for `parse.step` etc).
    // A canonical index key takes the run-time entry, as emitDynGetExprTyped's.
    if (typeof prop === 'string' && !isArrayIndexKey(prop)) {
      inc('__dyn_get_any_t_h')
      return withReceiverTag(base, vt, (receiver, typeTag) => {
        const call = ['call', '$__dyn_get_any_t_h', receiver, key, typeTag, ['i32.const', strHashLiteral(prop)]]
        // Schema-set devirt marker: the optimizer (devirtSchemaReads) rewrites this
        // megamorphic probe into a br_table over the module's registered schemas,
        // direct slot loads per schema, this call as the always-sound default arm.
        // Tagged here (not built) because schema.list is still growing while
        // function bodies emit; the pass runs after module init completes.
        if (devirt && (ctx.transform.optFlags & OPTF.devirtDynProps) && !ctx.func._schemaSpecSlow) {
          call.dvProp = prop
          call.dvObject = vt === VAL.OBJECT
        }
        return typed(['f64.reinterpret_i64', call], 'f64')
      }, receiver => {
        inc('__dyn_get_any_h')
        return typed(['f64.reinterpret_i64', ['call', '$__dyn_get_any_h', receiver, key,
          ['i32.const', strHashLiteral(prop)]]], 'f64')
      })
    }
    inc('__dyn_get_any_t')
    return withReceiverTag(base, vt, (receiver, typeTag) =>
      typed(['f64.reinterpret_i64', ['call', '$__dyn_get_any_t', receiver, key, typeTag]], 'f64'),
    receiver => {
      inc('__dyn_get_any')
      return typed(['f64.reinterpret_i64', ['call', '$__dyn_get_any', receiver, key]], 'f64')
    })
  }

  // Walk an AST expression that may resolve to an OBJECT literal at compile
  // time. Returns the literal `['{}', ...]` node, or null. Handles direct
  // literals and `.prop` chains over them. Spread props are unsupported —
  // they shift slot positions and would need their own resolution.
  function literalAst(obj) {
    if (Array.isArray(obj) && obj[0] === '{}') {
      // Bail on spreads — they change effective slot ordering.
      const props = obj.slice(1)
      const flat = props.length === 1 && Array.isArray(props[0]) && props[0][0] === ','
        ? props[0].slice(1) : props
      for (const p of flat) if (Array.isArray(p) && p[0] === '...') return null
      return obj
    }
    if (Array.isArray(obj) && obj[0] === '.' && typeof obj[2] === 'string') {
      const inner = literalAst(obj[1])
      if (!inner) return null
      const innerProps = inner.slice(1)
      const innerFlat = innerProps.length === 1 && Array.isArray(innerProps[0]) && innerProps[0][0] === ','
        ? innerProps[0].slice(1) : innerProps
      for (const p of innerFlat) {
        if (Array.isArray(p) && p[0] === ':' && p[1] === obj[2]) return literalAst(p[2])
      }
    }
    return null
  }

  // Slot index of `prop` within a literal-resolved expression, or -1.
  function literalSlot(obj, prop) {
    const lit = literalAst(obj)
    if (!lit) return -1
    const props = lit.slice(1)
    const flat = props.length === 1 && Array.isArray(props[0]) && props[0][0] === ','
      ? props[0].slice(1) : props
    for (let i = 0; i < flat.length; i++) {
      const p = flat[i]
      if (Array.isArray(p) && p[0] === ':' && p[1] === prop) return i
    }
    return -1
  }

  // schemaId of a literal-resolved expression (literalSlot's own sibling),
  // or null. `literalAst` bails on any spread source, so this always mirrors
  // module/object.js's plain (non-spread) `litId = ctx.schema.register(names)`
  // in the SAME source order — and since this fast path only ever fires for
  // an ANONYMOUS literal (this file's own comment above literalAst: the
  // varName-bound `let o = {a:1}; o.a` case already resolves via
  // ctx.schema.idOf), `takeLiteralTarget()` is null at that literal's real
  // construction, so `schemaId` there is ALWAYS `litId` too — no merge-schema
  // branch to reproduce. CARRIER PROGRAM §15/§16: lets the literal fast path
  // consult ctx.schema.slotBigintProvenBySid the same as every other
  // emitSchemaSlotRead call site.
  function literalSid(obj) {
    const lit = literalAst(obj)
    if (!lit) return null
    const props = lit.slice(1)
    const flat = props.length === 1 && Array.isArray(props[0]) && props[0][0] === ','
      ? props[0].slice(1) : props
    const names = []
    let brand = null
    for (const p of flat) if (Array.isArray(p) && p[0] === ':') { if (isBrand(p[1])) brand = p[1]; else names.push(p[1]) }
    return ctx.schema.register(names, brand)
  }

  // An unknown chain can carry a host object through aliases, helpers, and
  // imported results. Keep that branch only when the program has a host-object
  // ingress; known native roots retain the smaller internal path.
  const opaquePropertyRoot = node => {
    while (Array.isArray(node) && (node[0] === '.' || node[0] === '?.' || node[0] === '[]' || node[0] === '?.[]'))
      node = node[1]
    return node
  }
  // A native container's slot holds what was stored in it, a host object too:
  // a receiver whose kind the summary cannot bound may be one.
  const nestedMayBeExternal = node => ctx.transform.targetProfile.envImports && (valTypeOf(opaquePropertyRoot(node)) == null ||
    (k => k == null || unbounded(k))(ctx.summary?.at(ctx.func.current)?.kindOfExpr(node)))

  /** Emit .prop access for a WASM f64 node using schema or HASH fallback. */
  // The slot every member layout of a proven-object receiver holds `prop` in,
  // with the representation they agree on, or null: a layout without the
  // field, a different slot or a different carrier declines.
  const commonSlot = (obj, prop) => {
    const view = ctx.summary?.at(ctx.func.current), k = view?.kindOfExpr(obj)
    if (k == null || summaryTagOf(k) !== K.OBJECT || (typeof obj === 'string' ? lookupValType(obj) : valTypeOf(obj)) !== VAL.OBJECT) return null
    const layouts = view.shapesOfExpr(obj)
    if (!layouts?.length) return null
    let slot = -1, i32Certain = false, bigintProven = false
    for (const sid of layouts) {
      const i = ctx.schema.list[sid]?.indexOf(prop) ?? -1
      if (i < 0 || (slot >= 0 && i !== slot)) return null
      const fk = ctx.summary.fieldKind?.(sid, prop), numberOnly = fk != null && summaryTagOf(fk) === K.NUMBER && !isNullable(fk)
      const c = numberOnly && !!ctx.schema.slotI32CertainBySid?.(sid, prop), b = !!ctx.schema.slotBigintProvenBySid?.(sid, prop)
      if (slot >= 0 && (c !== i32Certain || b !== bigintProven)) return null
      slot = i; i32Certain = c; bigintProven = b
    }
    return { slot, i32Certain, bigintProven }
  }
  // `arr.prop` on an array whose record layout the receiver names
  // (src/compile/array-records.js): the slot read in place, the dynamic read
  // behind it inside the helper (module/collection/record.js `__rec_read`).
  function recordRead(va, obj, prop) {
    const vt = typeof obj === 'string' ? lookupValType(obj) : valTypeOf(obj)
    if (vt !== VAL.ARRAY) return null
    const r = arrayRecordSlot(obj, prop, true)
    if (!r) return null
    ctx.module.include('collection')
    inc('__rec_read')
    return typed(['f64.reinterpret_i64', ['call', '$__rec_read', asI64(va), asI64(emit(['str', prop])),
      ['i32.const', strHashLiteral(prop)], ['i32.const', r.rid], ['i32.const', r.slot]]], 'f64')
  }

  // A receiver whose every value the summary names (mixedLayoutsOfExpr): an
  // object of a few layouts beside primitives, perhaps missing. A layout holding
  // `prop` reads its slot behind its guard; a missing receiver throws the
  // TypeError reading it throws; any other value, a primitive none of whose
  // prototypes holds the name or an object of a layout that never holds it,
  // reads undefined. No dynamic lookup remains. Null where a value may hold the
  // name some other way (a string's length, a method, a property stored beside
  // a layout), for the reads below.
  function mixedRead(va, obj, prop) {
    if (typeof prop !== 'string' || va?.type !== 'f64' || va.ptrKind != null || va.cellI32) return null
    const view = ctx.summary?.at(ctx.func.current), m = view?.mixedLayoutsOfExpr?.(obj)
    if (!m || m.layouts.length > 8 || m.prims.some(tag => !primitiveLacks(tag, prop))) return null
    const guards = []
    for (const sid of m.layouts) {
      const slot = ctx.schema.list[sid]?.indexOf(prop) ?? -1
      if (slot >= 0) guards.push({ sid, slot })
      else if (!view.layoutLacks(sid, prop)) return null
    }
    // A receiver that does not repeat (an element read, a call) is read once into a local.
    const t = isRepeatableRead(va) ? null : temp('mr')
    const recv = t ? typed(['local.get', `$${t}`], 'f64') : va
    const rest = () => !m.missing ? undefExpr() : typed(['block', ['result', 'f64'],
      ['if', (m.missing === 2 ? isNullish : isUndef)(typed(cloneIR(recv), 'f64')), ['then', ['drop', throwTypeErrorIR()]]], undefExpr()], 'f64')
    const read = guards.length ? emitSchemaSlotGuardedMulti(recv, guards, rest, prop) : rest()
    return t ? typed(['block', ['result', 'f64'], ['local.set', `$${t}`, va], read], 'f64')
      : guards.length || m.missing ? read : typed(['block', ['result', 'f64'], ['drop', va], read], 'f64')
  }

  // A receiver that is one of a few layouts and nothing else, every one holding `prop`
  // (module/schema.js closedGuardsFor): its slot behind each layout's guard, the last
  // layout's behind none. No dynamic lookup remains, as for a mixed receiver above.
  function closedRead(va, obj, prop) {
    if (typeof prop !== 'string' || va?.type !== 'f64' || va.ptrKind != null || va.cellI32) return null
    if ((typeof obj === 'string' ? lookupValType(obj) : valTypeOf(obj)) !== VAL.OBJECT) return null
    const guards = ctx.schema.closedGuardsFor(obj, prop)
    if (!guards) return null
    // A receiver that does not repeat (an element read, a call) is read once into a local.
    const t = isRepeatableRead(va) ? null : temp('cr')
    const recv = t ? typed(['local.get', `$${t}`], 'f64') : va
    const last = guards[guards.length - 1]
    const rest = () => {
      const off = ['i32.wrap_i64', ['i64.and', asI64(typed(cloneIR(recv), 'f64')), ['i64.const', LAYOUT.OFFSET_MASK]]]
      return schemaValueIR(cloneIR(recv), last.slot, typed(ctx.abi.object.ops.load(off, last.slot), 'f64'), last.sid)
    }
    const read = emitSchemaSlotGuardedMulti(recv, guards.slice(0, -1), rest, prop)
    return t ? typed(['block', ['result', 'f64'], ['local.set', `$${t}`, va], read], 'f64') : read
  }

  function emitPropAccess(va, obj, prop) {
    va = numberCarrierIR(obj, va)
    if (typeof prop === 'string') { const record = recordRead(va, obj, prop); if (record) return record }
    // Anonymous-literal fast path: when `obj` resolves at compile time to an
    // object literal `{...}` (either directly, or through a `.prop` chain
    // walked back to one), use the literal's slot index instead of falling
    // through to `__dyn_get_expr`. Fresh OBJECT literals carry no off-16
    // propsPtr so the dispatcher reads NULL_NAN. The varName-bound path
    // (`let o = {a:1}; o.a`) already works via `ctx.schema.idOf(varName)`;
    // this extends the same shape resolution to `({a:1}).a` and chains like
    // `({a:{b:1}}).a.b` where the receiver is anonymous. Spread sources
    // (`{...x}`) shift slot ordering and would need their own resolution.
    const slot = literalSlot(obj, prop)
    if (slot >= 0) return emitSchemaSlotRead(va, slot, 0, ctx.schema.slotBigintProvenBySid?.(literalSid(obj), prop), obj)
    // Receiver IR is an unboxed OBJECT pointer carrying its own schema (a
    // structInline element cell, a narrowed local): resolve the field's fixed
    // slot directly from `ptrAux` — more precise than the structural
    // `ctx.schema.slotOf(null, …)` and never falls to the dyn dispatcher.
    if (va?.ptrKind === VAL.OBJECT && va.ptrAux != null && typeof prop === 'string') {
      const sch = ctx.schema.list[va.ptrAux]
      const si = sch ? sch.indexOf(prop) : -1
      // The slot's raw i32 load needs the summary's word too: the per-schema
      // census marks a slot int-certain from the sites it registers, and a
      // literal it did not register (one assigned to a parameter inside a
      // closure) stores a string under the same schema.
      const fk = ctx.summary?.fieldKind?.(va.ptrAux, prop)
      const numberOnly = fk != null && summaryTagOf(fk) === K.NUMBER && !isNullable(fk)
      if (si >= 0) return emitSchemaSlotRead(va, si, numberOnly ? slotWordBySid(va.ptrAux, prop) : 0,
        ctx.schema.slotBigintProvenBySid?.(va.ptrAux, prop), obj)
    }
    let schemaIdx = typeof obj === 'string' ? ctx.schema.slotOf(obj, prop) : ctx.schema.slotOf(null, prop)
    // Chain receiver (e.g. `o.meta.bias`): when the chain resolves to a known
    // OBJECT shape via JSON-shape propagation, the parent shape's `names`
    // gives the slot directly. Avoids the structural ambiguity of
    // ctx.schema.slotOf(null, prop) when multiple registered schemas share a key.
    if (schemaIdx < 0 && typeof obj !== 'string') {
      const sh = shapeOf(obj)
      if ((sh?.val === VAL.OBJECT || sh?.val === VAL.HASH) && sh.names) {
        const i = sh.names.indexOf(prop)
        if (i >= 0) schemaIdx = i
      }
    }
    // Anonymous packed-union projections retain their admitted layout after
    // the bounds check, even when unrelated schemas disagree on this key.
    if (schemaIdx < 0 && va?.unionKey != null) {
      const members = ctx.schema.inlineUnion.get(va.unionKey)?.sids
      const i = members?.length ? ctx.schema.list[members[0]].indexOf(prop) : -1
      if (i >= 0 && members.every(sid => ctx.schema.list[sid].indexOf(prop) === i)) schemaIdx = i
    }
    // Dynamic/schema fallback synthesizes a string-key AST independently of
    // source autoload; own that emitter dependency here.
    ctx.module.include('string')
    const key = asI64(emit(['str', prop]))
    // A read that leaves the slot path advises `deopt-prop-read` with how it
    // was lowered (one shape guard, a guard chain, the dynamic dispatcher, a
    // sidecar or hash probe) and how many shapes the summary names for the
    // receiver, so `why` lists every such site with its cause.
    const advise = (how, vt) => {
      if (!ctx.warnings) return
      const shapes = ctx.summary?.at(ctx.func.current)?.shapesOfExpr(obj)?.length ?? 0
      warnDeopt('deopt-prop-read', `property read \`${exprText(obj) ?? '<expr>'}.${prop}\` has no static slot (${how}${shapes ? `, ${shapes} candidate shapes` : ''}): it goes through a runtime lookup`, { prop, how, vt: vt ?? null, shapes })
    }
    // Monomorphic devirtualization first (emitSchemaSlotGuarded's doc), then
    // the summary's shape set (emitSchemaSlotGuardedMulti), else `slow`.
    const guarded = (vt, slow) => {
      const guard = (schemaGuardOk(va) && !ctx.func._schemaSpecSlow) ? ctx.schema.guardedSlotOf(prop) : null
      if (guard) { advise('guard', vt); return emitSchemaSlotGuarded(va, guard, slow, prop) }
      const guards = shapeGuards(va, obj, prop)
      advise(guards ? `guards:${guards.length}` : 'dynamic', vt)
      return guards ? emitSchemaSlotGuardedMulti(va, guards, slow, prop) : slow()
    }
    // A receiver of a few named layouts that all hold `prop` in one slot with one
    // representation (a method inherited by classes whose fields extend the
    // base's, jzify/classes.js): the slot read, no guard, as for one layout.
    if (schemaIdx < 0 && va?.type === 'f64' && va.ptrKind == null && !va.cellI32) {
      const common = commonSlot(obj, prop)
      if (common) {
        const base = typed(['i32.wrap_i64', ['i64.reinterpret_f64', va]], 'i32')
        base.ptrKind = VAL.OBJECT
        const load = emitSchemaSlotRead(base, common.slot, common.i32Certain ? SLOT_WORD : 0, false, obj)
        // The union's storage is boxed even when its common slot can unbox.
        // Keep that producer available to return/storage edges, as checked
        // typed reads do; numeric consumers can take the raw payload.
        return common.bigintProven ? deferBigintBox(unboxBigInt(load), () => load) : load
      }
    }
    // No object the receiver may be ever holds the name: undefined, the
    // receiver still evaluated for what it does.
    if (schemaIdx < 0 && ctx.summary?.at(ctx.func.current)?.absentMember?.(obj, prop))
      return typeof obj === 'string' ? undefExpr() : typed(['block', ['result', 'f64'], ['drop', va], undefExpr()], 'f64')
    if (schemaIdx < 0) { const mixed = mixedRead(va, obj, prop) ?? closedRead(va, obj, prop); if (mixed) return mixed }
    if (schemaIdx >= 0) {
      // A precise schema id proves this is a fixed-size OBJECT allocation, not
      // an ARRAY value that may have relocated. Extract the payload offset from
      // the NaN-box directly instead of calling the generic forwarding-aware
      // __ptr_offset for every field. Branch-local schema speculation supplies
      // the same proof after its exact tag+sid guard, so an N-field variant pays
      // one guard and zero pointer-helper calls.
      let base = va
      const sid = typeof obj === 'string' ? ctx.schema.idOf(obj) : null
      const guardedIds = typeof obj === 'string' ? ctx.func.refinements?.get(obj)?.schemaIds : null
      // A union-cursor param (stage 3) carries the packed cell address as an f64
      // NaN-box (`va.cellI32`, tagged in readVar): unbox to the raw i32 address
      // here too, then carry cellI32/unionKey so emitSchemaSlotRead takes the
      // packed i32.load. Without the unbox the f64 node would reach the packed
      // load as an address (ptrOffsetIR returns a ptrKind'd node as-is → f64 used
      // as an address, invalid wasm). The discriminant read `o.k` has no
      // refinement/sid, so `va.cellI32` is the trigger that fires the unbox.
      if ((sid != null || guardedIds?.length || va?.cellI32 || (typeof obj === 'string' && lookupValType(obj) === VAL.OBJECT)) && va?.type === 'f64') {
        base = typed(['i32.wrap_i64', ['i64.reinterpret_f64', va]], 'i32')
        base.ptrKind = VAL.OBJECT
        base.ptrAux = sid ?? guardedIds?.[0]
        if (va.cellI32) { base.cellI32 = true; base.unionKey = va.unionKey }
      }
      return emitSchemaSlotRead(base, schemaIdx, slotWordAt(obj, prop),
        typeof obj === 'string' && ctx.schema.slotBigintProvenAt?.(obj, prop), va?.cellI32 ? null : obj)
    }
    if (typeof obj === 'string') {
      const vt = lookupValType(obj)
      if (usesDynProps(vt)) {
        advise('sidecar', vt)
        return emitDynGetExprTyped(va, key, vt, prop)
      }
      if (vt === VAL.HASH) {
        advise('hash', vt)
        return emitHashGetLocalConst(va, key, prop)
      }
      // OBJECT off-schema prop: __dyn_get_expr_t reads the per-OBJECT propsPtr
      // at off-16 (set by __dyn_set). __hash_get assumes HASH bucket layout
      // and would mis-read OBJECT memory.
      if (vt === VAL.OBJECT) {
        // Same monomorphic devirtualization as the vt==null arm below (see
        // emitSchemaSlotGuarded's doc) — a receiver PROVEN OBJECT (but whose
        // exact schema id this call site never pinned: a Map/global-memo
        // provenance edge, e.g. `plan = cache.get(k)` / a module-scope memo
        // variable) still benefits from it, and the precondition is only
        // STRONGER here (the value is definitely some object, never a
        // primitive/HASH/undefined), so `guardedSlotOf`'s soundness argument
        // carries over unchanged. Before this arm existed, a receiver with
        // NO type evidence at all (vt==null) devirtualized through the guard
        // while one with the STRONGER "definitely an object" proof fell
        // straight to the always-dynamic dispatch below — the exact
        // asymmetry the compat-handoff provenance census caught: a Map-cache/
        // module-memo field read reaching here as proven VAL.OBJECT paid full
        // __dyn_get_expr_t_h on every access instead of one guard compare.
        //
        // Gated on `schemaGuardOk(va)` (see its doc above emitSchemaSlotGuarded
        // — bc48ac02's original `va.type === 'f64'` narrowed to the exact
        // structural precondition, not just the one representation it
        // happened to be tested against). Both target provenance edges
        // (bench/provenance's module-memo, fftplan's cache-through-getPlan)
        // always reach this arm with a plain boxed f64 receiver — confirmed
        // via WAT diff — so the gate costs them nothing. RE-LAND PROBE
        // (.work/evidence.md §lane-4): is this gate tighter than necessary —
        // could a narrowed (ptrKind-tagged) receiver be adapted instead of
        // bailing? No profitable case exists: the one narrowed shape that IS
        // sound (`.ptrAux` names the exact schema) already resolves better,
        // statically, one level up (this function's own `va.ptrAux != null`
        // short-circuit above emitSchemaSlotRead — zero runtime check); any
        // ptrKind receiver still reaching here has already failed that, so
        // either its real schema is known and provably lacks `prop` (the
        // guard, built against a DIFFERENT schema, can only ever miss —
        // sound but dead weight) or it's a packed union-cell cursor
        // (schemaGuardOk's cellI32 case — actively unsound to guard, see its
        // doc). Kept as a bail, not adapted.
        return guarded(vt, () => emitDynGetExprTyped(va, key, vt, prop))
      }
      if (vt == null) {
        // In WASI mode, values are always JSON-derived (never PTR.EXTERNAL host objects).
        // Skip the external branch and dispatch through the typed HASH/OBJECT path.
        const isWasi = !ctx.transform.targetProfile.envImports
        // A vt==null receiver is, by definition, unproven — this arm serves both
        // `.` and `?.` (the latter via ctx.core.emit['?.'] delegating here), and
        // for EITHER, `obj` itself may BE the host-marshalled PTR.EXTERNAL value
        // reaching in through this very read: `(o) => o?.factor` needs no other
        // access to put "externals in play" first. A prior version exempted `?.`
        // on the premise that its nullish short-circuit makes the PTR.EXTERNAL
        // arm unreachable unless something else already demanded it — false: the
        // short-circuit rules out null/undefined only, and a marshalled object is
        // neither. That silently dropped the __ext_get fallback whenever `?.`
        // was a receiver's only property read (every `opts?.factor ?? 1` read
        // the default, never the host value). No `.`/`?.` distinction here now.
        if (!isWasi) setLinkDemand('external')
        const slow = () => isWasi ? emitDynGetExprTyped(va, key, vt, prop) : emitDynGetAnyTyped(va, key, vt, prop)
        // Monomorphic schema-slot devirtualization (see emitSchemaSlotGuarded):
        // `prop` uniquely identifies one registered schema program-wide, so
        // guard on it instead of always paying the full dynamic dispatch
        // (durable-receiver check + ihash probe + schema-table scan). Gated
        // on `schemaGuardOk(va)` — see its doc above emitSchemaSlotGuarded.
        // Previously UNCHECKED here (only the vt===OBJECT arm above carried
        // bc48ac02's va.type==='f64' condition): "a fully unproven receiver
        // is boxed by construction, never pointer-narrowed" was true of
        // every caller observed but never structurally enforced — the exact
        // incidental-precondition pattern the lane-4 re-land spec calls out.
        // A vt==null receiver CAN carry a representation tag (kind.js's
        // valType census and reps.js's representation facts are separate
        // analyses that can diverge — e.g. a receiver proven pointer-narrowed
        // without also being classified OBJECT), so this arm needs the same
        // check as its sibling, not a weaker one.
        return guarded(vt, slow)
      }
      // Primitive receiver (number/boolean/bigint): no dynamic props — `(5).foo` is
      // undefined. Without this the value falls to the __hash_get fallback, which
      // reinterprets the primitive's bits as a HASH pointer and reads heap → OOB.
      if (vt === VAL.NUMBER || vt === VAL.BOOL || vt === VAL.BIGINT) return undefExpr()
      advise('hashget', vt)
      inc('__hash_get', '__str_hash', '__str_eq')
      return typed(['f64.reinterpret_i64', ['call', '$__hash_get', asI64(va), key]], 'f64')
    }
    // Route through HASH fast path when valTypeOf can resolve the chain to a
    // known HASH (e.g. `o.meta.bias` where `o.meta` is a HASH per the parsed
    // JSON shape).
    if (valTypeOf(obj) === VAL.HASH) { advise('hash', VAL.HASH); return emitHashGetLocalConst(va, key, prop) }
    // An earlier read in an opaque chain may have returned a host object even
    // when structural property inference labels that result OBJECT. Preserve
    // runtime tag dispatch. Keep this fallback out of schema devirtualization:
    // the shared dispatcher is smaller than cloning a schema switch at every
    // uncertain site.
    // A chain receiver: the shapes the summary names for it are tested first
    // (one masked compare each); the miss and every other kind take the
    // dynamic read, the host-aware one when an earlier read in the chain may
    // have returned a host object (the shared dispatcher stays the fallback).
    const external = nestedMayBeExternal(obj)
    if (external && hasExternalIngress()) setLinkDemand('external')
    const chainVT = valTypeOf(obj)
    const slow = () => external ? emitDynGetAnyTyped(va, key, null, prop, false) : emitDynGetExprTyped(va, key, chainVT === VAL.OBJECT ? chainVT : null, prop)
    return guarded(external ? 'external' : chainVT, slow)
  }

  // Runtime .length dispatch — factory elides branches for types that can't exist in
  // this program (features.* + hash-stdlib presence). ARRAY is always live; STRING and
  // number are always dispatched. The __len disjunction collapses to whichever of
  // ARRAY/TYPED/HASH/SET/MAP are reachable. STRING covers both heap and SSO via __str_len.
  // Can `.length` on an unproven receiver resolve to an ORDINARY own property?
  // Only when the program can hold one: a registered object schema or the
  // dyn-prop/hash machinery. Otherwise __length pulls no dyn dispatcher. The
  // dispatcher lives in module/collection.js — gate on its registration too, so
  // a build whose autoload never pulled that module keeps the lean arm instead
  // of requesting an unregistered stdlib. Consulted at pull time (factory +
  // deps thunk), when schemas, includes, and module set are final — same
  // pattern as the old HASH-arm includes probe.
  const lengthNeedsDynArm = () =>
    ctx.core.stdlib[ctx.linkDemand.external ? '__dyn_get_any_t_h' : '__dyn_get_expr_t_h'] != null &&
    (ctx.linkDemand.external || ctx.schema?.list?.length > 0 || ctx.core.includes.has('__hash_new') ||
     (ctx.core.includes.has('__dyn_set') || ctx.core.includes.has('__dyn_set_own')) || ctx.core.includes.has('__hash_set'))
  // A function held as a value answers its parameters' count. Where nothing else
  // in the program can hold a `length`, the arm reads the closure's own
  // (module/function.js `__closure_length`) and the dispatcher stays out: it
  // costs a module of closures and arrays two kilobytes, and the fixed-memory
  // proof stops at the dispatcher's string arm, which no `length` read enters.
  const lengthClosureArm = () => !lengthNeedsDynArm() && ctx.closure.table?.length > 0 && ctx.core.stdlib.__closure_length != null
  const lengthPropDeps = () => lengthNeedsDynArm() ? [ctx.linkDemand.external ? '__dyn_get_any_t_h' : '__dyn_get_expr_t_h']
    : lengthClosureArm() ? ['__closure_length'] : []

  const lengthTagIR = `(i32.wrap_i64 (i64.and (i64.shr_u (local.get $bits) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK})))`
  const arrayLengthIR = `(block (result f64)
    (local.set $off (i32.wrap_i64 (i64.and (local.get $bits) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (if (result f64) (i32.ge_u (local.get $off) (i32.const 8))
      (then
        ${followForwardingWat('$off', { lowGuard: false })}
        (f64.convert_i32_s (i32.load (i32.sub (local.get $off) (i32.const 8)))))
      (else (f64.const nan:${UNDEF_NAN}))))`
  const typedLengthIR = `(block (result f64)
    (local.set $off (i32.wrap_i64 (i64.and (local.get $bits) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (if (result f64) (i32.ge_u (local.get $off) (i32.const 8))
      (then (f64.convert_i32_s (call $__len (local.get $v))))
      (else (f64.const nan:${UNDEF_NAN}))))`

  // The shared throwers of a nullish receiver's property read and of a call of
  // a non-function: one helper each, raising its code, the TypeError made
  // where a catch or the host observes it (module/core/error-object.js throwCodeWat).
  ctx.core.stdlib['__throw_property_nullish'] = () => throwCodeWat(ctx, '__throw_property_nullish', ERR.PROPERTY_NULLISH)
  ctx.core.stdlib['__throw_not_callable'] = () => throwCodeWat(ctx, '__throw_not_callable', ERR.NOT_CALLABLE)
  ctx.core.throwHelper = (className, message) => throwHelperName(ctx, className, message)
  ctx.core.throwCode = (code) => throwCodeName(ctx, code)

  const rawLengthPropArm = () => lengthNeedsDynArm()
    ? `(f64.reinterpret_i64 (call $${ctx.linkDemand.external ? '__dyn_get_any_t_h' : '__dyn_get_expr_t_h'} (local.get $v) (i64.const ${LENGTH_SSO_I64}) (local.get $t) (i32.const ${strHashLiteral('length')})))`
    : lengthClosureArm()
      ? `(if (result f64) (i32.eq (local.get $t) (i32.const ${PTR.CLOSURE}))
      (then (f64.convert_i32_u (call $__closure_length (local.get $v))))
      (else (f64.const nan:${UNDEF_NAN})))`
      : `(f64.const nan:${UNDEF_NAN})`
  ctx.core.stdlib['__length_prop_num'] = () => `(func $__length_prop_num (param $v i64) (param $t i32) (result f64)
    (call $__to_num (i64.reinterpret_f64 ${rawLengthPropArm()})))`

  const buildLengthHelper = (name, numeric) => {
    // Everything that is not a string/array/typed array reads `length` as an ordinary
    // property: OBJECT schema slot, HASH key, sidecar — or undefined. Set/Map
    // have no `.length`; their count is `.size`. Keep numeric coercion outlined
    // so it cannot inflate the dominant ARRAY helper body.
    const propArm = numeric
      ? `(call $__length_prop_num (local.get $v) (local.get $t))`
      : rawLengthPropArm()
    return `(func $${name} (param $v i64) (result f64)
    (local $f f64) (local $bits i64) (local $t i32) (local $off i32)
    (local.set $f (f64.reinterpret_i64 (local.get $v)))
    (local.set $bits (local.get $v))
    (local.set $t ${lengthTagIR})
    ;; ARRAY dominates compiler-runtime traffic. The boxed guard makes tag
    ;; extraction safe on arbitrary finite-number bits without putting the two
    ;; nullish compares on this hot path.
    (if (i32.and (f64.ne (local.get $f) (local.get $f)) (i32.eq (local.get $t) (i32.const ${PTR.ARRAY})))
      (then (return ${arrayLengthIR})))
    ${ctx.linkDemand.typedarray ? `(if (i32.and (f64.ne (local.get $f) (local.get $f)) (i32.eq (local.get $t) (i32.const ${PTR.TYPED})))
      (then
        (if (i32.eqz (i32.and (i32.wrap_i64 (i64.shr_u (local.get $bits) (i64.const ${LAYOUT.AUX_SHIFT}))) (i32.const ${DATA_VIEW_FLAG})))
          (then (return ${typedLengthIR})))))` : ''}
    (if (i32.and (f64.ne (local.get $f) (local.get $f)) (i32.eq (local.get $t) (i32.const ${PTR.STRING})))
      (then (return (f64.convert_i32_s (call $__str_len (local.get $v))))))
    (if (f64.eq (local.get $f) (local.get $f))
      (then (return (f64.const ${numeric ? 'nan' : `nan:${UNDEF_NAN}`}))))
    ;; Ordinary property Get throws on null/undefined. Cold after fast kinds.
    (if (i32.or
          (i64.eq (local.get $v) (i64.const ${NULL_NAN}))
          (i64.eq (local.get $v) (i64.const ${UNDEF_NAN})))
      (then (call $__throw_property_nullish)))
    ${propArm})`
  }
  // The head answers an array and a numeric typed array (the `__len` head's two
  // arms), then a string as the dispatch does; the tail is the whole dispatch.
  const lengthHeadHelper = (name) => `(func $${name} (param $ptr i64) (result f64)
    (local $off i32) (local $aux i32) (local $et i32) (local $s i32)
    (if (i32.and ${ptrIsWat(PTR.ARRAY)} (i32.ge_u (local.tee $off (i32.wrap_i64 (local.get $ptr))) (i32.const 8)))
      (then
        ${followForwardingWat('$off', { lowGuard: false })}
        (return (f64.convert_i32_s (i32.load (i32.sub (local.get $off) (i32.const 8)))))))
    ${typedLinked() ? numTypedWat(`(return (f64.convert_i32_s (i32.shr_u ${typedBytesWat()} (local.get $s))))`) : ''}
    (if ${ptrIsWat(PTR.STRING)} (then (return (f64.convert_i32_s (call $__str_len (local.get $ptr))))))
    (call $${name}_tail (local.get $ptr)))`
  ctx.core.stdlib['__length.value'] = () => leanRuntime() ? buildLengthHelper('__length.value', false) : lengthHeadHelper('__length.value')
  ctx.core.stdlib['__length.value_tail'] = () => buildLengthHelper('__length.value_tail', false)
  ctx.core.stdlib['__length'] = () => leanRuntime() ? buildLengthHelper('__length', true) : lengthHeadHelper('__length')
  ctx.core.stdlib['__length_tail'] = () => buildLengthHelper('__length_tail', true)

  // === Property dispatch (.length, .prop) ===

  // Accessor dispatch (jzify/classes.js lowers `get x()` to the `x__get` slot
  // and records `x` in ctx.transform.accessorNames): an OBJECT/unknown receiver
  // reads `o.x` through its getter when the schema is known to carry the slot,
  // or probes for it at runtime and falls back to the plain read (`.raw`, the
  // same reader with the dispatch off). Receivers of any other kind (array,
  // string, typed array, collection) never carry accessors and keep their own
  // `.x` lowering untouched; a known schema without the slot reads plainly.
  const accessorRead = (obj, prop) => {
    const vt = typeof obj === 'string' ? lookupValType(obj) : valTypeOf(obj)
    // OBJECT, unknown, or CLOSURE (a class's static accessors live on its
    // factory as dynamic properties). Derived builtin classes can also install
    // an accessor beside their native storage.
    if (vt != null && vt !== VAL.OBJECT && vt !== VAL.CLOSURE && !ctx.transform.dynamicAccessorNames?.has(prop)) return null
    const getter = prop + ACCESSOR_GET
    // a class's getter is a function of the receiver (class-dispatch.js);
    // any other receiver keeps the slot paths below
    const cls = classAccessor(obj, getter, [], (recv) => slotAccessorRead(recv, getter, prop) ?? emit(['__raw_prop', recv, prop]))
    if (cls !== undefined) return cls
    return slotAccessorRead(obj, getter, prop)
  }
  // How many of the receiver's member layouts carry the accessor (a literal's
  // slot, or a class's method): 0 says none, null says the summary cannot list them.
  // A derived class installs its accessor on the base instance beside the
  // fields (jzify/classes.js recordAccessor), a store the summary keeps as a
  // side property of the receiver's sites: a receiver it types answers
  // whether such a slot may be present, and a receiver it lost keeps the probe.
  const accessorHolders = (obj, getter) => {
    const view = ctx.summary?.at(ctx.func.current), layouts = view?.shapesOfExpr(obj)
    if (!layouts?.length) return null
    if (ctx.transform.dynamicAccessorNames?.has(getter.replace(/__(get|set)$/, ''))) {
      const k = view.kindOfExpr(['.', obj, getter])
      if (k == null || summaryTagOf(summaryCore(k)) !== K.NONE) return null
    }
    const classes = ctx.transform.classes
    return layouts.filter(sid => ctx.schema.list[sid]?.includes(getter)
      || (brand => brand != null && classes?.get(brand)?.methods.has(getter))(ctx.schema.brandOf?.(sid))).length
  }
  const slotAccessorRead = (obj, getter, prop) => {
    // a schema carrying the slot resolves statically, a binding whose object
    // literal's accessor a `delete` may have removed dynamically (collection.js __view_find)
    if ((typeof obj === 'string' && ctx.schema.idOf(obj) != null && ctx.schema.slotOf(obj, getter) >= 0
          && !(ctx.types.anyDelete && ctx.transform.literalAccessorNames?.has(prop)))
        || (Array.isArray(obj) && ctx.schema.list[literalSid(obj)]?.includes(getter)))
      return emit(['()', ['.', obj, getter]])
    // a literal without the slot cannot have gained one, nor can a schema
    // unless a derived class installs the slot dynamically, nor a
    // scalar-replaced literal; anything else probes
    if (Array.isArray(obj) && obj[0] === '{}') return null
    if (typeof obj === 'string' && (ctx.func.flatObjects?.has(obj)
        || (ctx.schema.idOf(obj) != null && !ctx.transform.dynamicAccessorNames?.has(prop)))) return null
    // A receiver that is no instance of a class with the accessor (the class
    // dispatch tested each) carries it only as a slot of an object literal's
    // schema or as a static pair on a class value: with neither, the read is plain
    if (!ctx.transform.dynamicAccessorNames?.has(prop) && !ctx.schema.list.some(s => s?.includes(getter))) return null
    // The summary's layouts say the same for any receiver it types (an
    // element read `const e = evs[i]`, a parameter every caller proves): when
    // no member layout holds the slot and no member is a class with the
    // accessor, the read is plain; a getter of that name on some class
    // elsewhere is no reason to probe. A member that has it keeps the probe.
    if (accessorHolders(obj, getter) === 0) return null
    let recv = obj
    const pre = []
    const view = ctx.summary?.at(ctx.func.current)
    if (typeof obj !== 'string') {
      recv = temp('acc')
      pre.push(['local.set', `$${recv}`, asF64(emit(obj))])
      copyReceiverFacts(obj, recv)
      view?.alias(recv, obj, false)
    }
    try {
      const node = emit(['?:', ['===', ['typeof', ['.', recv, getter]], ['str', 'function']],
        ['()', ['.', recv, getter]], ['__raw_prop', recv, prop]])
      return pre.length ? typed(['block', ['result', 'f64'], ...pre, asF64(node)], 'f64') : node
    } finally { if (recv !== obj) view?.unalias(recv) }
  }
  // Lowered classes have instance methods, so their prototype reflection is
  // empty. Register the getter once for direct and null-checked receiver reads.
  registerGetter('.closure:prototype', obj => {
    // the empty object is the getter's own literal: a program that writes no
    // object has no object module to emit it
    ctx.module.include('object')
    return typed(['block', ['result', 'f64'], ['drop', asF64(emit(obj))], asF64(emit(['{}']))], 'f64')
  })

  // The read an accessor's probe falls back to: no accessor dispatch, a class's
  // method still read as one (a receiver of no class with the getter may be
  // an instance of a class with a method of that name).
  ctx.core.emit['__raw_prop'] = (obj, prop) => {
    const bound = classMethodValue(obj, prop, (recv) => dotRead(recv, prop, true))
    return bound !== undefined ? bound : dotRead(obj, prop, true)
  }
  // A property as its receiver stores it, for a read the emitter writes out itself of a record it
  // was handed (a property descriptor's fields): no accessor is probed and no class's method asked,
  // whose dispatchers are reached through the accesses the program writes (compile/program-index.js).
  ctx.core.emit['__stored_prop'] = (obj, prop) => dotRead(obj, prop, true)
  // a generator frame's field before its binding's step (src/ast.js TDZ_VALUE)
  ctx.core.emit.__tdz = () => undefExpr()
  // A receiver past the test its member read makes of it (src/compile/plan/scope.js
  // devirtClassCalls): a missing one throws the read's TypeError before the call
  // evaluates its arguments, a present one is the value. An element the interval
  // prover puts in bounds, of an array whose elements are present, is the value.
  ctx.core.emit.__present = (v) => {
    if (isPresentArrayElement(v)) return emit(v)
    const t = temp('pr'), held = typed(['local.get', `$${t}`], 'f64')
    return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, asF64(emit(v))],
      ['if', isNullish(held), ['then', ['drop', throwTypeErrorIR('read')]]], held], 'f64')
  }
  // The async runtime's proof that a value is one of its promises: its box
  // names the promise literal's schema (std/async.js PROMISE_KEYS), so no
  // other object passes; the value itself, as the promise the summary then
  // types it (`__p_cast`); and a value it awaits for an untyped consumer.
  ctx.core.emit.__p_is = (v) => {
    const sid = ctx.schema.register(PROMISE_KEYS, null)
    return typed(['i64.eq', ['i64.and', asI64(emit(v)), ['i64.const', OBJECT_SCHEMA_HI_MASK]], ['i64.const', objectSchemaGuardHex(sid)]], 'i32')
  }
  ctx.core.emit.__p_cast = (v) => asF64(emit(v))
  // Whether a value the runtime resolves with is an object no thenable can
  // be (std/async.js \`__k_ret\`, \`__p_settle\`): one of a layout no object of
  // which ever holds \`then\` (src/summary/query.js layoutLacks), its \`then\`
  // undefined without a lookup, the layouts below 64 answering from one mask;
  // or, where no class has the member, an array with no property of its own.
  ctx.core.emit.__p_plain = (v) => {
    const q = ctx.summary?.at?.(ctx.func.current), n = Math.min(ctx.schema.list.length, 64)
    let mask = 0n
    for (let sid = 0; sid < n; sid++) if (q?.layoutLacks?.(sid, 'then')) mask |= 1n << BigInt(sid)
    const arrays = !classHasMember('then')
    if (mask === 0n && !arrays) return typed(['block', ['result', 'i32'], ['drop', asF64(emit(v))], ['i32.const', 0]], 'i32')
    const t = temp('pp'), aux = tempI32('pa')
    const object = ['i32.and',
      ['i32.lt_u', ['local.tee', `$${aux}`, ['i32.and', ['i32.wrap_i64', ['i64.shr_u', ['i64.reinterpret_f64', ['local.get', `$${t}`]], ['i64.const', LAYOUT.AUX_SHIFT]]], ['i32.const', LAYOUT.AUX_MASK]]], ['i32.const', n]],
      ['i32.wrap_i64', ['i64.and', ['i64.shr_u', ['i64.const', '0x' + mask.toString(16)], ['i64.extend_i32_u', ['local.get', `$${aux}`]]], ['i64.const', 1]]]]
    const array = arrays ? ['if', ['result', 'i32'], ptrTypeEq(['local.get', `$${t}`], PTR.ARRAY), ['then', noOwnProps(t, VAL.ARRAY)], ['else', ['i32.const', 0]]] : ['i32.const', 0]
    return typed(['block', ['result', 'i32'],
      ['local.set', `$${t}`, asF64(emit(v))],
      ['if', ['result', 'i32'], ptrTypeEq(['local.get', `$${t}`], PTR.OBJECT), ['then', object], ['else', array]]], 'i32')
  }
  ctx.core.emit.__escaping = (v) => asF64(emit(v))
  // A generator function's mark on an object it makes (jzify/generators.js
  // genMark): a hidden property where the program asks `instanceof` of a
  // value (class-dispatch.js valueInstanceof), as a nominal class's instance
  // carries its mark; nothing anywhere else.
  ctx.core.emit['__gen_mark'] = (obj, key) => {
    if (!ctx.features.ctorValues) return typed(['nop'], 'void')
    ctx.module.include('collection'); ctx.module.include('array'); ctx.module.include('string')
    return typed(['block', ['drop', asF64(emit(['=', ['.', obj, key[1]], [null, 1]]))],
      ['drop', asF64(emit(['()', '__hide_member', [',', obj, key]]))]], 'void')
  }
  // The native method-value readers have already checked own membership;
  // their fallback reads data without recursively selecting a method value.
  ctx.core.emit['__data_prop'] = (obj, prop) => emitPropAccess(emit(obj), obj, prop[1])
  // A native brand guard is demanded by emitted wrappers, not source throws.
  ctx.core.emit.__throw_method_receiver = () => throwCodeIR(ERR.METHOD_RECEIVER)
  ctx.core.emit.__destructure_nullish = () => throwCodeIR(ERR.DESTRUCTURE_NULLISH)

  ctx.core.emit['__data_key'] = (obj, key) => {
    if (ctx.transform.targetProfile.envImports && hasExternalIngress()) setLinkDemand('external')
    return emitDynGetAnyTyped(storedValue(obj), asI64(storedValue(key)), null)
  }
  ctx.core.emit['.'] = (obj, prop) => dotRead(obj, prop, false)
  const dotRead = (obj, prop, raw, symbolRead) => {
    // A rest slot view's length is its argument count (compile/rest-view.js).
    if (prop === 'length' && typeof obj === 'string' && ctx.func.restView?.has(obj))
      return restViewLength(ctx.func.restView.get(obj))
    // A Symbol's description, where the receiver may be one (module/symbol.js).
    if (!raw && !symbolRead && prop === 'description') {
      const symbol = symbolFork(obj, t => dotRead(t, prop, false, true), '__sym_described')
      if (symbol) return symbol
    }
    if (!raw && ctx.transform.accessorNames?.has(prop)) {
      const acc = accessorRead(obj, prop)
      if (acc) return acc
    }
    // Class dispatch already checks nullable receivers and preserves binding.
    if (!raw) {
      const bound = classMethodValue(obj, prop, (recv) => dotRead(recv, prop, true))
      if (bound !== undefined) return bound
    }
    // A function's `call`, `apply` and `bind` are Function.prototype's
    // (module/function.js protoMember): off a closure owning none, the member;
    // off a receiver the summary names a closure among others, the member
    // where it is one and its own read finds nothing. A receiver of no kind
    // the summary bounds reads as it did.
    if (!raw && !symbolRead && ctx.closure.protoMember && (prop === 'call' || prop === 'apply' || prop === 'bind')) {
      const view = ctx.summary?.at(ctx.func.current), k = view?.kindOfExpr(obj)
      if (k != null && hasTag(k, K.CLOSURE) && !unboundedPresent(k)) {
        const t = temp('fpm'), held = asF64(emit(obj)), member = ctx.closure.protoMember(prop)
        const recv = () => typed(['local.get', `$${t}`], 'f64')
        if (summaryTagOf(k) === K.CLOSURE && !ctx.summary.memberMayBeOwnOn(prop, VAL.CLOSURE)) {
          const missing = isNullable(k) ? hasTag(k, K.NULLISH) ? isNullish : isUndef : null
          return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, held],
            ...(missing ? [['if', missing(recv()), ['then', ['drop', throwTypeErrorIR()]]]] : []), member], 'f64')
        }
        const own = temp('fpo')
        copyReceiverFacts(obj, t)
        view?.alias(t, obj, false)
        let read
        try { read = asF64(dotRead(t, prop, false, true)) } finally { view?.unalias(t) }
        return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, held], ['local.set', `$${own}`, read],
          ['if', ['result', 'f64'], ['i32.and', ptrTypeEq(recv(), PTR.CLOSURE), isUndef(typed(['local.get', `$${own}`], 'f64'))],
            ['then', member], ['else', ['local.get', `$${own}`]]]], 'f64')
      }
    }
    // An element read the interval prover puts in bounds is no read past the end: of an
    // array whose cell holds no hole, absence is the one nullishness it could have carried.
    const receiverKind = ctx.summary?.at(ctx.func.current).kindOfExpr(obj)
    // Functions carry no name (prepare rejects `.name` of a function it can
    // name): a read the summary finds on a function value (a static, a method,
    // a function's property) rejects the same way, where it read undefined.
    if (prop === 'name' && (summaryTagOf(receiverKind) === K.CLOSURE || typeof obj === 'string' && repOf(obj)?.val === VAL.CLOSURE))
      err('.name is not supported on a function value: jz has no general function-object reflection')
    const missable = kindInBounds(ctx, obj, receiverKind)
    // A name a statement of this block already checked is present (dispatch.js emitBlockBody).
    const held = typeof obj === 'string' && (repOf(obj)?.ptrKind != null || ctx.func.refinements?.get(obj)?.val != null || ctx.func.refinements?.get(obj)?.notNullish)
    // A receiver the summary finds nothing at (a position its literal left empty, a binding
    // only ever left undefined): the read is its TypeError (ECMA-262 6.2.5.5 GetValue step 3.a,
    // ToObject of the base, 7.1.18).
    if (onlyMissing(missable) && !held) return typed(['block', ['result', 'f64'], ['drop', asF64(emit(obj))], throwTypeErrorIR()], 'f64')
    if (isNullable(missable) && !held) {
      // A dot read has no key expression between its receiver check and use.
      // Keep a plain local's identity so schema dispatch and load reuse share it.
      // An element read whose one missing value is absence (`bones[i].start`)
      // throws from its own bounds test (module/array.js `throwAbsent`).
      const absentOnly = Array.isArray(obj) && obj[0] === '[]' && obj.length === 3 && !hasTag(receiverKind, K.NULLISH)
      const prevThrow = ctx.func.throwAbsent
      if (absentOnly) ctx.func.throwAbsent = obj
      let receiver
      try { receiver = emit(obj) } finally { ctx.func.throwAbsent = prevThrow }
      // An admitted inline cell is a raw address, with its own packed layout.
      // It cannot pass through the boxed receiver path without losing that layout,
      // unless the read itself threw for absence: it carries the layout along.
      const present = receiver.presentRead === true
      if (receiver.ptrKind == null || absentOnly && present) {
        const value = asF64(receiver)
        const t = temp()
        if (absentOnly && (present || value.presentRead === true))
          return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, value], asF64(readHoistedProp(obj, prop, t, raw, receiver))], 'f64')
        // The block emitter holds a name checked here present past this statement.
        if (typeof obj === 'string') (ctx.func.checkedRecv ??= []).push(obj)
        // A receiver whose only missing value is absence tests for undefined alone.
        const missing = hasTag(receiverKind, K.NULLISH) ? isNullish : isUndef
        // (past the test the length of a fixed-length array is its count, as the fold below reads it for a name)
        const count = prop === 'length' && typeof obj === 'string' ? ctx.summary?.at(ctx.func.current)?.fixedLenOfExpr(obj) : null
        if (count != null) return typed(['block', ['result', 'f64'], ['if', missing(value), ['then', ['drop', throwTypeErrorIR()]]], ['f64.const', count]], 'f64')
        // The length of an array a module binding holds or nothing, read through the name as its
        // elements are (module/array.js directArray): captured, the test and the header's read were
        // a temp's of the round, in a loop's own test.
        if (prop === 'length' && typeof obj === 'string' && value[0] === 'global.get' && value.length === 2 && summaryTagOf(summaryCore(receiverKind)) === K.ARRAY)
          return typed(['block', ['result', 'f64'], ['if', missing(value), ['then', ['drop', throwTypeErrorIR()]]], emitLengthAccess(typed(cloneIR(value), 'f64'), VAL.ARRAY)], 'f64')
        // Past the test a name is present: the read takes its present kind
        // (`d.length` of a typed array that may be missing reads the header).
        const same = typeof obj === 'string' && value[0] === 'local.get' && value[1] === `$${obj}`
        const view = typeof obj === 'string' ? ctx.summary?.at(ctx.func.current) : null, mark = view?.present && !view.isPresent(obj)
        if (mark) view.present(obj)
        let read
        try { read = readHoistedProp(obj, prop, same ? obj : t, raw, receiver) } finally { if (mark) view.unpresent(obj) }
        const test = same ? [['if', missing(value), ['then', ['drop', throwTypeErrorIR()]]]]
          : [['local.set', `$${t}`, value], ['if', missing(typed(['local.get', `$${t}`], 'f64')), ['then', ['drop', throwTypeErrorIR()]]]]
        const float = typed(['block', ['result', 'f64'], ...test, asF64(read)], 'f64')
        // A field that is a word stays one past its receiver's test (emitSchemaSlotRead's
        // `wordOf`): an integer consumer takes the word, a float one the load.
        return read.wordOf == null ? float : Object.assign(typed(['block', ['result', 'i32'], ...test, read], 'i32'), { wordOf: float })
      }
    }
    // SRoA flat object: `o.prop` → `local.get $o#i` (analyze.js flatObjectCandidate).
    const flatR = typeof obj === 'string' ? ctx.func.flatObjects?.get(obj) : null
    if (flatR) {
      const fi = flatR.names.indexOf(prop)
      if (fi >= 0) return typed(['local.get', `$${obj}#${fi}`], 'f64')
    }

    // String-buffer SRoA: `line.length` where `line` dissolved into raw
    // (buf, len) locals (src/compile/emit.js tryConcatBufferDecl) — the total
    // was computed once at construction; no __str_length re-decode.
    if (prop === 'length' && typeof obj === 'string') {
      const bufR = ctx.func.concatBufs?.get(obj)
      if (bufR) return typed(['f64.convert_i32_s', ['local.get', `$${bufR.len}`]], 'f64')
    }

    // Boxed object: delegate .length and .prop to inner value or schema
    if (typeof obj === 'string' && ctx.schema.isBoxed(obj)) {
      if (prop === 'length') {
        const inner = ctx.schema.emitInner(obj)
        return typed(['f64.convert_i32_s', ['call', '$__len', ['i64.reinterpret_f64', inner]]], 'f64')
      }
      const idx = ctx.schema.slotOf(obj, prop)
      if (idx >= 0) return emitSchemaSlotRead(emit(obj), idx, slotWordAt(obj, prop),
        ctx.schema.slotBigintProvenAt?.(obj, prop))
    }

    if (prop === 'length') {
      // Literal-size fold: `new T(<int literal>)` bindings never resize (JS
      // TypedArrays have no growth op), so a binding whose EVERY def in this
      // fact's scope agreed on a literal ctor size carries an exact, static
      // `.length` — no header load needed at all. ctx.func.typedLen (per-
      // function, analyze.js's makeTypedTracker) / ctx.scope.globalTypedLen
      // (whole-program, infer.js's recordGlobalRep) is the SAME fact
      // typedIdxProven (type.js) already trusts for bounds-check elision — a
      // strictly stronger safety bar than a `.length` VALUE read, so no new
      // proof is needed here, just reuse. Both maps are written by
      // typedStaticLen (src/type.js), which returns null for the `.view` ctor
      // shape (subarray / buffer-offset views) and for computed/ternary
      // sizes — so a view or non-literal receiver never lands in either map,
      // and this arm naturally falls through to the runtime paths below for
      // those. A PARAM receiver (size fixed only at the call site, not
      // visible in the callee's own facts) also has no entry here — it keeps
      // the runtime load too, until/unless a cross-function fact propagates
      // it into one of these two maps.
      if (typeof obj === 'string') {
        // (a plain array of fixed length, the summary's `lens`: every array the name can hold is built at
        // one count and nothing resizes any of them, the fact its reads' bounds already rest on)
        const litLen = ctx.func.typedLen?.get(obj) ?? ctx.scope?.globalTypedLen?.get(obj) ?? repOf(obj)?.arrayLen
          ?? ctx.summary?.at(ctx.func.current)?.fixedLenOfExpr(obj)
        if (litLen != null) return typed(['f64.const', litLen], 'f64')
      }
      // Fast path: typed-narrowed local (ptrKind=TYPED with known ptrAux) — bypass
      // the f64 NaN-rebox + __len ptr-type/aux re-extraction round-trip.
      // Owned typed (aux & 8 == 0): byteLen at off-8, shifted by element shift.
      // View typed (aux & 8): byteLen stored at off+0 (descriptor head), shifted.
      if (typeof obj === 'string') {
        const r = repOf(obj)
        if (r?.ptrKind === VAL.TYPED && r.ptrAux != null) {
          const aux = r.ptrAux, isView = (aux & 8) !== 0
          const et = aux & 7
          const shift = et === 7 ? 3 : et >= 4 ? 2 : et >> 1
          const off = ['local.get', `$${obj}`]
          // a view of a resizable buffer holds what its buffer bounds (`$__view_bytes`)
          if (isView && ctx.features.resizable) inc('__view_bytes')
          const byteLen = isView
            ? ctx.features.resizable ? ['call', '$__view_bytes', off] : ['i32.load', off]
            : ['i32.load', ['i32.sub', off, ['i32.const', 8]]]
          const lenI32 = shift === 0
            ? typed(byteLen, 'i32')
            : typed(['i32.shr_u', byteLen, ['i32.const', shift]], 'i32')
          return typed(['f64.convert_i32_s', lenI32], 'f64')
        }
      }
      // A literal's JavaScript length is its UTF-16 unit count.
      if (Array.isArray(obj) && (obj[0] === 'str' || obj[0] == null) && typeof obj[1] === 'string') {
        return typed(['f64.const', obj[1].length], 'f64')
      }
      // structInline Array<S>: the header `len` counts physical 8-byte cells
      // (K per element, ⌈K/2⌉ when packed i32), so the JS array length is
      // `physicalLen / cellsPerElem`.
      const inlSid = inlineArraySid(obj)
      const inlU = inlSid == null ? inlineArrayUnion(obj) : null
      if (inlSid != null || inlU != null) {
        const physLen = markHeader(['i32.load', ['i32.sub', arrayBaseIR(obj), ['i32.const', 8]]])
        // Union arrays are BYTE-STRIDE (stride·4 B/record, header len in
        // physical 8-byte cells): logical = ⌊len·8 / strideB⌋ — exact for
        // every stride ≥ 2 (ceil(n·s/8)·8 < (n+1)·s always holds there).
        if (inlU != null) {
          const strideB = inlU.stride * 4
          return typed(['f64.convert_i32_s',
            ['i32.div_s', ['i32.shl', physLen, ['i32.const', 3]], ['i32.const', strideB]]], 'f64')
        }
        const cpe = structInline(ctx.schema.list[inlSid].length, ctx.schema.inlineCellI32?.has(inlSid)).cpe
        // (a count of cells: no less than zero, so its division is the unsigned one, a shift where the cells are a power of two)
        const count = cpe === 1 ? physLen : cpe & (cpe - 1) ? ['i32.div_u', physLen, ['i32.const', cpe]] : ['i32.shr_u', physLen, ['i32.const', 31 - Math.clz32(cpe)]]
        return typed(['f64.convert_i32_s', count], 'f64')
      }
      const rep = typeof obj === 'string' ? repOf(obj) : null
      // lookupValType honors flow refinements before the durable rep. Reading
      // rep.val directly made `if (!Array.isArray(node)) return; node.length`
      // stay polymorphic whenever node had any unrelated rep fields.
      const vt = typeof obj === 'string' ? lookupValType(obj) : valTypeOf(obj)
      // Proven OBJECT/HASH receiver: `.length` is an ordinary own property
      // (schema slot / hash key), never a builtin length — resolve statically
      // instead of paying __length's runtime dispatch.
      if (vt === VAL.OBJECT || vt === VAL.HASH) return emitPropAccess(emit(obj), obj, 'length')
      // A never-relocated or own-name-current array binding reads its header
      // off the raw offset (no forwarding follow).
      if (vt === VAL.ARRAY && typeof obj === 'string' && liveArrayBinding(obj))
        return typed(['f64.convert_i32_s', markHeader(['i32.load', ['i32.sub', arrayBaseIR(obj), ['i32.const', 8]]])], 'f64')
      // A typed array whose element kind the plan knows, whatever the receiver
      // expression (`c.b.length` of a field): the byte length's word, shifted.
      if (vt === VAL.TYPED || vt == null) { const n = ctx.core.emit['__typed_len']?.(obj); if (n) return n }
      const arrayOrTyped = vt == null && rep?.recvArrTyped === true
      // jsstring carrier: keep the externref-typed IR so emitLengthAccess can
      // dispatch to `wasm:js-string.length` instead of forcing through f64.
      const recv = emit(obj)
      if (recv?.type === 'externref') return emitLengthAccess(recv, vt, arrayOrTyped)
      return emitLengthAccess(asF64(numberCarrierIR(obj, recv)), vt, arrayOrTyped)
    }

    // Type-specific property emitter (`.regex:source`, …) — the property-read
    // mirror of the `.vt:method` method-dispatch table. Only entries tagged as
    // getters (via `getter()`) fire here: reading `re.source` yields a value,
    // but reading `m.keys`/`re.test` is not a call and must not invoke the
    // method (which would materialize a view / run the probe).
    const ptRep = typeof obj === 'string' ? repOf(obj) : null
    const ptVt = summaryTagOf(receiverKind) === K.CLOSURE ? VAL.CLOSURE : ptRep ? ptRep.val : valTypeOf(obj)
    const methodReader = ctx.funcs.builtinMethodReaders?.get(prop)
    if (methodReader?.active && (ptVt == null || ptVt === VAL.MAP || ptVt === VAL.SET))
      return emit(['()', methodReader.name, obj])
    if (ptVt) {
      const tpKey = `.${ptVt}:${prop}`
      const tpEmitter = ctx.core.emit[tpKey]
      if (tpEmitter && ctx.core.getters.has(tpKey)) return tpEmitter(obj)
    }

    // valueOf/toString are ToPrimitive hooks (ES2024 7.1.1) that an own data
    // property shadows. On a heap receiver carrying a dynamic-prop sidecar
    // (array/typed/object), reading `obj.valueOf`/`obj.toString` must return an
    // assigned override when present, else the inherited builtin. Without this,
    // the arity-1 builtin emitter below (returns the receiver) masks the
    // override. The method-call path in src/emit.js runs the parallel probe and
    // additionally covers statically-unknown receivers (e.g. `arr[0].valueOf()`);
    // a bare read of an unknown-type receiver can't yield a builtin-as-value
    // here anyway, so this read path stays scoped to known sidecar types.
    if ((prop === 'valueOf' || prop === 'toString') && ctx.closure.call &&
        (ptVt === VAL.ARRAY || ptVt === VAL.TYPED || ptVt === VAL.OBJECT)) {
      const builtin = ctx.core.emit[`.${ptVt}:${prop}`] || ctx.core.emit[`.${prop}`]
      if (builtin && emitArity(builtin) <= 1) {
        ctx.module.include('collection')
        ctx.module.include('array')
        return sidecarOverride(emit(obj), prop,
          (p) => ['local.get', `$${p}`],          // READ: yield the override closure value
          (o) => asF64(builtin(o)))               // else the arity-≤1 builtin's value
      }
    }

    // Module-registered property getter (.size, .byteLength, …). Methods sharing
    // the bare-`.prop` table (`.values`, `.pop`, date getters) are untagged and
    // fall through to a real property read — `m.values` reads the "values" field.
    // A PROVEN OBJECT/HASH receiver never has builtin accessors in JS — its
    // `.size`/`.byteLength` are ordinary own properties, so skip the getter and
    // fall through to the real property read below. So does one the summary
    // holds to objects alone where it is present (a missing one threw above).
    const propKey = `.${prop}`
    const propEmitter = ctx.core.emit[propKey]
    const presentTag = receiverKind == null ? K.ANY : summaryTagOf(summaryCore(receiverKind))
    if (propEmitter && ctx.core.getters.has(propKey) &&
        ptVt !== VAL.OBJECT && ptVt !== VAL.HASH && presentTag !== K.OBJECT && presentTag !== K.HASH) return propEmitter(obj)

    // A present receiver the summary names as one shape (a parameter, a loop
    // cursor a guard proved) reads its slot directly, the layout the guarded
    // read above retains (readHoistedProp); without the shape on the receiver
    // the access dispatched on the shape set at every read.
    // An element or a field the summary knows is never nullish takes the same
    // slot (`f[i].normal`, a present element of an array of one shape). A
    // literal is built as the runtime builds it (a spread copies own fields
    // alone), so its reads keep their own lowering.
    const receiver = emit(obj)
    const oneShape = receiver?.type === 'f64' && receiver.ptrKind == null &&
      (typeof obj === 'string' ? !ctx.schema.isBoxed(obj)
        : (obj[0] === '[]' || obj[0] === '.') && ctx.summary?.at(ctx.func.current).mayBeNullishExpr(obj) === false)
    if (oneShape) {
      const sid = ctx.summary?.at(ctx.func.current).objectSidOfExpr(obj)
      if (sid != null && ctx.schema.list[sid]?.includes(prop)) {
        const shaped = typed(['i32.wrap_i64', asI64(receiver)], 'i32')
        shaped.ptrKind = VAL.OBJECT
        shaped.ptrAux = sid
        if (receiver.cellI32) { shaped.cellI32 = true; shaped.unionKey = receiver.unionKey }
        return emitPropAccess(shaped, obj, prop)
      }
    }
    return emitPropAccess(receiver, obj, prop)
  }

  // Optional-chain short-circuit: store the receiver/callee into temp `$t`
  // once, evaluate `thenIR` when it is non-nullish, else yield `undefined`.
  // local.set + local.get (never a local.tee feeding the guard) because
  // notNullish inlines an isNullish check — (i32.or (i64.eq X NULL)
  // (i64.eq X UNDEF)) — that duplicates its operand, so a tee'd
  // side-effecting value would run twice.
  // asF64 on the taken arm: the dispatched access may come back i32-narrowed
  // (an int-certain slot read at O0 keeps its raw i32), and the f64-typed if
  // fails validation ("type error in fallthru: expected f64, got i32").
  const optionalGuard = (t, va, thenIR, otherwise = undefExpr()) =>
    typed(['block', ['result', 'f64'],
      ['local.set', `$${t}`, va],
      ['if', ['result', 'f64'],
        notNullish(typed(['local.get', `$${t}`], 'f64')),
        ['then', asF64(thenIR)],
        ['else', otherwise]]], 'f64')

  // Receiver-evaluate-once: allocate a fresh hoist-temp `$t`, emit `value` into
  // it, then call `useFn(t)` to build the consumer IR — wrapping both in an
  // optionalGuard so the consumer runs only when `$t` is non-nullish. Used by
  // `?.` / `?.[]` / `?.()` whose receiver is read twice (the nullish check and
  // the dispatched access) but must evaluate once. Rep-seeding for the temp,
  // when the receiver's value-type drives downstream dispatch, lives inside
  // the useFn callback so it runs before the consumer IR consults reps.
  const evalOnce = (value, useFn, otherwise = undefExpr()) => {
    const t = temp()
    holds(t, value)
    const va = asF64(numberCarrierIR(value, emit(value)))
    return ctx.summary?.at(ctx.func.current).kindOfExpr(value) === NUMBER
      ? typed(['block', ['result', 'f64'], ['local.set', `$${t}`, va], asF64(useFn(t))], 'f64')
      : optionalGuard(t, va, useFn(t), otherwise)
  }

  // Optional chaining: obj?.prop → undefined if obj is nullish, else obj.prop.
  // Delegate the property read to emitPropAccess — the SAME resolution the plain
  // `.` emitter uses (passing the hoisted temp's value for the load, but the
  // original `obj` name for schema/valType lookup). The previous hand-rolled copy
  // diverged: it lacked emitPropAccess's `VAL.OBJECT off-schema → __dyn_get_expr`
  // branch and fell to `__hash_get`, which mis-reads fixed-shape OBJECT memory
  // (a self-compile miscompile — `o?.x` returned undefined under the kernel).
  ctx.core.emit['?.'] = (obj, prop) => evalOnce(obj, t => {
    const value = readHoistedProp(obj, prop, t)
    const sid = ctx.summary?.at(ctx.func.current).objectSidOfExpr(obj)
    // The nullish arm is a tagged undefined. Box a raw BigInt only in the
    // present arm: its payload may have exactly the same bits as that sentinel.
    return sid != null && ctx.schema.slotVTBySid(sid, prop) === VAL.BIGINT && ctx.schema.slotBigintRawAt(obj, prop)
      ? boxBigInt(asI64(value)) : value
  })
  const readHoistedProp = (obj, prop, t, raw = false, layout = null) => {
    if (obj !== t) copyReceiverFacts(obj, t)
    const rep = typeof obj === 'string' ? repOf(obj) : null
    const receiverKind = ctx.summary?.at(ctx.func.current).kindOfExpr(obj)
    const vt = summaryTagOf(receiverKind) === K.CLOSURE ? VAL.CLOSURE
      : typeof obj === 'string' ? lookupValType(obj) : valTypeOf(obj)
    if (prop === 'length') {
      // A typed array whose element kind the plan knows reads its header's length word.
      const n = vt === VAL.TYPED && obj === t ? ctx.core.emit['__typed_len']?.(obj) : null
      return n ?? emitLengthAccess(['local.get', `$${t}`], vt, vt == null && rep?.recvArrTyped === true)
    }
    // Type-specific + module-registered property getters (`.size`, `.byteLength`,
    // `.regex:source`, …) — the SAME getter dispatch the plain `.` emitter runs
    // (only entries tagged via `getter()` fire; untagged `.values`/`.pop` stay a
    // field read). Read the already-hoisted, null-guarded temp `t` rather than
    // re-emitting `obj`. Without this `s?.size` fell straight to emitPropAccess (a
    // plain field read) and returned undefined — a Set/Map size getter never ran.
    if (vt) {
      const tgKey = `.${vt}:${prop}`
      const tg = ctx.core.emit[tgKey]
      if (tg && ctx.core.getters.has(tgKey)) return tg(t)
    }
    // (the plain `.` emitter's rule: an object's `.size` is its own property)
    const gKey = `.${prop}`
    const g = ctx.core.emit[gKey]
    const presentTag = receiverKind == null ? K.ANY : summaryTagOf(summaryCore(receiverKind))
    if (g && ctx.core.getters.has(gKey) && vt !== VAL.OBJECT && vt !== VAL.HASH && presentTag !== K.OBJECT && presentTag !== K.HASH) return g(t)
    // an accessor name reads through the hoisted temp's own `.` dispatch
    // (the runtime probe; the receiver is evaluated once either way)
    const sid = ctx.summary?.at(ctx.func.current).objectSidOfExpr(obj)
    if (!raw && ctx.transform.accessorNames?.has(prop) && (vt == null || vt === VAL.OBJECT || vt === VAL.CLOSURE || ctx.transform.dynamicAccessorNames?.has(prop))
        && accessorHolders(obj, prop + ACCESSOR_GET) !== 0)
      return emit(['.', t, prop])
    const methodReader = ctx.funcs.builtinMethodReaders?.get(prop)
    if (methodReader?.active && (vt == null || vt === VAL.MAP || vt === VAL.SET))
      return emit(['()', methodReader.name, t])
    // A class's method read as a value is the plain read's (dotRead, class-dispatch.js
    // classMethodValue): the hoisted temp under the receiver's facts, as `?.[]` reads.
    if (!raw && obj !== t && classHasMember(prop)) {
      const view = ctx.summary?.at(ctx.func.current)
      view?.alias(t, obj, true)
      try { return asF64(emit(['.', t, prop])) } finally { view?.unalias(t) }
    }
    let receiver = typed(['local.get', `$${t}`], 'f64')
    // The enclosing null check establishes presence. Retain the summary's
    // exact layout on this captured receiver, including raw BigInt fields.
    if (sid != null) {
      receiver = typed(['i32.wrap_i64', asI64(receiver)], 'i32')
      receiver.ptrKind = VAL.OBJECT
      receiver.ptrAux = sid
    }
    if (layout?.cellI32) { receiver.cellI32 = true; receiver.unionKey = layout.unionKey }
    return emitPropAccess(receiver, obj, prop)
  }

  // Optional index: the captured receiver retains the same semantic facts as
  // an ordinary checked index read, including expression receivers.
  ctx.core.emit['?.[]'] = (arr, idx) => evalOnce(arr, t => {
    copyReceiverFacts(arr, t)
    const view = ctx.summary?.at(ctx.func.current)
    view?.alias(t, arr, true)
    try { return asF64(ctx.core.emit['[]'](t, idx)) }
    finally { view?.unalias(t) }
  })

  // Optional call: fn?.(...args) → null if fn is null, else call fn
  ctx.core.emit['?.()'] = (callee, ...args) => {
    // A named function is there to call, never nullish: the call `f(...)` is, which the
    // program facts count this site as (program-facts/walk-facts.js). Taken as a value
    // here, a function nothing else holds as one had no closure form to call.
    if (typeof callee === 'string' && ctx.funcs.names.has(callee) && !isBoundName(callee))
      return asF64(ctx.core.emit['()'](callee, args.length === 0 ? null : [',', ...args]))
    // Statically-lifted func-prop callee: `p.step?.()` where prepare lifted
    // `p.step = arrow` into the named function `p$step`. Non-nullish by
    // construction, so the optional is moot — delegate to the full `()` dispatch
    // (direct call). Without this arm the dead-write-drop plan (which assumes
    // call sites lower to direct calls) drops the write while this emitter read
    // the never-written dyn table → undefined. A property stored anything else
    // (`liftedPropOf`) stays dynamic: its live value may legitimately be nullish.
    if (Array.isArray(callee) && callee[0] === '.' && typeof callee[1] === 'string' && typeof callee[2] === 'string') {
      if (liftedPropOf(ctx.scope.chain[callee[1]] || callee[1], callee[2])) {
        const callArgs = args.length === 0 ? null : [',', ...args]
        return asF64(ctx.core.emit['()'](callee, callArgs))
      }
    }
    // Method-reference callee: `recv.m(...)` or `recv?.m(...)` form. Methods are
    // registered emitters rather than closure values. Keep the optional-call
    // policy through method dispatch: registration alone does not prove that
    // this receiver has the method.
    if (Array.isArray(callee) && (callee[0] === '.' || callee[0] === '?.') && typeof callee[2] === 'string') {
      const method = callee[2]
      if (ctx.core.emit[`.${method}`]) {
        const recv = callee[1]
        return evalOnce(recv, (t) => {
          // Transient seed on the fresh `?.()` recv-temp (slice 3c-a, see ?.[]).
          const vt = typeof recv === 'string' ? repOf(recv)?.val : valTypeOf(recv)
          if (vt) ctx.func.localValTypesOverlay.set(t, vt)
          // Re-enter the full `()` method dispatch (runtime string/array dispatch,
          // charCodeAt, schema, …) rather than the bare generic `.${method}` emitter
          // — that emitter is the *array* `includes`/`indexOf`/… and would mis-run on
          // a string receiver. The runtime dispatcher must preserve a missing
          // method's short circuit. Keep a comma expression as one argument.
          const callArgs = args.length === 0 ? null : [',', ...args]
          return asF64(ctx.core.emit['()'](['.', t, method], callArgs, null, true))
        }, callee[0] === '.' ? throwTypeErrorIR('read') : undefExpr())
      }
    }
    if (!ctx.closure.call) err('`fn?.()` optional call on a closure value needs jz\'s closure-call runtime, which this program never linked in — call a closure unconditionally at least once elsewhere in the file')
    const invoke = (ref, receiver = null) => evalOnce(ref, (t) => {
      // The nonnull value still may be a host function or non-callable. Reuse
      // ordinary call dispatch, including its receiver and spread evaluation.
      const view = ctx.summary?.at(ctx.func.current)
      view?.alias(t, callee, true)
      try { return asF64(ctx.core.emit['()'](t, args.length ? [',', ...args] : null, receiver)) }
      finally { view?.unalias(t) }
    })
    let member = callee
    while (Array.isArray(member) && member[0] === '(') member = member[1]
    if ((ctx.closure.receiver || ctx.transform.targetProfile.envImports && valTypeOf(callee) !== VAL.CLOSURE) && Array.isArray(member) && ['.', '?.', '[]', '?.[]'].includes(member[0])) {
      const t = temp('orecv')
      return invoke(asF64(emitReference(member, t)), typed(['local.get', `$${t}`], 'f64'))
    }
    return invoke(callee)
  }

  // Statically boolean-typed operands: `Boolean(x)`, logical-not, and the
  // relational/equality comparisons always yield a JS boolean — jz carries it as
  // f64 0/1 but `typeof` must still report "boolean". None of these ops can
  // produce a non-boolean, so the recognizer never false-positives. The `()`
  // arm also unwraps parenthesized expressions (`typeof (a < b)`).
  const BOOL_RESULT_OPS = new Set(['!', ...COMPARE_OPS])
  const isBoolExpr = (n) => Array.isArray(n) && (
    BOOL_RESULT_OPS.has(n[0]) ||
    (n[0] === '()' && (n[1] === 'Boolean' || isBoolExpr(n[1]))))

  // typeof returns a preallocated JS type-name string. Dynamic dispatch also
  // recognizes Boolean atoms and boxed BigInts. Comparison patterns bypass
  // this string-producing path through emitTypeofCmp.
  // `Function(…)` and `new Function(…)`: the target compiles no code at run time. A
  // library reaches for it behind a test of its environment (`new Function('return this')()`
  // where no global object was found), so the call is a TypeError there, not a refused compile.
  ctx.core.emit['Function'] = () => {
    ctx.runtime.throws = true
    ctx.schema.errorSid('TypeError')
    return typed(['block', ['result', 'f64'],
      ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', errorCodeLiteral(ERR.DYNAMIC_CODE)]]],
      ['throw', '$__jz_err', ['f64.const', errorCodeLiteral(ERR.DYNAMIC_CODE)]]], 'f64')
  }
  ctx.core.emit['typeof'] = (a) => {
    // A known typeof result does not make its operand effect-free. Sequence
    // the operand once, including calls or throws inside comma expressions.
    if (!isPlanTaggedBigint(a) && valTypeOf(a) === VAL.BIGINT) return emit([',', a, ['str', 'bigint']])
    // VAL.BOOL covers boolean literals, comparisons, `!` and bindings inferred
    // boolean; isBoolExpr additionally catches `Boolean(x)` and parenthesized forms.
    if (valTypeOf(a) === VAL.BOOL || isBoolExpr(a)) return emit([',', a, ['str', 'boolean']])
    if (ctx.summary?.at(ctx.func.current).kindOfExpr(a) === NUMBER) return emit([',', a, ['str', 'number']])
    if (!ctx.runtime.typeofStrs) {
      // 'bigint': CARRIER PROGRAM Slice 3 (.work/archive/carrier-representation-design.md
      // §7, layout-kinds.js registry's 'typeof' finding) — a boxed BigInt the
      // static analysis can't prove (the ONLY way $__typeof's dynamic dispatch
      // below ever sees a PTR.BIGINT tag; a proven-BIGINT operand statically
      // folds to the literal above and never reaches here).
      ctx.runtime.typeofStrs = ['number', 'undefined', 'string', 'function', 'symbol', 'object', 'boolean', 'bigint']
      for (const s of ctx.runtime.typeofStrs)
        declGlobal(`__tof_${s}`, 'f64')
    }
    inc('__typeof')
    // Receiver type unknown; enable branches that wouldn't otherwise be reachable.
    setLinkDemand('closure')
    // Ambiguous BOOL-merge operand (.work/archive/todo.md §deletion-sweep):
    // valTypeOf(a) reads NUMBER here (the merge's benign coercion), so the
    // VAL.BOOL fold above correctly stays silent — but plain `emit(a)` still
    // collapses the merge's own BOOL arm to a raw 0/1 bit (the '?:'/'&&' handlers'
    // deliberate BOOL∪NUMBER-stays-raw rule), which $__typeof's dynamic dispatch
    // then reads as "number" even on the branch that's really `false`/`true`.
    // emitIdentitySafe re-emits the merge with that arm boxed to its atom first.
    const av = hasAmbiguousBoolMerge(a) ? emitIdentitySafe(a) : emit(a)
    // (a read the emitter proved present is a Number, whatever bits its NaN spells)
    if (av.presentNumRead) return typed(['block', ['result', 'f64'], ['drop', asF64(av)], asF64(emit(['str', 'number']))], 'f64')
    // A host value: the host answers whether it can call it (interop `__ext_callable`).
    if (!ctx.runtime.typeofHost && mayHoldHostValue(ctx.summary?.at(ctx.func.current).kindOfExpr(a))) { ctx.runtime.typeofHost = true; setLinkDemand('external'); inc('__ext_callable') }
    return typed(['call', '$__typeof', asI64(av)], 'f64')
  }

  // whether the host can call a host object (interop.js): `typeof` of a host value
  ctx.core.stdlib['__ext_callable'] = '(import "env" "__ext_callable" (func $__ext_callable (param i64) (result i32)))'
  ctx.core.stdlib['__typeof'] = () => {
    const stringTest = `(i32.eq (local.get $t) (i32.const ${PTR.STRING}))`
    const closureArm = ctx.linkDemand.closure
      ? `(if (i32.eq (local.get $t) (i32.const ${PTR.CLOSURE}))
      (then (return (global.get $__tof_function))))`
      : ''
    return `(func $__typeof (param $v i64) (result f64)
    (local $f f64) (local $t i32)
    (local.set $f (f64.reinterpret_i64 (local.get $v)))
    (if (f64.eq (local.get $f) (local.get $f))
      (then (return (global.get $__tof_number))))
    ;; Generic numeric NaNs use the same complete discriminator as Number.isNaN.
    (if ${print(numberNanIR(['local.get', '$f']))}
      (then (return (global.get $__tof_number))))
    (if (i64.eq (local.get $v) (i64.const ${UNDEF_NAN}))
      (then (return (global.get $__tof_undefined))))
    ;; typeof null === "object" — the historical JS quirk, distinct from undefined.
    (if (i64.eq (local.get $v) (i64.const ${NULL_NAN}))
      (then (return (global.get $__tof_object))))
    ;; Boolean atoms (FALSE_NAN / TRUE_NAN) — carry at the JS boundary.
    (if (i64.eq (i64.and (local.get $v) (i64.const 0xFFFFFFFEFFFFFFFF)) (i64.const ${FALSE_NAN}))
      (then (return (global.get $__tof_boolean))))
    (local.set $t (call $__ptr_type (local.get $v)))
    (if ${stringTest}
      (then (return (global.get $__tof_string))))
    ${closureArm}
    ;; CARRIER PROGRAM Slice 3 — registry-derived 'typeof' arm (layout-kinds.js
    ;; KIND_REGISTRY.BIGINT / FINDINGS[typeof]): a dynamically-boxed BigInt this
    ;; dispatch reaches (static PROVEN-bigint operands fold to the literal above
    ;; and never reach this dynamic dispatch at all) reports "bigint", not the
    ;; "object" default every other unrecognized-shape pointer falls to.
    (if (i32.eq (local.get $t) (i32.const ${PTR.BIGINT}))
      (then (return (global.get $__tof_bigint))))
    ${ctx.runtime.typeofHost ? `(if (i32.eq (local.get $t) (i32.const ${PTR.EXTERNAL}))
      (then (return (select (global.get $__tof_function) (global.get $__tof_object) (call $__ext_callable (local.get $v))))))` : ''}
    (if (i32.eqz (local.get $t))
      (then (return (global.get $__tof_symbol))))
    (global.get $__tof_object))`
  }

  // === Schema helpers (centralized in module/schema.js) ===
  initSchema(ctx)

  // Low-level pointer helpers callable from jz code. Each handler inc()'s its
  // stdlib func so the call resolves at every optimize level. At opt≥1 fusedRewrite
  // inlines `call $__ptr_*` to bit-ops (the func is then dead-code-eliminated), but
  // the inc() must fire first so pullStdlib has the body when watr assembles at opt0.
  ctx.core.emit['__mkptr'] = (t, a, o) => (inc('__mkptr'), typed(['call', '$__mkptr', asI32(emit(t)), asI32(emit(a)), asI32(emit(o))], 'f64'))
  ctx.core.emit.__ptr_is = (value, kind) => boxedPtrTypeEq(storedValue(value), kind[1])
  ctx.core.emit['__ptr_type'] = (p) => (inc('__ptr_type'), typed(['f64.convert_i32_s', ['call', '$__ptr_type', asI64(emit(p))]], 'f64'))
  ctx.core.emit['__ptr_aux'] = (p) => (inc('__ptr_aux'), typed(['f64.convert_i32_s', ['call', '$__ptr_aux', asI64(emit(p))]], 'f64'))
  ctx.core.emit['__ptr_offset'] = (p) => (inc('__ptr_offset'), typed(['f64.convert_i32_s', ['call', '$__ptr_offset', asI64(emit(p))]], 'f64'))

  // CARRIER PROGRAM Slice 1 (.work/archive/carrier-representation-design.md §7) unit-
  // level pins: __box_bigint/__unbox_bigint expose ir.js's boxBigInt/
  // unboxBigInt the same way __mkptr/__ptr_type/__ptr_offset above expose
  // their own ir.js primitives — callable ONLY when a test's jz source
  // literally names them, so ordinary program compiles (including the
  // self-compiled kernel, which never references these names) never reach this
  // code and stay byte-identical. `v` is a real jz value (any kind whose raw
  // f64 bits are the payload to box); `p` is a previously-boxed pointer.
  ctx.core.emit['__box_bigint'] = (v) => (inc('__alloc', '__mkptr'), boxBigInt(asI64(emit(v))))
  ctx.core.emit['__unbox_bigint'] = (p) => (inc('__ptr_offset'), typed(['f64.reinterpret_i64', unboxBigInt(asF64(emit(p)))], 'f64'))

  ctx.core.emit['__heap_mark'] = () => (inc('__heap_mark'), typed(['call', '$__heap_mark'], 'i32'))
  ctx.core.emit['__heap_large'] = (mark) => (inc('__heap_large'), typed(['call', '$__heap_large', asI32(emit(mark))], 'i32'))
  ctx.core.emit['__park_begin'] = () => (inc('__park_begin'), typed(['call', '$__park_begin'], 'f64'))
  ctx.core.emit['__park_write_u8'] = (v) => (inc('__park_write_u8'), typed(['call', '$__park_write_u8', asI32(emit(v))], 'f64'))
  ctx.core.emit['__park_write_u32'] = (v) => (inc('__park_write_u32'), typed(['call', '$__park_write_u32', asI32(emit(v))], 'f64'))
  ctx.core.emit['__park_write_f64'] = (v) => (inc('__park_write_f64'), typed(['call', '$__park_write_f64', asF64(emit(v))], 'f64'))
  ctx.core.emit['__park_write_i64'] = (v) => (inc('__park_write_i64'), typed(['call', '$__park_write_i64', asI64(emit(v))], 'f64'))
  ctx.core.emit['__park_write_str'] = (v) => (inc('__park_write_str'), typed(['call', '$__park_write_str', asI64(emit(v))], 'f64'))
  ctx.core.emit['__park_finish'] = () => (inc('__park_finish'), typed(['call', '$__park_finish'], 'f64'))
  ctx.core.emit['__park_read_u8'] = () => (inc('__park_read_u8'), typed(['call', '$__park_read_u8'], 'i32'))
  ctx.core.emit['__park_read_u32'] = () => (inc('__park_read_u32'), typed(['call', '$__park_read_u32'], 'i32'))
  ctx.core.emit['__park_read_f64'] = () => (inc('__park_read_f64'), typed(['call', '$__park_read_f64'], 'f64'))
  ctx.core.emit['__park_read_i64'] = () => (inc('__park_read_i64'), typed(['call', '$__park_read_i64'], 'i64'))
  ctx.core.emit['__park_read_str'] = () => (inc('__park_read_str'), typed(['call', '$__park_read_str'], 'f64'))
  ctx.core.emit['__park_rewind'] = () => (inc('__park_rewind'), typed(['call', '$__park_rewind'], 'f64'))
  ctx.core.emit['__park_mark'] = () => (inc('__park_mark'), typed(['call', '$__park_mark'], 'i32'))
  ctx.core.emit['__durable_state'] = () => (inc('__durable_state'), typed(['call', '$__durable_state'], 'i64'))
  ctx.core.emit['__park_enter'] = () => (inc('__park_enter'), typed(['call', '$__park_enter'], 'i32'))
  ctx.core.emit['__park_low_enter'] = () => (inc('__park_low_enter'), typed(['call', '$__park_low_enter'], 'i32'))
  ctx.core.emit['__park_base_enter'] = (mark) => (inc('__park_base_enter'), typed(['call', '$__park_base_enter', asI32(emit(mark))], 'i32'))
  ctx.core.emit['__park_safe'] = (mark) => (inc('__park_safe'), typed(['call', '$__park_safe', asI32(emit(mark))], 'i32'))
  ctx.core.emit['__esc_get'] = () => (inc('__esc_get'), typed(['call', '$__esc_get'], 'i32'))
  ctx.core.emit['__park_worth'] = (mark) => (inc('__park_worth'), typed(['call', '$__park_worth', asI32(emit(mark))], 'i32'))
  ctx.core.emit['__park_end'] = (esave, bsave, lsave) => (inc('__park_end'), typed(['call', '$__park_end', asI32(emit(esave)), asI32(emit(bsave)), asI32(emit(lsave))], 'f64'))
  ctx.core.emit['__heap_since'] = (mark) => (inc('__heap_since'), typed(['call', '$__heap_since', asI32(emit(mark))], 'f64'))
  ctx.core.emit['__park_write_ref'] = (v) => (inc('__park_write_ref'), typed(['call', '$__park_write_ref', asF64(emit(v))], 'f64'))
  ctx.core.emit['__park_read_ref'] = () => (inc('__park_read_ref'), typed(['call', '$__park_read_ref'], 'f64'))
  ctx.core.emit['__park_write_bytes'] = (src, len) => (inc('__park_write_bytes'), typed(['call', '$__park_write_bytes', asI32(emit(src)), asI32(emit(len))], 'f64'))
  ctx.core.emit['__park_read_bytes'] = (dst, len) => (inc('__park_read_bytes'), typed(['call', '$__park_read_bytes', asI32(emit(dst)), asI32(emit(len))], 'f64'))
  ctx.core.emit['__park_rewind_to'] = (mark, state) => (inc('__park_rewind_to'), typed(['call', '$__park_rewind_to', asI32(emit(mark)), asI64(emit(state))], 'f64'))
  // The compaction walks a block by its layout, which a module lays out for it only where it compacts (compactOn): elsewhere the phase keeps its memory.
  ctx.core.emit['__gc_phase'] = (mark, out, run) => compactOn() && !ctx.memory.shared
    ? (declarePin(), inc('__gc_phase'), typed(['call', '$__gc_phase', asI32(emit(mark)), asF64(emit(out)), asF64(emit(run))], 'f64'))
    : typed(asF64(emit(out)), 'f64')

  registerErrorClasses()
}
