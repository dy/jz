// Cache allocation clears its entries explicitly: arena reset reuses memory and the bump allocator
// does not promise zero-filled storage.

import { stringBytes } from '../src/string-data.js'
/**
 * JSON module — JSON.stringify and JSON.parse.
 *
 * stringify: recursive type-dispatch → string assembly in scratch buffer.
 * parse: recursive descent parser using globals for input position.
 * Objects use runtime schemas (dynamic keys). Arrays as standard jz arrays.
 *
 * @module json
 */

import { typed, asF64, asI64, toStrI64, temp, tempI32, nullExpr, undefExpr, allocPtr, slotAddr, mkPtrIR, extractF64Bits, NULL_WAT, UNDEF_NAN, UNDEF_WAT, FALSE_NAN, TRUE_NAN, FALSE_IR, TRUE_IR } from '../src/ir.js'
import { emit, bool, deps, storedValue } from '../src/bridge.js'
import { valTypeOf } from '../src/kind.js'
import { jsonConstString, jsonShapeStrings } from '../src/kind/shape.js'
import { VAL } from '../src/reps.js'
import { err, inc, PTR, LAYOUT, declGlobal } from '../src/ctx.js'
import { DEC_SIGNIFICAND, sciExponent, EL_SCALE } from './number.js'
import { heapResetWat, stringIndexWat } from './collection.js'
import { RESERVED as ATOM_RESERVED } from './symbol.js'
import { throwErrorWat } from './core/error-object.js'
import { errorCodeLiteral, ERR } from '../err-codes.js'
import { canonicalKeyOrder } from '../src/ast.js'
import { walkObjectProperties } from './object.js'
import { ENUM_DATA, ENUM_GET, bitSlots, viewsOn, enumViewsOn, hasSchemaRow } from './schema.js'
import { ACCESSOR_CALL } from '../src/compile/emit/accessor-call.js'
import { TO_JSON } from '../src/compile/emit/to-json.js'
import { openObjects } from '../src/compile/emit/open-objects.js'
import { owningTags } from '../src/member-uses.js'
import { demandHostReceiver } from '../src/compile/func-exports.js'
import print from 'watr/print'
import { internProbeWat } from './string.js'
import { bareOn, bareDeps, headedWat, objectBlock } from './core/bare.js'
import { deletedMaskWat, deletedSlotIR, DATA_VIEW_FLAG, TYPED_ELEM_BIGINT_FLAG, ssoBitI64Hex, ptrNanHex } from '../layout.js'

const SSO_BIT_I64 = ssoBitI64Hex()

// WAT: a packed short string's units (ASCII, up to 6, in the bits of `w`) at
// `dst` as UTF-16 where none needs an escape: its 7-bit lanes spread to 16-bit
// units, four in an i64 and two in an i32, and every unit of its length tested
// at once (U+0020 or above, not '"' or '\\'); `ok` set to whether it wrote. Six
// units go out whatever the length: the caller reserves them.

// WAT: a heap string's units copied four at a time from unit `i` while none of
// the four needs an escape (below U+0020, '"', '\\' or a surrogate: SWAR tests
// over the four 16-bit lanes, exact for whether a lane matches), at `dst`.
const quadCopyWat = (src, len, i, dst, w) => `
    (block $qd (loop $ql
      (br_if $qd (i32.gt_s (i32.add (local.get ${i}) (i32.const 4)) (local.get ${len})))
      (local.set ${w} (i64.load (i32.add (local.get ${src}) (i32.shl (local.get ${i}) (i32.const 1)))))
      (br_if $qd (i64.ne (i64.and (i64.or (i64.or
          (i64.and (i64.sub (local.get ${w}) (i64.const 0x0020002000200020)) (i64.xor (local.get ${w}) (i64.const -1)))
          (i64.and (i64.sub (i64.xor (local.get ${w}) (i64.const 0x0022002200220022)) (i64.const 0x0001000100010001))
            (i64.xor (i64.xor (local.get ${w}) (i64.const 0x0022002200220022)) (i64.const -1))))
        (i64.or
          (i64.and (i64.sub (i64.xor (local.get ${w}) (i64.const 0x005C005C005C005C)) (i64.const 0x0001000100010001))
            (i64.xor (i64.xor (local.get ${w}) (i64.const 0x005C005C005C005C)) (i64.const -1)))
          (i64.and (i64.sub (i64.xor (i64.and (local.get ${w}) (i64.const 0xF800F800F800F800)) (i64.const 0xD800D800D800D800)) (i64.const 0x0001000100010001))
            (i64.xor (i64.xor (i64.and (local.get ${w}) (i64.const 0xF800F800F800F800)) (i64.const 0xD800D800D800D800)) (i64.const -1)))))
        (i64.const 0x8000800080008000)) (i64.const 0)))
      (i64.store (local.get ${dst}) (local.get ${w}))
      (local.set ${dst} (i32.add (local.get ${dst}) (i32.const 8)))
      (local.set ${i} (i32.add (local.get ${i}) (i32.const 4)))
      (br $ql)))`

// WAT: room for n more units (a pure expression), the call only where the buffer grows.
const reserveWat = (n) => `(if (i32.gt_s (i32.add (global.get $__jpos) ${n}) (global.get $__jcap)) (then (call $__jreserve ${n})))`
const ssoPutWat = (w, n, dst, ok, lo, hi) => `
    (local.set ${lo} (i64.or (i64.or (i64.and (local.get ${w}) (i64.const 0x7f))
        (i64.and (i64.shl (local.get ${w}) (i64.const 9)) (i64.const 0x7f0000)))
      (i64.or (i64.and (i64.shl (local.get ${w}) (i64.const 18)) (i64.const 0x7f00000000))
        (i64.and (i64.shl (local.get ${w}) (i64.const 27)) (i64.const 0x7f000000000000)))))
    (local.set ${hi} (i32.wrap_i64 (i64.or (i64.and (i64.shr_u (local.get ${w}) (i64.const 28)) (i64.const 0x7f))
      (i64.and (i64.shr_u (local.get ${w}) (i64.const 19)) (i64.const 0x7f0000)))))
    ;; a lane's top bit: at or above 32, and neither 34 nor 92 (lanes hold 0..127, no carry crosses one)
    (local.set ${ok} (i32.and
      (i64.eq (i64.and (i64.and (i64.and
          (i64.add (local.get ${lo}) (i64.const 0x7FE07FE07FE07FE0))
          (i64.add (i64.xor (local.get ${lo}) (i64.const 0x0022002200220022)) (i64.const 0x7FFF7FFF7FFF7FFF)))
          (i64.add (i64.xor (local.get ${lo}) (i64.const 0x005C005C005C005C)) (i64.const 0x7FFF7FFF7FFF7FFF)))
        (local.tee ${dst}_m (select (i64.const 0x8000800080008000)
          (i64.and (i64.const 0x8000800080008000) (i64.sub (i64.shl (i64.const 1) (i64.extend_i32_u (i32.shl (local.get ${n}) (i32.const 4)))) (i64.const 1)))
          (i32.ge_u (local.get ${n}) (i32.const 4)))))
        (local.get ${dst}_m))
      (i32.eq (i32.and (i32.and (i32.and
          (i32.add (local.get ${hi}) (i32.const 0x7FE07FE0))
          (i32.add (i32.xor (local.get ${hi}) (i32.const 0x00220022)) (i32.const 0x7FFF7FFF)))
          (i32.add (i32.xor (local.get ${hi}) (i32.const 0x005C005C)) (i32.const 0x7FFF7FFF)))
        (local.tee ${dst}_h (select (i32.const 0x80008000) (select (i32.const 0x8000) (i32.const 0) (i32.eq (local.get ${n}) (i32.const 5))) (i32.ge_u (local.get ${n}) (i32.const 6)))))
        (local.get ${dst}_h))))
    (if (local.get ${ok}) (then
      (i64.store (local.get ${dst}) (local.get ${lo}))
      (i32.store offset=8 (local.get ${dst}) (local.get ${hi}))))`

// The text JSON.parse folds with the program: a literal, a `const` of a module's level. (A `let` nothing writes keeps its
// parse at run time, by a parser of its shape: how a program says that the text stands for what it will be given.)
const parsedText = (ctx, expr) => typeof expr !== 'string' || ctx.scope.consts?.has(expr) ? jsonConstString(expr) : null

// The kinds of a value JSON.stringify takes for no replacer.
const NO_REPLACER = new Set([VAL.STRING, VAL.NUMBER, VAL.BOOL])

// Sentinel distinct from any JS value `JSON.stringify` could hold (`undefined`
// is a legitimate literal — an array hole or a bare `undefined`).
const NOT_LIT = Symbol('not-literal')

// Evaluate a prepared literal tree, or return NOT_LIT for a dynamic value.
// A fresh regex literal has no enumerable own fields. Fold it to an empty
// object without invoking the host regex parser (the supported dialect differs).
function literalValue(node) {
  if (node === undefined) return undefined            // array hole
  if (!Array.isArray(node)) return NOT_LIT
  const op = node[0]
  if (op == null) return node[1]                      // number | string | bool | null | undefined
  if (op === 'str') return node[1]
  if (op === '//') return {}                          // regex — always {} (see doc above)
  if (op === 'u-') { const v = literalValue(node[1]); return v === NOT_LIT ? NOT_LIT : -v }
  if (op === '[') {
    const arr = []
    for (let i = 1; i < node.length; i++) {
      const v = literalValue(node[i])
      if (v === NOT_LIT) return NOT_LIT
      arr.push(v)
    }
    return arr
  }
  if (op === '{}') {
    const obj = {}
    for (let i = 1; i < node.length; i++) {
      const e = node[i]
      if (!Array.isArray(e) || e[0] !== ':' || (typeof e[1] !== 'string' && typeof e[1] !== 'number')) return NOT_LIT
      const v = literalValue(e[2])
      if (v === NOT_LIT) return NOT_LIT
      obj[e[1]] = v
    }
    return obj
  }
  return NOT_LIT
}

// A BigInt has no JSON representation: `JSON.stringify` of a bigint — anywhere in
// the value graph — is a TypeError (ES JSON.stringify → SerializeJSONProperty).
// Detects it in a resolved literal value so the caller can emit the throw rather
// than handing the bigint to the host `JSON.stringify` (which crashes the fold).
const literalHasBigInt = (v) =>
  typeof v === 'bigint' ||
  (Array.isArray(v) ? v.some(literalHasBigInt)
    : !!v && typeof v === 'object' && Object.values(v).some(literalHasBigInt))

// Fold a literal AST node directly to its compact JSON string (no replacer /
// no space). Unlike the value-level `literalValue` + `JSON.stringify` path, this
// renders the self-compile kernel boolean marker `['bool', 1|0]` as true/false:
// the value path can't, because jz carries a boolean as a 0/1 *number*, so the
// kernel's compile-time `JSON.stringify` of the folded value emits "1"/"0", not
// "true"/"false" (native folds via real JS booleans and is unaffected). Scalars
// delegate to the value path for exact number/string formatting; anything not
// cleanly renderable (undefined, holes, function/symbol) returns NOT_LIT so the
// caller falls back. Returns a JSON string or NOT_LIT.
function foldJsonStr(node) {
  if (!Array.isArray(node)) return NOT_LIT
  const op = node[0]
  // `['bool', carrier]` — prepare wraps the 0/1 carrier as a number-literal node
  // `[, 0|1]` on the kernel leg (bare number in native), so unwrap before testing.
  if (op === 'bool') {
    const c = Array.isArray(node[1]) ? node[1][1] : node[1]
    return c ? 'true' : 'false'
  }
  if (op === '[') {
    const parts = []
    for (let i = 1; i < node.length; i++) {
      const s = foldJsonStr(node[i])
      if (s === NOT_LIT) return NOT_LIT
      parts.push(s)
    }
    return '[' + parts.join(',') + ']'
  }
  if (op === '{}') {
    const byKey = new Map()
    for (let i = 1; i < node.length; i++) {
      const e = node[i]
      if (!Array.isArray(e) || e[0] !== ':' || (typeof e[1] !== 'string' && typeof e[1] !== 'number')) return NOT_LIT
      const s = foldJsonStr(e[2])
      if (s === NOT_LIT) return NOT_LIT
      byKey.set(String(e[1]), s)   // a duplicate key keeps its last value
    }
    // [[OwnPropertyKeys]] order: array indices first, then insertion order
    return '{' + canonicalKeyOrder([...byKey.keys()]).map(k => JSON.stringify(k) + ':' + byKey.get(k)).join(',') + '}'
  }
  // Scalar (number / string / null / u-): exact formatting via the value path.
  const v = literalValue(node)
  if (v === NOT_LIT || typeof v === 'bigint') return NOT_LIT   // bigint ⇒ TypeError, not a literal string
  const s = JSON.stringify(v)
  return s === undefined ? NOT_LIT : s   // undefined/function/symbol — defer
}

