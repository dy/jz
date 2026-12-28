/**
 * String module — literals, char access, and string methods.
 *
 * Type=4 (STRING) covers both encodings; aux bit LAYOUT.SSO_BIT discriminates:
 *   bit clear: heap-allocated, length in header [-4:len], offset → bytes.
 *   bit set:   inline ≤6 ASCII chars packed in the payload (no memory),
 *              length at payload bits 42-44.
 *
 * INVARIANT (load-bearing): every producer normalizes a ≤6-unit all-ASCII result
 * to SSO — literals, slices, concat, append, case, pad, repeat, number/JSON/URI
 * formatting, byte decode, host marshaling (interop.js). Consequence: two strings
 * where exactly one is SSO can never be content-equal, so `__str_eq` decides any
 * mixed compare by bits alone and `x === 'shortLit'` lowers to a bare i64.eq
 * (emit.js emitLooseEq). Breaking the invariant in ONE producer silently breaks
 * string equality — new string constructors MUST route short ASCII results
 * through SSO (see __sso_norm / the concat short-pack).
 *
 * Methods use type-qualified keys (.string:slice) for array-colliding names,
 * generic keys (.toUpperCase) for non-colliding ones.
 *
 * @module string
 */

import print from 'watr/print'
import { isUndefinedLiteral, T } from '../src/ast.js'
import { typed, wideBig, asF64, asI32Sat, asI64, asPtrOffset, toInt32, NULL_NAN, UNDEF_NAN, FALSE_NAN, TRUE_NAN, mkPtrIR, temp, tempI32, walk, toNumF64, toStrI64, fromI64, numberNanIR, ptrTypeEq } from '../src/ir.js'
import { emit, argIR, storedValue, positionArgs, withIgnoredArgs, bool, method, deps, general, wat, bind } from '../src/bridge.js'
import { valTypeOf, hasAmbiguousBoolMerge, censusMaybeUndefined } from '../src/kind.js'
import { intExprRange } from '../src/static.js'
import { VAL } from '../src/reps.js'
import { K, core, hasTag, isNullable, tagOf } from '../src/summary/kind.js'
import { ctx, inc, PTR, LAYOUT, declGlobal } from '../src/ctx.js'
import { dataAlign, dataPush, dataLen, dataRecord, strPoolPush } from '../src/static-data.js'
import { ssoBitI64Hex, sliceBitI64Hex, hcacheBitI64Hex, ptrNanHex, encodePtrHi, STR_INTERN_BIT, STR_HCACHE_BIT, STR_CAP_BIT, i64Hex } from '../layout.js'
import { errorCodeLiteral, ERR } from '../err-codes.js'
import { throwCodeName } from './core/error-object.js'
import { stringBytes, stringHash } from '../src/string-data.js'
import { registerUri } from './string/uri.js'
import { symbolFork } from './symbol.js'
import { convertsWat } from './number.js'
import { registerBase64 } from './string/base64.js'
import { registerEncoding } from './string/encoding.js'

const SSO_BIT_I64 = ssoBitI64Hex()
const SLICE_BIT_I64 = sliceBitI64Hex()
const INTERN_BIT_I64 = i64Hex(BigInt(STR_INTERN_BIT) << BigInt(LAYOUT.AUX_SHIFT))
const HCACHE_BIT_I64 = hcacheBitI64Hex()
// (SSO_BIT | SLICE_BIT) << AUX_SHIFT as i64 hex — BigInt-free (self-compile runs this)
const SSO_SLICE_I64 = '0x' + (LAYOUT.SSO_BIT | LAYOUT.SLICE_BIT).toString(16) + '00000000'

// === SSO codec — single source of truth for the inline-string bit layout ===
// ASCII chars packed at 7 bits each into the NaN-box payload: char i at payload bit
// i*7  (uniform `(ptr >> i*7) & 0x7f`), length at payload bits 42-44, SSO_BIT at bit 46
// (SLICE_BIT at 45 stays 0). 6 chars fit (6*7=42, + 3-bit len). ASCII-only — a byte
// ≥0x80 falls back to a heap string. The 7-bit-uniform layout makes equal short strings
// content-bit-equal (so `op === 'tag'` is a bare i64.eq) and never touches memory.
const MAX_SSO = LAYOUT.MAX_SSO
// The most units a heap string holds: its bytes (two a unit, past the length word) stay an
// i32 the allocator adds without wrapping.
const MAX_STR_UNITS = 0x3FFFFFF8
// A coded error (err-codes.js) thrown from a kernel's text by its shared thrower, which the
// kernel names among its dependencies.
const thrower = (code) => throwCodeName(ctx, code)
const throwWat = (code) => `(call $${thrower(code)}) (unreachable)`
const SSO_LEN_SHIFT = 10  // length occupies aux bits 10-12 (= payload bits 42-44)
const SSO_CHAR_MASK = '0x3ffffffffff'  // payload bits 0-41: the 6 × 7-bit char lanes
// JS: ASCII string → { aux, offset }, or null when ineligible (too long / non-ASCII).
// BigInt-free (i32 ops only) so the self-compiled compiler — which runs this to encode
// every string literal — stays on jz's numeric core. offset = payload bits 0-31, aux =
// bits 32-46; char i at bit i*7 (chars 0-3 fit the offset, char 4 straddles, char 5 → aux).
// Exported: collection.js's strHashLiteral reuses this to build the exact lo/hi pair
// __str_hash's SSO branch mixes — single source of truth for the packing (see its use).
export const ssoEncode = (str) => {
  if (str.length > MAX_SSO || !/^[\x00-\x7f]*$/.test(str)) return null
  let offset = 0, auxChars = 0
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i), bit = i * 7
    if (bit <= 24) offset |= c << bit                 // chars 0-3 (bits 0-27), wholly in offset
    else if (bit < 32) { offset |= (c & 0xF) << 28; auxChars |= c >> 4 }  // char 4: bits 28-34 straddle
    else auxChars |= c << (bit - 32)                  // char 5: bits 35-41 → aux bits 3-9
  }
  return { aux: LAYOUT.SSO_BIT | (str.length << SSO_LEN_SHIFT) | auxChars, offset: offset >>> 0 }
}
// aux for an SSO string whose chars all fit in the offset (len ≤ 4: 4*7=28 ≤ 32 bits).
export const ssoAux = (len) => LAYOUT.SSO_BIT | (len << SSO_LEN_SHIFT)
/** Whether a `.replace` replacement may carry `$` patterns: anything but a `$`-free string literal. */
export const replacementHasPatterns = (repl) => !(Array.isArray(repl) && repl[0] === 'str' && typeof repl[1] === 'string' && !repl[1].includes('$'))
/** `str.replace(search, repl)`, all three nodes: `call` emits it where `repl` is a function, `text` where it is none.
 *  One the kinds do not tell is held, after the other two, and tested when it runs. */
export const replaceWith = (str, search, repl, call, text) => {
  const k = repl === undefined ? K.NONE : ctx.summary?.at(ctx.func.current)?.kindOfExpr(repl)
  if (repl === undefined || !ctx.closure?.call || k != null && !hasTag(k, K.CLOSURE)) return text(str, search, repl ?? [, undefined])
  if (k != null && tagOf(core(k)) === K.CLOSURE && !isNullable(k)) return call(str, search, repl)
  const s = temp('rws'), q = Array.isArray(search) && search[0] === '//' ? null : temp('rwq'), r = temp('rwr')
  return typed(['block', ['result', 'f64'],
    ['local.set', `$${s}`, asF64(emit(str))],
    ...(q ? [['local.set', `$${q}`, storedValue(search ?? [, undefined])]] : []),
    ['local.set', `$${r}`, storedValue(repl)],
    ['if', ['result', 'f64'], ptrTypeEq(typed(['local.get', `$${r}`], 'f64'), PTR.CLOSURE),
      ['then', asF64(call(s, q ?? search, r))],
      ['else', asF64(text(s, q ?? search, r))]]], 'f64')
}
// WAT: char i (i32 expr) of SSO ptr (i64 expr) — 7-bit at payload bit i*7.
const ssoCharWat = (ptr, i) => `(i32.wrap_i64 (i64.and (i64.shr_u ${ptr} (i64.mul (i64.extend_i32_u ${i}) (i64.const 7))) (i64.const 0x7f)))`
// WAT: length (i32) of SSO ptr (i64 expr) — payload bits 42-44.
const ssoLenWat = (ptr) => `(i32.wrap_i64 (i64.and (i64.shr_u ${ptr} (i64.const 42)) (i64.const 7)))`
// WAT: length (i32) from an already-extracted aux (i32 expr).
const ssoLenFromAux = (aux) => `(i32.and (i32.shr_u ${aux} (i32.const ${SSO_LEN_SHIFT})) (i32.const 7))`

// WAT (no-locals expression): unit length of a heap STRING given its raw $-local
// names for the offset and the i64 ptr. A view (SLICE_BIT) carries its length in
// aux[12:0]; an own heap string reads the i32 header at off-4. Callers must have
// already excluded SSO. Used inline by the hot char/eq helpers so a slice never
// reads a bogus length out of a parent buffer's bytes.
const heapLenExpr = (ptrLocal, offLocal) => `(if (result i32)
  (i64.ne (i64.and (local.get ${ptrLocal}) (i64.const ${SLICE_BIT_I64})) (i64.const 0))
  (then (i32.and
    (i32.wrap_i64 (i64.shr_u (local.get ${ptrLocal}) (i64.const ${LAYOUT.AUX_SHIFT})))
    (i32.const ${LAYOUT.SLICE_LEN_MASK})))
  (else (if (result i32) (i32.ge_u (local.get ${offLocal}) (i32.const 4))
    (then (i32.load (i32.sub (local.get ${offLocal}) (i32.const 4))))
    (else (i32.const 0)))))`



// SSO-pack a ≤6-unit slice straight from the source units (both SSO and
// memory-backed parents) — no allocation, and equal short tokens become
// bit-equal (SSO content IS the bits). Bails to the caller's heap path on a
// non-ASCII unit (SSO is ASCII-only). Locals: $sb scratch unit, $sp packed.
const sliceSsoPackWat = () => `
    (if (i32.le_u (local.get $nlen) (i32.const ${MAX_SSO}))
      (then (block $heap8
        (local.set $srcOff (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK}))))
        (local.set $isSso (i32.wrap_i64 (i64.shr_u
          (i64.and (local.get $ptr) (i64.const ${SSO_BIT_I64}))
          (i64.const ${LAYOUT.AUX_SHIFT}))))
        (local.set $i (i32.const 0)) (local.set $sp64 (i64.const 0))
        (loop $pk7
          (if (i32.lt_u (local.get $i) (local.get $nlen))
            (then
              (local.set $sb (if (result i32) (local.get $isSso)
                (then ${ssoCharWat('(local.get $ptr)', '(i32.add (local.get $start) (local.get $i))')})
                (else (i32.load16_u (i32.add (i32.add (local.get $srcOff) (i32.shl (local.get $start) (i32.const 1))) (i32.shl (local.get $i) (i32.const 1)))))))
              (br_if $heap8 (i32.ge_u (local.get $sb) (i32.const 0x80)))
              (local.set $sp64 (i64.or (local.get $sp64)
                (i64.shl (i64.extend_i32_u (local.get $sb)) (i64.mul (i64.extend_i32_u (local.get $i)) (i64.const 7)))))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br $pk7))))
        (return (f64.reinterpret_i64 (i64.or (i64.or
          (i64.const ${ptrNanHex(PTR.STRING, LAYOUT.SSO_BIT)})
          (i64.shl (i64.extend_i32_u (local.get $nlen)) (i64.const 42)))
          (local.get $sp64)))))))`

// Probe the static intern index (buildInternTable, compile/index.js): a heap
// slice of at most 32 UTF-16 units whose content equals a static literal returns the CANONICAL
// static pointer, making every later comparison a bit-eq hit. Emitted only
// when the table exists ($__internBase declared — the stdlib body is a thunk
// evaluated at pullStdlib, after buildInternTable). FNV-1a must match
// __str_hash's heap branch. Both slice paths supply a heap $srcOff and code-unit $start.
// Locals: $ip src ptr, $h, $j, $slot, $cand, $k.
export const internProbeWat = () => ctx.scope.globals.has('__internBase') ? `
    (if (i32.le_u (local.get $nlen) (i32.const 32))
      (then
        (local.set $ip (i32.add (local.get $srcOff) (i32.shl (local.get $start) (i32.const 1))))
        (local.set $h (i32.const 0x811c9dc5))
        (local.set $j (i32.const 0))
        (block $hd (loop $hl
          (br_if $hd (i32.ge_u (local.get $j) (local.get $nlen)))
          (local.set $h (i32.mul
            (i32.xor (local.get $h) (i32.load16_u (i32.add (local.get $ip) (i32.shl (local.get $j) (i32.const 1)))))
            (i32.const 0x01000193)))
          (local.set $j (i32.add (local.get $j) (i32.const 1)))
          (br $hl)))
        (if (i32.le_u (local.get $h) (i32.const 1))
          (then (local.set $h (i32.add (local.get $h) (i32.const 2)))))
        (local.set $j (i32.and (local.get $h) (global.get $__internMask)))
        (block $missI (loop $plI
          (block $nextI
            (local.set $slot (i32.add (global.get $__internBase) (i32.shl (local.get $j) (i32.const 3))))
            (local.set $cand (i32.load (i32.add (local.get $slot) (i32.const 4))))
            (br_if $missI (i32.eqz (local.get $cand)))
            (br_if $nextI (i32.ne (i32.load (local.get $slot)) (local.get $h)))
            (br_if $nextI (i32.ne (i32.load (i32.sub (local.get $cand) (i32.const 4))) (local.get $nlen)))
            (local.set $k (i32.const 0))
            (block $vd (loop $vl
              (br_if $vd (i32.ge_u (local.get $k) (local.get $nlen)))
              (br_if $nextI (i32.ne
                (i32.load16_u (i32.add (local.get $ip) (i32.shl (local.get $k) (i32.const 1))))
                (i32.load16_u (i32.add (local.get $cand) (i32.shl (local.get $k) (i32.const 1))))))
              (local.set $k (i32.add (local.get $k) (i32.const 1)))
              (br $vl)))
            (return (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${STR_INTERN_BIT}) (local.get $cand))))
          (local.set $j (i32.and (i32.add (local.get $j) (i32.const 1)) (global.get $__internMask)))
          (br $plI)))))` : ''


