/**
 * Collection module — Set, Map, HASH (dynamic string-keyed objects).
 *
 * Set: type=8, an insertion-ordered table (module/collection/ordered.js):
 * entries [hash|seq:8, key:8] (16B each) in insertion order, then the buckets.
 * Map: type=9, the same with entries [hash|seq:8, key:8, val:8] (24B each).
 * HASH: type=7, an open addressing table of Map-sized entries placed by hash,
 * content-based string hash + equality. Normal outputs additionally carry an
 * i32 HASH LANE (cap × 4 B) AFTER its entry region, the only thing hot probes
 * walk. The self-compile artifact can omit this redundant lane and probe the
 * hash already stored in each entry; entry offsets and iteration are identical
 * in both layouts.
 *
 * Hash words reserve unsigned values 0/1 for empty/deleted slots. Runtime, literal, interning and
 * host-codec producers must agree, including negative i32 bit patterns. Changes to this contract
 * require rebuilding Wasm with matching interop.
 *
 * @module collection
 */

import print from 'watr/print'
import { ptrOffsetIR, staticArrayPtr, throwCodeIR, throwTypeErrorIR, typed, asF64, asI64, asI32, UNDEF_NAN, TOMB_NAN, temp, tempI32, tempI64, allocPtr, walk, mkPtrIR, ptrTypeEq, boxedPtrTypeEq, elemStore, arrayValue, elemLoad, boolBoxIR, freshId, callWithArgs, numberNanIR, undefExpr, lenWord, capWord, payloadEqWat, wideBig } from '../src/ir.js'
import { emit, deps, call, general, storedValue, withIgnoredArgs } from '../src/bridge.js'
import { valTypeOf } from '../src/kind.js'
import { NUMBER, K as KIND, hasTag, tagOf, core } from '../src/summary/kind.js'
import { VAL, lookupValType } from '../src/reps.js'
import { isLiteralStr, ACCESSOR_GET, ACCESSOR_SET, STATIC_BASE, isReassigned, callNode } from '../src/ast.js'
import { ctx, inc, PTR, LAYOUT, FORWARDING_MASK, registerGetter, declGlobal, setLinkDemand } from '../src/ctx.js'
import { stringHash } from '../src/string-data.js'
import { OBJECT_SCHEMA_HI_MASK, objectSchemaGuardHex, STR_INTERN_BIT, STR_HCACHE_BIT, ssoBitI64Hex, encodePtrHi, i64Hex, deletedMaskWat, deletedSlotWat, markDeletedSlotWat, DATA_VIEW_FLAG, HIDDEN_PROPERTY_SEQ, UNLISTED_PROPERTY_SEQ, DYN_CACHE_EMPTY, nanPrefixHex, nanPrefixMaskHex } from '../layout.js'
import { ssoEncode } from './string.js'
import { errorCodeLiteral, ERR } from '../err-codes.js'
import { requireReceiverWat, requireObjectWat, throwCodeName, throwErrorWat } from './core/error-object.js'
import { sameValueZeroIdentityChain, mapHashStringArm, mapHashBigintArm } from '../layout-kinds.js'
import { trySlotUpdate } from '../src/compile/slot-update.js'
import { sitesOn } from './core/stub-log.js'
import { provenTable, keyForm } from './collection/forms.js'
import { arrArg, makeCallback } from './array/callback.js'
import { demandHostReceiver, mayHoldHostValue } from '../src/compile/func-exports.js'
import { ENUM_DATA, ENUM_GET, bitSlots, ownKeys, presentKeys, inheritingSids, viewsOn, accessorTable, hidesAccessors, hasSchemaRow } from './schema.js'
import { ACCESSOR_CALL } from '../src/compile/emit/accessor-call.js'
import { LINK, heldReader, heldWriter, isHeldIR, openObjects } from '../src/compile/emit/open-objects.js'

const SSO_BIT_I64 = ssoBitI64Hex()
// Inline only compact closed schemas. SSO bit compares are tiny; heap-string
// content compares cost roughly 3× and can pull __key_eq. Larger tables keep the
// shared dispatcher instead of multiplying a long linear chain at each site.
const IN_SCHEMA_COMPARE_BUDGET = 16
// Canonical decimal property index. Callers choose the storage/spec limit;
// -1 is reserved for non-index keys, including leading zeros and overflow.
export const stringIndexWat = (name, max) => `(func $${name} (param $key i64) (result i32)
    (local $len i32) (local $i i32) (local $c i32) (local $n i64) (local $sso i32) (local $src i32)
    (local.set $len (call $__str_length (local.get $key)))
    (if (i32.or (i32.eqz (local.get $len)) (i32.gt_u (local.get $len) (i32.const 10)))
      (then (return (i32.const -1))))
    ;; the key's units read in its own form (packed or heap), decided once
    (local.set $sso (i64.ne (i64.and (local.get $key) (i64.const ${SSO_BIT_I64})) (i64.const 0)))
    (local.set $src (i32.wrap_i64 (i64.and (local.get $key) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (block $bad
      (loop $l
        (if (i32.ge_u (local.get $i) (local.get $len))
          (then
            (if (i64.gt_u (local.get $n) (i64.const ${max})) (then (return (i32.const -1))))
            (return (i32.wrap_i64 (local.get $n)))))
        (local.set $c (i32.sub (if (result i32) (local.get $sso)
          (then (i32.wrap_i64 (i64.and (i64.shr_u (local.get $key) (i64.mul (i64.extend_i32_u (local.get $i)) (i64.const 7))) (i64.const 0x7f))))
          (else (i32.load16_u (i32.add (local.get $src) (i32.shl (local.get $i) (i32.const 1)))))) (i32.const 48)))
        (br_if $bad (i32.gt_u (local.get $c) (i32.const 9)))
        ;; a leading zero only as the whole key
        (br_if $bad (i32.and (i64.eqz (local.get $n)) (i32.and (i32.eqz (local.get $c)) (i32.and (i32.eqz (local.get $i)) (i32.gt_u (local.get $len) (i32.const 1))))))
        (local.set $n (i64.add (i64.mul (local.get $n) (i64.const 10)) (i64.extend_i32_u (local.get $c))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $l)))
    (i32.const -1))`

// NaN-box bits of the SSO string 'length' — computed once; see the STRING
// arm in __dyn_get_t_h and __length's property-fallback arm (module/core.js).
// ssoEncode('length') never returns null (6 ASCII).
export const LENGTH_SSO_I64 = (() => { const e = ssoEncode('length'); return i64Hex((BigInt(encodePtrHi(4, e.aux) >>> 0) << 32n) | BigInt(e.offset)) })()
const SIZE_SSO_I64 = (() => { const e = ssoEncode('size'); return i64Hex((BigInt(encodePtrHi(4, e.aux) >>> 0) << 32n) | BigInt(e.offset)) })()
const STATIC_BASE_SSO_I64 = (() => { const e = ssoEncode(STATIC_BASE); return i64Hex((BigInt(encodePtrHi(4, e.aux) >>> 0) << 32n) | BigInt(e.offset)) })()
const builtinPropDeps = () => [
  ...(ctx.linkDemand.map || ctx.linkDemand.set ? ['__len'] : []),
  ...(ctx.core.stdlib.__closure_length ? ['__closure_length'] : []),
]

// Shared physical layout constants for collection helpers and diagnostics.
// A Number that names an array element: an integer in [0, 2^32 - 2]. The store
// takes its index saturated at 2^31 - 1, past every length an array reaches, so
// one past 2^29 - 1024 throws the grow's RangeError (README: `32-bit element indices`).
const arrayIndexWat = (k) => `(i32.and (f64.eq (f64.trunc ${k}) ${k})
          (i32.and (f64.ge ${k} (f64.const 0)) (f64.le ${k} (f64.const 4294967294))))`
const SET_ENTRY = 16  // hash + key
export const MAP_ENTRY = 24  // hash + key + value
const INIT_CAP = 8    // user-program default (must be power of 2)
const collectionInitCap = () => {
  const cap = ctx.transform.optimize?.collectionInitCap | 0
  return cap >= 2 && (cap & (cap - 1)) === 0 ? cap : INIT_CAP
}

// __dyn_props global-table membership filter (see __dyn_props_filter's declGlobal
// comment). offExpr is an i32 WAT expr for the offset key. Mix folds the offset's
// mid bits (allocations are 8-byte aligned, so raw low bits are useless) down to
// a 6-bit bucket in a 64-bit bitset — never-false-negative, no false-negative risk
// from collisions (a collision just makes the filter's "maybe present" wider).
const dynPropsFilterBitIR = (offExpr) =>
  `(i64.shl (i64.const 1) (i64.extend_i32_u (i32.and (i32.xor (i32.shr_u ${offExpr} (i32.const 3)) (i32.shr_u ${offExpr} (i32.const 9))) (i32.const 63))))`
// Set the filter bit for an offset key that was just inserted into the global table.
export const dynPropsFilterSetIR = (offExpr) =>
  `(global.set $__dyn_props_filter (i64.or (global.get $__dyn_props_filter) ${dynPropsFilterBitIR(offExpr)}))`
// True (i32) when the filter bit is clear — i.e. offExpr is PROVEN never inserted,
// safe to skip the __ihash_get_local probe entirely. False (bit set) means "maybe
// present, maybe a collision" — falls through to the real probe.
const dynPropsFilterMissIR = (offExpr) =>
  `(i64.eqz (i64.and (global.get $__dyn_props_filter) ${dynPropsFilterBitIR(offExpr)}))`

import { hasDurableReset, heapResetWat, durableFwdLogIR, durableLenLogIR, durableArrSnapIR, durableArrSnapNode, durableObjSnapIR, durableTblSnapIR, durableMaskSnapIR } from './collection/durable.js'
// Re-exported from their new home (module/collection/durable.js — the
// durable-heap logging primitives, pure-moved out of this file) so
// module/core.js's/module/json.js's `heapResetWat` imports, module/core.js's
// `durableLenLogIR`/`durableArrSnapIR` imports, and module/array.js's
// `durableFwdLogIR`/`durableArrSnapIR`/`durableArrSnapNode` imports stay
// untouched.
export { heapResetWat, durableFwdLogIR, durableLenLogIR, durableArrSnapIR, durableArrSnapNode }


// Reserve unsigned hash words 0 (empty) and 1 (tombstone). Negative i32
// hashes are ordinary keys; comparing them as signed would create sentinels.
const clampHash = (h) => ((h >>> 0) <= 1 ? (h + 2) | 0 : h)

// SSO mix: 7 ops over the packed NaN-box lo/hi (see __str_hash's SSO branch,
// module/collection.js below, for the WAT twin — both MUST compute the same value).
// lo = offset (payload bits 0-31), hi = aux masked to bits 0-12 (length + char 4-5
// tail — SSO_BIT itself is excluded by the mask, so hi only carries discriminating
// content). Replaces the old 6-iteration per-char FNV loop with a fixed-cost mix.
const ssoMix = (lo, hi) => {
  let h = Math.imul(hi ^ 0x9E3779B9, 0x85EBCA6B)
  h = Math.imul(lo ^ h, 0xC2B2AE35)
  h = (h ^ (h >>> 15)) | 0
  return clampHash(h) >>> 0
}

// Literal and runtime hashes share the UTF-16 unit contract. Short ASCII
// literals use the packed-string mix; every heap string uses unit FNV-1a.
export function strHashLiteral(str) {
  const sso = ssoEncode(str)
  if (sso) return ssoMix(sso.offset | 0, sso.aux & 0x1FFF)
  return stringHash(str) | 0
}

const HASH_BUF = new ArrayBuffer(8)
const HASH_F64 = new Float64Array(HASH_BUF)
const HASH_U32 = new Uint32Array(HASH_BUF)

export function numHashLiteral(n) {
  if (Object.is(n, 0) || Object.is(n, -0)) return 2
  HASH_F64[0] = n
  let h = HASH_U32[0] ^ HASH_U32[1]
  h = Math.imul(h ^ (h >>> 16), 0x85EBCA6B)
  return clampHash(h ^ (h >>> 13))
}

function numConstLiteral(expr) {
  if (typeof expr === 'number' && Number.isFinite(expr)) return expr
  if (Array.isArray(expr) && expr[0] == null && typeof expr[1] === 'number' && Number.isFinite(expr[1])) return expr[1]
  return null
}

// Compile-time probe hash for a literal collection/property key, else null.
const litKeyHash = (key) => {
  const num = numConstLiteral(key)
  if (num != null) return numHashLiteral(num)
  if (isLiteralStr(key)) return strHashLiteral(key[1])
  return null
}

// A number key's probe hash inline: $__map_hash's arms for a Number (a NaN
// hashes 3, a zero 2, any other its mix of the bits), no call and no tag test.
const NUM_HASH = Symbol('number')
const numKeyHashIR = (k) => {
  const bits = ['local.get', `$${k}`], f = ['f64.reinterpret_i64', bits], h = tempI32('nkh'), hv = ['local.get', `$${h}`]
  return ['if', ['result', 'i32'], ['f64.ne', f, f], ['then', ['i32.const', 3]],
    ['else', ['if', ['result', 'i32'], ['f64.eq', f, ['f64.const', 0]], ['then', ['i32.const', 2]],
      ['else', ['block', ['result', 'i32'],
        ['local.set', `$${h}`, ['i32.wrap_i64', ['i64.xor', bits, ['i64.shr_u', bits, ['i64.const', 32]]]]],
        ['local.set', `$${h}`, ['i32.mul', ['i32.xor', hv, ['i32.shr_u', hv, ['i32.const', 16]]], ['i32.const', 0x85EBCA6B | 0]]],
        ['local.set', `$${h}`, ['i32.xor', hv, ['i32.shr_u', hv, ['i32.const', 13]]]],
        ['select', ['i32.add', hv, ['i32.const', 2]], hv, ['i32.le_u', hv, ['i32.const', 1]]]]]]]]
}
const keyHashIR = (h, k) => typeof h === 'number' ? ['i32.const', h] : h === NUM_HASH ? numKeyHashIR(k) : typeof h === 'object' ? h.ir : ['call', `$${h}`, ['local.get', `$${k}`]]
// A walked entry's key (a binding of `__coll_key`, emit/dispatch.js emitDecl)
// probes with the hash its entry stores, read by the cursor's step, where the
// key's hash is its value's alone (a string's content, a number's bits): no
// compaction since the step has changed it. Set as the module loads (cursorOf).
let cursorKeyHash = () => null
// A proven string uses the same content hash without generic key dispatch; a proven Number its bits' mix.
// The size tier probes with the hash the probe computes, one probe function a kind.
const probeKeyHash = key => {
  noteProbeKeyOf(key)
  if (ctx.transform.optimize?.leanRuntime) return null
  const lit = litKeyHash(key)
  if (lit != null) return lit
  const walked = cursorKeyHash(key)
  if (walked != null) return walked
  const vt = valTypeOf(key)
  if ((vt !== VAL.STRING && vt !== VAL.NUMBER) || ctx.summary?.at(ctx.func.current).mayBeNullishExpr(key) !== false) return null
  return vt === VAL.STRING ? '__str_hash' : NUM_HASH
}
const collectionProbe = (name, fmt) => (recv, key, ...ignored) => {
  const h = probeKeyHash(key)
  if (h == null) return call(name, 'II', fmt)(recv, key, ...ignored)
  if (typeof h === 'number') return call(name + '_h', 'IIi', fmt)(recv, key, [null, h], ...ignored)
  inc(name + '_h')
  if (typeof h === 'string') inc(h)
  const r = asI64(storedValue(recv)), k = asI64(storedValue(key)), local = tempI64('probeKey')
  const args = [r, ['local.tee', `$${local}`, k], keyHashIR(h, local)]
  const c = ignored.length ? callWithArgs(name + '_h', [...args, ...ignored.map(node => emit(node))], {
    params: [{ type: 'i64' }, { type: 'i64' }, { type: 'i32' }], results: [fmt],
  }) : ['call', `$${name}_h`, ...args]
  return typed([fmt === 'i64' ? 'f64.reinterpret_i64' : 'f64.convert_i32_s', c], 'f64')
}

const tableProbe = (base, vt, ret, insert = false) => (recv, key, ...rest) => {
  if (key == null || rest.length !== (base === '__map_set' ? 1 : 0) || !provenTable(recv, vt)) return null
  if (!ctx.transform.optimize?.leanRuntime && (litKeyHash(key) != null || cursorKeyHash(key) != null)) return null
  // an insertion's value is its receiver: a name reads again, any other expression keeps the general call
  const void_ = ctx.func._expect === 'void'
  if (insert && !void_ && typeof recv !== 'string') return null
  if (insert) noteKeys(key); else noteProbeKeyOf(key)
  const r = emit(recv)
  const off = r.type === 'i32' ? r : typed(['i32.wrap_i64', ['i64.reinterpret_f64', asF64(r)]], 'i32')
  const name = `${base}_o${keyForm(key)}`
  // (the size tier may collapse it into the general key's form, stdlib-pull.js collapseTwins)
  inc(name)
  if (ctx.transform.optimize?.leanRuntime) inc(base + '_o')
  // (a value left out is undefined)
  const c = ['call', `$${name}`, off, asI64(storedValue(key)), ...rest.map(v => asI64(storedValue(v === undefined ? [, undefined] : v)))]
  if (ret === 'i64') return typed(['f64.reinterpret_i64', c], 'f64')
  if (ret === 'i32') return typed(['f64.convert_i32_s', c], 'f64')
  return typed(['block', ['result', 'f64'], c, void_ ? ['f64.const', 0] : asF64(emit(recv))], 'f64')
}

// Key-equality expressions for probe templates — run only after a hash hit
// (the probe skeleton compares hashes; these decide the hit). The inline
// `storedKey == queryKey` bit-eq decides the overwhelmingly-common identity case
// — interned/SSO literals and the same heap pointer are bit-equal — WITHOUT the
// __key_eq / __same_value_zero call frame. Sound for both: bit-equality implies
// string-equality and SameValueZero (the only cross-bit-pattern equals — +0/-0,
// distinct NaN payloads — fall through to the full compare, never the reverse).
const keyEq = (fullEq) =>
  `(if (result i32)
        (i64.eq (i64.load offset=8 (local.get $slot)) (local.get $key))
        (then (i32.const 1))
        (else ${fullEq}))`

import { collectionLaneBytes, genRehash, genUpsert, genLookup, genDelete, genUpsertGrow, genEphemeralSlotUpsert, genEphemeralFixedSlot, genLookupStrict, genUpsertStrictPrehashed, notesKeys } from './collection/upsert.js'
import { genOrdUpsert, genOrdLookup, genOrdDelete, genOrdGrow, genOrdRebuild, genOrdCopy, genOrdLive, genOrdIndex, genCollStep, genOrdFind, genOrdPutAt, genSlotHeal, genOrdCap, ordInitCap, ordStride, ordStrideWat, ordBytesWat, genHashBits, genHashStr, genEqBits, genEqStr, genOrdProbe, genOrdProbeForm, genOrdInsert, genOrdFull } from './collection/ordered.js'
import { includeCopyKeys } from './object.js'
import registerRecords, { isRecordWat, orRecordWat } from './collection/record.js'
import registerLinked from './collection/linked.js'
import registerIdentity, { arrayKeysOn, noteKeys, noteProbeKeyOf, keyArmsOn, pinKeyWat } from './collection/identity.js'
import { setLinkDemand as noteDemand } from '../src/ctx.js'
import { recordsOn } from '../src/compile/array-records.js'
import { bareOn, bareDeps, bareWat, headedWat, neverBareWat } from './core/bare.js'
import { classHasMember, classMemberIn, methodHolders } from '../src/compile/emit/class-dispatch.js'
import { alwaysInherits, inherits, kindOf } from '../src/compile/emit/method-presence.js'
export { collectionLaneBytes }