export default (ctx) => {
  // The size tier keeps the general paths alone: no packed-string or four-unit
  // copies in the writer, no layout-by-raw-hash or fraction fast path in the parser.
  const lean = !!ctx.transform.optimize?.leanRuntime
  // JSON.stringify's toJSON step (compile/emit/to-json.js): a program defining
  // toJSON passes each value through it, with its key, before the omit test.
  const toJSON = () => !!ctx.funcs.runtimeRoots?.has(TO_JSON)
  const toJSONDeps = () => [...(toJSON() ? ['__json_to'] : []), ...(openObjects() ? ['__held_value'] : [])]
  // Whether the program can hold a typed array or buffer (its module, or a host
  // value), a Map or a Set: the walker writes each as an object, and links none
  // a program never holds.
  const typedLive = () => ctx.module.demanded.has('typedarray') || ctx.linkDemand.external
  const collectionsLive = () => ctx.linkDemand.map || ctx.linkDemand.set
  deps({
    __stringify: () => [...toJSONDeps(), '__json_val', '__json_setgap', '__json_omit', '__jput', '__jput_str', '__jput_num', '__mkstr', '__mkptr', '__alloc'],
    __json_to: ['__ptr_type'],
    __json_setgap: ['__alloc', '__ptr_type', '__str_length', '__char_at'],
    __json_omit: () => ['__ptr_type', '__ptr_aux', ...(ctx.linkDemand.external ? ['__ext_json_omits'] : [])],
    __json_enter: ['__alloc'],
    __jindent: ['__jreserve'],
    __jput4: ['__jreserve'],
    __json_val: () => ['__arr_value', ...toJSONDeps(), '__ptr_type', '__len', '__ptr_offset', '__jput', '__jput4', '__jindent', '__jput_num', '__jput_str', '__json_enter', '__json_leave', '__json_hash', '__json_obj',
      ...(ctx.linkDemand.external ? ['__ext_json', '__jput_raw'] : []),
      ...(typedLive() ? ['__json_typed'] : [])],
    __json_typed: ['__ptr_aux', '__len', '__typed_idx', '__jput', '__jindent', '__jput_num', '__json_val'],
    __json_hash: () => [...toJSONDeps(), '__ptr_offset', '__jput', '__jindent', '__jput_str', '__jput_key', '__json_omit', '__json_enter', '__json_leave', '__json_val', '__prop_order'],
    // Durable-receiver global-table merge (see __json_obj's body) pulls in
    // __ihash_get_local/__is_nullish only when collection.js's dyn-props
    // machinery is actually part of this build (mirrors array.js's
    // needsArrayDynMove-gated deps thunks) — a program that never writes a
    // dynamic prop anywhere never loads collection.js.
    __json_obj: () => [...bareDeps(), ...toJSONDeps(), ...(ctx.schema.dateSid != null ? ['__date_to_iso_string'] : []),
      '__schema_value', '__ptr_offset', '__ptr_aux', '__len', '__jput', '__jput4', '__jindent', '__jput_str', '__jput_key', '__jput_num', '__json_omit', '__json_enter', '__json_leave', '__json_val', '__prop_order', '__str_index_key', '__str_eq',
      ...(ctx.scope.globals.has('__dyn_props') ? ['__ihash_get_local', '__is_nullish'] : [])],
    // Chain edges ($__jput_num → $__jput_str → $__jput): each body CALLS the
    // next stage; without the explicit edge they ride the auto-dep scan, which
    // silently yields nothing under self-compile (test/self-compile-includes.js).
    __jput_num: ['__ftoa', '__ftoa_into', '__jput_str', '__jreserve'],
    __jput_key: ['__str_length', '__jreserve', '__jput_str', '__jput', '__jindent'],
    __jput_raw: ['__jput', '__str_length', '__char_at'],
    __jput_str: ['__char_at', '__str_length', '__jput', '__jreserve'],
    __jreserve: ['__alloc'],
    __jp: ['__jp_ws', '__jp_val', '__jp_str', '__jp_num', '__jp_obj', '__sso_char', '__ptr_aux', '__ptr_type', '__ptr_offset', '__str_length'],
    __jp_val: ['__jp_ws', '__jp_str', '__jp_num', '__jp_obj', '__jp_schema_get', '__alloc', '__alloc_hdr', '__mkptr', '__dense_check'],
    __jp_str: ['__sso_char', '__char_at', '__str_length', '__hex4', '__ishex', '__sso_norm', '__mkptr'],
    __hex4: ['__hex1'],
    __jp_num: ['__jp_num_full'],
    __jp_num_full: ['__dec_to_f64', '__char_at'],
    __jp_obj: () => ['__jp_str', '__jp_schema_get', '__alloc', '__alloc_hdr', '__mkptr', '__str_eq', '__jp_key_idx', ...(lean ? [] : ['__jp_layout_hit']), '__str_length'],
    __jp_layout_hit: ['__str_length'],
    // (a layout met as a text is read is in no table the host has: it asks the module for the names)
    __jp_schema_get: ['__alloc', '__alloc_hdr', '__mkptr', '__str_eq', '__str_hash', '__jp_schema_limit', '__jp_keys'],
    __jp_schema_limit: ['__alloc_hdr', '__mkptr'],
    __jp_key_idx: ['__str_length', '__char_at'],
  })

  // Emit a compile-time-known JSON value tree.
  //
  // Objects → fixed-shape OBJECT (schema-tagged, slot-based). Property reads
  // on the receiving binding compile to direct f64.load at the slot offset
  // (no hash probe, no key-string compare). Per-iter cost ≈ alloc + N stores
  // where N is the schema length, vs HASH's alloc + N hash_set_local_h calls.
  //
  // Arrays → ARRAY pointer with f64 element slots, same as before.
  //
  // For pure-numeric/literal trees (no nested objects with computed values),
  // the {...} static-data fast path in module/object.js would apply if we
  // routed through the same recognizer; for now we always alloc fresh per
  // call to preserve `JSON.parse(SRC); a.x = 7; b.x === original` semantics.
  function emitJsonConstValue(v) {
    if (v == null) return nullExpr()
    if (typeof v === 'number') return asF64(emit(v))
    if (typeof v === 'string') return asF64(emit(['str', v]))
    if (typeof v === 'boolean') return typed((v ? TRUE_IR : FALSE_IR).slice(), 'f64')
    if (Array.isArray(v)) {
      const a = allocPtr({ type: PTR.ARRAY, len: v.length, cap: Math.max(v.length, 4), tag: 'jarr' })
      const body = [a.init]
      for (let i = 0; i < v.length; i++) body.push(['f64.store', slotAddr(a.local, i), emitJsonConstValue(v[i])])
      body.push(a.ptr)
      return typed(['block', ['result', 'f64'], ...body], 'f64')
    }
    if (typeof v === 'object') {
      const keys = Object.keys(v)
      // Empty object: minimal OBJECT with no slots.
      if (keys.length === 0) {
        return mkPtrIR(PTR.OBJECT, 0, ['call', '$__alloc_hdr', ['i32.const', 0], ['i32.const', ctx.abi.object.ops.allocSlots(0)]])
      }
      const schemaId = ctx.schema.register(keys)
      // Extern-write belt: these slot stores bypass the write censuses (they
      // are IR, not AST `{}` literals). plan's hazard scan (jsonParseKeysets)
      // normally kind-safe-marks this sid earlier; a sid it MISSED gets a
      // null-kinds entry so every reader belt fails closed on it.
      const hzLive = ctx.schema.slotWriteHazards
      if (hzLive && !hzLive.kindSafeSids.has(schemaId)) hzLive.kindSafeSids.set(schemaId, null)
      const t = tempI32('jobj')
      const body = [
        ['local.set', `$${t}`, objectBlock(schemaId)],
      ]
      for (let i = 0; i < keys.length; i++) {
        body.push(ctx.abi.object.ops.store(['local.get', `$${t}`], i, asF64(emitJsonConstValue(v[keys[i]]))))
      }
      body.push(mkPtrIR(PTR.OBJECT, schemaId, ['local.get', `$${t}`]))
      return typed(['block', ['result', 'f64'], ...body], 'f64')
    }
    return asF64(emit(nullExpr))
  }


  // === JSON.stringify ===

  // Scratch buffer approach: __json_buf is a growable output buffer.
  // Functions append bytes to it, __json_pos tracks current write position.

  declGlobal('__jbuf', 'i32')
  declGlobal('__jpos', 'i32')
  declGlobal('__jcap', 'i32')
  declGlobal('__schema_tbl', 'i32')
  // Pretty-print state for the `space` argument. $__jgap points at the gap
  // string bytes ($__jgaplen of them); $__jdepth is the live nesting depth.
  // $__jgaplen == 0 ⇒ compact mode — every indent emission below is gated on
  // it, so the no-space path stays byte-identical to the unindented output.
  declGlobal('__jgap', 'i32')
  declGlobal('__jgaplen', 'i32')
  declGlobal('__jdepth', 'i32')
  // Cycle-detection stack: the i64 values of the containers currently open on
  // the recursion path. JSON.stringify of a structure that points back at an
  // ancestor must throw a TypeError. $__jstack is a lazily-allocated buffer of
  // up to 256 entries; $__jsp is the live depth.
  declGlobal('__jstack', 'i32')
  declGlobal('__jsp', 'i32')
  declGlobal('__jscap', 'i32')

  // __jput(byte: i32) — append one byte to output buffer
  // __jreserve(n: i32): room for n more units, the capacity doubling past it.
  ctx.core.stdlib['__jreserve'] = `(func $__jreserve (param $n i32)
    (local $new i32)
    (if (i32.gt_s (i32.add (global.get $__jpos) (local.get $n)) (global.get $__jcap))
      (then
        (global.set $__jcap (i32.shl (i32.add (i32.add (global.get $__jpos) (local.get $n)) (i32.const 1)) (i32.const 1)))
        (local.set $new (i32.add (call $__alloc (i32.add (i32.shl (global.get $__jcap) (i32.const 1)) (i32.const 4))) (i32.const 4)))
        (memory.copy (local.get $new) (global.get $__jbuf) (i32.shl (global.get $__jpos) (i32.const 1)))
        (global.set $__jbuf (local.get $new)))))`
  ctx.core.stdlib['__jput'] = `(func $__jput (param $b i32)
    (local $new i32)
    (if (i32.ge_s (global.get $__jpos) (global.get $__jcap))
      (then
        (global.set $__jcap (i32.shl (i32.add (global.get $__jcap) (i32.const 1)) (i32.const 1)))
        (local.set $new (i32.add (call $__alloc (i32.add (i32.shl (global.get $__jcap) (i32.const 1)) (i32.const 4))) (i32.const 4)))
        (memory.copy (local.get $new) (global.get $__jbuf) (i32.shl (global.get $__jpos) (i32.const 1)))
        (global.set $__jbuf (local.get $new))))
    (i32.store16 (i32.add (global.get $__jbuf) (i32.shl (global.get $__jpos) (i32.const 1))) (local.get $b))
    (global.set $__jpos (i32.add (global.get $__jpos) (i32.const 1))))`

  // __jput4(units: i64, n: i32): up to four units at once (a literal's, little-endian), n of them kept.
  ctx.core.stdlib['__jput4'] = `(func $__jput4 (param $w i64) (param $n i32)
    ${reserveWat('(i32.const 4)')}
    (i64.store (i32.add (global.get $__jbuf) (i32.shl (global.get $__jpos) (i32.const 1))) (local.get $w))
    (global.set $__jpos (i32.add (global.get $__jpos) (local.get $n))))`
  // __jindent — emit a newline followed by $__jdepth copies of the gap string.
  // No-op in compact mode ($__jgaplen == 0), so callers can invoke it
  // unconditionally and the unindented output stays exactly as before.
  ctx.core.stdlib['__jindent'] = `(func $__jindent
    (local $i i32) (local $n i32) (local $dst i32)
    (if (i32.eqz (global.get $__jgaplen)) (then (return)))
    ;; the newline and depth copies of the gap, in one reservation
    (call $__jreserve (i32.add (i32.mul (global.get $__jdepth) (global.get $__jgaplen)) (i32.const 1)))
    (local.set $dst (i32.add (global.get $__jbuf) (i32.shl (global.get $__jpos) (i32.const 1))))
    (i32.store16 (local.get $dst) (i32.const 10))
    (local.set $dst (i32.add (local.get $dst) (i32.const 2)))
    (local.set $n (i32.shl (global.get $__jgaplen) (i32.const 1)))
    (block $d (loop $l
      (br_if $d (i32.ge_s (local.get $i) (global.get $__jdepth)))
      (memory.copy (local.get $dst) (global.get $__jgap) (local.get $n))
      (local.set $dst (i32.add (local.get $dst) (local.get $n)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (global.set $__jpos (i32.shr_u (i32.sub (local.get $dst) (global.get $__jbuf)) (i32.const 1))))`

  // __json_setgap(space: i64) — derive the indentation gap from the third
  // JSON.stringify argument. Number → min(10, ToInteger) spaces; String →
  // first min(10) code units; anything else → compact. Resets $__jdepth.
  ctx.core.stdlib['__json_setgap'] = `(func $__json_setgap (param $sp i64)
    (local $f f64) (local $n i32) (local $i i32) (local $g i32)
    (global.set $__jdepth (i32.const 0))
    (global.set $__jgaplen (i32.const 0))
    (local.set $f (f64.reinterpret_i64 (local.get $sp)))
    (if (f64.eq (local.get $f) (local.get $f))
      (then
        (local.set $n (i32.trunc_sat_f64_s (local.get $f)))
        (if (i32.gt_s (local.get $n) (i32.const 10)) (then (local.set $n (i32.const 10))))
        (if (i32.lt_s (local.get $n) (i32.const 1)) (then (return)))
        (local.set $g (call $__alloc (i32.shl (local.get $n) (i32.const 1))))
        (block $d (loop $l
          (br_if $d (i32.ge_s (local.get $i) (local.get $n)))
          (i32.store16 (i32.add (local.get $g) (i32.shl (local.get $i) (i32.const 1))) (i32.const 32))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $l)))
        (global.set $__jgap (local.get $g))
        (global.set $__jgaplen (local.get $n))
        (return)))
    (if (i32.eq (call $__ptr_type (local.get $sp)) (i32.const ${PTR.STRING}))
      (then
        (local.set $n (call $__str_length (local.get $sp)))
        (if (i32.gt_s (local.get $n) (i32.const 10)) (then (local.set $n (i32.const 10))))
        (if (i32.eqz (local.get $n)) (then (return)))
        (local.set $g (call $__alloc (i32.shl (local.get $n) (i32.const 1))))
        (block $d (loop $l
          (br_if $d (i32.ge_s (local.get $i) (local.get $n)))
          (i32.store16 (i32.add (local.get $g) (i32.shl (local.get $i) (i32.const 1))) (call $__char_at (local.get $sp) (local.get $i)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $l)))
        (global.set $__jgap (local.get $g))
        (global.set $__jgaplen (local.get $n)))))`

  // __jput_str(ptr: i64) — append string chars (without quotes) to buffer.
  // Per QuoteJSONString: every code unit U+0000..U+001F must be escaped — the
  // five with short forms (\b \t \n \f \r) plus \uXXXX for the rest.
  // A unit that needs no escape (U+0020.., not '"', '\\' or a surrogate) is
  // stored through a local cursor into the room reserved for the string's
  // length, its units read in the source's form (packed short string or heap
  // array) decided once. An escape writes through __jput, then the room for the
  // units left is reserved again: no store passes the buffer's capacity. With
  // `$q` the quotes around it go through the same cursor.
  ctx.core.stdlib['__jput_str'] = `(func $__jput_str (param $ptr i64) (param $q i32)
    (local $len i32) (local $i i32) (local $ch i32) (local $n i32) (local $src i32) (local $sso i32) (local $dst i32)
    (local $ok i32) (local $lo i64) (local $hi i32) (local $dst_m i64) (local $dst_h i32)
    (local.set $sso (i64.ne (i64.and (local.get $ptr) (i64.const ${SSO_BIT_I64})) (i64.const 0)))
    (local.set $len (if (result i32) (local.get $sso)
      (then (i32.wrap_i64 (i64.and (i64.shr_u (local.get $ptr) (i64.const 42)) (i64.const 7))))
      (else (call $__str_length (local.get $ptr)))))
    (local.set $src (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK}))))
    ${reserveWat('(i32.add (i32.add (local.get $len) (i32.shl (local.get $q) (i32.const 1))) (i32.const 6))')}
    (local.set $dst (i32.add (global.get $__jbuf) (i32.shl (global.get $__jpos) (i32.const 1))))
    (if (local.get $q) (then
      (i32.store16 (local.get $dst) (i32.const 34))
      (local.set $dst (i32.add (local.get $dst) (i32.const 2)))))
    ${lean ? '' : `(if (local.get $sso) (then
      ${ssoPutWat('$ptr', '$len', '$dst', '$ok', '$lo', '$hi')}
      (if (local.get $ok) (then
        (local.set $dst (i32.add (local.get $dst) (i32.shl (local.get $len) (i32.const 1))))
        (if (local.get $q) (then
          (i32.store16 (local.get $dst) (i32.const 34))
          (local.set $dst (i32.add (local.get $dst) (i32.const 2)))))
        (global.set $__jpos (i32.shr_u (i32.sub (local.get $dst) (global.get $__jbuf)) (i32.const 1)))
        (return))))
      (else ${quadCopyWat('$src', '$len', '$i', '$dst', '$lo')}))`}
    (block $d (loop $l
      (br_if $d (i32.ge_s (local.get $i) (local.get $len)))
      (local.set $ch (if (result i32) (local.get $sso)
        (then (i32.wrap_i64 (i64.and (i64.shr_u (local.get $ptr) (i64.mul (i64.extend_i32_u (local.get $i)) (i64.const 7))) (i64.const 0x7f))))
        (else (i32.load16_u (i32.add (local.get $src) (i32.shl (local.get $i) (i32.const 1)))))))
      (if (i32.and (i32.and (i32.ge_u (local.get $ch) (i32.const 32)) (i32.ne (i32.and (local.get $ch) (i32.const 0xF800)) (i32.const 0xD800)))
            (i32.and (i32.ne (local.get $ch) (i32.const 34)) (i32.ne (local.get $ch) (i32.const 92))))
        (then
          (i32.store16 (local.get $dst) (local.get $ch))
          (local.set $dst (i32.add (local.get $dst) (i32.const 2)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $l)))
      (global.set $__jpos (i32.shr_u (i32.sub (local.get $dst) (global.get $__jbuf)) (i32.const 1)))
      (if (i32.eq (i32.and (local.get $ch) (i32.const 0xF800)) (i32.const 0xD800))
        (then
          ;; a well-formed pair stands as it is; a lone surrogate escapes
          (if (i32.and (i32.lt_u (local.get $ch) (i32.const 0xDC00))
                (i32.and (i32.lt_u (i32.add (local.get $i) (i32.const 1)) (local.get $len))
                  (i32.eq (i32.and (call $__char_at (local.get $ptr) (i32.add (local.get $i) (i32.const 1))) (i32.const 0xFC00)) (i32.const 0xDC00))))
            (then
              (call $__jput (local.get $ch))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (call $__jput (call $__char_at (local.get $ptr) (local.get $i))))
            (else
              (call $__jput (i32.const 92)) (call $__jput (i32.const 117))
              ${[12, 8, 4, 0].map(shift => `(local.set $n (i32.and (i32.shr_u (local.get $ch) (i32.const ${shift})) (i32.const 15)))
              (call $__jput (i32.add (local.get $n) (select (i32.const 87) (i32.const 48) (i32.ge_u (local.get $n) (i32.const 10)))))`).join('\n')})))
        (else (if (i32.lt_u (local.get $ch) (i32.const 32))
          (then
            (if (i32.eq (local.get $ch) (i32.const 10)) (then (call $__jput (i32.const 92)) (call $__jput (i32.const 110)))
            (else (if (i32.eq (local.get $ch) (i32.const 13)) (then (call $__jput (i32.const 92)) (call $__jput (i32.const 114)))
            (else (if (i32.eq (local.get $ch) (i32.const 9)) (then (call $__jput (i32.const 92)) (call $__jput (i32.const 116)))
            (else (if (i32.eq (local.get $ch) (i32.const 8)) (then (call $__jput (i32.const 92)) (call $__jput (i32.const 98)))
            (else (if (i32.eq (local.get $ch) (i32.const 12)) (then (call $__jput (i32.const 92)) (call $__jput (i32.const 102)))
            (else
              ;; \\u00XX — control char with no short escape
              (call $__jput (i32.const 92)) (call $__jput (i32.const 117))
              (call $__jput (i32.const 48)) (call $__jput (i32.const 48))
              (call $__jput (i32.add (i32.const 48) (i32.shr_u (local.get $ch) (i32.const 4))))
              (local.set $n (i32.and (local.get $ch) (i32.const 15)))
              (if (i32.ge_u (local.get $n) (i32.const 10))
                (then (call $__jput (i32.add (local.get $n) (i32.const 87))))
                (else (call $__jput (i32.add (local.get $n) (i32.const 48))))))))))))))))
          ;; '"' and '\\' take a backslash
          (else (call $__jput (i32.const 92)) (call $__jput (local.get $ch))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (call $__jreserve (i32.add (i32.sub (local.get $len) (local.get $i)) (local.get $q)))
      (local.set $dst (i32.add (global.get $__jbuf) (i32.shl (global.get $__jpos) (i32.const 1))))
      (br $l)))
    (if (local.get $q) (then
      (i32.store16 (local.get $dst) (i32.const 34))
      (local.set $dst (i32.add (local.get $dst) (i32.const 2)))))
    (global.set $__jpos (i32.shr_u (i32.sub (local.get $dst) (global.get $__jbuf)) (i32.const 1))))`

  // __jput_key(key: i64, comma: i32): a comma where \`comma\`, the line's indent
  // when indenting, then \`"key":\` and a space after the colon when indenting. A
  // key none of whose units needs an escape is written through a local cursor in
  // the room reserved for it; another through the escaping writer.
  ctx.core.stdlib['__jput_key'] = `(func $__jput_key (param $key i64) (param $comma i32)
    (local $len i32) (local $i i32) (local $ch i32) (local $src i32) (local $sso i32) (local $dst i32) (local $at i32)
    (local $ok i32) (local $lo i64) (local $hi i32) (local $dst_m i64) (local $dst_h i32)
    (if (local.get $comma) (then (call $__jput (i32.const 44))))
    (if (global.get $__jgaplen) (then (call $__jindent)))
    (local.set $sso (i64.ne (i64.and (local.get $key) (i64.const ${SSO_BIT_I64})) (i64.const 0)))
    (local.set $len (if (result i32) (local.get $sso)
      (then (i32.wrap_i64 (i64.and (i64.shr_u (local.get $key) (i64.const 42)) (i64.const 7))))
      (else (call $__str_length (local.get $key)))))
    (local.set $src (i32.wrap_i64 (i64.and (local.get $key) (i64.const ${LAYOUT.OFFSET_MASK}))))
    ${reserveWat('(i32.add (local.get $len) (i32.const 10))')}
    (local.set $at (global.get $__jpos))
    (local.set $dst (i32.add (global.get $__jbuf) (i32.shl (local.get $at) (i32.const 1))))
    (i32.store16 (local.get $dst) (i32.const 34))
    (local.set $dst (i32.add (local.get $dst) (i32.const 2)))
    (block $esc
      (block $clean
        ${lean ? '' : `(if (local.get $sso) (then
          ${ssoPutWat('$key', '$len', '$dst', '$ok', '$lo', '$hi')}
          (br_if $esc (i32.eqz (local.get $ok)))
          (local.set $dst (i32.add (local.get $dst) (i32.shl (local.get $len) (i32.const 1))))
          (br $clean))
          (else ${quadCopyWat('$src', '$len', '$i', '$dst', '$lo')}))`}
        (loop $l
        (br_if $clean (i32.ge_u (local.get $i) (local.get $len)))
        (local.set $ch (if (result i32) (local.get $sso)
          (then (i32.wrap_i64 (i64.and (i64.shr_u (local.get $key) (i64.mul (i64.extend_i32_u (local.get $i)) (i64.const 7))) (i64.const 0x7f))))
          (else (i32.load16_u (i32.add (local.get $src) (i32.shl (local.get $i) (i32.const 1)))))))
        (br_if $esc (i32.eqz (i32.and (i32.and (i32.ge_u (local.get $ch) (i32.const 32)) (i32.ne (i32.and (local.get $ch) (i32.const 0xF800)) (i32.const 0xD800)))
          (i32.and (i32.ne (local.get $ch) (i32.const 34)) (i32.ne (local.get $ch) (i32.const 92))))))
        (i32.store16 (local.get $dst) (local.get $ch))
        (local.set $dst (i32.add (local.get $dst) (i32.const 2)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $l)))
      ;; '"' then ':'
      (i32.store (local.get $dst) (i32.const 0x3A0022))
      (local.set $dst (i32.add (local.get $dst) (i32.const 4)))
      (if (global.get $__jgaplen) (then
        (i32.store16 (local.get $dst) (i32.const 32))
        (local.set $dst (i32.add (local.get $dst) (i32.const 2)))))
      (global.set $__jpos (i32.shr_u (i32.sub (local.get $dst) (global.get $__jbuf)) (i32.const 1)))
      (return))
    (global.set $__jpos (i32.add (local.get $at) (i32.const 1)))
    (call $__jput_str (local.get $key) (i32.const 0))
    (call $__jput (i32.const 34)) (call $__jput (i32.const 58))
    (if (global.get $__jgaplen) (then (call $__jput (i32.const 32)))))`

  // __jput_num(val: f64) — convert number to string, append bytes to buffer
  // Text the host already serialized, written as it is.
  ctx.core.stdlib['__jput_raw'] = `(func $__jput_raw (param $ptr i64)
    (local $len i32) (local $i i32)
    (local.set $len (call $__str_length (local.get $ptr)))
    (block $d (loop $l
      (br_if $d (i32.ge_s (local.get $i) (local.get $len)))
      (call $__jput (call $__char_at (local.get $ptr) (local.get $i)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l))))`
  // An integer below 2^53 writes its digits in place, any other finite number
  // its Number::toString digits in place; NaN and the infinities their strings.
  ctx.core.stdlib['__jput_num'] = `(func $__jput_num (param $val f64)
    (local $m i64) (local $t i64) (local $n i32) (local $at i32)
    (if (i32.and (f64.lt (f64.abs (local.get $val)) (f64.const 9007199254740992)) (f64.eq (f64.nearest (local.get $val)) (local.get $val)))
      (then
        ${reserveWat('(i32.const 17)')}
        (if (f64.lt (local.get $val) (f64.const 0))
          (then
            (i32.store16 (i32.add (global.get $__jbuf) (i32.shl (global.get $__jpos) (i32.const 1))) (i32.const 45))
            (global.set $__jpos (i32.add (global.get $__jpos) (i32.const 1)))))
        (local.set $m (i64.trunc_f64_u (f64.abs (local.get $val))))
        (local.set $t (local.get $m))
        (local.set $n (i32.const 1))
        (block $c (loop $cl
          (br_if $c (i64.lt_u (local.get $t) (i64.const 10)))
          (local.set $t (i64.div_u (local.get $t) (i64.const 10)))
          (local.set $n (i32.add (local.get $n) (i32.const 1)))
          (br $cl)))
        (local.set $at (i32.add (global.get $__jbuf) (i32.shl (i32.add (global.get $__jpos) (local.get $n)) (i32.const 1))))
        (loop $dl
          (local.set $at (i32.sub (local.get $at) (i32.const 2)))
          (local.set $t (i64.div_u (local.get $m) (i64.const 10)))
          (i32.store16 (local.get $at) (i32.add (i32.const 48) (i32.wrap_i64 (i64.sub (local.get $m) (i64.mul (local.get $t) (i64.const 10))))))
          (local.set $m (local.get $t))
          (br_if $dl (i64.ne (local.get $m) (i64.const 0))))
        (global.set $__jpos (i32.add (global.get $__jpos) (local.get $n)))
        (return)))
    ;; a finite one's digits straight into the buffer (__ftoa_into's 96 units of room)
    (if (f64.lt (f64.abs (local.get $val)) (f64.const inf))
      (then
        ${reserveWat('(i32.const 96)')}
        (global.set $__jpos (i32.add (global.get $__jpos)
          (call $__ftoa_into (local.get $val) (i32.add (global.get $__jbuf) (i32.shl (global.get $__jpos) (i32.const 1))))))
        (return)))
    (call $__jput_str (i64.reinterpret_f64 (call $__ftoa (local.get $val) (i32.const 0) (i32.const 0))) (i32.const 0)))`

  // __json_omit(val: i64) → i32 — 1 if the value serializes to nothing
  // (undefined, a function/CLOSURE, or a Symbol/ATOM — ES 25.5.2.2
  // SerializeJSONProperty: IsCallable(value) OR Type(value) is Symbol both
  // return undefined, the same "drop" treatment). Per the JSON spec such
  // values are dropped from objects, rendered as null in arrays (the
  // ARRAY-element caller in __json_val's own dispatch never calls this —
  // it falls through the same "no known tag matched" arm that already
  // renders null for them, which is the ARRAY-position spec answer for
  // free), and make a top-level JSON.stringify return undefined.
  ctx.core.stdlib['__json_omit'] = () => `(func $__json_omit (param $val i64) (result i32)
    (local $f f64) (local $t i32)
    (local.set $f (f64.reinterpret_i64 (local.get $val)))
    (if (f64.eq (local.get $f) (local.get $f)) (then (return (i32.const 0))))
    (if (i64.eq (local.get $val) (i64.const ${UNDEF_NAN})) (then (return (i32.const 1))))
    (local.set $t (call $__ptr_type (local.get $val)))
    (if (i32.eq (local.get $t) (i32.const ${PTR.CLOSURE})) (then (return (i32.const 1))))${ctx.linkDemand.external ? `
    ;; a host function or symbol serializes as nothing (interop.js)
    (if (i32.eq (local.get $t) (i32.const ${PTR.EXTERNAL})) (then (return (call $__ext_json_omits (local.get $val)))))` : ''}
    ;; PTR.ATOM(=0) is the SHARED tag for null/false/true/Symbol — AND for a
    ;; genuine, un-boxed arithmetic NaN (module/symbol.js's own doc: "0 =
    ;; reserved" is PTR.ATOM's tag value itself, not just one of its aux ids
    ;; — a canonical NaN's mantissa is all-zero, so it decodes as aux=0, same
    ;; tag as ATOM). A FIRST DRAFT of this check excluded only the three
    ;; named reserved bit patterns (null/false/true) and treated everything
    ;; else tagged ATOM as "must be a Symbol" — unsound: 0 divided by 0's
    ;; canonical NaN is ALSO tag=ATOM and matches none of those three, so it
    ;; was wrongly omitted too. Confirmed live via the kernel-target battery
    ;; (jz's own self-hosted JSON.stringify, called from module/json.js's
    ;; OWN foldStringify while COMPILING a user program, hit exactly this
    ;; path compiling itself): stringifying 0/0 returned undefined instead
    ;; of the string 'null' — passed, not failed, under NATIVE compilation
    ;; only because native's host-JS-delegated const-fold (foldStringify's
    ;; own JSON.stringify call, this file) never reaches this runtime arm
    ;; for a literal-foldable NaN at all, masking the bug there.
    ;; POSITIVE proof instead: module/symbol.js's own RESERVED constant is
    ;; the first id a real Symbol() / Symbol.for() call ever mints (ids 0-15
    ;; are ALL reserved — 1/2/4/5 named, 0/3/6-15 unused but still not a real
    ;; atom) — aux >= RESERVED is the same authority module/symbol.js's own
    ;; header comment documents, not a re-derived guess.
    (if (i32.ne (local.get $t) (i32.const ${PTR.ATOM})) (then (return (i32.const 0))))
    (i32.ge_u (call $__ptr_aux (local.get $val)) (i32.const ${ATOM_RESERVED})))`

  // __json_enter(val: i64) — push a container onto the cycle stack, throwing a
  // TypeError ($__jz_err) if it is already an open ancestor (a circular ref).
  ctx.core.stdlib['__json_enter'] = `(func $__json_enter (param $val i64)
    (local $i i32) (local $st i32)
    (local.set $st (global.get $__jstack))
    (if (i32.eqz (local.get $st))
      (then
        (global.set $__jscap (i32.const 8))
        (local.set $st (call $__alloc (i32.const 64)))
        (global.set $__jstack (local.get $st))))
    (block $d (loop $l
      (br_if $d (i32.ge_s (local.get $i) (global.get $__jsp)))
      (if (i64.eq (i64.load (i32.add (local.get $st) (i32.shl (local.get $i) (i32.const 3)))) (local.get $val))
        (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.JSON_CIRCULAR)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.JSON_CIRCULAR)}))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    ;; A structure deeper than 256 is treated as non-serializable.
    (if (i32.ge_s (global.get $__jsp) (i32.const 256)) (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.JSON_TOO_DEEP)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.JSON_TOO_DEEP)}))))
    ;; the stack doubles where the depth reaches it
    (if (i32.ge_s (global.get $__jsp) (global.get $__jscap))
      (then
        (local.set $st (call $__alloc (i32.shl (global.get $__jscap) (i32.const 4))))
        (memory.copy (local.get $st) (global.get $__jstack) (i32.shl (global.get $__jsp) (i32.const 3)))
        (global.set $__jstack (local.get $st))
        (global.set $__jscap (i32.shl (global.get $__jscap) (i32.const 1)))))
    (i64.store (i32.add (local.get $st) (i32.shl (global.get $__jsp) (i32.const 3))) (local.get $val))
    (global.set $__jsp (i32.add (global.get $__jsp) (i32.const 1))))`

  // __json_leave — pop the most recent container off the cycle stack.
  ctx.core.stdlib['__json_leave'] = `(func $__json_leave
    (global.set $__jsp (i32.sub (global.get $__jsp) (i32.const 1))))`

  // __json_val(val: i64) — stringify any value, append to buffer
  // A value keyed `key` through its toJSON (to-json.js): an object, a dictionary, an array, or a builtin's value the
  // program gives one; anything else serializes as itself.
  ctx.core.stdlib['__json_to'] = () => `(func $__json_to (param $val i64) (param $key i64) (result i64)
    (local $t i32)
    (if (f64.eq (f64.reinterpret_i64 (local.get $val)) (f64.reinterpret_i64 (local.get $val))) (then (return (local.get $val))))
    (local.set $t (call $__ptr_type (local.get $val)))
    (if (i32.and (i32.shr_u (i32.const ${1 << PTR.OBJECT | 1 << PTR.HASH | 1 << PTR.ARRAY | owningTags(['toJSON'])}) (local.get $t)) (i32.const 1))
      (then (return (i64.reinterpret_f64 (call $${TO_JSON} (f64.reinterpret_i64 (local.get $val)) (f64.reinterpret_i64 (local.get $key)))))))
    (local.get $val))`
  // `wat` keyed `key`, through its toJSON where the program defines one.
  const jsonTo = (wat, key) => toJSON() ? `(call $__json_to ${wat} ${key})` : wat
  // `wat` keyed `key` of the object `$val`: an accessor's value is its getter's (src/std/objects.js)
  const heldValue = (wat, key) => openObjects() ? `(call $__held_value (local.get $val) ${key} ${wat})` : wat
  ctx.core.stdlib['__json_val'] = () => `(func $__json_val (param $val i64)
    (local $type i32) (local $len i32) (local $i i32) (local $off i32) (local $f f64)
    (local.set $f (f64.reinterpret_i64 (local.get $val)))
    ;; Number (not NaN) — but Infinity must be null per JSON spec
    (if (f64.eq (local.get $f) (local.get $f))
      (then
        (if (f64.eq (f64.abs (local.get $f)) (f64.const inf))
          (then
            (call $__jput4 (i64.const 0x006C006C0075006E) (i32.const 4)) (return)))
        (call $__jput_num (local.get $f)) (return)))
    ;; NaN-boxed pointer
    (local.set $type (call $__ptr_type (local.get $val)))
    ;; Boolean atoms: FALSE_NAN / TRUE_NAN → "false" / "true"
    (if (i64.eq (local.get $val) (i64.const ${FALSE_NAN}))
      (then
        (call $__jput4 (i64.const 0x0073006C00610066) (i32.const 4)) (call $__jput (i32.const 101)) (return)))
    (if (i64.eq (local.get $val) (i64.const ${TRUE_NAN}))
      (then
        (call $__jput4 (i64.const 0x0065007500720074) (i32.const 4)) (return)))
    ;; Plain NaN (type=0) → null
    (if (i32.eqz (local.get $type))
      (then
        (call $__jput4 (i64.const 0x006C006C0075006E) (i32.const 4)) (return)))
    ;; String
    (if (i32.eq (local.get $type) (i32.const ${PTR.STRING}))
      (then
        (call $__jput_str (local.get $val) (i32.const 1)) (return)))
    ;; Array
    (if (i32.eq (local.get $type) (i32.const ${PTR.ARRAY}))
      (then
        (call $__json_enter (local.get $val))
        (call $__jput (i32.const 91))  ;; [
        (local.set $len (call $__len (local.get $val)))
        (local.set $off (call $__ptr_offset (local.get $val)))
        (local.set $i (i32.const 0))
        ;; A non-empty array opens one indent level; an empty array stays compact.
        (if (i32.gt_s (local.get $len) (i32.const 0))
          (then (global.set $__jdepth (i32.add (global.get $__jdepth) (i32.const 1)))))
        (block $d (loop $l
          (br_if $d (i32.ge_s (local.get $i) (local.get $len)))
          (if (local.get $i) (then (call $__jput (i32.const 44))))  ;; ,
          (if (global.get $__jgaplen) (then (call $__jindent)))
          (call $__json_val ${jsonTo('(i64.reinterpret_f64 (call $__arr_value (f64.load (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 3))))))', '(i64.reinterpret_f64 (f64.convert_i32_s (local.get $i)))')})
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $l)))
        (if (i32.gt_s (local.get $len) (i32.const 0))
          (then
            (global.set $__jdepth (i32.sub (global.get $__jdepth) (i32.const 1)))
            (if (global.get $__jgaplen) (then (call $__jindent)))))
        (call $__jput (i32.const 93))  ;; ]
        (call $__json_leave)
        (return)))
    ;; HASH — iterate entries: {"key":val,...}
    (if (i32.eq (local.get $type) (i32.const ${PTR.HASH}))
      (then (call $__json_hash (local.get $val)) (return)))${typedLive() ? `
    ;; A typed array's own keys are its indices; a DataView and an ArrayBuffer have none
    (if (i32.eq (local.get $type) (i32.const ${PTR.TYPED}))
      (then (call $__json_typed (local.get $val)) (return)))` : ''}${collectionsLive() || typedLive() ? `
    ;; A Map's entries and a Set's values are no properties: {}
    (if ${collectionsLive() && typedLive() ? `(i32.or (i32.or (i32.eq (local.get $type) (i32.const ${PTR.MAP})) (i32.eq (local.get $type) (i32.const ${PTR.SET})))
          (i32.eq (local.get $type) (i32.const ${PTR.BUFFER})))`
        : collectionsLive() ? `(i32.or (i32.eq (local.get $type) (i32.const ${PTR.MAP})) (i32.eq (local.get $type) (i32.const ${PTR.SET})))`
        : `(i32.eq (local.get $type) (i32.const ${PTR.BUFFER}))`}
      (then (call $__jput (i32.const 123)) (call $__jput (i32.const 125)) (return)))` : ''}
    ;; OBJECT — schema-based: iterate props with schema name table
    (if (i32.eq (local.get $type) (i32.const ${PTR.OBJECT}))
      (then (call $__json_obj (local.get $val)) (return)))${ctx.linkDemand.external ? `
    ;; A host object serializes as the host writes it, at this depth (interop.js __ext_json)
    (if (i32.eq (local.get $type) (i32.const ${PTR.EXTERNAL}))
      (then
        (local.set $val (call $__ext_json (local.get $val) (global.get $__jgap) (global.get $__jgaplen) (global.get $__jdepth)))
        (if (i64.ne (local.get $val) (i64.const ${UNDEF_NAN})) (then (call $__jput_raw (local.get $val)) (return)))))` : ''}
    ;; BIGINT: JSON.stringify throws per spec. The compile-time emitter already
    ;; throws for statically-proven BigInt; this arm covers the dynamic case, a
    ;; tagged box reaching the runtime walker from a kind-merge in any position.
    (if (i32.eq (local.get $type) (i32.const ${PTR.BIGINT}))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.JSON_BIGINT)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.JSON_BIGINT)}))))
    ;; Unknown type → null
    (call $__jput4 (i64.const 0x006C006C0075006E) (i32.const 4)))`

  // __json_typed(val: i64) — a typed array as the object its indices key,
  // {"0":v0,...}; an element renders as a number does, a BigInt one throws, and
  // a DataView has no own key.
  ctx.core.stdlib['__json_typed'] = () => `(func $__json_typed (param $val i64)
    (local $len i32) (local $i i32)
    (local.set $len (call $__len (local.get $val)))
    (if (i32.and (call $__ptr_aux (local.get $val)) (i32.const ${DATA_VIEW_FLAG})) (then (local.set $len (i32.const 0))))
    (if (i32.and (i32.ne (i32.and (call $__ptr_aux (local.get $val)) (i32.const ${TYPED_ELEM_BIGINT_FLAG})) (i32.const 0)) (i32.ne (local.get $len) (i32.const 0)))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.JSON_BIGINT)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.JSON_BIGINT)}))))
    (call $__jput (i32.const 123))
    (if (local.get $len) (then (global.set $__jdepth (i32.add (global.get $__jdepth) (i32.const 1)))))
    (block $d (loop $l
      (br_if $d (i32.ge_u (local.get $i) (local.get $len)))
      (if (local.get $i) (then (call $__jput (i32.const 44))))
      (if (global.get $__jgaplen) (then (call $__jindent)))
      (call $__jput (i32.const 34))
      (call $__jput_num (f64.convert_i32_u (local.get $i)))
      (call $__jput (i32.const 34)) (call $__jput (i32.const 58))
      (if (global.get $__jgaplen) (then (call $__jput (i32.const 32))))
      (call $__json_val (i64.reinterpret_f64 (call $__typed_idx (local.get $val) (local.get $i))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (if (local.get $len)
      (then
        (global.set $__jdepth (i32.sub (global.get $__jdepth) (i32.const 1)))
        (if (global.get $__jgaplen) (then (call $__jindent)))))
    (call $__jput (i32.const 125)))`

  // __json_hash(val: i64) — stringify HASH/MAP: emit {"key":val,...} in insertion
  // order. Slot layout: 24 bytes each — [hash:f64][key:f64][val:f64]. __coll_order
  // returns the n live slot offsets sorted by packed seq, matching the JS spec.
  ctx.core.stdlib['__json_hash'] = () => `(func $__json_hash (param $val i64)
    (local $off i32) (local $cap i32) (local $n i32) (local $i i32) (local $slot i32) (local $ord i32) (local $first i32) (local $pv i64)
    (local.set $off (call $__ptr_offset (local.get $val)))
    (local.set $cap (i32.load (i32.sub (local.get $off) (i32.const 4))))
    (local.set $ord (call $__prop_order (local.get $off) (local.get $cap) (i32.const 24)))
    ;; Bound is __coll_order's OWN live count, not the header length — see
    ;; __coll_order's header comment (core.js) for why they can disagree.
    (local.set $n (global.get $__coll_order_n))
    (local.set $first (i32.const 1))
    (call $__json_enter (local.get $val))
    (call $__jput (i32.const 123))
    (global.set $__jdepth (i32.add (global.get $__jdepth) (i32.const 1)))
    (block $d (loop $l
      (br_if $d (i32.ge_s (local.get $i) (local.get $n)))
      (local.set $slot (i32.load (i32.add (local.get $ord) (i32.shl (local.get $i) (i32.const 2)))))
      (local.set $pv ${jsonTo(heldValue('(i64.load (i32.add (local.get $slot) (i32.const 16)))', '(i64.load (i32.add (local.get $slot) (i32.const 8)))'), '(i64.load (i32.add (local.get $slot) (i32.const 8)))')})
      (if (i32.eqz (call $__json_omit (local.get $pv)))
        (then
          (call $__jput_key (i64.load (i32.add (local.get $slot) (i32.const 8))) (i32.eqz (local.get $first)))
          (local.set $first (i32.const 0))
          (call $__json_val (local.get $pv))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (global.set $__jdepth (i32.sub (global.get $__jdepth) (i32.const 1)))
    (if (i32.and (i32.ne (global.get $__jgaplen) (i32.const 0)) (i32.eqz (local.get $first))) (then (call $__jindent)))
    (call $__jput (i32.const 125))
    (call $__json_leave))`

  // __json_obj(val: f64) — stringify OBJECT using runtime schema name table.
  // Schema name table: global $__schema_tbl → array of f64 pointers.
  //   schema_tbl[schemaId * 8] = f64 pointer to jz Array of key name strings.
  // Object props are sequential f64 at ptr_offset, indexed same as schema.
  // Thunked (not a plain template string) so heapResetWat()/the __dyn_props
  // presence check below read the FINAL declaration state — see collection.js's
  // heapResetWat comment for why (module load order isn't otherwise settled
  // at the time this string would eagerly evaluate).
  ctx.core.stdlib['__json_obj'] = () => {
    const locals = []
    // A layout with a view serializes it (module/schema.js enumView, object.js
    // viewRowIR): keys by position, a hidden slot none, an accessor's value
    // through its getter; a setter alone is undefined, so omitted.
    const views = enumViewsOn(), accessors = viewsOn()
    if (views && !ctx.scope.globals.has('__schema_view')) declGlobal('__schema_view', 'i32')
    const viewRow = (k) => ['i64.load', ['i32.add', ['global.get', '$__schema_view'], ['i32.add', ['i32.shl', ['local.get', '$sid'], ['i32.const', 4]], ['i32.const', k]]]]
    // A number is never omitted: the omit test runs for other values alone.
    const pvNum = ['f64.eq', ['f64.reinterpret_i64', ['local.get', '$pv']], ['f64.reinterpret_i64', ['local.get', '$pv']]]
    const property = (key, own) => { const value = openObjects() ? ['call', '$__held_value', ['local.get', '$val'], key, own] : own; return [
      ['local.set', '$pv', toJSON() ? ['call', '$__json_to', value, key] : value],
      ['if', ['if', ['result', 'i32'], pvNum, ['then', ['i32.const', 1]], ['else', ['i32.eqz', ['call', '$__json_omit', ['local.get', '$pv']]]]], ['then',
        ['call', '$__jput_key', key, ['i32.eqz', ['local.get', '$first']]],
        ['local.set', '$first', ['i32.const', 0]],
        // a finite number writes its digits here, a string its quoted units; any
        // other value (another box, an infinity) is the walker's
        ['if', ['f64.lt', ['f64.abs', ['f64.reinterpret_i64', ['local.get', '$pv']]], ['f64.const', 'inf']],
          ['then', ['call', '$__jput_num', ['f64.reinterpret_i64', ['local.get', '$pv']]]],
          ['else', ['if', ['i64.eq', ['i64.shr_u', ['local.get', '$pv'], ['i64.const', 47]], ['i64.const', 0xFFF4]],
            ['then', ['call', '$__jput_str', ['local.get', '$pv'], ['i32.const', 1]]],
            ['else', ['call', '$__json_val', ['local.get', '$pv']]]]]]]]] }
    const at = base => ['i64.load', ['i32.add', ['local.get', base], ['i32.shl', ['local.get', '$i'], ['i32.const', 3]]]]
    // a number answers itself; a box asks the layout whether it is a raw Number's bits
    // (every slot asks where one may hold a BigInt's bits, which spell a number: module/schema.js slotBits)
    const asked = () => ['call', '$__schema_value', ['local.get', '$val'], ['local.get', '$i'], ['local.get', '$sv']]
    const value = () => ['block', ['result', 'i64'], ['local.set', '$sv', at('$off')],
      bitSlots().length ? asked()
        : ['if', ['result', 'i64'], ['f64.eq', ['f64.reinterpret_i64', ['local.get', '$sv']], ['f64.reinterpret_i64', ['local.get', '$sv']]],
          ['then', ['local.get', '$sv']],
          ['else', asked()]]]
    const slotValue = () => !accessors ? value()
      : ['if', ['result', 'i64'], ['i32.eq', ['local.get', '$kind'], ['i32.const', ENUM_DATA]], ['then', value()],
        ['else', ['if', ['result', 'i64'], ['i32.eq', ['local.get', '$kind'], ['i32.const', ENUM_GET]],
          ['then', ['i64.reinterpret_f64', ['call', `$${ACCESSOR_CALL}`, ['f64.reinterpret_i64', at('$off')],
            ['f64.reinterpret_i64', ['local.get', '$val']], ['f64.reinterpret_i64', ['i64.const', UNDEF_NAN]]]]],
          ['else', ['i64.const', UNDEF_NAN]]]]]
    const walk = walkObjectProperties({ src: 'koff', sn: 'nkeys', base: 'off', mask: 'mask', ordS: 'ordS', dnS: 'dnS', ordG: 'ordG', dnG: 'dnG', i: 'i', slot: 'slot',
        ...(views ? { row: 'row', map: 'map', ...(accessors ? { kind: 'kind' } : {}) } : {}) },
      () => property(views ? ['i64.load', ['i32.add', ['local.get', '$koff'], ['i32.shl', ['local.get', '$row'], ['i32.const', 3]]]] : at('$koff'), slotValue()),
      () => property(['i64.load', ['i32.add', ['local.get', '$slot'], ['i32.const', 8]]], ['i64.load', ['i32.add', ['local.get', '$slot'], ['i32.const', 16]]]),
      (name, type = 'i32') => { const n = name + locals.length; locals.push(['local', '$' + n, type]); return n })
    return `(func $__json_obj (param $val i64)
    ${locals.map(n => print(n)).join('\n')}
    (local $mask i32)${bareOn() ? ' (local $head i32)' : ''}
    (local $off i32) (local $sid i32) (local $keys i32) (local $nkeys i32)
    (local $i i32) (local $koff i32) (local $first i32) (local $pv i64) (local $sv i64)
    ${views ? `(local $row i32) (local $map i32)${accessors ? ' (local $kind i32)' : ''}` : ''}
    (local $props i64) (local $slot i32) (local $j i32) (local $skip i32)
    ;; Two dyn-prop sources for a DURABLE receiver — see collection.js's
    ;; heapResetWat and module/object.js's emitEnumerateObject for the full
    ;; rationale: G(lobal) holds runtime/post-init keys, S(idecar) holds
    ;; init-time keys. An EPHEMERAL receiver only ever populates S.
    (local $poffG i32) (local $pcapG i32) (local $dnG i32) (local $ordG i32)
    (local $poffS i32) (local $pcapS i32) (local $dnS i32) (local $ordS i32)
    (local.set $off (call $__ptr_offset (local.get $val)))
    (local.set $sid (call $__ptr_aux (local.get $val)))
    ${ctx.schema.dateSid != null ? `
    ;; Branded Date (module/date.js schema): serialize as its toJSON — the ISO
    ;; string, or null for an invalid date — matching host JSON.stringify(date).
    (if (i32.eq (local.get $sid) (i32.const ${ctx.schema.dateSid}))
      (then
        (if (f64.ne (f64.load (local.get $off)) (f64.load (local.get $off)))
          (then
            (call $__jput4 (i64.const 0x006C006C0075006E) (i32.const 4)) (return)))
        (call $__jput_str (i64.reinterpret_f64 (call $__date_to_iso_string (f64.load (local.get $off)))) (i32.const 1))
        (return)))` : ''}
    ;; Schema keys: schema_tbl + sid*8. Dyn-only programs (empty {} + computed
    ;; o[k]=v) never allocate __schema_tbl, leaving it 0 — guard the read so the
    ;; dyn-prop walk below still runs.
    (local.set $nkeys (i32.const 0))
    (local.set $koff (i32.const 0))
    (if (i32.ne (global.get $__schema_tbl) (i32.const 0))
      (then
        (local.set $koff (call $__ptr_offset
          (i64.load (i32.add (global.get $__schema_tbl) (i32.shl (local.get $sid) (i32.const 3))))))
        (local.set $nkeys (call $__len
          (i64.load (i32.add (global.get $__schema_tbl) (i32.shl (local.get $sid) (i32.const 3))))))))
    ${views ? `(local.set $map (i32.const 0))
    (if (i32.and (i32.ne (global.get $__schema_view) (i32.const 0)) ${hasSchemaRow('(local.get $sid)')})
      (then (if (i64.ne ${print(viewRow(0))} (i64.const 0))
        (then
          (local.set $koff (call $__ptr_offset ${print(viewRow(0))}))
          (local.set $nkeys (call $__len ${print(viewRow(0))}))
          (local.set $map (call $__ptr_offset ${print(viewRow(8))}))))))` : ''}
    (local.set $first (i32.const 1))
    (call $__json_enter (local.get $val))
    (call $__jput (i32.const 123))
    (global.set $__jdepth (i32.add (global.get $__jdepth) (i32.const 1)))
    ;; Dynamic (off-schema) properties: heap OBJECTs carry a HASH propsPtr
    ;; either at off-16 (populated by an init-time write, or by any write at
    ;; all on an EPHEMERAL receiver — one allocated after the post-init
    ;; high-water mark, per the durable-receiver policy) or in the global
    ;; __dyn_props table keyed by offset (populated by a RUNTIME/post-init
    ;; write on a DURABLE receiver; see collection.js's heapResetWat for the
    ;; full policy). A durable receiver can carry BOTH — gather each into its
    ;; own (poff/pcap/dn) pair; G(lobal) and S(idecar) below. Static-segment
    ;; objects (off < __heap_start) have no header at all — guard both reads
    ;; on off >= __heap_start so neither ever reads neighbor static data.
    (if ${bareOn() ? `(i32.and (i32.ge_u (local.get $off) (global.get $__heap_start)) (local.tee $head ${headedWat('(local.get $val)')}))` : '(i32.ge_u (local.get $off) (global.get $__heap_start))'}
      (then
    ;; mask bit0 — durable words may carry the runtime-shadowed marker
    ;; (collection.js __dyn_set); unmasked, the resolved sidecar off is odd.
    (local.set $props (i64.and (i64.load (i32.sub (local.get $off) (i32.const 16))) (i64.const -2)))
    (if (i32.eq
          (i32.wrap_i64 (i64.and (i64.shr_u (local.get $props) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK})))
          (i32.const ${PTR.HASH}))
      (then
        (local.set $poffS (call $__ptr_offset (local.get $props)))
        (local.set $pcapS (i32.load (i32.sub (local.get $poffS) (i32.const 4))))
        (local.set $dnS (i32.load (i32.sub (local.get $poffS) (i32.const 8))))))))${ctx.scope.globals.has('__dyn_props') ? `
    ;; Global (runtime keys on a durable receiver) — independent of the sidecar
    ;; gate above: STATIC-SEGMENT receivers (off < __heap_start, no header) also
    ;; store their dyn writes here, and the probe is keyed by offset alone.
    (if (i32.lt_u (local.get $off) ${heapResetWat()})
      (then
        (if (f64.ne (global.get $__dyn_props) (f64.const 0))
          (then
            (local.set $props (call $__ihash_get_local (i64.reinterpret_f64 (global.get $__dyn_props)) (i64.reinterpret_f64 (f64.convert_i32_s (local.get $off)))))
            (if (i32.eqz (call $__is_nullish (local.get $props)))
              (then
                (local.set $poffG (call $__ptr_offset (local.get $props)))
                (local.set $pcapG (i32.load (i32.sub (local.get $poffG) (i32.const 4))))
                (local.set $dnG (i32.load (i32.sub (local.get $poffG) (i32.const 8))))))))))` : ''}
    ;; Sort each dynamic source, then use the same ordered merge as Object.keys,
    ;; values and entries. Capture each live count before another ordering call.
    (if (i32.ne (local.get $poffG) (i32.const 0))
      (then
        (local.set $ordG (call $__prop_order (local.get $poffG) (local.get $pcapG) (i32.const 24)))
        (local.set $dnG (global.get $__coll_order_n))))
    (if (i32.ne (local.get $poffS) (i32.const 0))
      (then
        (local.set $ordS (call $__prop_order (local.get $poffS) (local.get $pcapS) (i32.const 24)))
        (local.set $dnS (global.get $__coll_order_n))))
    (local.set $mask ${deletedMaskWat('$off', bareOn() ? '(local.get $head)' : '(i32.const 1)')})
    ${views ? walk.map(n => print(n)).join('\n') : `(if (i32.or (local.get $dnG) (local.get $dnS))
      (then ${walk.map(n => print(n)).join('\n')})
      (else
        ;; no dynamic property: the merge would walk the layout's slots in order
        (local.set $i (i32.const 0))
        (block $slots (loop $slot
          (br_if $slots (i32.ge_u (local.get $i) (local.get $nkeys)))
          ${print(['if', ['i32.eqz', deletedSlotIR('mask', 'i', at('$off'))], ['then', ...property(at('$koff'), slotValue())]])}
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $slot)))))`}
    (global.set $__jdepth (i32.sub (global.get $__jdepth) (i32.const 1)))
    (if (i32.and (i32.ne (global.get $__jgaplen) (i32.const 0)) (i32.eqz (local.get $first))) (then (call $__jindent)))
    (call $__jput (i32.const 125))
    (call $__json_leave))`
  }

  // A host object's JSON text, indented to the walker's depth, or undefined (interop.js)
  ctx.core.stdlib['__ext_json'] = '(import "env" "__ext_json" (func $__ext_json (param i64 i32 i32 i32) (result i64)))'
  ctx.core.stdlib['__ext_json_omits'] = '(import "env" "__ext_json_omits" (func $__ext_json_omits (param i64) (result i32)))'

  // __stringify(val: i64, space: i64) → f64 (NaN-boxed string)
  ctx.core.stdlib['__stringify'] = () => `(func $__stringify (param $val i64) (param $space i64) (result f64)
    ${toJSON() ? `;; the root's key is the empty string
    (local.set $val (call $__json_to (local.get $val) (i64.const ${extractF64Bits(mkPtrIR(PTR.STRING, LAYOUT.SSO_BIT, 0))})))` : ''}
    ;; Top-level undefined / function serializes to nothing → return undefined.
    (if (call $__json_omit (local.get $val)) (then (return ${UNDEF_WAT})))
    ;; Reset output buffer + cycle stack: both the call's own fresh memory
    ;; (optimize/arena-rewind.js CALL_SCRATCH: a store into them is no escape,
    ;; and a rewind past this call frees nothing the next call reads).
    ;; The cycle stack's first 8 entries before the buffer, which starts at 1024
    ;; units behind a length word: a buffer still the heap's last block when the
    ;; walk ends is the string, the heap trimmed to its end (no copy, nothing left).
    (global.set $__jsp (i32.const 0))
    (global.set $__jscap (i32.const 8))
    (global.set $__jstack (call $__alloc (i32.const 64)))
    (global.set $__jbuf (i32.add (call $__alloc (i32.const 2052)) (i32.const 4)))
    (global.set $__jpos (i32.const 0))
    (global.set $__jcap (i32.const 1024))
    (call $__json_setgap (local.get $space))
    (call $__json_val (local.get $val))
    ${ctx.memory.shared ? '' : `(if (i32.and (i32.gt_u (global.get $__jpos) (i32.const 6))
          (i32.eq (global.get $__heap) (i32.and (i32.add (i32.add (global.get $__jbuf) (i32.shl (global.get $__jcap) (i32.const 1))) (i32.const 7)) (i32.const -8))))
      (then
        (i32.store (i32.sub (global.get $__jbuf) (i32.const 4)) (global.get $__jpos))
        (global.set $__heap (i32.and (i32.add (i32.add (global.get $__jbuf) (i32.shl (global.get $__jpos) (i32.const 1))) (i32.const 7)) (i32.const -8)))
        (return (call $__mkptr (i32.const ${PTR.STRING}) (i32.const 0) (global.get $__jbuf)))))`}
    ;; Create string from buffer
    (call $__mkstr (global.get $__jbuf) (global.get $__jpos)))`

  // === JSON.parse ===

  declGlobal('__jpstr', 'i32')  // input string offset
  declGlobal('__jplen', 'i32')  // input length
  declGlobal('__jppos', 'i32')  // current parse position
  // Sticky syntax-error flag. Set by any parser sub-routine on malformed input;
  // checked once by __jp after the top-level value, which throws if it is set.
  // Sticky (never cleared mid-parse) so recursive descent need not thread an
  // error result through every call — __jp resets it per invocation.
  declGlobal('__jp_err', 'i32')
  // Runtime schema infrastructure. __schema_next points at the first free slot
  // in $__schema_tbl reserved for runtime registration; compile.js initializes
  // it to ctx.schema.list.length when __jp_obj is included. The schema cache
  // is a 64-entry open-addressed hash on key-sequence FNV — repeated parses of
  // the same shape reuse a previously-registered sid, so __jp_obj allocates a
  // fresh-shape OBJECT once and converts to slot stores thereafter (skipping
  // every __hash_set_local). Cache slot layout: i32 hash, i32 sid (8 bytes).
  // Hash 0 marks an empty slot; canonical sequence hashes remap it to 1.
  declGlobal('__schema_next', 'i32')
  declGlobal('__schema_cap', 'i32')
  declGlobal('__schema_cache', 'i32')

  // UTF-16 has no spare sentinel value: check unit bounds before peeking.
  const PEEK = `(if (result i32) (i32.lt_u (global.get $__jppos) (global.get $__jplen)) (then (i32.load16_u (i32.add (global.get $__jpstr) (i32.shl (global.get $__jppos) (i32.const 1))))) (else (i32.const -1)))`
  const ADV = (n) => `(global.set $__jppos (i32.add (global.get $__jppos) (i32.const ${n})))`

  // One scanner for both generic and shape-specialized JSON parsing.
  ctx.core.stdlib['__jp_ws'] = `(func $__jp_ws
    (local $ch i32)
    (block $done (loop $next
      (local.set $ch (i32.sub ${PEEK} (i32.const 9)))
      ;; Bits 0,1,4,23 select tab, LF, CR, space; the unsigned bound rejects
      ;; every other code unit, including EOF and modulo-32 aliases.
      (br_if $done (i32.eqz (i32.and
        (i32.le_u (local.get $ch) (i32.const 23))
        (i32.shr_u (i32.const 0x800013) (local.get $ch)))))
      ${ADV(1)}
      (br $next))))`
  // Compact JSON stays inline; only a possible whitespace run needs the scanner.
  const WS = `(if (i32.le_u ${PEEK} (i32.const 32)) (then (call $__jp_ws)))`

  // Parse string after consuming its opening quote. Pack short ASCII strings
  // directly; longer strings copy or decode into the canonical string storage.
  // Hex nibble: '0'-'9' / 'a'-'f' / 'A'-'F' → 0..15; anything else → 0 (lenient).
  ctx.core.stdlib['__hex1'] = `(func $__hex1 (param $c i32) (result i32)
    (if (i32.le_u (i32.sub (local.get $c) (i32.const 48)) (i32.const 9))
      (then (return (i32.sub (local.get $c) (i32.const 48)))))
    (if (i32.le_u (i32.sub (i32.or (local.get $c) (i32.const 0x20)) (i32.const 97)) (i32.const 5))
      (then (return (i32.sub (i32.or (local.get $c) (i32.const 0x20)) (i32.const 87)))))
    (i32.const 0))`

  // Strict hex-digit predicate — 1 iff $c is [0-9A-Fa-f], else 0. Used to
  // validate \uXXXX escapes (__hex1 itself is lenient and returns 0 for
  // non-hex, which would silently accept `\u0X50`).
  ctx.core.stdlib['__ishex'] = `(func $__ishex (param $c i32) (result i32)
    (i32.or
      (i32.le_u (i32.sub (local.get $c) (i32.const 48)) (i32.const 9))
      (i32.le_u (i32.sub (i32.or (local.get $c) (i32.const 0x20)) (i32.const 97)) (i32.const 5))))`

  // All four bytes at the current parse position are hex digits.
  const HEX4_VALID = `(i32.and
    (i32.and (call $__ishex (i32.load16_u (i32.add (global.get $__jpstr) (i32.shl (global.get $__jppos) (i32.const 1)))))
             (call $__ishex (i32.load16_u (i32.add (global.get $__jpstr) (i32.shl (i32.add (global.get $__jppos) (i32.const 1)) (i32.const 1))))))
    (i32.and (call $__ishex (i32.load16_u (i32.add (global.get $__jpstr) (i32.shl (i32.add (global.get $__jppos) (i32.const 2)) (i32.const 1)))))
             (call $__ishex (i32.load16_u (i32.add (global.get $__jpstr) (i32.shl (i32.add (global.get $__jppos) (i32.const 3)) (i32.const 1)))))))`

  // Read 4 hex bytes at absolute address $p → 16-bit value.
  ctx.core.stdlib['__hex4'] = `(func $__hex4 (param $p i32) (result i32)
    (i32.or (i32.or (i32.or
      (i32.shl (call $__hex1 (i32.load16_u (local.get $p))) (i32.const 12))
      (i32.shl (call $__hex1 (i32.load16_u (i32.add (local.get $p) (i32.shl (i32.const 1) (i32.const 1))))) (i32.const 8)))
      (i32.shl (call $__hex1 (i32.load16_u (i32.add (local.get $p) (i32.shl (i32.const 2) (i32.const 1))))) (i32.const 4)))
      (call $__hex1 (i32.load16_u (i32.add (local.get $p) (i32.shl (i32.const 3) (i32.const 1)))))))`

  // A key (`$key`) equal to a source literal reads as its canonical static copy
  // (the intern index, as a slice of one does: module/string.js): a property
  // read by that literal then matches it by bits, and nothing is allocated.
  ctx.core.stdlib['__jp_str'] = () => `(func $__jp_str (param $key i32) (result f64)
    (local $start i32) (local $ch i32) (local $len i32) (local $off i32) (local $i i32) (local $simple i32) (local $sso i32) (local $cp i32)
    (local $nlen i32) (local $srcOff i32) (local $ip i32) (local $h i32) (local $j i32) (local $slot i32) (local $cand i32) (local $k i32)
    (local $p i32) (local $end i32) (local $base i32) (local $ascii i32) (local $w i64)
    ;; a local cursor to the closing quote: \`$simple\` no escape, \`$ascii\` no unit past 127
    (local.set $start (global.get $__jppos))
    (local.set $p (local.get $start))
    (local.set $end (global.get $__jplen))
    (local.set $base (global.get $__jpstr))
    (local.set $simple (i32.const 1))
    (local.set $ascii (i32.const 1))
    (block $d (loop $l
      (if (i32.ge_u (local.get $p) (local.get $end)) (then (local.set $ch (i32.const -1)) (br $d)))
      (local.set $ch (i32.load16_u (i32.add (local.get $base) (i32.shl (local.get $p) (i32.const 1)))))
      (br_if $d (i32.eq (local.get $ch) (i32.const 34)))
      ;; Unescaped control char (U+0000..U+001F) is not a valid JSONStringCharacter.
      (if (i32.lt_u (local.get $ch) (i32.const 32))
        (then (global.set $__jp_err (i32.const 1)) (br $d)))
      (if (i32.eq (local.get $ch) (i32.const 92))
        (then
          (local.set $simple (i32.const 0))
          (local.set $len (i32.add (local.get $len) (i32.const 1)))
          (local.set $p (i32.add (local.get $p) (i32.const 2)))
          (br $l)))
      (if (i32.gt_u (local.get $ch) (i32.const 127)) (then (local.set $ascii (i32.const 0))))
      (local.set $len (i32.add (local.get $len) (i32.const 1)))
      (local.set $p (i32.add (local.get $p) (i32.const 1)))
      (br $l)))
    (global.set $__jppos (local.get $p))
    ;; Loop exited on the closing quote (34) or EOF (-1); the latter means an
    ;; unterminated string literal.
    (if (i32.eq (local.get $ch) (i32.const -1)) (then (global.set $__jp_err (i32.const 1))))
    ${ADV(1)}  ;; skip "
    ;; ≤6 ASCII units, no escape: packed into the pointer (the string module's invariant)
    (if (i32.and (i32.and (local.get $simple) (local.get $ascii)) (i32.le_u (local.get $len) (i32.const 6)))
      (then
        (block $packed (loop $pack
          (br_if $packed (i32.ge_u (local.get $i) (local.get $len)))
          (local.set $w (i64.or (local.get $w) (i64.shl
            (i64.extend_i32_u (i32.load16_u (i32.add (local.get $base) (i32.shl (i32.add (local.get $start) (local.get $i)) (i32.const 1)))))
            (i64.extend_i32_u (i32.mul (local.get $i) (i32.const 7))))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $pack)))
        (return (f64.reinterpret_i64 (i64.or (i64.or (i64.const ${ptrNanHex(PTR.STRING, LAYOUT.SSO_BIT)})
          (i64.shl (i64.extend_i32_u (local.get $len)) (i64.const 42))) (local.get $w))))))
    ;; No escape: the units copied in one block
    (if (local.get $simple)
      (then
        ${internProbeWat() && `(if (local.get $key) (then
          (local.set $nlen (local.get $len))
          (local.set $srcOff (local.get $base))
          ${internProbeWat()}))`}
        (local.set $off (call $__alloc (i32.add (i32.const 4) (i32.shl (local.get $len) (i32.const 1)))))
        (local.set $off (i32.add (local.get $off) (i32.const 4)))
        (i32.store (i32.sub (local.get $off) (i32.const 4)) (local.get $len))
        (memory.copy (local.get $off) (i32.add (local.get $base) (i32.shl (local.get $start) (i32.const 1))) (i32.shl (local.get $len) (i32.const 1)))
        (return (call $__mkptr (i32.const ${PTR.STRING}) (i32.const 0) (local.get $off)))))
    ;; Copy chars to new string (handles escapes inline)
    (local.set $off (call $__alloc (i32.add (i32.const 4) (i32.shl (local.get $len) (i32.const 1)))))
    (local.set $off (i32.add (local.get $off) (i32.const 4)))
    (local.set $i (i32.const 0))
    (global.set $__jppos (local.get $start))  ;; rewind to re-scan
    (local.set $len (i32.const 0))  ;; actual output length
    (block $d2 (loop $l2
      (local.set $ch ${PEEK})
      (br_if $d2 (i32.eq (local.get $ch) (i32.const 34)))
      (br_if $d2 (i32.eq (local.get $ch) (i32.const -1)))
      (if (i32.eq (local.get $ch) (i32.const 92))
        (then
          ${ADV(1)}
          (local.set $ch ${PEEK})
          ${ADV(1)}
          (if (i32.eq (local.get $ch) (i32.const 117))  ;; \\uXXXX
            (then
              (if (i32.eqz ${HEX4_VALID}) (then (global.set $__jp_err (i32.const 1))))
              (local.set $cp (call $__hex4 (i32.add (global.get $__jpstr) (i32.shl (global.get $__jppos) (i32.const 1)))))
              ${ADV(4)}
              (i32.store16 (i32.add (local.get $off) (i32.shl (local.get $len) (i32.const 1))) (local.get $cp))
              (local.set $len (i32.add (local.get $len) (i32.const 1)))
              (br $l2))
            (else
              ;; Decode simple escape: n→10 t→9 r→13 b→8 f→12; '"', '\\' and '/' stand
              ;; for themselves, and no other unit follows a backslash (JSON's escapes).
              (if (i32.eq (local.get $ch) (i32.const 110)) (then (local.set $ch (i32.const 10)))
              (else (if (i32.eq (local.get $ch) (i32.const 116)) (then (local.set $ch (i32.const 9)))
              (else (if (i32.eq (local.get $ch) (i32.const 114)) (then (local.set $ch (i32.const 13)))
              (else (if (i32.eq (local.get $ch) (i32.const 98)) (then (local.set $ch (i32.const 8)))
              (else (if (i32.eq (local.get $ch) (i32.const 102)) (then (local.set $ch (i32.const 12)))
              (else (if (i32.eqz (i32.or (i32.or (i32.eq (local.get $ch) (i32.const 34)) (i32.eq (local.get $ch) (i32.const 92)))
                  (i32.eq (local.get $ch) (i32.const 47))))
                (then (global.set $__jp_err (i32.const 1)))))))))))))))))
        (else ${ADV(1)}))
      (i32.store16 (i32.add (local.get $off) (i32.shl (local.get $len) (i32.const 1))) (local.get $ch))
      (local.set $len (i32.add (local.get $len) (i32.const 1)))
      (br $l2)))
    ${ADV(1)}  ;; skip closing "
    ;; Store actual length in header
    (i32.store (i32.sub (local.get $off) (i32.const 4)) (local.get $len))
    ;; escape-decoded result may be short ASCII ("\\n" → 1 char) → normalize (invariant)
    (call $__sso_norm (call $__mkptr (i32.const ${PTR.STRING}) (i32.const 0) (local.get $off))))`

  // Share decimal accumulation and rounding with Number/parseFloat. JSON supplies
  // a contiguous UTF-16 buffer and enforces its stricter token grammar.
  const numChar = idx => `(i32.load16_u (i32.add (local.get $sbase) (i32.shl ${idx} (i32.const 1))))`
  // Most JSON numbers are short integers: up to nine digits, no leading zero,
  // fraction or exponent, read into a word and converted once. Any other token
  // is read again from its start by the full grammar (__jp_num_full). The two
  // are apart so the common case pays a small function's frame.
  ctx.core.stdlib['__jp_num'] = `(func $__jp_num (result f64)
    (local $sbase i32) (local $i i32) (local $len i32) (local $c i32) (local $neg i32) (local $acc i32) (local $f i32) (local $p f64) (local $q f64)
    (local.set $sbase (global.get $__jpstr))
    (local.set $len (global.get $__jplen))
    (local.set $i (global.get $__jppos))
    (block $slow
      (if (i32.lt_u (local.get $i) (local.get $len))
        (then (if (i32.eq ${numChar('(local.get $i)')} (i32.const 45))
          (then (local.set $neg (i32.const 1)) (local.set $i (i32.add (local.get $i) (i32.const 1)))))))
      (br_if $slow (i32.ge_u (local.get $i) (local.get $len)))
      (local.set $acc (i32.sub ${numChar('(local.get $i)')} (i32.const 48)))
      (br_if $slow (i32.gt_u (local.get $acc) (i32.const 9)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      ;; a leading 0 stands alone
      (if (local.get $acc)
        (then (block $digits (loop $more
          (br_if $digits (i32.ge_u (local.get $i) (local.get $len)))
          (local.set $c (i32.sub ${numChar('(local.get $i)')} (i32.const 48)))
          (br_if $digits (i32.gt_u (local.get $c) (i32.const 9)))
          (br_if $slow (i32.ge_u (local.get $acc) (i32.const 100000000)))
          (local.set $acc (i32.add (i32.mul (local.get $acc) (i32.const 10)) (local.get $c)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $more)))))
      ${lean ? '' : `;; A fraction whose digits keep the whole under 10^9 (a price, a rate): the
      ;; integer of all its digits over 10^f, both exact, one correctly rounded
      ;; division (Clinger). An exponent, more digits or none after the point is
      ;; the full grammar's.
      (if (i32.and (i32.lt_u (local.get $i) (local.get $len)) (i32.eq ${numChar('(local.get $i)')} (i32.const 46)))
        (then
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (local.set $p (f64.const 1))
          (block $fd (loop $fl
            (br_if $fd (i32.ge_u (local.get $i) (local.get $len)))
            (local.set $c (i32.sub ${numChar('(local.get $i)')} (i32.const 48)))
            (br_if $fd (i32.gt_u (local.get $c) (i32.const 9)))
            (br_if $slow (i32.ge_u (local.get $acc) (i32.const 100000000)))
            (local.set $acc (i32.add (i32.mul (local.get $acc) (i32.const 10)) (local.get $c)))
            (local.set $p (f64.mul (local.get $p) (f64.const 10)))
            (local.set $f (i32.add (local.get $f) (i32.const 1)))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $fl)))
          (br_if $slow (i32.eqz (local.get $f)))
          (if (i32.lt_u (local.get $i) (local.get $len))
            (then (br_if $slow (i32.eq (i32.or ${numChar('(local.get $i)')} (i32.const 32)) (i32.const 101)))))
          (global.set $__jppos (local.get $i))
          (local.set $q (f64.div (f64.convert_i32_u (local.get $acc)) (local.get $p)))
          (return (select (f64.neg (local.get $q)) (local.get $q) (local.get $neg)))))`}
      ;; the token ends here: no '.', no 'e'/'E', no digit after a lone 0
      (if (i32.lt_u (local.get $i) (local.get $len))
        (then
          (local.set $c ${numChar('(local.get $i)')})
          (br_if $slow (i32.or (i32.eq (local.get $c) (i32.const 46))
            (i32.or (i32.eq (i32.or (local.get $c) (i32.const 32)) (i32.const 101))
              (i32.le_u (i32.sub (local.get $c) (i32.const 48)) (i32.const 9)))))))
      (global.set $__jppos (local.get $i))
      (return (select (f64.neg (f64.convert_i32_u (local.get $acc))) (f64.convert_i32_u (local.get $acc)) (local.get $neg))))
    (call $__jp_num_full))`
  ctx.core.stdlib['__jp_num_full'] = `(func $__jp_num_full (result f64)
    (local $v i64) (local $sbase i32) (local $i i32) (local $len i32) (local $start i32)
    (local $c i32) (local $neg i32) (local $seen i32) (local $dot i32)
    (local $sigDigits i32) (local $decExp i32) (local $round i32)
    (local $exp i32) (local $expNeg i32) (local $expDigits i32)
    (local $mant i64) (local $result f64)
    (local.set $sbase (global.get $__jpstr))
    (local.set $v (i64.extend_i32_u (local.get $sbase)))
    (local.set $len (global.get $__jplen))
    (if (i32.eq ${PEEK} (i32.const 45))
      (then (local.set $neg (i32.const 1)) ${ADV(1)}))
    (local.set $i (global.get $__jppos))
    (local.set $start (local.get $i))
    ${DEC_SIGNIFICAND}
    ;; Require an integer digit, no leading zero, and digits after a dot.
    (if (i32.or (i32.eqz (local.get $seen))
          (i32.or (i32.eq ${numChar('(local.get $start)')} (i32.const 46))
            (i32.eq ${numChar('(i32.sub (local.get $i) (i32.const 1))')} (i32.const 46))))
      (then (global.set $__jp_err (i32.const 1))))
    (if (i32.and (i32.gt_s (i32.sub (local.get $i) (local.get $start)) (i32.const 1))
          (i32.eq ${numChar('(local.get $start)')} (i32.const 48)))
      (then (if (i32.le_u (i32.sub ${numChar('(i32.add (local.get $start) (i32.const 1))')}
        (i32.const 48)) (i32.const 9)) (then (global.set $__jp_err (i32.const 1))))))
    ${sciExponent(`(if (i32.eqz (local.get $expDigits)) (then (global.set $__jp_err (i32.const 1))))
        (local.set $decExp (i32.add (local.get $decExp)
          (if (result i32) (local.get $expNeg)
            (then (i32.sub (i32.const 0) (local.get $exp))) (else (local.get $exp)))))`)}
    (global.set $__jppos (local.get $i))
    ${EL_SCALE}
    (local.get $result))`

  // Parse array
  // Schema cache lookup/register. Cache is a 64-entry open-addressed table
  // keyed by FNV of (key1_hash, key2_hash, ..., n). On hit, sid is reused
  // and the OBJECT is allocated with that schemaId so subsequent property
  // accesses go through the slot fast path. On miss, register a new schema
  // by allocating a jz Array of key STRINGs and storing it in $__schema_tbl
  // at the next free slot. Allocated lazily on first call.
  //
  // kbuf layout: 16 bytes per entry — [key:i64][val:i64]. n entries at $kbuf.
  // Returns sid (i32). Caller materializes OBJECT with given sid + values.
  // The names of a layout by its id, an array of strings: the host's reader of an object whose layout is none of the
  // compiled ones (interop.js mem.read). An id this module gave none (another's in the memory) has no names.
  ctx.core.stdlib['__jp_keys'] = `(func $__jp_keys (export "__jz_parsed_keys") (param $sid i32) (result i64)
    (if (result i64) (i32.lt_u (local.get $sid) (global.get $__schema_next))
      (then (i64.load (i32.add (global.get $__schema_tbl) (i32.shl (local.get $sid) (i32.const 3)))))
      (else (i64.const ${UNDEF_NAN}))))`
  ctx.core.stdlib['__jp_schema_limit'] = () => throwErrorWat(ctx,
    '__jp_schema_limit', 'RangeError', 'JSON object schema limit exceeded')
  ctx.core.stdlib['__jp_schema_get'] = `(func $__jp_schema_get (param $kbuf i32) (param $n i32) (result i32)
    (local $cache i32) (local $idx i32) (local $entry i32) (local $eh i32) (local $sid i32)
    (local $karr i32) (local $karr_off i32) (local $i i32) (local $tries i32)
    (local $hh i32) (local $cap i32) (local $table i32)
    ;; Hash the final key sequence, independent of duplicate or escaped spelling.
    (local.set $hh (i32.const 0x811c9dc5))
    (block $hashed (loop $hash
      (br_if $hashed (i32.ge_u (local.get $i) (local.get $n)))
      (local.set $hh (i32.mul (i32.xor (local.get $hh) (call $__str_hash
        (i64.load (i32.add (local.get $kbuf) (i32.shl (local.get $i) (i32.const 4)))))) (i32.const 0x01000193)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $hash)))
    (if (i32.eqz (local.get $hh)) (then (local.set $hh (i32.const 1))))
    (local.set $cache (global.get $__schema_cache))
    ;; Lazy-init cache: reused arena memory may still contain earlier entries.
    (if (i32.eqz (local.get $cache))
      (then
        (local.set $cache (call $__alloc (i32.const 1024)))
        (memory.fill (local.get $cache) (i32.const 0) (i32.const 1024))
        (global.set $__schema_cache (local.get $cache))))
    (local.set $idx (i32.and (local.get $hh) (i32.const 63)))
    (block $found (block $miss (loop $probe
      (local.set $entry (i32.add (local.get $cache) (i32.shl (local.get $idx) (i32.const 3))))
      (local.set $eh (i32.load (local.get $entry)))
      (br_if $miss (i32.eqz (local.get $eh)))
      (if (i32.eq (local.get $eh) (local.get $hh))
        (then
          (local.set $sid (i32.load (i32.add (local.get $entry) (i32.const 4))))
          ;; Verify string contents against schema_tbl[sid]'s key array.
          (local.set $karr (i32.wrap_i64 (i64.and
            (i64.load (i32.add (global.get $__schema_tbl) (i32.shl (local.get $sid) (i32.const 3))))
            (i64.const ${LAYOUT.OFFSET_MASK}))))
          (if (i32.eq (i32.load (i32.sub (local.get $karr) (i32.const 8))) (local.get $n))
            (then
              (local.set $i (i32.const 0))
              (block $neq (loop $cmp
                (br_if $found (i32.ge_s (local.get $i) (local.get $n)))
                (br_if $neq (i32.eqz (call $__str_eq
                  (i64.load (i32.add (local.get $karr) (i32.shl (local.get $i) (i32.const 3))))
                  (i64.load (i32.add (local.get $kbuf) (i32.shl (local.get $i) (i32.const 4)))))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $cmp))))))
        ;; Hash collision or length mismatch — keep probing.
      )
      (local.set $tries (i32.add (local.get $tries) (i32.const 1)))
      (br_if $miss (i32.ge_s (local.get $tries) (i32.const 64)))
      (local.set $idx (i32.and (i32.add (local.get $idx) (i32.const 1)) (i32.const 63)))
      (br $probe)))
      ;; miss: register new schema.
      (local.set $sid (global.get $__schema_next))
      ;; The initial static reserve is finite. Grow the table before registering
      ;; another schema; retain earlier objects' key arrays and slot identities.
      (if (i32.gt_u (local.get $sid) (i32.const ${LAYOUT.AUX_MASK}))
        (then (call $__jp_schema_limit)))
      (if (i32.ge_u (local.get $sid) (global.get $__schema_cap)) (then
        (local.set $cap (i32.shl (global.get $__schema_cap) (i32.const 1)))
        (if (i32.gt_u (local.get $cap) (i32.const ${LAYOUT.AUX_MASK + 1}))
          (then (local.set $cap (i32.const ${LAYOUT.AUX_MASK + 1}))))
        (local.set $table (call $__alloc (i32.shl (local.get $cap) (i32.const 3))))
        (memory.copy (local.get $table) (global.get $__schema_tbl)
          (i32.shl (global.get $__schema_cap) (i32.const 3)))
        (global.set $__schema_tbl (local.get $table))
        (global.set $__schema_cap (local.get $cap))))
      (global.set $__schema_next (i32.add (local.get $sid) (i32.const 1)))
      ;; Allocate jz Array of n keys. __alloc_hdr(len, cap) returns base of
      ;; slot region with len@-8 and cap@-4. The schema dispatch arm reads
      ;; nkeys from -8, so len must equal cap=n.
      (local.set $karr (call $__alloc_hdr (local.get $n) (local.get $n)))
      (local.set $i (i32.const 0))
      (block $cd (loop $cl
        (br_if $cd (i32.ge_s (local.get $i) (local.get $n)))
        (i64.store
          (i32.add (local.get $karr) (i32.shl (local.get $i) (i32.const 3)))
          (i64.load (i32.add (local.get $kbuf) (i32.shl (local.get $i) (i32.const 4)))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $cl)))
      ;; Store ARRAY ptr in schema table at sid.
      (i64.store
        (i32.add (global.get $__schema_tbl) (i32.shl (local.get $sid) (i32.const 3)))
        (i64.reinterpret_f64 (call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0) (local.get $karr))))
      ;; Insert into cache at probe position.
      (i32.store (local.get $entry) (local.get $hh))
      (i32.store (i32.add (local.get $entry) (i32.const 4)) (local.get $sid)))
    (local.get $sid))`

  // Parse object → OBJECT (schema-tagged, slot-based), always, via the runtime
  // schema cache (no HASH fallback in this build — every key sequence gets a sid).
  // Builds a transient (key, val) buffer during parse, then resolves a sid via
  // the runtime schema cache, allocs an OBJECT, and copies values into slots.
  // Walk-side `obj.prop` accesses then route through the OBJECT fast path
  // (slot load) instead of the dispatcher → __hash_get_local chain.
  ctx.core.stdlib['__jp_key_idx'] = stringIndexWat('__jp_key_idx', 4294967294)
  // A repeated shape (any program parsing many objects of one layout): each key
  // is scanned as a span of the input, its units folded into one raw hash of
  // the key sequence; the layout last built for that hash (the cache's second
  // half, `__jp_layout_hit`) is verified unit by unit against the spans, and on a
  // hit no key string is made, compared or hashed. Another object makes its keys
  // from their spans and keeps one slot per property as it reads them: an
  // overwrite keeps its first position, array indices precede other strings in
  // ascending order. A layout read in source order with no escape, duplicate or
  // index key earns the raw hash's entry.
  ctx.core.stdlib['__jp_layout_hit'] = `(func $__jp_layout_hit (param $kbuf i32) (param $kn i32) (param $hh i32) (result i32)
    (local $e i32) (local $sid i32) (local $karr i32) (local $i i32) (local $j i32) (local $key i64) (local $span i64)
    (local $at i32) (local $len i32) (local $src i32) (local $sso i32)
    (if (i32.eqz (global.get $__schema_cache)) (then (return (i32.const -1))))
    (local.set $e (i32.add (i32.add (global.get $__schema_cache) (i32.const 512)) (i32.shl (i32.and (local.get $hh) (i32.const 63)) (i32.const 3))))
    (if (i32.ne (i32.load (local.get $e)) (local.get $hh)) (then (return (i32.const -1))))
    (local.set $sid (i32.load offset=4 (local.get $e)))
    (if (i32.ge_u (local.get $sid) (global.get $__schema_next)) (then (return (i32.const -1))))
    (local.set $karr (i32.wrap_i64 (i64.and
      (i64.load (i32.add (global.get $__schema_tbl) (i32.shl (local.get $sid) (i32.const 3))))
      (i64.const ${LAYOUT.OFFSET_MASK}))))
    (if (i32.ne (i32.load (i32.sub (local.get $karr) (i32.const 8))) (local.get $kn)) (then (return (i32.const -1))))
    (block $miss
      (block $hit (loop $keys
        (br_if $hit (i32.ge_u (local.get $i) (local.get $kn)))
        (local.set $key (i64.load (i32.add (local.get $karr) (i32.shl (local.get $i) (i32.const 3)))))
        (local.set $span (i64.load (i32.add (local.get $kbuf) (i32.shl (local.get $i) (i32.const 4)))))
        ;; a packed key (≤6 ASCII units) is one only, equal by its bits; any other is a span
        (local.set $sso (i64.ne (i64.and (local.get $key) (i64.const ${SSO_BIT_I64})) (i64.const 0)))
        (if (i32.or (local.get $sso) (i64.eq (i64.shr_u (local.get $span) (i64.const 47)) (i64.const 0xFFF4)))
          (then
            (br_if $miss (i64.ne (local.get $key) (local.get $span))))
          (else
            (local.set $at (i32.add (global.get $__jpstr) (i32.shl (i32.wrap_i64 (local.get $span)) (i32.const 1))))
            (local.set $len (i32.wrap_i64 (i64.shr_u (local.get $span) (i64.const 32))))
            (br_if $miss (i32.ne (call $__str_length (local.get $key)) (local.get $len)))
            (local.set $src (i32.wrap_i64 (i64.and (local.get $key) (i64.const ${LAYOUT.OFFSET_MASK}))))
            (local.set $j (i32.const 0))
            (block $same (loop $units
              (br_if $same (i32.ge_u (local.get $j) (local.get $len)))
              (br_if $miss (i32.ne (i32.load16_u (i32.add (local.get $at) (i32.shl (local.get $j) (i32.const 1))))
                (i32.load16_u (i32.add (local.get $src) (i32.shl (local.get $j) (i32.const 1))))))
              (local.set $j (i32.add (local.get $j) (i32.const 1)))
              (br $units)))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $keys)))
      (return (local.get $sid)))
    (i32.const -1))`

  // An object from its members: \`$kn\` entries at \`$kbuf\`, each a key (packed, or
  // \`len << 32 | start\`, a span of the input) and its value, with the raw hash of
  // the keys in order and whether any key took the slow path (an escape or a
  // control unit) — the parse stack's frame for the object (\`__jp_val\`).
  ctx.core.stdlib['__jp_obj'] = `(func $__jp_obj (param $kbuf i32) (param $kn i32) (param $hh i32) (param $slow i32) (result f64)
    (local $key i64) (local $val i64) (local $sid i32) (local $obj i32) (local $i i32)
    (local $at i32) (local $idx i32) (local $prior i32) (local $end i32) (local $out i32) (local $on i32) (local $plain i32) (local $o i32)
    (if (i32.eqz (local.get $hh)) (then (local.set $hh (i32.const 1))))
    (local.set $sid (i32.const -1))
    ${lean ? '' : `(if (i32.eqz (local.get $slow))
      (then (local.set $sid (call $__jp_layout_hit (local.get $kbuf) (local.get $kn) (local.get $hh)))))`}
    (local.set $out (local.get $kbuf))
    (local.set $on (local.get $kn))
    (if (i32.lt_s (local.get $sid) (i32.const 0))
      (then
        ;; the keys from their spans, then one slot per property
        (local.set $end (global.get $__jppos))
        (local.set $out (call $__alloc (i32.shl (local.get $kn) (i32.const 4))))
        (local.set $on (i32.const 0))
        (local.set $plain (i32.eqz (local.get $slow)))
        (local.set $o (i32.const 0))
        (block $made (loop $make
          (br_if $made (i32.ge_u (local.get $o) (local.get $kn)))
          (local.set $key (i64.load (i32.add (local.get $kbuf) (i32.shl (local.get $o) (i32.const 4)))))
          (local.set $val (i64.load offset=8 (i32.add (local.get $kbuf) (i32.shl (local.get $o) (i32.const 4)))))
          (if (i64.ne (i64.shr_u (local.get $key) (i64.const 47)) (i64.const 0xFFF4))
            (then
              (global.set $__jppos (i32.wrap_i64 (local.get $key)))
              (local.set $key (i64.reinterpret_f64 (call $__jp_str (i32.const 1))))))
          (local.set $at (local.get $on))
          (local.set $i (i32.const 0))
          (block $stored
            (block $keys_done (loop $keys
              (br_if $keys_done (i32.ge_u (local.get $i) (local.get $on)))
              (if (call $__str_eq (local.get $key)
                    (i64.load (i32.add (local.get $out) (i32.shl (local.get $i) (i32.const 4)))))
                (then
                  (i64.store offset=8 (i32.add (local.get $out) (i32.shl (local.get $i) (i32.const 4))) (local.get $val))
                  (local.set $plain (i32.const 0))
                  (br $stored)))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br $keys)))
            (local.set $idx (call $__jp_key_idx (local.get $key)))
            (if (i32.ne (local.get $idx) (i32.const -1)) (then
              (local.set $plain (i32.const 0))
              (block $ordered (loop $order
                (br_if $ordered (i32.eqz (local.get $at)))
                (local.set $prior (call $__jp_key_idx
                  (i64.load (i32.add (local.get $out) (i32.shl (i32.sub (local.get $at) (i32.const 1)) (i32.const 4))))))
                (br_if $ordered (i32.lt_u (local.get $prior) (local.get $idx)))
                (local.set $at (i32.sub (local.get $at) (i32.const 1)))
                (br $order)))
              (memory.copy
                (i32.add (local.get $out) (i32.shl (i32.add (local.get $at) (i32.const 1)) (i32.const 4)))
                (i32.add (local.get $out) (i32.shl (local.get $at) (i32.const 4)))
                (i32.shl (i32.sub (local.get $on) (local.get $at)) (i32.const 4)))))
            (i64.store (i32.add (local.get $out) (i32.shl (local.get $at) (i32.const 4))) (local.get $key))
            (i64.store offset=8 (i32.add (local.get $out) (i32.shl (local.get $at) (i32.const 4))) (local.get $val))
            (local.set $on (i32.add (local.get $on) (i32.const 1))))
          (local.set $o (i32.add (local.get $o) (i32.const 1)))
          (br $make)))
        (global.set $__jppos (local.get $end))
        ;; Resolve schema sid (cached or freshly registered).
        (local.set $sid (call $__jp_schema_get (local.get $out) (local.get $on)))
        ${lean ? '' : `(if (local.get $plain)
          (then
            (local.set $i (i32.add (i32.add (global.get $__schema_cache) (i32.const 512)) (i32.shl (i32.and (local.get $hh) (i32.const 63)) (i32.const 3))))
            (i32.store (local.get $i) (local.get $hh))
            (i32.store offset=4 (local.get $i) (local.get $sid))))`}))
    ;; Allocate OBJECT slot region: on × 8 bytes, with header (size at -8,
    ;; cap at -4) matching the static-fold path's emitJsonConstValue layout.
    (local.set $obj (call $__alloc_hdr (i32.const 0) (local.get $on)))
    ;; Copy values into OBJECT slots.
    (local.set $i (i32.const 0))
    (block $vd (loop $vl
      (br_if $vd (i32.ge_s (local.get $i) (local.get $on)))
      (i64.store
        (i32.add (local.get $obj) (i32.shl (local.get $i) (i32.const 3)))
        (i64.load (i32.add (local.get $out) (i32.add (i32.shl (local.get $i) (i32.const 4)) (i32.const 8)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $vl)))
    (call $__mkptr (i32.const ${PTR.OBJECT}) (local.get $sid) (local.get $obj)))`

  // Verify a bare keyword literal: the dispatch char is already known to be
  // word[0]; AND-check word[1..] against the bytes after the parse position.
  // Past-end reads land in the 0xFF sentinel pad, which matches nothing.
  const litMatch = (word) => {
    // Index with charCodeAt rather than `[...word]` spread: jz (self-compile) does not
    // spread a string into a char array, so the spread form yields an empty test set
    // and the literal match folds to a constant-false `(if 0 …)` — breaking
    // JSON.parse of true/false/null once jz compiles its own parser. The first char
    // is already matched by the caller's `ch` switch, so compare offsets 1..len-1.
    let acc = ''
    for (let i = 1; i < word.length; i++) {
      const t = `(i32.eq (i32.load16_u (i32.add (global.get $__jpstr) (i32.shl (i32.add (global.get $__jppos) (i32.const ${i})) (i32.const 1)))) (i32.const ${word.charCodeAt(i)}))`
      acc = acc ? `(i32.and ${acc} ${t})` : t
    }
    return acc
  }
  // A value at the cursor, without recursion. An array or object being read is a
  // frame on the parse stack, 24 bytes (its kind, the frame below it, its count,
  // its keys' raw hash, whether a key took the slow path), its entries above it:
  // an element's 8 bytes, a member's key and value. So any depth parses, the
  // stack growing with the input, as Node's parser does, not with the call stack.
  const SYNTAX = `(global.set $__jp_err (i32.const 1)) (return ${NULL_WAT})`
  const growStack = (need) => `(if (i32.gt_u (i32.add (local.get $top) (i32.const ${need})) (local.get $kcap))
      (then
        (local.set $kcap (i32.shl (i32.add (local.get $top) (i32.const ${need})) (i32.const 1)))
        (local.set $newbuf (call $__alloc (local.get $kcap)))
        (memory.copy (local.get $newbuf) (local.get $ks) (local.get $top))
        (local.set $ks (local.get $newbuf))))`
  // open a frame of kind 1 (array) or 2 (object), the open one's state kept in its own
  const openFrame = (kind) => `(if (i32.ge_s (local.get $fr) (i32.const 0))
      (then
        (i32.store offset=8 (i32.add (local.get $ks) (local.get $fr)) (local.get $n))
        (i32.store offset=12 (i32.add (local.get $ks) (local.get $fr)) (local.get $hh))
        (i32.store offset=16 (i32.add (local.get $ks) (local.get $fr)) (local.get $slow))))
    ${growStack(24)}
    (i32.store (i32.add (local.get $ks) (local.get $top)) (i32.const ${kind}))
    (i32.store offset=4 (i32.add (local.get $ks) (local.get $top)) (local.get $fr))
    (local.set $fr (local.get $top))
    (local.set $top (i32.add (local.get $top) (i32.const 24)))
    (local.set $kind (i32.const ${kind}))
    (local.set $n (i32.const 0))
    (local.set $hh (i32.const 0x811c9dc5))
    (local.set $slow (i32.const 0))`
  // close the top frame: the one below it resumes
  const closeFrame = `(local.set $top (local.get $fr))
    (local.set $fr (i32.load offset=4 (i32.add (local.get $ks) (local.get $fr))))
    (if (i32.ge_s (local.get $fr) (i32.const 0))
      (then
        (local.set $kind (i32.load (i32.add (local.get $ks) (local.get $fr))))
        (local.set $n (i32.load offset=8 (i32.add (local.get $ks) (local.get $fr))))
        (local.set $hh (i32.load offset=12 (i32.add (local.get $ks) (local.get $fr))))
        (local.set $slow (i32.load offset=16 (i32.add (local.get $ks) (local.get $fr))))))`
  const literal = (ch, word, valIR) => `(if (i32.eq (local.get $ch) (i32.const ${ch}))
      (then (if ${litMatch(word)}
        (then ${ADV(word.length)} (local.set $v ${valIR}) (br $got))
        (else ${SYNTAX}))))`
  ctx.core.stdlib['__jp_val'] = `(func $__jp_val (result f64)
    (local $ch i32) (local $v f64) (local $ks i32) (local $kcap i32) (local $top i32) (local $newbuf i32) (local $ptr i32)
    (local $fr i32) (local $kind i32) (local $n i32) (local $hh i32) (local $slow i32)
    (local $kst i32) (local $p i32) (local $kw i64) (local $ascii i32) (local $key i64)
    (local.set $kcap (i32.const 1024))
    (local.set $ks (call $__alloc (local.get $kcap)))
    (local.set $fr (i32.const -1))
    (loop $value
      (block $member
        (block $got
          ${WS}
          (local.set $ch ${PEEK})
          (if (i32.eq (local.get $ch) (i32.const 34))
            (then ${ADV(1)} (local.set $v (call $__jp_str (i32.const 0))) (br $got)))
          (if (i32.or (i32.le_u (i32.sub (local.get $ch) (i32.const 48)) (i32.const 9)) (i32.eq (local.get $ch) (i32.const 45)))
            (then (local.set $v (call $__jp_num)) (br $got)))
          (if (i32.eq (local.get $ch) (i32.const 91))
            (then ${ADV(1)} ${WS}
              (if (i32.eq ${PEEK} (i32.const 93))
                (then ${ADV(1)}
                  (local.set $v (call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0) (call $__alloc_hdr (i32.const 0) (i32.const 8))))
                  (br $got)))
              ${openFrame(1)}
              (br $value)))
          (if (i32.eq (local.get $ch) (i32.const 123))
            (then ${ADV(1)} ${WS}
              (if (i32.eq ${PEEK} (i32.const 125))
                (then ${ADV(1)}
                  ;; an empty layout's id (schema slot 0 may be unused; Object.keys reads no names)
                  (local.set $v (call $__mkptr (i32.const ${PTR.OBJECT}) (call $__jp_schema_get (local.get $ks) (i32.const 0))
                    (call $__alloc_hdr (i32.const 0) (i32.const 1))))
                  (br $got)))
              ${openFrame(2)}
              (br $member)))
          ${literal(116, 'true', `(f64.const nan:${TRUE_NAN})`)}
          ${literal(102, 'false', `(f64.const nan:${FALSE_NAN})`)}
          ${literal(110, 'null', NULL_WAT)}
          ;; No production matched — malformed JSON value.
          ${SYNTAX})
        ;; $v goes to the frame on top; a frame it completes closes, its value going on down
        (loop $deliver
          (if (i32.lt_s (local.get $fr) (i32.const 0)) (then (return (local.get $v))))
          (if (i32.eq (local.get $kind) (i32.const 1))
            (then
              ${growStack(8)}
              (f64.store (i32.add (local.get $ks) (local.get $top)) (local.get $v))
              (local.set $top (i32.add (local.get $top) (i32.const 8)))
              (local.set $n (i32.add (local.get $n) (i32.const 1)))
              ${WS}
              (local.set $ch ${PEEK})
              ;; after an element, a comma (another) or the close; anything else, EOF too, is an error
              (if (i32.eq (local.get $ch) (i32.const 44)) (then ${ADV(1)} (br $value)))
              (if (i32.ne (local.get $ch) (i32.const 93)) (then ${SYNTAX}))
              ${ADV(1)}
              (call $__dense_check (local.get $n))
              (local.set $ptr (call $__alloc_hdr (local.get $n) (local.get $n)))
              (memory.copy (local.get $ptr) (i32.add (local.get $ks) (i32.add (local.get $fr) (i32.const 24))) (i32.shl (local.get $n) (i32.const 3)))
              (local.set $v (call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0) (local.get $ptr)))
              ${closeFrame}
              (br $deliver)))
          ;; a member's value goes in the slot its key took
          (f64.store (i32.add (local.get $ks) (i32.sub (local.get $top) (i32.const 8))) (local.get $v))
          ${WS}
          (local.set $ch ${PEEK})
          (if (i32.eq (local.get $ch) (i32.const 44)) (then ${ADV(1)} (br $member)))
          (if (i32.ne (local.get $ch) (i32.const 125)) (then ${SYNTAX}))
          ${ADV(1)}
          (local.set $v (call $__jp_obj (i32.add (local.get $ks) (i32.add (local.get $fr) (i32.const 24))) (local.get $n) (local.get $hh) (local.get $slow)))
          ${closeFrame}
          (br $deliver)))
      ;; a member: its key's quote, the key, a colon; then its value
      ${WS}
      (if (i32.ne ${PEEK} (i32.const 34)) (then ${SYNTAX}))
      ${ADV(1)}
      ;; the key's span: its units to the closing quote, through a local cursor; an
      ;; escape or a control unit leaves its string to __jp_str. A key of ≤6 ASCII
      ;; units is packed as it goes: the pointer its string is (\`len << 32 | start\`
      ;; for any other, whose top bits no string's are).
      (local.set $kst (global.get $__jppos))
      (local.set $p (local.get $kst))
      (local.set $kw (i64.const 0))
      (local.set $ascii (i32.const 1))
      (block $kd (loop $kl
        (if (i32.ge_u (local.get $p) (global.get $__jplen)) (then (local.set $ch (i32.const -1)) (br $kd)))
        (local.set $ch (i32.load16_u (i32.add (global.get $__jpstr) (i32.shl (local.get $p) (i32.const 1)))))
        (br_if $kd (i32.eq (local.get $ch) (i32.const 34)))
        (if (i32.or (i32.eq (local.get $ch) (i32.const 92)) (i32.lt_u (local.get $ch) (i32.const 32)))
          (then
            (local.set $slow (i32.const 1))
            (if (i32.eq (local.get $ch) (i32.const 92)) (then (local.set $p (i32.add (local.get $p) (i32.const 1)))))))
        (if (i32.gt_u (local.get $ch) (i32.const 127)) (then (local.set $ascii (i32.const 0))))
        (if (i32.lt_u (i32.sub (local.get $p) (local.get $kst)) (i32.const 6))
          (then (local.set $kw (i64.or (local.get $kw) (i64.shl (i64.extend_i32_u (local.get $ch))
            (i64.extend_i32_u (i32.mul (i32.sub (local.get $p) (local.get $kst)) (i32.const 7))))))))
        (local.set $hh (i32.mul (i32.xor (local.get $hh) (local.get $ch)) (i32.const 0x01000193)))
        (local.set $p (i32.add (local.get $p) (i32.const 1)))
        (br $kl)))
      (global.set $__jppos (local.get $p))
      ;; a boundary no unit spells
      (local.set $hh (i32.mul (i32.xor (local.get $hh) (i32.or (i32.sub (local.get $p) (local.get $kst)) (i32.const 0x10000))) (i32.const 0x01000193)))
      (local.set $key (if (result i64) (i32.and (i32.and (local.get $ascii) (i32.eqz (local.get $slow)))
            (i32.le_u (i32.sub (local.get $p) (local.get $kst)) (i32.const 6)))
        (then (i64.or (i64.or (i64.const ${ptrNanHex(PTR.STRING, LAYOUT.SSO_BIT)})
          (i64.shl (i64.extend_i32_u (i32.sub (local.get $p) (local.get $kst))) (i64.const 42))) (local.get $kw)))
        (else (i64.or (i64.shl (i64.extend_i32_u (i32.sub (local.get $p) (local.get $kst))) (i64.const 32)) (i64.extend_i32_u (local.get $kst))))))
      (if (i32.eq (local.get $ch) (i32.const 34)) (then ${ADV(1)}) (else (local.set $slow (i32.const 1))))
      ${WS}
      (if (i32.ne ${PEEK} (i32.const 58)) (then ${SYNTAX}))
      ${ADV(1)}
      ${growStack(16)}
      (i64.store (i32.add (local.get $ks) (local.get $top)) (local.get $key))
      (local.set $top (i32.add (local.get $top) (i32.const 16)))
      (local.set $n (i32.add (local.get $n) (i32.const 1)))
      (br $value))
    (unreachable))`

  function canSpecializeJsonShape(v) {
    if (v == null) return true
    if (typeof v === 'number' || typeof v === 'string' || typeof v === 'boolean') return true
    if (Array.isArray(v)) return v.length > 0 && v.every(x => sameJsonShape(v[0], x)) && canSpecializeJsonShape(v[0])
    if (typeof v === 'object') return Object.keys(v).every(k => /^[\x20-\x21\x23-\x5b\x5d-\x7e]*$/.test(k) && canSpecializeJsonShape(v[k]))
    return false
  }

  function sameJsonShape(a, b) {
    if (a == null || b == null) return a == null && b == null
    if (Array.isArray(a) || Array.isArray(b)) return Array.isArray(a) && Array.isArray(b) && a.length > 0 && b.length > 0 && sameJsonShape(a[0], b[0])
    if (typeof a !== typeof b) return false
    if (typeof a !== 'object') return true
    const ak = Object.keys(a), bk = Object.keys(b)
    return ak.length === bk.length && ak.every((k, i) => k === bk[i] && sameJsonShape(a[k], b[k]))
  }

  function emitJsonShapeParser(parsed) {
    if (!canSpecializeJsonShape(parsed)) return null
    ctx.runtime.jsonShapeParsers ||= new Map()
    const sig = JSON.stringify(shapeSignature(parsed))
    const cached = ctx.runtime.jsonShapeParsers.get(sig)
    if (cached) return cached

    const name = `__jp_shape_${ctx.runtime.jsonShapeParsers.size}`
    const locals = new Map([['len', 'i32'], ['buf', 'i32'], ['i', 'i32'], ['ch', 'i32'], ['kp', 'i32'], ['p', 'i32']])
    let uniq = 0
    const local = (p, t) => {
      const n = `${p}${uniq++}`
      locals.set(n, t)
      return n
    }
    const fail = `(return (call $__jp (local.get $str)))`
    // The cursor lives in a local for the whole parse: a global's every read
    // and write goes through memory, and the cursor is the chain each
    // character's test waits on. The shared scanners (__jp_num, __jp_str,
    // __jp_ws) read and advance the global, so a call stores the cursor first
    // and reloads it after. The copy ends in a sentinel the cursor never
    // passes (it moves only past a matched unit or by a scanner, which stops at
    // the end), so a peek tests no bound; the end itself is the cursor at $len.
    const peek = `(i32.load16_u (i32.add (local.get $buf) (i32.shl (local.get $p) (i32.const 1))))`
    const adv = (n) => `(local.set $p (i32.add (local.get $p) (i32.const ${n})))`
    const scan = (call) => `(global.set $__jppos (local.get $p)) ${call} (local.set $p (global.get $__jppos))`
    const ws = `(if (i32.le_u ${peek} (i32.const 32)) (then ${scan('(call $__jp_ws)')}))`
    const expect = (byte) => `(if (i32.ne ${peek} (i32.const ${byte})) (then ${fail}))
    ${adv(1)}`
    // Compare known UTF-16LE text in 8/4/2-byte chunks after a unit bounds check.
    const expectText = (text) => {
      const bytes = stringBytes(text)
      const at = (i) => (i ? `offset=${i} ` : '') + '(local.get $kp)'
      const out = [`(if (i32.gt_u (i32.add (local.get $p) (i32.const ${text.length})) (local.get $len)) (then ${fail}))`, `(local.set $kp (i32.add (local.get $buf) (i32.shl (local.get $p) (i32.const 1))))`]
      let i = 0
      // WAT needs the bit spelling, not a Number/BigInt carrier. UTF-16 text
      // has an even byte length, so 8/4/2-byte loads consume it exactly.
      for (const width of [8, 4, 2]) {
        while (bytes.length - i >= width) {
          let hex = '0x'
          for (let j = i + width - 1; j >= i; j--) hex += bytes[j].toString(16).padStart(2, '0')
          const type = width === 8 ? 'i64' : 'i32'
          const load = width === 2 ? 'load16_u' : 'load'
          out.push(`(if (${type}.ne (${type}.${load} ${at(i)}) (${type}.const ${hex})) (then ${fail}))`)
          i += width
        }
      }
      out.push(adv(text.length))
      return out.join('\n    ')
    }
    // Forward-declared with `let` (assigned below) so `parse` captures a boxed
    // cell, not a not-yet-initialized `const` binding — the self-compile kernel
    // miscompiles the latter capture in this deeply-nested mutually-recursive
    // context (parse ends up calling a garbage `parseObject`, emitting a corrupt
    // node into the shaped parser).
    let parseObject, parseArray
    const parse = (v, out) => {
      if (v == null) return `${expectText('null')}
    (local.set $${out} ${NULL_WAT})`
      if (typeof v === 'boolean') return `${expectText(v ? 'true' : 'false')}
    (local.set $${out} (f64.const nan:${v ? TRUE_NAN : FALSE_NAN}))`
      if (typeof v === 'number') return scan(`(local.set $${out} (call $__jp_num))`)
      if (typeof v === 'string') return `${expect(34)}
    ${scan(`(local.set $${out} (call $__jp_str (i32.const 0)))`)}`
      if (Array.isArray(v)) return parseArray(v[0], out)
      return parseObject(v, out)
    }
    parseObject = (v, out) => {
      const keys = Object.keys(v)
      const obj = local('obj', 'i32')
      const val = local('val', 'f64')
      const sid = ctx.schema.register(keys)
      // This template's $__mkptr call is raw WAT text below, not routed
      // through mkPtrIR's node-tagging (ctx.js's ctx.schema.namedUses doc) —
      // `name` (closed over from emitJsonShapeParser) is the ONE stdlib
      // function every nested parseObject call for THIS shape ends up inside;
      // live iff $${name} itself survives treeshake.
      ctx.schema.namedUses.push({ sid, funcName: name })
      // Extern-write belt (see emitJsonConstValue): a shaped-parser sid the
      // plan hook missed fails closed via a null-kinds entry.
      const hzLive = ctx.schema.slotWriteHazards
      if (hzLive && !hzLive.kindSafeSids.has(sid)) hzLive.kindSafeSids.set(sid, null)
      let body = `${ws}
    ${expect(123)}
    (local.set $${obj} (call $__alloc_hdr (i32.const 0) (i32.const ${Math.max(1, keys.length)})))`
      keys.forEach((k, i) => {
        body += `
    ${ws}
    ${expect(34)}
    ${expectText(k)}
    ${expect(34)}
    ${ws}
    ${expect(58)}
    ${ws}
    ${parse(v[k], val)}
    (f64.store (i32.add (local.get $${obj}) (i32.const ${i * 8})) (local.get $${val}))
    ${ws}
    ${expect(i === keys.length - 1 ? 125 : 44)}`
      })
      if (keys.length === 0) body += `
    ${ws}
    ${expect(125)}`
      return `${body}
    (local.set $${out} (call $__mkptr (i32.const ${PTR.OBJECT}) (i32.const ${sid}) (local.get $${obj})))`
    }
    parseArray = (elem, out) => {
      const ptr = local('arr', 'i32')
      const len = local('alen', 'i32')
      const cap = local('acap', 'i32')
      const val = local('aval', 'f64')
      const next = local('anew', 'i32')
      const id = uniq++
      return `${ws}
    ${expect(91)}
    (local.set $${cap} (i32.const 8))
    ;; Alloc via the canonical header allocator (NOT a hand-rolled
    ;; (i32.const 8)+cap*8 alloc) — __dyn_get_t_h's ARRAY branch
    ;; unconditionally reads the propsPtr word at off-16 for every ARRAY
    ;; receiver (module/collection.js); a short header leaves it aliasing
    ;; whatever memory preceded the allocation (FOURTH mechanism,
    ;; .work/evidence.md §Region arena). $ptr is the DATA pointer
    ;; __alloc_hdr returns (already past the 16-byte header) — every store
    ;; site below drops the old scheme's extra +8 offset.
    (local.set $${ptr} (call $__alloc_hdr (i32.const 0) (local.get $${cap})))
    ${ws}
    (if (i32.eq ${peek} (i32.const 93))
      (then
        ${adv(1)}
        (local.set $${out} (call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0) (local.get $${ptr}))))
      (else
        (block $ad${id} (loop $al${id}
          ;; Grow if needed: fresh __alloc_hdr buffer + a plain data copy.
          ;; This array is purely function-local until the final mkptr
          ;; below — no other pointer can alias it mid-construction, so
          ;; (unlike __arr_grow) there is no forwarding header or
          ;; dyn-props sidecar to preserve across the copy.
          (if (i32.ge_s (local.get $${len}) (local.get $${cap}))
            (then
              (call $__dense_check (i32.shl (local.get $${cap}) (i32.const 1)))
              (local.set $${next} (call $__alloc_hdr (local.get $${len}) (i32.shl (local.get $${cap}) (i32.const 1))))
              (memory.copy (local.get $${next}) (local.get $${ptr}) (i32.shl (local.get $${len}) (i32.const 3)))
              (local.set $${cap} (i32.shl (local.get $${cap}) (i32.const 1)))
              (local.set $${ptr} (local.get $${next}))))
          ${parse(elem, val)}
          (f64.store (i32.add (local.get $${ptr}) (i32.shl (local.get $${len}) (i32.const 3))) (local.get $${val}))
          (local.set $${len} (i32.add (local.get $${len}) (i32.const 1)))
          ${ws}
          (local.set $ch ${peek})
          (br_if $ad${id} (i32.eq (local.get $ch) (i32.const 93)))
          (if (i32.ne (local.get $ch) (i32.const 44)) (then ${fail}))
          ${adv(1)}
          ${ws}
          (br $al${id})))
        ${adv(1)}
        ;; Patch final length into the header (cap is already correct from
        ;; the last __alloc_hdr call above; propsPtr was zeroed by
        ;; __alloc_hdr and never touched since — a fresh internal array).
        (i32.store (i32.sub (local.get $${ptr}) (i32.const 8)) (local.get $${len}))
        (local.set $${out} (call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0) (local.get $${ptr})))))`
    }

    const out = local('out', 'f64')
    const body = `${parse(parsed, out)}
    ${ws}
    (if (i32.ne (local.get $p) (local.get $len)) (then ${fail}))
    (local.get $${out})`
    const localDecls = [...locals].map(([n, t]) => `    (local $${n} ${t})`).join('\n')
    ctx.core.stdlib[name] = `(func $${name} (param $str i64) (result f64)
${localDecls}
    (local.set $len (call $__str_length (local.get $str)))
    (local.set $buf (call $__alloc (i32.add (i32.shl (local.get $len) (i32.const 1)) (i32.const 8))))
    (i64.store (i32.add (local.get $buf) (i32.shl (local.get $len) (i32.const 1))) (i64.const -1))
    (if (i32.and (call $__ptr_aux (local.get $str)) (i32.const ${LAYOUT.SSO_BIT}))
      (then
        (local.set $i (i32.const 0))
        (block $sd (loop $sl
          (br_if $sd (i32.ge_s (local.get $i) (local.get $len)))
          (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 1))) (call $__sso_char (local.get $str) (local.get $i)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $sl))))
      (else
        (memory.copy (local.get $buf) (call $__ptr_offset (local.get $str)) (i32.shl (local.get $len) (i32.const 1)))))
    (global.set $__jpstr (local.get $buf))
    (global.set $__jplen (local.get $len))
    (global.set $__jppos (i32.const 0))
    ${body})`
    ctx.core.stdlibDeps[name] = ['__jp_ws', '__jp', '__jp_num', '__jp_str', '__str_length', '__alloc', '__ptr_aux', '__sso_char', '__ptr_offset', '__alloc_hdr', '__mkptr', '__dense_check']
    ctx.runtime.jsonShapeParsers.set(sig, name)
    return name
  }

  function shapeSignature(v) {
    if (v == null) return null
    if (typeof v === 'number') return 'number'
    if (typeof v === 'string') return 'string'
    if (typeof v === 'boolean') return 'boolean'
    if (Array.isArray(v)) return ['array', shapeSignature(v[0])]
    return ['object', Object.keys(v).map(k => [k, shapeSignature(v[k])])]
  }

  // Entry point — copies input to a scratch buffer with 0xFF sentinel padding
  // past the end so __jp_peek can omit its bounds check. Pad is 8 bytes so any
  // overshoot from speculative peek/adv on malformed input still hits sentinel,
  // not unallocated memory.
  ctx.core.stdlib['__jp'] = `(func $__jp (param $str i64) (result f64)
    (local $len i32) (local $buf i32) (local $i i32) (local $r f64)
    (local.set $len (call $__str_length (local.get $str)))
    (local.set $buf (call $__alloc (i32.add (i32.shl (local.get $len) (i32.const 1)) (i32.const 8))))
    ;; Pre-fill 8 sentinel bytes at end (writes overlapping a 64-bit slot).
    (i64.store (i32.add (local.get $buf) (i32.shl (local.get $len) (i32.const 1))) (i64.const -1))
    ;; SSO: byte-by-byte via __sso_char; heap STRING: bulk memcpy from string offset.
    (if (i32.and (call $__ptr_aux (local.get $str)) (i32.const ${LAYOUT.SSO_BIT}))
      (then
        (local.set $i (i32.const 0))
        (block $d (loop $l
          (br_if $d (i32.ge_s (local.get $i) (local.get $len)))
          (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 1))) (call $__sso_char (local.get $str) (local.get $i)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $l))))
      (else
        (memory.copy (local.get $buf) (call $__ptr_offset (local.get $str)) (i32.shl (local.get $len) (i32.const 1)))))
    (global.set $__jpstr (local.get $buf))
    (global.set $__jplen (local.get $len))
    (global.set $__jppos (i32.const 0))
    (global.set $__jp_err (i32.const 0))
    (local.set $r (call $__jp_val))
    ;; Any non-whitespace byte after the top-level value is a syntax error.
    ${WS}
    (if (i32.ne ${PEEK} (i32.const -1)) (then (global.set $__jp_err (i32.const 1))))
    (if (global.get $__jp_err) (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.JSON_PARSE_SYNTAX)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.JSON_PARSE_SYNTAX)}))))
    (local.get $r))`

  // === Emitters ===

  // JSON.stringify(value [, replacer [, space ]]).
  //
  // Compile-time fold: when `value` is a fully-literal tree — and `replacer` /
  // `space` are likewise constant — the result is computed with the host
  // `JSON.stringify` and emitted as a single string constant. This is the
  // mirror of the `JSON.parse` const-fold: spec-exact (replacer-array filtering,
  // dedup, key order, indentation all come free from the host), and it removes
  // the runtime call entirely. The runtime `__stringify` path (which ignores a
  // replacer) handles every non-constant case unchanged.
  ctx.core.emit['JSON.stringify'] = (x, replacer, space) => {
    // What is no list and no function is no replacer (ECMA-262 25.5.2, step 4): a
    // literal or a name that holds a text, a number or a Boolean, null, a record written out.
    if (replacer != null) {
      const v = literalValue(replacer)
      if (v !== NOT_LIT ? !Array.isArray(v) : (typeof replacer === 'string' || replacer[0] === 'bool') && NO_REPLACER.has(valTypeOf(replacer))) replacer = null
    }
    const noReplacer = replacer == null
    // BigInt has no JSON form — spec throws a TypeError. Emit the throw for the
    // statically-known cases (a top-level bigint expr, or a literal tree holding
    // one); the host fold can't render a bigint either. A function/array replacer
    // may rewrite the value, so defer to the fold/runtime path when one is present.
    if (noReplacer) {
      const lv = literalValue(x)
      if (valTypeOf(x) === VAL.BIGINT || (lv !== NOT_LIT && literalHasBigInt(lv))) {
        ctx.runtime.throws = true
        return typed(['block', ['result', 'f64'], ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', errorCodeLiteral(ERR.JSON_BIGINT)]]], ['throw', '$__jz_err', ['f64.const', errorCodeLiteral(ERR.JSON_BIGINT)]]], 'f64')
      }
    }
    const folded = foldStringify(x, replacer, space)
    if (folded !== undefined) return folded
    // A real replacer that the const-fold could not absorb would be silently
    // IGNORED by the runtime walker — a wrong result, not a slow one. Reject.
    if (!noReplacer)
      err('JSON.stringify with a runtime replacer is not supported — the constant-foldable case works; otherwise filter/map the value before stringifying')
    // Scalar boolean: the working-rep is the 0/1 number carrier, so the runtime
    // tag-walker would emit "0"/"1". A boolean's JSON is the bare word
    // true/false — exactly bool. Guard on no replacer: a replacer function may
    // rewrite the top-level value, in which case fall to runtime.
    if (noReplacer && valTypeOf(x) === VAL.BOOL) return bool(x)
    inc('__stringify')
    // a value of unknown kind may be, or hold, a host object (__json_val's host arm)
    demandHostReceiver()
    // storedValue (not raw emit): MECHANISM A (research.md §Carrier invariant) —
    // `__json_val`'s runtime dispatcher already discriminates a genuine number
    // from a boxed TRUE_NAN/FALSE_NAN atom (it checks "not NaN" before any
    // pointer-type test), so an ALREADY-boxed bool renders correctly. A BOOL∪
    // NUMBER ambiguous merge (`cond ? 1 : false`) is the gap: valTypeOf
    // collapses it to NUMBER, so the static VAL.BOOL fast path above misses it,
    // and a raw `emit(x)` hands `__json_val` the collapsed 0.0/1.0 float — a
    // real (non-NaN) number, so it takes the Number arm and renders "0"/"1"
    // instead of "false"/"true". storedValue boxes the merge's BOOL arm to its
    // atom BEFORE emission, same chokepoint the array/object/Map ingresses
    // already use, so the runtime dispatcher sees what it expects. Same
    // reasoning for `space` (JSON.stringify's 3rd arg): an ambiguous merge
    // there must reach `__json_setgap` as its real atom too, since a boolean
    // gap value is spec-required to mean "no indentation" (Type(space) is
    // neither Number nor String), which `__json_setgap` only recognizes when
    // the value arrives as a genuine NaN-boxed atom (its own "not NaN" number
    // check runs first) — a raw collapsed 1.0 would wrongly enter its Number
    // arm and produce a single-space indent.
    const spaceIR = asI64(space == null ? undefExpr() : storedValue(space))
    return typed(['call', '$__stringify', asI64(storedValue(x)), spaceIR], 'f64')
  }

  // Returns folded IR, or `undefined` when any argument is non-constant.
  function foldStringify(x, replacer, space) {
    // No replacer / no space: try the bool-aware AST string fold first so a
    // literal boolean renders as true/false on the self-compile leg (see foldJsonStr).
    if (replacer == null && space == null) {
      const s = foldJsonStr(x)
      if (s !== NOT_LIT) return asF64(emit(['str', s]))
    }
    const val = literalValue(x)
    if (val === NOT_LIT) return undefined

    // The keys a list names, in its order, each once: its texts and its numbers, nothing else of it (25.5.2, step 4.b).
    let keys = null
    if (replacer != null) {
      const list = literalValue(replacer)
      if (!Array.isArray(list)) return undefined      // a function, a list only the run knows
      keys = [...new Set(list.filter(k => typeof k === 'string' || typeof k === 'number').map(String))]
      // (an object lists its array indices first, wherever the list has them)
      if (canonicalKeyOrder(keys).some((k, i) => k !== keys[i])) return undefined
    }

    let sp
    if (space != null) {
      sp = literalValue(space)
      if (sp === NOT_LIT) return undefined
    }

    // Array replacer = a per-level property whitelist (ES SerializeJSONObject
    // step: PropertyList). Applied by a hand-rolled pre-filter, NOT the host
    // stringify's replacer param — the kernel's stringify drops replacers, so
    // in-kernel folds would silently ignore the filter (host≠kernel).
    let picked = val
    if (keys !== null) {
      const pick = (v) => {
        if (Array.isArray(v)) return v.map(pick)
        if (v !== null && typeof v === 'object') {
          const o = {}
          for (const k of keys) if (Object.hasOwn(v, k)) o[k] = pick(v[k])
          return o
        }
        return v
      }
      picked = pick(val)
    }
    let result
    try { result = JSON.stringify(picked, null, sp) }
    catch { return undefined }
    return result === undefined ? undefExpr() : asF64(emit(['str', result]))
  }

  // Plan-time mirror of the JSON.parse emit dispatch below: resolve the same
  // const/shape sources and return `{keys, kinds}` for every object key-set
  // the parser could WRITE into a compile-time schema (const fold or shaped
  // parser). The generic runtime parser needs no entry — it mints sids from
  // $__schema_next, seeded past every layout the module names (stdlib-pull.js), so it
  // can never alias a censused sid. `kinds` are the SAMPLE's per-slot VAL
  // kinds — trustworthy because both emit paths are shape-guarded: the const
  // fold bakes exactly these values, and the shaped parser falls back to the
  // generic parser (disjoint sids) on ANY text/structure divergence, so an
  // object carrying the sid always matches the sample's kinds. A null kind
  // (sample `null` value) poisons just that slot. Consumed by plan's
  // collectSlotWriteHazards BEFORE any census consumer bakes a decision.
  const JSON_KIND = (v) => v == null ? null
    : typeof v === 'number' ? VAL.NUMBER
    : typeof v === 'string' ? VAL.STRING
    : typeof v === 'boolean' ? VAL.BOOL
    : Array.isArray(v) ? VAL.ARRAY
    : VAL.OBJECT
  ctx.schema.jsonParseKeysets = (x) => {
    if (x === undefined || (Array.isArray(x) && x[0] == null && typeof x[1] !== 'string')) return []
    const out = []
    const collect = (v) => {
      if (v == null || typeof v !== 'object') return
      if (Array.isArray(v)) { for (const e of v) collect(e); return }
      const keys = Object.keys(v)
      if (keys.length) out.push({ keys, kinds: keys.map(k => JSON_KIND(v[k])) })
      for (const k of keys) collect(v[k])
    }
    const src = parsedText(ctx, x)
    if (src != null) {
      try { collect(JSON.parse(src)); return out } catch { /* emitter falls through the same way */ }
    }
    ctx.schema.errorSid('RangeError')
    const shapeSrcs = jsonShapeStrings(x)
    if (shapeSrcs) {
      try {
        const parsed = shapeSrcs.map(s => JSON.parse(s))
        if (parsed.every(v => sameJsonShape(parsed[0], v))) collect(parsed[0])
      } catch { /* generic parser — disjoint runtime sids */ }
    }
    return out
  }

  ctx.core.emit['JSON.parse'] = (x) => {
    // An OBJECT argument needs ToString → ToPrimitive (try valueOf, then
    // toString) before parsing, same class as parseInt/encodeURIComponent's
    // own reject (module/number.js's rejectObjectArg, module/string.js's
    // uriEncodeBind — jz's stdlib coercion layer has no general dynamic
    // valueOf/toString dispatch). Without this check the argument falls
    // through to jsonConstString below, which can't render it as JSON source
    // text either, so it previously surfaced as a confusing runtime "Unexpected
    // token in JSON" — true but misleading (looks like a JSON syntax bug, not
    // an unsupported-argument one). Reject with the real reason instead.
    if (valTypeOf(x) === VAL.OBJECT)
      err('JSON.parse: an object argument (with valueOf/toString) is not supported — jz has no general ToPrimitive dynamic dispatch; call String() on it yourself before passing the result')
    // A non-string primitive literal argument is coerced via ToString, then
    // parsed: JSON.parse(0) → "0", JSON.parse(null) → "null", JSON.parse() →
    // "undefined" (which parses to a SyntaxError, the spec-correct outcome).
    // Literals reach the emitter as `[null, value]` nodes.
    if (x === undefined) x = ['str', 'undefined']
    else if (Array.isArray(x) && x[0] == null && typeof x[1] !== 'string')
      // === not ==: ToString(undefined) is 'undefined' (a SyntaxError when
      // parsed, per spec) — loose == folded it to 'null', which parses.
      x = ['str', x[1] === null ? 'null' : String(x[1])]
    const src = parsedText(ctx, x)
    if (src != null) {
      try { return emitJsonConstValue(JSON.parse(src)) }
      catch { /* fall through to runtime parser for invalid JSON so runtime behavior stays unchanged */ }
    }
    // The runtime parser (and any shape parser that falls back to it) raises a
    // SyntaxError via $__jz_err on malformed input, so the throw tag must exist.
    ctx.runtime.throws = true
    ctx.schema.errorSid('RangeError')
    const shapeSrcs = jsonShapeStrings(x)
    if (shapeSrcs) {
      try {
        const parsed = shapeSrcs.map(src => JSON.parse(src))
        if (!parsed.every(v => sameJsonShape(parsed[0], v))) throw new Error('mixed JSON shapes')
        const fn = emitJsonShapeParser(parsed[0])
        if (fn) { inc(fn); return typed(['call', `$${fn}`, asI64(emit(x))], 'f64') }
      } catch { /* fall through to generic runtime parser */ }
    }
    inc('__jp')
    const value = temp('jp_arg')
    const input = valTypeOf(x) === VAL.BOOL
      ? asI64(bool(x))
      : valTypeOf(x) === VAL.STRING
        ? ['i64.reinterpret_f64', ['local.get', `$${value}`]]
        : toStrI64(null, typed(['local.get', `$${value}`], 'f64'))
    // storedValue (not raw emit): same MECHANISM A gap as JSON.stringify above,
    // sibling ingress. The generic `toStrI64(null, …)` branch defers to
    // `__to_str`, whose runtime dispatch already renders TRUE_NAN/FALSE_NAN
    // atoms as "true"/"false" (matching ToString(true)) — but only when the
    // value it receives IS one of those atoms. A BOOL∪NUMBER ambiguous merge
    // (`cond ? true : 1`) falls into this exact generic branch (its static
    // VAL.BOOL fast path above misses it, same as stringify's), and a raw
    // `emit(x)` would hand `__to_str` the collapsed 0.0/1.0 float — a genuine
    // number, formatted numerically instead of as "true"/"false".
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${value}`, asF64(storedValue(x))],
      ['call', '$__jp', input]], 'f64')
  }
}