export default (ctx) => {
  // the layouts of the Error classes the program makes, by the time the runtime is linked
  const errorSids = () => ctx.funcs.runtimeRoots.has('__jz_tp_str') ? [] : [...ctx.schema.errorSidEntries().keys()]
  // Size tier: the runtime walks link their plain bodies (see `__str_eq`).
  const lean = !!ctx.transform.optimize?.leanRuntime
  const ssoPack = lean ? ['__sso_pack'] : []
  // memory for an in-place extension's end: the helper runs only past the memory's end (the size tier asks always)
  const growTo = (v) => lean ? `(call $__memgrow (local.get ${v}))` : `(if (i32.gt_u (local.get ${v}) (global.get $__heap_end)) (then (call $__memgrow (local.get ${v}))))`
  deps({
    __str_concat: ['__to_str', '__str_length', '__alloc', '__memgrow', '__mkptr', '__str_copy', ...ssoPack],
    __str_concat_raw: ['__str_length', '__alloc', '__memgrow', '__mkptr', '__str_copy', ...ssoPack],
    __str_concat_fresh: ['__to_str', '__str_length', '__alloc', '__mkptr', '__str_copy', ...ssoPack],
    __str_concat_raw_fresh: ['__str_length', '__alloc', '__mkptr', '__str_copy', ...ssoPack],
    __sso_pack: ['__char_at'],
    __char_at: lean ? ['__str_length'] : [],
    __sso_fresh: ['__sso_pack'],
    __str_concat_raw_fresh_long: ['__str_length', '__alloc', '__mkptr', '__str_copy'],
    __sb_room: ['__alloc', '__memgrow', '__str_copy'],
    __sb_append: ['__str_length', '__str_copy', '__sb_room', ...ssoPack],
    __sb_append_at: ['__str_length', '__str_copy', '__sb_room', ...ssoPack],
    __sb_append_long: ['__str_length', '__str_copy', '__sb_room'],
    __sb_append_at_long: ['__str_length', '__str_copy', '__sb_room'],
    __sb_append_unit: ['__str_length', '__sb_room'],
    __sb_seal: [],
    __str_copy: [],
    __str_copy_over: [],
    // __str_slice/_view are function templates: resolveIncludes' scan realizes the factory
    // (v()) to find the helpers its body calls, and finds __clamp_idx in the hosted compiler
    // as in the native one. Listing it here repeats the scan.
    __str_slice: ['__str_length', '__alloc', '__clamp_idx', '__mkptr'],
    __str_slice_view: ['__str_length', '__mkptr', '__str_slice', '__clamp_idx'],
    __str_indexof: ['__str_length'],
    __str_lastindexof: ['__str_length'],
    __wrap1: ['__alloc_hdr', '__mkptr'],
    __str_substring: ['__str_slice'],
    __str_startswith: ['__str_length'],
    __str_endswith: ['__str_length'],
    __str_case: ['__str_length', '__alloc'],
    __str_trim: ['__str_slice', '__str_length', '__char_at', '__strws'],
    __str_trimStart: ['__str_slice', '__str_length', '__char_at', '__strws'],
    __str_trimEnd: ['__str_slice', '__str_length', '__char_at', '__strws'],
    __str_repeat: () => ['__str_length', '__str_copy', '__alloc', '__sso_norm', thrower(ERR.REPEAT_COUNT), thrower(ERR.STRING_LENGTH)],
    __str_replace: ['__str_indexof', '__str_slice', '__str_concat'],
    __str_replaceall: ['__str_indexof', '__str_slice', '__str_concat', '__str_length'],
    __str_subst: ['__str_length', '__char_at', '__str_slice', '__str_concat', '__str_eq', '__len', '__ptr_offset'],
    __str_replace_subst: ['__str_indexof', '__str_slice', '__str_concat', '__str_length', '__str_subst'],
    __str_replaceall_subst: ['__str_indexof', '__str_slice', '__str_concat', '__str_length', '__str_subst'],
    __str_split: ['__str_slice', '__str_length', '__char_at', '__alloc_hdr', '__dense_check'],
    __str_idx: ['__char_unit'],
    __sso_norm: lean ? ['__sso_fresh'] : [],
    __bytes_decode: ['__typed_data', '__byte_length', '__ptr_type', '__utf8_decode'],
    __str_eq: lean || !ctx.features.sso ? ['__char_at', '__str_length'] : ['__str_eq_tail'],
    __str_eq_tail: lean || !ctx.features.sso ? ['__char_at', '__str_length'] : ['__str_eq_cold'],
    __str_eq_cold: [],
    __str_cmp: ['__char_at', '__str_length'],
    __str_range_eq: ['__str_length'],
    __str_substring_eq: ['__str_length', '__str_range_eq'],
    __str_substr: ['__str_length', '__str_slice'],
    __str_substr_eq: ['__str_length', '__str_range_eq'],
    __str_slice_eq: ['__str_length', '__str_range_eq', '__clamp_idx'],  // body-calls __clamp_idx; declare it (self-compile auto-scan unreliable — test/self-compile-includes.js)
    __str_pad: () => ['__str_length', '__str_copy', '__alloc', thrower(ERR.STRING_LENGTH)],
    __str_join: () => ['__to_str', '__str_length', '__str_copy', '__len', '__alloc', '__mkptr', '__sso_norm', '__join_elem',
      ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx'],
    __join_elem: ['__is_nullish'],
    __str_encode: ['__str_length', '__alloc_hdr_n', '__utf8_encode', '__mkptr'],
    __encodeURIComponent: ['__to_str', '__str_length', '__char_at', '__alloc', '__mkptr', '__sso_norm'],
    __decodeURIComponent: ['__to_str', '__str_length', '__char_at', '__alloc', '__mkptr', '__uri_hex', '__sso_norm'],
    __encodeURI: ['__to_str', '__str_length', '__char_at', '__alloc', '__mkptr', '__sso_norm'],
    __decodeURI: ['__to_str', '__str_length', '__char_at', '__alloc', '__mkptr', '__uri_hex', '__sso_norm'],
    __uri_hex: [],
    // base64/hex codec family (Uint8Array.fromBase64/toBase64/…, atob/btoa)
    __b64_enc: ['__alloc', '__mkptr', '__sso_norm'],
    __b64_dec_raw: ['__str_length', '__char_at'],
    __btoa: ['__to_str', '__str_length', '__char_at', '__alloc', '__b64_enc'],
    __atob: ['__to_str', '__str_length', '__alloc', '__b64_dec_raw', '__mkptr', '__sso_norm'],
    __b64_from: ['__to_str', '__str_length', '__alloc', '__b64_dec_raw', '__mkptr'],
    __b64_set: ['__b64_dec_raw', '__u8_data', '__len'],
    __hex_enc: ['__alloc', '__mkptr', '__sso_norm'],
    __hex_dec_raw: ['__str_length', '__char_at', '__uri_hex'],
    __hex_from: ['__to_str', '__str_length', '__alloc', '__hex_dec_raw', '__mkptr'],
    __hex_set: ['__hex_dec_raw', '__u8_data', '__len'],
    __u8_data: ['__ptr_type', '__ptr_aux', '__typed_data'],
    __str_encode_into: ['__utf8_encode', '__byte_length', '__typed_data', '__ptr_type', '__ptr_aux'],
    __key_eq: ['__str_eq'],
    __to_key: ['__is_symbol', '__to_str'],
    __err_str: ['__to_str', '__str_length', '__str_concat_fresh'],
    __to_str: () => [...(errorSids().length ? ['__err_str'] : []), ...(ctx.schema.regexSids.size ? ['__is_regexp', '__regex_string'] : []), '__ftoa', '__static_str', '__str_join', '__mkptr',
      ...(ctx.module.required.has('date') && ctx.schema.dateSid != null ? ['__ptr_aux', '__date_to_string'] : []),
      ...(symbolsMade() ? ['__is_symbol', symbolToStringThrow()] : [])],
    __builtin_str: ['__ptr_type', '__static_str', '__str_join', '__mkptr'],
    __str_length: ['__ptr_type', '__ptr_aux', '__str_len'],
  })

  // String *runtime* construction (concat/slice/split/`String(n)`/shared-memory
  // pools) allocates and boxes pointers, so the module eagerly declares its core
  // heap deps — same as object.js / typedarray.js / array.js. Several such helpers
  // (`__str_slice`, `__str_split`, `__str_case`, …) call `$__mkptr`/`$__alloc` only
  // through nested template thunks (sliceSsoPackWat/internProbeWat); resolveIncludes'
  // auto-derivation realizes those thunks to recover the dep, but that re-realization
  // is not reliable under self-compile (the jz.wasm kernel re-runs the thunk late, with
  // intern/heap state the native run never reaches), so a runtime string op would
  // emit `call $__mkptr` with no definition. Declaring the deps explicitly here makes
  // inclusion independent of thunk re-realization. Reachability pruning still drops
  // both for a literals-only module (no `__mkptr`/`__alloc` call site → unreachable),
  // so a heap-free program stays heap-free — no allocator, no memory, no exports.
  inc('__mkptr', '__alloc')

  // === String literal: "abc" → SSO if ≤6 ASCII, else static data ===

  bind('str', (str) => {
    if (ctx.features.sso) {
      const sso = ssoEncode(str)
      if (sso) return mkPtrIR(PTR.STRING, sso.aux, sso.offset)
    }
    // Falls through to the static-data path below ONLY when ssoEncode returned null
    // (>6 units or non-ASCII) — so an interned static NEVER carries ≤6-ASCII content,
    // and its cached hash (below) stays unit-FNV without needing the SSO mix
    // (__str_hash's SSO branch, module/collection.js, never sees an interned pointer).
    const bytes = stringBytes(str)
    const len = str.length
    if (!ctx.memory.shared) {
      // Own memory: place in static data segment (no runtime allocation).
      // Under internStrings the layout is [hash u32][len u32][bytes] and the
      // pointer carries STR_INTERN_BIT: statics are CANONICAL (deduped), so
      // unequal canonicals are bit-unequal (__str_eq short-circuit) and
      // __str_hash loads the cached FNV at -8 instead of re-hashing. The len
      // header stays at -4 either way — no other reader changes.
      const interned = !!ctx.transform.optimize?.internStrings
      const hdr = interned ? 8 : 4
      const aux = interned ? STR_INTERN_BIT : 0
      const prior = ctx.runtime.dataDedup.get(str)
      if (prior !== undefined) return mkPtrIR(PTR.STRING, aux, prior + hdr)
      // Build the length/hash header and UTF-16LE payload in one byte record.
      dataAlign(4)
      const offset = dataLen()
      const chunk = new Uint8Array(hdr + bytes.length), view = new DataView(chunk.buffer)
      if (interned) {
        // unit-FNV + clamp — must equal __str_hash's output exactly (it hashes
        // UTF-16 units, then clamps ≤1 → +2 for the empty/tombstone sentinels).
        // Always the unit-FNV branch, never the SSO mix: this string is here
        // because ssoEncode rejected it (see the guard above).
        const h = stringHash(str)
        view.setUint32(0, h, true)
      }
      view.setUint32(hdr - 4, len, true)
      chunk.set(bytes, hdr)
      dataPush(chunk)
      dataRecord(offset, offset + chunk.length, true)
      ctx.runtime.dataDedup.set(str, offset)
      return mkPtrIR(PTR.STRING, aux, offset + hdr)
    }
    // Shared memory: pack all string literals into one passive data segment with 4-byte
    // length prefixes. At __start, alloc the whole pool once and memory.init it in a single
    // call. Each use site resolves to `strBase + compile-time-offset` — O(1) IR nodes per
    // use, independent of string length AND reused across uses.
    if (!ctx.runtime.strPoolInit) {
      ctx.runtime.strPoolInit = true
      declGlobal('__strBase', 'i32')
    }
    let off = ctx.runtime.strPoolDedup.get(str)
    if (off === undefined) {
      const record = new Uint8Array(4 + bytes.length)
      new DataView(record.buffer).setUint32(0, len, true)
      record.set(bytes, 4)
      off = strPoolPush(record) + 4
      ctx.runtime.strPoolDedup.set(str, off)
    }
    return mkPtrIR(PTR.STRING, 0, ['i32.add', ['global.get', '$__strBase'], ['i32.const', off]])
  })

  // === WAT: char extraction ===

  // SSO/STRING ptrs never have forwarding pointers (only ARRAY does), so we extract
  // the raw offset directly instead of paying the __ptr_offset function-call overhead.
  wat('__sso_char', `(func $__sso_char (param $ptr i64) (param $i i32) (result i32)
    ${ssoCharWat('(local.get $ptr)', '(local.get $i)')})`)

  wat('__str_char', `(func $__str_char (param $ptr i64) (param $i i32) (result i32)
    (i32.load16_u (i32.add (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK}))) (i32.shl (local.get $i) (i32.const 1)))))`)

  // Hot (~37M calls in watr self-compile, ~40k/scan in tokenizer bench). Caller
  // guarantees $ptr is a STRING; SSO bit picks inline-byte-extract vs heap memory
  // load. Returns 0 for OOB — internal tokenizer callers (number/json/regex
  // parsers) rely on this sentinel to terminate `while (c > 32)`-shape loops
  // past end-of-string. The SSO bounds check is essential: i32.shr_u wraps shift
  // count mod 32, so without it `'a'.charCodeAt(4)` would return 'a' again
  // (shift 32→0).
  //
  // Body written as a single nested-if expression with NO locals so watr's
  // inliner picks it up (gate: no-locals + ≤4 params + body.length===1). After
  // inlining into a hot loop, V8's LICM hoists the SSO-bit test, offset
  // extraction and heap-length load out — the per-iteration cost collapses to a
  // load+bounds-check, beating call-site overhead. Repeated `i32.wrap_i64 +
  // i64.and OFFSET_MASK` subexpressions rely on CSE in the consumer; both
  // V8/TurboFan and watr's own propagate pass handle this.
  // (the size tier takes the length's one reading of a string)
  if (lean) wat('__char_at', `(func $__char_at (param $ptr i64) (param $i i32) (result i32)
    (if (result i32) (i32.ge_u (local.get $i) (call $__str_length (local.get $ptr)))
      (then (i32.const 0))
      (else (if (result i32) (i64.ne (i64.and (local.get $ptr) (i64.const ${SSO_BIT_I64})) (i64.const 0))
        (then ${ssoCharWat('(local.get $ptr)', '(local.get $i)')})
        (else (i32.load16_u (i32.add (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK}))) (i32.shl (local.get $i) (i32.const 1)))))))))`)
  else wat('__char_at', `(func $__char_at (param $ptr i64) (param $i i32) (result i32)
    (if (result i32)
      (i64.ne (i64.and (local.get $ptr) (i64.const ${SSO_BIT_I64})) (i64.const 0))
      (then
        (if (result i32)
          (i32.ge_u (local.get $i) ${ssoLenWat('(local.get $ptr)')})
          (then (i32.const 0))
          (else ${ssoCharWat('(local.get $ptr)', '(local.get $i)')})))
      (else
        (if (result i32)
          (i32.ge_u (local.get $i)
            ;; non-SSO length: view → aux[12:0]; own heap string → header at off-4
            ;; (off<4 sentinel guards the literal-data-segment edge). Both arms
            ;; are loop-invariant — V8 LICM hoists the whole select.
            (if (result i32)
              (i64.ne (i64.and (local.get $ptr) (i64.const ${SLICE_BIT_I64})) (i64.const 0))
              (then (i32.and
                (i32.wrap_i64 (i64.shr_u (local.get $ptr) (i64.const ${LAYOUT.AUX_SHIFT})))
                (i32.const ${LAYOUT.SLICE_LEN_MASK})))
              (else
                (if (result i32)
                  (i32.lt_u
                    (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK})))
                    (i32.const 4))
                  (then (i32.const 0))
                  (else (i32.load
                    (i32.sub
                      (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK})))
                      (i32.const 4))))))))
          (then (i32.const 0))
          (else
            (i32.load16_u (i32.add (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK}))) (i32.shl (local.get $i) (i32.const 1))))))))))`)

  wat('__str_idx', `(func $__str_idx (param $ptr i64) (param $i i32) (result f64)
    (local $t i32) (local $off i32) (local $len i32) (local $isSso i32)
    (local.set $t (i32.wrap_i64 (i64.and (i64.shr_u (local.get $ptr) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (local.set $off (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $isSso (i32.and
      (i32.wrap_i64 (i64.shr_u (local.get $ptr) (i64.const ${LAYOUT.AUX_SHIFT})))
      (i32.const ${LAYOUT.SSO_BIT})))
    (local.set $len
      (if (result i32) (local.get $isSso)
        (then ${ssoLenWat('(local.get $ptr)')})
        (else
          (if (result i32)
            (i64.ne (i64.and (local.get $ptr) (i64.const ${SLICE_BIT_I64})) (i64.const 0))
            (then (i32.and
              (i32.wrap_i64 (i64.shr_u (local.get $ptr) (i64.const ${LAYOUT.AUX_SHIFT})))
              (i32.const ${LAYOUT.SLICE_LEN_MASK})))
            (else
              (if (result i32) (i32.and (i32.eq (local.get $t) (i32.const ${PTR.STRING})) (i32.ge_u (local.get $off) (i32.const 4)))
                (then (i32.load (i32.sub (local.get $off) (i32.const 4))))
                (else (i32.const 0))))))))
    (if (result f64)
      (i32.or (i32.lt_s (local.get $i) (i32.const 0)) (i32.ge_u (local.get $i) (local.get $len)))
      (then (f64.const nan:${UNDEF_NAN}))
      (else
        (if (result f64) (local.get $isSso)
          ;; SSO source: chars are ASCII (<0x80) → inline 1-char SSO (hot path, no branch).
          (then (f64.reinterpret_i64
            (i64.or
              (i64.const ${ptrNanHex(PTR.STRING, ssoAux(1))})
              (i64.extend_i32_u ${ssoCharWat('(local.get $ptr)', '(local.get $i)')}))))
          ;; Heap source: the byte may be ≥0x80 (non-ASCII), which can't be a 7-bit SSO,
          ;; so __char_unit routes those to a heap one-unit string.
          (else (call $__char_unit (i32.load16_u (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1))))))))))`)

  // The loop-free prelude decides identity, SSO and unequal lengths once.
  // The cold loop receives two heap offsets and their equal UTF-16 length.
  // Size mode and the heap-only configuration retain the shared char accessors.
  // With SSO the head answers what most key compares are, the same string or a
  // short one (bit-different SSO is content-different), small enough for the
  // engine to inline; `__str_eq_tail` is the whole compare.
  const strEqBody = (name) => lean || !ctx.features.sso ? `(func $${name} (param $a i64) (param $b i64) (result i32)
    (local $len i32) (local $i i32)
    (if (i64.eq (local.get $a) (local.get $b))
      (then (return (i32.const 1))))
    ${ctx.features.sso ? `
    ;; ANY SSO operand ⇒ bit-ne decided content-ne (the ≤${MAX_SSO}-ASCII invariant)
    (if (i64.ne (i64.and (i64.or (local.get $a) (local.get $b)) (i64.const ${SSO_BIT_I64})) (i64.const 0))
      (then (return (i32.const 0))))` : `
    ;; both SSO ⇒ bit-ne already decided content-ne
    (if (i64.ne (i64.and (i64.and (local.get $a) (local.get $b)) (i64.const ${SSO_BIT_I64})) (i64.const 0))
      (then (return (i32.const 0))))`}
    (local.set $len (call $__str_length (local.get $a)))
    (if (i32.ne (local.get $len) (call $__str_length (local.get $b)))
      (then (return (i32.const 0))))
    (block $d (loop $l
      (br_if $d (i32.ge_s (local.get $i) (local.get $len)))
      (if (i32.ne (call $__char_at (local.get $a) (local.get $i))
                  (call $__char_at (local.get $b) (local.get $i)))
        (then (return (i32.const 0))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (i32.const 1))` : `(func $${name} (param $a i64) (param $b i64) (result i32)
    (local $axA i32) (local $axB i32) (local $offA i32) (local $offB i32) (local $len i32)
    (if (i64.eq (local.get $a) (local.get $b))
      (then (return (i32.const 1))))
    (local.set $axA (i32.wrap_i64 (i64.shr_u (local.get $a) (i64.const ${LAYOUT.AUX_SHIFT}))))
    (local.set $axB (i32.wrap_i64 (i64.shr_u (local.get $b) (i64.const ${LAYOUT.AUX_SHIFT}))))
    ;; Short ASCII is always SSO; bit-different SSO cannot equal a heap string.
    ;; The durable dictionary tombstone also carries SSO_BIT and exits here.
    (if (i32.or
          (i32.and (local.get $axA) (i32.const ${LAYOUT.SSO_BIT}))
          (i32.and (local.get $axB) (i32.const ${LAYOUT.SSO_BIT})))
      (then (return (i32.const 0))))
    ;; both CANONICAL interned heap strings ⇒ bit-ne ⇒ content-ne
    (if (i32.and
          (i32.eq (i32.and (local.get $axA) (i32.const ${LAYOUT.SSO_BIT | LAYOUT.SLICE_BIT | 0x1})) (i32.const 0x1))
          (i32.eq (i32.and (local.get $axB) (i32.const ${LAYOUT.SSO_BIT | LAYOUT.SLICE_BIT | 0x1})) (i32.const 0x1)))
      (then (return (i32.const 0))))
    (local.set $offA (i32.wrap_i64 (local.get $a)))
    (local.set $offB (i32.wrap_i64 (local.get $b)))
    (if (i32.or (i32.lt_u (local.get $offA) (i32.const 4)) (i32.lt_u (local.get $offB) (i32.const 4)))
      (then (return (i32.const 0))))
    (if (i32.eqz (i32.and (i32.or (local.get $axA) (local.get $axB)) (i32.const ${LAYOUT.SLICE_BIT})))
      (then
        (local.set $len (i32.load (i32.sub (local.get $offA) (i32.const 4))))
        (if (i32.ne (local.get $len) (i32.load (i32.sub (local.get $offB) (i32.const 4))))
          (then (return (i32.const 0)))))
      (else
        (local.set $len ${heapLenExpr('$a', '$offA')})
        (if (i32.ne (local.get $len) ${heapLenExpr('$b', '$offB')})
          (then (return (i32.const 0))))))
    (call $__str_eq_cold (local.get $offA) (local.get $offB) (local.get $len)))`
  // The head answers the compares a compiler's or a parser's tokens make most,
  // in reach of the engine's inlining: one string, a short one (SSO), and two
  // canonical ones (interned statics and the slices the intern index resolved
  // to them, layout.js STR_INTERN_BIT: unequal bits, unequal content).
  wat('__str_eq', () => lean || !ctx.features.sso ? strEqBody('__str_eq') : `(func $__str_eq (param $a i64) (param $b i64) (result i32)
    (if (i64.eq (local.get $a) (local.get $b))
      (then (return (i32.const 1))))
    (if (i64.ne (i64.and (i64.or (local.get $a) (local.get $b)) (i64.const ${SSO_BIT_I64})) (i64.const 0))
      (then (return (i32.const 0))))
    (if (i64.eq (i64.or (i64.and (i64.and (local.get $a) (local.get $b)) (i64.const ${INTERN_BIT_I64}))
          (i64.and (i64.or (local.get $a) (local.get $b)) (i64.const ${SLICE_BIT_I64}))) (i64.const ${INTERN_BIT_I64}))
      (then (return (i32.const 0))))
    (call $__str_eq_tail (local.get $a) (local.get $b)))`)
  wat('__str_eq_tail', () => strEqBody('__str_eq_tail'))

  wat('__str_eq_cold', `(func $__str_eq_cold (param $offA i32) (param $offB i32) (param $len i32) (result i32)
    (local $lenB i32) (local $i i32)
    ;; Four UTF-16 units per load, then the tail; no read crosses the view.
    (local.set $len (i32.shl (local.get $len) (i32.const 1)))
    (local.set $lenB (i32.and (local.get $len) (i32.const -8)))
    (block $d4 (loop $l4
      (br_if $d4 (i32.ge_s (local.get $i) (local.get $lenB)))
      (if (i64.ne
            (i64.load (i32.add (local.get $offA) (local.get $i)))
            (i64.load (i32.add (local.get $offB) (local.get $i))))
        (then (return (i32.const 0))))
      (local.set $i (i32.add (local.get $i) (i32.const 8)))
      (br $l4)))
    (block $dh (loop $lh
      (br_if $dh (i32.ge_s (local.get $i) (local.get $len)))
      (if (i32.ne
            (i32.load16_u (i32.add (local.get $offA) (local.get $i)))
            (i32.load16_u (i32.add (local.get $offB) (local.get $i))))
        (then (return (i32.const 0))))
      (local.set $i (i32.add (local.get $i) (i32.const 2)))
      (br $lh)))
    (i32.const 1))`)

  // Unsigned UTF-16 unit comparison, matching JavaScript's relational order.
  wat('__str_cmp', `(func $__str_cmp (param $a i64) (param $b i64) (result i32)
    (local $lenA i32) (local $lenB i32) (local $minLen i32) (local $i i32)
    (local $ca i32) (local $cb i32)
    ;; Bit-equal pointers (including same SSO inline form) ⇒ identical strings.
    (if (i64.eq (local.get $a) (local.get $b))
      (then (return (i32.const 0))))
    (local.set $lenA (call $__str_length (local.get $a)))
    (local.set $lenB (call $__str_length (local.get $b)))
    (local.set $minLen (select (local.get $lenA) (local.get $lenB)
      (i32.lt_s (local.get $lenA) (local.get $lenB))))
    (block $done (loop $next
      (br_if $done (i32.ge_s (local.get $i) (local.get $minLen)))
      (local.set $ca (call $__char_at (local.get $a) (local.get $i)))
      (local.set $cb (call $__char_at (local.get $b) (local.get $i)))
      (if (i32.lt_u (local.get $ca) (local.get $cb)) (then (return (i32.const -1))))
      (if (i32.gt_u (local.get $ca) (local.get $cb)) (then (return (i32.const 1))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $next)))
    ;; Common prefix matches — shorter string sorts first.
    (if (i32.lt_s (local.get $lenA) (local.get $lenB)) (then (return (i32.const -1))))
    (if (i32.gt_s (local.get $lenA) (local.get $lenB)) (then (return (i32.const 1))))
    (i32.const 0))`)

  // === WAT: unified code-unit length (SSO → aux low bits, heap → header) ===

  wat('__str_length', `(func $__str_length (param $ptr i64) (result i32)
    (local $t i32) (local $off i32) (local $aux i32)
    (local.set $t (i32.wrap_i64 (i64.and (i64.shr_u (local.get $ptr) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (if (result i32) (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
      (then
        (local.set $aux (i32.and
          (i32.wrap_i64 (i64.shr_u (local.get $ptr) (i64.const ${LAYOUT.AUX_SHIFT})))
          (i32.const ${LAYOUT.AUX_MASK})))
        (if (result i32) (i32.and (local.get $aux) (i32.const ${LAYOUT.SSO_BIT}))
          (then ${ssoLenFromAux('(local.get $aux)')})
          (else
            (if (result i32) (i32.and (local.get $aux) (i32.const ${LAYOUT.SLICE_BIT}))
              ;; view: length lives in aux[12:0], not a header.
              (then (i32.and (local.get $aux) (i32.const ${LAYOUT.SLICE_LEN_MASK})))
              (else
                (local.set $off (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK}))))
                (if (result i32) (i32.ge_u (local.get $off) (i32.const 4))
                  (then (i32.load (i32.sub (local.get $off) (i32.const 4))))
                  (else (i32.const 0))))))))
      (else (i32.const 0))))`)

  // === WAT: string methods ===

  // Short ASCII results return directly from the packing path. Every remaining
  // source is memory-backed: probe the intern table, then copy UTF-16 units.
  wat('__str_slice', () => `(func $__str_slice (param $ptr i64) (param $start i32) (param $end i32) (result f64)
    (local $len i32) (local $nlen i32) (local $off i32) (local $i i32)
    (local $srcOff i32) (local $isSso i32) (local $sb i32) (local $sp64 i64)
    (local $ip i32) (local $h i32) (local $j i32) (local $slot i32) (local $cand i32) (local $k i32)
    (local.set $len (call $__str_length (local.get $ptr)))
    (local.set $start (call $__clamp_idx (local.get $start) (local.get $len)))
    (local.set $end (call $__clamp_idx (local.get $end) (local.get $len)))
    (if (i32.ge_s (local.get $start) (local.get $end))
      (then (return (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${LAYOUT.SSO_BIT}) (i32.const 0)))))
    (local.set $nlen (i32.sub (local.get $end) (local.get $start)))
    ${sliceSsoPackWat()}
    (local.set $srcOff (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK}))))
    ${internProbeWat()}
    (local.set $off (call $__alloc (i32.add (i32.const 8) (i32.shl (local.get $nlen) (i32.const 1)))))
    (i32.store (local.get $off) (i32.const 0))
    (i32.store offset=4 (local.get $off) (local.get $nlen))
    (local.set $off (i32.add (local.get $off) (i32.const 8)))
    (memory.copy (local.get $off) (i32.add (local.get $srcOff) (i32.shl (local.get $start) (i32.const 1))) (i32.shl (local.get $nlen) (i32.const 1)))
    (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${STR_HCACHE_BIT}) (local.get $off)))`)

  // No-copy slice: returns a VIEW into the receiver's buffer instead of copying
  // bytes. Only emitted when escape analysis proves the result never outlives the
  // parent (a non-escaping local). A view is a heap STRING with SLICE_BIT set and
  // its length in aux[12:0]; the offset points straight into the parent's bytes,
  // so it stays valid as long as the parent does. Falls back to a real copy
  // (__str_slice) when the parent is SSO (no buffer to point into) or the result
  // is longer than SLICE_LEN_MASK (aux can't hold the length). Clamping mirrors
  // __str_slice; the fallback re-clamps idempotently.
  wat('__str_slice_view', () => `(func $__str_slice_view (param $ptr i64) (param $start i32) (param $end i32) (result f64)
    (local $len i32) (local $nlen i32) (local $srcOff i32) (local $tag i32)
    (local $ip i32) (local $h i32) (local $j i32) (local $slot i32) (local $cand i32) (local $k i32)
    (local.set $len (call $__str_length (local.get $ptr)))
    (local.set $start (call $__clamp_idx (local.get $start) (local.get $len)))
    (local.set $end (call $__clamp_idx (local.get $end) (local.get $len)))
    (if (i32.ge_s (local.get $start) (local.get $end))
      (then (return (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${LAYOUT.SSO_BIT}) (i32.const 0)))))
    (local.set $nlen (i32.sub (local.get $end) (local.get $start)))
    (local.set $tag (i32.wrap_i64 (i64.and (i64.shr_u (local.get $ptr) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    ;; View-eligible: STRING parent, not SSO, length fits aux[12:0]. ≤${MAX_SSO}-byte
    ;; results route to __str_slice's SSO pack instead (bit-equal short tokens —
    ;; a short VIEW would break the ≤${MAX_SSO}-ASCII⇒SSO invariant).
    (if (i32.and
          (i32.and
            (i32.and
              (i32.eq (local.get $tag) (i32.const ${PTR.STRING}))
              (i32.gt_u (local.get $nlen) (i32.const ${MAX_SSO})))
            (i64.eqz (i64.and (local.get $ptr) (i64.const ${SSO_BIT_I64}))))
          (i32.le_u (local.get $nlen) (i32.const ${LAYOUT.SLICE_LEN_MASK})))
      (then
        (local.set $srcOff (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK}))))
        ${internProbeWat()}
        (return (call $__mkptr
          (i32.const ${PTR.STRING})
          (i32.or (i32.const ${LAYOUT.SLICE_BIT}) (local.get $nlen))
          (i32.add (local.get $srcOff) (i32.shl (local.get $start) (i32.const 1)))))))
    ;; Fallback: copy (SSO parent, or slice too long for the aux length field).
    (call $__str_slice (local.get $ptr) (local.get $start) (local.get $end)))`)

  wat('__str_substring', `(func $__str_substring (param $ptr i64) (param $start i32) (param $end i32) (result f64)
    (local $len i32) (local $tmp i32)
    (local.set $len (call $__str_length (local.get $ptr)))
    (if (i32.lt_s (local.get $start) (i32.const 0))
      (then (local.set $start (i32.const 0))))
    (if (i32.lt_s (local.get $end) (i32.const 0))
      (then (local.set $end (i32.const 0))))
    (if (i32.gt_s (local.get $start) (local.get $len))
      (then (local.set $start (local.get $len))))
    (if (i32.gt_s (local.get $end) (local.get $len))
      (then (local.set $end (local.get $len))))
    (if (i32.gt_s (local.get $start) (local.get $end))
      (then
        (local.set $tmp (local.get $start))
        (local.set $start (local.get $end))
        (local.set $end (local.get $tmp))))
    (call $__str_slice (local.get $ptr) (local.get $start) (local.get $end)))`)

  // .substr(start, length) (Annex B B.2.2.1): a negative start counts from the
  // end, a negative length is empty, the end saturates at the length.
  const substrRange = `
    (local.set $len (call $__str_length (local.get $ptr)))
    (if (i32.lt_s (local.get $start) (i32.const 0))
      (then (local.set $start (i32.add (local.get $len) (local.get $start)))
        (if (i32.lt_s (local.get $start) (i32.const 0)) (then (local.set $start (i32.const 0))))))
    (if (i32.gt_s (local.get $start) (local.get $len)) (then (local.set $start (local.get $len))))
    (if (i32.lt_s (local.get $n) (i32.const 0)) (then (local.set $n (i32.const 0))))
    (local.set $end (select (local.get $len) (i32.add (local.get $start) (local.get $n))
      (i32.gt_s (local.get $n) (i32.sub (local.get $len) (local.get $start)))))`
  wat('__str_substr', `(func $__str_substr (param $ptr i64) (param $start i32) (param $n i32) (result f64)
    (local $len i32) (local $end i32)${substrRange}
    (call $__str_slice (local.get $ptr) (local.get $start) (local.get $end)))`)

  // === WAT: fused substring-equality ===
  //
  // `<str>.{substr,substring,slice}(...) === <other>` consumed only by the
  // equality materialises a transient substring (an __alloc + byte copy) just
  // to feed __eq. emit.js's emitSubstringEqCmp peepholes that pair to these
  // helpers, which clamp the range exactly like __str_substring / __str_slice
  // then byte-compare it against `other` in place — zero allocation. Motivating
  // hot path: the parser keyword scan, `cur.substr(i,l) === keyword`.
  //
  // __str_range_eq assumes the receiver is a STRING (every substring method
  // returns one) and type-checks only `other`, mirroring __eq's STRING-vs-?
  // arm: a genuine number never equals a string, and a NaN-boxed non-STRING
  // never does either (jz `==` is strict).
  wat('__str_range_eq', `(func $__str_range_eq (param $ptr i64) (param $start i32) (param $end i32) (param $other i64) (result i32)
    (local $n i32) (local $i i32) (local $fb f64) (local $ps i32) (local $os i32) (local $pa i32) (local $oa i32)
    ;; A genuine number reinterprets to a non-NaN f64 (equals itself) — never a string.
    (local.set $fb (f64.reinterpret_i64 (local.get $other)))
    (if (f64.eq (local.get $fb) (local.get $fb))
      (then (return (i32.const 0))))
    ;; NaN-boxed but not STRING-tagged ⇒ not a string ⇒ not equal.
    (if (i32.ne
          (i32.wrap_i64 (i64.and (i64.shr_u (local.get $other) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK})))
          (i32.const ${PTR.STRING}))
      (then (return (i32.const 0))))
    (local.set $n (i32.sub (local.get $end) (local.get $start)))
    (if (i32.lt_s (local.get $n) (i32.const 0))
      (then (local.set $n (i32.const 0))))
    (if (i32.ne (local.get $n) (call $__str_length (local.get $other)))
      (then (return (i32.const 0))))
    ;; Each side decoded once: an inline string's units are its payload's
    ;; 7-bit lanes, any other string's (a slice's too) are at its offset.
    (local.set $ps (i64.ne (i64.and (local.get $ptr) (i64.const ${SSO_BIT_I64})) (i64.const 0)))
    (local.set $os (i64.ne (i64.and (local.get $other) (i64.const ${SSO_BIT_I64})) (i64.const 0)))
    (local.set $pa (i32.add (i32.wrap_i64 (local.get $ptr)) (i32.shl (local.get $start) (i32.const 1))))
    (local.set $oa (i32.wrap_i64 (local.get $other)))
    (block $done (loop $next
      (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
      (if (i32.ne
            (if (result i32) (local.get $ps)
              (then ${ssoCharWat('(local.get $ptr)', '(i32.add (local.get $start) (local.get $i))')})
              (else (i32.load16_u (i32.add (local.get $pa) (i32.shl (local.get $i) (i32.const 1))))))
            (if (result i32) (local.get $os)
              (then ${ssoCharWat('(local.get $other)', '(local.get $i)')})
              (else (i32.load16_u (i32.add (local.get $oa) (i32.shl (local.get $i) (i32.const 1)))))))
        (then (return (i32.const 0))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $next)))
    (i32.const 1))`)

  // Clamp mirrors __str_substring (negatives floor to 0, swap when start>end).
  wat('__str_substring_eq', `(func $__str_substring_eq (param $ptr i64) (param $start i32) (param $end i32) (param $other i64) (result i32)
    (local $len i32) (local $tmp i32)
    (local.set $len (call $__str_length (local.get $ptr)))
    (if (i32.lt_s (local.get $start) (i32.const 0))
      (then (local.set $start (i32.const 0))))
    (if (i32.lt_s (local.get $end) (i32.const 0))
      (then (local.set $end (i32.const 0))))
    (if (i32.gt_s (local.get $start) (local.get $len))
      (then (local.set $start (local.get $len))))
    (if (i32.gt_s (local.get $end) (local.get $len))
      (then (local.set $end (local.get $len))))
    (if (i32.gt_s (local.get $start) (local.get $end))
      (then
        (local.set $tmp (local.get $start))
        (local.set $start (local.get $end))
        (local.set $end (local.get $tmp))))
    (call $__str_range_eq (local.get $ptr) (local.get $start) (local.get $end) (local.get $other)))`)

  wat('__str_substr_eq', `(func $__str_substr_eq (param $ptr i64) (param $start i32) (param $n i32) (param $other i64) (result i32)
    (local $len i32) (local $end i32)${substrRange}
    (call $__str_range_eq (local.get $ptr) (local.get $start) (local.get $end) (local.get $other)))`)

  // Clamp mirrors __str_slice (negatives count from the end; __str_range_eq
  // floors a negative span to an empty match).
  wat('__str_slice_eq', `(func $__str_slice_eq (param $ptr i64) (param $start i32) (param $end i32) (param $other i64) (result i32)
    (local $len i32)
    (local.set $len (call $__str_length (local.get $ptr)))
    (local.set $start (call $__clamp_idx (local.get $start) (local.get $len)))
    (local.set $end (call $__clamp_idx (local.get $end) (local.get $len)))
    (call $__str_range_eq (local.get $ptr) (local.get $start) (local.get $end) (local.get $other)))`)

  // Hoist SSO/heap dispatch for hay and ndl out of the inner byte loop. Inner
  // loop becomes (load16_u OR sso unit-extract) per side — no per-byte calls.
  // Needle byte j, SSO-aware (packed-bits extract vs heap load) — lets the SIMD
  // haystack scan serve SSO needles too (the common short "," / "://" needle),
  // not just heap×heap. `$nsso` is loop-invariant so the branch predicts away.
  const nByte = (j) => `(if (result i32) (local.get $nsso)
    (then ${ssoCharWat('(local.get $ndl)', j)})
    (else (i32.load16_u (i32.add (local.get $noff) (i32.shl ${j} (i32.const 1))))))`
  // A build without SIMD (`simd: false`) scans the heap haystack with the scalar tail alone.
  const simd = !ctx.transform.noSimd
  wat('__str_indexof', `(func $__str_indexof (param $hay i64) (param $ndl i64) (param $from i32) (result i32)
    (local $hlen i32) (local $nlen i32) (local $i i32) (local $j i32) (local $match i32)
    (local $hoff i32) (local $noff i32)
    (local $hsso i32) (local $nsso i32) (local $hb i32) (local $nb i32) (local $k i32)
    ${simd ? '(local $splat v128) (local $mask i32) ' : ''}(local $scanEnd i32)
    ;; The search value is ToString'd at the call site (searchArg) per 21.1.3.9 step 4 —
    ;; a known-string needle passes raw, so this helper carries no float-pulling __to_str.
    (local.set $hlen (call $__str_length (local.get $hay)))
    (local.set $nlen (call $__str_length (local.get $ndl)))
    ;; Empty needle matches at clamp(from, 0, hlen) — per 21.1.3.9 step 6 (Min(Max(pos,0),len)).
    (if (i32.eqz (local.get $nlen))
      (then (return (select
        (select (local.get $from) (local.get $hlen) (i32.lt_s (local.get $from) (local.get $hlen)))
        (i32.const 0)
        (i32.ge_s (local.get $from) (i32.const 0))))))
    (if (i32.gt_s (local.get $nlen) (local.get $hlen)) (then (return (i32.const -1))))
    (local.set $hoff (i32.wrap_i64 (i64.and (local.get $hay) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $noff (i32.wrap_i64 (i64.and (local.get $ndl) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $hsso (i32.and
      (i32.wrap_i64 (i64.shr_u (local.get $hay) (i64.const ${LAYOUT.AUX_SHIFT})))
      (i32.const ${LAYOUT.SSO_BIT})))
    (local.set $nsso (i32.and
      (i32.wrap_i64 (i64.shr_u (local.get $ndl) (i64.const ${LAYOUT.AUX_SHIFT})))
      (i32.const ${LAYOUT.SSO_BIT})))
    (local.set $i (if (result i32) (i32.gt_s (local.get $from) (i32.const 0)) (then (local.get $from)) (else (i32.const 0))))
    ;; Single-byte needle (the common s.indexOf('/') / s.includes(' ')): scan for one byte without
    ;; the per-position match/j/k bookkeeping. Heap haystack gets a branchless load16_u loop (no
    ;; per-byte SSO test); a 16-wide SIMD scan here would only add splat/window setup that short
    ;; strings — the bulk of single-char searches — never amortize, so the scalar scan stays.
    (if (i32.eq (local.get $nlen) (i32.const 1))
      (then
        (local.set $nb ${nByte('(i32.const 0)')})
        (if (i32.eqz (local.get $hsso))
          (then
            (block $sd (loop $ss
              (br_if $sd (i32.ge_s (local.get $i) (local.get $hlen)))
              (if (i32.eq (i32.load16_u (i32.add (local.get $hoff) (i32.shl (local.get $i) (i32.const 1)))) (local.get $nb))
                (then (return (local.get $i))))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br $ss)))
            (return (i32.const -1)))
          (else
            (block $sd2 (loop $ss2
              (br_if $sd2 (i32.ge_s (local.get $i) (local.get $hlen)))
              (if (i32.eq ${ssoCharWat('(local.get $hay)', '(local.get $i)')} (local.get $nb))
                (then (return (local.get $i))))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br $ss2)))
            (return (i32.const -1))))))
    ;; Multi-byte needle, HEAP haystack (needle SSO or heap): a SIMD first-byte memchr — broadcast
    ;; needle[0] across 16 lanes, i16x8.eq a 16-byte haystack window, and read the match-bitmask.
    ;; Only positions whose first byte matches reach the branchless verify; the rare match (V8's own
    ;; StringIndexOf is SIMD here) is what the scalar path lost on. The SIMD load only touches the
    ;; haystack, so an SSO needle (the common short "," / "://" / "TARGET") rides this path too —
    ;; its bytes are fetched SSO-aware via nByte(). scanEnd = hlen-nlen is the last viable start; the
    ;; window stops at hlen-16 (a full 16-byte load stays inside the string), a scalar tail covers
    ;; the rest. Only an SSO haystack (≤ MAX_SSO bytes — too short to scan 16-wide) falls through.
    (if (i32.eqz (local.get $hsso))
      (then
        (local.set $nb ${nByte('(i32.const 0)')})
        (local.set $scanEnd (i32.sub (local.get $hlen) (local.get $nlen)))${simd ? `
        (local.set $splat (i16x8.splat (local.get $nb)))
        (block $vd (loop $vo
          (br_if $vd (i32.gt_s (local.get $i) (i32.sub (local.get $hlen) (i32.const 8))))
          (local.set $mask (i16x8.bitmask
            (i16x8.eq (v128.load (i32.add (local.get $hoff) (i32.shl (local.get $i) (i32.const 1)))) (local.get $splat))))
          (block $bd (loop $bo
            (br_if $bd (i32.eqz (local.get $mask)))
            (local.set $k (i32.add (local.get $i) (i32.ctz (local.get $mask))))   ;; candidate start
            (br_if $bd (i32.gt_s (local.get $k) (local.get $scanEnd)))            ;; positions only grow
            (local.set $match (i32.const 1))
            (local.set $j (i32.const 1))
            (block $mn (loop $mi
              (br_if $mn (i32.ge_s (local.get $j) (local.get $nlen)))
              (if (i32.ne (i32.load16_u (i32.add (i32.add (local.get $hoff) (i32.shl (local.get $k) (i32.const 1))) (i32.shl (local.get $j) (i32.const 1))))
                          ${nByte('(local.get $j)')})
                (then (local.set $match (i32.const 0)) (br $mn)))
              (local.set $j (i32.add (local.get $j) (i32.const 1)))
              (br $mi)))
            (if (local.get $match) (then (return (local.get $k))))
            (local.set $mask (i32.and (local.get $mask) (i32.sub (local.get $mask) (i32.const 1))))  ;; clear lowest match
            (br $bo)))
          (local.set $i (i32.add (local.get $i) (i32.const 8)))
          (br $vo)))` : ''}
        ;; scalar tail: positions [i, scanEnd] the SIMD window couldn't cover
        (block $md (loop $mo
          (br_if $md (i32.gt_s (local.get $i) (local.get $scanEnd)))
          (if (i32.eq (i32.load16_u (i32.add (local.get $hoff) (i32.shl (local.get $i) (i32.const 1)))) (local.get $nb))
            (then
              (local.set $match (i32.const 1))
              (local.set $j (i32.const 1))
              (block $mn2 (loop $mi2
                (br_if $mn2 (i32.ge_s (local.get $j) (local.get $nlen)))
                (if (i32.ne (i32.load16_u (i32.add (i32.add (local.get $hoff) (i32.shl (local.get $i) (i32.const 1))) (i32.shl (local.get $j) (i32.const 1))))
                            ${nByte('(local.get $j)')})
                  (then (local.set $match (i32.const 0)) (br $mn2)))
                (local.set $j (i32.add (local.get $j) (i32.const 1)))
                (br $mi2)))
              (if (local.get $match) (then (return (local.get $i))))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $mo)))
        (return (i32.const -1))))
    (block $done (loop $outer
      (br_if $done (i32.gt_s (local.get $i) (i32.sub (local.get $hlen) (local.get $nlen))))
      (local.set $match (i32.const 1))
      (local.set $j (i32.const 0))
      (block $nomatch (loop $inner
        (br_if $nomatch (i32.ge_s (local.get $j) (local.get $nlen)))
        (local.set $k (i32.add (local.get $i) (local.get $j)))
        (local.set $hb (if (result i32) (local.get $hsso)
          (then ${ssoCharWat('(local.get $hay)', '(local.get $k)')})
          (else (i32.load16_u (i32.add (local.get $hoff) (i32.shl (local.get $k) (i32.const 1)))))))
        (local.set $nb (if (result i32) (local.get $nsso)
          (then ${ssoCharWat('(local.get $ndl)', '(local.get $j)')})
          (else (i32.load16_u (i32.add (local.get $noff) (i32.shl (local.get $j) (i32.const 1)))))))
        (if (i32.ne (local.get $hb) (local.get $nb))
          (then (local.set $match (i32.const 0)) (br $nomatch)))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br $inner)))
      (if (local.get $match) (then (return (local.get $i))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $outer)))
    (i32.const -1))`)

  // Mirror of __str_indexof but searches from the end. Returns the last byte-offset
  // of `ndl` in `hay` at or before `from` (-1 if not found). Per JS spec step 4,
  // ToString(searchValue) is applied first. SSO/heap dispatch hoisted exactly as
  // in __str_indexof so the inner loop is cheap byte-fetches.
  wat('__str_lastindexof', `(func $__str_lastindexof (param $hay i64) (param $ndl i64) (param $from i32) (result i32)
    (local $hlen i32) (local $nlen i32) (local $i i32) (local $j i32) (local $match i32)
    (local $hoff i32) (local $noff i32)
    (local $hsso i32) (local $nsso i32) (local $hb i32) (local $nb i32) (local $k i32)
    ;; The search value is ToString'd at the call site (searchArg) per 21.1.3.10 step 4.
    (local.set $hlen (call $__str_length (local.get $hay)))
    (local.set $nlen (call $__str_length (local.get $ndl)))
    ;; Empty needle always matches at the clamp(from,0,hlen) position
    (if (i32.eqz (local.get $nlen))
      (then (return (select
        (select (local.get $from) (local.get $hlen) (i32.lt_s (local.get $from) (local.get $hlen)))
        (i32.const 0)
        (i32.ge_s (local.get $from) (i32.const 0))))))
    (if (i32.gt_s (local.get $nlen) (local.get $hlen)) (then (return (i32.const -1))))
    (local.set $hoff (i32.wrap_i64 (i64.and (local.get $hay) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $noff (i32.wrap_i64 (i64.and (local.get $ndl) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $hsso (i32.and
      (i32.wrap_i64 (i64.shr_u (local.get $hay) (i64.const ${LAYOUT.AUX_SHIFT})))
      (i32.const ${LAYOUT.SSO_BIT})))
    (local.set $nsso (i32.and
      (i32.wrap_i64 (i64.shr_u (local.get $ndl) (i64.const ${LAYOUT.AUX_SHIFT})))
      (i32.const ${LAYOUT.SSO_BIT})))
    ;; clamp start position: from defaults to hlen-nlen, capped at that ceiling
    (local.set $i (i32.sub (local.get $hlen) (local.get $nlen)))
    (if (i32.and (i32.ge_s (local.get $from) (i32.const 0)) (i32.lt_s (local.get $from) (local.get $i)))
      (then (local.set $i (local.get $from))))
    (block $done (loop $outer
      (br_if $done (i32.lt_s (local.get $i) (i32.const 0)))
      (local.set $match (i32.const 1))
      (local.set $j (i32.const 0))
      (block $nomatch (loop $inner
        (br_if $nomatch (i32.ge_s (local.get $j) (local.get $nlen)))
        (local.set $k (i32.add (local.get $i) (local.get $j)))
        (local.set $hb (if (result i32) (local.get $hsso)
          (then ${ssoCharWat('(local.get $hay)', '(local.get $k)')})
          (else (i32.load16_u (i32.add (local.get $hoff) (i32.shl (local.get $k) (i32.const 1)))))))
        (local.set $nb (if (result i32) (local.get $nsso)
          (then ${ssoCharWat('(local.get $ndl)', '(local.get $j)')})
          (else (i32.load16_u (i32.add (local.get $noff) (i32.shl (local.get $j) (i32.const 1)))))))
        (if (i32.ne (local.get $hb) (local.get $nb))
          (then (local.set $match (i32.const 0)) (br $nomatch)))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br $inner)))
      (if (local.get $match) (then (return (local.get $i))))
      (local.set $i (i32.sub (local.get $i) (i32.const 1)))
      (br $outer)))
    (i32.const -1))`)

  // SSO/heap dispatch hoisted; inner loop is two inlined byte-fetches and a compare.
  wat('__str_startswith', `(func $__str_startswith (param $str i64) (param $pfx i64) (result i32)
    (local $plen i32) (local $i i32)
    (local $soff i32) (local $poff i32) (local $ssso i32) (local $psso i32)
    (local.set $plen (call $__str_length (local.get $pfx)))
    (if (i32.gt_s (local.get $plen) (call $__str_length (local.get $str)))
      (then (return (i32.const 0))))
    (local.set $soff (i32.wrap_i64 (i64.and (local.get $str) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $poff (i32.wrap_i64 (i64.and (local.get $pfx) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $ssso (i32.and
      (i32.wrap_i64 (i64.shr_u (local.get $str) (i64.const ${LAYOUT.AUX_SHIFT})))
      (i32.const ${LAYOUT.SSO_BIT})))
    (local.set $psso (i32.and
      (i32.wrap_i64 (i64.shr_u (local.get $pfx) (i64.const ${LAYOUT.AUX_SHIFT})))
      (i32.const ${LAYOUT.SSO_BIT})))
    (block $done (loop $loop
      (br_if $done (i32.ge_s (local.get $i) (local.get $plen)))
      (if (i32.ne
            (if (result i32) (local.get $ssso)
              (then ${ssoCharWat('(local.get $str)', '(local.get $i)')})
              (else (i32.load16_u (i32.add (local.get $soff) (i32.shl (local.get $i) (i32.const 1))))))
            (if (result i32) (local.get $psso)
              (then ${ssoCharWat('(local.get $pfx)', '(local.get $i)')})
              (else (i32.load16_u (i32.add (local.get $poff) (i32.shl (local.get $i) (i32.const 1)))))))
        (then (return (i32.const 0))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $loop)))
    (i32.const 1))`)

  wat('__str_endswith', `(func $__str_endswith (param $str i64) (param $sfx i64) (result i32)
    (local $slen i32) (local $flen i32) (local $off i32) (local $i i32) (local $k i32)
    (local $soff i32) (local $foff i32) (local $ssso i32) (local $fsso i32)
    (local.set $slen (call $__str_length (local.get $str)))
    (local.set $flen (call $__str_length (local.get $sfx)))
    (if (i32.gt_s (local.get $flen) (local.get $slen))
      (then (return (i32.const 0))))
    (local.set $off (i32.sub (local.get $slen) (local.get $flen)))
    (local.set $soff (i32.wrap_i64 (i64.and (local.get $str) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $foff (i32.wrap_i64 (i64.and (local.get $sfx) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $ssso (i32.and
      (i32.wrap_i64 (i64.shr_u (local.get $str) (i64.const ${LAYOUT.AUX_SHIFT})))
      (i32.const ${LAYOUT.SSO_BIT})))
    (local.set $fsso (i32.and
      (i32.wrap_i64 (i64.shr_u (local.get $sfx) (i64.const ${LAYOUT.AUX_SHIFT})))
      (i32.const ${LAYOUT.SSO_BIT})))
    (block $done (loop $loop
      (br_if $done (i32.ge_s (local.get $i) (local.get $flen)))
      (local.set $k (i32.add (local.get $off) (local.get $i)))
      (if (i32.ne
            (if (result i32) (local.get $ssso)
              (then ${ssoCharWat('(local.get $str)', '(local.get $k)')})
              (else (i32.load16_u (i32.add (local.get $soff) (i32.shl (local.get $k) (i32.const 1))))))
            (if (result i32) (local.get $fsso)
              (then ${ssoCharWat('(local.get $sfx)', '(local.get $i)')})
              (else (i32.load16_u (i32.add (local.get $foff) (i32.shl (local.get $i) (i32.const 1)))))))
        (then (return (i32.const 0))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $loop)))
    (i32.const 1))`)

  // Source SSO/heap dispatch hoisted out of the byte loop (was a per-byte __char_at).
  wat('__str_case', `(func $__str_case (param $ptr i64) (param $lo i32) (param $hi i32) (param $delta i32) (result f64)
    (local $len i32) (local $off i32) (local $i i32) (local $c i32)
    (local $srcOff i32) (local $sp64 i64)
    (local.set $len (call $__str_length (local.get $ptr)))
    (if (i32.eqz (local.get $len))
      (then (return (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${LAYOUT.SSO_BIT}) (i32.const 0)))))
    ;; SSO in ⇒ SSO out: case-map the 7-bit lanes in registers (no allocation);
    ;; ASCII stays ASCII, so the result is always SSO-eligible (invariant).
    (if (i64.ne (i64.and (local.get $ptr) (i64.const ${SSO_BIT_I64})) (i64.const 0))
      (then
        (local.set $sp64 (i64.const 0))
        (block $dsso (loop $lsso
          (br_if $dsso (i32.ge_s (local.get $i) (local.get $len)))
          (local.set $c ${ssoCharWat('(local.get $ptr)', '(local.get $i)')})
          (if (i32.and (i32.ge_u (local.get $c) (local.get $lo)) (i32.le_u (local.get $c) (local.get $hi)))
            (then (local.set $c (i32.add (local.get $c) (local.get $delta)))))
          (local.set $sp64 (i64.or (local.get $sp64)
            (i64.shl (i64.extend_i32_u (local.get $c)) (i64.mul (i64.extend_i32_u (local.get $i)) (i64.const 7)))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $lsso)))
        (return (f64.reinterpret_i64 (i64.or
          (i64.or
            (i64.const ${ptrNanHex(PTR.STRING, LAYOUT.SSO_BIT)})
            (i64.shl (i64.extend_i32_u (local.get $len)) (i64.const 42)))
          (local.get $sp64))))))
    (local.set $off (call $__alloc (i32.add (i32.const 4) (i32.shl (local.get $len) (i32.const 1)))))
    (i32.store (local.get $off) (local.get $len))
    (local.set $off (i32.add (local.get $off) (i32.const 4)))
    (local.set $srcOff (i32.wrap_i64 (i64.and (local.get $ptr) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (block $dh (loop $lh
      (br_if $dh (i32.ge_s (local.get $i) (local.get $len)))
      (local.set $c (i32.load16_u (i32.add (local.get $srcOff) (i32.shl (local.get $i) (i32.const 1)))))
      (if (i32.and (i32.ge_u (local.get $c) (local.get $lo)) (i32.le_u (local.get $c) (local.get $hi)))
        (then (local.set $c (i32.add (local.get $c) (local.get $delta)))))
      (i32.store16 (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1))) (local.get $c))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $lh)))
    (call $__mkptr (i32.const ${PTR.STRING}) (i32.const 0) (local.get $off)))`)

  wat('__str_trim', `(func $__str_trim (param $ptr i64) (result f64)
    (local $len i32) (local $start i32) (local $end i32)
    (local.set $len (call $__str_length (local.get $ptr)))
    (local.set $start (i32.const 0))
    (local.set $end (local.get $len))
    (block $d1 (loop $l1
      (br_if $d1 (i32.ge_s (local.get $start) (local.get $end)))
      (br_if $d1 (i32.eqz (call $__strws (call $__char_at (local.get $ptr) (local.get $start)))))
      (local.set $start (i32.add (local.get $start) (i32.const 1)))
      (br $l1)))
    (block $d2 (loop $l2
      (br_if $d2 (i32.le_s (local.get $end) (local.get $start)))
      (br_if $d2 (i32.eqz (call $__strws (call $__char_at (local.get $ptr) (i32.sub (local.get $end) (i32.const 1))))))
      (local.set $end (i32.sub (local.get $end) (i32.const 1)))
      (br $l2)))
    (call $__str_slice (local.get $ptr) (local.get $start) (local.get $end)))`)

  wat('__str_trimStart', `(func $__str_trimStart (param $ptr i64) (result f64)
    (local $len i32) (local $start i32)
    (local.set $len (call $__str_length (local.get $ptr)))
    (local.set $start (i32.const 0))
    (block $done (loop $loop
      (br_if $done (i32.ge_s (local.get $start) (local.get $len)))
      (br_if $done (i32.eqz (call $__strws (call $__char_at (local.get $ptr) (local.get $start)))))
      (local.set $start (i32.add (local.get $start) (i32.const 1)))
      (br $loop)))
    (call $__str_slice (local.get $ptr) (local.get $start) (local.get $len)))`)

  wat('__str_trimEnd', `(func $__str_trimEnd (param $ptr i64) (result f64)
    (local $len i32) (local $end i32)
    (local.set $len (call $__str_length (local.get $ptr)))
    (local.set $end (local.get $len))
    (block $done (loop $loop
      (br_if $done (i32.le_s (local.get $end) (i32.const 0)))
      (br_if $done (i32.eqz (call $__strws (call $__char_at (local.get $ptr) (i32.sub (local.get $end) (i32.const 1))))))
      (local.set $end (i32.sub (local.get $end) (i32.const 1)))
      (br $loop)))
    (call $__str_slice (local.get $ptr) (i32.const 0) (local.get $end)))`)

  // Materialize source bytes once via __str_copy (handles SSO/heap), then memory.copy
  // each subsequent repetition (single bulk op vs len byte stores per copy).
  // The count is ToIntegerOrInfinity of its Number (a NaN is 0, a fraction truncates): a
  // negative one or Infinity is a RangeError (ECMA-262 22.1.3.19 step 4), and so is a result
  // past what a string holds, tested before the product is a word.
  wat('__str_repeat', () => `(func $__str_repeat (param $ptr i64) (param $c f64) (result f64)
    (local $n i32) (local $len i32) (local $total i32) (local $off i32) (local $i i32)
    (if (f64.ne (local.get $c) (local.get $c)) (then (local.set $c (f64.const 0))))
    (local.set $c (f64.trunc (local.get $c)))
    (if (i32.or (f64.lt (local.get $c) (f64.const 0)) (f64.eq (local.get $c) (f64.const inf)))
      (then ${throwWat(ERR.REPEAT_COUNT)}))
    (local.set $len (call $__str_length (local.get $ptr)))
    (if (i32.or (f64.eq (local.get $c) (f64.const 0)) (i32.eqz (local.get $len)))
      (then (return (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${LAYOUT.SSO_BIT}) (i32.const 0)))))
    (if (f64.gt (f64.mul (local.get $c) (f64.convert_i32_u (local.get $len))) (f64.const ${MAX_STR_UNITS}))
      (then ${throwWat(ERR.STRING_LENGTH)}))
    (local.set $n (i32.trunc_f64_u (local.get $c)))
    (local.set $total (i32.mul (local.get $len) (local.get $n)))
    (local.set $off (call $__alloc (i32.add (i32.const 4) (i32.shl (local.get $total) (i32.const 1)))))
    (i32.store (local.get $off) (local.get $total))
    (local.set $off (i32.add (local.get $off) (i32.const 4)))
    (call $__str_copy (local.get $ptr) (local.get $off) (local.get $len))
    (local.set $i (i32.const 1))
    (block $done (loop $loop
      (br_if $done (i32.ge_s (local.get $i) (local.get $n)))
      (memory.copy (i32.add (local.get $off) (i32.shl (i32.mul (local.get $i) (local.get $len)) (i32.const 1))) (local.get $off) (i32.shl (local.get $len) (i32.const 1)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $loop)))
    ;; short ASCII result → SSO (invariant); the heap copy stays as arena garbage
    (if (i32.le_u (local.get $total) (i32.const ${MAX_SSO}))
      (then (return (call $__sso_norm (call $__mkptr (i32.const ${PTR.STRING}) (i32.const 0) (local.get $off))))))
    (call $__mkptr (i32.const ${PTR.STRING}) (i32.const 0) (local.get $off)))`)

  // Canonical property keys are strings or Symbols. Only strings compare by
  // contents; a Symbol's payload is an identity, never a string-memory offset.
  wat('__key_eq', `(func $__key_eq (param $a i64) (param $b i64) (result i32)
    ${lean ? '' : '(if (i64.eq (local.get $a) (local.get $b)) (then (return (i32.const 1))))'}
    (if (result i32)
      (i32.eq (i32.and (i32.wrap_i64 (i64.shr_u (i64.and (local.get $a) (local.get $b))
        (i64.const ${LAYOUT.TAG_SHIFT}))) (i32.const ${LAYOUT.TAG_MASK})) (i32.const ${PTR.STRING}))
      (then (call $__str_eq (local.get $a) (local.get $b)))
      (else ${lean ? '(i64.eq (local.get $a) (local.get $b))' : '(i32.const 0)'})))`)

  // ToPropertyKey has a string hint but preserves a Symbol primitive, including
  // one returned by a user conversion method. Ordinary String conversion does not.
  wat('__to_key', () => `(func $__to_key (param $val i64) (result i64)
    ${ctx.funcs.runtimeRoots.has('__jz_tp_str') ? `(if ${convertsWat('(local.get $val)')}
      (then (local.set $val (i64.reinterpret_f64 (call $__jz_tp_str (f64.reinterpret_i64 (local.get $val)))))))` : ''}
    (if (result i64) (call $__is_symbol (local.get $val))
      (then (local.get $val)) (else (call $__to_str (local.get $val)))))`)

  // A program that makes Symbols converts one by ToString to a TypeError; any
  // other program holds none of its own.
  const symbolsMade = () => ctx.features.symbols
  const symbolToStringThrow = () => {
    ctx.runtime.throws = true
    return ctx.core.throwCode(ERR.SYMBOL_TO_STRING)
  }

  // Coerce value to string: numbers → __ftoa, nullish → static strings,
  // plain NaN → "NaN", arrays → join(","), other string-like pointers pass through.
  // The body is realized at link: a BigInt program's arm formats a boxed
  // BigInt's payload through the number module's `__radix_str` (loaded for
  // the literal or the constructor); any other program has no BigInt to print
  // and links no formatter.
  // An Error's text is its own (Error.prototype.toString, ECMA-262 20.5.3.4): the
  // name, `: ` and the message, either alone beside an empty one.
  const text = (s) => print(asI64(ctx.core.emit['str'](s)))
  const given = (v, other) => `(if (result i64) (i64.eq ${v} (i64.const ${UNDEF_NAN})) (then ${text(other)}) (else (call $__to_str ${v})))`
  wat('__err_str', () => `(func $__err_str (param $e i64) (result i64)
    (local $m i64) (local $n i64) (local $o i32)
    (local.set $o (i32.wrap_i64 (i64.and (local.get $e) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $m (i64.load (local.get $o)))
    (local.set $n (i64.load offset=8 (local.get $o)))
    (local.set $n ${given('(local.get $n)', 'Error')})
    (local.set $m ${given('(local.get $m)', '')})
    (if (i32.eqz (call $__str_length (local.get $n))) (then (return (local.get $m))))
    (if (i32.eqz (call $__str_length (local.get $m))) (then (return (local.get $n))))
    (i64.reinterpret_f64 (call $__str_concat_fresh
      (i64.reinterpret_f64 (call $__str_concat_fresh (local.get $n) ${text(': ')}))
      (local.get $m))))`)
  // The text of a builtin's value, its tag in `$type`, by its own toString: an array and a typed array join (the latter's
  // @@toStringTag is not consulted by %TypedArray%.prototype.toString), a Map, a Set, a buffer and a function print a constant.
  const joinText = (tag) => `(if (i32.eq (local.get $type) (i32.const ${tag}))
      (then (return (i64.reinterpret_f64 (call $__str_join (local.get $val)
        (i64.reinterpret_f64 (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${ssoAux(1)}) (i32.const 44))))))))`
  const tagTexts = () => [[PTR.MAP, 13], [PTR.SET, 14], [PTR.BUFFER, 15], [PTR.CLOSURE, 16]].map(([tag, text]) => `(if (i32.eq (local.get $type) (i32.const ${tag}))
      (then (return (i64.reinterpret_f64 (call $__static_str (i32.const ${text}))))))`).join('\n    ')
  // The same of a value a method of its own did not convert (compile/emit/to-primitive.js).
  wat('__builtin_str', () => `(func $__builtin_str (param $val i64) (result i64)
    (local $type i32)
    (local.set $type (call $__ptr_type (local.get $val)))
    ${joinText(PTR.ARRAY)}
    ${joinText(PTR.TYPED)}
    ${tagTexts()}
    (local.get $val))`)
  // A user conversion's primitive (ToString, ECMA-262 7.1.19 steps 10-12) is
  // taken first and takes the arms below: it is no object (step 11), so one
  // pass serves, and the helper never calls itself.
  wat('__to_str', () => { const user = ctx.funcs.runtimeRoots.has('__jz_tp_str'); return `(func $__to_str (param $val i64) (result i64)
    (local $type i32) (local $f f64)
    ${user ? `(if ${convertsWat('(local.get $val)')}
      (then (local.set $val (i64.reinterpret_f64 (call $__jz_tp_str (f64.reinterpret_i64 (local.get $val)))))))` : ''}
    (local.set $f (f64.reinterpret_i64 (local.get $val)))
    ;; Not NaN → number, convert
    (if (f64.eq (local.get $f) (local.get $f))
      (then (return (i64.reinterpret_f64 (call $__ftoa (local.get $f) (i32.const 0) (i32.const 0))))))
    ;; Numeric NaNs never donate pointer tag bits to string conversion.
    (if ${print(numberNanIR(['local.get', '$f']))}
      (then (return (i64.reinterpret_f64 (call $__static_str (i32.const 0))))))
    (if (i64.eq (local.get $val) (i64.const ${NULL_NAN}))
      (then (return (i64.reinterpret_f64 (call $__static_str (i32.const 5))))))
    (if (i64.eq (local.get $val) (i64.const ${UNDEF_NAN}))
      (then (return (i64.reinterpret_f64 (call $__static_str (i32.const 6))))))
    (if (i64.eq (local.get $val) (i64.const ${FALSE_NAN}))
      (then (return (i64.reinterpret_f64 (call $__static_str (i32.const 4))))))
    (if (i64.eq (local.get $val) (i64.const ${TRUE_NAN}))
      (then (return (i64.reinterpret_f64 (call $__static_str (i32.const 3))))))
    ${symbolsMade() ? `;; ToString of a Symbol throws (ECMA-262 7.1.17 step 2)
    (if (call $__is_symbol (local.get $val)) (then (call $${symbolToStringThrow()}) (unreachable)))` : ''}
    (local.set $type (call $__ptr_type (local.get $val)))
    ;; Plain NaN (type=0) → "NaN" string
    (if (i32.eqz (local.get $type))
      (then (return (i64.reinterpret_f64 (call $__static_str (i32.const 0))))))
    ;; Array (type=1) → join(",") like JS Array.toString()
    ${joinText(PTR.ARRAY)}
    ${ctx.plans.bigint && ctx.core.stdlib['__radix_str'] ? `;; A boxed BigInt: its payload in decimal
    (if (i32.eq (local.get $type) (i32.const ${PTR.BIGINT}))
      (then (return (i64.reinterpret_f64 (call $${wideBig() ? '__big_str' : '__radix_str'} (i64.load (call $__ptr_offset (local.get $val))) (i32.const 10))))))` : ''}
    ${ctx.module.required.has('typedarray') ? joinText(PTR.TYPED) : ''}
    ;; An object: a Date renders its time, a user toString/valueOf goes through
    ;; the ToPrimitive prelude (compile/emit/to-primitive.js), else the
    ;; inherited Object.prototype.toString tag. A dictionary is a plain object.
    ${user ? '' : `(if (i32.eq (local.get $type) (i32.const ${PTR.OBJECT}))
      (then
        ${ctx.module.required.has('date') && ctx.schema.dateSid != null ? `(if (i32.eq (call $__ptr_aux (local.get $val)) (i32.const ${ctx.schema.dateSid}))
          (then (return (i64.reinterpret_f64 (call $__date_to_string (f64.load (i32.wrap_i64 (local.get $val))))))))` : ''}
        ${ctx.schema.regexSids.size ? `(if (call $__is_regexp (local.get $val))
          (then (return (call $__regex_string (local.get $val)))))` : ''}
        ${errorSids().map(sid => `(if (i32.eq (call $__ptr_aux (local.get $val)) (i32.const ${sid})) (then (return (call $__err_str (local.get $val)))))`).join('\n        ')}
        (return (i64.reinterpret_f64 (call $__static_str (i32.const 12))))))
    (if (i32.eq (local.get $type) (i32.const ${PTR.HASH}))
      (then (return (i64.reinterpret_f64 (call $__static_str (i32.const 12))))))`}
    ${tagTexts()}
    (local.get $val))` })

  // Copy bytes of a string (SSO or heap) into memory at dst. Uses memory.copy for
  // heap strings (single native op); unpacks SSO offset-packed bytes inline.
  wat('__str_copy', `(func $__str_copy (param $src i64) (param $dst i32) (param $len i32)
    (local $w i32)
    (if (i64.ne (i64.and (local.get $src) (i64.const ${SSO_BIT_I64})) (i64.const 0))
      (then
        ;; SSO: write $len ASCII chars, each 7-bit-packed at payload bit i*7 (chars 4-5
        ;; span into aux, so read via the 7-bit codec, not the low 32 bits). $w = index.
        (local.set $w (i32.const 0))
        (loop $ssocp
          (if (i32.lt_u (local.get $w) (local.get $len))
            (then
              (i32.store16 (i32.add (local.get $dst) (i32.shl (local.get $w) (i32.const 1))) ${ssoCharWat('(local.get $src)', '(local.get $w)')})
              (local.set $w (i32.add (local.get $w) (i32.const 1)))
              (br $ssocp)))))
      (else
        ;; Heap STRING: memory.copy directly from string data
        (memory.copy (local.get $dst) (i32.wrap_i64 (i64.and (local.get $src) (i64.const ${LAYOUT.OFFSET_MASK}))) (i32.shl (local.get $len) (i32.const 1))))))`)

  // __str_copy for a destination with 12 bytes to spare past the copy, whose
  // later bytes the caller writes after it (a fused concat into its own buffer):
  // an inline string's six 7-bit units spread to six UTF-16 units in two stores,
  // what lies past its length included, where __str_copy loops a unit at a time
  // and leaves at a length that varies from row to row.
  const ssoLane = (shift, k) => `(i64.and (i64.shl (local.get $src) (i64.const ${shift})) (i64.const ${'0x' + (0x7fn << BigInt(16 * k)).toString(16)}))`
  wat('__str_copy_over', `(func $__str_copy_over (param $src i64) (param $dst i32) (param $len i32)
    (if (i64.ne (i64.and (local.get $src) (i64.const ${SSO_BIT_I64})) (i64.const 0))
      (then
        (i64.store (local.get $dst) (i64.or
          (i64.or (i64.and (local.get $src) (i64.const 0x7f)) ${ssoLane(9, 1)})
          (i64.or ${ssoLane(18, 2)} ${ssoLane(27, 3)})))
        (i32.store offset=8 (local.get $dst) (i32.wrap_i64 (i64.or
          (i64.and (i64.shr_u (local.get $src) (i64.const 28)) (i64.const 0x7f))
          (i64.and (i64.shr_u (local.get $src) (i64.const 19)) (i64.const 0x7f0000))))))
      (else
        (memory.copy (local.get $dst) (i32.wrap_i64 (i64.and (local.get $src) (i64.const ${LAYOUT.OFFSET_MASK}))) (i32.shl (local.get $len) (i32.const 1))))))`)

  // Bump-extend fast path: when `a` is a heap STRING sitting at the top of the
  // bump allocator, extend its allocation in place instead of copying. Mutates
  // memory[a.off-4] to the new length and bumps __heap. This makes the canonical
  // `buf += char` build pattern O(N) instead of O(N²) — closing the asymptotic
  // gap with V8's cons-strings. Tradeoff: aliased refs to `a` see the larger
  // length too, so this departs from strict JS string immutability for the rare
  // `let b = a; a += x` aliasing case. The fast path can't trigger when other
  // allocations have happened since `a` was created (it's no longer at heap top).
  // Only emitted for own-memory mode with a $__heap global; shared memory and
  // alloc:false (which routes the heap pointer through memory[1020]) fall back.
  // SSO-result fast path: both operands SSO and total ≤ 4 → repack inline,
  // no alloc, no copy. Combined offset field = a's bytes | (b's bytes shifted
  // by alen*8). New aux = SSO_BIT | total. Mode-independent (pointer arith
  // only, no heap); fires whenever the upstream `'+'` couldn't fold at
  // compile time (one or both operands runtime values). Critical for the
  // identifier-style `'$' + x` / `prefix + s` patterns hot in parsers.
  // Both-SSO short result: splice the two 42-bit char payloads — no walk, no alloc.
  // (the size tier's pack answers the empty result too)
  const emptyResult = lean ? '' : `(if (i32.eqz (local.get $total))
      (then (return (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${LAYOUT.SSO_BIT}) (i32.const 0)))))`
  const ssoResultFast = lean ? '' : `
    (if (i32.and
          (i32.and
            (i64.ne (i64.and (local.get $a) (i64.const ${SSO_BIT_I64})) (i64.const 0))
            (i64.ne (i64.and (local.get $b) (i64.const ${SSO_BIT_I64})) (i64.const 0)))
          (i32.le_u (local.get $total) (i32.const ${MAX_SSO})))
      (then
        (return (f64.reinterpret_i64 (i64.or
          (i64.or
            (i64.const ${ptrNanHex(PTR.STRING, LAYOUT.SSO_BIT)})
            (i64.shl (i64.extend_i32_u (local.get $total)) (i64.const 42)))
          (i64.or
            (i64.and (local.get $a) (i64.const ${SSO_CHAR_MASK}))
            (i64.shl
              (i64.and (local.get $b) (i64.const ${SSO_CHAR_MASK}))
              (i64.extend_i32_u (i32.mul (local.get $alen) (i32.const 7))))))))))`

  // Mixed/heap-source short result: walk the ≤6 source bytes (SSO lane or heap
  // load per side), bail to the caller's heap path on a non-ASCII byte. Upholds
  // the module invariant for concat regardless of operand representation.
  const concatSsoPack = lean ? `
    (if (i32.le_u (local.get $total) (i32.const ${MAX_SSO}))
      (then (if (i64.ne (local.tee $ksp (call $__sso_pack (local.get $a) (local.get $b) (local.get $alen) (local.get $total))) (i64.const 0))
        (then (return (f64.reinterpret_i64 (local.get $ksp)))))))` : `
    (if (i32.le_u (local.get $total) (i32.const ${MAX_SSO}))
      (then (block $kspill
        (local.set $ksp (i64.const 0))
        (local.set $ki (i32.const 0))
        (local.set $kao (i32.wrap_i64 (i64.and (local.get $a) (i64.const ${LAYOUT.OFFSET_MASK}))))
        (local.set $kbo (i32.wrap_i64 (i64.and (local.get $b) (i64.const ${LAYOUT.OFFSET_MASK}))))
        (loop $kl
          (if (i32.lt_u (local.get $ki) (local.get $total))
            (then
              (local.set $kc (if (result i32) (i32.lt_u (local.get $ki) (local.get $alen))
                (then (if (result i32) (i64.ne (i64.and (local.get $a) (i64.const ${SSO_BIT_I64})) (i64.const 0))
                  (then ${ssoCharWat('(local.get $a)', '(local.get $ki)')})
                  (else (i32.load16_u (i32.add (local.get $kao) (i32.shl (local.get $ki) (i32.const 1)))))))
                (else (if (result i32) (i64.ne (i64.and (local.get $b) (i64.const ${SSO_BIT_I64})) (i64.const 0))
                  (then ${ssoCharWat('(local.get $b)', '(i32.sub (local.get $ki) (local.get $alen))')})
                  (else (i32.load16_u (i32.add (local.get $kbo) (i32.shl (i32.sub (local.get $ki) (local.get $alen)) (i32.const 1)))))))))
              (br_if $kspill (i32.ge_u (local.get $kc) (i32.const 0x80)))
              (local.set $ksp (i64.or (local.get $ksp)
                (i64.shl (i64.extend_i32_u (local.get $kc)) (i64.mul (i64.extend_i32_u (local.get $ki)) (i64.const 7)))))
              (local.set $ki (i32.add (local.get $ki) (i32.const 1)))
              (br $kl))))
        (return (f64.reinterpret_i64 (i64.or
          (i64.or
            (i64.const ${ptrNanHex(PTR.STRING, LAYOUT.SSO_BIT)})
            (i64.shl (i64.extend_i32_u (local.get $total)) (i64.const 42)))
          (local.get $ksp)))))))`

  const concatFast = !ctx.memory.shared && ctx.transform.alloc !== false ? `
    (local.set $ta (i32.wrap_i64 (i64.and (i64.shr_u (local.get $a) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK}))))
    (local.set $aoff (i32.wrap_i64 (i64.and (local.get $a) (i64.const ${LAYOUT.OFFSET_MASK}))))
    ;; Bump-extend requires an OWN heap STRING — not SSO (offset holds packed bytes)
    ;; and not a slice/view (bumping would corrupt the parent buffer it points into).
    (if (i32.and
          (i32.and
            (i32.eq (local.get $ta) (i32.const ${PTR.STRING}))
            (i32.and
              (i64.eqz (i64.and (local.get $a) (i64.const ${SSO_BIT_I64})))
              (i64.eqz (i64.and (local.get $a) (i64.const ${SLICE_BIT_I64})))))
          (i32.eq
            (i32.and (i32.add (i32.add (local.get $aoff) (i32.shl (local.get $alen) (i32.const 1))) (i32.const 7)) (i32.const -8))
            (global.get $__heap)))
      (then
        (local.set $newHeap
          (i32.and (i32.add (i32.add (local.get $aoff) (i32.shl (local.get $total) (i32.const 1))) (i32.const 7)) (i32.const -8)))
        ${growTo('$newHeap')}
        (call $__str_copy (local.get $b)
          (i32.add (local.get $aoff) (i32.shl (local.get $alen) (i32.const 1)))
          (local.get $blen))
        (i32.store (i32.sub (local.get $aoff) (i32.const 4)) (local.get $total))
        ;; bytes changed in place — drop the cached hash (cell exists iff HCACHE bit)
        (if (i64.ne (i64.and (local.get $a) (i64.const ${HCACHE_BIT_I64})) (i64.const 0))
          (then (i32.store (i32.sub (local.get $aoff) (i32.const 8)) (i32.const 0))))
        (global.set $__heap (local.get $newHeap))
        (return (f64.reinterpret_i64 (local.get $a)))))` : ''

  // Always-fresh tail: allocate a new buffer and copy both operands. Shared by the
  // bump-extend concats (reached when `a` is NOT heap-top) and the `_fresh` variants
  // (used whenever the caller cannot prove that `a` has no live aliases).
  // [hash=0 u32][len u32][bytes] + STR_HCACHE_BIT: __str_hash fills the hash cell on
  // first hash so repeated keying of a built string skips the unit-FNV walk.
  const allocCopyTail = `
    (local.set $off (call $__alloc (i32.add (i32.const 8) (i32.shl (local.get $total) (i32.const 1)))))
    (i32.store (local.get $off) (i32.const 0))
    (i32.store offset=4 (local.get $off) (local.get $total))
    (local.set $off (i32.add (local.get $off) (i32.const 8)))
    (call $__str_copy (local.get $a) (local.get $off) (local.get $alen))
    (call $__str_copy (local.get $b) (i32.add (local.get $off) (i32.shl (local.get $alen) (i32.const 1))) (local.get $blen))
    (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${STR_HCACHE_BIT}) (local.get $off)))`

  // === A string a binding builds ===
  //
  // `s += x` over a local or a module's binding is an append through the one reference to a
  // buffer of the binding's own (layout.js STR_CAP_BIT): [capacity][pad][hash][length][units], the
  // capacity in units. The units go past the length where the buffer has room. A full
  // buffer grows where it lies when it ends the heap, and moves to one of twice the
  // size elsewhere, so a build of n units copies a multiple of n whatever is allocated
  // between its appends (a number's digits, a template's parts, a second builder). A
  // value that is no such reference (the empty string the build starts from, a string
  // read out of the binding, which loses the bit: src/compile/string-builder.js) is
  // copied into a buffer of exactly its size, which ends the heap: an append or two
  // outside any loop wastes nothing.
  const OWN_MASK = (0xFFFF8000 | LAYOUT.SSO_BIT | LAYOUT.SLICE_BIT | STR_CAP_BIT) >>> 0
  const OWN_BITS = encodePtrHi(PTR.STRING, STR_CAP_BIT)
  const owned = (a) => `(i32.eq (i32.and (i32.wrap_i64 (i64.shr_u ${a} (i64.const 32))) (i32.const ${OWN_MASK})) (i32.const ${OWN_BITS}))`
  const ownedPtr = (off) => `(f64.reinterpret_i64 (i64.or (i64.const ${ptrNanHex(PTR.STRING, STR_HCACHE_BIT | STR_CAP_BIT)}) (i64.extend_i32_u ${off})))`
  // (the length, and its hash cell cleared: the units changed. Two words, as every header is written:
  // optimize/effects.js takes a wide store for none)
  const setLen = (off, len) => `(i32.store (i32.sub ${off} (i32.const 8)) (i32.const 0))
    (i32.store (i32.sub ${off} (i32.const 4)) ${len})`
  const heapTop = !ctx.memory.shared && ctx.transform.alloc !== false

  // A buffer with room for `want` units, holding the `alen` of the string `a`: a string that is no
  // build's is copied into one of the size of the sum (`want` is `total`). A build's full buffer
  // moves to one of twice the sum, or grows to the sum where it lies when it ends the heap.
  //
  // It grows there only where no frame reading the escape flag is older than it (it lies at or
  // above `$__base`, or no frame reads the flag): a buffer grown in place keeps its pointer, and
  // one made before every reading frame escapes nothing as a binding takes it (core/reach.js
  // `__esc_root`), so a frame would take the heap back to its mark through the units added. One
  // a reading frame made is logged as it is written, and the walk from the log counts a block's
  // end whatever its start (`__reach_in`), in a loop's release of its rounds as in a frame's.
  // A buffer that moves is a new block, which every check sees.
  wat('__sb_room', () => {
    const g = ctx.scope.globals, a = '(local.get $aoff)'
    const young = [
      g.has('__base') ? `(i32.or (i32.eq (global.get $__base) (i32.const -1)) (i32.ge_u ${a} (global.get $__base)))` : null,
      `(i32.eq (i32.and (i32.add (i32.add ${a} (i32.shl (i32.load (i32.sub ${a} (i32.const 16))) (i32.const 1))) (i32.const 7)) (i32.const -8)) (global.get $__heap))`,
    ].filter(c => c !== null).reduce((x, y) => `(i32.and ${x} ${y})`)
    return `(func $__sb_room (param $a i64) (param $alen i32) (param $total i32) (param $want i32) (result i32)
    (local $aoff i32) (local $end i32) (local $off i32)${heapTop ? `
    (if (i32.ne (local.get $want) (local.get $total))
      (then
        (local.set $aoff (i32.wrap_i64 (local.get $a)))
        (if ${young}
          (then
            (local.set $end (i32.and (i32.add (i32.add (local.get $aoff) (i32.shl (local.get $total) (i32.const 1))) (i32.const 7)) (i32.const -8)))
            ${growTo('$end')}
            (global.set $__heap (local.get $end))
            (i32.store (i32.sub (local.get $aoff) (i32.const 16)) (i32.shr_u (i32.sub (local.get $end) (local.get $aoff)) (i32.const 1)))
            (return (local.get $aoff))))))` : ''}
    (local.set $off (i32.add (call $__alloc (i32.add (i32.const 16) (i32.shl (local.get $want) (i32.const 1)))) (i32.const 16)))
    (i32.store (i32.sub (local.get $off) (i32.const 16)) (local.get $want))
    (call $__str_copy (local.get $a) (local.get $off) (local.get $alen))
    (local.get $off))`
  })

  // `a + b` into the binding that held `a`, both strings. A short result is packed as every
  // short ASCII string is; a buffer never holds one, since a build only grows.
  //
  // `at`: over a module's binding, which what `b` ran may have reached after `a` was read
  // for the sum. `alen` is the length `a` had at that read and `cur` the binding as it is
  // now. Where the two are one value no reader took the buffer: it is still the binding's
  // own, and an append `b` ran through it is dropped as the sum drops it, by the length.
  // Elsewhere `a` is copied, the units it had.
  //
  // `long`: `b` is longer than a packed string by the source (a literal, a module's constant,
  // a chain's parts in one string), so the packing is left out.
  const append = (at, long) => `(func $__sb_append${at ? '_at' : ''}${long ? '_long' : ''} (param $a i64) ${at ? '(param $alen i32) ' : ''}(param $b i64) ${at ? '(param $cur i64) ' : ''}(result f64)
    (local $blen i32) (local $total i32) (local $want i32) (local $aoff i32)${at ? '' : ' (local $alen i32)'}${long ? '' : `
    (local $ki i32) (local $kc i32) (local $ksp i64) (local $kao i32) (local $kbo i32)`}
    (local.set $blen (call $__str_length (local.get $b)))${at ? '' : `
    (local.set $alen (call $__str_length (local.get $a)))`}
    (local.set $want (local.tee $total (i32.add (local.get $alen) (local.get $blen))))
    (local.set $aoff (i32.wrap_i64 (local.get $a)))
    (block $fits
      (if ${at ? `(i32.and ${owned('(local.get $a)')} (i64.eq (local.get $a) (local.get $cur)))` : owned('(local.get $a)')}
        (then
          (br_if $fits (i32.le_u (local.get $total) (i32.load (i32.sub (local.get $aoff) (i32.const 16)))))
          (local.set $want (i32.shl (local.get $total) (i32.const 1))))${long ? '' : `
        (else
          ${ssoResultFast}
          ${concatSsoPack})`})
      (local.set $aoff (call $__sb_room (local.get $a) (local.get $alen) (local.get $total) (local.get $want))))
    (call $__str_copy (local.get $b) (i32.add (local.get $aoff) (i32.shl (local.get $alen) (i32.const 1))) (local.get $blen))
    ${setLen('(local.get $aoff)', '(local.get $total)')}
    ${ownedPtr('(local.get $aoff)')})`
  for (const at of [false, true]) for (const long of [false, true]) wat(`__sb_append${at ? '_at' : ''}${long ? '_long' : ''}`, append(at, long))
  // (the size tier links the long form only where the other is not there anyway: stdlib-pull.js collapseTwins)
  general({ __sb_append_long: ['__sb_append'], __sb_append_at_long: ['__sb_append_at'] })

  // One unit: `buf += str[i]`, the unit straight from the read to the buffer.
  wat('__sb_append_unit', `(func $__sb_append_unit (param $a i64) (param $unit i32) (result f64)
    (local $alen i32) (local $total i32) (local $want i32) (local $aoff i32)
    (local.set $want (local.tee $total (i32.add (local.tee $alen (call $__str_length (local.get $a))) (i32.const 1))))
    (local.set $aoff (i32.wrap_i64 (local.get $a)))
    (block $fits
      (if ${owned('(local.get $a)')}
        (then
          (br_if $fits (i32.le_u (local.get $total) (i32.load (i32.sub (local.get $aoff) (i32.const 16)))))
          (local.set $want (i32.shl (local.get $total) (i32.const 1))))
        (else
          (if (i32.and
                (i64.ne (i64.and (local.get $a) (i64.const ${SSO_BIT_I64})) (i64.const 0))
                (i32.and (i32.lt_u (local.get $alen) (i32.const ${MAX_SSO})) (i32.lt_u (local.get $unit) (i32.const 0x80))))
            (then
              (return (f64.reinterpret_i64 (i64.or
                (i64.or
                  (i64.const ${ptrNanHex(PTR.STRING, LAYOUT.SSO_BIT)})
                  (i64.shl (i64.extend_i32_u (local.get $total)) (i64.const 42)))
                (i64.or
                  (i64.and (local.get $a) (i64.const ${SSO_CHAR_MASK}))
                  (i64.shl (i64.extend_i32_u (local.get $unit)) (i64.extend_i32_u (i32.mul (local.get $alen) (i32.const 7))))))))))))
      (local.set $aoff (call $__sb_room (local.get $a) (local.get $alen) (local.get $total) (local.get $want))))
    (i32.store16 (i32.add (local.get $aoff) (i32.shl (local.get $alen) (i32.const 1))) (local.get $unit))
    ${setLen('(local.get $aoff)', '(local.get $total)')}
    ${ownedPtr('(local.get $aoff)')})`)

  // A builder's value as any other reader may hold it: the same string, the buffer no longer its own.
  wat('__sb_seal', `(func $__sb_seal (param $v f64) (result f64)
    (local $b i64)
    (f64.reinterpret_i64 (i64.xor
      (local.tee $b (i64.reinterpret_f64 (local.get $v)))
      (i64.shl (i64.extend_i32_u ${owned('(local.get $b)')}) (i64.const ${LAYOUT.AUX_SHIFT + Math.log2(STR_CAP_BIT)})))))`)

  // __str_concat / __str_concat_raw bump-EXTEND `a` in place when it is the heap-top own string:
  // the runtime's own, for a temporary one of its kernels made and nothing else holds. A
  // program's `s + x` takes the _fresh twins, and its `s += x` over a local the builder above.
  wat('__str_concat', `(func $__str_concat (param $a i64) (param $b i64) (result f64)
    (local $alen i32) (local $blen i32) (local $total i32) (local $off i32)
    (local $ta i32) (local $aoff i32) (local $newHeap i32)
    (local $ki i32) (local $kc i32) (local $ksp i64) (local $kao i32) (local $kbo i32)
    ;; Coerce operands to strings if needed
    (local.set $a (call $__to_str (local.get $a)))
    (local.set $b (call $__to_str (local.get $b)))
    (local.set $alen (call $__str_length (local.get $a)))
    (local.set $blen (call $__str_length (local.get $b)))
    (local.set $total (i32.add (local.get $alen) (local.get $blen)))
    ${emptyResult}${ssoResultFast}
    ${concatSsoPack}
    ${concatFast}${allocCopyTail}`)

  wat('__str_concat_raw', `(func $__str_concat_raw (param $a i64) (param $b i64) (result f64)
    (local $alen i32) (local $blen i32) (local $total i32) (local $off i32)
    (local $ta i32) (local $aoff i32) (local $newHeap i32)
    (local $ki i32) (local $kc i32) (local $ksp i64) (local $kao i32) (local $kbo i32)
    (local.set $alen (call $__str_length (local.get $a)))
    (local.set $blen (call $__str_length (local.get $b)))
    (local.set $total (i32.add (local.get $alen) (local.get $blen)))
    ${emptyResult}${ssoResultFast}
    ${concatSsoPack}
    ${concatFast}${allocCopyTail}`)

  // Non-mutating twins: same SSO-pair fast path, but NEVER bump-extend — always alloc+copy a fresh
  // buffer, leaving `a` untouched. The default for user-level `+`, including
  // self-assignment when another reference can retain the previous value.
  wat('__str_concat_fresh', `(func $__str_concat_fresh (param $a i64) (param $b i64) (result f64)
    (local $alen i32) (local $blen i32) (local $total i32) (local $off i32)
    (local $ki i32) (local $kc i32) (local $ksp i64) (local $kao i32) (local $kbo i32)
    (local.set $a (call $__to_str (local.get $a)))
    (local.set $b (call $__to_str (local.get $b)))
    (local.set $alen (call $__str_length (local.get $a)))
    (local.set $blen (call $__str_length (local.get $b)))
    (local.set $total (i32.add (local.get $alen) (local.get $blen)))
    ${emptyResult}${ssoResultFast}
    ${concatSsoPack}${allocCopyTail}`)

  wat('__str_concat_raw_fresh', `(func $__str_concat_raw_fresh (param $a i64) (param $b i64) (result f64)
    (local $alen i32) (local $blen i32) (local $total i32) (local $off i32)
    (local $ki i32) (local $kc i32) (local $ksp i64) (local $kao i32) (local $kbo i32)
    (local.set $alen (call $__str_length (local.get $a)))
    (local.set $blen (call $__str_length (local.get $b)))
    (local.set $total (i32.add (local.get $alen) (local.get $blen)))
    ${emptyResult}${ssoResultFast}
    ${concatSsoPack}${allocCopyTail}`)

  // The long twin: a side statically longer than the SSO capacity (a literal, a
  // module-const string) makes the result heap-only, so the empty and SSO
  // arms are dead and the fresh copy alone remains.
  //
  // The family's general forms: the fresh copy is correct at every site the
  // bump-extend is (it never touches `a`), and the full body at every site the
  // `_long` twin is. The size tier links a twin only when its general form
  // is not reachable anyway (stdlib-pull.js collapseTwins).
  general({
    __str_concat_raw: ['__str_concat_raw_fresh', '__str_concat_fresh'],
    __str_concat_raw_fresh: ['__str_concat_fresh'],
    __str_concat: ['__str_concat_fresh'],
    __str_concat_raw_fresh_long: ['__str_concat_raw_fresh', '__str_concat_fresh'],
  })
  wat('__str_concat_raw_fresh_long', `(func $__str_concat_raw_fresh_long (param $a i64) (param $b i64) (result f64)
    (local $alen i32) (local $blen i32) (local $total i32) (local $off i32)
    (local.set $alen (call $__str_length (local.get $a)))
    (local.set $blen (call $__str_length (local.get $b)))
    (local.set $total (i32.add (local.get $alen) (local.get $blen)))${allocCopyTail}`)

  wat('__str_replace', `(func $__str_replace (param $str i64) (param $search i64) (param $repl i64) (result f64)
    (local $idx i32) (local $slen i32)
    (local.set $idx (call $__str_indexof (local.get $str) (local.get $search) (i32.const 0)))
    (if (result f64) (i32.lt_s (local.get $idx) (i32.const 0))
      (then (f64.reinterpret_i64 (local.get $str)))
      (else
        (local.set $slen (call $__str_length (local.get $search)))
        (call $__str_concat
          (i64.reinterpret_f64 (call $__str_concat
            (i64.reinterpret_f64 (call $__str_slice (local.get $str) (i32.const 0) (local.get $idx)))
            (local.get $repl)))
          (i64.reinterpret_f64 (call $__str_slice (local.get $str) (i32.add (local.get $idx) (local.get $slen))
            (call $__str_length (local.get $str))))))))`)

  // GetSubstitution (ES2024 22.1.3.19.1): expand `$$`, `$&`, `$\``, `$'`, `$n`,
  // `$nn` and `$<name>` in the replacement for the match [ms, me) of `str`.
  // `gtab` holds `ng` (start, end) i32 pairs for groups 1..ng (start -1 when
  // unmatched); `names` is a jz array of group names by group index, or 0 when
  // the pattern has no named groups (then `$<` is literal).
  wat('__str_subst', `(func $__str_subst (param $str i64) (param $ms i32) (param $me i32) (param $repl i64) (param $gtab i32) (param $ng i32) (param $names i64) (result f64)
    (local $acc f64) (local $i i32) (local $len i32) (local $run i32) (local $c i32) (local $d i32) (local $n i32) (local $k i32) (local $j i32)
    (local $gs i32) (local $ge i32) (local $nlen i32) (local $noff i32)
    (local.set $len (call $__str_length (local.get $repl)))
    (local.set $acc (call $__str_slice (local.get $repl) (i32.const 0) (i32.const 0)))
    (block $done (loop $next
      (br_if $done (i32.ge_s (local.get $i) (local.get $len)))
      (local.set $c (call $__char_at (local.get $repl) (local.get $i)))
      (if (i32.ne (local.get $c) (i32.const 36))
        (then (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $next)))
      (local.set $d (if (result i32) (i32.lt_s (i32.add (local.get $i) (i32.const 1)) (local.get $len))
        (then (call $__char_at (local.get $repl) (i32.add (local.get $i) (i32.const 1)))) (else (i32.const -1))))
      ;; $n: consumed units (0: a literal $); $k: group, or -2 match, -3 prefix, -4 suffix, -5 '$'
      (local.set $n (i32.const 0))
      (local.set $k (i32.const -1))
      (if (i32.eq (local.get $d) (i32.const 36)) (then (local.set $n (i32.const 2)) (local.set $k (i32.const -5))))
      (if (i32.eq (local.get $d) (i32.const 38)) (then (local.set $n (i32.const 2)) (local.set $k (i32.const -2))))
      (if (i32.eq (local.get $d) (i32.const 96)) (then (local.set $n (i32.const 2)) (local.set $k (i32.const -3))))
      (if (i32.eq (local.get $d) (i32.const 39)) (then (local.set $n (i32.const 2)) (local.set $k (i32.const -4))))
      (if (i32.and (i32.ge_s (local.get $d) (i32.const 48)) (i32.le_s (local.get $d) (i32.const 57)))
        (then
          (local.set $k (i32.sub (local.get $d) (i32.const 48)))
          (local.set $j (if (result i32) (i32.lt_s (i32.add (local.get $i) (i32.const 2)) (local.get $len))
            (then (call $__char_at (local.get $repl) (i32.add (local.get $i) (i32.const 2)))) (else (i32.const -1))))
          ;; two digits name a group when 1 <= nn <= ng; else one digit when 1 <= n <= ng; else the $ is literal
          (if (i32.and (i32.ge_s (local.get $j) (i32.const 48)) (i32.le_s (local.get $j) (i32.const 57)))
            (then
              (local.set $j (i32.add (i32.mul (local.get $k) (i32.const 10)) (i32.sub (local.get $j) (i32.const 48))))
              (if (i32.and (i32.ge_s (local.get $j) (i32.const 1)) (i32.le_s (local.get $j) (local.get $ng)))
                (then (local.set $k (local.get $j)) (local.set $n (i32.const 3))))))
          (if (i32.eqz (local.get $n))
            (then (if (i32.and (i32.ge_s (local.get $k) (i32.const 1)) (i32.le_s (local.get $k) (local.get $ng)))
              (then (local.set $n (i32.const 2)))
              (else (local.set $k (i32.const -1))))))))
      (if (i32.and (i32.eq (local.get $d) (i32.const 60)) (i64.ne (local.get $names) (i64.const 0)))
        (then
          (local.set $j (i32.add (local.get $i) (i32.const 2)))
          (block $gt (loop $scan
            (br_if $gt (i32.ge_s (local.get $j) (local.get $len)))
            (br_if $gt (i32.eq (call $__char_at (local.get $repl) (local.get $j)) (i32.const 62)))
            (local.set $j (i32.add (local.get $j) (i32.const 1)))
            (br $scan)))
          (if (i32.lt_s (local.get $j) (local.get $len))
            (then
              (local.set $n (i32.sub (i32.add (local.get $j) (i32.const 1)) (local.get $i)))
              (local.set $k (i32.const 0))
              (local.set $nlen (call $__len (local.get $names)))
              (local.set $noff (call $__ptr_offset (local.get $names)))
              (local.set $gs (i32.const 0))
              (block $found (loop $nl
                (br_if $found (i32.ge_s (local.get $gs) (local.get $nlen)))
                (if (call $__str_eq (i64.load (i32.add (local.get $noff) (i32.shl (local.get $gs) (i32.const 3))))
                      (i64.reinterpret_f64 (call $__str_slice (local.get $repl) (i32.add (local.get $i) (i32.const 2)) (local.get $j))))
                  (then (local.set $k (i32.add (local.get $gs) (i32.const 1))) (br $found)))
                (local.set $gs (i32.add (local.get $gs) (i32.const 1)))
                (br $nl)))))))
      (if (i32.eqz (local.get $n))
        (then (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $next)))
      (local.set $acc (call $__str_concat (i64.reinterpret_f64 (local.get $acc))
        (i64.reinterpret_f64 (call $__str_slice (local.get $repl) (local.get $run) (local.get $i)))))
      (if (i32.eq (local.get $k) (i32.const -5))
        (then (local.set $acc (call $__str_concat (i64.reinterpret_f64 (local.get $acc))
          (i64.reinterpret_f64 (call $__str_slice (local.get $repl) (local.get $i) (i32.add (local.get $i) (i32.const 1))))))))
      (if (i32.eq (local.get $k) (i32.const -2))
        (then (local.set $acc (call $__str_concat (i64.reinterpret_f64 (local.get $acc))
          (i64.reinterpret_f64 (call $__str_slice (local.get $str) (local.get $ms) (local.get $me)))))))
      (if (i32.eq (local.get $k) (i32.const -3))
        (then (local.set $acc (call $__str_concat (i64.reinterpret_f64 (local.get $acc))
          (i64.reinterpret_f64 (call $__str_slice (local.get $str) (i32.const 0) (local.get $ms)))))))
      (if (i32.eq (local.get $k) (i32.const -4))
        (then (local.set $acc (call $__str_concat (i64.reinterpret_f64 (local.get $acc))
          (i64.reinterpret_f64 (call $__str_slice (local.get $str) (local.get $me) (call $__str_length (local.get $str))))))))
      (if (i32.ge_s (local.get $k) (i32.const 1))
        (then
          (local.set $gs (i32.load (i32.add (local.get $gtab) (i32.shl (i32.sub (local.get $k) (i32.const 1)) (i32.const 3)))))
          (local.set $ge (i32.load offset=4 (i32.add (local.get $gtab) (i32.shl (i32.sub (local.get $k) (i32.const 1)) (i32.const 3)))))
          (if (i32.ge_s (local.get $gs) (i32.const 0))
            (then (local.set $acc (call $__str_concat (i64.reinterpret_f64 (local.get $acc))
              (i64.reinterpret_f64 (call $__str_slice (local.get $str) (local.get $gs) (local.get $ge)))))))))
      (local.set $i (i32.add (local.get $i) (local.get $n)))
      (local.set $run (local.get $i))
      (br $next)))
    (call $__str_concat (i64.reinterpret_f64 (local.get $acc))
      (i64.reinterpret_f64 (call $__str_slice (local.get $repl) (local.get $run) (local.get $len)))))`)

  // String search with a replacement carrying `$` patterns: the first
  // occurrence, then every occurrence (positions found in the original string,
  // an empty search matching before every unit and at the end).
  wat('__str_replace_subst', `(func $__str_replace_subst (param $str i64) (param $search i64) (param $repl i64) (result f64)
    (local $idx i32) (local $slen i32)
    (local.set $idx (call $__str_indexof (local.get $str) (local.get $search) (i32.const 0)))
    (if (result f64) (i32.lt_s (local.get $idx) (i32.const 0))
      (then (f64.reinterpret_i64 (local.get $str)))
      (else
        (local.set $slen (call $__str_length (local.get $search)))
        (call $__str_concat
          (i64.reinterpret_f64 (call $__str_concat
            (i64.reinterpret_f64 (call $__str_slice (local.get $str) (i32.const 0) (local.get $idx)))
            (i64.reinterpret_f64 (call $__str_subst (local.get $str) (local.get $idx) (i32.add (local.get $idx) (local.get $slen))
              (local.get $repl) (i32.const 0) (i32.const 0) (i64.const 0)))))
          (i64.reinterpret_f64 (call $__str_slice (local.get $str) (i32.add (local.get $idx) (local.get $slen))
            (call $__str_length (local.get $str))))))))`)
  wat('__str_replaceall_subst', `(func $__str_replaceall_subst (param $str i64) (param $search i64) (param $repl i64) (result f64)
    (local $idx i32) (local $slen i32) (local $pos i32) (local $len i32) (local $prev i32) (local $acc f64)
    (local.set $slen (call $__str_length (local.get $search)))
    (local.set $len (call $__str_length (local.get $str)))
    (local.set $acc (call $__str_slice (local.get $str) (i32.const 0) (i32.const 0)))
    (block $done (loop $next
      (br_if $done (i32.gt_s (local.get $pos) (local.get $len)))
      (local.set $idx (call $__str_indexof (local.get $str) (local.get $search) (local.get $pos)))
      (br_if $done (i32.lt_s (local.get $idx) (i32.const 0)))
      (local.set $acc (call $__str_concat (i64.reinterpret_f64 (local.get $acc))
        (i64.reinterpret_f64 (call $__str_slice (local.get $str) (local.get $prev) (local.get $idx)))))
      (local.set $acc (call $__str_concat (i64.reinterpret_f64 (local.get $acc))
        (i64.reinterpret_f64 (call $__str_subst (local.get $str) (local.get $idx) (i32.add (local.get $idx) (local.get $slen))
          (local.get $repl) (i32.const 0) (i32.const 0) (i64.const 0)))))
      (local.set $prev (i32.add (local.get $idx) (local.get $slen)))
      (local.set $pos (i32.add (local.get $idx) (select (local.get $slen) (i32.const 1) (local.get $slen))))
      (br $next)))
    (call $__str_concat (i64.reinterpret_f64 (local.get $acc))
      (i64.reinterpret_f64 (call $__str_slice (local.get $str) (local.get $prev) (local.get $len)))))`)

  // Every occurrence, positions found in the original string (22.1.3.20): an
  // empty search matches before every unit and at the end.
  wat('__str_replaceall', `(func $__str_replaceall (param $str i64) (param $search i64) (param $repl i64) (result f64)
    (local $idx i32) (local $slen i32) (local $pos i32) (local $len i32) (local $prev i32) (local $acc f64)
    (local.set $slen (call $__str_length (local.get $search)))
    (local.set $len (call $__str_length (local.get $str)))
    (local.set $acc (call $__str_slice (local.get $str) (i32.const 0) (i32.const 0)))
    (block $done (loop $next
      (br_if $done (i32.gt_s (local.get $pos) (local.get $len)))
      (local.set $idx (call $__str_indexof (local.get $str) (local.get $search) (local.get $pos)))
      (br_if $done (i32.lt_s (local.get $idx) (i32.const 0)))
      (local.set $acc (call $__str_concat (i64.reinterpret_f64 (local.get $acc))
        (i64.reinterpret_f64 (call $__str_slice (local.get $str) (local.get $prev) (local.get $idx)))))
      (local.set $acc (call $__str_concat (i64.reinterpret_f64 (local.get $acc)) (local.get $repl)))
      (local.set $prev (i32.add (local.get $idx) (local.get $slen)))
      (local.set $pos (i32.add (local.get $idx) (select (local.get $slen) (i32.const 1) (local.get $slen))))
      (br $next)))
    (call $__str_concat (i64.reinterpret_f64 (local.get $acc))
      (i64.reinterpret_f64 (call $__str_slice (local.get $str) (local.get $prev) (local.get $len)))))`)

  // $limit ≥ 0: honour JS's optional limit arg. 0x7fffffff = "no limit"
  // (sentinel passed by the no-limit call site). limit=0 → []. limit=N → at
  // most N elements; the (N+1)th and later pieces are DISCARDED (not appended
  // as a remainder). Empty separator: split into individual byte-chars, up to
  // $limit chars ("abc".split("") → ["a","b","c"], "".split("") → []).
  // Materialize the String iterator: one element per code point, preserving lone surrogates.
  wat('__str_points', `(func $__str_points (param $s i64) (result f64)
    (local $len i32) (local $i i32) (local $n i32) (local $cp i32) (local $a i32)
    (local.set $len (call $__str_length (local.get $s)))
    (call $__dense_check (local.get $len))
    (local.set $a (call $__alloc_hdr (i32.const 0) (local.get $len)))
    (block $done (loop $next
      (br_if $done (i32.ge_u (local.get $i) (local.get $len)))
      (local.set $cp (i32.trunc_f64_u (call $__codepoint_at (local.get $s) (local.get $i))))
      (f64.store (i32.add (local.get $a) (i32.shl (local.get $n) (i32.const 3))) (call $__codepoint_string (local.get $cp)))
      (local.set $i (i32.add (local.get $i) (select (i32.const 2) (i32.const 1) (i32.gt_u (local.get $cp) (i32.const 65535)))))
      (local.set $n (i32.add (local.get $n) (i32.const 1))) (br $next)))
    (i32.store (i32.sub (local.get $a) (i32.const 8)) (local.get $n))
    (call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0) (local.get $a)))`)

  wat('__str_split', `(func $__str_split (param $str i64) (param $sep i64) (param $limit i32) (result f64)
    (local $slen i32) (local $plen i32) (local $count i32)
    (local $i i32) (local $j i32) (local $match i32)
    (local $arr i32) (local $piece_start i32) (local $piece_idx i32) (local $hitlim i32)
    (local.set $slen (call $__str_length (local.get $str)))
    (local.set $plen (call $__str_length (local.get $sep)))
    ;; limit=0 → empty array
    ;; NOTE: allocation goes through the canonical __alloc_hdr (16-byte
    ;; header: propsPtr@-16, len@-8, cap@-4), NOT a hand-rolled (i32.const
    ;; 8)+N*8 alloc — __dyn_get_t_h's ARRAY branch unconditionally reads the
    ;; propsPtr word at off-16; a short header leaves it aliasing whatever
    ;; memory preceded the allocation, which reads as zero on fresh linear
    ;; memory but not after region-arena's compaction reuses address ranges
    ;; (FOURTH mechanism, .work/evidence.md §Region arena).
    (if (i32.eqz (local.get $limit)) (then
      (return (call $__mkptr (i32.const 1) (i32.const 0) (call $__alloc_hdr (i32.const 0) (i32.const 0))))))
    (if (i32.eqz (local.get $plen)) (then
      ;; Empty-separator: split into individual byte-chars, up to $limit
      (local.set $count (select (local.get $limit) (local.get $slen) (i32.lt_u (local.get $limit) (local.get $slen))))
      (call $__dense_check (local.get $count))
      (local.set $arr (call $__alloc_hdr (local.get $count) (local.get $count)))
      (block $de (loop $le
        (br_if $de (i32.ge_s (local.get $i) (local.get $count)))
        (f64.store (i32.add (local.get $arr) (i32.shl (local.get $i) (i32.const 3)))
          (call $__str_slice (local.get $str) (local.get $i) (i32.add (local.get $i) (i32.const 1))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $le)))
      (return (call $__mkptr (i32.const 1) (i32.const 0) (local.get $arr)))))
    ;; Count pass: tally pieces = separators+1, capped at $limit.
    ;; We stop incrementing count once count reaches $limit (last sep found
    ;; at that point produces piece #limit — a separator *after* piece limit-1,
    ;; meaning we've already found all limit pieces and don't count more).
    (local.set $count (i32.const 1))
    (local.set $i (i32.const 0))
    (block $d1 (loop $l1
      (br_if $d1 (i32.gt_s (local.get $i) (i32.sub (local.get $slen) (local.get $plen))))
      (br_if $d1 (i32.ge_u (local.get $count) (local.get $limit)))
      (local.set $match (i32.const 1))
      (local.set $j (i32.const 0))
      (block $n1 (loop $c1
        (br_if $n1 (i32.ge_s (local.get $j) (local.get $plen)))
        (if (i32.ne (call $__char_at (local.get $str) (i32.add (local.get $i) (local.get $j)))
                    (call $__char_at (local.get $sep) (local.get $j)))
          (then (local.set $match (i32.const 0)) (br $n1)))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br $c1)))
      (if (local.get $match) (then
        (local.set $count (i32.add (local.get $count) (i32.const 1)))
        (local.set $i (i32.add (local.get $i) (local.get $plen)))
        (br $l1)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l1)))
    (call $__dense_check (local.get $count))
    (local.set $arr (call $__alloc_hdr (local.get $count) (local.get $count)))
    (local.set $piece_start (i32.const 0))
    (local.set $piece_idx (i32.const 0))
    (local.set $i (i32.const 0))
    ;; Fill pass: write pieces separated by $sep, up to $count total pieces.
    ;; When a separator is found and piece_idx+1 reaches count, write that
    ;; piece (before the sep) and exit WITHOUT appending the tail — this
    ;; correctly discards the remainder when $limit truncates the result.
    (local.set $hitlim (i32.const 0))
    (block $d2 (loop $l2
      (br_if $d2 (i32.gt_s (local.get $i) (i32.sub (local.get $slen) (local.get $plen))))
      (local.set $match (i32.const 1))
      (local.set $j (i32.const 0))
      (block $n2 (loop $c2
        (br_if $n2 (i32.ge_s (local.get $j) (local.get $plen)))
        (if (i32.ne (call $__char_at (local.get $str) (i32.add (local.get $i) (local.get $j)))
                    (call $__char_at (local.get $sep) (local.get $j)))
          (then (local.set $match (i32.const 0)) (br $n2)))
        (local.set $j (i32.add (local.get $j) (i32.const 1)))
        (br $c2)))
      (if (local.get $match) (then
        (f64.store (i32.add (local.get $arr) (i32.shl (local.get $piece_idx) (i32.const 3)))
          (call $__str_slice (local.get $str) (local.get $piece_start) (local.get $i)))
        (local.set $piece_idx (i32.add (local.get $piece_idx) (i32.const 1)))
        (local.set $i (i32.add (local.get $i) (local.get $plen)))
        (local.set $piece_start (local.get $i))
        ;; If we've emitted all $count pieces, mark limit-hit and stop (discard tail)
        (if (i32.ge_s (local.get $piece_idx) (local.get $count))
          (then (local.set $hitlim (i32.const 1)) (br $d2)))
        (br $l2)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l2)))
    ;; Write tail only when the scan ended naturally (not truncated by limit)
    (if (i32.eqz (local.get $hitlim)) (then
      (f64.store (i32.add (local.get $arr) (i32.shl (local.get $piece_idx) (i32.const 3)))
        (call $__str_slice (local.get $str) (local.get $piece_start) (local.get $slen)))))
    (call $__mkptr (i32.const 1) (i32.const 0) (local.get $arr)))`)

  // Join snapshots length, converts the separator, then reads and converts
  // elements in order. Keep each string once so conversion effects cannot be
  // replayed while sizing/copying, and allocate the result without prefix copies.
  // Array.prototype.join renders null and undefined elements as the empty string.
  wat('__join_elem', `(func $__join_elem (param $v i64) (result i64)
    (select (i64.const ${ptrNanHex(PTR.STRING, LAYOUT.SSO_BIT)}) (local.get $v) (call $__is_nullish (local.get $v))))`)
  wat('__str_join', () => {
    const read = ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx'
    // Built-in conversions only allocate temporaries. A user conversion may
    // publish allocations; shared heaps may have concurrent allocations too.
    const reclaim = !ctx.memory.shared && !ctx.funcs.runtimeRoots.has('__jz_tp_str')
    return `(func $__str_join (param $arr i64) (param $sep i64) (result f64)
    (local $len i32) (local $i i32) (local $parts i32) (local $part i64)
    (local $slen i32) (local $plen i32) (local $total i64) (local $out i32) (local $dst i32)
    (local.set $len (call $__len (local.get $arr)))
    (local.set $sep (if (result i64) (i64.eq (local.get $sep) (i64.const ${UNDEF_NAN}))
      (then (i64.reinterpret_f64 (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${ssoAux(1)}) (i32.const 44))))
      (else (call $__to_str (local.get $sep)))))
    (if (i32.eqz (local.get $len))
      (then (return (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${LAYOUT.SSO_BIT}) (i32.const 0)))))
    (if (i32.eq (local.get $len) (i32.const 1))
      (then (return (f64.reinterpret_i64 (call $__to_str (call $__join_elem
        (i64.reinterpret_f64 (call $${read} (local.get $arr) (i32.const 0)))))))))
    ;; Guard byte-size arithmetic before shifting a word-sized length.
    (if (i32.gt_u (local.get $len) (i32.const 536870910)) (then (unreachable)))
    (local.set $parts (call $__alloc (i32.shl (local.get $len) (i32.const 3))))
    (local.set $slen (call $__str_length (local.get $sep)))
    (local.set $total (i64.mul (i64.extend_i32_u (i32.sub (local.get $len) (i32.const 1)))
      (i64.extend_i32_u (local.get $slen))))
    (loop $convert
      (local.set $part (call $__to_str (call $__join_elem
        (i64.reinterpret_f64 (call $${read} (local.get $arr) (local.get $i))))))
      (i64.store (i32.add (local.get $parts) (i32.shl (local.get $i) (i32.const 3))) (local.get $part))
      (local.set $total (i64.add (local.get $total) (i64.extend_i32_u (call $__str_length (local.get $part)))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br_if $convert (i32.lt_u (local.get $i) (local.get $len))))
    (if (i64.gt_u (local.get $total) (i64.const 2147483640)) (then (unreachable)))
    (local.set $out (call $__alloc (i32.add (i32.const 8) (i32.shl (i32.wrap_i64 (local.get $total)) (i32.const 1)))))
    (i32.store (local.get $out) (i32.const 0))
    (i32.store offset=4 (local.get $out) (i32.wrap_i64 (local.get $total)))
    (local.set $out (i32.add (local.get $out) (i32.const 8)))
    (local.set $dst (local.get $out))
    (local.set $i (i32.const 0))
    (loop $copy
      (local.set $part (i64.load (i32.add (local.get $parts) (i32.shl (local.get $i) (i32.const 3)))))
      (local.set $plen (call $__str_length (local.get $part)))
      (call $__str_copy (local.get $part) (local.get $dst) (local.get $plen))
      (local.set $dst (i32.add (local.get $dst) (i32.shl (local.get $plen) (i32.const 1))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (block $done
      (br_if $done (i32.ge_s (local.get $i) (local.get $len)))
      (call $__str_copy (local.get $sep) (local.get $dst) (local.get $slen))
      (local.set $dst (i32.add (local.get $dst) (i32.shl (local.get $slen) (i32.const 1))))
      (br $copy)))
    ${reclaim ? `(local.set $plen (i32.add (i32.const 8) (i32.shl (i32.wrap_i64 (local.get $total)) (i32.const 1))))
    (memory.copy (local.get $parts) (i32.sub (local.get $out) (i32.const 8)) (local.get $plen))
    (global.set $__heap (i32.add (local.get $parts) (i32.and (i32.add (local.get $plen) (i32.const 7)) (i32.const -8))))
    (local.set $out (i32.add (local.get $parts) (i32.const 8)))` : ''}
    (local.set $part (i64.reinterpret_f64 (call $__sso_norm
      (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${STR_HCACHE_BIT}) (local.get $out)))))
    ${reclaim ? `(if (i64.ne (i64.and (local.get $part) (i64.const ${SSO_BIT_I64})) (i64.const 0))
      (then (global.set $__heap (local.get $parts))))` : ''}
    (f64.reinterpret_i64 (local.get $part)))`
  })

  // Source string copied via __str_copy (handles SSO/heap with memory.copy where possible).
  // Pad fill loops a single tile of pad bytes — hoist pad dispatch out of the byte loop.
  wat('__str_pad', () => `(func $__str_pad (param $str i64) (param $target i32) (param $pad i64) (param $before i32) (result f64)
    (local $slen i32) (local $plen i32) (local $fill i32) (local $off i32) (local $i i32)
    (local $str_off i32) (local $pad_off i32)
    (local $pbits i64) (local $poff i32) (local $psso i32) (local $sp64 i64) (local $sb i32)
    (local.set $slen (call $__str_length (local.get $str)))
    (if (i32.ge_s (local.get $slen) (local.get $target))
      (then (return (f64.reinterpret_i64 (local.get $str)))))
    (local.set $plen (call $__str_length (local.get $pad)))
    (if (i32.eqz (local.get $plen))
      (then (return (f64.reinterpret_i64 (local.get $str)))))
    (if (i32.gt_u (local.get $target) (i32.const ${MAX_STR_UNITS})) (then ${throwWat(ERR.STRING_LENGTH)}))
    (local.set $fill (i32.sub (local.get $target) (local.get $slen)))
    (local.set $off (call $__alloc (i32.add (i32.const 4) (i32.shl (local.get $target) (i32.const 1)))))
    (i32.store (local.get $off) (local.get $target))
    (local.set $off (i32.add (local.get $off) (i32.const 4)))
    (local.set $str_off (select (local.get $fill) (i32.const 0) (local.get $before)))
    (local.set $pad_off (select (i32.const 0) (local.get $slen) (local.get $before)))
    (call $__str_copy (local.get $str) (i32.add (local.get $off) (i32.shl (local.get $str_off) (i32.const 1))) (local.get $slen))
    (local.set $pbits (local.get $pad))
    (local.set $poff (i32.wrap_i64 (i64.and (local.get $pbits) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (local.set $psso (i32.and
      (i32.wrap_i64 (i64.shr_u (local.get $pbits) (i64.const ${LAYOUT.AUX_SHIFT})))
      (i32.const ${LAYOUT.SSO_BIT})))
    (block $d2 (loop $l2
      (br_if $d2 (i32.ge_s (local.get $i) (local.get $fill)))
      (i32.store16 (i32.add (local.get $off) (i32.shl (i32.add (local.get $pad_off) (local.get $i)) (i32.const 1))) (if (result i32) (local.get $psso)
          (then ${ssoCharWat('(local.get $pad)', '(i32.rem_u (local.get $i) (local.get $plen))')})
          (else (i32.load16_u (i32.add (local.get $poff) (i32.shl (i32.rem_u (local.get $i) (local.get $plen)) (i32.const 1)))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l2)))
    ${!ctx.memory.shared ? `
    ;; SSO + reclaim for ≤${MAX_SSO} ASCII results: pack into the pointer and free this pad
    ;; allocation (at heap top) so padStart in a builder loop is allocation-neutral
    ;; — a build at the heap's top stays there and grows where it lies (__sb_room).
    (if (i32.le_u (local.get $target) (i32.const ${MAX_SSO}))
      (then
        (block $heap
          (local.set $i (i32.const 0)) (local.set $sp64 (i64.const 0))
          (loop $pk
            (if (i32.lt_u (local.get $i) (local.get $target))
              (then
                (local.set $sb (i32.load16_u (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1)))))
                (br_if $heap (i32.ge_u (local.get $sb) (i32.const 0x80)))
                (local.set $sp64 (i64.or (local.get $sp64)
                  (i64.shl (i64.extend_i32_u (local.get $sb)) (i64.mul (i64.extend_i32_u (local.get $i)) (i64.const 7)))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $pk))))
          (global.set $__heap (i32.sub (local.get $off) (i32.const 4)))
          (return (f64.reinterpret_i64 (i64.or
            (i64.or
              (i64.const ${ptrNanHex(PTR.STRING, LAYOUT.SSO_BIT)})
              (i64.shl (i64.extend_i32_u (local.get $target)) (i64.const 42)))
            (local.get $sp64)))))))` : ''}
    (call $__mkptr (i32.const ${PTR.STRING}) (i32.const 0) (local.get $off)))`)

  // Base helpers (__sso_char/__str_char/__char_at/__str_length) are referenced
  // from other helpers' WAT bodies and from emit sites; their `stdlibDeps`
  // entries pull them transitively when actually used. No unconditional inc.

  // === Method emitters ===

  // Type-qualified (collide with array: slice, indexOf, includes)
  // String.prototype.toString / .valueOf — both return the receiver per spec
  // (21.1.3.27/28). Typed forms cover the static-string case; generic forms
  // pair with them so the dispatcher can pick a runtime ptr-type branch when
  // the receiver type can't be statically inferred (e.g. a callback param).
  const identityMethod = (value, ...ignored) => withIgnoredArgs(value, ignored, node => asF64(storedValue(node)))
  bind('.string:toString', identityMethod)
  bind('.string:valueOf', identityMethod)
  // Boolean.prototype.toString (ES2024 20.3.3.2): the truth value's name, as `String( b )` answers
  bind('.boolean:toString', (b) => bool(b))
  // Normalization is an identity operation; Unicode normalization tables are not shipped.
  bind('.string:normalize', (str) => asF64(emit(str)))
  // Property keys preserve symbol atoms; every other value takes the shared
  // string-hint conversion, including user toString/valueOf hooks.
  const propertyKey = value => {
    inc('__to_key')
    return typed(['f64.reinterpret_i64', ['call', '$__to_key', asI64(storedValue(value))]], 'f64')
  }
  bind(T + 'key', propertyKey)
  bind('__to_property_key', propertyKey)
  bind('.normalize', (val) => {
    inc('__to_str')
    return typed(['f64.reinterpret_i64', ['call', '$__to_str', asI64(emit(val))]], 'f64')
  })
  const toStringOf = (node) => {
    inc('__to_str')
    return typed(['f64.reinterpret_i64', ['call', '$__to_str', asI64(storedValue(node))]], 'f64')
  }
  bind('.toString', (val, ...ignored) =>
    withIgnoredArgs(val, ignored, node => symbolFork(node, toStringOf) ?? toStringOf(node)))
  // Object.prototype.valueOf returns the receiver (per ES2024 20.1.3.7).
  // Array/Object inherit this; only primitive wrappers (Number/Boolean/String)
  // override to return the primitive — strings already covered by .string:valueOf.
  bind('.valueOf', identityMethod)

  // ToIntegerOrInfinity for a string-method position argument: ToNumber (so
  // string / boolean / null / undefined positions coerce per spec) then trunc.
  // trunc_sat maps NaN→0 and ±∞→±maxint — both clamp correctly downstream.
  // `toNumF64` routes an object position through `valueOf`/`toString`
  // (ToPrimitive), so a throwing method propagates as an abrupt completion.
  const posIndex = (node) => {
    if (node == null) return ['i32.const', 0]
    return asI32Sat(toNumF64(node, emit(node)))
  }
  // Slice copies bytes; slice#view borrows the backing storage only when
  // escape analysis proves that the result cannot outlive its parent.
  const sliceEmitter = (fn) => {
    const handler = (str, ...args) => {
      inc(fn, '__str_length')
      const receiver = asF64(emit(str)), positions = positionArgs(args), t = temp('strRange')
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${t}`, receiver], ...positions.setup,
        ['call', `$${fn}`, ['i64.reinterpret_f64', ['local.get', `$${t}`]], positions.index(0),
          positions.index(1, ['call', '$__str_length', ['i64.reinterpret_f64', ['local.get', `$${t}`]]])]], 'f64')
    }
    handler.argc = 3
    return handler
  }
  bind('.string:slice', sliceEmitter('__str_slice'))
  bind('.string:slice#view', sliceEmitter('__str_slice_view'))

  // String operands share the interpolation conversion: preserve mixed-value
  // identities, with no runtime conversion for proven strings.
  const partStrI64 = (p, v) => toStrI64(p, v ?? argIR(p))
  const searchArg = (search) => partStrI64(search ?? [, undefined])

  bind('.string:indexOf', (str, search, from) => {
    inc('__str_indexof')
    const hay = asI64(emit(str)), ndl = searchArg(search)
    return typed(['f64.convert_i32_s', ['call', '$__str_indexof', hay, ndl, posIndex(from)]], 'f64')
  })

  // String.prototype.lastIndexOf: search from the end, returning the last
  // code-unit offset of `search` in `str` at or before `fromIndex` (or -1).
  // Per spec the `from` default is +∞ (search from the very end), which we
  // map to 0x7fffffff — __str_lastindexof clamps it to hlen-nlen anyway.
  bind('.string:lastIndexOf', (str, search, from) => {
    inc('__str_lastindexof')
    const hay = asI64(emit(str)), ndl = searchArg(search)
    const fromIR = from == null ? ['i32.const', 0x7fffffff] : posIndex(from)
    return typed(['f64.convert_i32_s', ['call', '$__str_lastindexof', hay, ndl, fromIR]], 'f64')
  })

  // String.prototype.{includes,startsWith,endsWith} run IsRegExp(searchString)
  // and throw a TypeError when it is a RegExp. Detect a regex-typed search arg
  // at compile time and lower to a $__jz_err throw.
  const regexpSearchGuard = (search) => {
    if (valTypeOf(search) !== VAL.REGEX) return null
    ctx.runtime.throws = true
    return typed(['block', ['result', 'f64'], ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', errorCodeLiteral(ERR.STRING_SEARCH_REGEX)]]], ['throw', '$__jz_err', ['f64.const', errorCodeLiteral(ERR.STRING_SEARCH_REGEX)]]], 'f64')
  }

  bind('.string:includes', (str, search, from) => {
    const guard = regexpSearchGuard(search); if (guard) return guard
    inc('__str_indexof')
    const hay = asI64(emit(str)), ndl = searchArg(search)
    return typed(['f64.convert_i32_s',
      ['i32.ge_s', ['call', '$__str_indexof', hay, ndl, posIndex(from)], ['i32.const', 0]]], 'f64')
  })

  bind('.substring', sliceEmitter('__str_substring'))

  // .substr(start, length) — Annex B / legacy (B.2.2.1): __str_substr counts a
  // negative start from the end, reads a negative length as empty and stops the
  // end at the length (`start`/`length` saturate through asI32Sat, see
  // .substring above, and their sum never overflows: the end is the length
  // wherever the count reaches past it). An absent length is the rest.
  bind('.substr', (str, start, length) => {
    inc('__str_substr')
    return typed(['call', '$__str_substr', asI64(emit(str)), posIndex(start),
      length != null ? posIndex(length) : ['i32.const', 0x7FFFFFFF]], 'f64')
  })

  // Search args go through ToString per spec — coerce non-string-typed args
  // via __to_str so the underlying code-unit comparison receives an actual string.
  // A position asks the text from it on (`startsWith`), or up to it (`endsWith`, all of it where undefined): 22.1.3.24, 22.1.3.7.
  const stringSearchMethod = (name) => (str, sfx, pos) => {
    const guard = regexpSearchGuard(sfx); if (guard) return guard
    inc(name)
    if (pos === undefined || isUndefinedLiteral(pos)) return typed(['f64.convert_i32_s', ['call', `$${name}`, asI64(emit(str)), searchArg(sfx)]], 'f64')
    inc('__str_substring', '__str_length')
    const text = temp('searched'), part = temp('sought'), at = positionArgs([pos])
    const length = () => ['call', '$__str_length', ['i64.reinterpret_f64', ['local.get', `$${text}`]]]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${text}`, asF64(emit(str))], ['local.set', `$${part}`, ['f64.reinterpret_i64', searchArg(sfx)]], ...at.setup,
      ['f64.convert_i32_s', ['call', `$${name}`,
        ['i64.reinterpret_f64', ['call', '$__str_substring', ['i64.reinterpret_f64', ['local.get', `$${text}`]],
          ...name === '__str_startswith' ? [at.index(0), length()] : [['i32.const', 0], at.index(0, length())]]],
        ['i64.reinterpret_f64', ['local.get', `$${part}`]]]]], 'f64')
  }
  bind('.startsWith', stringSearchMethod('__str_startswith'))
  bind('.endsWith', stringSearchMethod('__str_endswith'))
  bind('.trim', method('__str_trim',       'I'))
  bind('.trimStart', method('__str_trimStart',  'I'))
  bind('.trimEnd', method('__str_trimEnd',    'I'))
  bind('.repeat', method('__str_repeat',     'IN'))
  // Evaluate arguments before converting limit, then separator (even at limit
  // zero). Undefined separates nothing, and limits use ToUint32.
  bind('.split', (str, sep, limit) => {
    if (sep === undefined && limit === undefined) {
      inc('__wrap1')
      return typed(['call', '$__wrap1', asI64(emit(str))], 'f64')
    }
    inc('__str_split')
    if (valTypeOf(sep) === VAL.STRING && !censusMaybeUndefined(sep) && limit === undefined)
      return typed(['call', '$__str_split', asI64(emit(str)), asI64(emit(sep)), ['i32.const', 0x7fffffff]], 'f64')
    inc('__wrap1', '__alloc_hdr')
    const s = temp('sps'), q = temp('spq'), l = temp('spl'), r = temp('spr'), n = tempI32('spn')
    const sv = typed(['local.get', `$${s}`], 'f64')
    const qv = typed(['local.get', `$${q}`], 'f64')
    const lv = typed(['local.get', `$${l}`], 'f64')
    const missing = v => ['i64.eq', asI64(v), ['i64.const', UNDEF_NAN]]
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${s}`, asF64(emit(str))],
      ['local.set', `$${q}`, storedValue(sep ?? [, undefined])],
      ['local.set', `$${l}`, storedValue(limit ?? [, undefined])],
      ['local.set', `$${n}`, limit === undefined ? ['i32.const', 0x7fffffff] :
        ['if', ['result', 'i32'], missing(lv), ['then', ['i32.const', 0x7fffffff]],
          ['else', toInt32(toNumF64(limit, lv))]]],
      // A wasm32 string cannot supply more than INT32_MAX pieces.
      ['if', ['i32.lt_s', ['local.get', `$${n}`], ['i32.const', 0]],
        ['then', ['local.set', `$${n}`, ['i32.const', 0x7fffffff]]]],
      // The temporary is boxed; only strings keep the source carrier unchanged.
      ['local.set', `$${r}`, ['f64.reinterpret_i64', toStrI64(valTypeOf(sep) === VAL.STRING ? sep : q, qv)]],
      ['if', ['result', 'f64'], ['i32.eqz', ['local.get', `$${n}`]],
        ['then', mkPtrIR(PTR.ARRAY, 0, ['call', '$__alloc_hdr', ['i32.const', 0], ['i32.const', 0]])],
        ['else', ['if', ['result', 'f64'], missing(qv),
          ['then', ['call', '$__wrap1', asI64(sv)]],
          ['else', ['call', '$__str_split', asI64(sv), ['i64.reinterpret_f64', ['local.get', `$${r}`]], ['local.get', `$${n}`]]]]]]], 'f64')
  })

  // replace(search, replacement) and replaceAll, `search` a text (a pattern's go to the regex module). A function is
  // called for each match with the match, its offset and the string (ES 22.1.3.19, 22.1.3.20).
  const replaceCall = (all) => (str, search, fn) => {
    inc('__str_indexof', '__str_slice', '__str_concat', '__str_length', '__to_str')
    const s = temp('rps'), q = temp('rpq'), f = temp('rpf'), acc = temp('rpa')
    const at = tempI32('rpi'), size = tempI32('rpm'), from = tempI32('rpe'), next = tempI32('rpn')
    const get = n => typed(['local.get', `$${n}`], 'f64'), int = n => ['local.get', `$${n}`]
    const slice = (a, b) => typed(['call', '$__str_slice', asI64(get(s)), a, b], 'f64')
    const add = v => ['local.set', `$${acc}`, ['call', '$__str_concat', asI64(get(acc)), v]]
    const find = pos => ['local.tee', `$${at}`, ['call', '$__str_indexof', asI64(get(s)), asI64(get(q)), pos]]
    const missed = pos => ['i32.lt_s', find(pos), ['i32.const', 0]]
    const put = [
      add(asI64(slice(int(from), int(at)))),
      add(['call', '$__to_str', asI64(ctx.closure.hand(get(f), [slice(int(at), ['i32.add', int(at), int(size)]),
        typed(['f64.convert_i32_s', int(at)], 'f64'), get(s)]))]),
      ['local.set', `$${from}`, ['i32.add', int(at), int(size)]],
    ]
    const rest = add(asI64(slice(int(from), ['call', '$__str_length', asI64(get(s))])))
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${s}`, asF64(emit(str))],
      ['local.set', `$${q}`, ['f64.reinterpret_i64', searchArg(search)]],
      ['local.set', `$${f}`, storedValue(fn)],
      ['local.set', `$${size}`, ['call', '$__str_length', asI64(get(q))]],
      ['local.set', `$${from}`, ['i32.const', 0]],
      ['if', ['result', 'f64'], missed(['i32.const', 0]),
        ['then', get(s)],
        ['else',
          ['local.set', `$${acc}`, slice(['i32.const', 0], ['i32.const', 0])],
          ...(!all ? put : [['block', '$done', ['loop', '$next', ...put,
            // the next search starts a unit past an empty match, and none starts past the end
            ['local.set', `$${next}`, ['i32.add', int(at), ['select', int(size), ['i32.const', 1], int(size)]]],
            ['br_if', '$done', ['i32.gt_s', int(next), ['call', '$__str_length', asI64(get(s))]]],
            ['br_if', '$next', ['i32.eqz', missed(int(next))]]]]]),
          rest, get(acc)]]], 'f64')
  }
  // A replacement that is not a `$`-free literal may carry GetSubstitution
  // patterns: the pattern-aware kernel expands them per occurrence. The search
  // and the replacement are strings here (__str_indexof converts neither).
  const replaceText = (plain, patterns) => (str, search, repl) => {
    const kernel = replacementHasPatterns(repl) ? patterns : plain
    inc(kernel)
    return typed(['call', `$${kernel}`, asI64(emit(str)), searchArg(search), searchArg(repl)], 'f64')
  }
  bind('.replace', (str, search, repl) => replaceWith(str, search, repl, replaceCall(false), replaceText('__str_replace', '__str_replace_subst')))
  bind('.replaceAll', (str, search, repl) => replaceWith(str, search, repl, replaceCall(true), replaceText('__str_replaceall', '__str_replaceall_subst')))

  const caseMethod = (lo, hi, delta) => (str) => {
    inc('__str_case')
    return typed(['call', '$__str_case', asI64(emit(str)), ['i32.const', lo], ['i32.const', hi], ['i32.const', delta]], 'f64')
  }
  bind('.toUpperCase', caseMethod(97, 122, -32))
  const _toLowerCase = caseMethod(65, 90, 32)
  bind('.toLowerCase', _toLowerCase)

  // Locale-specific casing needs ICU/CLDR data. jz intentionally has no
  // runtime, so this follows the existing ASCII-only lowercase helper and
  // ignores optional locale arguments.
  bind('.toLocaleLowerCase', _toLowerCase)

  const padMethod = (start) => (str, len, pad) => {
    inc('__str_pad')
    const space = () => ['i64.reinterpret_f64', mkPtrIR(PTR.STRING, ssoAux(1), 32)]
    // Proven strings need no fill conversion. Keep the ordinary literal path
    // compact; the kernel itself checks whether any padding is needed.
    const lk = valTypeOf(len)
    if ((len === undefined || lk === VAL.NUMBER || lk === VAL.BOOL) &&
        (pad === undefined || valTypeOf(pad) === VAL.STRING && !censusMaybeUndefined(pad)))
      return typed(['call', '$__str_pad', asI64(emit(str)),
        asI32Sat(toNumF64(len ?? [, undefined], emit(len ?? [, undefined]))),
        pad === undefined ? space() : asI64(emit(pad)), ['i32.const', start]], 'f64')
    inc('__str_length')
    const s = temp('pds'), l = temp('pdl'), p = temp('pdp'), n = tempI32('pdn')
    const get = name => typed(['local.get', `$${name}`], 'f64')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${s}`, asF64(emit(str))],
      ['local.set', `$${l}`, storedValue(len ?? [, undefined])],
      ['local.set', `$${p}`, storedValue(pad ?? [, undefined])],
      ['local.set', `$${n}`, asI32Sat(toNumF64(
        valTypeOf(len) === VAL.NUMBER && !hasAmbiguousBoolMerge(len) ? len : l, get(l)))],
      ['if', ['result', 'f64'],
        ['i32.le_s', ['local.get', `$${n}`], ['call', '$__str_length', asI64(get(s))]],
        ['then', get(s)],
        ['else', ['call', '$__str_pad', asI64(get(s)), ['local.get', `$${n}`],
          ['if', ['result', 'i64'], ['i64.eq', asI64(get(p)), ['i64.const', UNDEF_NAN]],
            ['then', space()], ['else', toStrI64(p, get(p))]], ['i32.const', start]]]]], 'f64')
  }
  bind('.padStart', padMethod(1))
  bind('.padEnd', padMethod(0))

  // Code-unit ordering only; locale-aware collation tables are not shipped.
  bind('.localeCompare', (str, other) => {
    inc('__str_cmp')
    return typed(['call', '$__str_cmp', asI64(emit(str)), searchArg(other)], 'i32')
  })

  bind('.string:concat', (str, ...others) => ctx.core.emit.strcat(str, ...others))

  bind('strcat', (...parts) => {
    if (!parts.length) return mkPtrIR(PTR.STRING, LAYOUT.SSO_BIT, 0)
    if (parts.length === 1) return typed(['f64.reinterpret_i64', partStrI64(parts[0])], 'f64')
    inc('__alloc', '__mkptr', '__sso_norm')

    // LITERAL ASCII parts (the serializer separators: ',', '\n', 'x=' …) carry their
    // bytes and length at compile time: no value temp, no __str_length call, no
    // __str_copy call — the length const-folds into the total and the bytes store
    // directly at dst (grouped 4/2/1-wide). Profiled on strbuild: the copy+len
    // calls on 1-6 byte parts were 38.7% of the row — pure call overhead.
    const litBytes = (p) => {
      if (!Array.isArray(p) || p[0] !== 'str' || typeof p[1] !== 'string' || p[1].length === 0) return null
      const s = p[1]
      for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) > 0x7f) return null
      return s
    }
    const lits = parts.map(litBytes)

    const vals = [], nums = []
    const lens = parts.map((_, i) => lits[i] != null ? null : tempI32('sl'))
    const total = tempI32('st')
    const off = tempI32('so')
    const dst = tempI32('sd')
    const ir = []
    let litTotal = 0

    for (let i = 0; i < parts.length; i++) {
      if (lits[i] != null) { litTotal += lits[i].length; continue }
      const vt = valTypeOf(parts[i])
      // argIR (not emit): an ambiguous BOOL∪NUMBER merge (.work/archive/todo.md
      // §deletion-sweep) must come back f64-typed (emitIdentitySafe) so the i32-
      // PROVEN fast-path check below structurally can't fire on it — that
      // check is an IR-shape test, so this alone fixes it, no extra guard.
      const v = vt === VAL.BOOL ? null : argIR(parts[i])
      // i32-PROVEN part (exactly toStrI64's __i32_to_str class): keep the raw value,
      // not a temp string — __ilen joins the total and __itoa_sn renders the digits
      // directly at dst in that width. Drops the per-number __i32_to_str
      // (alloc+itoa+mkstr), __str_length and __str_copy — the whole temp-string round trip.
      if ((vt === VAL.NUMBER || vt == null) && v.type === 'i32' && v.ptrKind == null) {
        inc('__ilen', '__itoa_sn')
        nums[i] = tempI32('sn')
        ir.push(['local.set', `$${nums[i]}`, v])
        ir.push(['local.set', `$${lens[i]}`, ['call', '$__ilen', ['local.get', `$${nums[i]}`]]])
        continue
      }
      inc('__str_length', '__str_copy')
      vals[i] = temp('s')
      ir.push(['local.set', `$${vals[i]}`, ['f64.reinterpret_i64', partStrI64(parts[i], v)]])
      ir.push(['local.set', `$${lens[i]}`, ['call', '$__str_length', ['i64.reinterpret_f64', ['local.get', `$${vals[i]}`]]]])
    }
    ir.push(['local.set', `$${total}`, ['i32.const', litTotal]])
    for (const len of lens) if (len != null)
      ir.push(['local.set', `$${total}`, ['i32.add', ['local.get', `$${total}`], ['local.get', `$${len}`]]])
    // [hash=0 u32][len u32][bytes] + STR_HCACHE_BIT, allocCopyTail's layout: a
    // built name keyed repeatedly hashes once, then reads its cell.
    const alloc = [
      ['local.set', `$${off}`, ['call', '$__alloc', ['i32.add', ['i32.const', 8], ['i32.shl', ['local.get', `$${total}`], ['i32.const', 1]]]]],
      ['i32.store', ['local.get', `$${off}`], ['i32.const', 0]],
      ['i32.store', ['i32.add', ['local.get', `$${off}`], ['i32.const', 4]], ['local.get', `$${total}`]],
      ['local.set', `$${off}`, ['i32.add', ['local.get', `$${off}`], ['i32.const', 8]]],
      ['local.set', `$${dst}`, ['local.get', `$${off}`]],
    ]
    const dstAt = (k) => k ? ['i32.add', ['local.get', `$${dst}`], ['i32.const', k * 2]] : ['local.get', `$${dst}`]
    for (let i = 0; i < parts.length; i++) {
      if (lits[i] != null) {
        const s = lits[i]
        // Keep short separators inline; long fragments share the literal pool
        // instead of growing code by one store per two UTF-16 units.
        if (s.length > 32) {
          alloc.push(['memory.copy', ['local.get', `$${dst}`],
            asPtrOffset(emit(parts[i]), VAL.STRING), ['i32.const', s.length * 2]])
        } else {
          let k = 0
          for (; k + 2 <= s.length; k += 2)
            alloc.push(['i32.store', dstAt(k), ['i32.const',
              (s.charCodeAt(k) | (s.charCodeAt(k + 1) << 16)) | 0]])
          if (k < s.length) alloc.push(['i32.store16', dstAt(k), ['i32.const', s.charCodeAt(k)]])
        }
        alloc.push(['local.set', `$${dst}`, ['i32.add', ['local.get', `$${dst}`], ['i32.const', s.length * 2]]])
        continue
      }
      if (nums[i] != null) {
        // digits render at dst in the width $lens[i] took; that width advances it
        alloc.push(['call', '$__itoa_sn', ['local.get', `$${nums[i]}`], ['local.get', `$${dst}`], ['local.get', `$${lens[i]}`]])
        alloc.push(['local.set', `$${dst}`, ['i32.add', ['local.get', `$${dst}`], ['i32.shl', ['local.get', `$${lens[i]}`], ['i32.const', 1]]]])
        continue
      }
      alloc.push(['call', '$__str_copy', ['i64.reinterpret_f64', ['local.get', `$${vals[i]}`]], ['local.get', `$${dst}`], ['local.get', `$${lens[i]}`]])
      alloc.push(['local.set', `$${dst}`, ['i32.add', ['local.get', `$${dst}`], ['i32.shl', ['local.get', `$${lens[i]}`], ['i32.const', 1]]]])
    }
    // ≤6-ASCII template results (`\`$\${n}\`` name-building) must SSO-normalize —
    // the module invariant; a leaked short heap string breaks bare-i64.eq ===.
    alloc.push(['call', '$__sso_norm',
      ['call', '$__mkptr', ['i32.const', PTR.STRING], ['i32.const', STR_HCACHE_BIT], ['local.get', `$${off}`]]])
    // A non-empty literal or a number part (≥1 digit) proves the result non-empty —
    // skip the empty-total branch entirely.
    ir.push(litTotal > 0 || nums.some(t => t != null)
      ? ['block', ['result', 'f64'], ...alloc]
      : ['if', ['result', 'f64'], ['i32.eqz', ['local.get', `$${total}`]],
          ['then', mkPtrIR(PTR.STRING, LAYOUT.SSO_BIT, 0)],
          ['else', ['block', ['result', 'f64'], ...alloc]]])
    return typed(['block', ['result', 'f64'], ...ir], 'f64')
  })

  // Shared: `$iLocal` in `[0, lenIR)` → a 1-byte SSO string of the char at that
  // index; otherwise `oobIR`. Without the bounds check `__char_at` returns 0 for an
  // out-of-range index, which would wrap to a bogus `"\x00"` string (charAt → "",
  // at → undefined). `sLocal` is the receiver as an f64 local.
  const charAtOr = (sLocal, iLocal, lenIR, oobIR) => (
    inc('__char_unit'),
    ['if', ['result', 'f64'],
      ['i32.and',
        ['i32.ge_s', ['local.get', iLocal], ['i32.const', 0]],
        ['i32.lt_s', ['local.get', iLocal], lenIR]],
      // __char_at yields a code unit (≥0x80 for non-ASCII heap strings) → __char_unit
      // builds an SSO byte when ASCII, else a heap 1-byte string.
      ['then', ['call', '$__char_unit',
        ['call', '$__char_at', ['i64.reinterpret_f64', ['local.get', sLocal]], ['local.get', iLocal]]]],
      ['else', oobIR]])
  const emptyStr = mkPtrIR(PTR.STRING, LAYOUT.SSO_BIT, 0)

  // .charAt(i) → 1-char string at index i, or "" when out of range (JS spec: no
  // negative-index wraparound — a negative or >=length index yields "").
  bind('.charAt', (str, idx) => {
    inc('__char_at', '__str_length')
    const s = temp('cs'), i = tempI32('ci')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${s}`, asF64(emit(str))],
      ['local.set', `$${i}`, posIndex(idx)],
      charAtOr(`$${s}`, `$${i}`,
        ['call', '$__str_length', ['i64.reinterpret_f64', ['local.get', `$${s}`]]], emptyStr)], 'f64')
  })

  // .charCodeAt(i) → the UTF-16 unit at `i`, or NaN
  // when `i` is out of range (`i < 0 || i >= length`). Result is f64 because
  // NaN is not representable as i32 — an i32 `0` sentinel for OOB silently
  // miscompiles any reader that distinguishes 0 from NaN, e.g. the parser hot
  // loop `while ((cc = s.charCodeAt(i++)) <= 32) {}` would never terminate
  // (`0 <= 32` is true, `NaN <= 32` is false). The narrower may re-narrow the
  // result to i32 where it can prove the index in-bounds.
  bind('.charCodeAt', (str, idx) =>
    typed(ctx.abi.string.ops.charCodeAt(asF64(emit(str)), posIndex(idx), ctx, true), 'f64'))

  // Read one code point at a unit index; isolated surrogates remain unchanged.
  wat('__codepoint_at', `(func $__codepoint_at (param $s i64) (param $i i32) (result f64)
    (local $len i32) (local $a i32) (local $b i32)
    (local.set $len (call $__str_length (local.get $s)))
    (if (i32.ge_u (local.get $i) (local.get $len)) (then (return (f64.const nan:${UNDEF_NAN}))))
    (local.set $a (call $__char_at (local.get $s) (local.get $i)))
    (if (i32.and (i32.lt_u (i32.sub (local.get $a) (i32.const 55296)) (i32.const 1024))
          (i32.lt_u (i32.add (local.get $i) (i32.const 1)) (local.get $len)))
      (then
        (local.set $b (call $__char_at (local.get $s) (i32.add (local.get $i) (i32.const 1))))
        (if (i32.lt_u (i32.sub (local.get $b) (i32.const 56320)) (i32.const 1024))
          (then (return (f64.convert_i32_u (i32.add (i32.const 65536)
            (i32.add (i32.shl (i32.sub (local.get $a) (i32.const 55296)) (i32.const 10))
                     (i32.sub (local.get $b) (i32.const 56320))))))))))
    (f64.convert_i32_u (local.get $a)))`)
  bind('.codePointAt', (str, idx) => {
    inc('__codepoint_at')
    return typed(['call', '$__codepoint_at', asI64(emit(str)), posIndex(idx)], 'f64')
  })

  // (a Number that is there goes to the Number formatter: ir/coerce.js toStrI64)
  const stringOf = (value) => fromI64(toStrI64(value, argIR(value)))
  // `String(symbol)` is its descriptive string, where ToString throws (ECMA-262 22.1.1.1 step 2a).
  bind('String', (value) => value === undefined ? emit(['str', ''])
    : symbolFork(value, stringOf) ?? stringOf(value))

  // 1-byte string from a raw byte: SSO when ASCII (<0x80, fits the 7-bit codec),
  // else a heap 1-byte string (the 7-bit SSO can't represent bytes ≥0x80).
  wat('__char_unit', `(func $__char_unit (param $b i32) (result f64)
    (local $off i32)
    (local.set $b (i32.and (local.get $b) (i32.const 65535)))
    (if (result f64) (i32.lt_u (local.get $b) (i32.const 0x80))
      (then (call $__mkptr (i32.const ${PTR.STRING}) (i32.const ${ssoAux(1)}) (local.get $b)))
      (else
        (local.set $off (call $__alloc (i32.const 8)))
        (i32.store (local.get $off) (i32.const 1))
        (i32.store16 offset=4 (local.get $off) (local.get $b))
        (call $__mkptr (i32.const ${PTR.STRING}) (i32.const 0) (i32.add (local.get $off) (i32.const 4))))))`)

  // Normalize a fresh plain-heap STRING to SSO when its content is ≤${MAX_SSO} ASCII
  // bytes — the epilogue every string PRODUCER that hand-writes heap bytes (number/
  // JSON/URI formatting, byte decode, repeat) routes through to uphold the module
  // invariant. Non-STRING values, SSO, slices, long or non-ASCII strings pass through
  // untouched. Pure loads, no calls — cheap enough for every producer return.
  wat('__sso_norm', `(func $__sso_norm (param $s f64) (result f64)
    (local $b i64) (local $len i32) (local $off i32) (local $i i32) (local $c i32) (local $sp i64)
    (local.set $b (i64.reinterpret_f64 (local.get $s)))
    ;; plain heap STRING only: tag=STRING, SSO/SLICE clear, header present
    (if (i32.eqz (i32.and
          (i32.eq
            (i32.wrap_i64 (i64.and (i64.shr_u (local.get $b) (i64.const ${LAYOUT.TAG_SHIFT})) (i64.const ${LAYOUT.TAG_MASK})))
            (i32.const ${PTR.STRING}))
          (i32.and
            (f64.ne (local.get $s) (local.get $s))
            (i64.eqz (i64.and (local.get $b) (i64.const ${SSO_SLICE_I64}))))))
      (then (return (local.get $s))))
    (local.set $off (i32.wrap_i64 (i64.and (local.get $b) (i64.const ${LAYOUT.OFFSET_MASK}))))
    (if (i32.lt_u (local.get $off) (i32.const 4)) (then (return (local.get $s))))
    (local.set $len (i32.load (i32.sub (local.get $off) (i32.const 4))))
    (if (i32.gt_u (local.get $len) (i32.const ${MAX_SSO})) (then (return (local.get $s))))
    ${lean ? `(return (call $__sso_fresh (local.get $b) (local.get $len)))` : `(local.set $sp (i64.const 0))
    (block $spill
      (block $d (loop $l
        (br_if $d (i32.ge_u (local.get $i) (local.get $len)))
        (local.set $c (i32.load16_u (i32.add (local.get $off) (i32.shl (local.get $i) (i32.const 1)))))
        (br_if $spill (i32.ge_u (local.get $c) (i32.const 0x80)))
        (local.set $sp (i64.or (local.get $sp)
          (i64.shl (i64.extend_i32_u (local.get $c)) (i64.mul (i64.extend_i32_u (local.get $i)) (i64.const 7)))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $l)))
      (return (f64.reinterpret_i64 (i64.or
        (i64.or
          (i64.const ${ptrNanHex(PTR.STRING, LAYOUT.SSO_BIT)})
          (i64.shl (i64.extend_i32_u (local.get $len)) (i64.const 42)))
        (local.get $sp)))))`}
    (local.get $s))`)
  // A plain heap string of `$n` units, made here, in its canonical form (size tier).
  wat('__sso_fresh', `(func $__sso_fresh (param $s i64) (param $n i32) (result f64)
    (local $p i64)
    (if (i32.le_u (local.get $n) (i32.const ${MAX_SSO}))
      (then (if (i64.ne (local.tee $p (call $__sso_pack (local.get $s) (local.get $s) (local.get $n) (local.get $n))) (i64.const 0))
        (then (return (f64.reinterpret_i64 (local.get $p)))))))
    (f64.reinterpret_i64 (local.get $s)))`)
  // The size tier's one pack of up to ${MAX_SSO} units, `$a`'s first `$alen` then
  // `$b`'s: the inline string, or 0 at a unit past ASCII.
  wat('__sso_pack', `(func $__sso_pack (param $a i64) (param $b i64) (param $alen i32) (param $total i32) (result i64)
    (local $i i32) (local $c i32) (local $sp i64)
    (block $spill
      (loop $l
        (if (i32.lt_u (local.get $i) (local.get $total))
          (then
            (local.set $c (if (result i32) (i32.lt_u (local.get $i) (local.get $alen))
              (then (call $__char_at (local.get $a) (local.get $i)))
              (else (call $__char_at (local.get $b) (i32.sub (local.get $i) (local.get $alen))))))
            (br_if $spill (i32.ge_u (local.get $c) (i32.const 0x80)))
            (local.set $sp (i64.or (local.get $sp)
              (i64.shl (i64.extend_i32_u (local.get $c)) (i64.mul (i64.extend_i32_u (local.get $i)) (i64.const 7)))))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $l))))
      (return (i64.or
        (i64.or
          (i64.const ${ptrNanHex(PTR.STRING, LAYOUT.SSO_BIT)})
          (i64.shl (i64.extend_i32_u (local.get $total)) (i64.const 42)))
        (local.get $sp))))
    (i64.const 0))`)

  // Evaluate arguments first, then coerce from left to right. UTF-16 units
  // are retained exactly (ToUint16 is ToInt32's low half); code points above
  // the BMP emit a surrogate pair.
  const fromCodes = (codes, charCodes) => {
    if (!codes.length) return emit(['str', ''])
    const make = charCodes ? '__char_unit' : '__codepoint_string'
    inc(make)
    if (!charCodes) { inc('__codePoint_value'); ctx.runtime.throws = true }
    const unit = (ir) => charCodes
      ? ['i32.and', toInt32(ir), ['i32.const', 65535]]
      : ['call', '$__codePoint_value', ir]
    // A spread (`String.fromCodePoint(...bytes)`): the arguments land in one
    // array, every spread expanded, then each converts in turn.
    if (codes.some(c => Array.isArray(c) && c[0] === '...')) {
      inc('__str_concat_raw', '__len', '__typed_idx')
      const list = temp('cl'), out = temp('cls'), n = tempI32('cln'), i = tempI32('cli')
      const at = typed(['call', '$__typed_idx', ['i64.reinterpret_f64', ['local.get', `$${list}`]], ['local.get', `$${i}`]], 'f64')
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${list}`, asF64(emit(['[', ...codes]))],
        ['local.set', `$${n}`, ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${list}`]]]],
        ['local.set', `$${out}`, asF64(emit(['str', '']))],
        ...walk(i, ['local.get', `$${n}`], [
          ['local.set', `$${out}`, ['call', '$__str_concat_raw', ['i64.reinterpret_f64', ['local.get', `$${out}`]],
            ['i64.reinterpret_f64', ['call', `$${make}`, unit(toNumF64(null, at))]]]]]),
        ['local.get', `$${out}`]], 'f64')
    }
    const one = (node, ir) => ['call', `$${make}`, unit(toNumF64(node, ir))]
    // (a code the range holds to ASCII is the one inline unit: no test, no heap arm)
    const r = charCodes && codes.length === 1 ? intExprRange(codes[0]) : null
    if (r && r[0] >= 0 && r[1] < 0x80) return mkPtrIR(PTR.STRING, ssoAux(1), toInt32(toNumF64(codes[0], emit(codes[0]))))
    if (codes.length === 1) return typed(one(codes[0], emit(codes[0])), 'f64')
    inc('__str_concat_raw')
    const raw = codes.map(() => temp('cu'))
    const body = codes.map((node, i) => ['local.set', `$${raw[i]}`, asF64(emit(node))])
    let value = one(codes[0], typed(['local.get', `$${raw[0]}`], 'f64'))
    for (let i = 1; i < codes.length; i++) value = ['call', '$__str_concat_raw',
      ['i64.reinterpret_f64', value],
      ['i64.reinterpret_f64', one(codes[i], typed(['local.get', `$${raw[i]}`], 'f64'))]]
    return typed(['block', ['result', 'f64'], ...body, value], 'f64')
  }
  bind('String.fromCharCode', (...codes) => fromCodes(codes, true))
  bind('String.fromCodePoint', (...codes) => fromCodes(codes, false))

  // String.fromCodePoint(cp) → one unit or a surrogate pair.
  // Param is f64 (already ToNumber-coerced); throws RangeError ($__jz_err) when
  // the value is not an integer in [0, 0x10FFFF] (22.1.2.2 step 5.d).
  wat('__codePoint_value', `(func $__codePoint_value (param $cpf f64) (result i32)
    (if (i32.or
          (i32.or
            (f64.ne (f64.trunc (local.get $cpf)) (local.get $cpf))
            (f64.lt (local.get $cpf) (f64.const 0)))
          (f64.gt (local.get $cpf) (f64.const 0x10FFFF)))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.FROM_CODE_POINT_RANGE)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.FROM_CODE_POINT_RANGE)}))))
    (i32.trunc_sat_f64_s (local.get $cpf)))`)

  wat('__codepoint_string', `(func $__codepoint_string (param $cp i32) (result f64)
    (local $off i32)
    (if (i32.lt_u (local.get $cp) (i32.const 65536))
      (then (return (call $__char_unit (local.get $cp)))))
    (local.set $off (call $__alloc (i32.const 8)))
    (i32.store (local.get $off) (i32.const 2))
    (local.set $cp (i32.sub (local.get $cp) (i32.const 65536)))
    (i32.store16 offset=4 (local.get $off) (i32.add (i32.const 55296) (i32.shr_u (local.get $cp) (i32.const 10))))
    (i32.store16 offset=6 (local.get $off) (i32.add (i32.const 56320) (i32.and (local.get $cp) (i32.const 1023))))
    (call $__mkptr (i32.const ${PTR.STRING}) (i32.const 0) (i32.add (local.get $off) (i32.const 4))))`)

  registerUri()

  // .at(i) → 1-char string at index i with negative-index support, or undefined
  // when out of range (JS spec: `i += length` for negative, then OOB → undefined).
  bind('.string:at', (str, idx) => {
    inc('__char_at', '__str_length')
    const t = tempI32('at'), s = temp('as'), len = tempI32('al')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${s}`, asF64(emit(str))],
      ['local.set', `$${len}`, ['call', '$__str_length', ['i64.reinterpret_f64', ['local.get', `$${s}`]]]],
      // ToIntegerOrInfinity position arg (22.1.3.1 step 3) — asI32Sat, not asI32: an
      // Infinity index must saturate to INT32_MAX (charAtOr's `t<len` check then correctly
      // rejects it) instead of asI32's wrap-to -1 (treated as a valid negative index,
      // resolving to len-1 — confirmed live, `"hello".at(Infinity)` returned "o" instead
      // of undefined). -Infinity was ALSO broken the same way: asI32(-Infinity) wraps to
      // 0 (not negative, so the `t+=len` adjustment below never fires) — `"hello".
      // at(-Infinity)` returned "h" instead of undefined. asI32Sat(-Infinity)=INT32_MIN
      // fixes both directions: it IS negative, so `t+=len` fires and leaves it deeply
      // negative, correctly failing charAtOr's `t>=0` check.
      ['local.set', `$${t}`, posIndex(idx)],
      // Negative index: t += length
      ['if', ['i32.lt_s', ['local.get', `$${t}`], ['i32.const', 0]],
        ['then', ['local.set', `$${t}`, ['i32.add', ['local.get', `$${t}`], ['local.get', `$${len}`]]]]],
      charAtOr(`$${s}`, `$${t}`, ['local.get', `$${len}`],
        ['f64.reinterpret_i64', ['i64.const', UNDEF_NAN]])], 'f64')
  })

  // .search(str) → indexOf (same as indexOf for string args)
  bind('.search', (str, search) => {
    inc('__str_indexof')
    return typed(['f64.convert_i32_s', ['call', '$__str_indexof', asI64(emit(str)), searchArg(search), ['i32.const', 0]]], 'f64')
  })

  // .match(str) → [match] array if found, null if not
  // For string args, returns single-element array with the matched substring
  bind('.match', (str, search) => {
    inc('__str_indexof', '__str_slice', '__wrap1')
    const s = temp('ms'), q = temp('mq'), idx = tempI32('mi')
    // indexOf, then if >= 0, create 1-element array with the match slice
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${s}`, asF64(emit(str))],
      ['local.set', `$${q}`, ['f64.reinterpret_i64', searchArg(search)]],
      ['local.set', `$${idx}`, ['call', '$__str_indexof', ['i64.reinterpret_f64', ['local.get', `$${s}`]], ['i64.reinterpret_f64', ['local.get', `$${q}`]], ['i32.const', 0]]],
      ['if', ['result', 'f64'], ['i32.lt_s', ['local.get', `$${idx}`], ['i32.const', 0]],
        ['then', ['f64.const', `nan:${NULL_NAN}`]],
        ['else',
          // Build 1-element array containing the search string
          ['call', '$__wrap1',
            ['i64.reinterpret_f64',
              ['call', '$__str_slice', ['i64.reinterpret_f64', ['local.get', `$${s}`]],
                ['local.get', `$${idx}`],
                ['i32.add', ['local.get', `$${idx}`], ['call', '$__str_length', ['i64.reinterpret_f64', ['local.get', `$${q}`]]]]]]]]]], 'f64')
  })

  // __wrap1(val: i64) → f64 — create 1-element array [val], with the header
  // every array has (its property word read by every named-property path)
  wat('__wrap1', `(func $__wrap1 (param $val i64) (result f64)
    (local $off i32)
    (local.set $off (call $__alloc_hdr (i32.const 1) (i32.const 1)))
    (i64.store (local.get $off) (local.get $val))
    (call $__mkptr (i32.const ${PTR.ARRAY}) (i32.const 0) (local.get $off)))`)

  registerEncoding()

  registerBase64()
}