export default (ctx) => {
  // Fixed for this one compilation while stdlib templates materialize. The
  // self-compile artifact sets 0; ordinary compilations retain the 4-byte lane.
  const lane = collectionLaneBytes()
  const initCap = ordInitCap(collectionInitCap())
  // a Set's and a Map's table block: bytes per bucket (collection/ordered.js ordStride)
  const SET_BLOCK = ordStride(SET_ENTRY), MAP_BLOCK = ordStride(MAP_ENTRY)
  // Size tier: `__str_hash` links its plain walk and the probes call it
  // instead of inlining its fast arms (module/collection/upsert.js).
  const lean = !!ctx.transform.optimize?.leanRuntime
  // Both shared comparators already decide bit identity. Size mode calls that
  // entry once; speed mode keeps its inline identity shortcut before the call.
  const propEq = '(call $__key_eq (i64.load offset=8 (local.get $slot)) (local.get $key))'
  const valueEq = '(call $__same_value_zero (i64.load offset=8 (local.get $slot)) (local.get $key))'
  const propEqG = lean ? propEq : keyEq(propEq)
  const sameValueZeroEqG = lean ? valueEq : keyEq(valueEq)
  // An insertion into a Set or Map pins an array key where arrays keep identities (collection/identity.js).
  const pinKey = () => pinKeyWat('(local.get $key)')
  const pinDeps = () => arrayKeysOn() ? ['__arr_pin'] : []
  // The inline-cache handoff globals (buildObjectSchemaArm → optimize/devirt.js).
  if (!lean) { declGlobal('__ic_found_hi', 'i64'); declGlobal('__ic_found_slot', 'i32') }
  registerRecords()
  if (ctx.transform.open) registerLinked(strHashLiteral(LINK), MAP_ENTRY)
  registerIdentity()
  // Feature-gated deps: EXTERNAL-dependent symbols are only pulled when linkDemand.external.
  // Evaluated lazily at resolveIncludes() time — after emission has finalized ctx.linkDemand.
  const ifExt = (name) => () => ctx.linkDemand.external ? [name] : []
  // Whether durableFwdLogIR emits a real call (vs '' — see its own comment): only when
  // __heap_reset exists (owned-memory builds; shared memory never declares it — core.js).
  // Gates the deps() edges below the SAME way, so a shared-memory build (where core.js
  // never registers __durable_fwd_log/__durable_fwd_heal) never requests a name nothing
  // delivers.
  const needsDurableFwdLog = hasDurableReset
  // A Set's or a Map's table, saved whole for the reset at its round's first write (collection/ordered.js)
  const tblSnapDeps = () => needsDurableFwdLog() ? ['__durable_tbl_snap'] : []
  // the note of a key a table takes as a new entry (collection/upsert.js noteKey)
  const noteDeps = () => notesKeys() ? ['__ink_note'] : []
  // the holder's stub a growth retargets, whose words the relocation log keeps (collection/ordered.js genOrdUpsert)
  const holderDeps = () => needsDurableFwdLog() && !lean ? ['__durable_fwd_log'] : []
  // A Set's or Map's insertion: the key's hash and equality, the one-hop
  // forward, the cold rebuild, the host's store for an external receiver, and
  // the durable logs of a growth (its stub, the holder's stub) and of an entry.
  // The size tier's probes, insertion and growth, written once (collection/ordered.js genOrdProbe).
  const probeDeps = (k = '') => lean ? [k === 'b' ? '__ord_probe_b' : k === 's' ? '__ord_probe_s' : '__ord_probe'] : []
  const insertDeps = () => lean ? ['__ord_insert', '__ord_full'] : []
  const ordUpsertDeps = () => [...probeDeps(), ...insertDeps(), '__map_hash', ...pinDeps(), '__same_value_zero', '__ptr_offset_fwd', '__ord_grow',
    ...(ctx.linkDemand.external ? ['__ext_set'] : []), ...holderDeps(), ...tblSnapDeps()]
  // A delete tombstones its entry where it stands.
  const ordDeleteDeps = () => [...probeDeps(), '__map_hash', '__same_value_zero', '__ptr_offset_fwd', ...tblSnapDeps()]
  // A program that builds an object literal with an accessor resolves a
  // computed key through a layout's view as well (__view_find below).
  const viewDeps = (...names) => viewsOn() ? ['__view_find', ...names] : []
  // Whether the schema id `sid` (a WAT i32 expression) is an Error class's.
  const errorSidTest = (sid) => [...ctx.schema.errorSidEntries().keys()]
    .map(id => `(i32.eq ${sid} (i32.const ${id}))`).reduce((a, b) => `(i32.or ${a} ${b})`, '(i32.const 0)')
  const dynGetDeps = () => [...bareDeps(), ...(ctx.schema.regexSids.size ? ['__regex_prop'] : []), ...(recordsOn() ? ['__rec_get'] : []), '__arr_value', ...viewDeps('__view_get'), ...builtinPropDeps(), '__is_str_key', '__schema_slot_h', '__schema_value', '__ihash_get_local', '__key_eq', '__is_nullish', '__hash_get_local_h', '__hash_get_local_hm', '__str_arr_idx', '__str_length', '__ptr_aux', ...(ctx.linkDemand.typedProperties ? ['__typed_str_idx', '__typed_prop_get', '__len', ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx'] : [])]
  const dynSetDeps = () => [...bareDeps(), ...(ctx.schema.regexSids.size ? ['__regex_prop', '__throw_regex_readonly'] : []), '__dyn_set_own', '__is_nullish', '__key_eq', '__is_str_key', '__to_key', '__arr_set_idx_ptr', '__arr_set_length', '__str_arr_idx', ...(ctx.linkDemand.typedProperties ? ['__typed_key_idx', '__typed_set_idx_tagged'] : [])]
  deps({
    __schema_value: () => bitSlots().length ? ['__schema_bits', '__box_bigint'] : [],
    __schema_bits: [],
    __schema_slot: ['__key_eq', '__str_hash'],
    __schema_slot_h: ['__key_eq'],
    __view_find: () => ['__key_eq', ...bareDeps()],
    __own_lacks: () => ['__ptr_type', '__is_str_key', '__to_key', '__keys_have', ...(hidesAccessors() ? ['__view_find'] : []), ...(ctx.transform.open ? ['__link'] : [])],
    __keys_have: ['__key_eq'],
    __view_get: ['__view_find'],
    __view_set: () => ['__view_find', throwCodeName(ctx, ERR.GETTER_ONLY)],
    __view_del: () => ['__view_find', ...bareDeps(), ...(hasDurableReset() ? ['__durable_obj_snap', '__durable_words_snap'] : [])],
    __view_has: [],
    __view_data: ['__view_copy'],
    __view_copy: () => [...bareDeps(), '__hash_get_local_hm', '__hash_new', '__hash_set_local', '__ptr_type', '__ptr_offset', '__own_order', '__prop_order', '__obj_props', '__dyn_get_t_hm', '__dyn_get_t_h', '__str_hash'],
    __same_value_zero: () => ['__str_eq', ...(arrayKeysOn() ? ['__same_ref'] : [])],
    __map_hash: () => ['__hash', '__str_hash', ...(arrayKeysOn() ? ['__arr_ident_word', '__ptr_offset'] : [])],
    // '__durable_fwd_log' on __set_add/__map_set/__hash_set/__hash_set_local: an
    // EXPLICIT edge, not left to the auto-dep scan — genUpsert/genUpsertGrow's
    // `forward` branch always contains a durableFwdLogIR() call, but self-compile's
    // realize/regex-scan auto-deps path silently drops a helper reachable only that
    // way (the "Unknown func $__clamp_idx" shape documented in
    // test/self-compile-includes.js) — that test would fail (and the kernel would trap)
    // without these edges.
    __set_add: () => ordUpsertDeps(),
    __set_has: () => [...probeDeps(), ...(ctx.linkDemand.external ? ['__map_hash', '__same_value_zero', '__ptr_offset', '__ptr_offset_fwd', '__ext_has'] : ['__map_hash', '__same_value_zero', '__ptr_offset', '__ptr_offset_fwd'])],
    __set_delete: () => ordDeleteDeps(),
    __sclone: ['__sclone_rec', '__mkptr', '__alloc_hdr_n'],
    __sclone_rec: () => ['__ptr_type', '__ptr_offset', '__ptr_offset_fwd', '__ptr_aux', '__is_nullish', '__len', '__alloc', '__alloc_hdr_n', '__mkptr', '__map_get', '__map_set', '__set_add', '__coll_order', '__arr_fill', '__obj_clone', '__hash_new', '__is_symbol', '__sclone_properties'],
    __sclone_properties: ['__copy_keys', '__sclone_rec', '__ptr_offset', '__ptr_type', '__len', '__dyn_has', '__dyn_get_any', '__str_arr_idx', '__hash_new_small', '__hash_set_local'],
    __map_set: () => ordUpsertDeps(),
    __map_get: () => [...probeDeps(), ...(ctx.linkDemand.external ? ['__ext_get', '__map_hash', '__same_value_zero', '__ptr_offset', '__ptr_offset_fwd'] : ['__map_hash', '__same_value_zero', '__ptr_offset', '__ptr_offset_fwd'])],
    __map_get_h: () => ctx.linkDemand.external ? ['__ext_get', '__same_value_zero', '__ptr_offset', '__ptr_offset_fwd'] : ['__same_value_zero', '__ptr_offset', '__ptr_offset_fwd'],
    __map_has: () => [...probeDeps(), ...(ctx.linkDemand.external ? ['__map_hash', '__same_value_zero', '__ptr_offset', '__ptr_offset_fwd', '__ext_has'] : ['__map_hash', '__same_value_zero', '__ptr_offset', '__ptr_offset_fwd'])],
    // Prehashed has-probes: caller folds the hash, so no __map_hash dependency.
    __map_has_h: () => ctx.linkDemand.external ? ['__same_value_zero', '__ptr_offset', '__ptr_offset_fwd', '__ext_has'] : ['__same_value_zero', '__ptr_offset', '__ptr_offset_fwd'],
    __set_has_h: () => ctx.linkDemand.external ? ['__same_value_zero', '__ptr_offset', '__ptr_offset_fwd', '__ext_has'] : ['__same_value_zero', '__ptr_offset', '__ptr_offset_fwd'],
    __map_delete: () => ordDeleteDeps(),
    __map_from: () => ['__ptr_type', '__ptr_offset', '__ptr_offset_fwd', '__len', ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx', '__map_set', '__map_add_entry', '__mkptr', '__alloc_hdr_n', '__ord_copy', '__table_check', '__ord_cap'],
    __map_add_entry: () => ['__ptr_type', '__ptr_aux', '__map_set', '__dyn_get_expr', '__throw_map_entry', ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx'],
    __throw_map_entry: ['__alloc_hdr', '__mkptr'],
    // own edge: __map_new's body calls $__alloc_hdr_n — auto-scan-only
    // reachability vanishes under self-compile (test/self-compile-includes.js)
    __map_new: ['__alloc_hdr_n'],
    __hash_set: () => [
      ...(ctx.linkDemand.external ? ['__str_hash', '__key_eq', '__ptr_type', '__ext_set', '__dyn_set'] : ['__str_hash', '__key_eq', '__ptr_type', '__dyn_set']),
      '__zomb_scan', '__coll_rehash', ...tblSnapDeps(), ...noteDeps(),
    ],
    __hash_get: () => ctx.linkDemand.external
      ? ['__str_hash', '__key_eq', '__ptr_type', '__ext_get']
      : ['__str_hash', '__key_eq', '__ptr_type'],
    __hash_has: () => ctx.linkDemand.external
      ? ['__str_hash', '__key_eq', '__ptr_type', '__ext_has']
      : ['__str_hash', '__key_eq', '__ptr_type'],
    __hash_new: ['__alloc_hdr_n'],
    __hash_new_small: ['__alloc_hdr_n', '__mkptr'],
    __hash_get_local: ['__str_hash', '__key_eq'],
    __hash_get_local_h: ['__key_eq'],
    __hash_set_local_h: () => ['__key_eq', '__zomb_scan', ...tblSnapDeps()],
    __hash_set_local: () => ['__str_hash', '__key_eq', '__alloc_hdr_n', '__mkptr', '__zomb_scan', '__coll_rehash', ...tblSnapDeps(), ...noteDeps()],
    __hash_set_value: ['__hash_set_local', '__to_key', '__is_nullish'],
    __map_slot: () => ordUpsertDeps(),
    __coll_step: ['__ptr_offset_fwd', '__coll_seek'],
    __ord_grow: ['__ord_rebuild', '__ord_live', '__ord_index', '__table_check', '__memgrow'],
    __map_find: () => ['__map_hash', ...pinDeps(), '__same_value_zero', '__ptr_offset_fwd', ...tblSnapDeps()],
    __set_find: () => ['__map_hash', ...pinDeps(), '__same_value_zero', '__ptr_offset_fwd', ...tblSnapDeps()],
    __map_put_at: () => ['__map_set', '__ptr_offset_fwd'],
    __slot_heal: ['__ptr_offset_fwd'],
    __set_put_at: () => ['__set_add', '__ptr_offset_fwd'],
    __ord_rebuild: ['__alloc_hdr_n', '__ord_live', '__ord_index'],
    __ord_copy: ['__ord_rebuild', '__alloc_hdr_n'],
    __set_from: ['__is_nullish', '__ptr_offset', '__ord_copy', '__alloc_hdr_n', '__mkptr', '__table_check', '__ord_cap'],
    __hash_slot: () => ['__str_hash', '__key_eq', '__alloc_hdr_n', '__ptr_type', '__ptr_offset', '__ptr_offset_fwd', '__zomb_scan', '__coll_rehash', ...(needsDurableFwdLog() ? ['__durable_fwd_log'] : []), ...tblSnapDeps(), ...noteDeps()],
    __hash_lookup_slot: ['__str_hash', '__key_eq', '__ptr_offset_fwd'],
    __hash_hide: ['__hash_lookup_slot'],
    __hash_hides: ['__hash_lookup_slot'],
    __hides_member: () => [...bareDeps(), '__ptr_type', '__ptr_offset', '__ptr_aux', '__ihash_get_local', '__hash_hides', '__is_str_key', '__to_key'],
    __hide_member: () => [...bareDeps(), ...(recordsOn() ? ['__rec_hash'] : []), '__ptr_type', '__ptr_offset', '__ptr_aux', '__ihash_get_local', '__hash_hide'],
    __hash_slot_eph: ['__str_hash', '__key_eq', '__alloc_hdr_n', '__ptr_offset_fwd'],
    __hash_slot_eph_fixed: ['__str_hash', '__key_eq'],
    __hash_reuse_eph: ['__ptr_type', '__ptr_offset_fwd', '__alloc_hdr_n', '__mkptr'],
    __ihash_get_local: ['__map_hash'],
    __ihash_set_local: () => ['__map_hash', '__alloc_hdr_n', '__mkptr', '__zomb_scan', '__coll_rehash', ...tblSnapDeps(), ...noteDeps()],
    __dyn_get_t: () => ['__dyn_get_t_h', '__str_hash', '__is_str_key', '__to_key', ...(ctx.core.stdlib['__str_idx'] ? ['__str_idx', '__str_arr_idx', '__str_length'] : [])],
    __dyn_get_t_h: () => !openObjects() ? dynGetDeps() : ctx.transform.open ? ['__linked_own', '__linked_value'] : ['__dyn_get_own', '__held_value'],
    __held_value: () => ctx.transform.open ? ['__linked_own', '__linked_value', '__str_hash'] : [],
    __dyn_get_own: () => dynGetDeps(),
    __dyn_get_own_m: () => dynGetDeps(),
    __dyn_get_t_hm: () => [...bareDeps(), ...viewDeps('__view_get'), ...(recordsOn() ? ['__rec_get'] : []), ...builtinPropDeps(), '__is_str_key', '__schema_slot_h', '__schema_value', '__ihash_get_local', '__key_eq', '__is_nullish', '__hash_get_local_hm', '__str_arr_idx', '__str_length', '__ptr_aux', ...(ctx.linkDemand.typedProperties ? ['__typed_str_idx', '__typed_prop_get', '__len', ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx'] : [])],
    __dyn_has: ['__dyn_get_t_hm', '__ptr_type', '__str_hash', '__is_str_key', '__to_key'],
    __dyn_has_chain: ['__dyn_has', '__dyn_get_t_h', '__ptr_type'],
    __dyn_get: ['__dyn_get_t', '__ptr_type'],
    __dyn_get_expr_t: ['__arr_value', '__dyn_get_t', '__hash_get_local', '__is_str_key', '__to_key', '__ptr_offset', '__ptr_offset_fwd'],
    __dyn_get_expr_t_h: () => ['__dyn_get_t_h', '__hash_get_local_h'],
    __dyn_get_expr: ['__dyn_get_expr_t', '__ptr_type'],
    __dyn_get_expr_h: ['__dyn_get_expr_t_h', '__ptr_type'],
    __dyn_get_any: ['__dyn_get_any_t', '__ptr_type'],
    __dyn_get_any_h: ['__dyn_get_any_t_h', '__ptr_type'],
    __dyn_get_any_t: () => ctx.linkDemand.external
      ? ['__arr_value', '__dyn_get_t', '__hash_get_local', '__ext_get', '__is_str_key', '__to_key', '__ptr_offset', '__ptr_offset_fwd']
      : ['__arr_value', '__dyn_get_t', '__hash_get_local', '__is_str_key', '__to_key', '__ptr_offset', '__ptr_offset_fwd'],
    __dyn_get_any_t_h: () => [
      '__dyn_get_t_h', '__hash_get_local_h', ...(ctx.linkDemand.external ? ['__ext_get'] : []),
    ],
    __dyn_get_expr_own_t_h: ['__dyn_get_own'],
    __dyn_get_any_own_t_h: () => ['__dyn_get_own', ...(ctx.linkDemand.external ? ['__ext_get'] : [])],
    __dyn_get_or: ['__dyn_get'],
    __dyn_set: () => ctx.transform.open && openObjects() ? ['__dyn_set_any', '__linked_set', '__to_key'] : openObjects() ? ['__dyn_set_any', '__dyn_get_own', '__ptr_type', '__str_hash', '__to_key', '__is_nullish'] : dynSetDeps(),
    __dyn_set_any: () => dynSetDeps(),
    __dyn_set_own: () => [...bareDeps(), ...(bitSlots().length ? ['__schema_bits'] : []), ...viewDeps('__view_set'), ...(hasDurableReset() && ctx.types.anyDelete ? ['__durable_words_snap'] : []), ...(recordsOn() ? ['__rec_slot', '__rec_put', '__rec_hash'] : []), ...(ctx.linkDemand.external ? ['__ext_set'] : []), ...(hasDurableReset() ? ['__durable_obj_snap'] : []), '__schema_slot', '__hash_new', '__hash_new_small', '__ihash_get_local', '__ihash_set_local', '__hash_set_local', '__ptr_offset', '__ptr_offset_fwd', '__is_nullish', '__key_eq', '__ptr_aux', '__obj_props'],
    __arr_set_num: ['__arr_set_idx_ptr', '__dyn_set_own', '__to_str'],
    __arr_set_num_word: ['__arr_set_num', '__word_value'],
    __obj_props: () => [...bareDeps(), '__ihash_get_local', '__is_nullish', '__ptr_type'],
    __dyn_move: ['__ihash_get_local', '__ihash_set_local', '__is_nullish'],
    __hash_del_local: () => ['__str_hash', '__key_eq', '__ptr_type', ...tblSnapDeps()],
    // a deleted slot is gone for the host too: it reads the mask through __obj_deleted
    __dyn_del: () => [...bareDeps(), ...viewDeps('__view_del'), ...(ctx.linkDemand.inheritedDeletes ? ['__own_lacks'] : []), ...(ctx.linkDemand.hiddenMembers ? ['__hides_member'] : []), ...(hasDurableReset() ? ['__durable_obj_snap', '__durable_words_snap'] : []), ...(recordsOn() ? ['__rec_del'] : []), ...(ctx.schema.regexSids.size ? ['__is_regexp'] : []), '__schema_slot', '__hash_del_local', '__ihash_get_local', '__is_nullish', '__is_str_key', '__to_key', '__str_arr_idx', '__str_u32_idx', '__len', '__str_length', '__ptr_aux', '__key_eq', '__obj_deleted', ...(ctx.linkDemand.external ? ['__ext_delete'] : [])],
    __str_arr_idx: ['__str_length'],
    __str_u32_idx: ['__str_length'],
    __typed_str_idx: ['__str_length'],
    __typed_key_idx: ['__typed_str_idx', '__key_eq', '__to_num', '__ftoa', '__str_length', '__char_at'],
    __coll_clear: () => ['__ptr_type', '__ptr_offset', '__ptr_offset_fwd', ...tblSnapDeps()],
  })

  inc('__ptr_offset', '__ptr_offset_fwd', '__cap')

  // Monotonic insertion counter packed into each entry's hash-word high 32 bits
  // (see seqStore). Restores JS insertion order at iteration without growing
  // entries or touching the lookup/delete hot paths. i32: wraps after 2^32 total
  // inserts — unreachable in practice; fresh per wasm instance.
  if (!ctx.scope.globals.has('__seq'))
    declGlobal('__seq', 'i32')

  // for-in enum cache (core.js __hash_keys_ro): cached boxed key array keyed by
  // (table off, live len). Declared here unconditionally — genDelete's HASH
  // invalidation hook bumps $__enumc_epoch in its static WAT text, so the
  // global must exist in any build that reaches __hash_del_local, for-in or not
  // (same pattern as __seq/__dyn_props above; watr treeshakes them when unused).
  if (!ctx.scope.globals.has('__enumc_off')) {
    declGlobal('__enumc_off', 'i32')
    declGlobal('__enumc_len', 'i32')
    declGlobal('__enumc_ep', 'i32')
    declGlobal('__enumc_arr', 'f64')
    declGlobal('__enumc_epoch', 'i32')
  }

  if (!ctx.scope.globals.has('__dyn_props'))
    declGlobal('__dyn_props', 'f64')
  // Never-false-negative membership filter over offsets ever inserted into the
  // global __dyn_props table: a 64-bit bitset, bit = mix(off) & 63 for every
  // offset key ever written there (see dynPropsFilterSetIR — all 3 insert
  // sites: __dyn_set's global-table fallback, __dyn_move's own rekey, and
  // array.js's headerPropsToGlobalIR). Probe sites (__dyn_move, __dyn_del's
  // global fallback) test the bit first and skip the __ihash_get_local probe
  // on a clear bit — sound because misses are never possible (bits are only
  // ever set, never cleared; a false positive just falls through to the real
  // probe). __dyn_props itself is never reset by __clear (see core.js), so
  // this filter doesn't need resetting either.
  if (!ctx.scope.globals.has('__dyn_props_filter'))
    declGlobal('__dyn_props_filter', 'i64')
  // 1-slot inline cache for the global __dyn_props lookup. Hot path for
  // metacircular workloads (watr WAT parser): ~96% of execution sits in
  // __dyn_get_t / __ihash_get_local. Caches last-seen (off → propsPtr) at
  // the top of __dyn_get_t; invalidated by __dyn_set when the same off's
  // propsPtr is replaced (rehash on grow). The empty cache holds 1, which no
  // key is: a memory offset is a multiple of 8, a closure's key is negative
  // (-1 - its table index, so -1 is the first function's).
  if (!ctx.scope.globals.has('__dyn_get_cache_off'))
    declGlobal('__dyn_get_cache_off', 'i32', DYN_CACHE_EMPTY)
  if (!ctx.scope.globals.has('__dyn_get_cache_props'))
    declGlobal('__dyn_get_cache_props', 'f64')
  // Schema name table for __dyn_get's OBJECT-schema fallback (polymorphic-receiver
  // `.prop` access). Same declaration as json.js — defined here too so collection
  // doesn't transitively require json. compile.js's schemaInit populates it when
  // schema list is non-empty AND (__stringify OR __dyn_get) is included.
  if (!ctx.scope.globals.has('__schema_tbl'))
    declGlobal('__schema_tbl', 'i32')
  // The key index (src/wat/assemble/start-fn.js): 0 when a build lays none out.
  if (!ctx.scope.globals.has('__schema_idx'))
    declGlobal('__schema_idx', 'i32')

  // __ext_* imports carry NaN-boxed pointers across the env boundary as i64
  // (not f64) to dodge V8's f64 NaN canonicalization at the wasm↔JS edge —
  // same hazard as env.print / env.setTimeout (see module/console.js header).
  // i32 returns (has/set) and arg shapes stay; only boxed-pointer carriers move.
  ctx.core.stdlib['__ext_get'] = '(import "env" "__ext_get" (func $__ext_get (param i64 i64) (result i64)))'
  ctx.core.stdlib['__ext_is_error'] = '(import "env" "__ext_is_error" (func $__ext_is_error (param i64 i32) (result i32)))'
  ctx.core.stdlib['__ext_has_iterator'] = '(import "env" "__ext_has_iterator" (func $__ext_has_iterator (param i64) (result i32)))'
  // a host iterable's view for an index loop (interop.js): for-of over a host value
  ctx.core.stdlib['__ext_iter'] = '(import "env" "__ext_iter" (func $__ext_iter (param i64) (param i32) (result i64)))'
  ctx.core.stdlib['__ext_delete'] = '(import "env" "__ext_delete" (func $__ext_delete (param i64 i64) (result i32)))'
  ctx.core.stdlib['__ext_has'] = '(import "env" "__ext_has" (func $__ext_has (param i64 i64) (result i32)))'
  // A current own enumerable descriptor, without invoking its getter.
  ctx.core.stdlib['__ext_copy_has'] = '(import "env" "__ext_copy_has" (func $__ext_copy_has (param i64 i64) (result i32)))'
  // Own keys/values/entries (0/1/2), or all own string/Symbol keys (3), as a jz array.
  ctx.core.stdlib['__ext_enum'] = '(import "env" "__ext_enum" (func $__ext_enum (param i64 i32) (result i64)))'
  ctx.core.stdlib['__ext_set'] = '(import "env" "__ext_set" (func $__ext_set (param i64 i64 i64) (result i32)))'
  ctx.core.stdlib['__ext_invoke'] = '(import "env" "__ext_invoke" (func $__ext_invoke (param i64 i64 i64) (result i64)))'
  // The same call whose result converts to the primitive a builtin's call is
  // typed as (kind-traits.js hostResultAs): 1 a Number, 2 a Boolean, 3 a string.
  ctx.core.stdlib['__ext_invoke_as'] = '(import "env" "__ext_invoke_as" (func $__ext_invoke_as (param i64 i64 i64 i32) (result i64)))'
  // The same call with up to four arguments inline (the count and the conversion
  // first, the rest undefined): no array of the module's.
  ctx.core.stdlib['__ext_invoke_inline'] = '(import "env" "__ext_invoke_inline" (func $__ext_invoke_inline (param i64 i64 i32 i32 i64 i64 i64 i64) (result i64)))'
  ctx.core.stdlib['__ext_method'] = '(import "env" "__ext_method" (func $__ext_method (param i64 i64) (result i64)))'
  // Hash function: simple f64 → i32 hash
  // Mix high mantissa bits into low buckets. XOR alone sends consecutive
  // integer-valued doubles to the same probe chain in power-of-two tables.
  // numHashLiteral above uses the same mix for prehashed numeric keys.
  ctx.core.stdlib['__hash'] = `(func $__hash (param $v i64) (result i32)
    (local $h i32)
    (local.set $h (i32.wrap_i64 (i64.xor
      (local.get $v)
      (i64.shr_u (local.get $v) (i64.const 32)))))
    (local.set $h (i32.mul (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 16))) (i32.const 0x85EBCA6B)))
    (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 13))))`
  inc('__hash')

  // A size-tier program links the arms of the key equality and hash its keys
  // reach (identity.js keyArmsOn): a string's content, a BigInt's payload,
  // where its keys may be such. Keys of Numbers and atoms alone take the
  // number arms: equal bits (an atom is its bits), equal numbers (0 and -0),
  // or two numeric NaNs; any NaN pattern (an atom's too) hashes as one, a zero
  // as either zero, any other number by its bits' mix.
  const keyArms = () => lean ? keyArmsOn() : null
  const numberKeysOnly = () => { const a = keyArms(); return a != null && !a.strings && !a.bigints && !a.refs }
  // the content-identity chain the keys reach (layout-kinds.js sameValueZeroIdentityChain, its two arms)
  const identityChain = () => {
    const a = keyArms()
    if (a == null || a.strings && a.bigints) return sameValueZeroIdentityChain(payloadEqWat())
    if (a.strings) return `(if (result i32)
              (i32.and
                (i32.and (f64.ne (local.get $fa) (local.get $fa)) (i32.eq (local.get $ta) (i32.const ${PTR.STRING})))
                (i32.and (f64.ne (local.get $fb) (local.get $fb)) (i32.eq (local.get $tb) (i32.const ${PTR.STRING}))))
              (then (call $__str_eq (local.get $a) (local.get $b)))
              (else (i32.const 0)))`
    if (a.bigints) return `(if (result i32)
              (i32.and (i32.eq (local.get $ta) (i32.const ${PTR.BIGINT})) (i32.eq (local.get $tb) (i32.const ${PTR.BIGINT})))
              (then (${payloadEqWat()} (i64.load (call $__ptr_offset (local.get $a))) (i64.load (call $__ptr_offset (local.get $b)))))
              (else (i32.const 0)))`
    return '(i32.const 0)'
  }
  ctx.core.stdlib['__same_value_zero'] = () => numberKeysOnly() ? `(func $__same_value_zero (param $a i64) (param $b i64) (result i32)
    (local $fa f64) (local $fb f64)
    (local.set $fa (f64.reinterpret_i64 (local.get $a)))
    (local.set $fb (f64.reinterpret_i64 (local.get $b)))
    (i32.or (i32.or (i64.eq (local.get $a) (local.get $b)) (f64.eq (local.get $fa) (local.get $fb)))
      (i32.and ${print(numberNanIR(['local.get', '$fa']))} ${print(numberNanIR(['local.get', '$fb']))})))` : `(func $__same_value_zero (param $a i64) (param $b i64) (result i32)
    (local $fa f64) (local $fb f64) (local $ta i32) (local $tb i32)
    (if (i64.eq (local.get $a) (local.get $b)) (then (return (i32.const 1))))
    (local.set $fa (f64.reinterpret_i64 (local.get $a)))
    (local.set $fb (f64.reinterpret_i64 (local.get $b)))
    ;; Either non-NaN operand excludes boxed identity, even on a hash collision.
    (if (i32.or (f64.eq (local.get $fa) (local.get $fa)) (f64.eq (local.get $fb) (local.get $fb)))
      (then (return (f64.eq (local.get $fa) (local.get $fb)))))
    (if ${print(numberNanIR(['local.get', '$fa']))}
      (then (return ${print(numberNanIR(['local.get', '$fb']))})))
    (if ${print(numberNanIR(['local.get', '$fb']))} (then (return (i32.const 0))))
    ;; Both remaining NaNs are real boxes. Numeric NaN payload bits cannot
    ;; select a string/BigInt dereference or alias a reserved atom/Symbol.
    (local.set $ta (i32.wrap_i64 (i64.and (i64.shr_u (local.get $a) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (local.set $tb (i32.wrap_i64 (i64.and (i64.shr_u (local.get $b) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    ${arrayKeysOn() ? `;; an array a Set or Map holds through a reference taken before it moved
    ;; and one after (core.js __same_ref; collection/identity.js)
    (if (i32.and (i32.shr_u (i32.const ${FORWARDING_MASK}) (local.get $ta)) (i32.eq (local.get $ta) (local.get $tb)))
      (then (return (call $__same_ref (local.get $a) (local.get $b)))))` : ''}
    ${identityChain()})`

  ctx.core.stdlib['__map_hash'] = () => numberKeysOnly() ? `(func $__map_hash (param $v i64) (result i32)
    (local $f f64) (local $h i32)
    (local.set $f (f64.reinterpret_i64 (local.get $v)))
    (if (f64.ne (local.get $f) (local.get $f)) (then (return (i32.const 3))))
    (if (f64.eq (local.get $f) (f64.const 0)) (then (return (i32.const 2))))
    (local.set $h (i32.wrap_i64 (i64.xor (local.get $v) (i64.shr_u (local.get $v) (i64.const 32)))))
    (local.set $h (i32.mul (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 16))) (i32.const 0x85EBCA6B)))
    (local.set $h (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 13))))
    (select (i32.add (local.get $h) (i32.const 2)) (local.get $h) (i32.le_u (local.get $h) (i32.const 1))))` : `(func $__map_hash (param $v i64) (result i32)
    (local $f f64) (local $t i32) (local $h i32) (local $aux i32) (local $off i32)${arrayKeysOn() ? ' (local $w i64)' : ''}
    (local.set $f (f64.reinterpret_i64 (local.get $v)))
    ;; Numeric NaNs share one bucket; only genuine boxes may decode a tag.
    (if (f64.ne (local.get $f) (local.get $f))
      (then
        (if ${print(numberNanIR(['local.get', '$f']))} (then (return (i32.const 3))))
        (local.set $t (i32.wrap_i64 (i64.and (i64.shr_u (local.get $v) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
        ${keyArms()?.strings === false ? '' : mapHashStringArm(lean)}
        ${keyArms()?.bigints === false ? '' : wideBig() ? mapHashBigintArm('(call $__big_hash (i64.load (call $__ptr_offset (local.get $v))))') : mapHashBigintArm()}
        ${arrayKeysOn() ? `;; an array by its identity (collection/identity.js), its high word kept
        (if (i32.eq (local.get $t) (i32.const ${PTR.ARRAY}))
          (then
            (local.set $off (call $__ptr_offset (local.get $v)))
            ;; the word in place: a pinned array's identity word${recordsOn() ? ', a record named by its offset' : ''}; other words ask
            (local.set $w (if (result i64) (i32.lt_u (local.get $off) (i32.const 16)) (then (i64.const 0))
              (else (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))))
            (if (i32.ne (i32.wrap_i64 (i64.shr_u (local.get $w) (i64.const 32))) (i32.const -2))
              (then (local.set $w ${recordsOn() ? `(if (result i64) ${isRecordWat('(local.get $w)')}
                (then (i64.or (i64.const 0xFFFFFFFE00000000) (i64.and (local.get $w) (i64.const 0xFFFFFFFF))))
                (else (call $__arr_ident_word (local.get $off))))` : '(call $__arr_ident_word (local.get $off))'})))
            (local.set $v (i64.or (i64.and (local.get $v) (i64.const 0xFFFFFFFF00000000))
              (i64.extend_i32_u (select (i32.wrap_i64 (local.get $w)) (local.get $off) (i64.ne (local.get $w) (i64.const 0))))))))` : ''}
        (if (i32.eqz (local.get $t)) (then (return (i32.const 3)))))
      (else (if (f64.eq (local.get $f) (f64.const 0)) (then (return (i32.const 2))))))
    ;; $__hash's mix, inline: a number key (an id, an index) is the other
    ;; common key and pays no call.
    (local.set $h (i32.wrap_i64 (i64.xor (local.get $v) (i64.shr_u (local.get $v) (i64.const 32)))))
    (local.set $h (i32.mul (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 16))) (i32.const 0x85EBCA6B)))
    (local.set $h (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 13))))
    (if (result i32) (i32.le_u (local.get $h) (i32.const 1))
      (then (i32.add (local.get $h) (i32.const 2)))
      (else (local.get $h))))`

  // __map_new() → f64 — allocate empty Map (for JSON.parse, runtime creation)
  ctx.core.stdlib['__map_new'] = `(func $__map_new (result f64)
    (call $__mkptr (i32.const ${PTR.MAP}) (i32.const 0)
      (call $__alloc_hdr_n (i32.const 0) (i32.const ${initCap}) (i32.const ${MAP_BLOCK}))))`

  // The element node a seeding iterates, as the summary reads its kind: an
  // array's or a typed array's element, a string's character; anything else
  // (another collection, an iterator) is unknown here.
  const elementOf = (iter) => {
    let t
    try { t = tagOf(core(ctx.summary.at(ctx.func.current).kindOfExpr(iter))) } catch { return undefined }
    return t === KIND.ARRAY || t === KIND.TYPED || t === KIND.STRING ? ['[]', iter, [null, 0]] : undefined
  }
  // The summary proves the source an array that is present.
  const provenArray = (iter) => {
    let k
    try { k = ctx.summary.at(ctx.func.current).kindOfExpr(iter) } catch { return false }
    return tagOf(k) === KIND.ARRAY && !hasTag(k, KIND.NULLISH) && !hasTag(k, KIND.ABSENT)
  }
  // The table every seeded or copied Set and Map takes: the smallest that holds
  // its entries, at least an empty one's (collection/ordered.js genOrdCap).
  ctx.core.stdlib['__ord_cap'] = () => genOrdCap(initCap)
  // new Set(set): the source's table copied (collection/ordered.js __ord_copy),
  // sized as a seeding of its live entries would be; a missing source, empty.
  const capFor = (n) => `(call $__ord_cap ${n})`
  ctx.core.stdlib['__set_from'] = () => `(func $__set_from (param $src i64) (result f64)
    (local $off i32) (local $want i32)
    (if (call $__is_nullish (local.get $src))
      (then (return (call $__mkptr (i32.const ${PTR.SET}) (i32.const 0)
        (call $__alloc_hdr_n (i32.const 0) (i32.const ${initCap}) (i32.const ${SET_BLOCK}))))))
    (local.set $off (call $__ptr_offset (local.get $src)))
    (local.set $want ${capFor(`(i32.load (i32.sub (local.get $off) (i32.const 8)))`)})
    (call $__table_check (local.get $want))
    (call $__mkptr (i32.const ${PTR.SET}) (i32.const 0) (call $__ord_copy (local.get $off) (i32.const ${SET_ENTRY}) (local.get $want))))`

  // === Set ===

  ctx.core.emit['new.Set'] = (iterExpr, ...ignored) => withIgnoredArgs(iterExpr, ignored, iterExpr => {
    setLinkDemand('set')
    if (iterExpr == null) {
      const out = allocPtr({ type: PTR.SET, len: 0, cap: initCap, stride: SET_BLOCK, tag: 'set' })
      return typed(['block', ['result', 'f64'], out.init, out.ptr], 'f64')
    }
    // new Set(iterable): __iter_arr normalizes any iterable to an index-iterable
    // dense array (Set→keys, Map→[k,v] entries, Array/String/TypedArray pass
    // through), so a Set/Map/Array source all seed uniformly. __set_add does
    // SameValueZero dedup + −0 normalization. Only a nullish constructor
    // argument skips iteration; every other non-iterable throws.
    //
    // __set_add grows on demand, but pre-sizing the table to fit the source array
    // skips the rehash churn of building it up from initCap. Round 2*len + 1 up
    // to a power of two, with initCap as a floor rather than added reserve:
    // distinct entries ≤ len fit its usable entries (half its buckets, less one),
    // so it never grows while seeding. Floors at initCap for the empty/short case.
    // A Set copies a Set's table (a missing one makes an empty Set).
    // The size tier copies a present Set by its own walk and insertion
    // (`__coll_step`, the add its elements' form picks), not a copy of its own.
    if (lean && provenTable(iterExpr, VAL.SET)) {
      const add = `__set_add_o${keyForm(['()', '__coll_key', [',', iterExpr, [null, 0]]])}`
      inc(add, '__set_add_o', '__coll_step')
      const id = freshId(ctx), src = tempI64('nsf'), i = tempI32('nsi'), sq = tempI32('nsq'), e = tempI32('nse'), outL = temp('nso')
      const out = allocPtr({ type: PTR.SET, len: 0, cap: initCap, stride: SET_BLOCK, tag: 'set' })
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${src}`, asI64(storedValue(iterExpr))],
        out.init,
        ['local.set', `$${outL}`, out.ptr],
        ['block', `$nsd${id}`, ['loop', `$nsl${id}`,
          ['br_if', `$nsd${id}`, ['i32.eqz', ['local.tee', `$${e}`,
            ['call', '$__coll_step', ['local.get', `$${src}`], ['local.get', `$${i}`], ['local.get', `$${sq}`], ['i32.const', SET_ENTRY]]]]],
          ['local.set', `$${i}`, ['global.get', '$__coll_i']],
          ['local.set', `$${sq}`, ['i32.load', 'offset=4', ['local.get', `$${e}`]]],
          ['call', `$${add}`, ['i32.wrap_i64', ['i64.reinterpret_f64', ['local.get', `$${outL}`]]], ['i64.load', 'offset=8', ['local.get', `$${e}`]]],
          ['br', `$nsl${id}`]]],
        ['local.get', `$${outL}`]], 'f64')
    }
    if (valTypeOf(iterExpr) === VAL.SET) { inc('__set_from'); return typed(['call', '$__set_from', asI64(storedValue(iterExpr))], 'f64') }
    noteKeys(elementOf(iterExpr))
    const setL = temp('nss'), arrL = temp('nsa')
    const iL = tempI32('nsi'), lenL = tempI32('nsl'), capL = tempI32('nsc')
    // the table a source of this length takes, held to TABLE_MAX (a typed
    // array's length reaches 2^31)
    const capExpr = ['call', '$__ord_cap', ['local.get', `$${lenL}`]]
    const out = allocPtr({ type: PTR.SET, len: 0, cap: ['local.get', `$${capL}`], tag: 'set', stride: SET_BLOCK })
    // A source the summary proves a present array is read as the program's own
    // `a[i]` is, with none of the reader that takes every kind of iterable.
    const view = ctx.summary?.at(ctx.func.current)
    if (provenArray(iterExpr)) {
      view.alias(arrL, iterExpr)
      view.alias(iL, [null, 0])
      // (the fresh table takes each element by the probe its kind picks, tableProbe)
      // (the size tier grows from the initial table, with no sizing of its own)
      const add = `__set_add_o${keyForm(['[]', arrL, iL])}`
      inc(add)
      if (lean) inc('__set_add_o')
      else inc('__table_check', '__ord_cap')
      const table = lean ? allocPtr({ type: PTR.SET, len: 0, cap: initCap, stride: SET_BLOCK, tag: 'set' }) : out
      try {
        return typed(['block', ['result', 'f64'],
          ['local.set', `$${arrL}`, asF64(storedValue(iterExpr))],
          ['local.set', `$${lenL}`, asI32(emit(['.', arrL, 'length']))],
          ...(lean ? [] : [['local.set', `$${capL}`, capExpr], ['call', '$__table_check', ['local.get', `$${capL}`]]]),
          table.init,
          ['local.set', `$${setL}`, table.ptr],
          ...walk(iL, ['local.get', `$${lenL}`],
            [['call', `$${add}`, ['i32.wrap_i64', ['i64.reinterpret_f64', ['local.get', `$${setL}`]]], asI64(storedValue(['[]', arrL, iL]))]]),
          ['local.get', `$${setL}`]], 'f64')
      } finally { view.unalias(arrL); view.unalias(iL) }
    }
    const read = ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx'
    inc('__set_add', '__ptr_type', '__len', read, '__table_check', '__ord_cap')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${arrL}`, asF64(emit(callNode('__iter_arr_ctor', iterExpr)))],
      ['local.set', `$${lenL}`, ['i32.const', 0]],
      ['if', ['i32.or', ptrTypeEq(['local.get', `$${arrL}`], PTR.ARRAY), ptrTypeEq(['local.get', `$${arrL}`], PTR.TYPED)],
        ['then', ['local.set', `$${lenL}`,
          ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${arrL}`]]]]]],
      ['local.set', `$${capL}`, capExpr],
      ['call', '$__table_check', ['local.get', `$${capL}`]],
      out.init,
      ['local.set', `$${setL}`, out.ptr],
      ...walk(iL, ['local.get', `$${lenL}`], [
        ['local.set', `$${setL}`, ['f64.reinterpret_i64',
          ['call', '$__set_add',
            ['i64.reinterpret_f64', ['local.get', `$${setL}`]],
            ['i64.reinterpret_f64', ['call', '$' + read,
              ['i64.reinterpret_f64', ['local.get', `$${arrL}`]],
              ['local.get', `$${iL}`]]]]]]]),
      ['local.get', `$${setL}`]], 'f64')
  })

  const setAdd = call('__set_add', 'II', 'i64'), setAddO = tableProbe('__set_add', VAL.SET, null, true)
  ctx.core.emit['.add'] = Object.assign((set, key, ...rest) => setAddO(set, key, ...rest) ?? (noteKeys(key), setAdd(set, key, ...rest)), { argc: setAdd.argc })

  // `.has` / `.delete` exist on BOTH Set and Map, which differ only in entry
  // stride (16 vs 24). A receiver of unproven kind (e.g. a Map read off a nested
  // object field like `ctx.scope.globals`) must resolve MAP vs SET at runtime:
  // the Set probe carries a PTR.SET type guard that rejects a Map outright, so
  // routing a Map through `__set_has`/`__set_delete` makes every lookup/delete
  // silently report absent. Mirrors collViewDyn below; typed receivers skip it.
  // `h` (optional precomputed key hash) appends to the call → routes to the `_h` prehashed
  // probes, skipping __map_hash per access; omitted → the generic hashing probes.
  //
  // Result MUST be the canonical boxed boolean (boolBoxIR), not a raw f64.convert_i32_s
  // number: kind.js's methodValType only claims VAL.BOOL for `.has`/`.delete` when the
  // receiver is STATICALLY proven Map/Set (a genuinely-unproven receiver could carry a
  // user-defined `.has` property returning anything, so that guard is correct and
  // stays). This dynamic dispatch path is exactly the "receiver unproven" case, so
  // valTypeOf(this call) is null/unknown at every use site — and emit.js's strict `===`
  // (`(strictA===VAL.BOOL)!==(strictB===VAL.BOOL) && …`) treats an unknown-typed operand
  // as "already carries its true runtime representation verbatim", comparing its raw
  // bits directly against the OTHER side's boxed atom (e.g. `x.has(k) === true` bit-
  // compares against TRUE_NAN). A raw 0.0/1.0 number can never equal a NaN payload, so
  // every unproven `.has()/.delete() === true` silently read false regardless of the
  // real answer (self-compile's own `ctx.func.taggedLocals?.has(name) === true` hit
  // this exact gap — .work/archive/carrier-representation-design.md §33/§34). The FAST (real
  // Map/Set) branch below is the only one that produced the bare number; the call_indirect
  // branch (a genuine custom `.has` closure) already returns a properly boxed value via
  // the normal call-return convention.
  // A key is probed for in the form it is stored in (bridge.js storedValue),
  // or SameValueZero on bits would miss it.
  const collProbeDyn = (mapFn, setFn, h) => (collExpr, key, ...ignored) => {
    noteProbeKeyOf(key)
    inc(mapFn, setFn, '__ptr_type')
    const o = temp('cp'), k = tempI64('cpk')
    if (typeof h === 'string') inc(h)
    const extra = h == null ? [] : [keyHashIR(h, k)]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${o}`, asF64(emit(collExpr))],
      ['local.set', `$${k}`, asI64(storedValue(key))],
      ...ignored.map(node => ['drop', asF64(emit(node))]),
      boolBoxIR(typed(['if', ['result', 'i32'],
        ptrTypeEq(['local.get', `$${o}`], PTR.MAP),
        ['then', ['call', `$${mapFn}`, ['i64.reinterpret_f64', ['local.get', `$${o}`]], ['local.get', `$${k}`], ...extra]],
        ['else', ['call', `$${setFn}`, ['i64.reinterpret_f64', ['local.get', `$${o}`]], ['local.get', `$${k}`], ...extra]]], 'i32'))], 'f64')
  }
  // A known key hash also applies when the receiver needs Map/Set dispatch.
  ctx.core.emit['.has'] = (collExpr, key, ...ignored) => {
    const h = probeKeyHash(key)
    return h != null
      ? collProbeDyn('__map_has_h', '__set_has_h', h)(collExpr, key, ...ignored)
      : collProbeDyn('__map_has', '__set_has')(collExpr, key, ...ignored)
  }
  ctx.core.emit['.delete'] = collProbeDyn('__map_delete', '__set_delete')
  // Known-key probes retain the precomputed hash; calls share argument effects
  // and boxed-value conversion with every other intrinsic.
  const setHas = collectionProbe('__set_has', 'i32'), setHasO = tableProbe('__set_has', VAL.SET, 'i32')
  ctx.core.emit[`.${VAL.SET}:has`] = (set, key, ...rest) => setHasO(set, key, ...rest) ?? setHas(set, key, ...rest)
  const setDelete = call('__set_delete', 'II', 'i32'), setDeleteO = tableProbe('__set_delete', VAL.SET, 'i32')
  ctx.core.emit[`.${VAL.SET}:delete`] = Object.assign((set, key, ...rest) => setDeleteO(set, key, ...rest) ?? (noteProbeKeyOf(key), setDelete(set, key, ...rest)), { argc: setDelete.argc })

  // Map.prototype.clear / Set.prototype.clear — drop every entry. `.clear` only
  // exists on Map/Set in JS, so a single generic emitter is unambiguous; the
  // stdlib reads the ptr tag to pick the entry stride.
  ctx.core.emit['.clear'] = call('__coll_clear', 'I')

  // Zero the whole table (entries, buckets and the appended count) and reset
  // the length header. A Set's block is 12 bytes a bucket, a Map's 16
  // (collection/ordered.js ordStride): `(t == MAP) << 2` adds the difference.
  // Returns undefined; a non-collection arg is a guarded no-op.
  ctx.core.stdlib['__coll_clear'] = () => `(func $__coll_clear (param $coll i64) (result f64)
    (local $off i32) (local $cap i32) (local $t i32) (local $n i32)
    (local.set $t (call $__ptr_type (local.get $coll)))
    (if (i32.or (i32.eq (local.get $t) (i32.const ${PTR.SET})) (i32.eq (local.get $t) (i32.const ${PTR.MAP})))
      (then
        (local.set $off (call $__ptr_offset (local.get $coll)))
        (local.set $cap (i32.load (i32.sub (local.get $off) (i32.const 4))))
        (local.set $n ${ordBytesWat('(local.get $cap)', `(select (i32.const ${MAP_ENTRY}) (i32.const ${SET_ENTRY}) (i32.eq (local.get $t) (i32.const ${PTR.MAP})))`)})
        ${durableTblSnapIR('off', '(local.get $n)')}
        (memory.fill (local.get $off) (i32.const 0) (local.get $n))
        (i32.store (i32.sub (local.get $off) (i32.const 8)) (i32.const 0))))
    (f64.reinterpret_i64 (i64.const ${UNDEF_NAN})))`

  // `.size` on a PROVEN Set/Map: entry count at off-8.
  const sizeLen = (vt) => (expr) => typed(['f64.convert_i32_s',
    lenWord(ptrOffsetIR(asF64(emit(expr)), vt))], 'f64')
  registerGetter(`.${VAL.SET}:size`, sizeLen(VAL.SET))
  registerGetter(`.${VAL.MAP}:size`, sizeLen(VAL.MAP))
  // `.size` on an unproven receiver: in JS only Set/Map expose an entry count —
  // on everything else `size` is an ordinary own property (or undefined). The
  // old bare-__len form read the length HEADER of whatever arrived, silently
  // returning 0 for `{size: 4}` — which broke the self-compile kernel reading
  // `ctx.runtime.internTable.size` (the last L2 byte-parity divergence).
  // NaN-check guards real numbers whose bit pattern could false-match the tag
  // compare; the dyn dispatcher covers OBJECT schema slots, HASH keys,
  // sidecars, and primitives (→ undefined).
  registerGetter('.size', (expr) => {
    inc('__len', '__ptr_type', '__dyn_get_expr_t_h')
    const o = temp('szv')
    const t = tempI32('szt')
    const og = ['local.get', `$${o}`]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${o}`, asF64(emit(expr))],
      ['local.set', `$${t}`, ['call', '$__ptr_type', ['i64.reinterpret_f64', og]]],
      ['if', ['result', 'f64'],
        ['i32.and',
          ['f64.ne', og, og],
          ['i32.or',
            ['i32.eq', ['local.get', `$${t}`], ['i32.const', PTR.SET]],
            ['i32.eq', ['local.get', `$${t}`], ['i32.const', PTR.MAP]]]],
        ['then', ['f64.convert_i32_s', ['call', '$__len', ['i64.reinterpret_f64', og]]]],
        ['else', ['f64.reinterpret_i64', ['call', '$__dyn_get_expr_t_h',
          ['i64.reinterpret_f64', og], asI64(emit(['str', 'size'])), ['local.get', `$${t}`],
          ['i32.const', strHashLiteral('size')]]]]]], 'f64')
  })

  // Generated Set probe functions
  ctx.core.stdlib.__coll_rehash = genRehash
  ctx.core.stdlib['__set_add'] = () => genOrdUpsert('__set_add', SET_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.SET, false, ctx.linkDemand.external, { prologue: pinKey() })
  ctx.core.stdlib.__ord_grow = genOrdGrow
  // a statement's probe that may store, and the insertion a miss leaves (compile/emit/fuse-probes.js)
  if (!ctx.scope.globals.has('__find_b')) { declGlobal('__find_b', 'i32'); declGlobal('__find_h', 'i32') }
  ctx.core.stdlib['__map_find'] = () => genOrdFind('__map_find', MAP_ENTRY, '$__map_hash', sameValueZeroEqG, pinKey())
  ctx.core.stdlib['__set_find'] = () => genOrdFind('__set_find', SET_ENTRY, '$__map_hash', sameValueZeroEqG, pinKey())
  ctx.core.stdlib['__map_put_at'] = () => genOrdPutAt('__map_put_at', MAP_ENTRY, true, '__map_set')
  ctx.core.stdlib['__set_put_at'] = () => genOrdPutAt('__set_put_at', SET_ENTRY, false, '__set_add')
  ctx.core.stdlib.__slot_heal = genSlotHeal
  ctx.core.stdlib.__ord_rebuild = genOrdRebuild
  ctx.core.stdlib.__ord_live = genOrdLive
  ctx.core.stdlib.__ord_index = genOrdIndex
  ctx.core.stdlib.__ord_copy = genOrdCopy
  ctx.core.stdlib['__set_has'] = () => genOrdLookup('__set_has', SET_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.SET, false, ctx.linkDemand.external)
  ctx.core.stdlib['__set_has_h'] = () => genOrdLookup('__set_has_h', SET_ENTRY, null, sameValueZeroEqG, PTR.SET, false, ctx.linkDemand.external)
  ctx.core.stdlib['__set_delete'] = () => genOrdDelete('__set_delete', SET_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.SET)

  // === Map ===

  ctx.core.emit['new.Map'] = (iterExpr, ...ignored) => withIgnoredArgs(iterExpr, ignored, iterExpr => {
    setLinkDemand('map')
    if (iterExpr == null) {
      const out = allocPtr({ type: PTR.MAP, len: 0, cap: initCap, stride: MAP_BLOCK, tag: 'map' })
      return typed(['block', ['result', 'f64'], out.init, out.ptr], 'f64')
    }
    // Keep a Map copy on its direct table path. Other sources use the same
    // nullish-tolerant iterable check as Set before the entry reader runs.
    inc('__map_from')
    // a Map's source's keys were noted where it took them; an array's pairs hold their keys first
    const src = elementOf(iterExpr)
    if (valTypeOf(iterExpr) !== VAL.MAP) noteKeys(src === undefined ? undefined : elementOf(src))
    ctx.runtime.throws = true
    const vt = valTypeOf(iterExpr)
    if (vt === VAL.MAP || vt === VAL.ARRAY)
      return typed(['call', '$__map_from', asI64(storedValue(iterExpr))], 'f64')
    const source = temp('mapSource'), value = ['local.get', `$${source}`]
    const normalized = emit(['()', '__iter_arr_ctor', ['__raw_local', source]])
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${source}`, storedValue(iterExpr)],
      ['call', '$__map_from', ['i64.reinterpret_f64',
        ['if', ['result', 'f64'], ['i32.and', ['f64.ne', value, value], ptrTypeEq(value, PTR.MAP)],
          ['then', value], ['else', asF64(normalized)]]]]], 'f64')
  })

  const mapSet = call('__map_set', 'III', 'i64'), mapSetO = tableProbe('__map_set', VAL.MAP, null, true)
  ctx.core.emit['.set'] = Object.assign((map, key, ...rest) => mapSetO(map, key, ...rest) ?? (noteKeys(key), mapSet(map, key, ...rest)), { argc: mapSet.argc })
  // (the fused read-modify-write inserts the key too: its kind is noted first)
  ctx.core.emit[`.${VAL.MAP}:set`] = (map, key, value, ...ignored) =>
    (noteKeys(key), !ignored.length && value != null && trySlotUpdate(map, key, value, true)) ||
    ctx.core.emit['.set'](map, key, value, ...ignored)

  const emitMapGet = collectionProbe('__map_get', 'i64'), mapGetO = tableProbe('__map_get', VAL.MAP, 'i64')

  ctx.core.emit['.get'] = emitMapGet
  ctx.core.emit[`.${VAL.MAP}:get`] = (map, key, ...rest) => mapGetO(map, key, ...rest) ?? emitMapGet(map, key, ...rest)

  const mapHas = collectionProbe('__map_has', 'i32'), mapHasO = tableProbe('__map_has', VAL.MAP, 'i32')
  ctx.core.emit[`.${VAL.MAP}:has`] = (map, key, ...rest) => mapHasO(map, key, ...rest) ?? mapHas(map, key, ...rest)
  const mapDelete = call('__map_delete', 'II', 'i32'), mapDeleteO = tableProbe('__map_delete', VAL.MAP, 'i32')
  ctx.core.emit[`.${VAL.MAP}:delete`] = Object.assign((map, key, ...rest) => mapDeleteO(map, key, ...rest) ?? (noteProbeKeyOf(key), mapDelete(map, key, ...rest)), { argc: mapDelete.argc })

  // A for…of over a Set or a Map walks its table where it stands
  // (compile/plan/index-array-patterns.js cursorLoop, collection/ordered.js):
  // `__coll_start(src, id, E)` opens cursor `id` of the function and yields
  // the collection, `__coll_next(c, id, E)` takes the next live entry (0 past
  // the last), `__coll_key`/`__coll_val` read the entry taken. A cursor is its
  // locals: the next index, the insertion sequence of the entry taken last,
  // that entry's index, and its key and value as the step read them (JS makes
  // the entry's pair as it takes it). The table is found again at each step (a growth
  // forwards it, a compaction moves it); where the entry before the next index
  // is no longer the one taken (a rebuild dropped tombstones, a clear emptied
  // the table), the cursor seeks the first entry inserted after it, which the
  // entries' ascending sequences place.
  const cursorOf = (id) => {
    const at = cursorId(id), cursors = (ctx.func.collCursors ??= new Map())
    let c = cursors.get(at)
    if (!c) cursors.set(at, c = newCursor())
    return c
  }
  const cursorId = (n) => Array.isArray(n) && n[0] == null ? n[1] : n
  const entryBytes = (n) => cursorId(n) === 16 ? SET_ENTRY : MAP_ENTRY
  // The table the collection in `recv` (f64 IR) stands in, into `off`: a grown
  // table's stub hops once inline (collection/upsert.js liveTable), a longer
  // chain through the cold loop.
  const tableOf = (recv, off) => {
    const at = ['local.get', `$${off}`], stub = () => ['i32.eq', capWord(at), ['i32.const', -1]]
    const chase = ['local.set', `$${off}`, ['call', '$__ptr_offset_fwd', at]]
    return [
      ['local.set', `$${off}`, ['i32.wrap_i64', ['i64.reinterpret_f64', recv]]],
      ['if', stub(), ['then',
        ['local.set', `$${off}`, lenWord(at)],
        ['if', stub(), ['then', chase]]]]]
  }
  ctx.core.emit['__coll_start'] = (src, id) => {
    const c = cursorOf(id), t = temp('ccv')
    // a missing source throws, as __iter_arr's (below)
    const guard = () => {
      if (ctx.summary?.at(ctx.func.current).mayBeNullishExpr(src) === false) return []
      inc('__is_nullish')
      ctx.runtime.throws = true
      return [['if', ['call', '$__is_nullish', ['i64.reinterpret_f64', ['local.get', `$${t}`]]],
        ['then', ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', errorCodeLiteral(ERR.ITERATE_NULLISH)]]], ['throw', '$__jz_err', ['f64.const', errorCodeLiteral(ERR.ITERATE_NULLISH)]]]]]
    }
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${t}`, asF64(emit(src))],
      ...guard(),
      ['local.set', `$${c.i}`, ['i32.const', 0]],
      ['local.set', `$${c.s}`, ['i32.const', 0]],
      ['local.get', `$${t}`]], 'f64')
  }
  // The step: the next live entry of the collection `recv` (f64 IR) taken into
  // cursor `c` (1), or none past the last (0).
  const cursorStep = (c, recv, E) => {
    if (lean) return cursorCall(c, recv, E)
    inc('__ptr_offset_fwd', '__coll_seek')
    const g = n => ['local.get', `$${n}`], label = `$ccn${freshId(ctx)}`
    const entry = (i) => ['i32.add', g(c.off), ['i32.mul', i, ['i32.const', E]]]
    return typed(['block', label, ['result', 'i32'],
      ...tableOf(recv, c.off),
      ['local.set', `$${c.used}`, capWord(['i32.add', g(c.off),
        ['i32.mul', capWord(g(c.off)), ['i32.const', ordStride(E)]]])],
      ['if', ['i32.and', ['i32.ne', g(c.i), ['i32.const', 0]],
          ['i32.or', ['i32.gt_u', g(c.i), g(c.used)],
            ['i32.ne', ['i32.load', 'offset=4', entry(['i32.sub', g(c.i), ['i32.const', 1]])], g(c.s)]]],
        ['then', ['local.set', `$${c.i}`, ['call', '$__coll_seek', g(c.off), g(c.used), ['i32.const', E], g(c.s)]]]],
      ['loop', `${label}s`,
        ['if', ['i32.ge_u', g(c.i), g(c.used)], ['then', ['br', label, ['i32.const', 0]]]],
        ['local.set', `$${c.at}`, g(c.i)],
        ['local.set', `$${c.i}`, ['i32.add', g(c.i), ['i32.const', 1]]],
        ['br_if', `${label}s`, ['i64.eq', ['i64.load', 'offset=8', entry(g(c.at))], ['i64.const', TOMB_NAN]]]],
      ['local.set', `$${c.s}`, ['i32.load', 'offset=4', entry(g(c.at))]],
      // the entry's key and value as the step takes it, where JS makes its pair, and the key's stored hash
      ['local.set', `$${c.k}`, ['i64.load', 'offset=8', entry(g(c.at))]],
      ['local.set', `$${c.h}`, ['i32.load', entry(g(c.at))]],
      ...(E === MAP_ENTRY ? [['local.set', `$${c.v}`, ['i64.load', 'offset=16', entry(g(c.at))]]] : []),
      ['i32.const', 1]], 'i32')
  }
  // The step as a call (`__coll_step`, the same walk): a forEach's, whose
  // callback outweighs it, and every cursor's at the size tier.
  const cursorCall = (c, recv, E) => {
    inc('__coll_step')
    const g = n => ['local.get', `$${n}`]
    return typed(['if', ['result', 'i32'],
      ['local.tee', `$${c.at}`, ['call', '$__coll_step', ['i64.reinterpret_f64', recv], g(c.i), g(c.s), ['i32.const', E]]],
      ['then',
        ['local.set', `$${c.i}`, ['global.get', '$__coll_i']],
        ['local.set', `$${c.s}`, ['i32.load', 'offset=4', g(c.at)]],
        ['local.set', `$${c.k}`, ['i64.load', 'offset=8', g(c.at)]],
        ...(E === MAP_ENTRY ? [['local.set', `$${c.v}`, ['i64.load', 'offset=16', g(c.at)]]] : []),
        ['i32.const', 1]],
      ['else', ['i32.const', 0]]], 'i32')
  }
  if (!ctx.scope.globals.has('__coll_i')) declGlobal('__coll_i', 'i32')
  ctx.core.stdlib['__coll_step'] = () => genCollStep()
  // The key (8) or the value (16) of the entry cursor `c` took last, read by its step.
  const cursorField = (c, field) => typed(['f64.reinterpret_i64', ['local.get', `$${field === 8 ? c.k : c.v}`]], 'f64')
  const newCursor = () => ({ i: tempI32('cci'), s: tempI32('ccs'), at: tempI32('cca'), off: tempI32('cco'), used: tempI32('ccu'), k: tempI64('cck'), v: tempI64('ccv'), h: tempI32('cch') })
  cursorKeyHash = (key) => {
    const id = typeof key === 'string' ? ctx.func.cursorKeys?.get(key) : undefined
    if (id == null || isReassigned(ctx.func.body, key)) return null
    let t
    try { t = tagOf(core(ctx.summary.at(ctx.func.current).kindOfExpr(key))) } catch { return null }
    return t === KIND.STRING || t === KIND.NUMBER ? { ir: ['local.get', `$${cursorOf(id).h}`] } : null
  }
  ctx.core.emit['__coll_next'] = (coll, id, es) => cursorStep(cursorOf(id), asF64(emit(coll)), entryBytes(es))
  // (the collection a read names is the cursor's own binding: reading it has no effect)
  const cursorRead = (field) => (coll, id) => cursorField(cursorOf(id), field)
  ctx.core.emit['__coll_key'] = cursorRead(8)
  ctx.core.emit['__coll_val'] = cursorRead(16)
  // A statement's slot (compile/emit/fuse-probes.js): `__slot_open(m, k, id, E)`
  // finds the key once (its entry, or the empty bucket a miss ended at);
  // `__slot_new` is whether it missed, `__slot_val` the value it holds,
  // `__slot_put` a store: into the entry, or an insertion at that bucket.
  const slotOf = (id) => {
    const at = cursorId(id), slots = (ctx.func.collSlots ??= new Map())
    let s = slots.get(at)
    if (!s) slots.set(at, s = { recv: temp('cpm'), key: tempI64('cpk'), entry: tempI32('cpe'), b: tempI32('cpb'), h: tempI32('cph'), map: true })
    return s
  }
  ctx.core.emit['__slot_open'] = (m, k, id, es) => {
    const s = slotOf(id), base = entryBytes(es) === MAP_ENTRY ? '__map_find' : '__set_find'
    s.map = base === '__map_find'
    s.key0 = k
    // its store may insert the key, as `.set`/`.add` would: an array key keeps an identity (collection/identity.js)
    noteKeys(k)
    // a key of a known kind takes its form's hash and equality, the table its offset, as a method's probe does (tableProbe)
    const form = provenTable(m, s.map ? VAL.MAP : VAL.SET) ? keyForm(k) : ''
    const find = form ? `${base}_o${form}` : base
    s.form = form
    inc(find)
    const recv = ['i64.reinterpret_f64', ['local.get', `$${s.recv}`]]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${s.recv}`, asF64(emit(m))],
      ['local.set', `$${s.key}`, asI64(storedValue(k))],
      ['local.set', `$${s.entry}`, ['call', `$${find}`, form ? ['i32.wrap_i64', recv] : recv, ['local.get', `$${s.key}`]]],
      ['local.set', `$${s.b}`, ['global.get', '$__find_b']],
      ['local.set', `$${s.h}`, ['global.get', '$__find_h']],
      ['f64.const', 0]], 'f64')
  }
  // A slot's value, healed as a Map read heals a grown array (collection/ordered.js
  // healValue) where the Map's values may be arrays.
  const slotValue = (m, k, s) => {
    let arrays = true
    try { arrays = hasTag(ctx.summary.at(ctx.func.current).kindOfExpr(callNode(['.', m, 'get'], k)), KIND.ARRAY) } catch {}
    if (!arrays) return ['f64.load', 'offset=16', ['local.get', `$${s.entry}`]]
    inc('__slot_heal')
    return ['f64.reinterpret_i64', ['call', '$__slot_heal', ['local.get', `$${s.entry}`]]]
  }
  // a read that opens the slot: the value, or undefined where the key misses
  ctx.core.emit['__slot_get'] = (m, k, id, es) => {
    const open = ctx.core.emit['__slot_open'](m, k, id, es), s = slotOf(id)
    s.key0 = k
    return typed(['block', ['result', 'f64'], ['drop', open],
      ['if', ['result', 'f64'], ['local.get', `$${s.entry}`],
        ['then', slotValue(m, k, s)],
        ['else', ['f64.reinterpret_i64', ['i64.const', UNDEF_NAN]]]]], 'f64')
  }
  ctx.core.emit['__slot_new'] = (m, id) => typed(['i32.eqz', ['local.get', `$${slotOf(id).entry}`]], 'i32')
  ctx.core.emit['__slot_val'] = (m, id) => { const s = slotOf(id); return typed(slotValue(m, s.key0, s), 'f64') }
  ctx.core.emit['__slot_put'] = (m, v, id) => {
    const s = slotOf(id), g = (n) => ['local.get', `$${n}`]
    // (the insertion takes the forms its find took: the table's offset, the key's form)
    const put = (s.map ? '__map_put_at' : '__set_put_at') + (s.form ? '_o' + s.form : '')
    inc(put)
    const recv = s.form ? ['i32.wrap_i64', ['i64.reinterpret_f64', g(s.recv)]] : ['i64.reinterpret_f64', g(s.recv)]
    if (!s.map) return typed(['block', ['result', 'f64'],
      ['if', ['i32.eqz', g(s.entry)], ['then', ['call', `$${put}`, recv, g(s.key), g(s.b), g(s.h)]]],
      ['f64.const', 0]], 'f64')
    const t = temp('cpv'), value = asF64(storedValue(v))
    // (the find that opened the slot saved its table for the reset: collection/ordered.js genOrdFind)
    const at = ['i32.add', g(s.entry), ['i32.const', 16]], bits = ['i64.reinterpret_f64', g(t)]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${t}`, value],
      ['if', ['i32.eqz', g(s.entry)],
        ['then', ['call', `$${put}`, recv, g(s.key), bits, g(s.b), g(s.h)]],
        ['else', ['i64.store', at, bits]]],
      g(t)], 'f64')
  }

  // The first of a table's `n` appended entries inserted after sequence `s`:
  // the entries hold ascending sequences, tombstones too.
  ctx.core.stdlib['__coll_seek'] = `(func $__coll_seek (param $off i32) (param $n i32) (param $es i32) (param $s i32) (result i32)
    (local $lo i32) (local $mid i32)
    (block $done (loop $halve
      (br_if $done (i32.ge_u (local.get $lo) (local.get $n)))
      (local.set $mid (i32.shr_u (i32.add (local.get $lo) (local.get $n)) (i32.const 1)))
      (if (i32.gt_u (i32.load offset=4 (i32.add (local.get $off) (i32.mul (local.get $mid) (local.get $es)))) (local.get $s))
        (then (local.set $n (local.get $mid)))
        (else (local.set $lo (i32.add (local.get $mid) (i32.const 1)))))
      (br $halve)))
    (local.get $lo))`

  // Map/Set iteration views: keys() / values() / entries() materialize a dense
  // Array snapshot (jz models iterators as arrays — for-of/spread consume them
  // directly). Set keys===values===elements; Set entries yield [v, v] pairs.
  // Registered per concrete type; an unproven receiver resolves SET vs MAP at
  // runtime via `.keys`/`.values`/`.entries` below.
  const collView = (walk) => (expr) => {
    const t = temp('cv')
    return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, asF64(emit(expr))], walk(t)], 'f64')
  }
  ctx.core.emit[`.${VAL.MAP}:keys`] = collView(t => collKeysFromTemp(t, MAP_ENTRY, 8))
  ctx.core.emit[`.${VAL.MAP}:values`] = collView(t => collKeysFromTemp(t, MAP_ENTRY, 16))
  ctx.core.emit[`.${VAL.MAP}:entries`] = collView(t => collEntriesFromTemp(t, MAP_ENTRY, 8, 16))
  ctx.core.emit[`.${VAL.SET}:keys`] = collView(t => collKeysFromTemp(t, SET_ENTRY, 8))
  ctx.core.emit[`.${VAL.SET}:values`] = ctx.core.emit[`.${VAL.SET}:keys`]
  ctx.core.emit[`.${VAL.SET}:entries`] = collView(t => collEntriesFromTemp(t, SET_ENTRY, 8, 8))

  // Generic keys()/values()/entries() for a receiver whose collection kind isn't
  // statically proven (e.g. a Map read off an object field): resolve MAP vs SET
  // vs ARRAY once at runtime. ARRAY.values() is the array itself; .keys() yields
  // indices; .entries() yields [i, el]. Any other receiver passes through.
  // A typed array (PTR.TYPED) is NOT PTR.ARRAY, so without an explicit branch it fell
  // through to `local.get $t` (return the receiver). For .values that is correct (the
  // receiver iterates its values), but .keys then yielded values instead of indices and
  // .entries yielded scalars instead of [i, value] pairs. The typedWalk arg restores the
  // right behavior for typed receivers (keys → index array, entries → typed-aware pairs).
  const collViewDyn = (mapWalk, setWalk, arrWalk, typedWalk) => (expr) => {
    inc('__ptr_type')
    const t = temp('cd')
    const pt = () => ['call', '$__ptr_type', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]
    const branch = (tag, walk, rest) =>
      ['if', ['result', 'f64'], ['i32.eq', pt(), ['i32.const', tag]], ['then', walk(t)], ['else', rest]]
    const tree = branch(PTR.MAP, mapWalk, branch(PTR.SET, setWalk,
      branch(PTR.ARRAY, arrWalk, branch(PTR.TYPED, typedWalk, ['local.get', `$${t}`]))))
    return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, asF64(emit(expr))], tree], 'f64')
  }
  // keys: index array [0..len-1] for both plain and typed (length-based, no element reads).
  ctx.core.emit['.keys'] = collViewDyn(
    t => collKeysFromTemp(t, MAP_ENTRY, 8), t => collKeysFromTemp(t, SET_ENTRY, 8), arrIdxFromTemp, arrIdxFromTemp)
  // values: the receiver iterates its own elements (correct for plain and typed alike).
  ctx.core.emit['.values'] = collViewDyn(
    t => collKeysFromTemp(t, MAP_ENTRY, 16), t => collKeysFromTemp(t, SET_ENTRY, 8), t => ['local.get', `$${t}`], t => ['local.get', `$${t}`])
  // entries: [i, element] pairs; the typed variant reads elements width/kind-aware.
  ctx.core.emit['.entries'] = collViewDyn(
    t => collEntriesFromTemp(t, MAP_ENTRY, 8, 16), t => collEntriesFromTemp(t, SET_ENTRY, 8, 8), arrEntriesFromTemp, arrEntriesFromTempTyped)

  // Map/Set forEach(cb): invoke cb(value, key) per live entry in insertion order.
  // Map yields (value=val@16, key=key@8); Set yields (value=key@8, key@8) — the
  // spec passes the element as both value and key, and the collection third. An
  // arrow of plain value runs in the walk (array/callback.js makeCallback).
  const collForEach = (stride, valOff, keyOff) => (expr, fn, thisArg) => {
    const t = temp('fe'), callback = makeCallback(fn, null, null, thisArg)
    const c = newCursor(), id = freshId(ctx), recv = () => typed(['local.get', `$${t}`], 'f64')
    // Live, as for…of: the cursor takes each entry the table holds as the walk
    // reaches it, so a callback's deletes and additions are seen.
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${t}`, asF64(emit(expr))],
      callback.setup, callback.check,
      ['local.set', `$${c.i}`, ['i32.const', 0]],
      ['local.set', `$${c.s}`, ['i32.const', 0]],
      ['block', `$febrk${id}`, ['loop', `$feloop${id}`,
        ['br_if', `$febrk${id}`, ['i32.eqz', cursorCall(c, recv(), stride)]],
        ...callback.run([cursorField(c, valOff), cursorField(c, keyOff), arrArg(callback, recv())]),
        ['br', `$feloop${id}`]]],
      undefExpr()], 'f64')
  }
  ctx.core.emit[`.${VAL.MAP}:forEach`] = collForEach(MAP_ENTRY, 16, 8)
  ctx.core.emit[`.${VAL.SET}:forEach`] = collForEach(SET_ENTRY, 8, 8)

  // === ES2024 Object.groupBy / Map.groupBy ===
  // Both bucket items by cb(item, i): Object.groupBy keys a dictionary (HASH)
  // by ToPropertyKey → __to_key; Map.groupBy keys a Map by SameValueZero (raw
  // boxed value). Buckets are plain arrays appended in iteration order. The
  // source normalizes through __iter_arr (Array/String/TypedArray pass through,
  // Set→keys, Map→entries) and reads elements via the polymorphic __typed_idx.
  const emitGroupBy = (isMap) => (items = undefExpr(), fn = undefExpr(), ...ignored) => {
    const read = ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx'
    inc('__iter_arr', '__len', read, '__arr_push1')
    inc(...(isMap ? ['__map_set', '__map_get'] : ['__hash_new', '__hash_set', '__hash_get', '__to_key']))
    if (isMap) noteKeys()
    const recv = temp('gbs'), cb = temp('gbc'), result = temp('gbr')
    const i = tempI32('gbi')
    const item = temp('gbv'), key = tempI64('gbk'), bucket = temp('gbb')
    const resI64 = ['i64.reinterpret_f64', ['local.get', `$${result}`]]
    const nb = allocPtr({ type: PTR.ARRAY, len: 0, cap: 0, tag: 'gbn' })
    const initResult = isMap
      ? (() => { const out = allocPtr({ type: PTR.MAP, len: 0, cap: initCap, stride: MAP_BLOCK, tag: 'gbm' })
          return ['block', ['result', 'f64'], out.init, out.ptr] })()
      : ['call', '$__hash_new']
    const keyOf = (cbResult) => isMap ? asI64(cbResult) : ['call', '$__to_key', asI64(cbResult)]
    const get = isMap ? '$__map_get' : '$__hash_get'
    const set = isMap ? '$__map_set' : '$__hash_set'
    ctx.runtime.throws = true
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${recv}`, storedValue(items)],
      ['local.set', `$${cb}`, storedValue(fn)],
      ...ignored.map(arg => ['drop', asF64(emit(arg))]),
      // spec GroupBy step 2: IsCallable(callbackfn) — throw before iterating,
      // not an indirect-call trap mid-loop
      ['if', ['i32.eqz', boxedPtrTypeEq(typed(['local.get', `$${cb}`], 'f64'), PTR.CLOSURE)],
        ['then', ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', errorCodeLiteral(ERR.GROUP_BY_CALLBACK)]]], ['throw', '$__jz_err', ['f64.const', errorCodeLiteral(ERR.GROUP_BY_CALLBACK)]]]],
      ['local.set', `$${recv}`, iterArray(typed(['local.get', `$${recv}`], 'f64'), items)],
      ['local.set', `$${result}`, initResult],
      // (the length as it stands at each test: the callback may grow the source)
      ...walk(i, ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${recv}`]]], [
        ['local.set', `$${item}`, ['call', '$' + read, ['i64.reinterpret_f64', ['local.get', `$${recv}`]], ['local.get', `$${i}`]]],
        ['local.set', `$${key}`, keyOf(ctx.closure.call(typed(['local.get', `$${cb}`], 'f64'),
          [typed(['local.get', `$${item}`], 'f64'), typed(['f64.convert_i32_s', ['local.get', `$${i}`]], 'f64')]))],
        ['local.set', `$${bucket}`, ['f64.reinterpret_i64', ['call', get, resI64, ['local.get', `$${key}`]]]],
        // miss → fresh bucket, insert it (each distinct key allocates once)
        ['if', ['i64.eq', ['i64.reinterpret_f64', ['local.get', `$${bucket}`]], ['i64.const', UNDEF_NAN]],
          ['then',
            nb.init,
            ['local.set', `$${bucket}`, nb.ptr],
            ['local.set', `$${result}`, ['f64.reinterpret_i64',
              ['call', set, resI64, ['local.get', `$${key}`], ['i64.reinterpret_f64', ['local.get', `$${bucket}`]]]]]]],
        // push may relocate the bucket — re-store the (possibly moved) pointer
        ['local.set', `$${bucket}`, ['call', '$__arr_push1', ['i64.reinterpret_f64', ['local.get', `$${bucket}`]], typed(['local.get', `$${item}`], 'f64')]],
        ['local.set', `$${result}`, ['f64.reinterpret_i64',
          ['call', set, resI64, ['local.get', `$${key}`], ['i64.reinterpret_f64', ['local.get', `$${bucket}`]]]]]]),
      ['local.get', `$${result}`]], 'f64')
  }
  ctx.core.emit['Object.groupBy'] = emitGroupBy(false)
  ctx.core.emit['Map.groupBy'] = emitGroupBy(true)

  // === structuredClone — deep arena clone ===
  // Walks the value graph copying every mutable container: arrays, schema
  // objects, dictionary HASHes, Set/Map (insertion order
  // kept; Map keys AND values cloned, like the host), typed arrays, DataViews
  // and ArrayBuffers (a buffer shared by several views stays shared in the
  // clone). Numbers/atoms are immediate and strings immutable — passed through.
  // Symbols, closures and host handles raise the existing clone TypeError. The `transfer`
  // option is out of model (arena memory has nothing to detach) and ignored.
  //
  // Identity memo: a real MAP keyed by boxed-pointer bits (SameValueZero on
  // non-string pointers ≡ bit identity) — cycles terminate, diamond sharing
  // dedupes. Growing dictionary outputs retain their original forwarded pointer,
  // so identity within a cloned graph stays bit-exact. The memo itself may grow, but
  // __map_set forward-marks, so a stale $memo in an outer frame still resolves.

  ctx.core.stdlib['__sclone'] = `(func $__sclone (param $v f64) (result f64)
    (call $__sclone_rec (local.get $v)
      (i64.reinterpret_f64 (call $__mkptr (i32.const ${PTR.MAP}) (i32.const 0)
        (call $__alloc_hdr_n (i32.const 0) (i32.const ${initCap}) (i32.const ${MAP_BLOCK}))))))`

  // Save keys, not values or hash-slot addresses: a nested getter may mutate
  // any later source property before its recursive serialization begins.
  ctx.core.stdlib.__sclone_properties = `(func $__sclone_properties (param $source i64) (param $out i64) (param $memo i64)
    (local $keys i64) (local $base i32) (local $n i32) (local $i i32) (local $key i64)
    (local $value i64) (local $array i32) (local $dst i32) (local $index i32) (local $props i64)
    ;; The destination is a fresh dictionary or an array already sized to
    ;; the source length. No user code can observe it before the clone returns.
    (local.set $array (i32.eq (call $__ptr_type (local.get $out)) (i32.const ${PTR.ARRAY})))
    (if (local.get $array) (then (local.set $dst (call $__ptr_offset (local.get $out)))))
    (local.set $keys (i64.reinterpret_f64 (call $__copy_keys (f64.reinterpret_i64 (local.get $source)))))
    (local.set $base (call $__ptr_offset (local.get $keys)))
    (local.set $n (call $__len (local.get $keys)))
    (block $done (loop $next
      (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
      (local.set $key (i64.load (i32.add (local.get $base) (i32.shl (local.get $i) (i32.const 3)))))
      (if (call $__dyn_has (local.get $source) (local.get $key)) (then
        (local.set $value (i64.reinterpret_f64 (call $__sclone_rec
          (f64.reinterpret_i64 (call $__dyn_get_any (local.get $source) (local.get $key))) (local.get $memo))))
        (if (local.get $array)
          (then
            (local.set $index (call $__str_arr_idx (local.get $key)))
            (if (i32.ge_s (local.get $index) (i32.const 0))
              ;; A saved index is below the original length, even if a getter
              ;; has since resized the source. The clone keeps that length.
              (then (i64.store (i32.add (local.get $dst) (i32.shl (local.get $index) (i32.const 3))) (local.get $value)))
              (else
                (if (i64.eqz (local.get $props)) (then (local.set $props (i64.reinterpret_f64 (call $__hash_new_small)))))
                (local.set $props (call $__hash_set_local (local.get $props) (local.get $key) (local.get $value)))
                (i64.store (i32.sub (local.get $dst) (i32.const 16)) (local.get $props)))))
          (else (drop (call $__hash_set_local (local.get $out) (local.get $key) (local.get $value)))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $next))))`

  ctx.core.stdlib['__sclone_rec'] = () => {
    // Guarded: template expansion (pullStdlib) runs AFTER assemble's schema-table
    // build — an unconditional declGlobal would reset the freshly-baked init offset
    // back to 0 and every schema consumer would see an empty table.
    if (!ctx.scope.globals.has('__schema_tbl')) declGlobal('__schema_tbl', 'i32')
    return `(func $__sclone_rec (param $v f64) (param $memo i64) (result f64)
    (local $bits i64) (local $t i32) (local $hit i64) (local $out f64)
    (local $src i32) (local $dst i32) (local $n i32) (local $cap i32) (local $i i32)
    (local $slot i32) (local $ord i32) (local $stride i32) (local $aux i32) (local $root i32) (local $newroot i32)
    ;; ordinary numbers (incl. ±Infinity) are immediate
    (if (f64.eq (local.get $v) (local.get $v)) (then (return (local.get $v))))
    (local.set $bits (i64.reinterpret_f64 (local.get $v)))
    ;; Signaling and negative NaNs may carry any tag bits but are never boxes.
    (if (i64.ne (i64.and (local.get $bits) (i64.const ${nanPrefixMaskHex()})) (i64.const ${nanPrefixHex()}))
      (then (return (local.get $v))))
    (local.set $t (call $__ptr_type (local.get $bits)))
    ;; Symbols are unclonable values even though their property keys are skipped.
    (if (call $__is_symbol (local.get $bits))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.CLONE_UNCLONEABLE)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.CLONE_UNCLONEABLE)}))))
    ;; atoms (canonical NaN / undefined / null / booleans) + immutable strings +
    ;; immutable BigInt payload cells (CARRIER PROGRAM Slice 3, registry-derived
    ;; 'region-forwarding' arm — layout-kinds.js KIND_REGISTRY.BIGINT: never
    ;; relocates, content never changes post-allocation, so structuredClone's
    ;; own value semantics are already satisfied by sharing the same box; the
    ;; registry's eq-identity fix makes that indistinguishable from a fresh
    ;; copy at every consumer that compares by value): share
    (if (i32.or (i32.eq (local.get $t) (i32.const ${PTR.ATOM}))
          (i32.or (i32.eq (local.get $t) (i32.const ${PTR.STRING})) (i32.eq (local.get $t) (i32.const ${PTR.BIGINT}))))
      (then (return (local.get $v))))
    ;; Functions / host handles use the same unclonable-value error.
    (if (i32.or (i32.eq (local.get $t) (i32.const ${PTR.CLOSURE})) (i32.eq (local.get $t) (i32.const ${PTR.EXTERNAL})))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.CLONE_UNCLONEABLE)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.CLONE_UNCLONEABLE)}))))
    ;; already cloned? (cycle / diamond sharing) — __map_get yields raw i64 bits
    (local.set $hit (call $__map_get (local.get $memo) (local.get $bits)))
    (if (i32.eqz (call $__is_nullish (local.get $hit))) (then (return (f64.reinterpret_i64 (local.get $hit)))))

    ;; Native internal-slot objects preserve their representation. Their own
    ;; extra properties are not part of the structured clone format.
    (if (i32.eq (local.get $t) (i32.const ${PTR.OBJECT})) (then
      ${ctx.schema.dateSid != null ? `(if (i32.eq (call $__ptr_aux (local.get $bits)) (i32.const ${ctx.schema.dateSid}))
        (then
          (local.set $out (call $__obj_clone (local.get $v)))
          (i64.store (i32.sub (call $__ptr_offset (i64.reinterpret_f64 (local.get $out))) (i32.const 16)) (i64.const 0))
          (drop (call $__map_set (local.get $memo) (local.get $bits) (i64.reinterpret_f64 (local.get $out))))
          (return (local.get $out))))` : ''}
      ${ctx.schema.regexSids.size ? [...ctx.schema.regexSids.keys()].map(sid => `(if (i32.eq (call $__ptr_aux (local.get $bits)) (i32.const ${sid}))
        (then
          (local.set $out (call $__obj_clone (local.get $v)))
          (local.set $dst (call $__ptr_offset (i64.reinterpret_f64 (local.get $out))))
          (i64.store (i32.sub (local.get $dst) (i32.const 16)) (i64.const 0))
          (f64.store (local.get $dst) (f64.const 0))
          (drop (call $__map_set (local.get $memo) (local.get $bits) (i64.reinterpret_f64 (local.get $out))))
          (return (local.get $out))))`).join('\n') : ''}
      ${ctx.schema.errorSidEntries().size ? `(if ${errorSidTest('(call $__ptr_aux (local.get $bits))')}
        (then
          (local.set $out (call $__obj_clone (local.get $v)))
          (local.set $dst (call $__ptr_offset (i64.reinterpret_f64 (local.get $out))))
          (i64.store (i32.sub (local.get $dst) (i32.const 16)) (i64.const 0))
          (drop (call $__map_set (local.get $memo) (local.get $bits) (i64.reinterpret_f64 (local.get $out))))
          ;; The supported Error model retains name/message, including overwritten
          ;; slot values. Memoize before recursion to preserve cycles and isolation.
          (f64.store (local.get $dst) (call $__sclone_rec (f64.load (local.get $dst)) (local.get $memo)))
          (f64.store offset=8 (local.get $dst) (call $__sclone_rec (f64.load offset=8 (local.get $dst)) (local.get $memo)))
          (return (local.get $out))))` : ''}))

    (if (i32.or (i32.eq (local.get $t) (i32.const ${PTR.ARRAY}))
          (i32.or (i32.eq (local.get $t) (i32.const ${PTR.OBJECT})) (i32.eq (local.get $t) (i32.const ${PTR.HASH}))))
      (then
        (if (i32.eq (local.get $t) (i32.const ${PTR.ARRAY}))
          (then
            (local.set $n (call $__len (local.get $bits)))
            (local.set $out (call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0)
              (call $__alloc_hdr_n (local.get $n) (local.get $n) (i32.const 8))))
            (drop (call $__arr_fill (i64.reinterpret_f64 (local.get $out))
              (f64.reinterpret_i64 (i64.const ${TOMB_NAN})) (i32.const 0) (local.get $n))))
          (else (local.set $out (call $__hash_new))))
        (drop (call $__map_set (local.get $memo) (local.get $bits) (i64.reinterpret_f64 (local.get $out))))
        (call $__sclone_properties (local.get $bits) (i64.reinterpret_f64 (local.get $out)) (local.get $memo))
        (return (local.get $out))))

    (if (i32.or (i32.eq (local.get $t) (i32.const ${PTR.SET})) (i32.eq (local.get $t) (i32.const ${PTR.MAP})))
      (then
        (local.set $stride (select (i32.const ${MAP_ENTRY}) (i32.const ${SET_ENTRY}) (i32.eq (local.get $t) (i32.const ${PTR.MAP}))))
        (local.set $src (call $__ptr_offset (local.get $bits)))
        (local.set $cap (i32.load (i32.sub (local.get $src) (i32.const 4))))
        (local.set $out (call $__mkptr (local.get $t) (i32.const 0)
          (call $__alloc_hdr_n (i32.const 0) (local.get $cap) ${ordStrideWat('(local.get $stride)')})))
        (drop (call $__map_set (local.get $memo) (local.get $bits) (i64.reinterpret_f64 (local.get $out))))
        ;; walk the source in insertion order; ≤len inserts into cap slots never grow,
        ;; so $out's bits stay canonical (the memo entry above remains the pointer).
        ;; Bound is __coll_order's OWN live count, not the header length — see
        ;; __coll_order's header comment (core.js) for why they can disagree.
        (local.set $ord (call $__coll_order (local.get $src) (local.get $cap) (local.get $stride)))
        (local.set $n (global.get $__coll_order_n))
        ;; Map/Set serialize a snapshot of entries, unlike ordinary objects'
        ;; saved keys followed by current Gets. Nested getters may clear/grow them.
        (local.set $dst (call $__alloc (i32.mul (local.get $n) (local.get $stride))))
        (block $snapshotDone (loop $snapshot
          (br_if $snapshotDone (i32.ge_u (local.get $i) (local.get $n)))
          (memory.copy (i32.add (local.get $dst) (i32.mul (local.get $i) (local.get $stride)))
            (i32.load (i32.add (local.get $ord) (i32.shl (local.get $i) (i32.const 2)))) (local.get $stride))
          (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $snapshot)))
        (local.set $i (i32.const 0))
        (block $cd (loop $cl
          (br_if $cd (i32.ge_s (local.get $i) (local.get $n)))
          (local.set $slot (i32.add (local.get $dst) (i32.mul (local.get $i) (local.get $stride))))
          (if (i32.eq (local.get $t) (i32.const ${PTR.MAP}))
            (then (drop (call $__map_set (i64.reinterpret_f64 (local.get $out))
              (i64.reinterpret_f64 (call $__sclone_rec (f64.reinterpret_i64 (i64.load offset=8 (local.get $slot))) (local.get $memo)))
              (i64.reinterpret_f64 (call $__sclone_rec (f64.reinterpret_i64 (i64.load offset=16 (local.get $slot))) (local.get $memo))))))
            (else (drop (call $__set_add (i64.reinterpret_f64 (local.get $out))
              (i64.reinterpret_f64 (call $__sclone_rec (f64.reinterpret_i64 (i64.load offset=8 (local.get $slot))) (local.get $memo)))))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $cl)))
        (return (local.get $out))))

    (if (i32.eq (local.get $t) (i32.const ${PTR.TYPED}))
      (then
        (local.set $aux (call $__ptr_aux (local.get $bits)))
        (local.set $src (call $__ptr_offset (local.get $bits)))
        (if (i32.and (local.get $aux) (i32.const 8))
          (then
            ;; view: clone the root buffer once — memo'd as its boxed BUFFER value,
            ;; the exact key .buffer reconstructs — and rebase the descriptor
            (local.set $root (i32.load (i32.add (local.get $src) (i32.const 8))))
            (local.set $newroot (call $__ptr_offset (i64.reinterpret_f64
              (call $__sclone_rec (call $__mkptr (i32.const ${PTR.BUFFER}) (i32.const 0) (local.get $root)) (local.get $memo)))))
            (local.set $dst (call $__alloc (i32.const 16)))
            (i32.store (local.get $dst) (i32.load (local.get $src)))
            (i32.store (i32.add (local.get $dst) (i32.const 4))
              (i32.add (local.get $newroot) (i32.sub (i32.load (i32.add (local.get $src) (i32.const 4))) (local.get $root))))
            (i32.store (i32.add (local.get $dst) (i32.const 8)) (local.get $newroot))
            (i32.store (i32.add (local.get $dst) (i32.const 12)) (i32.const 0)))
          (else
            ;; owned storage: raw byte copy (header len is in bytes)
            (local.set $n (i32.load (i32.sub (local.get $src) (i32.const 8))))
            (local.set $dst (call $__alloc_hdr_n (local.get $n) (local.get $n) (i32.const 1)))
            (memory.copy (local.get $dst) (local.get $src) (local.get $n))))
        (local.set $out (call $__mkptr (i32.const ${PTR.TYPED}) (local.get $aux) (local.get $dst)))
        (drop (call $__map_set (local.get $memo) (local.get $bits) (i64.reinterpret_f64 (local.get $out))))
        (return (local.get $out))))

    (if (i32.eq (local.get $t) (i32.const ${PTR.BUFFER}))
      (then
        (local.set $src (call $__ptr_offset (local.get $bits)))
        (local.set $n (i32.load (i32.sub (local.get $src) (i32.const 8))))
        (local.set $dst (call $__alloc_hdr_n (local.get $n) (local.get $n) (i32.const 1)))
        (memory.copy (local.get $dst) (local.get $src) (local.get $n))
        (local.set $out (call $__mkptr (i32.const ${PTR.BUFFER}) (i32.const 0) (local.get $dst)))
        (drop (call $__map_set (local.get $memo) (local.get $bits) (i64.reinterpret_f64 (local.get $out))))
        (return (local.get $out))))

    ;; unrecognized tag — pass through
    (local.get $v))`
  }

  // structuredClone(value[, options]) — options.transfer ignored (see above).
  ctx.core.emit['structuredClone'] = (val, ...ignored) => {
    if (val === undefined) return throwCodeIR(ERR.CLONE_NO_VALUE)
    ctx.module.include('object')
    includeCopyKeys()
    inc('__sclone')
    // its memo Map is keyed by the cloned values' bits
    noteDemand('keyUnknown')
    // __obj_clone/__sclone_rec read $__schema_tbl but only join includes via the
    // pullStdlib dep-closure — after assemble has already decided whether to build
    // the table. Flag the consumption explicitly (same hook as the enumeration
    // scaffolds), or every OBJECT clones as zero slots.
    ctx.runtime.schemaTblConsumed = true
    // storedValue: a bare boolean arg rides as a 0/1 carrier — box it to the
    // TRUE/FALSE atom so the clone round-trips `true`, not the number 1.
    return withIgnoredArgs(val, ignored, value => typed(['call', '$__sclone', storedValue(value)], 'f64'))
  }

  // Generated Map probe functions
  ctx.core.stdlib['__map_slot'] = () => genOrdUpsert('__map_slot', MAP_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.MAP, true, false, { slotOnly: true, prologue: pinKey() })
  ctx.core.stdlib['__map_set'] = () => genOrdUpsert('__map_set', MAP_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.MAP, true, ctx.linkDemand.external, { prologue: pinKey() })
  ctx.core.stdlib['__map_get'] = () => genOrdLookup('__map_get', MAP_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.MAP, true, ctx.linkDemand.external)
  ctx.core.stdlib['__map_get_h'] = () => genOrdLookup('__map_get_h', MAP_ENTRY, null, sameValueZeroEqG, PTR.MAP, true, ctx.linkDemand.external)
  ctx.core.stdlib['__map_has_h'] = () => genOrdLookup('__map_has_h', MAP_ENTRY, null, sameValueZeroEqG, PTR.MAP, false, ctx.linkDemand.external)
  ctx.core.stdlib['__map_has'] = () => genOrdLookup('__map_has', MAP_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.MAP, false, ctx.linkDemand.external)
  ctx.core.stdlib['__map_delete'] = () => genOrdDelete('__map_delete', MAP_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.MAP)

  // The probes of a table the summary proves present (tableProbe below), by its
  // key's form (collection/ordered.js formParams, collection/forms.js keyForm):
  // `_o` any key, `_ob` no string, BigInt or array, `_or` a reference or an atom,
  // `_os` a string. Each links the hash and the equality of its own form alone,
  // and none tests the receiver's tag.
  ctx.core.stdlib['__ord_probe'] = () => genOrdProbe('__ord_probe', sameValueZeroEqG)
  ctx.core.stdlib['__ord_probe_b'] = () => genOrdProbeForm('bits')
  ctx.core.stdlib['__ord_probe_s'] = () => genOrdProbeForm('str')
  ctx.core.stdlib['__ord_insert'] = genOrdInsert
  ctx.core.stdlib['__ord_full'] = genOrdFull
  deps({
    __ord_probe: ['__same_value_zero'], __ord_probe_b: ['__eq_bits'], __ord_probe_s: ['__eq_str'],
    __ord_full: () => ['__ord_grow', ...(sitesOn() ? ['__gc_stub', '__mkptr'] : [])],
  })
  ctx.core.stdlib['__hash_bits'] = genHashBits
  ctx.core.stdlib['__hash_str'] = genHashStr
  ctx.core.stdlib['__eq_bits'] = genEqBits
  ctx.core.stdlib['__eq_str'] = genEqStr
  deps({ __eq_str: ['__str_eq'], __hash_str: ['__str_hash'] })
  const probeForms = (k, key) => {
    const form = { recv: 'off', key }, sfx = '_o' + k
    // (an array key's pin is known once every key is noted: read as the body is written)
    const pin = () => k ? '' : pinKey()
    const keyDeps = (...generic) => k === '' ? generic : k === 's' ? ['__str_hash', '__str_eq', ...(lean ? ['__hash_str', '__eq_str'] : [])] : lean ? ['__hash_bits', '__eq_bits'] : []
    const reg = (name, gen, d) => { ctx.core.stdlib[name + sfx] = () => gen(name + sfx); deps({ [name + sfx]: d }) }
    const lookupDeps = () => [...probeDeps(k), ...keyDeps('__map_hash', '__same_value_zero'), '__ptr_offset', '__ptr_offset_fwd']
    const upsertDeps = () => [...probeDeps(k), ...insertDeps(), ...keyDeps('__map_hash', ...pinDeps(), '__same_value_zero'), '__ptr_offset_fwd', '__ord_grow', ...holderDeps(), ...tblSnapDeps()]
    const deleteDeps = () => [...probeDeps(k), ...keyDeps('__map_hash', '__same_value_zero'), '__ptr_offset_fwd', ...tblSnapDeps()]
    reg('__map_get', n => genOrdLookup(n, MAP_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.MAP, true, false, UNDEF_NAN, form), lookupDeps)
    reg('__map_has', n => genOrdLookup(n, MAP_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.MAP, false, false, UNDEF_NAN, form), lookupDeps)
    reg('__set_has', n => genOrdLookup(n, SET_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.SET, false, false, UNDEF_NAN, form), lookupDeps)
    reg('__map_set', n => genOrdUpsert(n, MAP_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.MAP, true, false, { prologue: pin(), form }), upsertDeps)
    reg('__set_add', n => genOrdUpsert(n, SET_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.SET, false, false, { prologue: pin(), form }), upsertDeps)
    reg('__map_delete', n => genOrdDelete(n, MAP_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.MAP, form), deleteDeps)
    reg('__set_delete', n => genOrdDelete(n, SET_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.SET, form), deleteDeps)
    reg('__map_slot', n => genOrdUpsert(n, MAP_ENTRY, '$__map_hash', sameValueZeroEqG, PTR.MAP, true, false, { slotOnly: true, prologue: pin(), form }), upsertDeps)
    // a statement's one find (`__slot_open` below) of a table the summary proves present
    if (k) {
      const findDeps = () => [...keyDeps(), '__ptr_offset_fwd', ...tblSnapDeps()]
      reg('__map_find', n => genOrdFind(n, MAP_ENTRY, '$__map_hash', sameValueZeroEqG, '', form), findDeps)
      reg('__set_find', n => genOrdFind(n, SET_ENTRY, '$__map_hash', sameValueZeroEqG, '', form), findDeps)
      // its insertion where the find missed, a full table's by this form's upsert
      reg('__map_put_at', n => genOrdPutAt(n, MAP_ENTRY, true, '__map_set' + sfx, form), () => ['__map_set' + sfx, '__ptr_offset_fwd'])
      reg('__set_put_at', n => genOrdPutAt(n, SET_ENTRY, false, '__set_add' + sfx, form), () => ['__set_add' + sfx, '__ptr_offset_fwd'])
    }
  }
  probeForms('', undefined)
  probeForms('b', 'bits')
  probeForms('s', 'str')
  probeForms('r', 'ref')
  // The size tier links one probe a table operation: two key forms reached
  // become the general key's, and a program that reaches the general probe of a
  // boxed receiver anyway passes the proven ones' tables boxed (stdlib-pull.js
  // collapseTwins). An insertion of a boxed receiver yields it, dropped there.
  const probeFamily = (base, tag, insert = false) => {
    const box = i64Hex(BigInt(encodePtrHi(tag, 0) >>> 0) << 32n)
    const boxed = { name: base, adapt: (c) => {
      c[2] = ['i64.or', ['i64.const', box], ['i64.extend_i32_u', c[2]]]
      if (!insert) return c
      const inner = c.slice()
      c.splice(0, c.length, 'drop', inner)
      return inner
    } }
    general({ [base + '_ob']: [{ name: base + '_o', family: base + '_o' }, boxed], [base + '_os']: [{ name: base + '_o', family: base + '_o' }, boxed], [base + '_o']: [boxed] })
  }
  probeFamily('__map_get', PTR.MAP)
  probeFamily('__map_has', PTR.MAP)
  probeFamily('__set_has', PTR.SET)
  probeFamily('__map_slot', PTR.MAP)
  probeFamily('__map_set', PTR.MAP, true)
  probeFamily('__set_add', PTR.SET, true)
  probeFamily('__map_delete', PTR.MAP)
  probeFamily('__set_delete', PTR.SET)

  ctx.core.stdlib['__throw_map_entry'] = () => throwErrorWat(ctx, '__throw_map_entry', 'TypeError', 'Iterator value is not an entry object')
  // Entries are objects, not necessarily arrays. Keep indexed pairs direct;
  // ordinary property reads serve records and run their getters in 0,1 order.
  ctx.core.stdlib['__map_add_entry'] = () => `(func $__map_add_entry (param $map i64) (param $entry i64) (result i64)
    (local $t i32)
    (local.set $t (call $__ptr_type (local.get $entry)))
    (if (i32.or (f64.eq (f64.reinterpret_i64 (local.get $entry)) (f64.reinterpret_i64 (local.get $entry)))
      (i32.or (i32.eq (local.get $t) (i32.const ${PTR.ATOM}))
        (i32.or (i32.eq (local.get $t) (i32.const ${PTR.STRING})) (i32.eq (local.get $t) (i32.const ${PTR.BIGINT})))))
      (then (call $__throw_map_entry)))
    (if (i32.or (i32.eq (local.get $t) (i32.const ${PTR.ARRAY}))
        (i32.and (i32.eq (local.get $t) (i32.const ${PTR.TYPED}))
          (i32.eqz (i32.and (call $__ptr_aux (local.get $entry)) (i32.const ${DATA_VIEW_FLAG})))))
      (then (return (call $__map_set (local.get $map)
        (i64.reinterpret_f64 (call $${ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx'} (local.get $entry) (i32.const 0)))
        (i64.reinterpret_f64 (call $${ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx'} (local.get $entry) (i32.const 1)))))))
    (call $__map_set (local.get $map)
      (call $__dyn_get_expr (local.get $entry) (i64.reinterpret_f64 (f64.const 0)))
      (call $__dyn_get_expr (local.get $entry) (i64.reinterpret_f64 (f64.const 1)))))`

  // new Map(iterable) seeder. Source is another Map (copy live [key,val] slots) or
  // an indexed iterable of entry objects; a nullish source makes an empty map.
  // Pre-size for its initial length; an entry getter may append further entries.
  // Occupied MAP slot ⇔ hash word ≠ 0 (genDelete shift-back
  // writes 0, leaving no tombstones — matches the rehash loop's own occupancy test).
  ctx.core.stdlib['__map_from'] = () => `(func $__map_from (param $src i64) (result f64)
    (local $map i64) (local $t i32) (local $off i32) (local $cap i32)
    (local $i i32) (local $n i32) (local $entry i64) (local $newcap i32)
    (local.set $t (call $__ptr_type (local.get $src)))
    (if (i32.eq (local.get $t) (i32.const ${PTR.MAP}))
      (then
        (local.set $off (call $__ptr_offset (local.get $src)))
        (local.set $cap (i32.load (i32.sub (local.get $off) (i32.const 4))))
        (local.set $n (i32.load (i32.sub (local.get $off) (i32.const 8)))))
      (else (if (i32.or (i32.eq (local.get $t) (i32.const ${PTR.ARRAY})) (i32.eq (local.get $t) (i32.const ${PTR.TYPED})))
        (then (local.set $n (call $__len (local.get $src)))))))
    (local.set $newcap (call $__ord_cap (local.get $n)))
    (call $__table_check (local.get $newcap))
    ;; A shallow Map copy takes the source's table (collection/ordered.js
    ;; __ord_copy): whole where it fits the copy's size, its live entries in
    ;; order where it is sparse; own properties belong to the source.
    (if (i32.eq (local.get $t) (i32.const ${PTR.MAP}))
      (then (return (call $__mkptr (i32.const ${PTR.MAP}) (i32.const 0)
        (call $__ord_copy (local.get $off) (i32.const ${MAP_ENTRY}) (local.get $newcap))))))
    (local.set $map (i64.reinterpret_f64 (call $__mkptr (i32.const ${PTR.MAP}) (i32.const 0)
      (call $__alloc_hdr_n (i32.const 0) (local.get $newcap) (i32.const ${MAP_BLOCK})))))
    (if (i32.or (i32.eq (local.get $t) (i32.const ${PTR.ARRAY})) (i32.eq (local.get $t) (i32.const ${PTR.TYPED})))
      (then
        (block $da (loop $la
          (br_if $da (i32.ge_u (local.get $i) (call $__len (local.get $src))))
          (local.set $entry (i64.reinterpret_f64 (call $${ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx'} (local.get $src) (local.get $i))))
          (local.set $map (call $__map_add_entry (local.get $map) (local.get $entry)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $la)))))
    (f64.reinterpret_i64 (local.get $map)))`

  // === HASH — dynamic string-keyed object (type=7) ===

  // SSO branch: fixed 7-op avalanche mix over the packed NaN-box lo/hi, replacing the
  // old 6-iteration per-char FNV loop (~36 ops worst case). lo = payload bits 0-31
  // (the $off field, which for an SSO ptr IS the packed chars 0-3 + low nibble of
  // char 4 — no memory, no per-char extraction), hi = aux masked to 13 bits (length
  // + char 4-5 tail; SSO_BIT itself sits at aux bit 14, outside the mask, so it never
  // pollutes the mix). Same lo/hi pair strHashLiteral (module/collection.js, JS side)
  // builds from ssoEncode's {offset, aux} — the two MUST compute the identical
  // constant-for-constant mix or literal-prehashed probes silently miss. Heap strings
  // (>6 bytes or non-ASCII) are unaffected: they keep byte-FNV-1a below.
  // ~95M calls in watr self-compile; SSO is the overwhelming majority post-invariant
  // (ec6a229: any ≤6-byte ASCII string IS SSO).
  // Size tier (`leanRuntime`): the same SSO mix and the same byte FNV (the
  // literal prehash and the interned cache are computed from this exact walk),
  // without the cache arms and the 4-byte unroll.
  ctx.core.stdlib['__str_hash'] = lean ? `(func $__str_hash (param $s i64) (result i32)
    (local $h i32) (local $len i32) (local $i i32) (local $t i32) (local $off i32) (local $aux i32)
    (local.set $t (i32.wrap_i64 (i64.and (i64.shr_u (local.get $s) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (local.set $off (i32.wrap_i64 (i64.and (local.get $s) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $aux (i32.wrap_i64 (i64.and (i64.shr_u (local.get $s) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK}))))
    (if (i32.eqz (local.get $t))
      (then (return (i32.or (i32.mul (i32.xor (local.get $aux) (local.get $off)) (i32.const 0x9E3779B9)) (i32.const 2)))))
    ;; Property keys are canonical strings or atoms. The atom arm returned.
    (if (i32.shr_u (local.get $aux) (i32.const 14))
      (then
        (local.set $h (i32.mul
          (i32.xor (local.get $off) (i32.mul (i32.xor (i32.and (local.get $aux) (i32.const 0x1FFF)) (i32.const 0x9E3779B9)) (i32.const 0x85EBCA6B)))
          (i32.const 0xC2B2AE35)))
        (local.set $h (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 15)))))
      (else
        (local.set $h (i32.const 0x811c9dc5))
        (if (i32.ge_u (local.get $off) (i32.const 4))
          (then (local.set $len (call $__str_length (local.get $s)))))
        (block $dh (loop $lh
          (br_if $dh (i32.ge_s (local.get $i) (local.get $len)))
          (local.set $h (i32.mul
            (i32.xor (local.get $h)
              (i32.load16_u (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1)))))
            (i32.const 0x01000193)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $lh)))))
    ;; Ensure >= 2 (0=empty, 1=tombstone)
    (if (i32.le_u (local.get $h) (i32.const 1))
      (then (local.set $h (i32.add (local.get $h) (i32.const 2)))))
    (local.get $h))` : `(func $__str_hash (param $s i64) (result i32)
    (local $h i32) (local $len i32) (local $lenA i32) (local $i i32) (local $t i32) (local $off i32) (local $aux i32) (local $w i32) (local $hi i32) (local $cs i32)
    (local.set $t (i32.wrap_i64 (i64.and (i64.shr_u (local.get $s) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (local.set $off (i32.wrap_i64 (i64.and (local.get $s) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $aux (i32.wrap_i64 (i64.and (i64.shr_u (local.get $s) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK}))))
    (if (i32.eqz (local.get $t))
      (then (return (i32.or (i32.mul (i32.xor (local.get $aux) (local.get $off)) (i32.const 0x9E3779B9)) (i32.const 2)))))
    (if (i32.and (i32.eq (local.get $t) (i32.const ${PTR.STRING})) (i32.shr_u (local.get $aux) (i32.const 14)))
      (then
        (local.set $hi (i32.and (local.get $aux) (i32.const 0x1FFF)))
        (local.set $h (i32.mul
          (i32.xor (local.get $off) (i32.mul (i32.xor (local.get $hi) (i32.const 0x9E3779B9)) (i32.const 0x85EBCA6B)))
          (i32.const 0xC2B2AE35)))
        (local.set $h (i32.xor (local.get $h) (i32.shr_u (local.get $h) (i32.const 15)))))
      (else
        (local.set $h (i32.const 0x811c9dc5))
        ;; canonical interned static: cached post-clamp FNV at -8 (see layout.js)
        (if (i32.and (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
              (i32.and (i32.ge_u (local.get $off) (i32.const 8))
                (i32.eq (i32.and (local.get $aux) (i32.const ${LAYOUT.SSO_BIT | LAYOUT.SLICE_BIT | STR_INTERN_BIT})) (i32.const ${STR_INTERN_BIT}))))
          (then (return (i32.load (i32.sub (local.get $off) (i32.const 8))))))
        ;; runtime-built heap string with a lazy hash cell at -8 (STR_HCACHE_BIT,
        ;; layout.js): 0 = uncomputed — fall through to the FNV walk and fill it
        ;; below. Mask excludes SLICE (its aux[12:0] is a length, bit 1 incidental).
        (if (i32.and (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
              (i32.eq (i32.and (local.get $aux) (i32.const ${LAYOUT.SLICE_BIT | STR_HCACHE_BIT})) (i32.const ${STR_HCACHE_BIT})))
          (then
            (local.set $cs (i32.sub (local.get $off) (i32.const 8)))
            (local.set $h (i32.load (local.get $cs)))
            (if (local.get $h) (then (return (local.get $h))))
            (local.set $h (i32.const 0x811c9dc5))))
        ;; the length inline (the tag and aux are decoded already): a view's
        ;; is in its aux, an own heap string's in its header
        (if (i32.and (i32.eq (local.get $t) (i32.const ${PTR.STRING})) (i32.ge_u (local.get $off) (i32.const 4)))
          (then (local.set $len (if (result i32) (i32.and (local.get $aux) (i32.const ${LAYOUT.SLICE_BIT}))
            (then (i32.and (local.get $aux) (i32.const ${LAYOUT.SLICE_LEN_MASK})))
            (else (i32.load (i32.sub (local.get $off) (i32.const 4))))))))
        ;; 4-byte unrolled FNV-1a: each iter loads i32, mixes 4 bytes (little-endian) sequentially.
        (local.set $lenA (i32.and (local.get $len) (i32.const -4)))
        (block $d4 (loop $l4
          (br_if $d4 (i32.ge_s (local.get $i) (local.get $lenA)))
          (local.set $h (i32.mul (i32.xor (local.get $h) (i32.load16_u offset=0 (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1))))) (i32.const 0x01000193)))
          (local.set $h (i32.mul (i32.xor (local.get $h) (i32.load16_u offset=2 (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1))))) (i32.const 0x01000193)))
          (local.set $h (i32.mul (i32.xor (local.get $h) (i32.load16_u offset=4 (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1))))) (i32.const 0x01000193)))
          (local.set $h (i32.mul (i32.xor (local.get $h) (i32.load16_u offset=6 (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1))))) (i32.const 0x01000193)))
          (local.set $i (i32.add (local.get $i) (i32.const 4)))
          (br $l4)))
        (block $dh (loop $lh
          (br_if $dh (i32.ge_s (local.get $i) (local.get $len)))
          (local.set $h (i32.mul
            (i32.xor (local.get $h)
              (i32.load16_u (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1)))))
            (i32.const 0x01000193)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $lh)))))
    ;; Ensure >= 2 (0=empty, 1=tombstone)
    (if (i32.le_u (local.get $h) (i32.const 1))
      (then (local.set $h (i32.add (local.get $h) (i32.const 2)))))
    ;; fill the lazy hash cell (post-clamp, so 0 stays unambiguous "uncomputed")
    (if (local.get $cs) (then (i32.store (local.get $cs) (local.get $h))))
    (local.get $h))`

  // Cold shared rescan for the upsert templates' cap-tries fallback: first
  // TOMB-keyed (zombied) slot of the table, or slot 0 when none exists (a
  // truly-full-of-live-keys table — unreachable behind the 75%-load grow).
  ctx.core.stdlib['__zomb_scan'] = `(func $__zomb_scan (param $off i32) (param $cap i32) (param $es i32) (result i32)
    (local $slot i32) (local $end i32)
    (local.set $slot (local.get $off))
    (local.set $end (i32.add (local.get $off) (i32.mul (local.get $cap) (local.get $es))))
    (block $d (loop $l
      (br_if $d (i32.ge_u (local.get $slot) (local.get $end)))
      (br_if $d (i64.eq (i64.load offset=8 (local.get $slot)) (i64.const ${TOMB_NAN})))
      (local.set $slot (i32.add (local.get $slot) (local.get $es)))
      (br $l)))
    (select (local.get $off) (local.get $slot) (i32.ge_u (local.get $slot) (local.get $end))))`

  ctx.core.stdlib['__hash_new'] = `(func $__hash_new (result f64)
    (call $__mkptr (i32.const ${PTR.HASH}) (i32.const 0)
      (call $__alloc_hdr_n (i32.const 0) (i32.const ${initCap}) (i32.const ${MAP_ENTRY + lane}))))`

  // Small initial capacity for propsPtr-style hashes (per-object dyn props).
  // Most receivers in real code carry 0-2 dyn props; paying 8-slot up-front
  // is wasted memory + probe-loop cache pressure. Grows to 4/8/... on demand.
  const smallCap = Math.max(ctx.transform.optimize?.hashSmallInitCap | 0, 2)
  ctx.core.stdlib['__hash_new_small'] = `(func $__hash_new_small (result f64)
    (call $__mkptr (i32.const ${PTR.HASH}) (i32.const 0)
      (call $__alloc_hdr_n (i32.const 0) (i32.const ${smallCap}) (i32.const ${MAP_ENTRY + lane}))))`
  // A non-escaping lexical dictionary can retain its table across loop
  // iterations. First execution allocates, later executions reuse the same
  // capacity and avoid bump-allocation/page traffic. Its sole caller supplies
  // a compile-time power-of-two capacity; no runtime rounding is needed.
  //
  // Region-arena front-boundary mechanism (.work/evidence.md §Region arena,
  // 475a202d's own next-lead — closure4232/wasm-function[3757] OOB, root-caused
  // this session via a WAT-level breadcrumb): this used to clear ONLY the
  // normal layout's occupancy lane (cap*4 bytes right after the entry table),
  // on the theory that "reused heap bytes in the 24-byte entry region are
  // unreachable while that lane is zero" — true for a lane probe, but FALSE
  // for __coll_order (core.js) and every consumer built on
  // it (Object.keys/values/entries, for-in, spread, JSON, Map/Set algebra):
  // those walk the entry table directly, testing each 24-byte slot's own hash
  // word for occupancy — the SAME generic convention a durable HASH uses.
  // PTR.HASH tags both layouts identically, so __coll_order cannot tell an
  // ephemeral table from a durable one and always raw-scans slot bytes. A
  // reused-but-"lane-cleared" ephemeral table left its OLD hash words sitting
  // in the entry region non-zero — __coll_order's occupied-slot test read them
  // as live, gathering (cap, not 0) phantom entries. Breadcrumb evidence (9-char
  // repro `let arr=[()=>1]; return arr.length`, defaults={} inside emit.js's own
  // '=>' handler reused via this exact path): cap=8, and __coll_order's OWN
  // live-count global read back 8 — every slot in a table that had never been
  // written this reuse misread as occupied, feeding garbage "entry pointers"
  // into __coll_order's own scratch buffer (sized off the now-consistent-again
  // header count, i.e. undersized for 8 phantom writes) — heap corruption that
  // manifested a few instructions later as the OOB trap. Clearing the entry
  // region too (below) makes "no entry is live afterwards" true for EVERY
  // consumer, lane-aware or not, restoring this function's own documented
  // contract — the lane clear alone only ever satisfied lane-aware readers.
  ctx.core.stdlib['__hash_reuse_eph'] = `(func $__hash_reuse_eph (param $old i64) (param $want i32) (result f64)
    (local $off i32) (local $cap i32)
    (if (i32.eq (call $__ptr_type (local.get $old)) (i32.const ${PTR.HASH}))
      (then
        (local.set $off (i32.wrap_i64 (i64.and (local.get $old) (i64.const ${LAYOUT.OFFSET_MASK}))))
        (local.set $cap (i32.load (i32.sub (local.get $off) (i32.const 4))))
        (if (i32.eq (local.get $cap) (i32.const -1))
          (then (local.set $off (call $__ptr_offset_fwd (local.get $off)))
                (local.set $cap (i32.load (i32.sub (local.get $off) (i32.const 4))))))
        (if (i32.ge_u (local.get $cap) (local.get $want))
          (then
            (global.set $__enumc_epoch (i32.add (global.get $__enumc_epoch) (i32.const 1)))
            (i32.store (i32.sub (local.get $off) (i32.const 8)) (i32.const 0))
            (memory.fill (local.get $off) (i32.const 0) (i32.mul (local.get $cap) (i32.const ${MAP_ENTRY + lane})))
            (return (call $__mkptr (i32.const ${PTR.HASH}) (i32.const 0) (local.get $off)))))))
    (call $__mkptr (i32.const ${PTR.HASH}) (i32.const 0)
      (call $__alloc_hdr_n (i32.const 0) (local.get $want) (i32.const ${MAP_ENTRY + lane}))))`

  ctx.core.stdlib['__hash_get_local'] = genLookupStrict('__hash_get_local', MAP_ENTRY, '$__str_hash', propEqG, PTR.HASH)
  ctx.core.stdlib['__hash_get_local_h'] = genLookup('__hash_get_local_h', MAP_ENTRY, null, propEqG, PTR.HASH)
  // The same lookup with a miss reported as TOMB_NAN (never a stored value):
  // a durable receiver's runtime write of `undefined` lives in the global table
  // beside the init-time sidecar, and the newer entry wins whatever it holds
  // (__dyn_get_t_h), so a present `undefined` must read apart from a miss.
  ctx.core.stdlib['__hash_get_local_hm'] = genLookup('__hash_get_local_hm', MAP_ENTRY, null, propEqG, PTR.HASH, true, false, TOMB_NAN)
  ctx.core.stdlib['__hash_set_local_h'] = () => genUpsertStrictPrehashed('__hash_set_local_h', MAP_ENTRY, propEqG, PTR.HASH)
  // Thunked (not called eagerly) so genUpsertGrow's durableFwdLogIR reads
  // heapResetWat()'s FINAL declaration state — see collection.js's heapResetWat
  // comment; module load order isn't otherwise settled at the time this string
  // would eagerly evaluate (same reasoning as module/core.js's __obj_clone).
  ctx.core.stdlib['__hash_set_local'] = () => genUpsertGrow('__hash_set_local', MAP_ENTRY, '$__str_hash', propEqG, PTR.HASH, true, false, true)
  // A proven dictionary has no array resize, schema slot or property sidecar.
  // Keep argument evaluation before key conversion and return the assigned value.
  ctx.core.stdlib.__hash_set_value = () => `(func $__hash_set_value (param $obj i64) (param $key i64) (param $val i64) (result i64)
    ${requireReceiverWat('(local.get $obj)')}
    (drop (call $__hash_set_local (local.get $obj) (call $__to_key (local.get $key)) (local.get $val)))
    (local.get $val))`
  ctx.core.stdlib['__hash_slot'] = () => genUpsert('__hash_slot', MAP_ENTRY, '$__str_hash', propEqG, PTR.HASH, true, false, true)
  ctx.core.stdlib.__hash_lookup_slot = () => genLookup('__hash_lookup_slot', MAP_ENTRY, '$__str_hash', propEqG, PTR.HASH, 'slot')
  ctx.core.stdlib.__hash_hide = `(func $__hash_hide (param $props i64) (param $key i64) (param $mark i32)
    (local $slot i32)
    (local.set $slot (call $__hash_lookup_slot (local.get $props) (local.get $key)))
    (if (local.get $slot) (then (i32.store offset=4 (local.get $slot) (i32.or (i32.load offset=4 (local.get $slot)) (local.get $mark))))))`
  ctx.core.stdlib.__hash_hides = `(func $__hash_hides (param $props i64) (param $key i64) (result i32)
    (local $slot i32)
    (local.set $slot (call $__hash_lookup_slot (local.get $props) (local.get $key)))
    (if (result i32) (local.get $slot)
      (then (i32.eq (i32.load offset=4 (local.get $slot)) (i32.const ${HIDDEN_PROPERTY_SEQ}))) (else (i32.const 0))))`
  ctx.core.stdlib['__hash_slot_eph'] = () => genEphemeralSlotUpsert('__hash_slot_eph', MAP_ENTRY)
  ctx.core.stdlib['__hash_slot_eph_fixed'] = genEphemeralFixedSlot('__hash_slot_eph_fixed', MAP_ENTRY)
  // Tombstones an entry in a HASH (string keys). Returns 1 if found+deleted, 0 otherwise.
  // Used as the bucket-level primitive for __dyn_del.
  // (thunked: the reset's save reads whether the module has a reset mark, known once it links)
  ctx.core.stdlib['__hash_del_local'] = () => genDelete('__hash_del_local', MAP_ENTRY, '$__str_hash', propEqG, PTR.HASH)
  // Outer __dyn_props hash: keyed by object offset (i32 as f64 bits), value is per-object props hash.
  // Uses bit-hash + i64.eq — no string allocation for the unique integer key.
  ctx.core.stdlib['__ihash_get_local'] = genLookupStrict('__ihash_get_local', MAP_ENTRY, '$__map_hash', '(i64.eq (i64.load offset=8 (local.get $slot)) (local.get $key))', PTR.HASH)
  ctx.core.stdlib['__ihash_set_local'] = () => genUpsertGrow('__ihash_set_local', MAP_ENTRY, '$__map_hash', '(i64.eq (i64.load offset=8 (local.get $slot)) (local.get $key))', PTR.HASH, true)

  // Inline __ptr_offset (forwarding-aware) and __hash_get_local body — dyn_get is the
  // single hottest stdlib symbol in watr self-compile (~95M calls). props returned by
  // __ihash_get_local is always HASH (or NULL_NAN, filtered by __is_nullish), so the
  // inlined probe skips a redundant type check + bit unboxing per call.
  //
  // OBJECT receivers fall back to schema-aware slot lookup when __dyn_props has no
  // entry — covers polymorphic-receiver patterns (e.g. `let o = w?n():s()` with
  // structurally distinct schemas) where receiver schemaId is unknown at compile
  // time but lives at runtime in the NaN-box aux bits. Gated on schema name table
  // presence (lifted in compile.js whenever __dyn_get is included). Static-shape
  // monomorphic OBJECTs hit the compile-time slot read path and never reach here.
  // Wrapped in a factory: `ctx.schema.list.length` is observed at template
  // expansion time, after all schemas have been registered. Setting the
  // template at module-init froze hasSchemas to false and dropped the arm
  // for any schema registered later in the compile (the common case for
  // anonymous-literal arguments crossing call boundaries).
  // Types allocated via __alloc_hdr/__alloc_hdr_n (see core.js) reserve a 16-byte
  // header with a propsPtr slot at off-16: ARRAY, OBJECT, TYPED, SET, MAP. HASH is
  // its own storage (no sidecar — handled by its own dedicated arm). Every OTHER
  // type (STRING, CLOSURE, ATOM, BUFFER, REGEX, DATE, EXTERNAL, …) has NO such
  // slot — reading off-16 for one of them walks into whatever memory precedes it
  // (for a static/interned STRING literal, unrelated PRECEDING STATIC DATA) and
  // misreads it as a props pointer, occasionally matching the HASH tag by chance
  // and handing a garbage pointer to __hash_get_local_h → OOB trap. The ORIGINAL
  // (pre-durable-policy) code never had this gap: each header-type arm below
  // individually gated on its OWN type tag before ever touching off-16. The
  // durable-receiver policy's sidecar-check (__dyn_get_t_h, __dyn_del) must gate
  // on this SAME explicit set, not the broader "not HASH" the global-table probe
  // uses (that probe is a safe opaque off-keyed hash lookup for any type).
  //
  // TYPED is NOT uniformly header-carrying: only an OWNED typed array (aux&8==0)
  // is allocated via __alloc_hdr_n and gets a real propsPtr@-16 slot (module/
  // typedarray.js's copyFromTyped/plain-length ctor arms, core.js's TYPED-OWNED
  // region arm). A VIEW (aux&8, e.g. `new T(buf, off, len)` or `.subarray()`) is
  // a bare 16-byte descriptor allocated via plain `__alloc(16)` (layout-kinds.js
  // regionArmTyped's own doc: "[0]byteLen [4]dataOff [8]rootOff [12]reserved",
  // no header) — off-16 of a VIEW's descriptor is whatever memory happened to
  // precede it in the bump arena, NOT a props slot. Treating it as one (the
  // original bug here) both misreads garbage as a props pointer AND, on write,
  // clobbers 8 bytes of unrelated heap data with a props-hash pointer — observed
  // natively as a deterministic `memory access out of bounds` a few stores later
  // (.work/evidence.md §Region arena, __region_relocate_props durable dyn-props
  // WRITE-path root cause). A VIEW must fall through to the global $__dyn_props
  // table (keyed by offset) exactly like CLOSURE/shifted-ARRAY/static-OBJECT do.
  const hasPropsSidecarWat = (typeExpr, objExpr) =>
    `(i32.or (i32.eq ${typeExpr} (i32.const ${PTR.ARRAY}))
       (i32.or ${bareOn() ? `(i32.and (i32.eq ${typeExpr} (i32.const ${PTR.OBJECT})) ${headedWat(objExpr)})` : `(i32.eq ${typeExpr} (i32.const ${PTR.OBJECT}))`}
         (i32.or (i32.and (i32.eq ${typeExpr} (i32.const ${PTR.TYPED}))
                           (i32.eqz (i32.and (call $__ptr_aux ${objExpr}) (i32.const 8))))
           (i32.or (i32.eq ${typeExpr} (i32.const ${PTR.SET}))
                   (i32.eq ${typeExpr} (i32.const ${PTR.MAP}))))))`
  // Reads, writes, presence and deletion share one schema search. With the
  // canonical SSO invariant, a short query needs only bit comparisons: decide
  // that once outside the scan. Canonical interned pairs also compare by bits;
  // slices, host strings and JSON-created schema rows retain content equality.
  // `__schema_slot_h` takes the key's hash from a caller that holds it (the
  // prehashed read bodies); `__schema_slot` hashes the key itself.
  // The index probe joins only a program that lays one out (start-fn.js:
  // speed mode, a schema of eight or more keys), observed at template
  // expansion so the schema list is final.
  const schemaSlotBody = (name, hashed) => { const indexed = !lean && ctx.schema.list.some(keys => keys.length >= 8); return `(func $${name} (param $obj i64) (param $key i64) ${hashed ? '(param $h i32)' : ''} (result i32)
    (local $off i32) (local $n i32) (local $i i32) (local $canonical i32) (local $stored i64)
    (local $sid i32) ${indexed ? `(local $ix i32) ${hashed ? '' : '(local $h i32)'} (local $mask i32) (local $e i64) (local $s i32)` : ''}
    (local.set $sid (i32.wrap_i64 (i64.and (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK}))))
    (local.set $off (i32.wrap_i64 (i64.load (i32.add (global.get $__schema_tbl) (i32.shl (local.get $sid) (i32.const 3))))))
    (local.set $n (i32.load (i32.sub (local.get $off) (i32.const 8))))
    ${!indexed ? '' : `
    ;; The schema's key index (start-fn.js): hash the key once, probe by hash,
    ;; confirm the slot's key. A schema without an index keeps the scan below.
    (if (i32.and (i32.ne (global.get $__schema_idx) (i32.const 0)) ${hasSchemaRow('(local.get $sid)')}) (then
      (local.set $ix (i32.wrap_i64 (i64.load (i32.add (global.get $__schema_idx) (i32.shl (local.get $sid) (i32.const 3))))))
      (if (local.get $ix) (then
        (local.set $ix (i32.add (global.get $__schema_idx) (local.get $ix)))
        ${hashed ? '' : '(local.set $h (call $__str_hash (local.get $key)))'}
        (local.set $mask (i32.sub (i32.wrap_i64 (i64.load (local.get $ix))) (i32.const 1)))
        (local.set $i (i32.and (local.get $h) (local.get $mask)))
        (block $miss (loop $probe
          (local.set $e (i64.load offset=8 (i32.add (local.get $ix) (i32.shl (local.get $i) (i32.const 3)))))
          (br_if $miss (i64.eqz (local.get $e)))
          (if (i32.eq (i32.wrap_i64 (local.get $e)) (local.get $h))
            (then
              (local.set $s (i32.wrap_i64 (i64.shr_u (local.get $e) (i64.const 32))))
              (local.set $stored (i64.load (i32.add (local.get $off) (i32.shl (local.get $s) (i32.const 3)))))
              (if (i32.or (i64.eq (local.get $stored) (local.get $key)) (call $__key_eq (local.get $stored) (local.get $key)))
                (then (return (local.get $s))))))
          (local.set $i (i32.and (i32.add (local.get $i) (i32.const 1)) (local.get $mask)))
          (br $probe)))
        (return (i32.const -1))))))`}
    ${ctx.features.sso && !lean ? `
    (if (i64.ne (i64.and (local.get $key) (i64.const ${SSO_BIT_I64})) (i64.const 0))
      (then
        (block $shortDone (loop $short
          (br_if $shortDone (i32.ge_u (local.get $i) (local.get $n)))
          (if (i64.eq (i64.load (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 3)))) (local.get $key))
            (then (return (local.get $i))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $short)))
        (return (i32.const -1))))` : ''}
    ${!lean ? `(local.set $canonical (i32.eq
      (i32.and (i32.wrap_i64 (i64.shr_u (local.get $key) (i64.const ${LAYOUT.AUX_SHIFT})))
        (i32.const ${LAYOUT.SSO_BIT | LAYOUT.SLICE_BIT | STR_INTERN_BIT})) (i32.const ${STR_INTERN_BIT})))` : ''}
    (block $done (loop $scan
      (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
      (local.set $stored (i64.load (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 3)))))
      ${!lean ? `
      (if (i64.eq (local.get $stored) (local.get $key)) (then (return (local.get $i))))
      (if (i32.eqz (i32.and (local.get $canonical)
            (i32.eq (i32.and (i32.wrap_i64 (i64.shr_u (local.get $stored) (i64.const ${LAYOUT.AUX_SHIFT})))
              (i32.const ${LAYOUT.SSO_BIT | LAYOUT.SLICE_BIT | STR_INTERN_BIT})) (i32.const ${STR_INTERN_BIT}))))
        (then` : ''}
          (if (call $__key_eq (local.get $stored) (local.get $key))
            (then (return (local.get $i))))
      ${!lean ? '))' : ''}
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $scan)))
    (i32.const -1))` }
  // Whether a layout's slot holds a BigInt in its bits (module/schema.js slotBits): what the runtime's own reader and
  // writer of a slot, which know the object alone, ask. Linked where the program has such a slot.
  ctx.core.stdlib.__schema_bits = () => `(func $__schema_bits (param $obj i64) (param $slot i32) (result i32)
    (local.set $slot (i32.or (local.get $slot) (i32.shl (i32.and (i32.wrap_i64 (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.AUX_SHIFT}))) (i32.const ${LAYOUT.AUX_MASK})) (i32.const 16))))
    ${bitSlots().map(at => `(i32.eq (local.get $slot) (i32.const ${at}))`).reduce((a, b) => `(i32.or ${a} ${b})`, '(i32.const 0)')})`
  // Only compile-time schema slots can be raw Numbers, or BigInts in their bits. Runtime schemas use
  // ordinary generic storage; callers have already validated the slot index.
  ctx.core.stdlib.__schema_value = () => {
    const boxed = bitSlots().length ? `(if (call $__schema_bits (local.get $obj) (local.get $slot))
        (then (return (i64.reinterpret_f64 (call $__box_bigint (f64.reinterpret_i64 (local.get $value)))))))` : ''
    const n = ctx.schema.list.length, rows = [], offsets = new Uint32Array(n)
    let size = n * 4
    for (let sid = 0; sid < n; sid++) {
      const keys = ctx.schema.list[sid], row = new Uint8Array(Math.ceil(keys.length / 8))
      let any = false
      for (let i = 0; i < keys.length; i++) if (ctx.summary?.fieldKind(sid, keys[i]) === NUMBER) {
        row[i >> 3] |= 1 << (i & 7); any = true
      }
      if (any) { offsets[sid] = size; size += row.length; rows.push(row) }
    }
    if (!rows.length) return `(func $__schema_value (param $obj i64) (param $slot i32) (param $value i64) (result i64)
      ${boxed}
      (local.get $value))`
    const bytes = new Uint8Array(size), data = new DataView(bytes.buffer)
    for (let i = 0; i < n; i++) data.setUint32(i * 4, offsets[i], true)
    let at = n * 4
    for (const row of rows) { bytes.set(row, at); at += row.length }
    ctx.runtime.schemaNumberTable = bytes
    return `(func $__schema_value (param $obj i64) (param $slot i32) (param $value i64) (result i64)
      (local $sid i32) (local $row i32) (local $f f64)
      ${boxed}
      (local.set $f (f64.reinterpret_i64 (local.get $value)))
      (if (f64.eq (local.get $f) (local.get $f)) (then (return (local.get $value))))
      (local.set $sid (i32.and (i32.wrap_i64 (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.AUX_SHIFT}))) (i32.const ${LAYOUT.AUX_MASK})))
      (if (i32.ge_u (local.get $sid) (i32.const ${n})) (then (return (local.get $value))))
      (local.set $row (i32.load (i32.add (global.get $__schema_number) (i32.shl (local.get $sid) (i32.const 2)))))
      (if (local.get $row) (then
        (if (i32.and (i32.load8_u (i32.add (i32.add (global.get $__schema_number) (local.get $row)) (i32.shr_u (local.get $slot) (i32.const 3))))
              (i32.shl (i32.const 1) (i32.and (local.get $slot) (i32.const 7))))
          (then (return (i64.const ${nanPrefixHex()}))))))
      (local.get $value))`
  }
  ctx.core.stdlib['__schema_slot'] = () => schemaSlotBody('__schema_slot', false)
  ctx.core.stdlib['__schema_slot_h'] = () => schemaSlotBody('__schema_slot_h', true)
  // Whether `key` names a slot of an OBJECT's layout that the layout's
  // own-name view leaves out (module/schema.js enumView): a slot that is no
  // own property (a promise's state, a class's member), or the name of an
  // accessor whose slots are (a class's). The view table is
  // declared where the probe is emitted, before start-fn builds the tables.
  ctx.core.stdlib['__own_lacks'] = () => {
    if (!ctx.scope.globals.has('__schema_tbl')) declGlobal('__schema_tbl', 'i32')
    const held = '(call $__keys_have (i64.load (i32.add (global.get $__schema_tbl) (i32.shl (local.get $sid) (i32.const 3)))) (local.get $key))'
    return `(func $__own_lacks (param $obj i64) (param $key i64) (result i32)
    (local $sid i32) (local $row i32)
    (if (i32.ne (call $__ptr_type (local.get $obj)) (i32.const ${PTR.OBJECT})) (then (return (i32.const 0))))
    (if (i32.eqz (global.get $__schema_own_view)) (then (return (i32.const 0))))
    (local.set $sid (i32.wrap_i64 (i64.and (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK}))))
    (if (i32.eqz ${hasSchemaRow('(local.get $sid)')}) (then (return (i32.const 0))))
    (local.set $row (i32.add (global.get $__schema_own_view) (i32.shl (local.get $sid) (i32.const 4))))
    (if (i64.eqz (i64.load (local.get $row))) (then (return (i32.const 0))))
    ${ctx.transform.open ? `;; (what an object linked to a prototype has of its class stands there: module/collection/linked.js)
    (if (i64.ne (call $__link (local.get $obj)) (i64.const ${UNDEF_NAN})) (then (return (i32.const 0))))` : ''}
    (if (i32.eqz (call $__is_str_key (local.get $key))) (then (local.set $key (call $__to_key (local.get $key)))))
    (i32.and
      ${hidesAccessors() ? `(i32.or ${held} (i64.ge_s (call $__view_find (local.get $obj) (local.get $key)) (i64.const 0)))` : held}
      (i32.eqz (call $__keys_have (i64.load (local.get $row)) (local.get $key)))))`
  }
  // Whether the boxed array of keys `keys` holds `key`.
  ctx.core.stdlib['__keys_have'] = `(func $__keys_have (param $keys i64) (param $key i64) (result i32)
    (local $at i32) (local $n i32) (local $i i32)
    (local.set $at (i32.wrap_i64 (local.get $keys)))
    (local.set $n (i32.load (i32.sub (local.get $at) (i32.const 8))))
    (block $done (loop $scan
      (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
      (if (call $__key_eq (i64.load (i32.add (local.get $at) (i32.shl (local.get $i) (i32.const 3)))) (local.get $key))
        (then (return (i32.const 1))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $scan)))
    (i32.const 0))`
  // A computed key naming an object literal's accessor (module/schema.js
  // enumView) misses the schema search, whose rows hold the accessor's slots
  // `x__get`/`x__set`: the layout's property view (start-fn.js) lists it
  // by name. `__view_find` answers the view entry of `key` on an OBJECT (its
  // map number, object.js viewRowIR), -1 where the layout has no view or no
  // such key; `__view_get` reads through the getter (undefined for a setter
  // alone; TOMB where `key` names no accessor); `__view_set` stores through the
  // setter and answers whether `key` names an accessor (a getter alone throws,
  // as in strict code). An accessor whose slots a deriving class
  // emptied for a member of another kind (jzify/classes.js emptySlot) is none,
  // and a half of one whose slot was emptied is not called.
  const mayBeEmpty = () => ctx.transform.emptiedAccessors?.size > 0
  // A view entry `$e`: its slot (the low 24 bits), its kind, its setter's slot (bits 26 on, + 1); and what a slot holds.
  const VIEW_SLOT = '(i32.and (i32.wrap_i64 (local.get $e)) (i32.const 0xffffff))'
  const VIEW_KIND = '(i32.and (i32.shr_u (i32.wrap_i64 (local.get $e)) (i32.const 24)) (i32.const 3))'
  const VIEW_SETTER = '(i32.sub (i32.wrap_i64 (i64.shr_u (local.get $e) (i64.const 26))) (i32.const 1))'
  const viewSlotWat = (slot) => `(f64.load (i32.add (i32.wrap_i64 (i64.and (local.get $obj) (i64.const ${LAYOUT.OFFSET_MASK}))) (i32.shl ${slot} (i32.const 3))))`
  const heldHalf = (test, slot) => mayBeEmpty() ? `(if (result i32) ${test} (then (i64.ne (i64.reinterpret_f64 ${viewSlotWat(slot)}) (i64.const ${UNDEF_NAN}))) (else (i32.const 0)))` : test
  ctx.core.stdlib['__view_find'] = () => {
    // Closure classes hide accessor slots from enumeration, not property reads.
    const table = accessorTable()
    if (!ctx.scope.globals.has(table)) declGlobal(table, 'i32')
    return `(func $__view_find (param $obj i64) (param $key i64) (result i64)
    (local $row i32) (local $keys i32) (local $n i32) (local $i i32) (local $e i64)
    ${ctx.types.anyDelete ? '(local $off i32) (local $slot i32) (local $dmask i32) (local $val i64)' : ''}
    (if (i32.eqz (global.get $${table})) (then (return (i64.const -1))))
    (if (i32.eqz ${hasSchemaRow(`(i32.wrap_i64 (i64.and (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK})))`)}) (then (return (i64.const -1))))
    (local.set $row (i32.add (global.get $${table}) (i32.shl
      (i32.wrap_i64 (i64.and (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK})))
      (i32.const 4))))
    (if (i64.eqz (i64.load (local.get $row))) (then (return (i64.const -1))))
    (local.set $keys (i32.wrap_i64 (i64.and (i64.load (local.get $row)) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $n (i32.load (i32.sub (local.get $keys) (i32.const 8))))
    (block $done (loop $scan
      (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
      (if (call $__key_eq (i64.load (i32.add (local.get $keys) (i32.shl (local.get $i) (i32.const 3)))) (local.get $key))
        (then
          (local.set $e (i64.trunc_f64_u (f64.load (i32.add
            (i32.wrap_i64 (i64.and (i64.load offset=8 (local.get $row)) (i64.const ${LAYOUT.OFFSET_MASK})))
            (i32.shl (local.get $i) (i32.const 3))))))
          ${ctx.types.anyDelete ? `;; a deleted accessor is gone (__view_del)
          (local.set $off (i32.wrap_i64 (i64.and (local.get $obj) (i64.const ${LAYOUT.OFFSET_MASK}))))
          (local.set $slot (i32.and (i32.wrap_i64 (local.get $e)) (i32.const 0xffffff)))
          (local.set $dmask ${deletedMaskWat('$off', headedWat('(local.get $obj)'))})
          (local.set $val (i64.load (i32.add (local.get $off) (i32.shl (local.get $slot) (i32.const 3)))))
          (if ${deletedSlotWat('$dmask', '$slot', '$val')} (then (return (i64.const -1))))` : ''}
          ${mayBeEmpty() ? `(if (i32.and (i32.ne ${VIEW_KIND} (i32.const ${ENUM_DATA})) (i32.and
            (i64.eq (i64.reinterpret_f64 ${viewSlotWat(VIEW_SLOT)}) (i64.const ${UNDEF_NAN}))
            (if (result i32) (i64.eqz (i64.shr_u (local.get $e) (i64.const 26))) (then (i32.const 1))
              (else (i64.eq (i64.reinterpret_f64 ${viewSlotWat(VIEW_SETTER)}) (i64.const ${UNDEF_NAN}))))))
            (then (return (i64.const -1))))` : ''}
          (return (local.get $e))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $scan)))
    (i64.const -1))`
  }
  ctx.core.stdlib['__view_get'] = () => `(func $__view_get (param $obj i64) (param $key i64) (result i64)
    (local $e i64) (local $w i32)
    (local.set $e (call $__view_find (local.get $obj) (local.get $key)))
    (local.set $w ${VIEW_KIND})
    (if (i32.or (i64.lt_s (local.get $e) (i64.const 0)) (i32.eq (local.get $w) (i32.const ${ENUM_DATA})))
      (then (return (i64.const ${TOMB_NAN}))))
    (if ${heldHalf(`(i32.eq (local.get $w) (i32.const ${ENUM_GET}))`, VIEW_SLOT)}
      (then (return (i64.reinterpret_f64 (call $${ACCESSOR_CALL}
        ${viewSlotWat(VIEW_SLOT)}
        (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (i64.const ${UNDEF_NAN})))))))
    (i64.const ${UNDEF_NAN}))`
  ctx.core.stdlib['__view_set'] = () => `(func $__view_set (param $obj i64) (param $key i64) (param $val i64) (result i32)
    (local $e i64) (local $s i32)
    (local.set $e (call $__view_find (local.get $obj) (local.get $key)))
    (if (i32.or (i64.lt_s (local.get $e) (i64.const 0)) (i32.eqz ${VIEW_KIND}))
      (then (return (i32.const 0))))
    (local.set $s (i32.wrap_i64 (i64.shr_u (local.get $e) (i64.const 26))))
    (if ${heldHalf('(local.get $s)', VIEW_SETTER)} (then (drop (call $${ACCESSOR_CALL}
      ${viewSlotWat(VIEW_SETTER)}
      (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (local.get $val)))) (return (i32.const 1))))
    (call $${throwCodeName(ctx, ERR.GETTER_ONLY)}) (unreachable))`
  // `delete o[k]` of an accessor: both its slots read undefined and are marked
  // deleted (layout.js); answers whether `key` names one.
  ctx.core.stdlib['__view_del'] = () => `(func $__view_del (param $obj i64) (param $key i64) (result i32)
    (local $e i64) (local $off i32) (local $s i32)
    (local.set $e (call $__view_find (local.get $obj) (local.get $key)))
    (if (i32.or (i64.lt_s (local.get $e) (i64.const 0)) (i32.eqz ${VIEW_KIND}))
      (then (return (i32.const 0))))
    (local.set $off (i32.wrap_i64 (i64.and (local.get $obj) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $s ${VIEW_SLOT})
    ${durableMaskSnapIR('off', 's')}
    (i64.store (i32.add (local.get $off) (i32.shl (local.get $s) (i32.const 3))) (i64.const ${UNDEF_NAN}))
    ${markDeletedSlotWat('$off', '$s', true, headedWat('(local.get $obj)'))}
    (local.set $s (i32.wrap_i64 (i64.shr_u (local.get $e) (i64.const 26))))
    (if (local.get $s) (then
      (local.set $s (i32.sub (local.get $s) (i32.const 1)))
      ${durableMaskSnapIR('off', 's')}
      (i64.store (i32.add (local.get $off) (i32.shl (local.get $s) (i32.const 3))) (i64.const ${UNDEF_NAN}))
      ${markDeletedSlotWat('$off', '$s', true, headedWat('(local.get $obj)'))}))
    (i32.const 1))`
  // Whether an OBJECT's layout has a view (__schema_view).
  ctx.core.stdlib['__view_has'] = () => {
    if (!ctx.scope.globals.has('__schema_view')) declGlobal('__schema_view', 'i32')
    return `(func $__view_has (param $obj i64) (result i32)
    (if (result i32) (i32.or (i32.eqz (global.get $__schema_view)) (i32.eqz ${hasSchemaRow(`(i32.wrap_i64 (i64.and (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK})))`)})) (then (i32.const 0))
      (else (i64.ne (i64.load (i32.add (global.get $__schema_view) (i32.shl
        (i32.wrap_i64 (i64.and (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK})))
        (i32.const 4)))) (i64.const 0)))))`
  }
  // An object with an object literal's accessor copied as data (a spread of an
  // unknown source, structuredClone: core.js __obj_clone, __sclone_rec; the host,
  // interop.js decoding such an object, through the export): a
  // dictionary of its view's keys, each value read once (the getter's result,
  // undefined for a setter alone), then the keys a write added after the
  // literal, from its sidecar, in insertion order. A deleted field stays absent.
  // Bits in and out: the host passes a pointer as an i64, which keeps its payload.
  ctx.core.stdlib['__view_data'] = `(func $__view_data (export "__jz_view_data") (param $bits i64) (result i64)
    (call $__view_copy (local.get $bits) (i32.const 1)))`
  ctx.core.stdlib['__view_copy'] = () => `(func $__view_copy (param $bits i64) (param $symbols i32) (result i64)
    (local $hash i32) (local $out i64) (local $side i64) (local $global i64) (local $key i64)
    (local $row i32) (local $keys i32) (local $map i32) (local $n i32) (local $i i32)
    (local $w i32) (local $off i32) (local $h i64) (local $val i64) (local $props i64) (local $poff i32) (local $slot i32)
    ${ctx.types.anyDelete ? '(local $dmask i32)' : ''}
    (local.set $off (i32.wrap_i64 (i64.and (local.get $bits) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $row (i32.add (global.get $__schema_view) (i32.shl
      (i32.wrap_i64 (i64.and (i64.shr_u (local.get $bits) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK})))
      (i32.const 4))))
    (local.set $keys (i32.wrap_i64 (i64.and (i64.load (local.get $row)) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $map (i32.wrap_i64 (i64.and (i64.load offset=8 (local.get $row)) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $n (i32.load (i32.sub (local.get $keys) (i32.const 8))))
    ${ctx.types.anyDelete ? `(local.set $dmask ${deletedMaskWat('$off', headedWat('(local.get $bits)'))})` : ''}
    (local.set $side (call $__obj_props (local.get $bits) (i32.const 0)))
    (local.set $global (call $__obj_props (local.get $bits) (i32.const 1)))
    (local.set $h (i64.reinterpret_f64 (call $__hash_new)))
    (block $vd (loop $vl
      (br_if $vd (i32.ge_u (local.get $i) (local.get $n)))
      (local.set $w (i32.wrap_i64 (i64.trunc_f64_u (f64.load (i32.add (local.get $map) (i32.shl (local.get $i) (i32.const 3)))))))
      (local.set $slot (i32.and (local.get $w) (i32.const 0xffffff)))
      (local.set $val (i64.load (i32.add (local.get $off) (i32.shl (local.get $slot) (i32.const 3)))))
      (if ${ctx.types.anyDelete ? `(i32.eqz ${deletedSlotWat('$dmask', '$slot', '$val')})` : '(i32.const 1)'} (then
        (local.set $key (i64.load (i32.add (local.get $keys) (i32.shl (local.get $i) (i32.const 3)))))
        (local.set $hash (call $__str_hash (local.get $key)))
        ;; A reinserted schema property takes its order from its sidecar record.
        (if (i32.eqz (i32.or
            (if (result i32) (i64.eqz (local.get $side)) (then (i32.const 0))
              (else (i64.ne (call $__hash_get_local_hm (local.get $side) (local.get $key) (local.get $hash)) (i64.const ${TOMB_NAN}))))
            (if (result i32) (i64.eqz (local.get $global)) (then (i32.const 0))
              (else (i64.ne (call $__hash_get_local_hm (local.get $global) (local.get $key) (local.get $hash)) (i64.const ${TOMB_NAN}))))))
          (then (local.set $h (call $__hash_set_local (local.get $h) (local.get $key) (i64.const ${UNDEF_NAN})))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $vl)))
    ;; then the properties outside the layout: the header's, then the table's
    ;; (__obj_props), a later value replacing an earlier one in place
    (local.set $w (i32.const 0))
    (block $pd (loop $pl
      (br_if $pd (i32.gt_u (local.get $w) (i32.const 1)))
      (local.set $props (call $__obj_props (local.get $bits) (local.get $w)))
      (if (i64.ne (local.get $props) (i64.const 0)) (then
        (local.set $poff (call $__ptr_offset (local.get $props)))
        (local.set $map (if (result i32) (local.get $symbols)
          (then (call $__own_order (local.get $poff) (i32.load (i32.sub (local.get $poff) (i32.const 4))) (i32.const 24)))
          (else (call $__prop_order (local.get $poff) (i32.load (i32.sub (local.get $poff) (i32.const 4))) (i32.const 24)))))
        (local.set $n (global.get $__coll_order_n))
        (local.set $i (i32.const 0))
        (block $sd (loop $sl
          (br_if $sd (i32.ge_u (local.get $i) (local.get $n)))
          (local.set $slot (i32.load (i32.add (local.get $map) (i32.shl (local.get $i) (i32.const 2)))))
          (local.set $h (call $__hash_set_local (local.get $h) (i64.load offset=8 (local.get $slot)) (i64.const ${UNDEF_NAN})))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $sl)))))
      (local.set $w (i32.add (local.get $w) (i32.const 1)))
      (br $pl)))
    ;; The complete key snapshot precedes every getter. Recheck presence and Get
    ;; by key: earlier getters can delete/reinsert slots or grow property tables.
    (local.set $poff (call $__ptr_offset (local.get $h)))
    (local.set $map (call $__own_order (local.get $poff) (i32.load (i32.sub (local.get $poff) (i32.const 4))) (i32.const 24)))
    (local.set $n (global.get $__coll_order_n))
    (local.set $i (i32.const 0))
    (local.set $out (i64.reinterpret_f64 (call $__hash_new)))
    (block $done (loop $read
      (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
      (local.set $slot (i32.load (i32.add (local.get $map) (i32.shl (local.get $i) (i32.const 2)))))
      (local.set $val (i64.load offset=8 (local.get $slot)))
      (local.set $hash (call $__str_hash (local.get $val)))
      (if (i64.ne (call $__dyn_get_t_hm (local.get $bits) (local.get $val) (i32.const ${PTR.OBJECT}) (local.get $hash)) (i64.const ${TOMB_NAN}))
        (then (local.set $out (call $__hash_set_local (local.get $out) (local.get $val)
          (call $__dyn_get_t_h (local.get $bits) (local.get $val) (i32.const ${PTR.OBJECT}) (local.get $hash))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $read)))
    (local.get $out))`
  // The schema arm of a dynamic read, FIRST for an OBJECT receiver: a schema
  // field lives in its slot only (buildObjectSchemaSetArm's invariant), so a
  // read of a schema key is the slot and never probes a sidecar. A deleted
  // field keeps undefined in its slot (every static read of the slot is JS's
  // `o.a` after `delete`) and its absence in the object's header: the OBJECT
  // `len` word, unused otherwise (`__alloc_hdr(0, cap)`, `__len` answers 0
  // for an OBJECT without reading it), is a deleted-slot mask (layout.js
  // deletedSlotWat). The presence probe (`presence`) reads a marked slot as a
  // miss and any other slot, undefined included, as present: `'a' in {a:
  // undefined}`.
  // (the slot feeds the reading site's inline cache, optimize/devirt.js, which `__clear` empties as it reissues the ids JSON.parse registered)
  const icFound = `(global.set $__ic_found_slot (local.get $idx))
               (global.set $__ic_found_hi (i64.and (local.get $obj) (i64.const ${OBJECT_SCHEMA_HI_MASK})))
               `
  const buildObjectSchemaArm = (presence = false, absent = presence) => (ctx.schema.list.length > 0 || ctx.core.includes.has('__jp_obj')) ? `
    (if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.OBJECT}))
                 (i32.ne (global.get $__schema_tbl) (i32.const 0)))
      (then
        (local.set $idx (call $__schema_slot_h (local.get $obj) (local.get $key) (local.get $h)))
        (if (i32.ge_s (local.get $idx) (i32.const 0))
          (then ${!presence && !absent
            ? `${lean ? '' : icFound}
               (return (call $__schema_value (local.get $obj) (local.get $idx) (i64.load (i32.add (local.get $off) (i32.shl (local.get $idx) (i32.const 3))))))`
            : `${presence || lean ? '' : icFound}(local.set $val (call $__schema_value (local.get $obj) (local.get $idx) (i64.load (i32.add (local.get $off) (i32.shl (local.get $idx) (i32.const 3))))))
               (local.set $dmask ${deletedMaskWat('$off', headedWat('(local.get $obj)'))})
               (return (select (i64.const ${TOMB_NAN}) (local.get $val) ${deletedSlotWat('$dmask', '$idx', '$val')}))`}))
        ${!viewsOn() ? '' : !presence ? `
        (local.set $val (call $__view_get (local.get $obj) (local.get $key)))
        (if (i64.ne (local.get $val) (i64.const ${TOMB_NAN})) (then (return (local.get $val))))`
          : `(if (i64.ge_s (call $__view_find (local.get $obj) (local.get $key)) (i64.const 0))
          (then (return (i64.const ${UNDEF_NAN}))))`}))` : ''
  // Same lazy-gating story as buildObjectSchemaArm above — observed at
  // template-expansion time so schemas registered later in the compile
  // still pull the arm in.
  const buildObjectSchemaSetLocals = () => (ctx.schema.list.length > 0 || ctx.core.includes.has('__jp_obj'))
    ? `(local $idx i32) ${ctx.types.anyDelete ? '(local $reinsert i32) (local $dmask i32) (local $oldval i64)' : ''}`
    : ''
  // Schema slots own field values. Ordinary writes return after updating the
  // slot; only delete/reinsert falls through to the property table, recording
  // the key's new insertion position. Enumeration reads such a record's value
  // from the schema slot, so subsequent writes need no mirrored payload.
  const buildObjectSchemaSetArm = () => (ctx.schema.list.length > 0 || ctx.core.includes.has('__jp_obj')) ? `
    (if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.OBJECT}))
                 (i32.ne (global.get $__schema_tbl) (i32.const 0)))
      (then
        (local.set $idx (call $__schema_slot (local.get $obj) (local.get $key)))
        (if (i32.ge_s (local.get $idx) (i32.const 0))
          (then
            ${bitSlots().length ? `(if (call $__schema_bits (local.get $obj) (local.get $idx))
              (then (i64.store (i32.add (local.get $off) (i32.shl (local.get $idx) (i32.const 3))) (i64.load (i32.wrap_i64 (local.get $val))))
                (return (local.get $val))))` : ''}
            ${ctx.types.anyDelete ? `(local.set $dmask ${deletedMaskWat('$off', headedWat('(local.get $obj)'))})
            (local.set $oldval (i64.load (i32.add (local.get $off) (i32.shl (local.get $idx) (i32.const 3)))))
            (local.set $reinsert ${deletedSlotWat('$dmask', '$idx', '$oldval')})` : ''}
            ${durableObjSnapIR('off', 'val', 'idx')}${ctx.types.anyDelete && hasDurableReset() ? `
            ;; the mask changes where the store gives a deleted field back: saved then
            (if (local.get $reinsert) (then ${durableMaskSnapIR('off')}))` : ''}
            (i64.store (i32.add (local.get $off) (i32.shl (local.get $idx) (i32.const 3))) (local.get $val))
            ${markDeletedSlotWat('$off', '$idx', false, headedWat('(local.get $obj)'))}
            ${ctx.types.anyDelete ? `(if (i32.eqz (local.get $reinsert)) (then (return (local.get $val))))
            (global.set $__enumc_epoch (i32.add (global.get $__enumc_epoch) (i32.const 1)))` : '(return (local.get $val))'}))
        ${viewsOn() ? `(if (call $__view_set (local.get $obj) (local.get $key) (local.get $val)) (then (return (local.get $val))))` : ''}))` : ''

  // Canonical array-index parse of a string key: '0' | [1-9][0-9]{0,9} within
  // i32 range → the index, else -1. JS property semantics: a canonical numeric
  // string on an ARRAY receiver addresses the ELEMENT ('1' ≡ 1), so every
  // string-keyed dyn entry must classify before probing the props sidecar.
  // __char_at returns the true byte (0 only past the REAL length, which
  // $__str_length bounds first), so embedded-NUL keys can't false-match.
  ctx.core.stdlib['__str_arr_idx'] = stringIndexWat('__str_arr_idx', 2147483646)
  ctx.core.stdlib['__str_u32_idx'] = stringIndexWat('__str_u32_idx', 4294967294)
  ctx.core.stdlib['__typed_str_idx'] = stringIndexWat('__typed_str_idx', 2147483647)

  // A typed-array key is an element index, an invalid canonical numeric key
  // (-1), or an ordinary property (-2). The caller normalizes non-number
  // keys once and retains that string for the sidecar path as well.
  ctx.core.stdlib['__typed_key_idx'] = `(func $__typed_key_idx (param $key i64) (result i32)
    (local $i i32) (local $n f64)
    (local.set $n (f64.reinterpret_i64 (local.get $key)))
    (if (f64.eq (local.get $n) (local.get $n))
      (then
        (if (i32.or (f64.lt (local.get $n) (f64.const 0))
              (f64.ne (local.get $n) (f64.trunc (local.get $n)))) (then (return (i32.const -1))))
        (return (i32.trunc_sat_f64_s (local.get $n)))))
    (if (i32.eqz (call $__str_length (local.get $key))) (then (return (i32.const -2))))
    (local.set $i (call $__char_at (local.get $key) (i32.const 0)))
    (if (i32.and (i32.ge_u (i32.sub (local.get $i) (i32.const 48)) (i32.const 10))
          (i32.and (i32.ne (local.get $i) (i32.const 45))
            (i32.and (i32.ne (local.get $i) (i32.const 73)) (i32.ne (local.get $i) (i32.const 78)))))
      (then (return (i32.const -2))))
    (local.set $i (call $__typed_str_idx (local.get $key)))
    (if (i32.ge_s (local.get $i) (i32.const 0)) (then (return (local.get $i))))
    (if (i32.eqz (call $__key_eq (local.get $key)
          (i64.reinterpret_f64 (call $__ftoa (call $__to_num (local.get $key)) (i32.const 0) (i32.const 0)))))
      (then
        (if (i32.and (i32.eq (call $__str_length (local.get $key)) (i32.const 2))
              (i32.and (i32.eq (call $__char_at (local.get $key) (i32.const 0)) (i32.const 45))
                (i32.eq (call $__char_at (local.get $key) (i32.const 1)) (i32.const 48))))
          (then (return (i32.const -1))))
        (return (i32.const -2))))
    (i32.const -1))`
  ctx.core.stdlib['__dyn_get'] = `(func $__dyn_get (param $obj i64) (param $key i64) (result i64)
    (call $__dyn_get_t (local.get $obj) (local.get $key) (call $__ptr_type (local.get $obj))))`

  // Thin wrapper: ToPropertyKey the runtime key, hash it once, delegate to the
  // prehashed body. Constant-key call sites bypass this and call $__dyn_get_t_h
  // directly with strHashLiteral() (compile-time keys are already strings).
  // ToPropertyKey: a non-string key (number/bool/null/undefined) addresses the
  // same slot as its string form — o[97] ≡ o['97'] (JS spec). Writes stringify
  // (emit-assign's staticPropertyKey fold, __dyn_set below), so reads must too.
  // A string's code unit at a canonical index key ('ab'['1']) is read here, of a
  // key known at run time alone: a key the site names is never an index there
  // (module/core.js emitDynGetExprTyped routes one that is to this entry), so the
  // prehashed read below (__dyn_get_t_h) holds no index arm of a string, whose
  // unit past ASCII is a fresh string (__char_unit), and a named read allocates
  // nothing for it (memory.fixed proves by call graph).
  // (ToPropertyKey has one site, below, which the single-caller inliner takes
  // into the read: a second would keep `__to_key` a call on every Number key.)
  ctx.core.stdlib['__dyn_get_t'] = () => { const str = ctx.core.stdlib.__str_idx; return `(func $__dyn_get_t (param $obj i64) (param $key i64) (param $type i32) (result i64)
    ${str ? `(local $f f64) (local $i i32) (local $s i32)
    ;; A primitive string's nonnegative word index is already its property key.
    ;; The exact round trip accepts -0 as 0 and rejects fractions and saturation.
    (if (local.tee $s ${print(boxedPtrTypeEq(['f64.reinterpret_i64', ['local.get', '$obj']], PTR.STRING))})
      (then
        (local.set $f (f64.reinterpret_i64 (local.get $key)))
        (local.set $i (i32.trunc_sat_f64_s (local.get $f)))
        (if (i32.and (i32.ge_s (local.get $i) (i32.const 0))
              (f64.eq (f64.convert_i32_s (local.get $i)) (local.get $f)))
          (then (return (i64.reinterpret_f64 (call $__str_idx (local.get $obj) (local.get $i))))))))` : ''}
    ${ctx.linkDemand.typedProperties ? `(if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.TYPED}))
          (i32.and (f64.ne (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (local.get $obj)))
            (f64.eq (f64.reinterpret_i64 (local.get $key)) (f64.reinterpret_i64 (local.get $key)))))
      (then
        (if (f64.ne (f64.reinterpret_i64 (local.get $key)) (f64.trunc (f64.reinterpret_i64 (local.get $key))))
          (then (return (i64.const ${UNDEF_NAN}))))
        (return (i64.reinterpret_f64 (call $${ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx'}
          (local.get $obj) (i32.trunc_sat_f64_s (f64.reinterpret_i64 (local.get $key))))))))` : ''}
    (if (i32.eqz (call $__is_str_key (local.get $key)))
      (then (local.set $key (call $__to_key (local.get $key)))))
    ${str ? `;; a string's canonical index key, as its property key, reads the unit as the Number does
    (if (local.get $s)
      (then (if (call $__is_str_key (local.get $key))
        (then
          (local.set $i (call $__str_arr_idx (local.get $key)))
          (if (i32.lt_u (local.get $i) (call $__str_length (local.get $obj)))
            (then (return (i64.reinterpret_f64 (call $__str_idx (local.get $obj) (local.get $i))))))))))` : ''}
    (call $__dyn_get_t_h (local.get $obj) (local.get $key) (local.get $type) (call $__str_hash (local.get $key))))` }

  // The lookup chain, written once. `__dyn_get_t_h` answers a read (a miss is
  // undefined); `__dyn_get_t_hm` answers presence for `k in o` (a miss is
  // TOMB_NAN, never a stored value), so a present null or undefined field is
  // present. An OBJECT's schema arm comes first (buildObjectSchemaArm: the
  // slot is a schema field's only home); the probes below serve the keys
  // outside the schema. Each miss return is `${miss}`; the durable sidecar
  // probe takes the lookup whose own miss matches (`__hash_get_local_h` /
  // `_hm`).
  // `missNan` for none: a read's undefined or, for one that is asked whether there is a value too, TOMB, a value's own
  // bits otherwise; `presence` asks that alone, and gives some value for one there is.
  const dynGetBody = (name, missNan, sidecarGet, presence = missNan !== UNDEF_NAN) => {
    const absent = missNan !== UNDEF_NAN
    const miss = `(i64.const ${missNan})`
    // Whether the key's first code unit is a digit, read in place: an
    // identifier key skips the canonical index parse.
    const digitLead = `(if (result i32) (call $__is_str_key (local.get $key)) (then (i32.lt_u (i32.sub (if (result i32) (i64.ne (i64.and (local.get $key) (i64.const ${SSO_BIT_I64})) (i64.const 0))
              (then (i32.and (i32.wrap_i64 (local.get $key)) (i32.const 127)))
              (else (i32.load16_u (i32.wrap_i64 (i64.and (local.get $key) (i64.const ${LAYOUT.OFFSET_MASK})))))) (i32.const 48)) (i32.const 10))) (else (i32.const 0)))`
    // A string's canonical index key is present ('1' in Object('ab')); its read
    // is __dyn_get_t's, the one entry such a key reaches (above).
    let fallback = ctx.linkDemand.typedProperties ? `(if (result i64)
      (i32.eq (local.get $type) (i32.const ${PTR.TYPED}))
      (then (call $__typed_prop_get (local.get $obj) (local.get $key) (local.get $h) ${miss}))
      (else ${miss}))` : miss
    // A read of a derived class's static it does not hold itself reads its
    // base's, through the class's link (jzify/classes.js STATIC_BASE) as JS
    // reads it through the class's prototype, past the function's own
    // `length` (the arms below); a class with no link ends the walk, as does a
    // private name (`#x`), which is the declaring class's alone. Presence is
    // own (`hasOwnProperty`); `in` walks the links itself (__dyn_has_chain).
    if (!presence && ctx.linkDemand.staticBase) {
      const link = strHashLiteral(STATIC_BASE)
      const firstUnit = `(if (result i32) (i64.ne (i64.and (local.get $key) (i64.const ${SSO_BIT_I64})) (i64.const 0))
              (then (i32.and (i32.wrap_i64 (local.get $key)) (i32.const 127)))
              (else (i32.load16_u (i32.wrap_i64 (i64.and (local.get $key) (i64.const ${LAYOUT.OFFSET_MASK}))))))`
      fallback = `(block (result i64)
      (local.set $val (i64.const 0))
      (if (i32.and (i32.and (i32.eq (local.get $type) (i32.const ${PTR.CLOSURE})) (call $__is_str_key (local.get $key)))
            (i32.and (i32.ne ${firstUnit} (i32.const 35))
              (i32.or (i32.ne (local.get $h) (i32.const ${link})) (i32.eqz (call $__key_eq (local.get $key) (i64.const ${STATIC_BASE_SSO_I64}))))))
        (then (local.set $val (call $${name} (local.get $obj) (i64.const ${STATIC_BASE_SSO_I64}) (i32.const ${PTR.CLOSURE}) (i32.const ${link})))))
      (if (result i64) ${print(boxedPtrTypeEq(['f64.reinterpret_i64', ['local.get', '$val']], PTR.CLOSURE))}
        (then (call $${name} (local.get $val) (local.get $key) (i32.const ${PTR.CLOSURE}) (local.get $h)))
        (else ${fallback})))`
    }
    if (ctx.linkDemand.map || ctx.linkDemand.set) fallback = `(if (result i64)
      (i32.and (i32.or (i32.eq (local.get $type) (i32.const ${PTR.MAP})) (i32.eq (local.get $type) (i32.const ${PTR.SET})))
        (call $__key_eq (local.get $key) (i64.const ${SIZE_SSO_I64})))
      (then ${presence ? '(i64.const 0)' : '(i64.reinterpret_f64 (f64.convert_i32_u (call $__len (local.get $obj))))'})
      (else ${fallback}))`
    if (ctx.core.stdlib.__closure_length) fallback = `(if (result i64)
      (i32.and (i32.eq (local.get $type) (i32.const ${PTR.CLOSURE})) (call $__key_eq (local.get $key) (i64.const ${LENGTH_SSO_I64})))
      (then ${presence ? '(i64.const 0)' : '(i64.reinterpret_f64 (f64.convert_i32_u (call $__closure_length (local.get $obj))))'})
      (else ${fallback}))`
    if (!presence && ctx.schema.regexSids.size) fallback = `(block (result i64)
      (local.set $val (if (result i64) (i32.eq (local.get $type) (i32.const ${PTR.OBJECT}))
        (then (call $__regex_prop (local.get $obj) (local.get $key))) (else (i64.const ${TOMB_NAN}))))
      (if (result i64) (i64.ne (local.get $val) (i64.const ${TOMB_NAN}))
        (then (local.get $val)) (else ${fallback})))`
    const hasFallback = fallback !== miss
    // A record (collection/record.js): the value its layout holds for the key,
    // or, held by none, the read's miss after the sources it consults next.
    const recordArm = (orElse) => recordsOn() ? `(if ${isRecordWat('(local.get $props)')}
              (then
                (local.set $val (call $__rec_get (local.get $props) (local.get $key)))
                (if (i64.ne (local.get $val) (i64.const ${TOMB_NAN})) (then (return (local.get $val))))
                ${orElse}))` : ''
    return `(func $${name} (param $obj i64) (param $key i64) (param $type i32) (param $h i32) (result i64)
    (local $props i64) (local $off i32) (local $val i64)
    (local $poff i32) (local $pcap i32) (local $pend i32) (local $idx i32) (local $slot i32) (local $tries i32)
    ${absent ? '(local $dmask i32)' : ''}
    ;; Real-number receiver, f===f since pointers are NaN-boxed, has no props: bail
    ;; before treating its bits as a heap offset -- a number's own dot/bracket
    ;; read stays undefined, not OOB.
    (if (f64.eq (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (local.get $obj)))
      (then (return ${miss})))
    ;; STRING receiver + 'length' key → code-unit length directly. Strings are
    ;; primitives — they can never carry dyn props, yet an SSO string's packed
    ;; chars LOOK like a tiny durable heap offset, so \`op.length\` in a parser
    ;; loop (jessie: 1.96M reads/run, ~30% of runtime, causally measured by
    ;; probe-doubling) took the durable global-probe arm for nothing. One i64
    ;; compare: a runtime 'length' key is ALWAYS SSO (≤6 ASCII invariant), so
    ;; constant-vs-key bit equality is exact. Other keys fall through unchanged.
    ;; Form-proof: the const key at _h call sites may be DATA-INTERNED rather
    ;; than SSO, so bit-equality alone goes dead — gate on the prehashed key
    ;; hash (compile-time constant, zero cost) and confirm content via
    ;; __key_eq (SSO/heap-form agnostic).
    (if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.STRING}))
                 (i32.eq (local.get $h) (i32.const ${strHashLiteral('length')})))
      (then
        (if (call $__key_eq (local.get $key) (i64.const ${LENGTH_SSO_I64}))
          (then (return (i64.reinterpret_f64 (f64.convert_i32_s (call $__str_length (local.get $obj)))))))))
    ;; STRING receivers END here: strings are primitives — no dyn props, no
    ;; sidecar, no global-table entries (writes below drop, JS semantics), so
    ;; the probe chain can never produce a value. Method-name lookups on
    ;; unproven string receivers (cur.charCodeAt in a parser loop — jessie:
    ;; 1.38M reads/run, every one a guaranteed miss) made this the largest
    ;; single dyn sink after the array-index fix.
    (if (i32.eq (local.get $type) (i32.const ${PTR.STRING}))
      (then${presence ? `
        (if ${digitLead}
          (then
            (local.set $idx (call $__str_arr_idx (local.get $key)))
            (if (i32.lt_u (local.get $idx) (call $__str_length (local.get $obj)))
              (then (return (i64.const 0))))))` : ''}
        (return ${miss})))
    (local.set $off (i32.wrap_i64 (i64.and (local.get $obj) (i64.const ${LAYOUT.OFFSET_MASK}))))
    ${buildObjectSchemaArm(presence, absent)}
    ${ctx.linkDemand.typedProperties ? `(if (i32.eq (local.get $type) (i32.const ${PTR.TYPED}))
      (then
        ;; Reads only distinguish valid indices from property lookups. Invalid
        ;; canonical numeric keys cannot have sidecar entries: stores reject them.
        ;; Value readers own their bounds check; presence does not read an element.
        (local.set $idx (if (result i32) ${digitLead} (then (call $__typed_str_idx (local.get $key))) (else (i32.const -1))))
        (if (i32.ge_s (local.get $idx) (i32.const 0))
          (then
            ${absent ? `(if (i32.ge_u (local.get $idx) (call $__len (local.get $obj))) (then (return ${miss})))` : ''}
            (return ${presence ? '(i64.const 0)' : `(i64.reinterpret_f64 (call $${ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx'} (local.get $obj) (local.get $idx)))`})))))` : ''}

    ;; Nullish atoms have no receiver; reject before header or sidecar reads.
    ${requireReceiverWat('(local.get $obj)')}
    ;; CLOSURE with no env (offset 0): many function refs share offset 0, so key the
    ;; global __dyn_props hash on the function table index (negative — can't collide
    ;; with real heap/data offsets). Closures *with* env keep their unique env ptr.
    (if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.CLOSURE})) (i32.eqz (local.get $off)))
      (then (local.set $off (i32.sub (i32.const -1)
        (i32.wrap_i64 (i64.and (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK})))))))
    (if (i32.eq (local.get $type) (i32.const ${PTR.ARRAY}))
      (then
        (block $done
          (loop $follow
            (br_if $done (i32.lt_u (local.get $off) (i32.const 16)))
            ;; $__heap_end64 (i64), not i32.shl (memory.size) 16: at the wasm32 ceiling
            ;; (memory.size()==65536 pages), the i32 form overflows to exactly 0 —
            ;; see layout.js's followForwardingWat comment for the full account.
            (br_if $done (i64.gt_u (i64.extend_i32_u (local.get $off)) (global.get $__heap_end64)))
            (br_if $done (i32.ne (i32.load (i32.sub (local.get $off) (i32.const 4))) (i32.const -1)))
            (local.set $off (i32.load (i32.sub (local.get $off) (i32.const 8))))
            (br $follow)))
        ;; A runtime 'length' key reads the length, as the STRING arm above
        ;; (a constant one never gets here: the site reads it as \`.length\`).
        (if (i32.and (i32.eq (local.get $h) (i32.const ${strHashLiteral('length')})) (i32.ge_u (local.get $off) (i32.const 16)))
          (then
            (if (call $__key_eq (local.get $key) (i64.const ${LENGTH_SSO_I64}))
              (then (return ${presence ? '(i64.const 0)' : '(i64.reinterpret_f64 (f64.convert_i32_u (i32.load (i32.sub (local.get $off) (i32.const 8)))))'})))))
        ;; Canonical-index string key ('1' ≡ 1, JS array-index semantics) →
        ;; ELEMENT, not sidecar. This is the single string-keyed net covering
        ;; every read entry (dot, expr slow path, any, prehashed const keys):
        ;; __dyn_set routes such keys to elements, so the sidecar can never
        ;; hold them and an in-range miss is definitively undefined.
        ;; Inline first-char digit reject: identifier keys ('loc', 'length' —
        ;; the kernel-hot shape on array AST nodes) skip the parse call.
        (if (i32.and (i32.ge_u (local.get $off) (i32.const 16)) ${digitLead})
          (then
            (local.set $idx (call $__str_arr_idx (local.get $key)))
            (if (i32.ge_s (local.get $idx) (i32.const 0))
              (then
                (if (i32.lt_u (local.get $idx) (i32.load (i32.sub (local.get $off) (i32.const 8))))
                  (then ${absent && !presence ? `(if (i64.eq (i64.load (i32.add (local.get $off) (i32.shl (local.get $idx) (i32.const 3)))) (i64.const ${TOMB_NAN})) (then (return ${miss})))
                    ` : ''}(return ${presence ? '(i64.load (i32.add (local.get $off) (i32.shl (local.get $idx) (i32.const 3))))' : '(i64.reinterpret_f64 (call $__arr_value (f64.load (i32.add (local.get $off) (i32.shl (local.get $idx) (i32.const 3))))))'})))
                (return ${miss})))))))
    ;; DURABLE-RECEIVER POLICY: a receiver allocated at/below the post-init
    ;; high-water mark (__heap_reset) outlives _clear, but a sidecar CREATED
    ;; FOR IT AT RUNTIME lives in the round's arena — the receiver's header
    ;; slot survives _clear while the sidecar behind it doesn't, so __dyn_set
    ;; routes runtime (post-init) writes on a durable receiver to the GLOBAL
    ;; __dyn_props table instead (which __clear resets — prop lifetime
    ;; matches storage). BUT a durable receiver's off-16 sidecar can ALSO
    ;; hold real data: __heap_reset is only seeded to its final value at the
    ;; TAIL of __start, so a prop written *during* init (e.g. a module-level
    ;; IIFE mutating an init-built table — jz's own compile.js population of
    ;; watr's opcode dict) sees off >= __heap_reset (still low) at write time
    ;; and lands in the sidecar — which is itself durable (allocated before
    ;; the same tail-capture), so nothing dangles. The same receiver can thus
    ;; carry keys in BOTH places: untouched init-time keys in the sidecar,
    ;; keys added or reassigned at runtime in the global table. Check global
    ;; first (a key present in both was necessarily reassigned at runtime,
    ;; so the newer global entry wins), then the sidecar. HASH is exempted —
    ;; it is its own storage, no sidecar/global split applies to it.
    (if (i32.and (i32.ne (local.get $type) (i32.const ${PTR.HASH}))
                 (i32.lt_u (local.get $off) ${heapResetWat()}))
      (then
        ;; Header-carrying durable receiver: read its off-16 word ONCE. bit0 =
        ;; RUNTIME-SHADOWED (set by __dyn_set's global route): only then can a
        ;; global-table entry exist, so unmarked receivers skip the probe
        ;; entirely — 60% of jessie's 1.07M durable probes were such
        ;; always-miss reads (causally measured via probe-doubling, ~18% of
        ;; runtime). Root≠0 guards the post-_clear stale-marker case (the
        ;; wiped table must not be probed through a null root). Receivers
        ;; without a header slot keep the unconditional bloom+probe path.
        (if (i32.and ${hasPropsSidecarWat('(local.get $type)', '(local.get $obj)')} (i32.ge_u (local.get $off) (i32.const 16)))
          (then
            (local.set $props (i64.load (i32.sub (local.get $off) (i32.const 16))))
            ;; a shifted ARRAY's word holds forwarding bytes (not 0, not
            ;; HASH-tagged): __arr_shift migrated its props to the global
            ;; table and CANNOT mark — such receivers keep the unconditional
            ;; probe (jump to the no-header path below via $probe).
            (if (i32.eqz (i32.or (i64.eqz (local.get $props))
                  ${orRecordWat(`(i32.eq (i32.wrap_i64 (i64.and (i64.shr_u (local.get $props) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))) (i32.const ${PTR.HASH}))`, '(local.get $props)')}))
              (then (local.set $props (i64.const 0)) (local.set $tries (i32.const -1))))
            (if (i32.and (i32.eq (local.get $tries) (i32.const 0))
                  (i32.and (i32.and (i32.wrap_i64 (local.get $props)) (i32.const 1))
                           (f64.ne (global.get $__dyn_props) (f64.const 0))))
              (then
                (if (i32.eqz ${dynPropsFilterMissIR('(local.get $off)')})
                  (then
                    (local.set $val (call $__ihash_get_local (i64.reinterpret_f64 (global.get $__dyn_props))
                      (i64.reinterpret_f64 (f64.convert_i32_s (local.get $off)))))
                    ;; a key present in the global table was written at runtime and wins,
                    ;; an undefined too: the init-time sidecar's value is older
                    (if (i32.eqz (call $__is_nullish (local.get $val)))
                      (then
                        (local.set $val (call $__hash_get_local_hm (local.get $val) (local.get $key) (local.get $h)))
                        (if (i64.ne (local.get $val) (i64.const ${TOMB_NAN})) (then (return (local.get $val))))))))))
            (local.set $props (i64.and (local.get $props) (i64.const -2)))
            ${recordArm(hasFallback ? '' : `(return ${miss})`)}
            (if (i32.eq
                  (i32.wrap_i64 (i64.and (i64.shr_u (local.get $props) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK})))
                  (i32.const ${PTR.HASH}))
              (then ${hasFallback ? `
                (local.set $val (call $__hash_get_local_hm (local.get $props) (local.get $key) (local.get $h)))
                (if (i64.ne (local.get $val) (i64.const ${TOMB_NAN})) (then (return (local.get $val)))))`
                : `(return (call $${sidecarGet} (local.get $props) (local.get $key) (local.get $h))))`}))
          (else (local.set $tries (i32.const -1))))
        (if (i32.eq (local.get $tries) (i32.const -1))
          (then
            (local.set $tries (i32.const 0))
            (if (i32.eqz ${dynPropsFilterMissIR('(local.get $off)')})
              (then
                (local.set $props (call $__ihash_get_local (i64.reinterpret_f64 (global.get $__dyn_props))
                  (i64.reinterpret_f64 (f64.convert_i32_s (local.get $off)))))
                (if (i32.eqz (call $__is_nullish (local.get $props)))
                  (then
                    (local.set $val (call $__hash_get_local_hm (local.get $props) (local.get $key) (local.get $h)))
                    (if (i64.ne (local.get $val) (i64.const ${TOMB_NAN})) (then (return (local.get $val))))))))))
        (return ${fallback})))
    (block $dynDone
      (block $haveProps
        ;; Ephemeral-only from here down (durable receivers already
        ;; returned above) — the off >= __heap_reset conjuncts below are
        ;; therefore always true, kept for defensive clarity and a single
        ;; source of truth with __dyn_set/__dyn_del's mirrored gates.
        ;; ARRAY: header propsPtr at $off-16 is valid only when shift hasn't
        ;; rewritten the slot with forwarding bytes. Validate via HASH tag —
        ;; rejects 0 (no props) and forwarding garbage. Misses fall through to
        ;; the global hash, where __arr_shift migrates props on first .shift().
        (if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.ARRAY}))
                     (i32.and (i32.ge_u (local.get $off) (i32.const 16))
                       (i32.ge_u (local.get $off) ${heapResetWat()})))
          (then
            (local.set $props (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))
            ${recordArm('(br $dynDone)')}
            (br_if $haveProps (i32.eq
              (i32.wrap_i64 (i64.and (i64.shr_u (local.get $props) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK})))
              (i32.const ${PTR.HASH})))
            ;; Fresh array (header propsPtr=0, no shift, no props): skip the
            ;; global hash probe — there's nothing to find. Shifted arrays read
            ;; forwarding bytes here (low32=newOff, high32=-1) → non-zero, so
            ;; this br_if doesn't fire and they fall through to __dyn_props.
            (br_if $dynDone (i64.eqz (local.get $props)))
            (local.set $props (i64.const 0))))
        ;; OBJECT: heap-allocated (off >= __heap_start) carries propsPtr at
        ;; off-16 from __alloc_hdr — but only when also ephemeral (durable-
        ;; receiver policy above). The slot is either 0 (no dyn props yet) or
        ;; a HASH — no forwarding-garbage case like ARRAY, so a bit-zero test
        ;; is enough. Static-segment and durable-heap objects fall through to
        ;; the global hash.
        (if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.OBJECT}))
                     (i32.ge_u (local.get $off) ${heapResetWat()}))
          (then
            ${bareOn() ? `;; (an object that is its slots alone holds nothing else, core/bare.js: the table's filter says so)
            (if ${headedWat('(local.get $obj)')} (then` : ''}
            (local.set $props (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))
            (br_if $dynDone (i64.eqz (local.get $props)))
            (br $haveProps)${bareOn() ? `))
            (br_if $dynDone ${dynPropsFilterMissIR('(local.get $off)')})` : ''}))
        ;; HASH: a plain dict whose string keys ARE its own bucket entries — the
        ;; receiver IS its props table, so probe it directly (a HASH never carries
        ;; an off-16 dyn sidecar). A statically HASH-typed h[k] already inlines
        ;; __hash_get; this path serves receivers whose HASH type is only known at
        ;; runtime — e.g. a value read back through a function return, as in
        ;; derive(emitter)[op]. Without it, dyn-get reads the (absent) sidecar and
        ;; reports every key missing. HASH is its own storage (no sidecar, no
        ;; global split) — durability is irrelevant here.
        (if (i32.eq (local.get $type) (i32.const ${PTR.HASH}))
          (then
            (local.set $props (local.get $obj))
            (br $haveProps)))
        ;; Other header types (TYPED/SET/MAP) carry propsPtr at off-16
        ;; directly, bypassing the global __dyn_props hash — again only when
        ;; ephemeral. TYPED only when OWNED (aux&8==0) — a VIEW's off-16 is
        ;; foreign memory, not a header slot (see hasPropsSidecarWat's doc).
        (if (i32.and (i32.and (i32.ge_u (local.get $off) (i32.const 16))
                (i32.ge_u (local.get $off) ${heapResetWat()}))
              (i32.or (i32.and (i32.eq (local.get $type) (i32.const ${PTR.TYPED}))
                                (i32.eqz (i32.and (call $__ptr_aux (local.get $obj)) (i32.const 8))))
                (i32.or (i32.eq (local.get $type) (i32.const ${PTR.SET}))
                        (i32.eq (local.get $type) (i32.const ${PTR.MAP})))))
          (then
            (local.set $props (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))
            (br_if $dynDone (i64.eqz (local.get $props)))
            (br $haveProps)))
        ;; Fall back to the global __dyn_props hash (CLOSURE, shifted ARRAY,
        ;; static-segment OBJECT). 1-slot cache covers both hits and misses
        ;; (props=0 sentinel) so header-less types skip __ihash_get_local probes.
        (br_if $dynDone (f64.eq (global.get $__dyn_props) (f64.const 0)))
        (if (i32.eq (local.get $off) (global.get $__dyn_get_cache_off))
          (then
            (local.set $props (i64.reinterpret_f64 (global.get $__dyn_get_cache_props)))
            (br_if $dynDone (i64.eqz (local.get $props))))
          (else
            (local.set $props (call $__ihash_get_local (i64.reinterpret_f64 (global.get $__dyn_props))
              (i64.reinterpret_f64 (f64.convert_i32_s (local.get $off)))))
            (global.set $__dyn_get_cache_off (local.get $off))
            (if (call $__is_nullish (local.get $props))
              (then
                (global.set $__dyn_get_cache_props (f64.const 0))
                (br $dynDone))
              (else
                (global.set $__dyn_get_cache_props (f64.reinterpret_i64 (local.get $props))))))))
      (local.set $poff (call $__ptr_offset (local.get $props)))
      (local.set $pcap (i32.load (i32.sub (local.get $poff) (i32.const 4))))
      (local.set $pend (i32.add (local.get $poff) (i32.mul (local.get $pcap) (i32.const ${MAP_ENTRY}))))
      (local.set $slot (i32.add (local.get $poff) (i32.mul (i32.and (local.get $h) (i32.sub (local.get $pcap) (i32.const 1))) (i32.const ${MAP_ENTRY}))))
      (block $hdone (loop $hprobe
        (br_if $dynDone (i64.eqz (i64.load (local.get $slot))))
        ;; hash-first: slot stores the key's hash in its low 32 bits — one i32
        ;; compare rejects collision steps without walking key bytes.
        (if (i32.eq (i32.load (local.get $slot)) (local.get $h))
          (then (if (call $__key_eq (i64.load offset=8 (local.get $slot)) (local.get $key))
            (then (return (i64.load offset=16 (local.get $slot)))))))
        (local.set $slot (i32.add (local.get $slot) (i32.const ${MAP_ENTRY})))
        (if (i32.ge_u (local.get $slot) (local.get $pend)) (then (local.set $slot (local.get $poff))))
        (local.set $tries (i32.add (local.get $tries) (i32.const 1)))
        (br_if $hdone (i32.ge_s (local.get $tries) (local.get $pcap)))
        (br $hprobe))))
    ${fallback})`
  }
  // Where the program holds accessors as values (src/std/objects.js), the lookup's own answer is `__dyn_get_own`'s,
  // and a getter answers for one it finds.
  ctx.core.stdlib['__dyn_get_t_h'] = () => !openObjects() ? dynGetBody('__dyn_get_t_h', UNDEF_NAN, '__hash_get_local_h')
    : `(func $__dyn_get_t_h (param $obj i64) (param $key i64) (param $type i32) (param $h i32) (result i64)
    ${ctx.transform.open
      ? `(call $__linked_value (local.get $obj) (local.get $key) (call $__linked_own (local.get $obj) (local.get $key) (local.get $h)) (i64.const ${UNDEF_NAN}) (local.get $h))`
      : '(call $__held_value (local.get $obj) (local.get $key) (call $__dyn_get_own (local.get $obj) (local.get $key) (local.get $type) (local.get $h)))'})`
  ctx.core.stdlib['__held_value'] = () => `(func $__held_value (param $obj i64) (param $key i64) (param $val i64) (result i64)
    (if (result i64) ${print(isHeldIR(['local.get', '$val']))}
      (then ${ctx.transform.open
        ? `(call $__linked_value (local.get $obj) (local.get $key)
          (if (result i64) (i64.eq (local.get $val) (i64.const ${UNDEF_NAN})) (then (call $__linked_own (local.get $obj) (local.get $key) (call $__str_hash (local.get $key)))) (else (local.get $val)))
          (i64.const ${UNDEF_NAN}) (i32.const 0))`
        : `(i64.reinterpret_f64 (call $${heldReader()} (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (local.get $key)) (f64.reinterpret_i64 (local.get $val))))`})
      (else (local.get $val))))`
  ctx.core.stdlib['__dyn_get_own'] = () => dynGetBody('__dyn_get_own', UNDEF_NAN, '__hash_get_local_h')
  ctx.core.stdlib['__dyn_get_own_m'] = () => dynGetBody('__dyn_get_own_m', TOMB_NAN, '__hash_get_local_hm', false)
  ctx.core.emit.__o_own = (obj, key) => {
    if (isLiteralStr(key)) {
      inc('__dyn_get_own', '__ptr_type')
      const o = tempI64('oo')
      return typed(['f64.reinterpret_i64', ['call', '$__dyn_get_own', ['local.tee', `$${o}`, asI64(storedValue(obj))], asI64(emit(key)),
        ['call', '$__ptr_type', ['local.get', `$${o}`]], ['i32.const', strHashLiteral(key[1])]]], 'f64')
    }
    inc('__dyn_get_own', '__ptr_type', '__to_key', '__str_hash')
    const o = tempI64('oo'), k = tempI64('ok'), get = (x) => ['local.get', `$${x}`]
    return typed(['f64.reinterpret_i64', ['call', '$__dyn_get_own', ['local.tee', `$${o}`, asI64(storedValue(obj))],
      ['local.tee', `$${k}`, ['call', '$__to_key', asI64(storedValue(key))]], ['call', '$__ptr_type', get(o)], ['call', '$__str_hash', get(k)]]], 'f64')
  }
  ctx.core.emit.__opaque = (v) => asF64(emit(v))
  ctx.core.emit.__is_host = (v) => ctx.transform.targetProfile.envImports ? ptrTypeEq(asF64(emit(v)), PTR.EXTERNAL) : typed(['block', ['result', 'i32'], ['drop', asF64(emit(v))], ['i32.const', 0]], 'i32')
  // (an entry goes: the layout's own slots stay, as no caller names one)
  ctx.core.emit.__o_drop = (obj, key) => { inc('__dyn_del'); return typed(['call', '$__dyn_del', asI64(storedValue(obj)), asI64(storedValue(key))], 'i32') }
  ctx.core.stdlib['__dyn_get_t_hm'] = () => dynGetBody('__dyn_get_t_hm', TOMB_NAN, '__hash_get_local_hm')

  // `k in o` on a receiver the emitter cannot decide statically: the key is a
  // property key (ToPropertyKey), the lookup is the read's own chain, and a
  // present field whose value is null or undefined is present.
  ctx.core.stdlib['__dyn_has'] = `(func $__dyn_has (param $obj i64) (param $key i64) (result i32)
    (if (i32.eqz (call $__is_str_key (local.get $key)))
      (then (local.set $key (call $__to_key (local.get $key)))))
    (i64.ne
      (call $__dyn_get_t_hm (local.get $obj) (local.get $key) (call $__ptr_type (local.get $obj)) (call $__str_hash (local.get $key)))
      (i64.const ${TOMB_NAN})))`
  // `k in C` of a class: its own property or one of the bases its links
  // (jzify/classes.js STATIC_BASE) reach, as `in` reads through prototypes.
  ctx.core.stdlib['__dyn_has_chain'] = () => `(func $__dyn_has_chain (param $obj i64) (param $key i64) (result i32)
    (loop $up
      (if (call $__dyn_has (local.get $obj) (local.get $key)) (then (return (i32.const 1))))
      (if (i32.eq (call $__ptr_type (local.get $obj)) (i32.const ${PTR.CLOSURE}))
        (then
          (local.set $obj (call $__dyn_get_t_h (local.get $obj) (i64.const ${STATIC_BASE_SSO_I64}) (i32.const ${PTR.CLOSURE}) (i32.const ${strHashLiteral(STATIC_BASE)})))
          (br_if $up ${print(boxedPtrTypeEq(['f64.reinterpret_i64', ['local.get', '$obj']], PTR.CLOSURE))}))))
    (i32.const 0))`

  ctx.core.stdlib['__dyn_get_or'] = `(func $__dyn_get_or (param $obj i64) (param $key i64) (param $fallback i64) (result i64)
    (local $val i64)
    (local.set $val (call $__dyn_get (local.get $obj) (local.get $key)))
    (if (result i64)
      (i64.eq (local.get $val) (i64.const ${UNDEF_NAN}))
      (then (local.get $fallback))
      (else (local.get $val))))`

  ctx.core.stdlib['__dyn_get_expr'] = `(func $__dyn_get_expr (param $obj i64) (param $key i64) (result i64)
    (call $__dyn_get_expr_t (local.get $obj) (local.get $key) (call $__ptr_type (local.get $obj))))`

  // Receiver dispatch is shared by expression/unknown reads, with optional
  // prehashing and host fallback. Normalize in the selected path: doing it
  // before dispatch hides raw typed indices and repeats the string test.
  const dynGetExpr = (name, prehashed, external = false, lookup = prehashed ? '__dyn_get_t_h' : '__dyn_get_t') => {
    const normalize = prehashed ? '' : `(if (i32.eqz (call $__is_str_key (local.get $key)))
      (then (local.set $key (call $__to_key (local.get $key)))))`
    const h = prehashed ? '(local.get $h)' : '(call $__str_hash (local.get $key))'
    return `(func $${name} (param $obj i64) (param $key i64) (param $t i32) ${prehashed ? '(param $h i32)' : ''} (result i64)
    ${prehashed ? '' : '(local $f f64) (local $idx i32) (local $base i32)'} ${external ? '(local $val i64)' : ''}
    ;; A number's payload can alias a pointer tag; reject before memory reads.
    (if (f64.eq (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (local.get $obj)))
      (then (return (i64.const ${UNDEF_NAN}))))
    ${prehashed ? '' : `;; Nonnegative integer ARRAY keys address elements, before ToPropertyKey.
    ;; Any other Number names a property only a props table can hold: an array
    ;; whose word at -16 is zero has none, here or in the global table (the
    ;; lookup below skips it then too), so it answers undefined without the
    ;; key's string (\`events[i]\` past a findIndex miss, i = -1).
    (if (i32.eq (local.get $t) (i32.const ${PTR.ARRAY}))
      (then
        (local.set $f (f64.reinterpret_i64 (local.get $key)))
        (if (f64.eq (local.get $f) (local.get $f))
          (then
            (local.set $base (call $__ptr_offset (local.get $obj)))
            (local.set $idx (i32.trunc_sat_f64_s (local.get $f)))
            (if (i32.and (f64.eq (f64.convert_i32_s (local.get $idx)) (local.get $f))
                         (i32.ge_s (local.get $idx) (i32.const 0)))
              (then
                (if (i32.lt_u (local.get $idx) (i32.load (i32.sub (local.get $base) (i32.const 8))))
                  (then (return (i64.reinterpret_f64 (call $__arr_value (f64.load (i32.add (local.get $base) (i32.shl (local.get $idx) (i32.const 3)))))))))
                (return (i64.const ${UNDEF_NAN}))))
            (if (i32.and (i32.ge_u (local.get $base) (i32.const 16))
                  (i64.eqz (i64.load (i32.sub (local.get $base) (i32.const 16)))))
              (then (return (i64.const ${UNDEF_NAN}))))))))`}
    ${openObjects() ? '' : `;; Dictionaries have no sidecar; their lookup owns the key's hash.
    (if (i32.eq (local.get $t) (i32.const ${PTR.HASH}))
      (then ${normalize}
        (return (call $${prehashed ? '__hash_get_local_h' : '__hash_get_local'}
          (local.get $obj) (local.get $key) ${prehashed ? h : ''}))))`}
    ${external ? `;; Capture ToPropertyKey once for both own-property and host lookups.
    (if (i32.eq (local.get $t) (i32.const ${PTR.EXTERNAL}))
      (then ${normalize}
        (local.set $val (call $${prehashed ? lookup : '__dyn_get_t_h'} (local.get $obj) (local.get $key) (local.get $t) ${h}))
        (if (i64.ne (local.get $val) (i64.const ${UNDEF_NAN})) (then (return (local.get $val))))
        (return (call $__ext_get (local.get $obj) (local.get $key)))))` : ''}
    (call $${lookup}
      (local.get $obj) (local.get $key) (local.get $t) ${prehashed ? h : ''}))`
  }
  ctx.core.stdlib['__dyn_get_expr_t'] = () => dynGetExpr('__dyn_get_expr_t', false)

  // Prehashed variant of __dyn_get_expr_t for constant string keys: the FNV hash
  // is folded at compile time (strHashLiteral), so no __str_hash call at runtime.
  ctx.core.stdlib['__dyn_get_expr_h'] = `(func $__dyn_get_expr_h (param $obj i64) (param $key i64) (param $h i32) (result i64)
    (call $__dyn_get_expr_t_h (local.get $obj) (local.get $key) (call $__ptr_type (local.get $obj)) (local.get $h)))`

  ctx.core.stdlib['__dyn_get_expr_t_h'] = () => dynGetExpr('__dyn_get_expr_t_h', true)

  // Like __dyn_get_expr but also reads EXTERNAL host properties without binding.
  // Used at call sites where receiver type is statically unknown.
  // When linkDemand.external is off, collapses to __dyn_get_expr shape (no EXTERNAL probe).
  ctx.core.stdlib['__dyn_get_any'] = () => {
    // Fast path: HASH check first, route directly to __hash_get_local. Hashes never carry
    // dyn_props (those are for OBJECT/ARRAY attached props), so the original __dyn_get
    // call was always wasted work on hashes — and JSON.parse / Map-style code is the
    // dominant HASH consumer.
    return `(func $__dyn_get_any (param $obj i64) (param $key i64) (result i64)
    (call $__dyn_get_any_t (local.get $obj) (local.get $key) (call $__ptr_type (local.get $obj))))`
  }

  ctx.core.stdlib['__dyn_get_any_t'] = () => dynGetExpr('__dyn_get_any_t', false, ctx.linkDemand.external)

  ctx.core.stdlib['__dyn_get_any_h'] = `(func $__dyn_get_any_h (param $obj i64) (param $key i64) (param $h i32) (result i64)
    (call $__dyn_get_any_t_h (local.get $obj) (local.get $key) (call $__ptr_type (local.get $obj)) (local.get $h)))`

  // Prehashed variant of __dyn_get_any_t for constant string keys: the FNV hash
  // is folded at compile time (strHashLiteral), so no __str_hash call at runtime.
  // Hot for the layered-parser pattern — `parse.step`/`parse.space`/… reads a
  // function-object property with a literal key on every parser step.
  ctx.core.stdlib['__dyn_get_any_t_h'] = () => dynGetExpr('__dyn_get_any_t_h', true, ctx.linkDemand.external)
  // The same two in a program of accessors, for a site that asks for one itself (compile/emit/open-objects.js heldRead).
  ctx.core.stdlib['__dyn_get_expr_own_t_h'] = () => dynGetExpr('__dyn_get_expr_own_t_h', true, false, '__dyn_get_own')
  ctx.core.stdlib['__dyn_get_any_own_t_h'] = () => dynGetExpr('__dyn_get_any_own_t_h', true, ctx.linkDemand.external, '__dyn_get_own')

  // Hot for `node.loc = pos` patterns (e.g. watr's parser tags every nested level).
  // Defer the root insert to the end and gate it on props-ptr change: most calls hit
  // the no-grow case where the ptr is unchanged and the root slot already points to it.
  // __ptr_offset inlined (forwarding-aware) — only ARRAY ever has forwarding.
  // The dictionaries of an OBJECT's properties outside its layout, as
  // __dyn_set keeps them and enumeration reads them (module/object.js
  // runtimeKeys): `$global` 0, the one a heap object's header holds at off-16
  // (bit0 marks a durable object's); 1, the one the table __dyn_props keys by
  // offset holds for a durable or static object. 0 when there is none. The
  // host decodes an object through it (interop.js mem.read).
  ctx.core.stdlib['__obj_props'] = () => `(func $__obj_props (export "__jz_obj_props") (param $bits i64) (param $global i32) (result i64)
    (local $off i32) (local $props i64)
    (local.set $off (i32.wrap_i64 (i64.and (local.get $bits) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (if (local.get $global)
      (then
        (if (i32.or ${bareOn() ? `(i32.and (i32.ge_u (local.get $off) ${heapResetWat()}) ${headedWat('(local.get $bits)')})` : `(i32.ge_u (local.get $off) ${heapResetWat()})`} (f64.eq (global.get $__dyn_props) (f64.const 0)))
          (then (return (i64.const 0))))
        (local.set $props (call $__ihash_get_local (i64.reinterpret_f64 (global.get $__dyn_props))
          (i64.reinterpret_f64 (f64.convert_i32_s (local.get $off)))))
        (return (select (i64.const 0) (local.get $props) (call $__is_nullish (local.get $props))))))
    (if ${bareOn() ? `(i32.or (i32.lt_u (local.get $off) (global.get $__heap_start)) ${bareWat('(local.get $bits)')})` : '(i32.lt_u (local.get $off) (global.get $__heap_start))'} (then (return (i64.const 0))))
    (local.set $props (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))
    (select (local.get $props) (i64.const 0) (i32.eq (call $__ptr_type (local.get $props)) (i32.const ${PTR.HASH}))))`

  // An OBJECT's deleted-slot mask (layout.js deletedMaskWat), for the host.
  ctx.core.stdlib['__obj_deleted'] = () => `(func $__obj_deleted (export "__jz_obj_deleted") (param $bits i64) (result i32)
    (local $off i32)
    (local.set $off (i32.wrap_i64 (i64.and (local.get $bits) (i64.const ${LAYOUT.OFFSET_MASK}))))
    ${deletedMaskWat('$off', headedWat('(local.get $bits)'))})`

  // (a program that holds accessors as values asks for one first: src/std/objects.js; a Number names one of an object's alone)
  ctx.core.stdlib['__dyn_set'] = () => !openObjects() ? dynSetBody('__dyn_set') : `(func $__dyn_set (param $obj i64) (param $key i64) (param $val i64) (result i64) (local $own i64)
    (if (i32.and (f64.ne (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (local.get $obj)))
          (i32.or (f64.ne (f64.reinterpret_i64 (local.get $key)) (f64.reinterpret_i64 (local.get $key)))
            (i32.shr_u (i32.const ${1 << PTR.OBJECT | 1 << PTR.HASH}) (call $__ptr_type (local.get $obj)))))
      (then
        ${requireReceiverWat('(local.get $obj)')}
        ${ctx.transform.open ? '(return (call $__linked_set (local.get $obj) (call $__to_key (local.get $key)) (local.get $val)))' : `(local.set $key (call $__to_key (local.get $key)))
        (if ${print(isHeldIR(['local.tee', '$own', ['call', '$__dyn_get_own', ['local.get', '$obj'], ['local.get', '$key'], ['call', '$__ptr_type', ['local.get', '$obj']], ['call', '$__str_hash', ['local.get', '$key']]]]))}
          (then
            (if (f64.ne (call $${heldWriter()} (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (local.get $key)) (f64.reinterpret_i64 (local.get $val))) (f64.const 0))
              (then (return (local.get $val))))))`}))
    (call $__dyn_set_any (local.get $obj) (local.get $key) (local.get $val)))`
  ctx.core.stdlib['__dyn_set_any'] = () => dynSetBody('__dyn_set_any')
  const dynSetBody = (name) => `(func $${name} (param $obj i64) (param $key i64) (param $val i64) (result i64)
    (local $root i64) (local $props i64) (local $oldProps i64) (local $objKey i64)
    (local $off i32) (local $type i32) (local $kf f64) (local $kidx i32) ${buildObjectSchemaSetLocals()}
    ${requireReceiverWat('(local.get $obj)')}
    (local.set $off (i32.wrap_i64 (i64.and (local.get $obj) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $type (i32.wrap_i64 (i64.and (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    ;; Convert boxed keys before choosing an exotic element path: a BigInt or
    ;; object can name an array index too. Real numbers keep the numeric arm.
    (if (i32.and (f64.ne (f64.reinterpret_i64 (local.get $key)) (f64.reinterpret_i64 (local.get $key)))
          (i32.eqz (call $__is_str_key (local.get $key))))
      (then (local.set $key (call $__to_key (local.get $key)))))
    ;; A strict primitive write rejects only after observable key conversion.
    ${requireObjectWat('(local.get $obj)', '(local.get $type)')}
    ${ctx.schema.regexSids.size ? `(if (i64.ne (call $__regex_prop (local.get $obj) (local.get $key)) (i64.const ${TOMB_NAN}))
      (then (call $__throw_regex_readonly) (unreachable)))` : ''}
    ;; ARRAY + integer key → ELEMENT store (grow + hole-fill via the same
    ;; helper the statically-proven \`a[i]=v\` path uses), matching JS index
    ;; semantics and the element arms in the dyn read entries. Guard real-
    ;; number receivers first — their garbage tag could match ARRAY and the
    ;; store would land OOB. Raw numeric arm before ToPropertyKey (hot);
    ;; canonical numeric STRING arm after it ('1' ≡ 1). __arr_set_idx_ptr
    ;; leaves a forwarding header on grow, which every dyn/static reader
    ;; already follows — binding-unaware callers stay correct.
    (if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.ARRAY}))
                 (f64.ne (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (local.get $obj))))
      (then
        (local.set $kf (f64.reinterpret_i64 (local.get $key)))
        (if (f64.eq (local.get $kf) (local.get $kf))
          (then
            (if ${arrayIndexWat('(local.get $kf)')}
              (then
                (drop (call $__arr_set_idx_ptr (local.get $obj) (i32.trunc_sat_f64_s (local.get $kf)) (f64.reinterpret_i64 (local.get $val))))
                (return (local.get $val)))))
          (else
            ;; key is non-number here (NaN-boxed) — a bare tag test IS the
            ;; string test, no __is_str_key call (its NaN guard is redundant).
            (if (i32.eq (i32.wrap_i64 (i64.and (i64.shr_u (local.get $key) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))) (i32.const ${PTR.STRING}))
              (then
                ;; first-char digit reject — see __dyn_get_t_h's net
                (if (i32.lt_u (i32.sub (if (result i32) (i64.ne (i64.and (local.get $key) (i64.const ${SSO_BIT_I64})) (i64.const 0))
              (then (i32.and (i32.wrap_i64 (local.get $key)) (i32.const 127)))
              (else (i32.load16_u (i32.wrap_i64 (i64.and (local.get $key) (i64.const ${LAYOUT.OFFSET_MASK})))))) (i32.const 48)) (i32.const 10))
                  (then
                    (local.set $kidx (call $__str_arr_idx (local.get $key)))
                    (if (i32.ge_s (local.get $kidx) (i32.const 0))
                      (then
                        (drop (call $__arr_set_idx_ptr (local.get $obj) (local.get $kidx) (f64.reinterpret_i64 (local.get $val))))
                        (return (local.get $val))))))))))))
    ${ctx.linkDemand.typedProperties ? `(if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.TYPED}))
          (f64.ne (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (local.get $obj))))
      (then
        (local.set $kidx (call $__typed_key_idx (local.get $key)))
        (if (i32.ne (local.get $kidx) (i32.const -2))
          (then
            (drop (call $__typed_set_idx_tagged (local.get $obj) (local.get $kidx) (f64.reinterpret_i64 (local.get $val)) (i32.const -1)))
            (return (local.get $val))))))` : ''}
    ;; ToPropertyKey — typed numeric keys have already taken their element path.
    (if (i32.eqz (call $__is_str_key (local.get $key)))
      (then (local.set $key (call $__to_key (local.get $key)))))
    ;; Array length is a resize even through a computed/coercing key. Updating
    ;; a sidecar property here would leave every alias's elements unchanged.
    (if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.ARRAY}))
          (f64.ne (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (local.get $obj))))
      (then
        (if (call $__key_eq (local.get $key) (i64.const ${LENGTH_SSO_I64}))
          (then
            (drop (call $__arr_set_length (local.get $obj) (local.get $val)))
            (return (local.get $val))))))
    (call $__dyn_set_own (local.get $obj) (local.get $key) (local.get $val)))`

  // The out-of-line arm of a store into a known array under a Number no proof
  // makes an element index (compile/emit-assign.js storeArrayPayload): the
  // store's inline arm took an index inside the length. An index, an integer
  // in [0, 2^32 - 2], stores the element, growing the array and filling the
  // gap, past 2^31 as 2^31 - 1, past every length an array reaches, whose grow
  // throws (README: an array holds fewer than 2^29 elements); any other Number
  // (negative, fractional, NaN, ±Infinity, 2^32 - 1 and above) names the
  // property of its string, as `__dyn_set` stores it. → the array, moved by a grow.
  ctx.core.stdlib.__arr_set_num = () => `(func $__arr_set_num (param $ptr i64) (param $k f64) (param $val f64) (result f64)
    (if ${arrayIndexWat('(local.get $k)')}
      (then (return (call $__arr_set_idx_ptr (local.get $ptr) (i32.trunc_sat_f64_s (local.get $k)) (local.get $val)))))
    (drop (call $__dyn_set_own (local.get $ptr) (call $__to_str (i64.reinterpret_f64 (local.get $k))) (i64.reinterpret_f64 (local.get $val))))
    (f64.reinterpret_i64 (local.get $ptr)))`

  // The same for an array that keeps words (compile/word-elements.js): an element takes the cell's bits \`$w\`, a property
  // the value they are.
  ctx.core.stdlib.__arr_set_num_word = () => `(func $__arr_set_num_word (param $ptr i64) (param $k f64) (param $w i64) (result f64)
    (call $__arr_set_num (local.get $ptr) (local.get $k)
      (if (result f64) ${arrayIndexWat('(local.get $k)')}
        (then (f64.reinterpret_i64 (local.get $w)))
        (else (if (result f64) (i64.eq (i64.extend_i32_s (i32.wrap_i64 (local.get $w))) (local.get $w))
          (then (f64.convert_i32_s (i32.wrap_i64 (local.get $w))))
          (else (call $__word_value (local.get $w))))))))`

  // Ordinary property storage after exotic array/typed writes and key conversion.
  // A numeric store on a proven OBJECT/HASH can enter here directly.
  ctx.core.stdlib.__dyn_set_own = () => `(func $__dyn_set_own (param $obj i64) (param $key i64) (param $val i64) (result i64)
    (local $root i64) (local $props i64) (local $oldProps i64) (local $objKey i64)
    (local $off i32) (local $type i32) ${recordsOn() ? '(local $slot i32)' : ''} ${buildObjectSchemaSetLocals()}
    (local.set $off (i32.wrap_i64 (i64.and (local.get $obj) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $type (i32.wrap_i64 (i64.and (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    ${ctx.linkDemand.external ? `(if (i32.eq (local.get $type) (i32.const ${PTR.EXTERNAL}))
      (then
        (drop (call $__ext_set (local.get $obj) (local.get $key) (local.get $val)))
        (return (local.get $val))))` : ''}
    ;; CLOSURE with no env (offset 0): key __dyn_props on the function table index — see __dyn_get_t.
    (if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.CLOSURE})) (i32.eqz (local.get $off)))
      (then (local.set $off (i32.sub (i32.const -1)
        (i32.wrap_i64 (i64.and (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK})))))))
    (if (i32.eq (local.get $type) (i32.const ${PTR.ARRAY}))
      (then
        (block $done
          (loop $follow
            (br_if $done (i32.lt_u (local.get $off) (i32.const 16)))
            ;; $__heap_end64 (i64), not i32.shl (memory.size) 16: at the wasm32 ceiling
            ;; (memory.size()==65536 pages), the i32 form overflows to exactly 0 —
            ;; see layout.js's followForwardingWat comment for the full account.
            (br_if $done (i64.gt_u (i64.extend_i32_u (local.get $off)) (global.get $__heap_end64)))
            (br_if $done (i32.ne (i32.load (i32.sub (local.get $off) (i32.const 4))) (i32.const -1)))
            (local.set $off (i32.load (i32.sub (local.get $off) (i32.const 8))))
            (br $follow)))))
    ${buildObjectSchemaSetArm()}
    ;; Header types carry propsPtr at off-16. Read/grow/write directly there;
    ;; skip the global __dyn_props hash entirely. ARRAY also uses this slot, but
    ;; only when shift hasn't overwritten it with forwarding bytes (HASH-tagged
    ;; check rejects 0 + forwarding garbage). Shifted ARRAYs fall back to the
    ;; global __dyn_props where __arr_shift has migrated their props. DURABLE-
    ;; RECEIVER POLICY (see heapResetWat): a durable receiver (off < the
    ;; post-init high-water mark) always falls through to the global table too,
    ;; regardless of shift state — this mirrors __dyn_get_t_h's ARRAY arm.
    (if (i32.eq (local.get $type) (i32.const ${PTR.ARRAY}))
      (then
        (if (i32.and (i32.ge_u (local.get $off) (i32.const 16))
              (i32.ge_u (local.get $off) ${heapResetWat()}))
          (then
            (local.set $oldProps (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))
            ${recordsOn() ? `;; a record: the slot of a name its layout holds; another name turns
            ;; it into the dictionary of its properties (collection/record.js)
            (if ${isRecordWat('(local.get $oldProps)')}
              (then
                (local.set $slot (call $__rec_slot (local.get $oldProps) (local.get $key)))
                (if (i32.ge_s (local.get $slot) (i32.const 0))
                  (then (call $__rec_put (local.get $oldProps) (local.get $slot) (local.get $val)) (return (local.get $val))))
                (local.set $oldProps (call $__rec_hash (local.get $oldProps)))
                (i64.store (i32.sub (local.get $off) (i32.const 16)) (local.get $oldProps))))` : ''}
            (if (i32.or
                  (i64.eqz (local.get $oldProps))
                  (i32.eq
                    (i32.wrap_i64 (i64.and (i64.shr_u (local.get $oldProps) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK})))
                    (i32.const ${PTR.HASH})))
              (then
                (local.set $props
                  (if (result i64) (i64.eqz (local.get $oldProps))
                    (then (i64.reinterpret_f64 (call $__hash_new_small)))
                    (else (local.get $oldProps))))
                (local.set $props (call $__hash_set_local (local.get $props) (local.get $key) (local.get $val)))
                (if (i64.ne (local.get $props) (local.get $oldProps))
                  (then (i64.store (i32.sub (local.get $off) (i32.const 16)) (local.get $props))))
                (return (local.get $val))))))))
    ;; OBJECT: heap-allocated AND ephemeral (durable-receiver policy) writes
    ;; propsPtr directly at off-16. The slot is 0 (init) or HASH — no
    ;; forwarding-garbage like ARRAY. Static-segment and durable-heap OBJECTs
    ;; fall through to the global __dyn_props.
    (if (i32.and ${bareOn() ? `(i32.and (i32.eq (local.get $type) (i32.const ${PTR.OBJECT})) ${headedWat('(local.get $obj)')})` : `(i32.eq (local.get $type) (i32.const ${PTR.OBJECT}))`}
                 (i32.ge_u (local.get $off) ${heapResetWat()}))
      (then
        (local.set $oldProps (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))
        (local.set $props
          (if (result i64) (i64.eqz (local.get $oldProps))
            (then (i64.reinterpret_f64 (call $__hash_new_small)))
            (else (local.get $oldProps))))
        (local.set $props (call $__hash_set_local (local.get $props) (local.get $key) (local.get $val)))
        (if (i64.ne (local.get $props) (local.get $oldProps))
          (then (i64.store (i32.sub (local.get $off) (i32.const 16)) (local.get $props))))
        (return (local.get $val))))
    ;; HASH: a plain dict — its string keys ARE its own bucket entries (there is no
    ;; off-16 sidecar; that belongs to TYPED/SET/MAP, which have a native shape PLUS
    ;; ad-hoc props). Write directly into the receiver, mirroring __dyn_get's HASH arm.
    ;; __hash_set_local forwards on grow, so the caller's boxed pointer stays valid.
    (if (i32.eq (local.get $type) (i32.const ${PTR.HASH}))
      (then
        (drop (call $__hash_set_local (local.get $obj) (local.get $key) (local.get $val)))
        (return (local.get $val))))
    ;; TYPED/SET/MAP header sidecar — ephemeral only (durable-receiver policy).
    ;; TYPED only when OWNED (aux&8==0): a VIEW's off-16 is foreign memory, not
    ;; a header slot — writing a props pointer there clobbers whatever precedes
    ;; the VIEW's bare 16-byte descriptor in the bump arena (see
    ;; hasPropsSidecarWat's doc, .work/evidence.md §Region arena). Falls
    ;; through to the global-table path below instead, same as CLOSURE/shifted
    ;; ARRAY/static OBJECT.
    (if (i32.and (i32.and (i32.ge_u (local.get $off) (i32.const 16)) (i32.ge_u (local.get $off) ${heapResetWat()}))
          (i32.or (i32.and (i32.eq (local.get $type) (i32.const ${PTR.TYPED}))
                            (i32.eqz (i32.and (call $__ptr_aux (local.get $obj)) (i32.const 8))))
            (i32.or (i32.eq (local.get $type) (i32.const ${PTR.SET}))
                    (i32.eq (local.get $type) (i32.const ${PTR.MAP})))))
      (then
        (local.set $oldProps (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))
        (local.set $props
          (if (result i64) (i64.eqz (local.get $oldProps))
            (then (i64.reinterpret_f64 (call $__hash_new_small)))
            (else (local.get $oldProps))))
        (local.set $props (call $__hash_set_local (local.get $props) (local.get $key) (local.get $val)))
        (if (i64.ne (local.get $props) (local.get $oldProps))
          (then (i64.store (i32.sub (local.get $off) (i32.const 16)) (local.get $props))))
        (return (local.get $val))))
    ${neverBareWat(`(i32.and (i32.eq (local.get $type) (i32.const ${PTR.OBJECT})) (i32.ne (i32.const 0) ${bareWat('(local.get $obj)')}))`)}
    ;; Fallback: non-header types use the global __dyn_props.
    (local.set $root (i64.reinterpret_f64 (global.get $__dyn_props)))
    (if (i64.eqz (local.get $root))
      (then (local.set $root (i64.reinterpret_f64 (call $__hash_new)))))
    (local.set $objKey (i64.reinterpret_f64 (f64.convert_i32_s (local.get $off))))
    ;; Filter: a clear bit proves this offset was never inserted — the probe
    ;; would miss, so skip straight to "no existing props" without calling
    ;; __ihash_get_local. A set bit (maybe-present, or a collision) falls
    ;; through to the real probe. Never a false negative — see filter's decl.
    (local.set $oldProps
      (if (result i64) ${dynPropsFilterMissIR('(local.get $off)')}
        (then (i64.const ${UNDEF_NAN}))
        (else (call $__ihash_get_local (local.get $root) (local.get $objKey)))))
    (local.set $props
      (if (result i64) (call $__is_nullish (local.get $oldProps))
        (then (i64.reinterpret_f64 (call $__hash_new_small)))
        (else (local.get $oldProps))))
    (local.set $props (call $__hash_set_local (local.get $props) (local.get $key) (local.get $val)))
    ;; for-in enum cache: a global-side prop insert changes an OBJECT
    ;; receiver's enumeration without touching its site cache's key – move the
    ;; epoch. Not gated on the props≠oldProps rekey below: an insert into an
    ;; EXISTING per-object hash skips it. An ARRAY or CLOSURE receiver's props
    ;; do not use this enumeration cache, so those inserts –
    ;; subscript's node.loc = at on every parsed node – leave the caches.
    (if (i32.eq (local.get $type) (i32.const ${PTR.OBJECT}))
      (then (global.set $__enumc_epoch (i32.add (global.get $__enumc_epoch) (i32.const 1)))))
    (if (i64.ne (local.get $props) (local.get $oldProps))
      (then
        (local.set $root (call $__ihash_set_local (local.get $root) (local.get $objKey) (local.get $props)))
        (global.set $__dyn_props (f64.reinterpret_i64 (local.get $root)))
        ${dynPropsFilterSetIR('(local.get $off)')}
        (if (i32.eq (local.get $off) (global.get $__dyn_get_cache_off))
          (then (global.set $__dyn_get_cache_props (f64.reinterpret_i64 (local.get $props)))))))
    ;; RUNTIME-SHADOWED MARKER: this durable receiver now has (at least one)
    ;; runtime-written prop living in the global table — set bit0 of its own
    ;; off-16 props word so the read path probes the global table ONLY for
    ;; shadowed receivers (unshadowed durable reads skip straight to the
    ;; init-time sidecar; measured: 60% of jessie's 1.07M probes are such
    ;; always-miss reads). Only header-carrying receivers whose word is 0 or
    ;; a real HASH ptr are marked — a shifted ARRAY's forwarding bytes (tag
    ;; 0xF) must never be touched, and CLOSURE pseudo-offsets have no header.
    ;; HASH ptr offsets are 8-aligned, so bit0 is free; every consumer of a
    ;; DURABLE off-16 word masks it back out (i64.and -2).
    (if (i32.and (i32.and (i32.ge_u (local.get $off) (i32.const 16))
                          (i32.lt_u (local.get $off) ${heapResetWat()}))
                 ${hasPropsSidecarWat('(local.get $type)', '(local.get $obj)')})
      (then
        (local.set $oldProps (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))
        (if (i32.or (i64.eqz (local.get $oldProps))
                    ${orRecordWat(`(i32.eq (i32.wrap_i64 (i64.and (i64.shr_u (local.get $oldProps) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))) (i32.const ${PTR.HASH}))`, '(local.get $oldProps)')})
          (then (i64.store (i32.sub (local.get $off) (i32.const 16))
                           (i64.or (local.get $oldProps) (i64.const 1)))))))
    (local.get $val))`

  // A lowered class installs methods as own storage, but they carry no own
  // enumeration rank. Mark both property homes; ordinary assignment creates
  // an own rank and table relocation copies the complete hash/sequence word.
  // `own`: an own property all the same, which an assignment leaves unlisted.
  ctx.core.emit.__hide_member = (obj, key, own) => {
    setLinkDemand('hiddenMembers')
    inc('__hide_member')
    return typed(['block', ['result', 'f64'], ['call', '$__hide_member', asI64(emit(obj)), asI64(emit(key)), ['i32.const', (own ? UNLISTED_PROPERTY_SEQ : HIDDEN_PROPERTY_SEQ) | 0]], ['f64.const', 0]], 'f64')
  }
  // Whether `obj` holds `key` as such a member (`hasOwnProperty`), of the tables __hide_member marks one in.
  ctx.core.stdlib.__hides_member = () => `(func $__hides_member (param $obj i64) (param $key i64) (result i32)
    (local $off i32) (local $type i32) (local $props i64)
    (if (i32.eqz (call $__is_str_key (local.get $key))) (then (local.set $key (call $__to_key (local.get $key)))))
    (local.set $type (call $__ptr_type (local.get $obj)))
    (if (i32.eq (local.get $type) (i32.const ${PTR.HASH})) (then (return (call $__hash_hides (local.get $obj) (local.get $key)))))
    (local.set $off (call $__ptr_offset (local.get $obj)))
    (if (i32.and (i32.ge_u (local.get $off) (i32.const 16)) ${hasPropsSidecarWat('(local.get $type)', '(local.get $obj)')})
      (then (if (call $__hash_hides (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)) (local.get $key))
        (then (return (i32.const 1))))))
    (if (f64.eq (global.get $__dyn_props) (f64.const 0)) (then (return (i32.const 0))))
    (call $__hash_hides (call $__ihash_get_local (i64.reinterpret_f64 (global.get $__dyn_props))
      (i64.reinterpret_f64 (f64.convert_i32_s (local.get $off)))) (local.get $key)))`
  ctx.core.stdlib.__hide_member = () => `(func $__hide_member (param $obj i64) (param $key i64) (param $mark i32)
    (local $off i32) (local $type i32) (local $props i64)
    (global.set $__enumc_epoch (i32.add (global.get $__enumc_epoch) (i32.const 1)))
    (local.set $type (call $__ptr_type (local.get $obj)))
    (if (i32.eq (local.get $type) (i32.const ${PTR.HASH}))
      (then (call $__hash_hide (local.get $obj) (local.get $key) (local.get $mark)) (return)))
    (local.set $off (call $__ptr_offset (local.get $obj)))
    (if (i32.and (i32.ge_u (local.get $off) (i32.const 16)) ${hasPropsSidecarWat('(local.get $type)', '(local.get $obj)')})
      (then
        (local.set $props (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))${recordsOn() ? `
        ;; a record's slots have no mark: its properties move to a dictionary, whose entries have
        (if ${isRecordWat('(local.get $props)')}
          (then
            (local.set $props (call $__rec_hash (local.get $props)))
            (i64.store (i32.sub (local.get $off) (i32.const 16)) (local.get $props))))` : ''}
        (call $__hash_hide (local.get $props) (local.get $key) (local.get $mark))))
    (if (f64.ne (global.get $__dyn_props) (f64.const 0))
      (then (call $__hash_hide (call $__ihash_get_local (i64.reinterpret_f64 (global.get $__dyn_props))
        (i64.reinterpret_f64 (f64.convert_i32_s (local.get $off)))) (local.get $key) (local.get $mark)))))`

  // Tag-dispatched delete (mirrors __dyn_set's dispatch). Successful deletion
  // returns 1, including absent properties; nonconfigurable own properties throw.
  // Header types (ARRAY non-shifted, OBJECT heap-only,
  // TYPED/HASH/SET/MAP) carry propsPtr at off-16; others fall back to the global
  // __dyn_props hash keyed by offset.
  // Schema-aware delete arm: when the receiver is an OBJECT with a known schema and
  // the key matches a static slot, overwrite that slot with UNDEF_NAN so subsequent
  // reads see `delete obj.a; obj.a → undefined`, and mark the slot deleted in the
  // header mask (layout.js's deleted-slot mask) so presence and enumeration tell
  // it from a present undefined. Without the slot write, the shadow-store delete
  // alone would leave the structural slot intact and a later ctx[k] read would
  // re-surface the original value.
  const buildObjectSchemaDelArm = () => (ctx.schema.list.length > 0 || ctx.core.includes.has('__jp_obj')) ? `
    (if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.OBJECT}))
                 (i32.ne (global.get $__schema_tbl) (i32.const 0)))
      (then
        ${neverBareWat(`(i32.ne (i32.const 0) ${bareWat('(local.get $obj)')})`)}
        (local.set $idx (call $__schema_slot (local.get $obj) (local.get $key)))
        (if (i32.ge_s (local.get $idx) (i32.const 0))
          (then
            ${durableMaskSnapIR('off', 'idx')}
            (i64.store (i32.add (local.get $off) (i32.shl (local.get $idx) (i32.const 3))) (i64.const ${UNDEF_NAN}))
            ${markDeletedSlotWat('$off', '$idx', true, headedWat('(local.get $obj)'))}
            (global.set $__enumc_epoch (i32.add (global.get $__enumc_epoch) (i32.const 1)))
            (local.set $hit (i32.const 1))))
        ${viewsOn() ? `;; an accessor's own name (__view_find): both its slots go
        (if (i32.eqz (local.get $hit)) (then
          (if (call $__view_del (local.get $obj) (local.get $key)) (then
            (global.set $__enumc_epoch (i32.add (global.get $__enumc_epoch) (i32.const 1)))
            (local.set $hit (i32.const 1))))))` : ''}))` : ''

  const deletePropertyErrorWat = () => `
    (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.DELETE_PROPERTY)})))
    (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.DELETE_PROPERTY)}))`

  ctx.core.stdlib['__dyn_del'] = () => {
    const past = [...(ctx.linkDemand.inheritedDeletes ? ['__own_lacks'] : []), ...(ctx.linkDemand.hiddenMembers ? ['__hides_member'] : [])].map(test => `(call $${test} (local.get $obj) (local.get $key))`)
    return `(func $__dyn_del (param $obj i64) (param $key i64) (result i32)
    (local $root i64) (local $props i64) (local $oldProps i64)
    (local $off i32) (local $type i32) (local $hit i32) (local $delidx i32) ${buildObjectSchemaSetLocals()}
    ${requireReceiverWat('(local.get $obj)', ERR.OBJECT_NULLISH)}
    ;; ToPropertyKey — see __dyn_get_t. Stored keys are strings or Symbol identities.
    (if (i32.eqz (call $__is_str_key (local.get $key)))
      (then (local.set $key (call $__to_key (local.get $key)))))
    (local.set $off (i32.wrap_i64 (i64.and (local.get $obj) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $type (i32.wrap_i64 (i64.and (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    ;; Numbers have no properties to delete; their raw bits are not pointer tags.
    (if (f64.eq (f64.reinterpret_i64 (local.get $obj)) (f64.reinterpret_i64 (local.get $obj)))
      (then (return (i32.const 1))))
    (if (i32.or (i32.eq (local.get $type) (i32.const ${PTR.ATOM}))
                (i32.eq (local.get $type) (i32.const ${PTR.BIGINT})))
      (then (return (i32.const 1))))
    ${past.length ? `;; What its class gives an object is not its own, and stays (ECMA-262 10.1.10.1).
    (if ${past.length > 1 ? `(i32.or ${past.join(' ')})` : past[0]} (then (return (i32.const 1))))` : ''}
    ${ctx.linkDemand.external ? `(if (i32.eq (local.get $type) (i32.const ${PTR.EXTERNAL}))
      (then
        (if (i32.eqz (call $__ext_delete (local.get $obj) (local.get $key)))
          (then ${deletePropertyErrorWat()}))
        (return (i32.const 1))))` : ''}
    ;; Built-in nonconfigurable own properties. Compare unsigned indices against
    ;; unsigned lengths: a typed byte array need not fit the signed i32 domain.
    (if (i32.or (i32.eq (local.get $type) (i32.const ${PTR.STRING}))
                (i32.eq (local.get $type) (i32.const ${PTR.ARRAY})))
      (then
        (if (call $__key_eq (local.get $key) (i64.const ${LENGTH_SSO_I64}))
          (then ${deletePropertyErrorWat()}))))
    (if (i32.eq (local.get $type) (i32.const ${PTR.STRING}))
      (then
        (if (i32.lt_u (call $__str_u32_idx (local.get $key)) (call $__str_length (local.get $obj)))
          (then ${deletePropertyErrorWat()}))
        (return (i32.const 1))))
    (if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.TYPED}))
                (i32.eqz (i32.and (call $__ptr_aux (local.get $obj)) (i32.const ${DATA_VIEW_FLAG}))))
      (then
        (if (i32.lt_u (call $__str_u32_idx (local.get $key)) (call $__len (local.get $obj)))
          (then ${deletePropertyErrorWat()}))))
    ${ctx.schema.regexSids.size ? `(if (i32.and (call $__is_regexp (local.get $obj))
      (i32.eq (call $__schema_slot (local.get $obj) (local.get $key)) (i32.const 0)))
      (then ${deletePropertyErrorWat()}))` : ''}
    ;; HASH receiver is ITS OWN storage (dictionary-mode {} — __dyn_set/__dyn_get
    ;; write/read its entry table directly): delete the entry there. Every arm
    ;; below only probes the props SIDECAR, which a dictionary doesn't use for
    ;; its own keys — without this arm, delete d[k] silently no-ops.
    (if (i32.eq (local.get $type) (i32.const ${PTR.HASH}))
      (then (drop (call $__hash_del_local (local.get $obj) (local.get $key))) (return (i32.const 1))))
    ${buildObjectSchemaDelArm()}
    ;; CLOSURE with no env: rekey to function table index (parallels __dyn_set / __dyn_get_t_h).
    (if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.CLOSURE})) (i32.eqz (local.get $off)))
      (then (local.set $off (i32.sub (i32.const -1)
        (i32.wrap_i64 (i64.and (i64.shr_u (local.get $obj) (i64.const ${LAYOUT.AUX_SHIFT})) (i64.const ${LAYOUT.AUX_MASK})))))))
    ;; ARRAY: follow forwarding chain to landed base.
    (if (i32.eq (local.get $type) (i32.const ${PTR.ARRAY}))
      (then
        (block $done
          (loop $follow
            (br_if $done (i32.lt_u (local.get $off) (i32.const 16)))
            ;; $__heap_end64 (i64), not i32.shl (memory.size) 16: at the wasm32 ceiling
            ;; (memory.size()==65536 pages), the i32 form overflows to exactly 0 —
            ;; see layout.js's followForwardingWat comment for the full account.
            (br_if $done (i64.gt_u (i64.extend_i32_u (local.get $off)) (global.get $__heap_end64)))
            (br_if $done (i32.ne (i32.load (i32.sub (local.get $off) (i32.const 4))) (i32.const -1)))
            (local.set $off (i32.load (i32.sub (local.get $off) (i32.const 8))))
            (br $follow)))
        ;; Canonical-index key → element home (mirrors __dyn_set/__dyn_get):
        ;; delete arr[i] leaves a hole (undefined), length unchanged — JS
        ;; semantics. OOB delete is a no-op that still reports success.
        (if (i32.ge_u (local.get $off) (i32.const 16))
          (then
            (local.set $delidx (i32.const -1))
            (if (i32.lt_u (i32.sub (if (result i32) (i64.ne (i64.and (local.get $key) (i64.const ${SSO_BIT_I64})) (i64.const 0))
              (then (i32.and (i32.wrap_i64 (local.get $key)) (i32.const 127)))
              (else (i32.load16_u (i32.wrap_i64 (i64.and (local.get $key) (i64.const ${LAYOUT.OFFSET_MASK})))))) (i32.const 48)) (i32.const 10))
              (then (local.set $delidx (call $__str_arr_idx (local.get $key)))))
            (if (i32.ge_s (local.get $delidx) (i32.const 0))
              (then
                (if (i32.lt_u (local.get $delidx) (i32.load (i32.sub (local.get $off) (i32.const 8))))
                  (then (i64.store (i32.add (local.get $off) (i32.shl (local.get $delidx) (i32.const 3))) (i64.const ${TOMB_NAN}))))
                (return (i32.const 1))))))))
    ;; DURABLE-RECEIVER POLICY (see __dyn_get_t_h's declaration comment for the
    ;; full rationale): a durable receiver's key can live in EITHER the global
    ;; table (runtime-written) or its off-16 sidecar (init-time-written) — try
    ;; BOTH, not just the first that resolves. This is the
    ;; delete-specific twist: a key set at init then reassigned at runtime
    ;; exists in BOTH places (global shadows it for reads), so deleting only
    ;; the global copy would leave the stale sidecar entry to resurface on the
    ;; next get once the (now correctly empty) global lookup falls through to
    ;; it. HASH is exempted — it is its own storage.
    (if (i32.and (i32.ne (local.get $type) (i32.const ${PTR.HASH}))
                 (i32.lt_u (local.get $off) ${heapResetWat()}))
      (then
        (if (i32.eqz ${dynPropsFilterMissIR('(local.get $off)')})
          (then
            (local.set $root (i64.reinterpret_f64 (global.get $__dyn_props)))
            (if (i64.ne (local.get $root) (i64.const 0))
              (then
                (local.set $props (call $__ihash_get_local (local.get $root) (i64.reinterpret_f64 (f64.convert_i32_s (local.get $off)))))
                (if (i32.eqz (call $__is_nullish (local.get $props)))
                  (then (drop (call $__hash_del_local (local.get $props) (local.get $key)))))))))
        (if (i32.and ${hasPropsSidecarWat('(local.get $type)', '(local.get $obj)')} (i32.ge_u (local.get $off) (i32.const 16)))
          (then
            (local.set $oldProps (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))
            ${recordsOn() ? `(if ${isRecordWat('(local.get $oldProps)')} (then (call $__rec_del (local.get $oldProps) (local.get $key))))` : ''}
            (if (i32.eq
                  (i32.wrap_i64 (i64.and (i64.shr_u (local.get $oldProps) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK})))
                  (i32.const ${PTR.HASH}))
              (then (drop (call $__hash_del_local (local.get $oldProps) (local.get $key)))))))
        (return (i32.const 1))))
    ;; ARRAY landed propsPtr (HASH-tagged means real sidecar; else fall through
    ;; to global). Ephemeral only — durable receivers already returned above.
    (if (i32.and (i32.eq (local.get $type) (i32.const ${PTR.ARRAY}))
                 (i32.and (i32.ge_u (local.get $off) (i32.const 16))
                   (i32.ge_u (local.get $off) ${heapResetWat()})))
      (then
        (local.set $oldProps (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))
        ${recordsOn() ? `(if ${isRecordWat('(local.get $oldProps)')} (then (call $__rec_del (local.get $oldProps) (local.get $key)) (return (i32.const 1))))` : ''}
        (if (i32.eq
              (i32.wrap_i64 (i64.and (i64.shr_u (local.get $oldProps) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK})))
              (i32.const ${PTR.HASH}))
          (then (drop (call $__hash_del_local (local.get $oldProps) (local.get $key))) (return (i32.const 1))))))
    ;; OBJECT heap: propsPtr directly at off-16 — ephemeral only.
    (if (i32.and ${bareOn() ? `(i32.and (i32.eq (local.get $type) (i32.const ${PTR.OBJECT})) ${headedWat('(local.get $obj)')})` : `(i32.eq (local.get $type) (i32.const ${PTR.OBJECT}))`}
                 (i32.ge_u (local.get $off) ${heapResetWat()}))
      (then
        (local.set $oldProps (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))
        (if (i64.eqz (local.get $oldProps)) (then (return (i32.const 1))))
        (drop (call $__hash_del_local (local.get $oldProps) (local.get $key))) (return (i32.const 1))))
    ;; Other header types (TYPED/HASH/SET/MAP) — ephemeral only. TYPED only when
    ;; OWNED (aux&8==0) — see hasPropsSidecarWat's doc; a VIEW falls through to
    ;; the global-table fallback below instead.
    (if (i32.and (i32.and (i32.ge_u (local.get $off) (i32.const 16)) (i32.ge_u (local.get $off) ${heapResetWat()}))
          (i32.or (i32.and (i32.eq (local.get $type) (i32.const ${PTR.TYPED}))
                            (i32.eqz (i32.and (call $__ptr_aux (local.get $obj)) (i32.const 8))))
            (i32.or (i32.eq (local.get $type) (i32.const ${PTR.HASH}))
              (i32.or (i32.eq (local.get $type) (i32.const ${PTR.SET}))
                      (i32.eq (local.get $type) (i32.const ${PTR.MAP}))))))
      (then
        (local.set $oldProps (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))
        (if (i64.eqz (local.get $oldProps)) (then (return (i32.const 1))))
        (drop (call $__hash_del_local (local.get $oldProps) (local.get $key))) (return (i32.const 1))))
    ;; Fallback: global __dyn_props keyed by offset.
    (local.set $root (i64.reinterpret_f64 (global.get $__dyn_props)))
    (if (i64.eqz (local.get $root)) (then (return (i32.const 1))))
    ;; Filter-proven absent: this offset was never inserted into __dyn_props,
    ;; so there's nothing to delete — skip the __ihash_get_local probe.
    (if ${dynPropsFilterMissIR('(local.get $off)')} (then (return (i32.const 1))))
    (local.set $props (call $__ihash_get_local (local.get $root) (i64.reinterpret_f64 (f64.convert_i32_s (local.get $off)))))
    (if (call $__is_nullish (local.get $props)) (then (return (i32.const 1))))
    (drop (call $__hash_del_local (local.get $props) (local.get $key)))
    (i32.const 1))`
  }

  // Called on EVERY array shift/grow once __dyn_set is included (module has any
  // dynamic-prop write) — almost always a miss (arrays with dyn props are rare).
  // The filter bit lets a miss return in O(1) globals-only work instead of an
  // __ihash_get_local probe (hash + bucket walk). Sound: a clear bit proves
  // $oldOff was never inserted, so the probe below would find nothing anyway.
  // Returns i32 1 if an entry was found+rekeyed, 0 on a no-op — callers use this
  // to know whether to mark the relocated array's header (see DYN_PROPS_GLOBAL_SENTINEL).
  ctx.core.stdlib['__dyn_move'] = `(func $__dyn_move (param $oldOff i32) (param $newOff i32) (result i32)
    (local $props i64) (local $root i64)
    (if (f64.eq (global.get $__dyn_props) (f64.const 0)) (then (return (i32.const 0))))
    (if ${dynPropsFilterMissIR('(local.get $oldOff)')} (then (return (i32.const 0))))
    (local.set $props (call $__ihash_get_local (i64.reinterpret_f64 (global.get $__dyn_props)) (i64.reinterpret_f64 (f64.convert_i32_s (local.get $oldOff)))))
    (if (call $__is_nullish (local.get $props)) (then (return (i32.const 0))))
    (local.set $root (call $__ihash_set_local (i64.reinterpret_f64 (global.get $__dyn_props)) (i64.reinterpret_f64 (f64.convert_i32_s (local.get $newOff))) (local.get $props)))
    (global.set $__dyn_props (f64.reinterpret_i64 (local.get $root)))
    ${dynPropsFilterSetIR('(local.get $newOff)')}
    ;; for-in enum cache: props re-keyed to a relocated receiver — global-side
    ;; enumeration state changed without touching a site cache's key. Move the epoch.
    (global.set $__enumc_epoch (i32.add (global.get $__enumc_epoch) (i32.const 1)))
    (i32.const 1))`

  // Generated HASH probe functions
  ctx.core.stdlib['__hash_set'] = () => genUpsertGrow('__hash_set', MAP_ENTRY, '$__str_hash', propEqG, PTR.HASH, false, ctx.linkDemand.external, true)
  ctx.core.stdlib['__hash_get'] = () => genLookup('__hash_get', MAP_ENTRY, '$__str_hash', propEqG, PTR.HASH, true, ctx.linkDemand.external)
  ctx.core.stdlib['__hash_has'] = () => genLookup('__hash_has', MAP_ENTRY, '$__str_hash', propEqG, PTR.HASH, false, ctx.linkDemand.external)

  // === `delete obj[k]`: lift from prepare for computed-key removal ===
  // Static-key `delete obj.x` / `delete obj["x"]` is rejected in prepare (fixed schema);
  // only the runtime-dispatched form reaches here. Return true after deletion
  // or a missing key; nonconfigurable own properties throw.
  ctx.core.emit['delete'] = (obj, key) => {
    inc('__dyn_del')
    if (!ctx.linkDemand.inheritedDeletes && ctx.schema.list.some((names, sid) => ctx.schema.inherited.has(names) && (ctx.summary.deletableSchema(sid) || ctx.schema.isErrorSid(sid) && ctx.summary.deletesUnknown()))) {
      setLinkDemand('inheritedDeletes')
      ownView()
    }
    return typed(['call', '$__dyn_del', asI64(storedValue(obj)), asI64(storedValue(key))], 'i32')
  }

  // `key` (a non-literal key's value) names a slot `obj` holds as no own property (__own_lacks)
  const ownView = () => { if (!ctx.scope.globals.has('__schema_own_view')) declGlobal('__schema_own_view', 'i32') }
  const ownLacks = (obj, key) => {
    ownView()
    inc('__own_lacks')
    return ['call', '$__own_lacks', ['i64.reinterpret_f64', obj], ['i64.reinterpret_f64', key]]
  }

  // `__holds_member(o, 'k')`, the runtime's own question: whether the object itself holds `k`, a class's member its
  // instance carries included, which JavaScript has on the prototype and `Object.hasOwn` answers no for.
  ctx.core.emit.__holds_member = (obj, key) => ctx.core.emit['in'](key, obj, 'held')

  // === `in` operator: key in obj → HASH key existence check ===
  // `own` is the own-property probe of Object.hasOwn/hasOwnProperty: its
  // receiver passes through ToObject, so only a nullish one throws and a
  // primitive answers for itself (a string its indices and length). `'held'`
  // is that of __holds_member.
  ctx.core.emit['in'] = (key, obj, own = false) => {
    const objType = typeof obj === 'string' ? lookupValType(obj) : valTypeOf(obj)
    // A literal name may be held elsewhere than among the receiver's own keys:
    // each place in turn answers beside the probe of those after it.
    const name = Array.isArray(key) && key[0] === 'str' && !key[1].endsWith(ACCESSOR_GET) && !key[1].endsWith(ACCESSOR_SET) ? key[1] : null
    const beside = (place, test) => {
      const recv = typeof obj === 'string' ? obj : temp('in_o'), has = test(recv)
      if (has === null) return null
      const probe = typed(['i32.or', asI32(has), asI32(ctx.core.emit['in'](Object.assign(['str', name], { place }), recv, own))], 'i32')
      return recv === obj ? probe : typed(['block', ['result', 'i32'], ['local.set', `$${recv}`, asF64(storedValue(obj))], probe], 'i32')
    }
    // What the prototype of a builtin's kind gives it (compile/emit/method-presence.js)
    if (!own && name !== null && !key.place) {
      if (alwaysInherits(kindOf(obj), name)) return typed(typeof obj === 'string' ? ['i32.const', 1] : ['block', ['result', 'i32'], ['drop', asF64(storedValue(obj))], ['i32.const', 1]], 'i32')
      const probe = beside(1, recv => inherits(recv, name))
      if (probe !== null) return probe
    }
    // A class member (jzify/classes.js): an instance of a class with it has it,
    // as through a prototype, not as its own; a store under the name on any
    // receiver is an own property the ordinary probe finds.
    if (!own && name !== null && !(key.place > 1) && (objType == null || objType === VAL.OBJECT) && classHasMember(name)) {
      const held = methodHolders(obj, name)   // (a receiver of listed classes, no slot of the name and no store under a computed key beside them)
      return held?.alone && !held.nullable && ctx.summary.at(ctx.func.current).openSidOfExpr(obj) == null ? classMemberIn(obj, name) : beside(2, recv => classMemberIn(recv, name))
    }
    if (objType == null || objType === VAL.TYPED) {
      ctx.module.include('typedarray')
      setLinkDemand('typedProperties')
    }
    // an accessor lives in its `x__get` / `x__set` slot (jzify/classes.js):
    // `'x' in o` holds through either (a class over a builtin installs one
    // beside its storage, as core.js accessorRead has it)
    if (name !== null && !(key.place > 2) && ctx.transform.accessorNames?.has(name) &&
      (objType == null || objType === VAL.OBJECT || objType === VAL.CLOSURE || ctx.transform.dynamicAccessorNames?.has(name)))
      return beside(3, recv => typed(['i32.or', asI32(ctx.core.emit['in'](['str', name + ACCESSOR_GET], recv, own)), asI32(ctx.core.emit['in'](['str', name + ACCESSOR_SET], recv, own))], 'i32'))

    // A precise, closed OBJECT schema answers membership without reading a
    // field value or pulling the dynamic-property runtime. This is both more
    // correct (a present null/undefined field still exists) and smaller/faster
    // than __dyn_get + a nullish test. Computed writes or literal writes beyond
    // the schema reopen the shape and retain the generic runtime path below.
    const schemaId = typeof obj === 'string' && objType === VAL.OBJECT ? ctx.schema.idOf(obj) : null
    const schema = schemaId != null ? ctx.schema.list[schemaId] : null
    // A schema inferred onto a call result/parameter/container read proves only
    // layout, not fresh identity: another alias can grow the same object without
    // touching this name's write facts. Require both an exact binding schema and
    // the whole-program proof that every value definition is a direct literal.
    const schemaBound = schemaId != null && ctx.types.literalObjectVars?.has(obj)
    const literalWrites = schema && ctx.types.literalWriteKeys?.get(obj)
    let hasOutOfSchemaWrite = false
    if (literalWrites) for (const prop of literalWrites) if (!schema.includes(prop)) {
      hasOutOfSchemaWrite = true
      break
    }
    // its own properties: an accessor is present by its name, a hidden slot as
    // itself (module/schema.js ownKeys); `in` finds its prototype's members too
    const members = schema && (own ? ownKeys(schema) : presentKeys(schema))
    let compareCost = 0
    if (members) for (const prop of members) {
      compareCost += ctx.features.sso && ssoEncode(String(prop)) ? 1 : 3
      if (compareCost > IN_SCHEMA_COMPARE_BUDGET) break
    }
    const schemaClosed = !ctx.types.anyDelete && schemaBound && compareCost <= IN_SCHEMA_COMPARE_BUDGET &&
      ctx.types.nameEscapes != null && ctx.types.dynWriteVars != null &&
      ctx.types.literalWriteKeys != null && !ctx.types.nameEscapes.has(obj) &&
      !ctx.types.dynWriteVars.has(obj) && !hasOutOfSchemaWrite &&
      ctx.summary?.at(ctx.func.current).openSidOfExpr(obj) == null   // a store the per-name census cannot see
    if (schemaClosed) {
      if (Array.isArray(key) && key[0] === 'str')
        return typed(['i32.const', members.includes(key[1]) ? 1 : 0], 'i32')

      const contentCompare = members.some(prop => !ctx.features.sso || !ssoEncode(String(prop)))
      inc('__is_str_key', '__to_key')
      if (contentCompare) inc('__key_eq')
      const keyTmp = temp('in_key')
      const keyVal = ['local.get', `$${keyTmp}`]
      const keyBits = ['i64.reinterpret_f64', keyVal]
      let present = ['i32.const', 0]
      // Nested result-if chain short-circuits on the first matching field.
      // Canonical SSO keys need only bit equality; longer/non-ASCII names use
      // content equality so host/runtime-built strings remain correct.
      for (let i = members.length - 1; i >= 0; i--) {
        const prop = String(members[i])
        const propBits = asI64(emit(['str', prop]))
        const same = ctx.features.sso && ssoEncode(prop)
          ? ['i64.eq', keyBits, propBits]
          : ['call', '$__key_eq', keyBits, propBits]
        present = ['if', ['result', 'i32'], same,
          ['then', ['i32.const', 1]], ['else', present]]
      }
      return typed(['block', ['result', 'i32'],
        ['local.set', `$${keyTmp}`, asF64(storedValue(key))],
        ['if', ['i32.eqz', ['call', '$__is_str_key', keyBits]],
          ['then', ['local.set', `$${keyTmp}`, ['f64.reinterpret_i64', ['call', '$__to_key', keyBits]]]]],
        present], 'i32')
    }

    if (Array.isArray(key) && key[0] === 'str') {
      const prop = key[1]
      const present = typeof obj === 'string' && ctx.summary?.at(ctx.func.current).mayBeNullishExpr(obj) === false
      if (prop === 'length' && objType === VAL.TYPED && present) {
        inc('__ptr_aux')
        return typed(['i32.eqz', ['i32.and', ['call', '$__ptr_aux', asI64(emit(obj))], ['i32.const', DATA_VIEW_FLAG]]], 'i32')
      }
      if (prop === 'length' && objType === VAL.ARRAY && present)
        return typed(['i32.const', 1], 'i32')

      const schemaIdx = present && objType === VAL.OBJECT ? ctx.schema.slotOf(obj, prop) : -1
      if (!ctx.types.anyDelete && schemaIdx >= 0 && !(own && inheritingSids(prop).length))
        return typed(['i32.const', 1], 'i32')
      // A schema MISS does not prove absence: an OBJECT can carry off-schema
      // dynamic props (`o.z = …` → __dyn_set's propsPtr), and under the self-compile
      // kernel schema.slotOf can under-resolve even an in-schema key. Don't fold to
      // a static 0 — fall through to the runtime probe below, which looks the
      // property up through the read's own chain (__dyn_has; OBJECT is in
      // `hasDynProps`) and reports presence, a null or undefined value included.
    }

    const keyTmp = temp()
    const objTmp = temp()
    const idxTmp = tempI32('in_idx')
    const typeTmp = tempI32('in_type')
    const outTmp = tempI32('in_out')

    const keyVal = ['local.get', `$${keyTmp}`]
    const objVal = ['local.get', `$${objTmp}`]
    const idxVal = ['local.get', `$${idxTmp}`]
    const typeVal = ['local.get', `$${typeTmp}`]
    const isStringKey = ['call', '$__is_str_key', ['i64.reinterpret_f64', keyVal]]
    const isStringLike = ['i32.eq', typeVal, ['i32.const', PTR.STRING]]
    const isArrayLike = ['i32.or',
      ['i32.eq', typeVal, ['i32.const', PTR.ARRAY]],
      ['i32.eq', typeVal, ['i32.const', PTR.TYPED]]]
    const hasDynProps = ['i32.or',
      ['i32.eq', typeVal, ['i32.const', PTR.OBJECT]],
      ['i32.or',
        ['i32.or',
          ['i32.eq', typeVal, ['i32.const', PTR.ARRAY]],
          ['i32.eq', typeVal, ['i32.const', PTR.TYPED]]],
        ['i32.or',
          ['i32.eq', typeVal, ['i32.const', PTR.STRING]],
          ['i32.or',
            ['i32.or',
              ['i32.eq', typeVal, ['i32.const', PTR.SET]],
              ['i32.eq', typeVal, ['i32.const', PTR.MAP]]],
            ['i32.or', ['i32.eq', typeVal, ['i32.const', PTR.CLOSURE]],
              ['i32.eq', typeVal, ['i32.const', PTR.BUFFER]]]]]]]

    // `in` finds a class's statics its bases hold too (__dyn_has_chain)
    const has = !own && ctx.linkDemand.staticBase && (objType == null || objType === VAL.CLOSURE) ? '__dyn_has_chain' : '__dyn_has'
    inc('__ptr_type', '__len', '__str_length', '__hash_has', '__is_str_key', '__to_key', has, '__ptr_offset', own ? '__is_nullish' : '__is_object')
    // The receiver may be a host object, which the host answers for, as dot
    // reads ask it (array.js ensureHostOpaqueGet).
    const ext = demandHostReceiver()
    if (ext) inc('__ext_has')
    const dynHas = () => ['call', '$' + has, ['i64.reinterpret_f64', objVal], ['i64.reinterpret_f64', keyVal]]
    // An own-property probe: the probe finds a slot some layout holds as no
    // own property (module/schema.js ownKeys), which a receiver of that layout
    // lacks: a literal key's layouts by their ids, any other key by the
    // layout's own-name view (__own_lacks).
    const layoutIs = (sid) => ['i64.eq', ['i64.and', ['i64.reinterpret_f64', objVal], ['i64.const', OBJECT_SCHEMA_HI_MASK]], ['i64.const', objectSchemaGuardHex(sid)]]
    const strict = own && own !== 'held'
    const sids = strict && Array.isArray(key) && key[0] === 'str' ? inheritingSids(key[1]) : null
    const lacks = !strict ? null : sids ? (sids.length ? sids.map(layoutIs).reduce((a, b) => ['i32.or', a, b]) : null)
      : ctx.schema.inherited.size ? ownLacks(objVal, keyVal) : null
    // (nor is a class's member the instance holds beside its layout one: __hide_member)
    const hides = strict && ctx.transform.hidesMembers ? (inc('__hides_member'), ['call', '$__hides_member', ['i64.reinterpret_f64', objVal], ['i64.reinterpret_f64', keyVal]]) : null
    const none = lacks && hides ? ['i32.or', lacks, hides] : lacks ?? hides
    const answer = none ? ['if', ['result', 'i32'], ['local.get', `$${outTmp}`], ['then', ['i32.eqz', none]], ['else', ['i32.const', 0]]] : ['local.get', `$${outTmp}`]

    return typed(['block', ['result', 'i32'],
      ['local.set', `$${keyTmp}`, asF64(storedValue(key))],
      ['local.set', `$${objTmp}`, asF64(storedValue(obj))],
      ['if', own ? ['call', '$__is_nullish', ['i64.reinterpret_f64', objVal]] : ['i32.eqz', ['call', '$__is_object', ['i64.reinterpret_f64', objVal]]],
        ['then', ['drop', throwTypeErrorIR()]]],
      ['local.set', `$${outTmp}`, ['i32.const', 0]],
      ['local.set', `$${typeTmp}`, ['call', '$__ptr_type', ['i64.reinterpret_f64', objVal]]],
      ['local.set', `$${idxTmp}`, ['i32.trunc_sat_f64_s', keyVal]],

      ['if', ['i32.and',
        ['f64.eq', keyVal, keyVal],
        ['i32.and',
          ['f64.eq', ['f64.convert_i32_s', idxVal], keyVal],
          ['i32.ge_s', idxVal, ['i32.const', 0]]]],
        ['then',
          ['if', isStringLike,
            ['then', ['local.set', `$${outTmp}`, ['i32.lt_u', idxVal, ['call', '$__str_length', ['i64.reinterpret_f64', objVal]]]]]],
          ['if', isArrayLike,
            ['then', ['local.set', `$${outTmp}`, ['i32.lt_u', idxVal, ['call', '$__len', ['i64.reinterpret_f64', objVal]]]],
              ['if', ['i32.and', ['local.get', `$${outTmp}`], ['i32.eq', typeVal, ['i32.const', PTR.ARRAY]]],
                ['then', ['local.set', `$${outTmp}`, ['i64.ne',
                  ['i64.load', ['i32.add', ['call', '$__ptr_offset', ['i64.reinterpret_f64', objVal]], ['i32.shl', idxVal, ['i32.const', 3]]]],
                  ['i64.const', TOMB_NAN]]]]]]]]],

      ['if', hasDynProps,
        ['then', ['local.set', `$${outTmp}`, dynHas()]]],

      ['if', ['i32.eq', typeVal, ['i32.const', PTR.HASH]],
        ['then', ['local.set', `$${outTmp}`,
          ['if', ['result', 'i32'], isStringKey,
            ['then', ['call', '$__hash_has', ['i64.reinterpret_f64', objVal], ['i64.reinterpret_f64', keyVal]]],
            ['else', ['call', '$__hash_has', ['i64.reinterpret_f64', objVal], ['call', '$__to_key', ['i64.reinterpret_f64', keyVal]]]]]]]],

      ...(ext ? [['if', ['i32.eq', typeVal, ['i32.const', PTR.EXTERNAL]],
        ['then', ['local.set', `$${outTmp}`, ['call', '$__ext_has',
          ['i64.reinterpret_f64', objVal], ['i64.reinterpret_f64', keyVal]]]]]] : []),

      answer], 'i32')
  }

  // === iterable normalization: Set/Map → dense Array ===

  // `for (x of coll)` and `[...coll]` iterate in *value* order, but a Set/Map
  // stores entries in a sparse open-addressing table (live slots scattered among
  // empties). Index access `coll[i]` would read raw slot words. So normalize a
  // Set→keys-array / Map→[k,v]-entries-array once at loop/spread setup; an Array,
  // String, or TypedArray is already index-iterable and passes through untouched
  // (no copy). `valTypeOf(['()','__iter_arr',x])` (src/kind.js) mirrors this:
  // Set/Map → ARRAY, everything else → x's own type, so the downstream `arr[i]`
  // / `.length` dispatch stays statically typed.
  // `all`: a spread, which takes every value before it goes on (call-args.js stageSpreadSource)
  const iterArray = (src, proof = src, all = false) => {
    const view = ctx.summary?.at(ctx.func.current)
    const nullish = view?.mayBeNullishExpr(proof) === true
    const vt = valTypeOf(proof), typedArray = vt === VAL.TYPED && view?.typedPayloadCtorOfExpr(proof) != null
    // Where the program resizes buffers, a typed array its buffer ends before
    // is a TypeError to iterate, as its iterator's first step throws (module/typedarray.js `$__ta_valid`).
    const resizable = !!ctx.features.resizable
    const valid = (t) => (ctx.runtime.throws = true, inc('__ta_valid'), ['call', '$__ta_valid', ['i64.reinterpret_f64', ['local.get', `$${t}`]]])
    if (!nullish && typedArray && resizable) {
      const t = temp('iter')
      return typed(['block', ['result', 'f64'], ['local.set', `$${t}`, asF64(emit(src))], valid(t), ['local.get', `$${t}`]], 'f64')
    }
    if (!nullish && (vt === VAL.ARRAY || typedArray))
      return asF64(emit(src))
    const stringPoints = ir => { ctx.module.include('string'); inc('__str_points'); return ['call', '$__str_points', ['i64.reinterpret_f64', ir]] }
    if (!nullish && vt === VAL.STRING) return typed(stringPoints(asF64(emit(src))), 'f64')
    const t = temp('iter')
    const bind = ['local.set', `$${t}`, storedValue(src)]
    if (!nullish && vt === VAL.SET) return typed(['block', ['result', 'f64'], bind, collKeysFromTemp(t, SET_ENTRY, 8, true)], 'f64')
    if (!nullish && vt === VAL.MAP) return typed(['block', ['result', 'f64'], bind, collEntriesFromTemp(t, MAP_ENTRY, 8, 16, true)], 'f64')
    // Unknown receiver: resolve the kind once at runtime (loop-invariant).
    // ES: for-of / spread over null/undefined is a TypeError ("x is not
    // iterable") — throw, per spec. The silent zero-iteration this replaces
    // masked two real self-compile miscompiles (a folded undefined-guard and a
    // never-armed matchAll swallowed their wrong undefineds into empty loops)
    // before they were caught. Only a present, known-kind source skips it.
    ctx.runtime.throws = true
    inc('__ptr_type', '__is_nullish')
    const missing = ['if', ['call', '$__is_nullish', ['i64.reinterpret_f64', ['local.get', `$${t}`]]],
      ['then', ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', errorCodeLiteral(ERR.ITERATE_NULLISH)]]], ['throw', '$__jz_err', ['f64.const', errorCodeLiteral(ERR.ITERATE_NULLISH)]]]]
    // A source of a known kind that may be missing (a field set on first
    // use): the missing one throws, the present one iterates as its kind.
    const known = vt === VAL.ARRAY ? ['local.get', `$${t}`]
      : typedArray ? resizable ? ['block', ['result', 'f64'], valid(t), ['local.get', `$${t}`]] : ['local.get', `$${t}`]
      : vt === VAL.STRING ? stringPoints(['local.get', `$${t}`])
      : vt === VAL.SET ? collKeysFromTemp(t, SET_ENTRY) : vt === VAL.MAP ? collEntriesFromTemp(t, MAP_ENTRY) : null
    if (known) return typed(['block', ['result', 'f64'], bind, missing, known], 'f64')
    // Unknown receiver: resolve the kind once at runtime (loop-invariant).
    inc('__ptr_aux')
    const ptrType = () => ['call', '$__ptr_type', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]
    // A host iterable is iterated by its protocol: the host's view of it pulls
    // one value per step, as the loop reads its length (interop `__ext_iter`);
    // a spread takes all of them at once, an array of the module.
    const notIterable = throwCodeIR(ERR.NOT_ITERABLE)
    const host = mayHoldHostValue(view?.kindOfExpr(proof))
    if (host) { setLinkDemand('external'); inc('__ext_iter') }
    const other = host ? ['if', ['result', 'f64'], ['i32.eq', ptrType(), ['i32.const', PTR.EXTERNAL]],
      ['then', ['f64.reinterpret_i64', ['call', '$__ext_iter', ['i64.reinterpret_f64', ['local.get', `$${t}`]], ['i32.const', all ? 1 : 0]]]], ['else', notIterable]] : notIterable
    return typed(['block', ['result', 'f64'], bind, missing,
      ['if', ['f64.eq', ['local.get', `$${t}`], ['local.get', `$${t}`]],
        ['then', ['drop', throwCodeIR(ERR.NOT_ITERABLE)]]],
      ['if', ['result', 'f64'], ['i32.eq', ptrType(), ['i32.const', PTR.SET]],
        ['then', collKeysFromTemp(t, SET_ENTRY, 8, true)],
        ['else', ['if', ['result', 'f64'], ['i32.eq', ptrType(), ['i32.const', PTR.MAP]],
          ['then', collEntriesFromTemp(t, MAP_ENTRY, 8, 16, true)],
          ['else', ['if', ['result', 'f64'], ['i32.eq', ptrType(), ['i32.const', PTR.STRING]],
            ['then', stringPoints(['local.get', `$${t}`])],
            ['else', ['if', ['result', 'f64'], ['i32.or',
              ['i32.eq', ptrType(), ['i32.const', PTR.ARRAY]],
              ['i32.and', ['i32.eq', ptrType(), ['i32.const', PTR.TYPED]],
                ['i32.eqz', ['i32.and', ['call', '$__ptr_aux', ['i64.reinterpret_f64', ['local.get', `$${t}`]]], ['i32.const', DATA_VIEW_FLAG]]]]],
              ['then', ...(resizable ? [valid(t)] : []), ['local.get', `$${t}`]], ['else', other]]]]]]]]], 'f64')
  }

  ctx.core.emit['__iter_arr'] = iterArray

  // Constructor-tolerant iterable normalization: ES's Set/Map CONSTRUCTORS
  // treat a nullish iterable as "skip iteration" (new Set(undefined) is an
  // EMPTY set — GetIterator is never reached), unlike for-of/spread where
  // nullish is a TypeError (__iter_arr above, which throws per spec). A
  // nullish value passes through unchanged here; the constructors' existing
  // non-ARRAY ptr-type guard then leaves the seed length at 0. This is also
  // self-compile-load-bearing: prepare's own `new Set(skip)` with an undefined
  // skip ran fine natively (host JS semantics) but threw the __iter_arr
  // TypeError when the compiler itself runs in-kernel — the census-row class.
  ctx.core.emit['__iter_arr_ctor'] = (src) => {
    const vt = ctx.summary?.at(ctx.func.current).mayBeNullishExpr(src) === true ? null : valTypeOf(src)
    if (vt === VAL.ARRAY || vt === VAL.STRING || vt === VAL.TYPED || vt === VAL.SET || vt === VAL.MAP)
      return emit(callNode('__iter_arr', src))
    inc('__is_nullish')
    const t = temp('iterc')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${t}`, storedValue(src)],
      ['if', ['result', 'f64'],
        ['call', '$__is_nullish', ['i64.reinterpret_f64', ['local.get', `$${t}`]]],
        ['then', ['local.get', `$${t}`]],
        ['else', asF64(emit(['()', '__iter_arr', ['__raw_local', t]]))]]], 'f64')
  }
}

// Walk a Set/Map backing table (bound f64 local `t`), copying one column of each
// live entry into a fresh dense Array sized to the live count. `stride` is the
// entry size (Set 16, Map 24); the first f64 word of each slot is the stored
// hash — 0 marks an empty slot (no tombstones: delete back-shifts). `fieldOff`
// picks the column: 8 = key (Set element / Map key), 16 = Map value. Mirrors
// object.js's hash*FromTemp. Used by `__iter_arr` and `.keys()`/`.values()`.
function collKeysFromTemp(t, stride, fieldOff = 8, readOnly = false) {
  inc('__ptr_offset', '__ptr_offset_fwd', '__cap', '__coll_order')
  const off = tempI32('cko'), cap = tempI32('ckc'), n = tempI32('ckn')
  const i = tempI32('cki'), ord = tempI32('ckr'), slot = tempI32('cks')
  // len is __coll_order's OWN live count, not the table's header length (core.js
  // __coll_order header comment: the two can disagree) — out MUST be sized to
  // what the fill loop below actually writes, or a header-trusting size leaves
  // its tail uninitialized (header too high) or reads past $ord (header too low).
  const out = allocPtr({ type: PTR.ARRAY, len: ['local.get', `$${n}`], tag: 'cka' })
  return ['block', ['result', 'f64'],
    ['local.set', `$${off}`, ['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]],
    ['local.set', `$${cap}`, ['call', '$__cap', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]],
    ['local.set', `$${ord}`, ['call', '$__coll_order', ['local.get', `$${off}`], ['local.get', `$${cap}`], ['i32.const', stride]]],
    ['local.set', `$${n}`, ['global.get', '$__coll_order_n']],
    collectionViewInit(out, n, readOnly),
    ...walk(i, ['local.get', `$${n}`], [
      ['local.set', `$${slot}`, ['i32.load', ['i32.add', ['local.get', `$${ord}`],
        ['i32.shl', ['local.get', `$${i}`], ['i32.const', 2]]]]],
      elemStore(out.local, i,
        ['f64.load', ['i32.add', ['local.get', `$${slot}`], ['i32.const', fieldOff]]])]),
    out.ptr]
}

// Like collKeysFromTemp but builds 2-element pair arrays — Map/Set `entries()`
// and `[...map]` yield pairs. Each live slot contributes a fresh 2-element Array
// [slot+aOff, slot+bOff] boxed into the output: Map entries use (8,16) → [k,v];
// Set entries use (8,8) → [v,v].
function collEntriesFromTemp(t, stride, aOff = 8, bOff = 16, readOnly = false) {
  inc('__ptr_offset', '__ptr_offset_fwd', '__cap', '__alloc_hdr', '__coll_order')
  const off = tempI32('ceo'), cap = tempI32('cec'), n = tempI32('cen')
  const i = tempI32('cei'), ord = tempI32('cer'), slot = tempI32('ces'), pair = tempI32('cep')
  // len is __coll_order's OWN live count, not the header length — see
  // collKeysFromTemp's comment above (same reasoning applies here).
  const out = allocPtr({ type: PTR.ARRAY, len: ['local.get', `$${n}`], tag: 'cea' })
  return ['block', ['result', 'f64'],
    ['local.set', `$${off}`, ['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]],
    ['local.set', `$${cap}`, ['call', '$__cap', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]],
    ['local.set', `$${ord}`, ['call', '$__coll_order', ['local.get', `$${off}`], ['local.get', `$${cap}`], ['i32.const', stride]]],
    ['local.set', `$${n}`, ['global.get', '$__coll_order_n']],
    collectionViewInit(out, n, readOnly),
    ...walk(i, ['local.get', `$${n}`], [
      ['local.set', `$${slot}`, ['i32.load', ['i32.add', ['local.get', `$${ord}`],
        ['i32.shl', ['local.get', `$${i}`], ['i32.const', 2]]]]],
      ['local.set', `$${pair}`, ['call', '$__alloc_hdr', ['i32.const', 2], ['i32.const', 2]]],
      ['f64.store', ['local.get', `$${pair}`],
        ['f64.load', ['i32.add', ['local.get', `$${slot}`], ['i32.const', aOff]]]],
      ['f64.store', ['i32.add', ['local.get', `$${pair}`], ['i32.const', 8]],
        ['f64.load', ['i32.add', ['local.get', `$${slot}`], ['i32.const', bOff]]]],
      elemStore(out.local, i, mkPtrIR(PTR.ARRAY, 0, ['local.get', `$${pair}`]))]),
    out.ptr]
}

// Internal normalization is consumed only by reads: for-of, spread and copying
// constructors. An empty view needs no heap allocation. Public iterator views
// retain fresh arrays; the count is the ordering helper's actual live count.
function collectionViewInit(out, count, readOnly) {
  if (!readOnly) return out.init
  const empty = staticArrayPtr([])
  return ['if', ['local.get', `$${count}`], ['then', out.init],
    ['else', ['local.set', `$${out.local}`, ['i32.const', empty.staticOff]]]]
}

// Array.prototype.keys() → dense Array of indices [0, 1, …, len-1] as numbers.
function arrIdxFromTemp(t) {
  inc('__len')
  const n = tempI32('ain'), i = tempI32('aii')
  const out = allocPtr({ type: PTR.ARRAY, len: ['local.get', `$${n}`], tag: 'aia' })
  return ['block', ['result', 'f64'],
    ['local.set', `$${n}`, ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]],
    out.init,
    ...walk(i, ['local.get', `$${n}`], [elemStore(out.local, i, ['f64.convert_i32_s', ['local.get', `$${i}`]])]),
    out.ptr]
}

// Array.prototype.entries() → dense Array of [index, element] pair arrays.
function arrEntriesFromTemp(t) {
  inc('__len', '__ptr_offset', '__ptr_offset_fwd', '__alloc_hdr')
  const n = tempI32('aen'), i = tempI32('aei'), src = tempI32('aes'), pair = tempI32('aep')
  const out = allocPtr({ type: PTR.ARRAY, len: ['local.get', `$${n}`], tag: 'aea' })
  return ['block', ['result', 'f64'],
    ['local.set', `$${n}`, ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]],
    out.init,
    ['local.set', `$${src}`, ['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]],
    ...walk(i, ['local.get', `$${n}`], [
      ['local.set', `$${pair}`, ['call', '$__alloc_hdr', ['i32.const', 2], ['i32.const', 2]]],
      ['f64.store', ['local.get', `$${pair}`], ['f64.convert_i32_s', ['local.get', `$${i}`]]],
      ['f64.store', ['i32.add', ['local.get', `$${pair}`], ['i32.const', 8]], arrayValue(elemLoad(src, i))],
      elemStore(out.local, i, mkPtrIR(PTR.ARRAY, 0, ['local.get', `$${pair}`]))]),
    out.ptr]
}

// TypedArray.prototype.entries() → dense Array of [index, element] pairs, reading each
// element width/kind-aware via __typed_get_idx, in its closure-argument form (the plain arrEntriesFromTemp uses a raw
// f64.load, wrong for non-f64 typed arrays). Guarded on __typed_get_idx being registered:
// it only is when the typedarray module is loaded, which is exactly when a PTR.TYPED
// value can exist — so when absent, this branch is dead and falls back to the receiver.
function arrEntriesFromTempTyped(t) {
  if (!ctx.core.stdlib['__typed_get_idx']) return ['local.get', `$${t}`]
  inc('__len', '__typed_get_idx', '__typed_elem_arg', '__alloc_hdr')
  const n = tempI32('aetn'), i = tempI32('aeti'), pair = tempI32('aetp')
  const out = allocPtr({ type: PTR.ARRAY, len: ['local.get', `$${n}`], tag: 'aet' })
  const P = () => ['i64.reinterpret_f64', ['local.get', `$${t}`]]
  return ['block', ['result', 'f64'],
    ['local.set', `$${n}`, ['call', '$__len', P()]],
    out.init,
    ...walk(i, ['local.get', `$${n}`], [
      ['local.set', `$${pair}`, ['call', '$__alloc_hdr', ['i32.const', 2], ['i32.const', 2]]],
      ['f64.store', ['local.get', `$${pair}`], ['f64.convert_i32_s', ['local.get', `$${i}`]]],
      // (the element in a pair's slot: a BigInt boxed, a NaN the one NaN)
      ['f64.store', ['i32.add', ['local.get', `$${pair}`], ['i32.const', 8]],
        ['call', '$__typed_elem_arg', P(), ['call', '$__typed_get_idx', P(), ['local.get', `$${i}`]]]],
      elemStore(out.local, i, mkPtrIR(PTR.ARRAY, 0, ['local.get', `$${pair}`]))]),
    out.ptr]
}
