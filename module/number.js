/**
 * Number module — toString, toFixed, toPrecision, toExponential, String().
 *
 * Core: __ftoa(f64, precision, mode) → f64 (NaN-boxed string pointer).
 * Modes: 0=default (shortest repr), 1=fixed (toFixed).
 * Uses integer-based digit extraction to avoid float drift.
 * Static string table at address 0 for NaN, Infinity, etc.
 *
 * Number formatters own one private digit buffer and call no user code while filling it. Shared
 * heaps keep the copy, since another instance may allocate concurrently.
 *
 * @module number
 */

import print from 'watr/print'
import { typed, asF64, asI32, asI64, toI32, toNumF64, toStrI64, TO_PRIMITIVE, NULL_NAN, UNDEF_NAN, FALSE_NAN, TRUE_NAN, temp, tempI32, tempI64, ptrTypeEq, truthyIR, readI64, isPlanRawBigint, materializeDeferredBigint, throwCodeIR, isNullish, numberNanIR, isNumberIR, mayMissValue } from '../src/ir.js'
import { ssoBitI64Hex, ptrNanHex, encodePtrHi } from '../layout.js'
import { emit, storedValue, bool, deps, reg } from '../src/bridge.js'
import { isReassigned, isUndefinedLiteral } from '../src/ast.js'
import { dataPush, dataAlign, dataLen, hexBytes } from '../src/static-data.js'
import { stringBytes } from '../src/string-data.js'
import { valTypeOf, censusMaybeUndefined } from '../src/kind.js'
import { primitiveKind } from '../src/evaluation-effects.js'
import { VAL } from '../src/reps.js'
import { K, core, tagOf, isNullable } from '../src/summary/kind.js'
import { inc, PTR, LAYOUT, declGlobal, err } from '../src/ctx.js'
import { errorCodeLiteral, ERR } from '../err-codes.js'

// ─── Shared decimal-number parsing fragments ────────────────────────────────
// Number, parseFloat and JSON.parse share decimal accumulation and rounding.
// Each caller supplies its grammar checks and input position.
// Required locals (every consumer declares them):
//   $v i64 · $i $len $c $dot $seen $sigDigits $decExp $dropped $round
//   $exp $expNeg $expDigits $sbase i32 · $mant i64 · $result f64

// In-bounds byte read for a confirmed string `$v`. `__char_at` is ~95 WASM
// instructions — too large for V8 to inline — so a scan that calls it per
// char pays a real call plus a redundant SSO/view/bounds dispatch every step.
// A non-SSO string (the common case: source slices, heap strings) keeps its
// bytes contiguous at `$v & 0xFFFFFFFF` (`$sbase`); the read collapses to one
// `i32.load16_u`. The SSO test is loop-invariant — V8 hoists it — and the SSO
// arm still routes through `__char_at` (its bytes are packed in the pointer).
// Callers MUST declare `$sbase i32`, set it once after `$v` is final and a
// confirmed string, and only pass indices proven `< $len` (`__char_at` would
// otherwise return its OOB 0; the inline load has no such guard).
const SSO_BIT_I64 = ssoBitI64Hex()
// The box of an OBJECT or a HASH, the values a user conversion takes, by its top
// 16 bits: the prefix and the tag, tags 6 and 7 apart in bit 47 alone (layout.js).
// The test the conversions made after setting a Number's NaN apart (numberNanIR),
// in one compare.
const OBJECT_HI16 = encodePtrHi(PTR.OBJECT, 0) >>> 16
if (OBJECT_HI16 !== encodePtrHi(PTR.HASH, 0) >>> 16) throw new Error('layout: an OBJECT box and a HASH box no longer share their top 16 bits')
export const objectBoxWat = (v) => `(i64.eq (i64.shr_u ${v} (i64.const 48)) (i64.const ${OBJECT_HI16}))`
const SBASE_INIT = '(local.set $sbase (i32.wrap_i64 (i64.and (local.get $v) (i64.const 4294967295))))'

// Decimal width of an unsigned i32; shared by sizing and writing.
const uintDigitsWat = value => `(if (result i32) (i32.lt_u ${value} (i32.const 100000))
  (then (if (result i32) (i32.lt_u ${value} (i32.const 100))
    (then (select (i32.const 1) (i32.const 2) (i32.lt_u ${value} (i32.const 10))))
    (else (if (result i32) (i32.lt_u ${value} (i32.const 1000))
      (then (i32.const 3))
      (else (select (i32.const 4) (i32.const 5) (i32.lt_u ${value} (i32.const 10000))))))))
  (else (if (result i32) (i32.lt_u ${value} (i32.const 10000000))
    (then (select (i32.const 6) (i32.const 7) (i32.lt_u ${value} (i32.const 1000000))))
    (else (if (result i32) (i32.lt_u ${value} (i32.const 100000000))
      (then (i32.const 8))
      (else (select (i32.const 9) (i32.const 10) (i32.lt_u ${value} (i32.const 1000000000)))))))))`

/** In-place UTF-16 reversal of buf[i..j]. __radix_str emits the
 *  least-significant digit first, then flips the run. Caller pre-sets `j` to the last
 *  index and leaves `i` at 0; `tmp` is scratch. Labels $rev/$revl are block-local. */
const reverseUnitsWat = (buf = '$buf', i = '$i', j = '$j', tmp = '$tmp') =>
  `(block $rev (loop $revl
      (br_if $rev (i32.ge_s (local.get ${i}) (local.get ${j})))
      (local.set ${tmp} (i32.load16_u (i32.add (local.get ${buf}) (i32.shl (local.get ${i}) (i32.const 1)))))
      (i32.store16 (i32.add (local.get ${buf}) (i32.shl (local.get ${i}) (i32.const 1))) (i32.load16_u (i32.add (local.get ${buf}) (i32.shl (local.get ${j}) (i32.const 1)))))
      (i32.store16 (i32.add (local.get ${buf}) (i32.shl (local.get ${j}) (i32.const 1))) (local.get ${tmp}))
      (local.set ${i} (i32.add (local.get ${i}) (i32.const 1)))
      (local.set ${j} (i32.sub (local.get ${j}) (i32.const 1)))
      (br $revl)))`
const chAt = idx => `(if (result i32)
        (i64.eqz (i64.and (local.get $v) (i64.const ${SSO_BIT_I64})))
        (then (i32.load16_u (i32.add (local.get $sbase) (i32.shl ${idx} (i32.const 1)))))
        (else (call $__char_at (local.get $v) ${idx})))`

// chAt for reads NOT dominated by a `$i < $len` guard. `i32.and` does not
// short-circuit, so `(i32.and (lt_s $i $len) (… chAt …))` would still run the
// unguarded inline load when `$i == $len`. chAtSafe restores `__char_at`'s
// total contract (0 out of bounds), so such a site drops the now-redundant
// outer guard and compares chAtSafe directly against the wanted byte.
const chAtSafe = idx => `(if (result i32)
        (i32.lt_s ${idx} (local.get $len))
        (then ${chAt(idx)})
        (else (i32.const 0)))`

// "Infinity" at $i, the one StrUnsignedDecimalLiteral that is not digits (7.1.4.1).
// The 8 letters are packed little-endian in one i64; a mismatch or a short input
// branches to `miss`. `k` is a scratch i32 local.
const infinityAt = (k, miss) => `(local.set ${k} (i32.const 0))
          (loop $infl
            (if (i32.lt_s (local.get ${k}) (i32.const 8))
              (then
                (br_if ${miss} (i32.ge_s (i32.add (local.get $i) (local.get ${k})) (local.get $len)))
                (br_if ${miss} (i32.ne
                  ${chAt(`(i32.add (local.get $i) (local.get ${k}))`)}
                  (i32.and (i32.wrap_i64 (i64.shr_u (i64.const 0x7974696e69666e49)
                    (i64.extend_i32_u (i32.shl (local.get ${k}) (i32.const 3))))) (i32.const 255))))
                (local.set ${k} (i32.add (local.get ${k}) (i32.const 1)))
                (br $infl))))`

// 18-significant-digit significand → $mant; $decExp tracks the base-10 exponent
// of dropped/fractional digits; $round defers a single round-up.
export const DEC_SIGNIFICAND = `
    (block $numDone (loop $numLoop
      (br_if $numDone (i32.ge_s (local.get $i) (local.get $len)))
      (local.set $c ${chAt('(local.get $i)')})
      (if (i32.and (i32.eq (local.get $c) (i32.const 46)) (i32.eqz (local.get $dot)))
        (then
          (local.set $dot (i32.const 1))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $numLoop)))
      (br_if $numDone
        (i32.or
          (i32.lt_s (local.get $c) (i32.const 48))
          (i32.gt_s (local.get $c) (i32.const 57))))
      (local.set $seen (i32.const 1))
      (local.set $c (i32.sub (local.get $c) (i32.const 48)))
      (if (i32.and (i32.eqz (local.get $sigDigits)) (i32.eqz (local.get $c)))
        (then
          (if (local.get $dot) (then (local.set $decExp (i32.sub (local.get $decExp) (i32.const 1)))))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $numLoop)))
      ;; Accumulate the significand in an i64, UNSIGNED-exact to 19 decimal
      ;; digits (2^64-1 ≈ 1.8e19): the first 18 always fit; the 19th joins only
      ;; when mant*10+9 cannot overflow (mant ≤ (2^64-1-9)/10). Rounding by
      ;; increment only ever applies from the 20th digit on — pre-rounding the
      ;; 19th double-rounded 19-digit literals (parseFloat('1152921504606847359')
      ;; came out 2 ulp off; the EL consumer is unsigned throughout).
      (if (i32.or
            (i32.lt_s (local.get $sigDigits) (i32.const 18))
            (i32.and (i32.eq (local.get $sigDigits) (i32.const 18))
                     (i64.le_u (local.get $mant) (i64.const 1844674407370955160))))
        (then
          (local.set $mant
            (i64.add
              (i64.mul (local.get $mant) (i64.const 10))
              (i64.extend_i32_s (local.get $c))))
          (local.set $sigDigits (i32.add (local.get $sigDigits) (i32.const 1)))
          (if (local.get $dot) (then (local.set $decExp (i32.sub (local.get $decExp) (i32.const 1))))))
        (else
          (if (i32.eqz (local.get $dropped))
            (then (if (i32.ge_s (local.get $c) (i32.const 5)) (then (local.set $round (i32.const 1))))))
          (local.set $dropped (i32.const 1))
          (if (i32.eqz (local.get $dot)) (then (local.set $decExp (i32.add (local.get $decExp) (i32.const 1)))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $numLoop)))`

// ExponentPart scan: 'e'/'E' + optional sign + digits → $exp / $expDigits.
// `tail` runs inside the e/E branch — Number rejects an empty exponent ("1e")
// as NaN, parseFloat ignores it, so each caller passes its own resolution.
export const sciExponent = (tail) => `
    (local.set $c ${chAtSafe('(local.get $i)')})
    (if (i32.or
        (i32.eq (local.get $c) (i32.const 101))
        (i32.eq (local.get $c) (i32.const 69)))
      (then
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (if (i32.eq ${chAtSafe('(local.get $i)')} (i32.const 45))
          (then (local.set $expNeg (i32.const 1)) (local.set $i (i32.add (local.get $i) (i32.const 1))))
          (else (if (i32.eq ${chAtSafe('(local.get $i)')} (i32.const 43))
            (then (local.set $i (i32.add (local.get $i) (i32.const 1)))))))
        (block $expDone (loop $expLoop
          (br_if $expDone (i32.ge_s (local.get $i) (local.get $len)))
          (local.set $c ${chAt('(local.get $i)')})
          (br_if $expDone
            (i32.or
              (i32.lt_s (local.get $c) (i32.const 48))
              (i32.gt_s (local.get $c) (i32.const 57))))
          ;; Saturate while still consuming digits: an enormous exponent must not wrap.
          (if (i32.or (i32.gt_u (local.get $exp) (i32.const 214748364))
                (i32.and (i32.eq (local.get $exp) (i32.const 214748364)) (i32.gt_u (local.get $c) (i32.const 55))))
            (then (local.set $exp (i32.const 2147483647)))
            (else (local.set $exp (i32.add (i32.mul (local.get $exp) (i32.const 10))
              (i32.sub (local.get $c) (i32.const 48))))))
          (local.set $expDigits (i32.add (local.get $expDigits) (i32.const 1)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $expLoop)))
        ;; More than input length + 400 cannot cancel the significand's scale.
        ;; Bound before adding/subtracting decExp so saturated exponents stay signed.
        (if (i32.gt_u (local.get $exp) (i32.add (local.get $len) (i32.const 400)))
          (then (local.set $exp (i32.add (local.get $len) (i32.const 400)))))
        ${tail}))`

// Apply the accumulated base-10 exponent to $result via __pow10.
// Used as fallback when EL cannot determine a unique rounding.
// Deep exponents split in two steps so the intermediate stays finite/normal:
// 10^324 overflows f64 (__pow10 → Infinity) and x/Infinity flushed every
// |exp10| > 308 literal to 0 — including min-normal 2.2250738585072014e-308
// (17 mantissa digits → decExp −324) and the 5e-324 min subnormal. Dividing
// by 10^(|e|−308) FIRST keeps the intermediate normal; the final /10^308
// rounds once into the (sub)normal target. Symmetric split on overflow-side
// exponents (mant digits can drag decExp past +308 while the value is finite).
const POW10_SCALE = `
    (if (i32.gt_s (local.get $decExp) (i32.const 0))
      (then
        (if (i32.gt_s (local.get $decExp) (i32.const 308))
          (then
            (local.set $result (f64.mul (local.get $result) (call $__pow10 (i32.sub (local.get $decExp) (i32.const 308)))))
            (local.set $result (f64.mul (local.get $result) (call $__pow10 (i32.const 308)))))
          (else (local.set $result (f64.mul (local.get $result) (call $__pow10 (local.get $decExp))))))))
    (if (i32.lt_s (local.get $decExp) (i32.const 0))
      (then
        (if (i32.lt_s (local.get $decExp) (i32.const -308))
          (then
            (local.set $result (f64.div (local.get $result) (call $__pow10 (i32.sub (i32.const -308) (local.get $decExp)))))
            (local.set $result (f64.div (local.get $result) (call $__pow10 (i32.const 308)))))
          (else (local.set $result (f64.div (local.get $result) (call $__pow10 (i32.sub (i32.const 0) (local.get $decExp)))))))))`

// Eisel-Lemire correctly-rounded decimal-to-f64.
// Keeps $mant as i64 until after
// sciExponent finalizes $decExp, then calls $__dec_to_f64 with both.
// Falls back to f64.convert_i64_u + POW10_SCALE when EL returns NaN (ambiguous).
// The caller handles sign INSIDE this fragment (so the final return is the signed result).
export const EL_SCALE = `
    (if (i32.eqz (local.get $seen)) (then (return (f64.const nan))))
    (if (local.get $round) (then (local.set $mant (i64.add (local.get $mant) (i64.const 1)))))
    (local.set $result (call $__dec_to_f64 (local.get $mant) (local.get $decExp)))
    (if (f64.ne (local.get $result) (local.get $result))
      (then
        (local.set $result (f64.convert_i64_u (local.get $mant)))
        ${POW10_SCALE}))
    (if (local.get $neg) (then (local.set $result (f64.neg (local.get $result)))))`

// $__dec_to_f64: Eisel-Lemire correctly-rounded f64 from (mant × 10^exp10).
// Returns NaN (as sentinel) for ambiguous cases — caller falls back to POW10_SCALE.
// Shares the formatter's power-of-five generator. Three correction bits per exponent
// restore the full 128-bit normalized power of ten (exp10 = -342..308).
//
// Algorithm: normalize mant to 64 bits, multiply by 128-bit table entry to get 128-bit
// product (prodHi:prodLo), extract 52-bit IEEE mantissa with correct rounding.
// Handles subnormals, overflow to Infinity, and early-exit for 0/trivial ranges.
const DEC_TO_F64_WAT = `(func $__dec_to_f64
    (param $mant i64) (param $exp10 i32)
    (result f64)
    (local $mBits i32) (local $scale f64)
    (local $w i64)
    (local $tbl i32) (local $inv i32)
    (local $tblHi i64) (local $tblLo i64)
    ;; 128-bit product: prodHi × 2^64 + prodLo
    (local $p2lo i64)
    (local $prodHi i64) (local $prodLo i64)
    (local $carry i64)
    (local $lz i32)
    (local $log2floor i32)
    (local $exp2 i32) (local $biased i32)
    (local $roundShift i32)
    (local $roundBit i64)
    (local $sticky i64)
    (local $mant52 i64)
    (local $subnShift i32) (local $totalShift i32)
    (local $snRound i64) (local $snSticky i64) (local $snMant i64)
    ;; An integral significand needs only the correctly rounded Wasm conversion.
    (if (i32.eqz (local.get $exp10)) (then (return (f64.convert_i64_u (local.get $mant)))))
    ;; Zero check
    (if (i64.eqz (local.get $mant)) (then (return (f64.const 0))))
    ;; For exact f64 operands, one multiply/divide gives the correctly rounded
    ;; decimal directly. 10^0..10^22 and every integer through 2^53 are exact.
    (if (i32.and (i64.le_u (local.get $mant) (i64.const 9007199254740992))
          (i32.le_u (i32.add (local.get $exp10) (i32.const 22)) (i32.const 44)))
      (then
        (local.set $inv (i32.lt_s (local.get $exp10) (i32.const 0)))
        (local.set $scale (call $__pow10
          (select (i32.sub (i32.const 0) (local.get $exp10)) (local.get $exp10) (local.get $inv))))
        (if (local.get $inv)
          (then (return (f64.div (f64.convert_i64_u (local.get $mant)) (local.get $scale)))))
        (return (f64.mul (f64.convert_i64_u (local.get $mant)) (local.get $scale)))))
    ;; Compute bit length of mant (1..64) by normalizing to 64 bits via clz
    ;; mBits = 64 - clz64(mant)
    (local.set $mBits (i32.sub (i32.const 64) (i32.wrap_i64 (i64.clz (local.get $mant)))))
    ;; Normalize mant to 64-bit: w = mant << (64 - mBits)
    (local.set $w (i64.shl (local.get $mant) (i64.extend_i32_u (i32.sub (i32.const 64) (local.get $mBits)))))
    ;; Keep every finite/subnormal decimal exponent; out-of-range falls back.
    (if (i32.or (i32.lt_s (local.get $exp10) (i32.const -342))
                (i32.gt_s (local.get $exp10) (i32.const 308)))
      (then (return (f64.const nan))))
    (local.set $inv (i32.lt_s (local.get $exp10) (i32.const 0)))
    (call $__ryu_pow5
      (select (i32.sub (i32.const 0) (local.get $exp10)) (local.get $exp10) (local.get $inv))
      (local.get $inv))
    (local.set $tblHi)
    (local.set $tblLo)
    ;; Ryū's normalized entry has 125 significant bits here. Restore the low
    ;; three bits: floor(8*entry)+correction, or 8*ceil(entry)-correction-1.
    (local.set $tblHi (i64.or (i64.shl (local.get $tblHi) (i64.const 3))
      (i64.shr_u (local.get $tblLo) (i64.const 61))))
    (local.set $tblLo (i64.shl (local.get $tblLo) (i64.const 3)))
    (local.set $tbl (i32.mul (i32.add (local.get $exp10) (i32.const 342)) (i32.const 3)))
    (local.set $carry (i64.extend_i32_u (i32.and
      (i32.shr_u (i32.load16_u (i32.add (global.get $__el_tbl) (i32.shr_u (local.get $tbl) (i32.const 3))))
        (i32.and (local.get $tbl) (i32.const 7))) (i32.const 7))))
    (if (local.get $inv)
      (then
        (local.set $carry (i64.add (local.get $carry) (i64.const 1)))
        (local.set $tblHi (i64.sub (local.get $tblHi) (i64.extend_i32_u (i64.lt_u (local.get $tblLo) (local.get $carry)))))
        (local.set $tblLo (i64.sub (local.get $tblLo) (local.get $carry))))
      (else
        (local.set $tblLo (i64.add (local.get $tblLo) (local.get $carry)))
        (local.set $tblHi (i64.add (local.get $tblHi) (i64.extend_i32_u (i64.lt_u (local.get $tblLo) (local.get $carry)))))))
    ;; Full unsigned product: retain its low limb for exact rounding ties.
    (call $__umul128 (local.get $w) (local.get $tblLo) (local.get $tblHi))
    (local.set $prodHi)
    (local.set $prodLo)
    (local.set $p2lo)
    ;; ─── Determine lz (leading-zero flag): 1 if MSB of prodHi is 0 ──────────────
    (local.set $lz (i32.wrap_i64 (i64.xor (i64.shr_u (local.get $prodHi) (i64.const 63)) (i64.const 1))))
    ;; ─── Compute biased exponent ─────────────────────────────────────────────────
    ;; floor(exp10 * log2(10)), exact on [-342..308] with a signed i32 product.
    (local.set $log2floor (i32.shr_s
      (i32.mul (local.get $exp10) (i32.const 217706)) (i32.const 16)))
    ;; exp2 = mBits + floor(exp10 * log2(10)) - lz
    (local.set $exp2 (i32.sub (i32.add (local.get $mBits) (local.get $log2floor)) (local.get $lz)))
    (local.set $biased (i32.add (local.get $exp2) (i32.const 1023)))
    ;; Overflow → Infinity
    (if (i32.ge_s (local.get $biased) (i32.const 2047)) (then (return (f64.const inf))))
    ;; ─── Subnormal path (biased ≤ 0) ────────────────────────────────────────────
    (if (i32.le_s (local.get $biased) (i32.const 0))
      (then
        ;; total_shift = 11 - lz + (1 - biased) = 12 - lz - biased
        (local.set $totalShift (i32.sub (i32.sub (i32.const 12) (local.get $lz)) (local.get $biased)))
        ;; If totalShift >= 64: prodHi >> totalShift == 0 in BigInt, but here:
        ;; For totalShift in [64..127]: snMant = (prodHi >> (totalShift-64)) >> 64... = 0
        ;; We just use BigInt-style: clamp to 0 if >=64 (prodHi is 64-bit)
        (if (i32.ge_u (local.get $totalShift) (i32.const 64))
          (then
            ;; All mantissa bits are 0; only rounding could give min subnormal.
            ;; round bit: at position (totalShift-1) of prodHi → always 0 for totalShift>=65
            ;; For totalShift==64: round bit = bit 63 of prodHi = MSB
            (if (i32.eq (local.get $totalShift) (i32.const 64))
              (then
                (local.set $snRound (i64.shr_u (local.get $prodHi) (i64.const 63)))
                (local.set $snSticky (i64.or (local.get $prodLo) (local.get $p2lo)))
                ;; Return min-subnormal if snRound=1 AND snSticky!=0 (boolean AND, not bitwise)
                (if (i32.and
                  (i32.wrap_i64 (local.get $snRound))
                  (i64.ne (local.get $snSticky) (i64.const 0)))
                  (then (return (f64.reinterpret_i64 (i64.const 1)))))
              ))
            (return (f64.const 0))))
        ;; totalShift in [1..63]: extract directly from prodHi
        (local.set $snMant (i64.and
          (i64.shr_u (local.get $prodHi) (i64.extend_i32_u (local.get $totalShift)))
          (i64.const 0x000FFFFFFFFFFFFF)))
        (local.set $snRound
          (i64.and (i64.shr_u (local.get $prodHi)
            (i64.extend_i32_u (i32.sub (local.get $totalShift) (i32.const 1))))
            (i64.const 1)))
        (local.set $snSticky (i64.or
          (i64.and (local.get $prodHi)
            (i64.sub (i64.shl (i64.const 1) (i64.extend_i32_u (i32.sub (local.get $totalShift) (i32.const 1))))
                     (i64.const 1)))
          (i64.or (local.get $prodLo) (local.get $p2lo))))
        ;; Round: snMant++ if roundBit && (sticky > 0 || snMant is odd)
        (if (i64.ne (i64.and (local.get $snRound)
              (i64.or (i64.extend_i32_u (i64.ne (local.get $snSticky) (i64.const 0)))
                      (i64.and (local.get $snMant) (i64.const 1))))
             (i64.const 0))
          (then (local.set $snMant (i64.add (local.get $snMant) (i64.const 1)))))
        ;; Overflow of subnormal mantissa → minimum normal (biased=1, mant=0)
        (if (i64.ge_u (local.get $snMant) (i64.const 0x0010000000000000))
          (then (return (f64.reinterpret_i64 (i64.const 0x0010000000000000)))))
        (return (f64.reinterpret_i64 (local.get $snMant)))))
    ;; ─── Normal path ─────────────────────────────────────────────────────────────
    ;; roundShift = 10 - lz  (bit position of round bit in prodHi)
    (local.set $roundShift (i32.sub (i32.const 10) (local.get $lz)))
    (local.set $roundBit (i64.and
      (i64.shr_u (local.get $prodHi) (i64.extend_i32_u (local.get $roundShift)))
      (i64.const 1)))
    ;; sticky = bits below roundBit in prodHi, plus all of prodLo and p2lo
    (local.set $sticky (i64.or
      (i64.and (local.get $prodHi)
        (i64.sub (i64.shl (i64.const 1) (i64.extend_i32_u (local.get $roundShift)))
                 (i64.const 1)))
      (i64.or (local.get $prodLo) (local.get $p2lo))))
    ;; mant52 = (prodHi >> (11 - lz)) & MASK52
    (local.set $mant52 (i64.and
      (i64.shr_u (local.get $prodHi) (i64.extend_i32_u (i32.sub (i32.const 11) (local.get $lz))))
      (i64.const 0x000FFFFFFFFFFFFF)))
    ;; Round: mant52++ if roundBit && (sticky > 0 || mant52 is odd)
    (if (i64.ne (i64.and (local.get $roundBit)
          (i64.or (i64.extend_i32_u (i64.ne (local.get $sticky) (i64.const 0)))
                  (i64.and (local.get $mant52) (i64.const 1))))
         (i64.const 0))
      (then (local.set $mant52 (i64.add (local.get $mant52) (i64.const 1)))))
    ;; Mantissa overflow: carry into exponent
    (if (i64.ge_u (local.get $mant52) (i64.const 0x0010000000000000))
      (then
        (local.set $mant52 (i64.const 0))
        (local.set $biased (i32.add (local.get $biased) (i32.const 1)))))
    ;; Final overflow check after rounding
    (if (i32.ge_s (local.get $biased) (i32.const 2047)) (then (return (f64.const inf))))
    ;; Assemble IEEE 754 bits: biased_exp << 52 | mant52
    (f64.reinterpret_i64
      (i64.or
        (i64.shl (i64.extend_i32_u (local.get $biased)) (i64.const 52))
        (local.get $mant52))))`

export default (ctx) => {
  // The size tier renders a digit a step inside __itoa, as it always has, and a
  // fraction by Ryu alone (no exact short-decimal path, __ftoa_short).
  const lean = !!ctx.transform.optimize?.leanRuntime
  deps({
    __mkstr: ['__alloc'],
    __mkstr_scratch: ['__mkstr', '__alloc', '__mkptr'],
    // own edge: __static_str's body calls $__mkstr. The scan finds it in the hosted
    // compiler as in the native one; test/self-compile-includes.js requires the edge besides.
    __static_str: ['__mkstr'],
    __ftoa: ['__static_str', '__ftoa_shortest'],
    __bn_mul_pow5: ['__bn_mul_small'],
    __bn_shr_round: ['__bn_add1'],
    __dec_scaled: ['__alloc', '__bn_mul_pow5', '__bn_shl', '__bn_shr_round', '__bn_divmod_small', '__bn_add1'],
    __dec_sig: ['__dec_scaled'],
    __fmt_fixed: ['__ftoa', '__alloc', '__dec_scaled', '__mkstr'],
    __fmt_exp: ['__ftoa', '__alloc', '__dec_sig', '__dec_to_f64', '__fmt_exp_tail', '__mkstr'],
    __fmt_prec: ['__ftoa', '__alloc', '__dec_sig', '__fmt_exp_tail', '__mkstr'],
    __ftoa_shortest: ['__mkstr_scratch', '__static_str', '__alloc', '__ftoa_into'],
    __ftoa_into: ['__itoa', '__ryu_mulshift3', '__ryu_pow5', '__ryu_pow5div', ...(lean ? [] : ['__ftoa_short'])],
    __ryu_mulshift3: ['__umul128'],
    __ryu_pow5: ['__umul128'],
    __dec_to_f64: ['__ryu_pow5', '__umul128', '__pow10'],
    __ryu_mulshift: ['__umul128'],
    __ryu_mulhi: [],
    __umul128: ['__ryu_mulhi'],
    __ryu_pow5div: [],
    __i32_to_str: ['__itoa_s', '__mkstr_scratch'],
    __itoa_s: ['__itoa'],
    __itoa: lean ? ['__udigits'] : ['__utoa_n'],
    __itoa_sn: lean ? ['__itoa'] : ['__utoa_n'],
    __ilen: lean ? ['__udigits'] : [],
    __radix_str: ['__mkstr_scratch'],
    __num_radix: ['__ftoa', '__mkstr_scratch'],
    __to_num: ['__char_at', '__str_length', '__pow10', '__dec_to_f64', '__to_str', '__skipws', '__ptr_aux', '__is_object', '__to_prim_num'],
    __number: ['__to_prim_num', '__to_num', '__ptr_type', '__ptr_offset', '__ptr_aux'],
    __skipws: ['__char_at', '__strws'],
    __str_to_bigint: ['__char_at', '__str_length'],
    __to_bigint: ['__str_to_bigint', '__num_to_bigint', '__ptr_type', '__ptr_offset', '__is_object', '__to_prim_num'],
    __to_bigint_strict: ['__to_bigint', '__is_object', '__to_prim_num', '__ptr_type'],
    __bigint_eq_num: [],
    __bigint_eq_str: ['__str_to_bigint'],
    __bigint_eq: ['__bigint_eq_num', '__bigint_eq_str', '__ptr_type', '__ptr_offset', '__is_object', '__to_prim_dflt'],
    __parseInt: ['__char_at', '__str_length', '__skipws', '__to_str'],
    __parseFloat: ['__char_at', '__str_length', '__pow10', '__dec_to_f64', '__to_str', '__skipws'],
  })


  // __pow10(n: i32) → f64 — compute 10^n via binary decomposition.
  // Naive iterative `r *= 10` accumulates O(n) ULPs of rounding drift —
  // 1e308 came out 1 ULP low, breaking parseFloat round-trip at the f64 edge.
  // Bit-decomposition multiplies at most 9 precomputed powers (10^1 .. 10^256),
  // so accumulated error stays at O(log n) ULPs.
  ctx.core.stdlib['__pow10'] = `(func $__pow10 (param $n i32) (result f64)
    (local $r f64)
    ;; 10^309 already overflows f64 (max ~1.8e308); short-circuit so callers
    ;; get Infinity rather than the truncated product of a 9-bit decomposition.
    (if (i32.ge_s (local.get $n) (i32.const 309)) (then (return (f64.const inf))))
    (local.set $r (f64.const 1))
    (if (i32.and (local.get $n) (i32.const 1))
      (then (local.set $r (f64.mul (local.get $r) (f64.const 10)))))
    (if (i32.and (local.get $n) (i32.const 2))
      (then (local.set $r (f64.mul (local.get $r) (f64.const 100)))))
    (if (i32.and (local.get $n) (i32.const 4))
      (then (local.set $r (f64.mul (local.get $r) (f64.const 10000)))))
    (if (i32.and (local.get $n) (i32.const 8))
      (then (local.set $r (f64.mul (local.get $r) (f64.const 1e8)))))
    (if (i32.and (local.get $n) (i32.const 16))
      (then (local.set $r (f64.mul (local.get $r) (f64.const 1e16)))))
    (if (i32.and (local.get $n) (i32.const 32))
      (then (local.set $r (f64.mul (local.get $r) (f64.const 1e32)))))
    (if (i32.and (local.get $n) (i32.const 64))
      (then (local.set $r (f64.mul (local.get $r) (f64.const 1e64)))))
    (if (i32.and (local.get $n) (i32.const 128))
      (then (local.set $r (f64.mul (local.get $r) (f64.const 1e128)))))
    (if (i32.and (local.get $n) (i32.const 256))
      (then (local.set $r (f64.mul (local.get $r) (f64.const 1e256)))))
    (local.get $r))`

  // __utoa_n(val: u32, buf: i32, len: i32): the `len` decimal UTF-16 digits of val
  // at buf, written backward from buf + 2·len two digits a step: one division by 100
  // on the value's chain where a digit at a time takes one by 10 per digit, the
  // pair's tens `r * 205 >> 11` (exact below 1029) and both units in one 32-bit
  // store (two UTF-16 units). The size tier keeps the digit-a-step loop inside
  // __itoa and does not link this.
  const digitPair = r => `(i32.or
          (i32.add (local.tee $t (i32.shr_u (i32.mul ${r} (i32.const 205)) (i32.const 11))) (i32.const 48))
          (i32.shl (i32.add (i32.sub ${r} (i32.mul (local.get $t) (i32.const 10))) (i32.const 48)) (i32.const 16)))`
  ctx.core.stdlib['__utoa_n'] = `(func $__utoa_n (param $val i32) (param $buf i32) (param $len i32)
    (local $end i32) (local $q i32) (local $r i32) (local $t i32)
    (local.set $end (i32.add (local.get $buf) (i32.shl (local.get $len) (i32.const 1))))
    (block $d (loop $l
      (br_if $d (i32.lt_u (local.get $val) (i32.const 100)))
      (local.set $q (i32.div_u (local.get $val) (i32.const 100)))
      (local.set $r (i32.sub (local.get $val) (i32.mul (local.get $q) (i32.const 100))))
      (i32.store (local.tee $end (i32.sub (local.get $end) (i32.const 4))) ${digitPair('(local.get $r)')})
      (local.set $val (local.get $q))
      (br $l)))
    (if (i32.ge_u (local.get $val) (i32.const 10))
      (then (i32.store (i32.sub (local.get $end) (i32.const 4)) ${digitPair('(local.get $val)')}))
      (else (i32.store16 (i32.sub (local.get $end) (i32.const 2)) (i32.add (local.get $val) (i32.const 48))))))`

  // Write decimal UTF-16 digits directly into their final positions.
  ctx.core.stdlib['__itoa'] = lean
    ? `(func $__itoa (param $val i32) (param $buf i32) (result i32)
    (local $len i32) (local $end i32)
    (local.set $len (call $__udigits (local.get $val)))
    (local.set $end (i32.add (local.get $buf) (i32.shl (local.get $len) (i32.const 1))))
    (loop $l
      (local.set $end (i32.sub (local.get $end) (i32.const 2)))
      (i32.store16 (local.get $end) (i32.add (i32.const 48) (i32.rem_u (local.get $val) (i32.const 10))))
      (local.set $val (i32.div_u (local.get $val) (i32.const 10)))
      (br_if $l (local.get $val)))
    (local.get $len))`
    : `(func $__itoa (param $val i32) (param $buf i32) (result i32)
    (local $len i32)
    (local.set $len ${uintDigitsWat('(local.get $val)')})
    (call $__utoa_n (local.get $val) (local.get $buf) (local.get $len))
    (local.get $len))`

  // __itoa_sn(val: i32, buf: i32, len: i32): the signed render at buf whose width
  // `__ilen` already took (the fused concat sizes before it writes), so the digits
  // need no second count; each sign renders through its own call (the size tier
  // lets __itoa count them again rather than link a second writer).
  ctx.core.stdlib['__itoa_sn'] = lean
    ? `(func $__itoa_sn (param $val i32) (param $buf i32) (param $len i32)
    (if (i32.lt_s (local.get $val) (i32.const 0))
      (then
        (i32.store16 (local.get $buf) (i32.const 45))   ;; '-'
        (local.set $val (i32.sub (i32.const 0) (local.get $val)))
        (local.set $buf (i32.add (local.get $buf) (i32.const 2)))))
    (drop (call $__itoa (local.get $val) (local.get $buf))))`
    : `(func $__itoa_sn (param $val i32) (param $buf i32) (param $len i32)
    (if (i32.lt_s (local.get $val) (i32.const 0))
      (then
        (i32.store16 (local.get $buf) (i32.const 45))   ;; '-'
        (call $__utoa_n (i32.sub (i32.const 0) (local.get $val)) (i32.add (local.get $buf) (i32.const 2)) (i32.sub (local.get $len) (i32.const 1)))
        (return)))
    (call $__utoa_n (local.get $val) (local.get $buf) (local.get $len)))`

  // Signed decimal width: sign plus the unsigned magnitude's digit count.
  // Negation leaves INT_MIN's magnitude in its unsigned i32 bit pattern.
  ctx.core.stdlib['__ilen'] = `(func $__ilen (param $val i32) (result i32)
    (local $n i32)
    (if (i32.lt_s (local.get $val) (i32.const 0))
      (then
        (local.set $val (i32.sub (i32.const 0) (local.get $val)))
        (local.set $n (i32.const 1))))
    (i32.add (local.get $n) ${lean ? '(call $__udigits (local.get $val))' : uintDigitsWat('(local.get $val)')}))`
  // The size tier counts a word's digits by dividing, once, where the speed tier compares in place.
  ctx.core.stdlib['__udigits'] = `(func $__udigits (param $v i32) (result i32)
    (local $n i32)
    (loop $l
      (local.set $n (i32.add (local.get $n) (i32.const 1)))
      (br_if $l (local.tee $v (i32.div_u (local.get $v) (i32.const 10)))))
    (local.get $n))`

  // __itoa_s(val: i32, buf: i32) → i32 (code units written) — signed decimal render at
  // buf: '-' + digits over the unsigned magnitude. The render core shared by
  // __i32_to_str (temp-string ToString) and the fused concat emitters (render
  // directly at the destination cursor — no temp string, no copy).
  ctx.core.stdlib['__itoa_s'] = `(func $__itoa_s (param $val i32) (param $buf i32) (result i32)
    (if (i32.lt_s (local.get $val) (i32.const 0))
      (then
        (i32.store16 (local.get $buf) (i32.const 45))   ;; '-'
        ;; magnitude as unsigned: negate via 0 - val (INT_MIN maps to itself, __itoa reads unsigned)
        (return (i32.add
          (call $__itoa (i32.sub (i32.const 0) (local.get $val)) (i32.add (local.get $buf) (i32.const 2)))
          (i32.const 1)))))
    (call $__itoa (local.get $val) (local.get $buf)))`

  // __i32_to_str(val: i32) → f64 (NaN-boxed string) — ToString for a value the
  // compiler proved is a signed i32. The whole point is to bypass __ftoa's float
  // machinery (shortest-repr search, __pow10): a known integer renders with
  // just __itoa_s over a scratch buffer. Lets `"id " + (n|0)` and integer
  // templates skip the ~2 KB float formatter the generic ToString hard-pulls.
  // Six characters or fewer pack into the pointer itself, digits placed from the
  // last (__mkstr's short-string layout), with no buffer; the size tier keeps the
  // scratch render alone, which __mkstr_scratch packs the same.
  ctx.core.stdlib['__i32_to_str'] = lean ? `(func $__i32_to_str (param $val i32) (result f64)
    (local $buf i32)
    (local.set $buf (call $__alloc (i32.const 24)))
    (call $__mkstr_scratch (local.get $buf) (call $__itoa_s (local.get $val) (local.get $buf))))` : `(func $__i32_to_str (param $val i32) (result f64)
    (local $buf i32) (local $m i32) (local $d i32) (local $i i32) (local $packed i64)
    (if (i32.and (i32.gt_s (local.get $val) (i32.const -100000)) (i32.lt_s (local.get $val) (i32.const 1000000)))
      (then
        (local.set $m (select (i32.sub (i32.const 0) (local.get $val)) (local.get $val) (i32.lt_s (local.get $val) (i32.const 0))))
        (local.set $buf (i32.add ${uintDigitsWat('(local.get $m)')} (i32.lt_s (local.get $val) (i32.const 0))))
        (local.set $i (local.get $buf))
        (loop $l
          (local.set $i (i32.sub (local.get $i) (i32.const 1)))
          (local.set $d (i32.div_u (local.get $m) (i32.const 10)))
          (local.set $packed (i64.or (local.get $packed) (i64.shl
            (i64.extend_i32_u (i32.add (i32.const 48) (i32.sub (local.get $m) (i32.mul (local.get $d) (i32.const 10)))))
            (i64.extend_i32_u (i32.mul (local.get $i) (i32.const 7))))))
          (local.set $m (local.get $d))
          (br_if $l (local.get $m)))
        (if (i32.lt_s (local.get $val) (i32.const 0)) (then (local.set $packed (i64.or (local.get $packed) (i64.const 45)))))
        (return (f64.reinterpret_i64 (i64.or (i64.or
          (i64.const ${ptrNanHex(PTR.STRING, LAYOUT.SSO_BIT)})
          (i64.shl (i64.extend_i32_u (local.get $buf)) (i64.const 42)))
          (local.get $packed))))))
    (local.set $buf (call $__alloc (i32.const 24)))
    (call $__mkstr_scratch (local.get $buf) (call $__itoa_s (local.get $val) (local.get $buf))))`

  // __radix_str(val: i64, radix: i32) → f64 (NaN-boxed string)
  // Signed integer → radix string for BigInt.prototype.toString(radix). Digits go
  // 0-9 then a-z (lowercase, per spec); magnitude is taken unsigned so i64.MIN
  // (whose two's-complement negation is itself) formats correctly via div_u/rem_u.
  ctx.core.stdlib['__radix_str'] = `(func $__radix_str (param $val i64) (param $radix i32) (result f64)
    (local $buf i32) (local $pos i32) (local $neg i32) (local $mag i64) (local $r i64)
    (local $dg i32) (local $i i32) (local $j i32) (local $tmp i32)
    (if (i32.gt_u (i32.sub (local.get $radix) (i32.const 2)) (i32.const 34))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.NUMBER_RADIX)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.NUMBER_RADIX)}))))
    (local.set $buf (call $__alloc (i32.const 144)))
    (local.set $r (i64.extend_i32_s (local.get $radix)))
    (if (i64.eqz (local.get $val))
      (then (i32.store16 (local.get $buf) (i32.const 48)) (return (call $__mkstr_scratch (local.get $buf) (i32.const 1)))))
    (local.set $mag (local.get $val))
    (if (i64.lt_s (local.get $val) (i64.const 0))
      (then (local.set $neg (i32.const 1)) (local.set $mag (i64.sub (i64.const 0) (local.get $val)))))
    (block $mb (loop $ml
      (br_if $mb (i64.eqz (local.get $mag)))
      (local.set $dg (i32.wrap_i64 (i64.rem_u (local.get $mag) (local.get $r))))
      (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (select (i32.add (local.get $dg) (i32.const 48)) (i32.add (local.get $dg) (i32.const 87)) (i32.lt_s (local.get $dg) (i32.const 10))))
      (local.set $mag (i64.div_u (local.get $mag) (local.get $r)))
      (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
      (br $ml)))
    (if (local.get $neg)
      (then (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.const 45))
        (local.set $pos (i32.add (local.get $pos) (i32.const 1)))))
    (local.set $j (i32.sub (local.get $pos) (i32.const 1)))
    ${reverseUnitsWat()}
    (call $__mkstr_scratch (local.get $buf) (local.get $pos)))`

  // __num_radix(val: f64, radix: i32) → f64 (NaN-boxed string)
  // Number.prototype.toString(radix) for radix != 10. Non-finite values defer to
  // __ftoa ("NaN"/"Infinity"/"-Infinity"). 21.1.3.6 leaves the digits to the
  // implementation, "a generalization of Number::toString": these are V8's
  // (DoubleToRadixCString, src/numbers/conversions.cc), so a program reads what it
  // reads under Node. The fraction stops at the first digit that tells the value
  // from its neighbours (delta, half the gap to the next double), rounded to even
  // with the carry walked back; an integer part divides down in f64 while its
  // quotient is past 2^53, a zero for each digit the double does not hold, and the
  // rest divides exactly but for the first step of one still past 2^53.
  //
  // The digits grow from a point `mid` of the scratch: the integer's to the left,
  // the fraction's to the right, each side sized by the value's binary exponent e
  // (at most e + 1 integer digits, one for the carry, one for the sign; at most
  // 54 - e fraction digits and the point), 118 bytes for a value under 2^53.
  //
  // Per 21.1.3.6: radix must be an integer in [2, 36] — otherwise RangeError.
  // The check sits at the canonical entry point so the const-radix fold path
  // (which still calls here for any non-10 constant) and the dynamic-radix
  // branch are validated uniformly. `(throw $__jz_err …)` is picked up by
  // ensureThrowRuntime via stdlib scan, so callers do not need to flag throws.
  const unitAt = (at) => `(i32.add (local.get $buf) (i32.shl ${at} (i32.const 1)))`
  const digitUnit = (dg) => `(select (i32.add ${dg} (i32.const 48)) (i32.add ${dg} (i32.const 87)) (i32.lt_s ${dg} (i32.const 10)))`
  const pushLeft = (unit) => `(local.set $ic (i32.sub (local.get $ic) (i32.const 1)))
          (i32.store16 ${unitAt('(local.get $ic)')} ${unit})`
  const pushRight = (unit) => `(i32.store16 ${unitAt('(local.get $fc)')} ${unit})
          (local.set $fc (i32.add (local.get $fc) (i32.const 1)))`
  ctx.core.stdlib['__num_radix'] = `(func $__num_radix (param $val f64) (param $radix i32) (result f64)
    (local $buf i32) (local $e i32) (local $mid i32) (local $ic i32) (local $fc i32) (local $neg i32) (local $dg i32)
    (local $rf f64) (local $int f64) (local $frac f64) (local $delta f64) (local $q f64) (local $iv i64) (local $r i64)
    (if (i32.or (i32.lt_s (local.get $radix) (i32.const 2)) (i32.gt_s (local.get $radix) (i32.const 36)))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.NUMBER_RADIX)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.NUMBER_RADIX)}))))
    (if (i32.or (f64.ne (local.get $val) (local.get $val)) (f64.eq (f64.abs (local.get $val)) (f64.const inf)))
      (then (return (call $__ftoa (local.get $val) (i32.const 0) (i32.const 0)))))
    (local.set $neg (f64.lt (local.get $val) (f64.const 0)))
    (local.set $val (f64.abs (local.get $val)))
    (local.set $rf (f64.convert_i32_s (local.get $radix)))
    (local.set $e (i32.sub (i32.wrap_i64 (i64.shr_u (i64.reinterpret_f64 (local.get $val)) (i64.const 52))) (i32.const 1023)))
    (local.set $mid (i32.add (select (local.get $e) (i32.const 0) (i32.gt_s (local.get $e) (i32.const 0))) (i32.const 3)))
    (local.set $buf (call $__alloc (i32.shl
      (i32.add (local.get $mid) (i32.add (select (i32.sub (i32.const 53) (local.get $e)) (i32.const 0) (i32.lt_s (local.get $e) (i32.const 53))) (i32.const 3)))
      (i32.const 1))))
    (local.set $ic (local.get $mid))
    (local.set $fc (local.get $mid))
    (local.set $int (f64.floor (local.get $val)))
    (local.set $frac (f64.sub (local.get $val) (local.get $int)))
    ;; half the gap to the next double, the smallest double at least
    (local.set $delta (f64.max (f64.reinterpret_i64 (i64.const 1))
      (f64.mul (f64.const 0.5) (f64.sub (f64.reinterpret_i64 (i64.add (i64.reinterpret_f64 (local.get $val)) (i64.const 1))) (local.get $val)))))
    (if (f64.ge (local.get $frac) (local.get $delta))
      (then
        ${pushRight('(i32.const 46)')}
        (block $fb (loop $fl
          (local.set $frac (f64.mul (local.get $frac) (local.get $rf)))
          (local.set $delta (f64.mul (local.get $delta) (local.get $rf)))
          (local.set $dg (i32.trunc_f64_s (local.get $frac)))
          ${pushRight(digitUnit('(local.get $dg)'))}
          (local.set $frac (f64.sub (local.get $frac) (f64.convert_i32_s (local.get $dg))))
          (if (i32.or (f64.gt (local.get $frac) (f64.const 0.5))
                (i32.and (f64.eq (local.get $frac) (f64.const 0.5)) (i32.and (local.get $dg) (i32.const 1))))
            (then (if (f64.gt (f64.add (local.get $frac) (local.get $delta)) (f64.const 1))
              (then
                ;; round up: a digit at its top falls away and the carry moves left, into the integer at the point
                (loop $bt
                  (local.set $fc (i32.sub (local.get $fc) (i32.const 1)))
                  (if (i32.eq (local.get $fc) (local.get $mid))
                    (then (local.set $int (f64.add (local.get $int) (f64.const 1))) (br $fb)))
                  (local.set $dg (i32.load16_u ${unitAt('(local.get $fc)')}))
                  (local.set $dg (i32.add (select (i32.sub (local.get $dg) (i32.const 87)) (i32.sub (local.get $dg) (i32.const 48)) (i32.gt_u (local.get $dg) (i32.const 57))) (i32.const 1)))
                  (br_if $bt (i32.ge_s (local.get $dg) (local.get $radix)))
                  ${pushRight(digitUnit('(local.get $dg)'))}
                  (br $fb))))))
          (br_if $fl (f64.ge (local.get $frac) (local.get $delta)))))))
    (block $zb (loop $zl
      (br_if $zb (f64.lt (local.tee $q (f64.div (local.get $int) (local.get $rf))) (f64.const 9007199254740992)))
      (local.set $int (local.get $q))
      ${pushLeft('(i32.const 48)')}
      (br $zl)))
    (local.set $r (i64.extend_i32_u (local.get $radix)))
    ;; an integer still past 2^53 gives its last digit exactly and the rest as the rounded quotient holds them
    (if (f64.ge (local.get $int) (f64.const 9007199254740992))
      (then
        (local.set $dg (i32.wrap_i64 (i64.rem_u (i64.trunc_f64_u (local.get $int)) (local.get $r))))
        ${pushLeft(digitUnit('(local.get $dg)'))}
        (local.set $int (f64.div (f64.sub (local.get $int) (f64.convert_i32_s (local.get $dg))) (local.get $rf)))))
    (local.set $iv (i64.trunc_f64_u (local.get $int)))
    (loop $il
      (local.set $dg (i32.wrap_i64 (i64.rem_u (local.get $iv) (local.get $r))))
      ${pushLeft(digitUnit('(local.get $dg)'))}
      (local.set $iv (i64.div_u (local.get $iv) (local.get $r)))
      (br_if $il (i64.ne (local.get $iv) (i64.const 0))))
    (if (local.get $neg) (then ${pushLeft('(i32.const 45)')}))
    (local.set $fc (i32.sub (local.get $fc) (local.get $ic)))
    (memory.copy (local.get $buf) ${unitAt('(local.get $ic)')} (i32.shl (local.get $fc) (i32.const 1)))
    (call $__mkstr_scratch (local.get $buf) (local.get $fc)))`


  // The caller owns the complete temporary region from buf to heap top. SSO
  // results retain no pointer into it; long strings replace it with their payload.
  // Shared-memory allocators own their cursor, so they never rewind here.
  ctx.core.stdlib['__mkstr_scratch'] = `(func $__mkstr_scratch (param $buf i32) (param $len i32) (result f64)
    ${!ctx.memory.shared ? `(local $rv f64) (local $off i32)
    (if (i32.gt_u (local.get $len) (i32.const 6))
      (then
        (global.set $__heap (local.get $buf))
        (local.set $off (call $__alloc (i32.add (i32.const 4) (i32.shl (local.get $len) (i32.const 1)))))
        (memory.copy (i32.add (local.get $off) (i32.const 4)) (local.get $buf) (i32.shl (local.get $len) (i32.const 1)))
        (i32.store (local.get $off) (local.get $len))
        (return (call $__mkptr (i32.const ${PTR.STRING}) (i32.const 0) (i32.add (local.get $off) (i32.const 4))))))
    (local.set $rv (call $__mkstr (local.get $buf) (local.get $len)))
    (if (i32.and (i32.wrap_i64 (i64.shr_u (i64.reinterpret_f64 (local.get $rv)) (i64.const ${LAYOUT.AUX_SHIFT}))) (i32.const ${LAYOUT.SSO_BIT}))
      (then (global.set $__heap (local.get $buf))))
    (local.get $rv)` : `(call $__mkstr (local.get $buf) (local.get $len))`})`

  // __mkstr(buf: i32, len: i32) → f64 — copy scratch buffer to heap string.
  // Hot (~60M calls in watr self-compile via __ftoa). bulk memory.copy is ~10× faster than
  // a hand-rolled byte loop (wasm2c lowers it to memcpy under PGO+LTO).
  ctx.core.stdlib['__mkstr'] = `(func $__mkstr (param $buf i32) (param $len i32) (result f64)
    (local $off i32) (local $i i32) (local $packed i64) (local $b i32)
    ;; SSO fast path: ≤6 ASCII bytes pack into the pointer with no allocation, so a
    ;; number-format result doesn't displace a heap-top accumulator — keeping the
    ;; canonical \`s += n.toString(r)\` builder O(n) via the bump-extend path.
    ;; ≤6-ASCII⇒SSO is also the string-module INVARIANT __str_eq relies on.
    (if (i32.le_u (local.get $len) (i32.const 6))
      (then
        (block $heap
          (loop $pk
            (if (i32.lt_u (local.get $i) (local.get $len))
              (then
                (local.set $b (i32.load16_u (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 1)))))
                (br_if $heap (i32.ge_u (local.get $b) (i32.const 0x80)))
                ;; 7-bit ASCII SSO: char i at payload bit i*7; len at payload bits 42-44.
                (local.set $packed (i64.or (local.get $packed)
                  (i64.shl (i64.extend_i32_u (local.get $b)) (i64.mul (i64.extend_i32_u (local.get $i)) (i64.const 7)))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $pk))))
          (return (f64.reinterpret_i64 (i64.or
            (i64.or
              (i64.const ${ptrNanHex(PTR.STRING, LAYOUT.SSO_BIT)})
              (i64.shl (i64.extend_i32_u (local.get $len)) (i64.const 42)))
            (local.get $packed)))))))
    (local.set $off (call $__alloc (i32.add (i32.const 4) (i32.shl (local.get $len) (i32.const 1)))))
    (i32.store (local.get $off) (local.get $len))
    (local.set $off (i32.add (local.get $off) (i32.const 4)))
    (memory.copy (local.get $off) (local.get $buf) (i32.shl (local.get $len) (i32.const 1)))
    (call $__mkptr (i32.const ${PTR.STRING}) (i32.const 0) (local.get $off)))`

  // __ftoa(val: f64, prec: i32, mode: i32) → f64 (NaN-boxed string): Number::toString
  // (ES-exact shortest round-trip digits, Ryū core). `prec`/`mode` are retained by
  // the call sites; toFixed/toExponential/toPrecision use the exact decimal
  // kernels below (__fmt_fixed/__fmt_exp/__fmt_prec).
  ctx.core.stdlib['__ftoa'] = `(func $__ftoa (param $val f64) (param $prec i32) (param $mode i32) (result f64)
    (if (f64.ne (local.get $val) (local.get $val)) (then (return (call $__static_str (i32.const 0)))))
    (if (f64.eq (local.get $val) (f64.const inf)) (then (return (call $__static_str (i32.const 1)))))
    (if (f64.eq (local.get $val) (f64.const -inf)) (then (return (call $__static_str (i32.const 2)))))
    (call $__ftoa_shortest (local.get $val)))`

  // === Exact decimal formatting (Number.prototype.toFixed/toExponential/toPrecision) ===
  // A double is m·2^e exactly; n = round-half-up(|x|·10^t) is computed on a small
  // bignum (32-bit limbs) with no float rounding: multiply by 5^t and shift for
  // t ≥ 0, else shift and divide by ten with the last dropped digit deciding
  // the round (ES 21.1.3.3/21.1.3.2/21.1.3.5: "pick the larger n" on a tie).
  ctx.core.stdlib['__bn_mul_small'] = `(func $__bn_mul_small (param $buf i32) (param $n i32) (param $k i32) (result i32)
    (local $i i32) (local $carry i64) (local $p i64)
    (block $done (loop $l
      (br_if $done (i32.ge_u (local.get $i) (local.get $n)))
      (local.set $p (i64.add (i64.mul (i64.extend_i32_u (i32.load (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 2))))) (i64.extend_i32_u (local.get $k))) (local.get $carry)))
      (i32.store (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 2))) (i32.wrap_i64 (local.get $p)))
      (local.set $carry (i64.shr_u (local.get $p) (i64.const 32)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (if (i64.ne (local.get $carry) (i64.const 0))
      (then (i32.store (i32.add (local.get $buf) (i32.shl (local.get $n) (i32.const 2))) (i32.wrap_i64 (local.get $carry)))
            (local.set $n (i32.add (local.get $n) (i32.const 1)))))
    (local.get $n))`
  ctx.core.stdlib['__bn_mul_pow5'] = `(func $__bn_mul_pow5 (param $buf i32) (param $n i32) (param $t i32) (result i32)
    (block $done (loop $l
      (br_if $done (i32.lt_s (local.get $t) (i32.const 13)))
      (local.set $n (call $__bn_mul_small (local.get $buf) (local.get $n) (i32.const 1220703125)))
      (local.set $t (i32.sub (local.get $t) (i32.const 13)))
      (br $l)))
    (block $done2 (loop $l2
      (br_if $done2 (i32.le_s (local.get $t) (i32.const 0)))
      (local.set $n (call $__bn_mul_small (local.get $buf) (local.get $n) (i32.const 5)))
      (local.set $t (i32.sub (local.get $t) (i32.const 1)))
      (br $l2)))
    (local.get $n))`
  ctx.core.stdlib['__bn_add1'] = `(func $__bn_add1 (param $buf i32) (param $n i32) (result i32)
    (local $i i32) (local $v i32)
    (block $d (loop $l
      (br_if $d (i32.ge_u (local.get $i) (local.get $n)))
      (local.set $v (i32.add (i32.load (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 2)))) (i32.const 1)))
      (i32.store (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 2))) (local.get $v))
      (br_if $d (local.get $v))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $l)))
    (if (i32.eq (local.get $i) (local.get $n))
      (then (i32.store (i32.add (local.get $buf) (i32.shl (local.get $n) (i32.const 2))) (i32.const 1))
            (local.set $n (i32.add (local.get $n) (i32.const 1)))))
    (local.get $n))`
  ctx.core.stdlib['__bn_shl'] = `(func $__bn_shl (param $buf i32) (param $n i32) (param $s i32) (result i32)
    (local $w i32) (local $b i32) (local $i i32) (local $carry i32) (local $v i32)
    (local.set $w (i32.shr_u (local.get $s) (i32.const 5)))
    (local.set $b (i32.and (local.get $s) (i32.const 31)))
    (if (local.get $b) (then
      (block $d (loop $l
        (br_if $d (i32.ge_u (local.get $i) (local.get $n)))
        (local.set $v (i32.load (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 2)))))
        (i32.store (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 2))) (i32.or (i32.shl (local.get $v) (local.get $b)) (local.get $carry)))
        (local.set $carry (i32.shr_u (local.get $v) (i32.sub (i32.const 32) (local.get $b))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $l)))
      (if (local.get $carry) (then
        (i32.store (i32.add (local.get $buf) (i32.shl (local.get $n) (i32.const 2))) (local.get $carry))
        (local.set $n (i32.add (local.get $n) (i32.const 1)))))))
    (if (local.get $w) (then
      (memory.copy (i32.add (local.get $buf) (i32.shl (local.get $w) (i32.const 2))) (local.get $buf) (i32.shl (local.get $n) (i32.const 2)))
      (memory.fill (local.get $buf) (i32.const 0) (i32.shl (local.get $w) (i32.const 2)))
      (local.set $n (i32.add (local.get $n) (local.get $w)))))
    (local.get $n))`
  // Right shift by s bits, rounding on the dropped bit s-1: half up, or half
  // to even when `even` is set (the shortest-digits search; 21.1.3.2 step 10.b).
  ctx.core.stdlib['__bn_shr_round'] = `(func $__bn_shr_round (param $buf i32) (param $n i32) (param $s i32) (param $even i32) (result i32)
    (local $w i32) (local $b i32) (local $i i32) (local $round i32) (local $v i32) (local $carry i32) (local $sticky i32)
    (if (i32.le_s (local.get $s) (i32.const 0)) (then (return (local.get $n))))
    (local.set $w (i32.shr_u (i32.sub (local.get $s) (i32.const 1)) (i32.const 5)))
    (local.set $b (i32.and (i32.sub (local.get $s) (i32.const 1)) (i32.const 31)))
    (local.set $round (if (result i32) (i32.lt_u (local.get $w) (local.get $n))
      (then (i32.and (i32.shr_u (i32.load (i32.add (local.get $buf) (i32.shl (local.get $w) (i32.const 2)))) (local.get $b)) (i32.const 1)))
      (else (i32.const 0))))
    (if (i32.and (local.get $round) (local.get $even)) (then
      ;; a tie only when every bit below the dropped one is zero
      (if (i32.lt_u (local.get $w) (local.get $n))
        (then (local.set $sticky (i32.and (i32.load (i32.add (local.get $buf) (i32.shl (local.get $w) (i32.const 2)))) (i32.sub (i32.shl (i32.const 1) (local.get $b)) (i32.const 1))))))
      (block $sd (loop $sl
        (br_if $sd (i32.or (local.get $sticky) (i32.ge_u (local.get $i) (select (local.get $w) (local.get $n) (i32.lt_u (local.get $w) (local.get $n))))))
        (local.set $sticky (i32.load (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 2)))))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $sl)))
      (local.set $i (i32.const 0))))
    (local.set $w (i32.shr_u (local.get $s) (i32.const 5)))
    (local.set $b (i32.and (local.get $s) (i32.const 31)))
    (if (i32.ge_u (local.get $w) (local.get $n))
      (then (local.set $n (i32.const 0)))
      (else
        (if (local.get $w) (then
          (memory.copy (local.get $buf) (i32.add (local.get $buf) (i32.shl (local.get $w) (i32.const 2))) (i32.shl (i32.sub (local.get $n) (local.get $w)) (i32.const 2)))
          (local.set $n (i32.sub (local.get $n) (local.get $w)))))
        (if (local.get $b) (then
          (local.set $i (local.get $n))
          (block $d (loop $l
            (br_if $d (i32.eqz (local.get $i)))
            (local.set $i (i32.sub (local.get $i) (i32.const 1)))
            (local.set $v (i32.load (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 2)))))
            (i32.store (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 2))) (i32.or (i32.shr_u (local.get $v) (local.get $b)) (local.get $carry)))
            (local.set $carry (i32.shl (local.get $v) (i32.sub (i32.const 32) (local.get $b))))
            (br $l)))))))
    (block $t (loop $tl
      (br_if $t (i32.eqz (local.get $n)))
      (br_if $t (i32.load (i32.add (local.get $buf) (i32.shl (i32.sub (local.get $n) (i32.const 1)) (i32.const 2)))))
      (local.set $n (i32.sub (local.get $n) (i32.const 1)))
      (br $tl)))
    ;; half to even: a tie rounds up only when the kept value is odd
    (if (i32.and (i32.and (local.get $round) (local.get $even)) (i32.eqz (local.get $sticky)))
      (then (local.set $round (if (result i32) (local.get $n) (then (i32.and (i32.load (local.get $buf)) (i32.const 1))) (else (i32.const 0))))))
    (if (local.get $round) (then (local.set $n (call $__bn_add1 (local.get $buf) (local.get $n)))))
    (local.get $n))`
  // Divide by k in place: (remainder, new limb count).
  ctx.core.stdlib['__bn_divmod_small'] = `(func $__bn_divmod_small (param $buf i32) (param $n i32) (param $k i32) (result i32 i32)
    (local $i i32) (local $r i64) (local $cur i64)
    (local.set $i (local.get $n))
    (block $d (loop $l
      (br_if $d (i32.eqz (local.get $i)))
      (local.set $i (i32.sub (local.get $i) (i32.const 1)))
      (local.set $cur (i64.or (i64.shl (local.get $r) (i64.const 32)) (i64.extend_i32_u (i32.load (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 2)))))))
      (i32.store (i32.add (local.get $buf) (i32.shl (local.get $i) (i32.const 2))) (i32.wrap_i64 (i64.div_u (local.get $cur) (i64.extend_i32_u (local.get $k)))))
      (local.set $r (i64.rem_u (local.get $cur) (i64.extend_i32_u (local.get $k))))
      (br $l)))
    (if (i32.and (i32.ne (local.get $n) (i32.const 0)) (i32.eqz (i32.load (i32.add (local.get $buf) (i32.shl (i32.sub (local.get $n) (i32.const 1)) (i32.const 2))))))
      (then (local.set $n (i32.sub (local.get $n) (i32.const 1)))))
    (i32.wrap_i64 (local.get $r)) (local.get $n))`
  // The decimal digits of round-half-up(x·10^t) for finite x ≥ 0, as UTF-16 units at dst; returns the count.
  ctx.core.stdlib['__dec_scaled'] = `(func $__dec_scaled (param $x f64) (param $t i32) (param $dst i32) (param $even i32) (result i32)
    (local $bits i64) (local $m i64) (local $e i32) (local $e2 i32) (local $buf i32) (local $n i32) (local $b i32) (local $d i32)
    (local $rem i32) (local $len i32) (local $i i32) (local $j i32) (local $c i32) (local $sticky i32)
    (local.set $bits (i64.reinterpret_f64 (local.get $x)))
    (local.set $e (i32.wrap_i64 (i64.and (i64.shr_u (local.get $bits) (i64.const 52)) (i64.const 0x7FF))))
    (local.set $m (i64.and (local.get $bits) (i64.const 0xFFFFFFFFFFFFF)))
    (if (i32.eqz (local.get $e))
      (then (local.set $e2 (i32.const -1074)))
      (else (local.set $m (i64.or (local.get $m) (i64.const 0x10000000000000)))
            (local.set $e2 (i32.sub (local.get $e) (i32.const 1075)))))
    (if (i64.eqz (local.get $m)) (then (i32.store16 (local.get $dst) (i32.const 48)) (return (i32.const 1))))
    (local.set $buf (call $__alloc (i32.const 512)))
    (i32.store (local.get $buf) (i32.wrap_i64 (local.get $m)))
    (i32.store offset=4 (local.get $buf) (i32.wrap_i64 (i64.shr_u (local.get $m) (i64.const 32))))
    (local.set $n (if (result i32) (i64.eqz (i64.shr_u (local.get $m) (i64.const 32))) (then (i32.const 1)) (else (i32.const 2))))
    (if (i32.ge_s (local.get $t) (i32.const 0))
      (then
        (local.set $n (call $__bn_mul_pow5 (local.get $buf) (local.get $n) (local.get $t)))
        (local.set $b (i32.add (local.get $e2) (local.get $t)))
        (if (i32.ge_s (local.get $b) (i32.const 0))
          (then (local.set $n (call $__bn_shl (local.get $buf) (local.get $n) (local.get $b))))
          (else (local.set $n (call $__bn_shr_round (local.get $buf) (local.get $n) (i32.sub (i32.const 0) (local.get $b)) (local.get $even))))))
      (else
        (local.set $d (i32.sub (i32.const 0) (local.get $t)))
        (if (i32.ge_s (local.get $e2) (i32.const 0))
          (then (local.set $n (call $__bn_shl (local.get $buf) (local.get $n) (local.get $e2))))
          (else
            (local.set $n (call $__bn_mul_pow5 (local.get $buf) (local.get $n) (i32.sub (i32.const 0) (local.get $e2))))
            (local.set $d (i32.sub (local.get $d) (local.get $e2)))))
        (block $dd (loop $dl
          (br_if $dd (i32.le_s (local.get $d) (i32.const 0)))
          (local.set $sticky (i32.or (local.get $sticky) (i32.ne (local.get $rem) (i32.const 0))))
          (local.set $rem (local.set $n (call $__bn_divmod_small (local.get $buf) (local.get $n) (i32.const 10))))
          (local.set $d (i32.sub (local.get $d) (i32.const 1)))
          (br $dl)))
        ;; the most significant dropped digit decides; an exact half rounds up,
        ;; or to even when asked
        (if (i32.or (i32.gt_s (local.get $rem) (i32.const 5))
              (i32.and (i32.eq (local.get $rem) (i32.const 5))
                (i32.or (i32.or (local.get $sticky) (i32.eqz (local.get $even)))
                  (if (result i32) (local.get $n) (then (i32.and (i32.load (local.get $buf)) (i32.const 1))) (else (i32.const 0))))))
          (then (local.set $n (call $__bn_add1 (local.get $buf) (local.get $n)))))))
    (if (i32.eqz (local.get $n)) (then (i32.store16 (local.get $dst) (i32.const 48)) (return (i32.const 1))))
    (block $gd (loop $gl
      (br_if $gd (i32.eqz (local.get $n)))
      (local.set $rem (local.set $n (call $__bn_divmod_small (local.get $buf) (local.get $n) (i32.const 10))))
      (i32.store16 (i32.add (local.get $dst) (i32.shl (local.get $len) (i32.const 1))) (i32.add (i32.const 48) (local.get $rem)))
      (local.set $len (i32.add (local.get $len) (i32.const 1)))
      (br $gl)))
    (local.set $j (i32.sub (local.get $len) (i32.const 1)))
    (block $rd (loop $rl
      (br_if $rd (i32.ge_s (local.get $i) (local.get $j)))
      (local.set $c (i32.load16_u (i32.add (local.get $dst) (i32.shl (local.get $i) (i32.const 1)))))
      (i32.store16 (i32.add (local.get $dst) (i32.shl (local.get $i) (i32.const 1))) (i32.load16_u (i32.add (local.get $dst) (i32.shl (local.get $j) (i32.const 1)))))
      (i32.store16 (i32.add (local.get $dst) (i32.shl (local.get $j) (i32.const 1))) (local.get $c))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (local.set $j (i32.sub (local.get $j) (i32.const 1)))
      (br $rl)))
    (local.get $len))`
  // Exactly p significant digits of finite x > 0 at dst; returns the decimal exponent of the first digit.
  ctx.core.stdlib['__dec_sig'] = `(func $__dec_sig (param $ax f64) (param $p i32) (param $dst i32) (param $even i32) (result i32)
    (local $E i32) (local $len i32) (local $tries i32) (local $bits i64) (local $e i32) (local $m i64) (local $log2 i32)
    (local.set $bits (i64.reinterpret_f64 (local.get $ax)))
    (local.set $e (i32.wrap_i64 (i64.and (i64.shr_u (local.get $bits) (i64.const 52)) (i64.const 0x7FF))))
    (if (local.get $e)
      (then (local.set $log2 (i32.sub (local.get $e) (i32.const 1023))))
      (else (local.set $m (i64.and (local.get $bits) (i64.const 0xFFFFFFFFFFFFF)))
            (local.set $log2 (i32.sub (i32.sub (i32.const 63) (i32.wrap_i64 (i64.clz (local.get $m)))) (i32.const 1074)))))
    (local.set $E (i32.trunc_f64_s (f64.floor (f64.mul (f64.convert_i32_s (local.get $log2)) (f64.const 0.3010299956639812)))))
    (block $done (loop $l
      (local.set $len (call $__dec_scaled (local.get $ax) (i32.sub (i32.sub (local.get $p) (i32.const 1)) (local.get $E)) (local.get $dst) (local.get $even)))
      (br_if $done (i32.eq (local.get $len) (local.get $p)))
      (br_if $done (i32.ge_s (local.get $tries) (i32.const 8)))
      (local.set $tries (i32.add (local.get $tries) (i32.const 1)))
      (if (i32.gt_s (local.get $len) (local.get $p))
        (then (local.set $E (i32.add (local.get $E) (i32.const 1))))
        (else (local.set $E (i32.sub (local.get $E) (i32.const 1)))))
      (br $l)))
    (local.get $E))`
  // 'e', the sign and the decimal exponent at p; returns the cursor after it.
  ctx.core.stdlib['__fmt_exp_tail'] = `(func $__fmt_exp_tail (param $p i32) (param $E i32) (result i32)
    (local $n i32) (local $i i32) (local $j i32) (local $c i32)
    (i32.store16 (local.get $p) (i32.const 101))
    (local.set $p (i32.add (local.get $p) (i32.const 2)))
    (i32.store16 (local.get $p) (select (i32.const 45) (i32.const 43) (i32.lt_s (local.get $E) (i32.const 0))))
    (local.set $p (i32.add (local.get $p) (i32.const 2)))
    (local.set $E (select (i32.sub (i32.const 0) (local.get $E)) (local.get $E) (i32.lt_s (local.get $E) (i32.const 0))))
    (loop $dl
      (i32.store16 (i32.add (local.get $p) (i32.shl (local.get $n) (i32.const 1))) (i32.add (i32.const 48) (i32.rem_u (local.get $E) (i32.const 10))))
      (local.set $n (i32.add (local.get $n) (i32.const 1)))
      (local.set $E (i32.div_u (local.get $E) (i32.const 10)))
      (br_if $dl (local.get $E)))
    (local.set $j (i32.sub (local.get $n) (i32.const 1)))
    (block $rd (loop $rl
      (br_if $rd (i32.ge_s (local.get $i) (local.get $j)))
      (local.set $c (i32.load16_u (i32.add (local.get $p) (i32.shl (local.get $i) (i32.const 1)))))
      (i32.store16 (i32.add (local.get $p) (i32.shl (local.get $i) (i32.const 1))) (i32.load16_u (i32.add (local.get $p) (i32.shl (local.get $j) (i32.const 1)))))
      (i32.store16 (i32.add (local.get $p) (i32.shl (local.get $j) (i32.const 1))) (local.get $c))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (local.set $j (i32.sub (local.get $j) (i32.const 1)))
      (br $rl)))
    (i32.add (local.get $p) (i32.shl (local.get $n) (i32.const 1))))`
  // Number.prototype.toFixed (21.1.3.3): f fraction digits; |x| ≥ 1e21 formats as ToString.
  ctx.core.stdlib['__fmt_fixed'] = `(func $__fmt_fixed (param $x f64) (param $f i32) (result f64)
    (local $dig i32) (local $out i32) (local $len i32) (local $p i32) (local $i i32) (local $zeros i32) (local $intLen i32)
    (if (f64.ne (local.get $x) (local.get $x)) (then (return (call $__ftoa (local.get $x) (i32.const 0) (i32.const 0)))))
    (if (f64.ge (f64.abs (local.get $x)) (f64.const 1e21)) (then (return (call $__ftoa (local.get $x) (i32.const 0) (i32.const 0)))))
    (local.set $dig (call $__alloc (i32.const 320)))
    (local.set $len (call $__dec_scaled (f64.abs (local.get $x)) (local.get $f) (local.get $dig) (i32.const 0)))
    (local.set $out (call $__alloc (i32.const 260)))
    (local.set $p (local.get $out))
    (if (f64.lt (local.get $x) (f64.const 0))
      (then (i32.store16 (local.get $p) (i32.const 45)) (local.set $p (i32.add (local.get $p) (i32.const 2)))))
    (local.set $intLen (i32.sub (local.get $len) (local.get $f)))
    (if (i32.le_s (local.get $intLen) (i32.const 0))
      (then (i32.store16 (local.get $p) (i32.const 48)) (local.set $p (i32.add (local.get $p) (i32.const 2))))
      (else (memory.copy (local.get $p) (local.get $dig) (i32.shl (local.get $intLen) (i32.const 1)))
            (local.set $p (i32.add (local.get $p) (i32.shl (local.get $intLen) (i32.const 1))))))
    (if (i32.gt_s (local.get $f) (i32.const 0)) (then
      (i32.store16 (local.get $p) (i32.const 46))
      (local.set $p (i32.add (local.get $p) (i32.const 2)))
      (local.set $zeros (select (i32.sub (i32.const 0) (local.get $intLen)) (i32.const 0) (i32.lt_s (local.get $intLen) (i32.const 0))))
      (block $zd (loop $zl
        (br_if $zd (i32.ge_s (local.get $i) (local.get $zeros)))
        (i32.store16 (local.get $p) (i32.const 48))
        (local.set $p (i32.add (local.get $p) (i32.const 2)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $zl)))
      (local.set $intLen (select (local.get $intLen) (i32.const 0) (i32.gt_s (local.get $intLen) (i32.const 0))))
      (memory.copy (local.get $p) (i32.add (local.get $dig) (i32.shl (local.get $intLen) (i32.const 1))) (i32.shl (i32.sub (local.get $f) (local.get $zeros)) (i32.const 1)))
      (local.set $p (i32.add (local.get $p) (i32.shl (i32.sub (local.get $f) (local.get $zeros)) (i32.const 1))))))
    (call $__mkstr (local.get $out) (i32.shr_u (i32.sub (local.get $p) (local.get $out)) (i32.const 1))))`
  // Number.prototype.toExponential (21.1.3.2): f fraction digits, or f = -1 for
  // as many digits as needed (step 10.b: the fewest of which some decimal reads back as
  // x, the nearest such; the digits ToString writes).
  ctx.core.stdlib['__fmt_exp'] = `(func $__fmt_exp (param $x f64) (param $f i32) (result f64)
    (local $dig i32) (local $out i32) (local $len i32) (local $p i32) (local $E i32) (local $ax f64) (local $pc i32) (local $mant i64) (local $i i32)
    (if (f64.ne (local.get $x) (local.get $x)) (then (return (call $__ftoa (local.get $x) (i32.const 0) (i32.const 0)))))
    (if (f64.eq (f64.abs (local.get $x)) (f64.const inf)) (then (return (call $__ftoa (local.get $x) (i32.const 0) (i32.const 0)))))
    (local.set $ax (f64.abs (local.get $x)))
    (local.set $dig (call $__alloc (i32.const 320)))
    (if (f64.eq (local.get $ax) (f64.const 0))
      (then
        (local.set $len (select (i32.add (local.get $f) (i32.const 1)) (i32.const 1) (i32.ge_s (local.get $f) (i32.const 0))))
        (block $zd (loop $zl
          (br_if $zd (i32.ge_s (local.get $i) (local.get $len)))
          (i32.store16 (i32.add (local.get $dig) (i32.shl (local.get $i) (i32.const 1))) (i32.const 48))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $zl))))
      (else
        (if (i32.ge_s (local.get $f) (i32.const 0))
          (then
            (local.set $len (i32.add (local.get $f) (i32.const 1)))
            (local.set $E (call $__dec_sig (local.get $ax) (local.get $len) (local.get $dig) (i32.const 0))))
          (else
            (local.set $pc (i32.const 1))
            (block $sd (loop $sl
              (local.set $E (call $__dec_sig (local.get $ax) (local.get $pc) (local.get $dig) (i32.const 1)))
              (local.set $mant (i64.const 0))
              (local.set $i (i32.const 0))
              (block $md (loop $ml
                (br_if $md (i32.ge_s (local.get $i) (local.get $pc)))
                (local.set $mant (i64.add (i64.mul (local.get $mant) (i64.const 10)) (i64.extend_i32_u (i32.sub (i32.load16_u (i32.add (local.get $dig) (i32.shl (local.get $i) (i32.const 1)))) (i32.const 48)))))
                (local.set $i (i32.add (local.get $i) (i32.const 1)))
                (br $ml)))
              (br_if $sd (f64.eq (call $__dec_to_f64 (local.get $mant) (i32.sub (local.get $E) (i32.sub (local.get $pc) (i32.const 1)))) (local.get $ax)))
              ;; The decimal above the nearest: a power of two stands twice as far from the double
              ;; above it as from the one below, so there the nearest decimal of pc digits may
              ;; miss x where the next one reads back (2^132 is 5.444517870735016e+39, and
              ;; ...015 is the nearer). All nines never get here: 10^(E+1) is one digit.
              (if (f64.eq (call $__dec_to_f64 (i64.add (local.get $mant) (i64.const 1)) (i32.sub (local.get $E) (i32.sub (local.get $pc) (i32.const 1)))) (local.get $ax))
                (then
                  (local.set $mant (i64.add (local.get $mant) (i64.const 1)))
                  (local.set $i (local.get $pc))
                  (loop $wl
                    (local.set $i (i32.sub (local.get $i) (i32.const 1)))
                    (i32.store16 (i32.add (local.get $dig) (i32.shl (local.get $i) (i32.const 1)))
                      (i32.add (i32.const 48) (i32.wrap_i64 (i64.rem_u (local.get $mant) (i64.const 10)))))
                    (local.set $mant (i64.div_u (local.get $mant) (i64.const 10)))
                    (br_if $wl (local.get $i)))
                  (br $sd)))
              (br_if $sd (i32.ge_s (local.get $pc) (i32.const 17)))
              (local.set $pc (i32.add (local.get $pc) (i32.const 1)))
              (br $sl)))
            (local.set $len (local.get $pc))))))
    (local.set $out (call $__alloc (i32.shl (i32.add (local.get $len) (i32.const 12)) (i32.const 1))))
    (local.set $p (local.get $out))
    (if (f64.lt (local.get $x) (f64.const 0))
      (then (i32.store16 (local.get $p) (i32.const 45)) (local.set $p (i32.add (local.get $p) (i32.const 2)))))
    (i32.store16 (local.get $p) (i32.load16_u (local.get $dig)))
    (local.set $p (i32.add (local.get $p) (i32.const 2)))
    (if (i32.gt_s (local.get $len) (i32.const 1)) (then
      (i32.store16 (local.get $p) (i32.const 46))
      (local.set $p (i32.add (local.get $p) (i32.const 2)))
      (memory.copy (local.get $p) (i32.add (local.get $dig) (i32.const 2)) (i32.shl (i32.sub (local.get $len) (i32.const 1)) (i32.const 1)))
      (local.set $p (i32.add (local.get $p) (i32.shl (i32.sub (local.get $len) (i32.const 1)) (i32.const 1))))))
    (local.set $p (call $__fmt_exp_tail (local.get $p) (local.get $E)))
    (call $__mkstr (local.get $out) (i32.shr_u (i32.sub (local.get $p) (local.get $out)) (i32.const 1))))`
  // Number.prototype.toPrecision (21.1.3.5): p significant digits, exponential
  // form outside 1e-6 ≤ |x| < 10^p.
  ctx.core.stdlib['__fmt_prec'] = `(func $__fmt_prec (param $x f64) (param $pr i32) (result f64)
    (local $dig i32) (local $out i32) (local $p i32) (local $E i32) (local $ax f64) (local $i i32)
    (if (f64.ne (local.get $x) (local.get $x)) (then (return (call $__ftoa (local.get $x) (i32.const 0) (i32.const 0)))))
    (if (f64.eq (f64.abs (local.get $x)) (f64.const inf)) (then (return (call $__ftoa (local.get $x) (i32.const 0) (i32.const 0)))))
    (local.set $ax (f64.abs (local.get $x)))
    (local.set $dig (call $__alloc (i32.const 320)))
    (if (f64.eq (local.get $ax) (f64.const 0))
      (then
        (block $zd (loop $zl
          (br_if $zd (i32.ge_s (local.get $i) (local.get $pr)))
          (i32.store16 (i32.add (local.get $dig) (i32.shl (local.get $i) (i32.const 1))) (i32.const 48))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $zl))))
      (else (local.set $E (call $__dec_sig (local.get $ax) (local.get $pr) (local.get $dig) (i32.const 0)))))
    (local.set $out (call $__alloc (i32.shl (i32.add (local.get $pr) (i32.const 24)) (i32.const 1))))
    (local.set $p (local.get $out))
    (if (f64.lt (local.get $x) (f64.const 0))
      (then (i32.store16 (local.get $p) (i32.const 45)) (local.set $p (i32.add (local.get $p) (i32.const 2)))))
    (if (i32.or (i32.lt_s (local.get $E) (i32.const -6)) (i32.ge_s (local.get $E) (local.get $pr)))
      (then
        (i32.store16 (local.get $p) (i32.load16_u (local.get $dig)))
        (local.set $p (i32.add (local.get $p) (i32.const 2)))
        (if (i32.gt_s (local.get $pr) (i32.const 1)) (then
          (i32.store16 (local.get $p) (i32.const 46))
          (local.set $p (i32.add (local.get $p) (i32.const 2)))
          (memory.copy (local.get $p) (i32.add (local.get $dig) (i32.const 2)) (i32.shl (i32.sub (local.get $pr) (i32.const 1)) (i32.const 1)))
          (local.set $p (i32.add (local.get $p) (i32.shl (i32.sub (local.get $pr) (i32.const 1)) (i32.const 1))))))
        (local.set $p (call $__fmt_exp_tail (local.get $p) (local.get $E))))
      (else (if (i32.eq (local.get $E) (i32.sub (local.get $pr) (i32.const 1)))
        (then
          (memory.copy (local.get $p) (local.get $dig) (i32.shl (local.get $pr) (i32.const 1)))
          (local.set $p (i32.add (local.get $p) (i32.shl (local.get $pr) (i32.const 1)))))
        (else (if (i32.ge_s (local.get $E) (i32.const 0))
          (then
            (memory.copy (local.get $p) (local.get $dig) (i32.shl (i32.add (local.get $E) (i32.const 1)) (i32.const 1)))
            (local.set $p (i32.add (local.get $p) (i32.shl (i32.add (local.get $E) (i32.const 1)) (i32.const 1))))
            (i32.store16 (local.get $p) (i32.const 46))
            (local.set $p (i32.add (local.get $p) (i32.const 2)))
            (memory.copy (local.get $p) (i32.add (local.get $dig) (i32.shl (i32.add (local.get $E) (i32.const 1)) (i32.const 1))) (i32.shl (i32.sub (i32.sub (local.get $pr) (local.get $E)) (i32.const 1)) (i32.const 1)))
            (local.set $p (i32.add (local.get $p) (i32.shl (i32.sub (i32.sub (local.get $pr) (local.get $E)) (i32.const 1)) (i32.const 1)))))
          (else
            (i32.store16 (local.get $p) (i32.const 48))
            (i32.store16 offset=2 (local.get $p) (i32.const 46))
            (local.set $p (i32.add (local.get $p) (i32.const 4)))
            (local.set $i (i32.const 0))
            (block $zd (loop $zl
              (br_if $zd (i32.ge_s (local.get $i) (i32.sub (i32.const -1) (local.get $E))))
              (i32.store16 (local.get $p) (i32.const 48))
              (local.set $p (i32.add (local.get $p) (i32.const 2)))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br $zl)))
            (memory.copy (local.get $p) (local.get $dig) (i32.shl (local.get $pr) (i32.const 1)))
            (local.set $p (i32.add (local.get $p) (i32.shl (local.get $pr) (i32.const 1))))))))))
    (call $__mkstr (local.get $out) (i32.shr_u (i32.sub (local.get $p) (local.get $out)) (i32.const 1))))`


  // __static_str(id: i32) → f64 — create heap string from data segment
  // 0=NaN 1=Infinity 2=-Infinity 3=true 4=false 5=null 6=undefined 7=[Array] 8=[Object]
  // Thunked: shared memory has no active data segment at 0 — the static-string
  // region is memory.init'd into __alloc'd space at start (compile/index.js) and
  // reads rebase off $__staticBase. Owned memory keeps absolute offsets (base 0).
  ctx.core.stdlib['__static_str'] = () => {
    if (ctx.memory.shared && !ctx.scope.globals.has('__staticBase')) declGlobal('__staticBase', 'i32')
    return `(func $__static_str (param $id i32) (result f64)
    (local $src i32) (local $len i32)
    (local.set $src (i32.const 0)) (local.set $len (i32.const 0))
    (if (i32.eqz (local.get $id))                   (then (local.set $len (i32.const 3))))
    (if (i32.eq (local.get $id) (i32.const 1)) (then (local.set $src (i32.const 6))  (local.set $len (i32.const 8))))
    (if (i32.eq (local.get $id) (i32.const 2)) (then (local.set $src (i32.const 22)) (local.set $len (i32.const 9))))
    (if (i32.eq (local.get $id) (i32.const 3)) (then (local.set $src (i32.const 40)) (local.set $len (i32.const 4))))
    (if (i32.eq (local.get $id) (i32.const 4)) (then (local.set $src (i32.const 48)) (local.set $len (i32.const 5))))
    (if (i32.eq (local.get $id) (i32.const 5)) (then (local.set $src (i32.const 58)) (local.set $len (i32.const 4))))
    (if (i32.eq (local.get $id) (i32.const 6)) (then (local.set $src (i32.const 66)) (local.set $len (i32.const 9))))
    (if (i32.eq (local.get $id) (i32.const 7)) (then (local.set $src (i32.const 84)) (local.set $len (i32.const 7))))
    (if (i32.eq (local.get $id) (i32.const 8)) (then (local.set $src (i32.const 98)) (local.set $len (i32.const 8))))
    (if (i32.eq (local.get $id) (i32.const 9)) (then (local.set $src (i32.const 114)) (local.set $len (i32.const 2))))
    (if (i32.eq (local.get $id) (i32.const 10)) (then (local.set $src (i32.const 118)) (local.set $len (i32.const 9))))
    (if (i32.eq (local.get $id) (i32.const 11)) (then (local.set $src (i32.const 136)) (local.set $len (i32.const 9))))
    (if (i32.eq (local.get $id) (i32.const 12)) (then (local.set $src (i32.const 154)) (local.set $len (i32.const 15))))
    (if (i32.eq (local.get $id) (i32.const 13)) (then (local.set $src (i32.const 184)) (local.set $len (i32.const 12))))
    (if (i32.eq (local.get $id) (i32.const 14)) (then (local.set $src (i32.const 208)) (local.set $len (i32.const 12))))
    (if (i32.eq (local.get $id) (i32.const 15)) (then (local.set $src (i32.const 232)) (local.set $len (i32.const 20))))
    (if (i32.eq (local.get $id) (i32.const 16)) (then (local.set $src (i32.const 272)) (local.set $len (i32.const 29))))
    (call $__mkstr ${ctx.memory.shared ? '(i32.add (global.get $__staticBase) (local.get $src))' : '(local.get $src)'} (local.get $len)))`
  }

  // R: Static strings seeded at address 0. Compile.js strips if __static_str unused.
  // 0=NaN 1=Infinity 2=-Infinity 3=true 4=false 5=null 6=undefined 7=[Array] 8=[Object]
  // 9=ok 10=not-equal 11=timed-out (Atomics.wait results, module/atomics.js)
  // Padded to 16 so stripping the prefix keeps every later alignment.
  // 12=[object Object] 13=[object Map] 14=[object Set] 15=[object ArrayBuffer] 16=function () { [native code] }
  const staticStr = 'NaNInfinity-Infinitytruefalsenullundefined[Array][Object]oknot-equaltimed-out[object Object][object Map][object Set][object ArrayBuffer]function () { [native code] }'
  dataPush(stringBytes(staticStr))
  dataAlign(16)
  ctx.runtime.staticDataLen = dataLen()

  // Three exact correction bits per exponent (-342..308) extend Ryū's shared
  // power generator to the 128-bit entries needed by decimal parsing. Negative
  // powers subtract code+1; nonnegative powers add code. No second power table.
  ctx.runtime.elTable = hexBytes('80e709aaa5b790f9ec5aaa379a32cc6fae587f0715306fde1dc7a20e5bf8bf79bdc9cc5efd430ec9e381d554de80bdf11331eacce46fd56ea21c372103bf6f8c16dbf05a66ac3965625ffe69c78d48ed8641c1be802a4b19184d326acd60f1fa667bf6b7573e16004f833e95b9f9376fcbab9e9714faa495e784f233cf6be0cd0100000000000000000000000000000000000000c0b220aa4f7c4537d17c7a84602633335baf79be4c5b81736bc1b0009ffdc40fb26cf8e13325c25865c7286a4857d947d7d6d245def2c64c0363289d38e85af57c4ea13b7fac6570cac8b263bd7ff74195c1c11beb412b5b66ddfe0ce208253200')

  // Register the stdlib function (no data appended here — see compile/index.js hook)
  ctx.core.stdlib['__dec_to_f64'] = DEC_TO_F64_WAT

  // === Ryū shortest round-trip float→decimal (Adams, PLDI'18) ===
  // Digit core for the default String(number)/template/JSON.stringify path: the
  // unique shortest digit string that parses back to the same f64 bits, with ES
  // Number::toString notation rules applied on top. Ported from the reference
  // d2s.c (github.com/ulfjack/ryu, Apache-2.0/Boost-1.0), full-table variant.
  //
  // Size-optimized table (reference RYU_OPTIMIZE_SIZE, d2s_small_table.h):
  // instead of all 618 required 128-bit powers of 5 (~9.7KB), store every 26th
  // power (plus 5^0..5^25 as u64 and 2-bit rounding-error offsets) and rebuild
  // any entry with one extra 64×128 multiply per call ($__ryu_pow5) — verified
  // entry-exact against the full reference tables for all 618 indices.
  // Seed layout at $__ryu_tbl (828 bytes, LE):
  //   +0   DOUBLE_POW5_INV_SPLIT2[15]  (lo,hi u64 pairs — 1/5^(26k), 126-bit)
  //   +240 DOUBLE_POW5_SPLIT2[13]      (lo,hi u64 pairs — 5^(26k), 125-bit)
  //   +448 DOUBLE_POW5_TABLE[26]       (5^0..5^25 as u64)
  //   +656 POW5_INV_OFFSETS[22]        (u32 bitmaps, 2 bits per index)
  //   +744 POW5_OFFSETS[21]            (u32 bitmaps, 2 bits per index)
  const RYU_SEED_HEX = '01000000000000000000000000000020345065c05fc9a652bb13cbaec440c21806c8df7100d5a87cf56f0fda58fc27136e4756357d24206502c7e768e48ca41de9e60268d7cd39617977fcc2405bef16798cde43ffa751f991f3b278f5bdbe11e857e9d6e8bee87bb054ac8f848d751bea23a499e9f9d38bb7a3714061da3e15cee33ecb73f948088c97b427d51b7010a2bfefb9eb8532154db44db49bbb6f1996b6076cf8e7eead36d9b4f59135ae13222218af4e6a684d91daaa3d4f40741e9fbd9ee006a1c09857c2a7fda40e90170e7d497173e3208fb220d87605143b12853d7434811343b0ad297a5f27f4351c000000000000000000000000000000100000000000000000b9340332b7f4ad1410db1ab30892540e0d307d951447ba1a66088f4d26adc66df598bf85e2b74511ca96853d92bd1debfca11860dcef52163c92ae220bb8c1b4839d2d5b0562da1c304c7e8f4e8bb25b16f4529f8b56a512fbd4827643ed8af08fe7f9311565191850f19bd94a13eeb4284cf0a686c1251f035fc270cb9e4916e642889c44eb2014b0650836ad6ea58585f0ca14e2fd031a0b899979d5b13d09d8da973a35ebcf10ac363f5e73bb38cf3e6752fa44afba150100000000000000050000000000000019000000000000007d000000000000007102000000000000350c000000000000093d0000000000002d31010000000000e1f505000000000065cd1d0000000000f902950000000000dd0ee90200000000514a8d0e000000009573c24800000000e941cc6b010000008d49fd1a07000000c16ff28623000000c52ebca2b1000000d9e9ac2d780300003d9160e45811000031d6e275bc560000f52e6e4daeb10100c9ea268367780800ed95c28f055a2a00a1edccce1bc2d30025a4000a8bca220454455454455505040010041014044000000001405555154154040000440001000000004041000044504445505400555554556551004000400100000100050100115451515455550500154150000004401001040500000000000000000000000000000000000000000000004095596959555554551555555604051541105455404551554440455044505555450040004040044496655556554540455451411540559155555555405105010000'
  ctx.runtime.ryuTable = hexBytes(RYU_SEED_HEX)

  // 64×64 → high 64 bits, via 32-bit limb products (wasm has no mul-high).
  ctx.core.stdlib['__ryu_mulhi'] = `(func $__ryu_mulhi (param $a i64) (param $b i64) (result i64)
    (local $a0 i64) (local $a1 i64) (local $b0 i64) (local $b1 i64) (local $mid i64) (local $mid2 i64)
    (local.set $a0 (i64.and (local.get $a) (i64.const 0xFFFFFFFF)))
    (local.set $a1 (i64.shr_u (local.get $a) (i64.const 32)))
    (local.set $b0 (i64.and (local.get $b) (i64.const 0xFFFFFFFF)))
    (local.set $b1 (i64.shr_u (local.get $b) (i64.const 32)))
    (local.set $mid (i64.add (i64.mul (local.get $a1) (local.get $b0))
      (i64.shr_u (i64.mul (local.get $a0) (local.get $b0)) (i64.const 32))))
    (local.set $mid2 (i64.add (i64.mul (local.get $a0) (local.get $b1))
      (i64.and (local.get $mid) (i64.const 0xFFFFFFFF))))
    (i64.add (i64.add (i64.mul (local.get $a1) (local.get $b1))
      (i64.shr_u (local.get $mid) (i64.const 32)))
      (i64.shr_u (local.get $mid2) (i64.const 32))))`

  // Unsigned 64×128 → 192 bits, least-significant limb first. Decimal parsing,
  // power reconstruction and float formatting share the same carry arithmetic.
  ctx.core.stdlib['__umul128'] = `(func $__umul128
    (param $m i64) (param $lo i64) (param $hi i64) (result i64 i64 i64)
    (local $h0 i64) (local $mid i64) (local $top i64)
    (local.set $h0 (call $__ryu_mulhi (local.get $m) (local.get $lo)))
    (local.set $mid (i64.add (local.get $h0) (i64.mul (local.get $m) (local.get $hi))))
    (local.set $top (i64.add (call $__ryu_mulhi (local.get $m) (local.get $hi))
      (i64.extend_i32_u (i64.lt_u (local.get $mid) (local.get $h0)))))
    (i64.mul (local.get $m) (local.get $lo))
    (local.get $mid)
    (local.get $top))`

  // (m × entry) >> j; 64 < j < 128, result proven to fit u64.
  ctx.core.stdlib['__ryu_mulshift'] = `(func $__ryu_mulshift
    (param $m i64) (param $lo i64) (param $hi i64) (param $j i32) (result i64)
    (local $mid i64) (local $top i64) (local $d i64)
    (call $__umul128 (local.get $m) (local.get $lo) (local.get $hi))
    (local.set $top)
    (local.set $mid)
    (drop)
    (local.set $d (i64.extend_i32_u (i32.sub (local.get $j) (i32.const 64))))
    (i64.or (i64.shr_u (local.get $mid) (local.get $d))
      (i64.shl (local.get $top) (i64.sub (i64.const 64) (local.get $d)))))`

  // vr, vp and vm of one entry at once (Ryū d2s.c mulShiftAll64): the 192-bit
  // product of 2m and the entry, and that product plus or less the entry, shifted
  // by j; $mv is 4m. One product where three were.
  ctx.core.stdlib['__ryu_mulshift3'] = `(func $__ryu_mulshift3
    (param $mv i64) (param $lo i64) (param $hi i64) (param $j i32) (param $mmShift i64) (result i64 i64 i64)
    (local $plo i64) (local $pmid i64) (local $phi i64) (local $d i64)
    (local $lo2 i64) (local $mid2 i64) (local $hi2 i64) (local $lo3 i64) (local $mid3 i64) (local $hi3 i64) (local $lo4 i64) (local $mid4 i64) (local $hi4 i64)
    (call $__umul128 (i64.shr_u (local.get $mv) (i64.const 1)) (local.get $lo) (local.get $hi))
    (local.set $phi)
    (local.set $pmid)
    (local.set $plo)
    (local.set $d (i64.extend_i32_u (i32.sub (local.get $j) (i32.const 65))))
    (local.set $lo2 (i64.add (local.get $plo) (local.get $lo)))
    (local.set $mid2 (i64.add (i64.add (local.get $pmid) (local.get $hi)) (i64.extend_i32_u (i64.lt_u (local.get $lo2) (local.get $plo)))))
    (local.set $hi2 (i64.add (local.get $phi) (i64.extend_i32_u (i64.lt_u (local.get $mid2) (local.get $pmid)))))
    ;; vr
    (i64.or (i64.shr_u (local.get $pmid) (local.get $d)) (i64.shl (local.get $phi) (i64.sub (i64.const 64) (local.get $d))))
    ;; vp
    (i64.or (i64.shr_u (local.get $mid2) (local.get $d)) (i64.shl (local.get $hi2) (i64.sub (i64.const 64) (local.get $d))))
    ;; vm: 2m less the entry where mmShift is 1, else 4m less it, shifted one further
    (if (result i64) (i64.eq (local.get $mmShift) (i64.const 1))
      (then
        (local.set $lo3 (i64.sub (local.get $plo) (local.get $lo)))
        (local.set $mid3 (i64.sub (i64.sub (local.get $pmid) (local.get $hi)) (i64.extend_i32_u (i64.gt_u (local.get $lo3) (local.get $plo)))))
        (local.set $hi3 (i64.sub (local.get $phi) (i64.extend_i32_u (i64.gt_u (local.get $mid3) (local.get $pmid)))))
        (i64.or (i64.shr_u (local.get $mid3) (local.get $d)) (i64.shl (local.get $hi3) (i64.sub (i64.const 64) (local.get $d)))))
      (else
        (local.set $lo3 (i64.add (local.get $plo) (local.get $plo)))
        (local.set $mid3 (i64.add (i64.add (local.get $pmid) (local.get $pmid)) (i64.extend_i32_u (i64.lt_u (local.get $lo3) (local.get $plo)))))
        (local.set $hi3 (i64.add (i64.add (local.get $phi) (local.get $phi)) (i64.extend_i32_u (i64.lt_u (local.get $mid3) (local.get $pmid)))))
        (local.set $lo4 (i64.sub (local.get $lo3) (local.get $lo)))
        (local.set $mid4 (i64.sub (i64.sub (local.get $mid3) (local.get $hi)) (i64.extend_i32_u (i64.gt_u (local.get $lo4) (local.get $lo3)))))
        (local.set $hi4 (i64.sub (local.get $hi3) (i64.extend_i32_u (i64.gt_u (local.get $mid4) (local.get $mid3)))))
        (local.set $d (i64.add (local.get $d) (i64.const 1)))
        (i64.or (i64.shr_u (local.get $mid4) (local.get $d)) (i64.shl (local.get $hi4) (i64.sub (i64.const 64) (local.get $d)))))))`

  // Rebuild the power-of-five entry for index $i as a pair of i64 lanes:
  // seed × 5^offset, shifted back into the 125/126-bit window, plus the stored
  // 2-bit rounding offset (reference double_computePow5/double_computeInvPow5).
  ctx.core.stdlib['__ryu_pow5'] = () => {
    if (!ctx.scope.globals.has('__ryu_tbl')) declGlobal('__ryu_tbl', 'i32')
    return `(func $__ryu_pow5 (param $i i32) (param $inv i32) (result i64 i64)
    (local $base i32) (local $base2 i32) (local $off i32) (local $mul i32)
    (local $mlo i64) (local $mhi i64) (local $m i64) (local $a i64)
    (local $prodLo i64) (local $prodMid i64) (local $prodHi i64) (local $delta i64)
    (local $rLo i64) (local $rHi i64) (local $e i64)
    (if (local.get $inv)
      (then
        (local.set $base (i32.div_u (i32.add (local.get $i) (i32.const 25)) (i32.const 26)))
        (local.set $base2 (i32.mul (local.get $base) (i32.const 26)))
        (local.set $off (i32.sub (local.get $base2) (local.get $i)))
        (local.set $mul (i32.add (global.get $__ryu_tbl) (i32.shl (local.get $base) (i32.const 4)))))
      (else
        (local.set $base (i32.div_u (local.get $i) (i32.const 26)))
        (local.set $base2 (i32.mul (local.get $base) (i32.const 26)))
        (local.set $off (i32.sub (local.get $i) (local.get $base2)))
        (local.set $mul (i32.add (i32.add (global.get $__ryu_tbl) (i32.const 240)) (i32.shl (local.get $base) (i32.const 4))))))
    (local.set $mlo (i64.load (local.get $mul)))
    (local.set $mhi (i64.load (i32.add (local.get $mul) (i32.const 8))))
    (if (i32.eqz (local.get $off))
      (then (return (local.get $mlo) (local.get $mhi))))
    (local.set $m (i64.load (i32.add (i32.add (global.get $__ryu_tbl) (i32.const 448)) (i32.shl (local.get $off) (i32.const 3)))))
    (call $__umul128 (local.get $m)
      (i64.sub (local.get $mlo) (i64.extend_i32_u (local.get $inv))) (local.get $mhi))
    (local.set $prodHi)
    (local.set $prodMid)
    (local.set $prodLo)
    ;; delta = |pow5bits(i) - pow5bits(base2)| ∈ (0, 64)
    (local.set $delta (i64.extend_i32_u (i32.sub
      (i32.shr_u (i32.mul (select (local.get $base2) (local.get $i) (local.get $inv)) (i32.const 1217359)) (i32.const 19))
      (i32.shr_u (i32.mul (select (local.get $i) (local.get $base2) (local.get $inv)) (i32.const 1217359)) (i32.const 19)))))
    ;; Shift the 192-bit product back into the normalized window.
    (local.set $rLo (i64.or (i64.shr_u (local.get $prodLo) (local.get $delta))
      (i64.shl (local.get $prodMid) (i64.sub (i64.const 64) (local.get $delta)))))
    (local.set $rHi (i64.or (i64.shr_u (local.get $prodMid) (local.get $delta))
      (i64.shl (local.get $prodHi) (i64.sub (i64.const 64) (local.get $delta)))))
    ;; + stored 2-bit error (+1 more for the inverse table)
    (local.set $e (i64.add
      (i64.and (i64.extend_i32_u (i32.shr_u
        (i32.load (i32.add (i32.add (global.get $__ryu_tbl) (select (i32.const 656) (i32.const 744) (local.get $inv)))
          (i32.shl (i32.div_u (local.get $i) (i32.const 16)) (i32.const 2))))
        (i32.shl (i32.rem_u (local.get $i) (i32.const 16)) (i32.const 1)))) (i64.const 3))
      (i64.extend_i32_u (local.get $inv))))
    (local.set $a (i64.add (local.get $rLo) (local.get $e)))
    (local.set $rHi (i64.add (local.get $rHi) (i64.extend_i32_u (i64.lt_u (local.get $a) (local.get $rLo)))))
    (local.get $a)
    (local.get $rHi))`
  }

  // divisible by 5^p?
  ctx.core.stdlib['__ryu_pow5div'] = `(func $__ryu_pow5div (param $v i64) (param $p i32) (result i32)
    (block $out (loop $l
      (br_if $out (i32.le_s (local.get $p) (i32.const 0)))
      (if (i64.ne (i64.rem_u (local.get $v) (i64.const 5)) (i64.const 0)) (then (return (i32.const 0))))
      (local.set $v (i64.div_u (local.get $v) (i64.const 5)))
      (local.set $p (i32.sub (local.get $p) (i32.const 1)))
      (br $l)))
    (i32.const 1))`

  // Shortest-round-trip ToString(number). Transcribes d2s.c's d2d (same local
  // names where possible: mv/vp/vr/vm, q, e10, acceptBounds≡$even) and renders
  // per ES Number::toString: n = e10+len is the decimal-point position; k≤n≤21
  // plain integer, 0<n≤21 embedded point, -6<n≤0 leading zeros, else d.dddde±k.
  // A short decimal's string (any program formatting prices, coordinates,
  // rates): the units at $buf, their count returned, 0 where the value is none.
  // For 10^-6 <= |v| < 10^15 not an integer, the first f whose integer c, the one below
  // |v|·10^f or the one above it, reads back (c / 10^f, the parse of its decimal)
  // is the shortest form, f digits after the point, where c < 10^15: the product's
  // error and the form's distance sum under 1, and two decimals of 15 digits or
  // fewer never round to one double (DBL_DIG), so one candidate at most reads
  // back and none is closer. A longer form, or a smaller value, is Ryū's.
  ctx.core.stdlib['__ftoa_short'] = `(func $__ftoa_short (param $val f64) (param $buf i32) (result i32)
    (local $a f64) (local $p f64) (local $s f64) (local $c f64) (local $t f64)
    (local $f i32) (local $len i32) (local $i i32) (local $at i32) (local $m i64) (local $q i64)
    (local.set $a (f64.abs (local.get $val)))
    ;; an integer is its own digits (__ftoa_into)
    (if (i32.or (i32.eqz (i32.and (f64.ge (local.get $a) (f64.const 1e-6)) (f64.lt (local.get $a) (f64.const 1e15))))
          (f64.eq (f64.floor (local.get $a)) (local.get $a)))
      (then (return (i32.const 0))))
    (local.set $p (f64.const 1))
    (block $hit (loop $try
      (local.set $f (i32.add (local.get $f) (i32.const 1)))
      (local.set $p (f64.mul (local.get $p) (f64.const 10)))
      (local.set $s (f64.mul (local.get $a) (local.get $p)))
      (if (f64.ge (local.get $s) (f64.const 1e15)) (then (return (i32.const 0))))
      (local.set $c (f64.floor (local.get $s)))
      ;; a candidate reads back only within s·2^-52 of s (the product's rounding and
      ;; the form's distance, half an ulp each): farther from both integers, none does
      (local.set $t (f64.sub (local.get $s) (local.get $c)))
      (br_if $try (i32.and (f64.gt (local.get $t) (f64.mul (local.get $s) (f64.const 8.881784197001252e-16)))
        (f64.lt (local.get $t) (f64.sub (f64.const 1) (f64.mul (local.get $s) (f64.const 8.881784197001252e-16))))))
      (br_if $hit (f64.eq (f64.div (local.get $c) (local.get $p)) (local.get $a)))
      (local.set $c (f64.add (local.get $c) (f64.const 1)))
      (br_if $hit (f64.eq (f64.div (local.get $c) (local.get $p)) (local.get $a)))
      (br $try)))
    ;; |v| >= 1: its integer's digits, the point, f digits; below 1: "0.", f digits
    (local.set $len (i32.add (local.get $f) (i32.const 2)))
    (if (f64.ge (local.get $a) (f64.const 1)) (then
      (local.set $len (i32.add (local.get $f) (i32.const 1)))
      (local.set $t (f64.const 1))
      (block $nd (loop $digit
        (br_if $nd (f64.gt (local.get $t) (local.get $a)))
        (local.set $len (i32.add (local.get $len) (i32.const 1)))
        (local.set $t (f64.mul (local.get $t) (f64.const 10)))
        (br $digit)))))
    (local.set $at (local.get $buf))
    (if (f64.lt (local.get $val) (f64.const 0)) (then
      (i32.store16 (local.get $at) (i32.const 45))
      (local.set $at (i32.add (local.get $at) (i32.const 2)))
      (local.set $len (i32.add (local.get $len) (i32.const 1)))))
    (local.set $at (i32.add (local.get $buf) (i32.shl (local.get $len) (i32.const 1))))
    (local.set $m (i64.trunc_f64_u (local.get $c)))
    (block $fd (loop $frac
      (br_if $fd (i32.ge_u (local.get $i) (local.get $f)))
      (local.set $at (i32.sub (local.get $at) (i32.const 2)))
      (local.set $q (i64.div_u (local.get $m) (i64.const 10)))
      (i32.store16 (local.get $at) (i32.add (i32.const 48) (i32.wrap_i64 (i64.sub (local.get $m) (i64.mul (local.get $q) (i64.const 10))))))
      (local.set $m (local.get $q))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $frac)))
    (local.set $at (i32.sub (local.get $at) (i32.const 2)))
    (i32.store16 (local.get $at) (i32.const 46))
    (loop $int
      (local.set $at (i32.sub (local.get $at) (i32.const 2)))
      (local.set $q (i64.div_u (local.get $m) (i64.const 10)))
      (i32.store16 (local.get $at) (i32.add (i32.const 48) (i32.wrap_i64 (i64.sub (local.get $m) (i64.mul (local.get $q) (i64.const 10))))))
      (local.set $m (local.get $q))
      (br_if $int (i64.ne (local.get $m) (i64.const 0))))
    (local.get $len))`

  // The units of a finite value's string at $buf, the count returned: 192 bytes
  // there are its room (the digits reversed at +64), so a caller writes them into
  // its own buffer (JSON.stringify's) with no string between.
  ctx.core.stdlib['__ftoa_into'] = () => `(func $__ftoa_into (param $val f64) (param $buf i32) (result i32)
    (local $bits i64) (local $ieeeM i64) (local $ieeeE i32)
    (local $e2 i32) (local $m2 i64) (local $even i32) (local $mmShift i64) (local $mv i64)
    (local $vr i64) (local $vp i64) (local $vm i64) (local $h0 i64) (local $t i64) (local $d10 i64)
    (local $e10 i32) (local $q i32) (local $k i32) (local $sh i32) (local $powLo i64) (local $powHi i64)
    (local $vmTZ i32) (local $vrTZ i32) (local $removed i32) (local $last i32) (local $roundUp i32)
    (local $out i64) (local $scr i32) (local $pos i32) (local $olen i32) (local $n i32) (local $i i32)
    (local $a f64)
    (local.set $scr (i32.add (local.get $buf) (i32.const 64)))
    (if (f64.eq (local.get $val) (f64.const 0))
      (then
        (i32.store16 (local.get $buf) (i32.const 48))
        (return (i32.const 1))))
    ${lean ? '' : '(if (local.tee $pos (call $__ftoa_short (local.get $val) (local.get $buf))) (then (return (local.get $pos))))'}
    (local.set $bits (i64.reinterpret_f64 (local.get $val)))
    (if (i64.lt_s (local.get $bits) (i64.const 0))
      (then
        (i32.store16 (local.get $buf) (i32.const 45))
        (local.set $pos (i32.const 1))))
    (block $digits
    ;; An integer below 2^53 is its own digits: the shortest form that reads back as it.
    (local.set $a (f64.abs (local.get $val)))
    (if (i32.and (f64.lt (local.get $a) (f64.const 9007199254740992)) (f64.eq (f64.nearest (local.get $a)) (local.get $a)))
      (then
        (local.set $out (i64.trunc_f64_u (local.get $a)))
        (br $digits)))
    (local.set $ieeeM (i64.and (local.get $bits) (i64.const 0xFFFFFFFFFFFFF)))
    (local.set $ieeeE (i32.wrap_i64 (i64.and (i64.shr_u (local.get $bits) (i64.const 52)) (i64.const 0x7FF))))
    ;; m2·2^e2 = |val|·2^-2 — two extra bits for the halfway-boundary math
    (if (i32.eqz (local.get $ieeeE))
      (then
        (local.set $e2 (i32.const -1076))
        (local.set $m2 (local.get $ieeeM)))
      (else
        (local.set $e2 (i32.sub (local.get $ieeeE) (i32.const 1077)))
        (local.set $m2 (i64.or (i64.const 0x10000000000000) (local.get $ieeeM)))))
    (local.set $even (i64.eqz (i64.and (local.get $m2) (i64.const 1))))
    (local.set $mv (i64.shl (local.get $m2) (i64.const 2)))
    (local.set $mmShift (i64.extend_i32_u (i32.or
      (i64.ne (local.get $ieeeM) (i64.const 0))
      (i32.le_s (local.get $ieeeE) (i32.const 1)))))
    (if (i32.ge_s (local.get $e2) (i32.const 0))
      (then
        ;; q = log10Pow2(e2) - (e2 > 3); shift = -e2 + q + 125 + (pow5bits(q)-1)
        (local.set $q (i32.sub
          (i32.shr_u (i32.mul (local.get $e2) (i32.const 78913)) (i32.const 18))
          (i32.gt_s (local.get $e2) (i32.const 3))))
        (local.set $e10 (local.get $q))
        (local.set $sh (i32.add
          (i32.add (i32.sub (local.get $q) (local.get $e2)) (i32.const 125))
          (i32.shr_u (i32.mul (local.get $q) (i32.const 1217359)) (i32.const 19))))
        (call $__ryu_pow5 (local.get $q) (i32.const 1))
        (local.set $powHi)
        (local.set $powLo)
        (call $__ryu_mulshift3 (local.get $mv) (local.get $powLo) (local.get $powHi) (local.get $sh) (local.get $mmShift))
        (local.set $vm)
        (local.set $vp)
        (local.set $vr)
        (if (i32.le_u (local.get $q) (i32.const 21))
          (then
            (if (i64.eqz (i64.rem_u (local.get $mv) (i64.const 5)))
              (then (local.set $vrTZ (call $__ryu_pow5div (local.get $mv) (local.get $q))))
              (else
                (if (local.get $even)
                  (then (local.set $vmTZ (call $__ryu_pow5div (i64.sub (i64.sub (local.get $mv) (i64.const 1)) (local.get $mmShift)) (local.get $q))))
                  (else (local.set $vp (i64.sub (local.get $vp)
                    (i64.extend_i32_u (call $__ryu_pow5div (i64.add (local.get $mv) (i64.const 2)) (local.get $q))))))))))))
      (else
        ;; q = log10Pow5(-e2) - (-e2 > 1); i = -e2-q (in $k); shift = q - (pow5bits(i)-125)
        (local.set $q (i32.sub
          (i32.shr_u (i32.mul (i32.sub (i32.const 0) (local.get $e2)) (i32.const 732923)) (i32.const 20))
          (i32.gt_s (i32.sub (i32.const 0) (local.get $e2)) (i32.const 1))))
        (local.set $e10 (i32.add (local.get $q) (local.get $e2)))
        (local.set $k (i32.sub (i32.sub (i32.const 0) (local.get $e2)) (local.get $q)))
        (local.set $sh (i32.add (i32.sub (local.get $q)
          (i32.add (i32.shr_u (i32.mul (local.get $k) (i32.const 1217359)) (i32.const 19)) (i32.const 1)))
          (i32.const 125)))
        (call $__ryu_pow5 (local.get $k) (i32.const 0))
        (local.set $powHi)
        (local.set $powLo)
        (call $__ryu_mulshift3 (local.get $mv) (local.get $powLo) (local.get $powHi) (local.get $sh) (local.get $mmShift))
        (local.set $vm)
        (local.set $vp)
        (local.set $vr)
        (if (i32.le_u (local.get $q) (i32.const 1))
          (then
            (local.set $vrTZ (i32.const 1))
            (if (local.get $even)
              (then (local.set $vmTZ (i64.eq (local.get $mmShift) (i64.const 1))))
              (else (local.set $vp (i64.sub (local.get $vp) (i64.const 1))))))
          (else
            (if (i32.lt_u (local.get $q) (i32.const 63))
              (then (local.set $vrTZ (i64.eqz (i64.and (local.get $mv)
                (i64.sub (i64.shl (i64.const 1) (i64.extend_i32_u (local.get $q))) (i64.const 1)))))))))))
    ;; shortest digits within [vm, vp]
    (if (i32.or (local.get $vmTZ) (local.get $vrTZ))
      (then
        ;; rare general path: tracks trailing zeros for exact ties
        (block $g1 (loop $gl1
          (local.set $t (i64.div_u (local.get $vp) (i64.const 10)))
          (local.set $d10 (i64.div_u (local.get $vm) (i64.const 10)))
          (br_if $g1 (i64.le_u (local.get $t) (local.get $d10)))
          (local.set $vmTZ (i32.and (local.get $vmTZ)
            (i64.eqz (i64.sub (local.get $vm) (i64.mul (local.get $d10) (i64.const 10))))))
          (local.set $vrTZ (i32.and (local.get $vrTZ) (i32.eqz (local.get $last))))
          (local.set $h0 (i64.div_u (local.get $vr) (i64.const 10)))
          (local.set $last (i32.wrap_i64 (i64.sub (local.get $vr) (i64.mul (local.get $h0) (i64.const 10)))))
          (local.set $vr (local.get $h0))
          (local.set $vp (local.get $t))
          (local.set $vm (local.get $d10))
          (local.set $removed (i32.add (local.get $removed) (i32.const 1)))
          (br $gl1)))
        (if (local.get $vmTZ)
          (then (block $g2 (loop $gl2
            (local.set $d10 (i64.div_u (local.get $vm) (i64.const 10)))
            (br_if $g2 (i64.ne (i64.sub (local.get $vm) (i64.mul (local.get $d10) (i64.const 10))) (i64.const 0)))
            (local.set $vrTZ (i32.and (local.get $vrTZ) (i32.eqz (local.get $last))))
            (local.set $h0 (i64.div_u (local.get $vr) (i64.const 10)))
            (local.set $last (i32.wrap_i64 (i64.sub (local.get $vr) (i64.mul (local.get $h0) (i64.const 10)))))
            (local.set $vr (local.get $h0))
            (local.set $vp (i64.div_u (local.get $vp) (i64.const 10)))
            (local.set $vm (local.get $d10))
            (local.set $removed (i32.add (local.get $removed) (i32.const 1)))
            (br $gl2)))))
        ;; exact .5 tail rounds to even
        (if (i32.and (i32.and (local.get $vrTZ) (i32.eq (local.get $last) (i32.const 5)))
              (i64.eqz (i64.and (local.get $vr) (i64.const 1))))
          (then (local.set $last (i32.const 4))))
        (local.set $out (i64.add (local.get $vr) (i64.extend_i32_u (i32.or
          (i32.and (i64.eq (local.get $vr) (local.get $vm))
            (i32.or (i32.eqz (local.get $even)) (i32.eqz (local.get $vmTZ))))
          (i32.ge_s (local.get $last) (i32.const 5)))))))
      (else
        ;; common fast path (~99.3%): four digits at a time while the bounds
        ;; differ past them (a short decimal sheds a dozen), two once, then
        ;; one; each step is that many one-digit steps, the last digit it
        ;; drops the top of what it drops
        (block $f4d (loop $f4l
          (local.set $t (i64.div_u (local.get $vp) (i64.const 10000)))
          (local.set $d10 (i64.div_u (local.get $vm) (i64.const 10000)))
          (br_if $f4d (i64.le_u (local.get $t) (local.get $d10)))
          (local.set $h0 (i64.div_u (local.get $vr) (i64.const 10000)))
          (local.set $roundUp (i64.ge_u (i64.sub (local.get $vr) (i64.mul (local.get $h0) (i64.const 10000))) (i64.const 5000)))
          (local.set $vr (local.get $h0))
          (local.set $vp (local.get $t))
          (local.set $vm (local.get $d10))
          (local.set $removed (i32.add (local.get $removed) (i32.const 4)))
          (br $f4l)))
        (block $f2d
          (local.set $t (i64.div_u (local.get $vp) (i64.const 100)))
          (local.set $d10 (i64.div_u (local.get $vm) (i64.const 100)))
          (br_if $f2d (i64.le_u (local.get $t) (local.get $d10)))
          (local.set $h0 (i64.div_u (local.get $vr) (i64.const 100)))
          (local.set $roundUp (i64.ge_u (i64.sub (local.get $vr) (i64.mul (local.get $h0) (i64.const 100))) (i64.const 50)))
          (local.set $vr (local.get $h0))
          (local.set $vp (local.get $t))
          (local.set $vm (local.get $d10))
          (local.set $removed (i32.add (local.get $removed) (i32.const 2))))
        (block $f1 (loop $fl1
          (local.set $t (i64.div_u (local.get $vp) (i64.const 10)))
          (local.set $d10 (i64.div_u (local.get $vm) (i64.const 10)))
          (br_if $f1 (i64.le_u (local.get $t) (local.get $d10)))
          (local.set $h0 (i64.div_u (local.get $vr) (i64.const 10)))
          (local.set $roundUp (i64.ge_u (i64.sub (local.get $vr) (i64.mul (local.get $h0) (i64.const 10))) (i64.const 5)))
          (local.set $vr (local.get $h0))
          (local.set $vp (local.get $t))
          (local.set $vm (local.get $d10))
          (local.set $removed (i32.add (local.get $removed) (i32.const 1)))
          (br $fl1)))
        (local.set $out (i64.add (local.get $vr) (i64.extend_i32_u
          (i32.or (i64.eq (local.get $vr) (local.get $vm)) (local.get $roundUp)))))))
    (local.set $e10 (i32.add (local.get $e10) (local.get $removed))))
    ;; digits, least-significant first, into scratch
    (local.set $t (local.get $out))
    (block $dd (loop $dl
      (local.set $h0 (i64.div_u (local.get $t) (i64.const 10)))
      (i32.store16 (i32.add (local.get $scr) (i32.shl (local.get $olen) (i32.const 1))) (i32.add (i32.const 48) (i32.wrap_i64 (i64.sub (local.get $t) (i64.mul (local.get $h0) (i64.const 10))))))
      (local.set $olen (i32.add (local.get $olen) (i32.const 1)))
      (local.set $t (local.get $h0))
      (br_if $dd (i64.eqz (local.get $t)))
      (br $dl)))
    ;; ES notation: n = decimal-point position
    (local.set $n (i32.add (local.get $e10) (local.get $olen)))
    (if (i32.and (i32.le_s (local.get $olen) (local.get $n)) (i32.le_s (local.get $n) (i32.const 21)))
      (then
        (local.set $i (i32.const 0))
        (block $b1d (loop $b1l
          (br_if $b1d (i32.ge_s (local.get $i) (local.get $olen)))
          (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.load16_u (i32.add (local.get $scr) (i32.shl (i32.sub (i32.sub (local.get $olen) (i32.const 1)) (local.get $i)) (i32.const 1)))))
          (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $b1l)))
        (block $z1d (loop $z1l
          (br_if $z1d (i32.ge_s (local.get $i) (local.get $n)))
          (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.const 48))
          (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $z1l))))
      (else (if (i32.and (i32.gt_s (local.get $n) (i32.const 0)) (i32.le_s (local.get $n) (i32.const 21)))
        (then
          (local.set $i (i32.const 0))
          (block $b2d (loop $b2l
            (br_if $b2d (i32.ge_s (local.get $i) (local.get $olen)))
            (if (i32.eq (local.get $i) (local.get $n))
              (then
                (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.const 46))
                (local.set $pos (i32.add (local.get $pos) (i32.const 1)))))
            (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.load16_u (i32.add (local.get $scr) (i32.shl (i32.sub (i32.sub (local.get $olen) (i32.const 1)) (local.get $i)) (i32.const 1)))))
            (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
            (local.set $i (i32.add (local.get $i) (i32.const 1)))
            (br $b2l))))
        (else (if (i32.and (i32.gt_s (local.get $n) (i32.const -6)) (i32.le_s (local.get $n) (i32.const 0)))
          (then
            (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.const 48))
            (i32.store16 (i32.add (local.get $buf) (i32.shl (i32.add (local.get $pos) (i32.const 1)) (i32.const 1))) (i32.const 46))
            (local.set $pos (i32.add (local.get $pos) (i32.const 2)))
            (local.set $i (i32.const 0))
            (block $z3d (loop $z3l
              (br_if $z3d (i32.ge_s (local.get $i) (i32.sub (i32.const 0) (local.get $n))))
              (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.const 48))
              (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br $z3l)))
            (local.set $i (i32.const 0))
            (block $b3d (loop $b3l
              (br_if $b3d (i32.ge_s (local.get $i) (local.get $olen)))
              (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.load16_u (i32.add (local.get $scr) (i32.shl (i32.sub (i32.sub (local.get $olen) (i32.const 1)) (local.get $i)) (i32.const 1)))))
              (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
              (local.set $i (i32.add (local.get $i) (i32.const 1)))
              (br $b3l))))
          (else
            (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.load16_u (i32.add (local.get $scr) (i32.shl (i32.sub (local.get $olen) (i32.const 1)) (i32.const 1)))))
            (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
            (if (i32.gt_s (local.get $olen) (i32.const 1))
              (then
                (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.const 46))
                (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
                (local.set $i (i32.const 1))
                (block $b4d (loop $b4l
                  (br_if $b4d (i32.ge_s (local.get $i) (local.get $olen)))
                  (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.load16_u (i32.add (local.get $scr) (i32.shl (i32.sub (i32.sub (local.get $olen) (i32.const 1)) (local.get $i)) (i32.const 1)))))
                  (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
                  (local.set $i (i32.add (local.get $i) (i32.const 1)))
                  (br $b4l)))))
            (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.const 101))
            (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
            (local.set $n (i32.sub (local.get $n) (i32.const 1)))
            (if (i32.lt_s (local.get $n) (i32.const 0))
              (then
                (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.const 45))
                (local.set $n (i32.sub (i32.const 0) (local.get $n))))
              (else (i32.store16 (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))) (i32.const 43))))
            (local.set $pos (i32.add (local.get $pos) (i32.const 1)))
            (local.set $pos (i32.add (local.get $pos)
              (call $__itoa (local.get $n) (i32.add (local.get $buf) (i32.shl (local.get $pos) (i32.const 1))))))))))))
    (local.get $pos))`
  ctx.core.stdlib['__ftoa_shortest'] = `(func $__ftoa_shortest (param $val f64) (result f64)
    (local $buf i32)
    (if (f64.ne (local.get $val) (local.get $val)) (then (return (call $__static_str (i32.const 0)))))
    (if (f64.eq (local.get $val) (f64.const inf)) (then (return (call $__static_str (i32.const 1)))))
    (if (f64.eq (local.get $val) (f64.const -inf)) (then (return (call $__static_str (i32.const 2)))))
    (local.set $buf (call $__alloc (i32.const 192)))
    (call $__mkstr_scratch (local.get $buf) (call $__ftoa_into (local.get $val) (local.get $buf))))`


  // === Number constants ===

  // Each folds to inline (f64.const …), no stdlib dep. Written out (not a table
  // loop) to stay within the self-compile subset. `NaN` uses the `nan` token (not raw
  // NaN) so it survives self-compile IR marshalling — see emitNum.
  ctx.core.emit['Number.MAX_SAFE_INTEGER'] = () => typed(['f64.const', 9007199254740991], 'f64')
  ctx.core.emit['Number.MIN_SAFE_INTEGER'] = () => typed(['f64.const', -9007199254740991], 'f64')
  ctx.core.emit['Number.EPSILON'] = () => typed(['f64.const', 2.220446049250313e-16], 'f64')
  ctx.core.emit['Number.MAX_VALUE'] = () => typed(['f64.const', 1.7976931348623157e+308], 'f64')
  ctx.core.emit['Number.MIN_VALUE'] = () => typed(['f64.const', 5e-324], 'f64')
  ctx.core.emit['Number.POSITIVE_INFINITY'] = () => typed(['f64.const', Infinity], 'f64')
  ctx.core.emit['Number.NEGATIVE_INFINITY'] = () => typed(['f64.const', -Infinity], 'f64')
  ctx.core.emit['Number.NaN'] = () => typed(['f64.const', 'nan'], 'f64')

  // === Number static methods ===
  //
  // Number.isNaN (21.1.2.4) / Number.isFinite (21.1.2.2) / Number.isInteger (21.1.2.3) /
  // Number.isSafeInteger (21.1.2.5) each start "If Type(number) is not Number, return
  // false" and perform NO ToNumber coercion (unlike the global isNaN/isFinite below,
  // which DO coerce — 19.2.3/19.2.4). jz erases kind at runtime for two carrier classes
  // that can reach these methods' argument: (a) a NaN-boxed pointer/atom (string/object/
  // array/undefined/null/boolean/closure/…) is bit-identical to a hardware NaN, so raw
  // `x !== x` alone can't tell a genuine number-NaN from a boxed string; (b) the raw i64
  // BigInt carrier shares f64's bit-space outright with no distinguishing tag at all — a
  // small bigint's bits can decode as an ordinary finite float (e.g. 0n's bits ARE 0.0).
  // `nonNumberFalse` covers both: any STATICALLY provable non-Number kind is
  // unconditionally false by spec, independent of its runtime bits — x is still
  // evaluated for side effects. A provably-NUMBER argument can carry neither carrier
  // class, so the plain arithmetic below it is exact and pays nothing extra.
  const nonNumberFalse = (x) => typed(['block', ['result', 'i32'], ['drop', asF64(emit(x))], ['i32.const', 0]], 'i32')

  // Proven numbers use a raw self-compare. Numeric unions with absence only
  // exclude null/undefined; unknown values require full NaN-box discrimination.
  // Map/dictionary number claims can include an absent key, so retain the
  // summary's nullability proof even when the value-type census says NUMBER.
  const emitIsNaN = (x) => {
    const vt = valTypeOf(x)
    if (vt != null && vt !== VAL.NUMBER) return nonNumberFalse(x)
    const v = asF64(emit(x))
    const t = temp('t')
    const raw = typed(['f64.ne', ['local.tee', `$${t}`, v], ['local.get', `$${t}`]], 'i32')
    // (a Number's kind is of a value that is there: one that may be missing, an element past
    // the end or a missing value stored, is no NaN, ir/coerce.js mayMissValue)
    if (vt === VAL.NUMBER && !censusMaybeUndefined(x) && !mayMissValue(x, v)) return raw
    const kind = ctx.summary?.at(ctx.func.current).kindOfExpr(x)
    // A numeric union with absence cannot contain a string/object box. Keep
    // that proof instead of mistaking a numeric NaN payload for a heap tag.
    if (kind != null && tagOf(core(kind)) === K.NUMBER && isNullable(kind))
      return typed(['i32.and', raw, ['i32.eqz', isNullish(typed(['local.get', `$${t}`], 'f64'))]], 'i32')
    return typed(['block', ['result', 'i32'], ['local.set', `$${t}`, v],
      numberNanIR(['local.get', `$${t}`])], 'i32')
  }

  // No censusMaybeUndefined gate needed here (unlike emitIsNaN above): every
  // formula in this family's remaining three methods (isFinite/isInteger/
  // isSafeInteger) OPENS with `f64.eq(v,v)` — self-equality, false for ANY
  // NaN bit pattern, including UNDEF_NAN. isNaN's whole problem is that it
  // wants `true` for one NaN-bit-pattern class (genuine number-NaN) and
  // `false` for another (boxed pointers/UNDEF_NAN) — a distinction these
  // three methods never need to make, because their spec answer for BOTH
  // classes is the same `false`. A census-sourced UNDEF_NAN therefore already
  // fails the leading `f64.eq` term structurally, with no extra check — a
  // Map/dict-absent read is `false` for all three (see test/math.js).
  const emitIsFinite = (x) => {
    const vt = valTypeOf(x)
    if (vt != null && vt !== VAL.NUMBER) return nonNumberFalse(x)
    const v = asF64(emit(x))
    const t = temp('t')
    return typed(['i32.and',
      ['f64.eq', ['local.tee', `$${t}`, v], ['local.get', `$${t}`]],
      ['f64.lt', ['f64.abs', ['local.get', `$${t}`]], ['f64.const', Infinity]]], 'i32')
  }

  ctx.core.emit['Number.isNaN'] = emitIsNaN
  ctx.core.emit['Number.isFinite'] = emitIsFinite

  // Global isNaN/isFinite — coerce string→number first (unlike Number.isNaN/isFinite)
  ctx.core.emit['isNaN'] = (x) => {
    const v = toNumF64(x, emit(x))
    const t = temp('t')
    return typed(['f64.ne',
      ['local.tee', `$${t}`, v],
      ['local.get', `$${t}`]], 'i32')
  }
  ctx.core.emit['isFinite'] = (x) => {
    const v = toNumF64(x, emit(x))
    const t = temp('t')
    return typed(['i32.and',
      ['f64.eq', ['local.tee', `$${t}`, v], ['local.get', `$${t}`]],
      ['f64.lt', ['f64.abs', ['local.get', `$${t}`]], ['f64.const', Infinity]]], 'i32')
  }

  ctx.core.emit['Number.isInteger'] = (x) => {
    const vt = valTypeOf(x)
    if (vt != null && vt !== VAL.NUMBER) return nonNumberFalse(x)
    const v = asF64(emit(x))
    const t = temp('t')
    return typed(['i32.and',
      ['i32.and',
        ['f64.eq', ['local.tee', `$${t}`, v], ['local.get', `$${t}`]],
        ['f64.lt', ['f64.abs', ['local.get', `$${t}`]], ['f64.const', Infinity]]],
      ['f64.eq', ['local.get', `$${t}`], ['f64.trunc', ['local.get', `$${t}`]]]], 'i32')
  }

  // Number.isSafeInteger(x): integer AND |x| ≤ 2^53 − 1.
  ctx.core.emit['Number.isSafeInteger'] = (x) => {
    const vt = valTypeOf(x)
    if (vt != null && vt !== VAL.NUMBER) return nonNumberFalse(x)
    const v = asF64(emit(x))
    const t = temp('t')
    return typed(['i32.and',
      ['i32.and',
        ['f64.eq', ['local.tee', `$${t}`, v], ['local.get', `$${t}`]],
        ['f64.eq', ['local.get', `$${t}`], ['f64.trunc', ['local.get', `$${t}`]]]],
      ['f64.le', ['f64.abs', ['local.get', `$${t}`]], ['f64.const', 9007199254740991]]], 'i32')
  }

  ctx.core.stdlib['__parseInt'] = `(func $__parseInt (param $str i64) (param $radix i32) (result f64)
    (local $off i32) (local $len i32) (local $i i32) (local $c i32) (local $neg i32)
    (local $digit i32) (local $seen i32) (local $f f64)
    (local $acc i64) (local $rad i64) (local $ovf i32) (local $exp i32) (local $sticky i32) (local $k i32) (local $e i32)
    ;; Invalid radix (nonzero and outside 2..36 after ToInt32) → NaN regardless of input.
    (if (i32.and (i32.ne (local.get $radix) (i32.const 0))
      (i32.or (i32.lt_s (local.get $radix) (i32.const 2)) (i32.gt_s (local.get $radix) (i32.const 36))))
      (then (return (f64.const nan))))
    (local.set $f (f64.reinterpret_i64 (local.get $str)))
    (if ${print(numberNanIR(['local.get', '$f']))} (then (return (local.get $f))))
    ;; Number input takes ToString like any other value. In the plain-decimal range
    ;; (finite, 1e-6 ≤ |x| < 1e21, or ±0) ToString has no exponent, so parsing its
    ;; leading digits IS trunc — keep that as the fast path. Outside it ("1e+21",
    ;; "1e-7", "Infinity") route through the real formatter: parseInt(1e21) is 1,
    ;; parseInt(Infinity) is NaN.
    (if (f64.eq (local.get $f) (local.get $f)) (then
      ;; ±0 → +0: ToString(-0) is "0", no sign survives.
      (if (f64.eq (local.get $f) (f64.const 0)) (then (return (f64.const 0))))
      (if (i32.and (f64.lt (f64.abs (local.get $f)) (f64.const 1e21))
        (f64.ge (f64.abs (local.get $f)) (f64.const 0.000001)))
        (then (return (f64.trunc (local.get $f)))))
      (local.set $str (call $__to_str (local.get $str)))))
    ;; If NaN-boxed but not a string → return NaN
    (if (i32.ne (call $__ptr_type (local.get $str)) (i32.const 4))
      (then (return (f64.const nan))))
    (local.set $off (call $__ptr_offset (local.get $str)))
    (local.set $len (call $__str_length (local.get $str)))
    ;; Skip StrWhiteSpace (UTF-16 units: NBSP, LS/PS, Zs — not just ASCII).
    (local.set $i (call $__skipws (local.get $str) (i32.const 0) (local.get $len)))
    ;; Sign
    (if (i32.and (i32.lt_s (local.get $i) (local.get $len))
      (i32.eq (call $__char_at (local.get $str) (local.get $i)) (i32.const 45)))
      (then (local.set $neg (i32.const 1)) (local.set $i (i32.add (local.get $i) (i32.const 1)))))
    (if (i32.and (i32.lt_s (local.get $i) (local.get $len))
      (i32.eq (call $__char_at (local.get $str) (local.get $i)) (i32.const 43)))
      (then (local.set $i (i32.add (local.get $i) (i32.const 1)))))
    ;; 0x prefix → radix 16 (stripped when radix is unspecified OR explicitly 16, per JS)
    (if (i32.and (i32.or (i32.eqz (local.get $radix)) (i32.eq (local.get $radix) (i32.const 16)))
      (i32.and (i32.le_s (i32.add (local.get $i) (i32.const 1)) (local.get $len))
        (i32.and (i32.eq (call $__char_at (local.get $str) (local.get $i)) (i32.const 48))
          (i32.or (i32.eq (call $__char_at (local.get $str) (i32.add (local.get $i) (i32.const 1))) (i32.const 120))
            (i32.eq (call $__char_at (local.get $str) (i32.add (local.get $i) (i32.const 1))) (i32.const 88))))))
      (then (local.set $radix (i32.const 16)) (local.set $i (i32.add (local.get $i) (i32.const 2)))))
    (if (i32.eqz (local.get $radix)) (then (local.set $radix (i32.const 10))))
    ;; Power-of-two radix → exact bit width per digit (lets the >2^64 path round once).
    (if (i32.eqz (i32.and (local.get $radix) (i32.sub (local.get $radix) (i32.const 1))))
      (then (local.set $k (i32.ctz (local.get $radix)))))
    (local.set $rad (i64.extend_i32_u (local.get $radix)))
    ;; Parse digits — accumulate EXACTLY in u64 (round-once via convert at the end, matching JS for
    ;; any value < 2^64). On u64 overflow, freeze the high bits and track the dropped magnitude
    ;; (exp) + a sticky bit so the final round-to-f64 still matches round-once for power-of-two radix.
    (block $done (loop $lp
      (br_if $done (i32.ge_s (local.get $i) (local.get $len)))
      (local.set $c (call $__char_at (local.get $str) (local.get $i)))
      ;; Digit value
      (local.set $digit (i32.const -1))
      (if (i32.and (i32.ge_s (local.get $c) (i32.const 48)) (i32.le_s (local.get $c) (i32.const 57)))
        (then (local.set $digit (i32.sub (local.get $c) (i32.const 48)))))
      (if (i32.and (i32.ge_s (local.get $c) (i32.const 97)) (i32.le_s (local.get $c) (i32.const 122)))
        (then (local.set $digit (i32.sub (local.get $c) (i32.const 87)))))
      (if (i32.and (i32.ge_s (local.get $c) (i32.const 65)) (i32.le_s (local.get $c) (i32.const 90)))
        (then (local.set $digit (i32.sub (local.get $c) (i32.const 55)))))
      (br_if $done (i32.or (i32.lt_s (local.get $digit) (i32.const 0)) (i32.ge_s (local.get $digit) (local.get $radix))))
      (local.set $seen (i32.const 1))
      (if (i32.eqz (local.get $ovf))
        (then
          ;; acc*radix + digit, exact while it stays within unsigned 64-bit
          (if (i64.le_u (local.get $acc) (i64.div_u (i64.sub (i64.const -1) (i64.extend_i32_u (local.get $digit))) (local.get $rad)))
            (then (local.set $acc (i64.add (i64.mul (local.get $acc) (local.get $rad)) (i64.extend_i32_u (local.get $digit)))))
            (else
              (local.set $ovf (i32.const 1))
              ;; non-power-of-two radix: continue round-each in f64 from the exact seed (keeps magnitude)
              (if (i32.eqz (local.get $k)) (then (local.set $f (f64.convert_i64_u (local.get $acc)))))))))
      (if (local.get $ovf)
        (then
          (if (local.get $k)
            (then  ;; power-of-two: this digit and all later ones sit below the frozen high bits
              (local.set $exp (i32.add (local.get $exp) (local.get $k)))
              (if (local.get $digit) (then (local.set $sticky (i32.const 1)))))
            (else  ;; other radix: round-each f64 — ≤1 ULP past 2^53, but only for >2^64 values
              (local.set $f (f64.add (f64.mul (local.get $f) (f64.convert_i32_u (local.get $radix))) (f64.convert_i32_u (local.get $digit))))))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $lp)))
    ;; No digits consumed → NaN
    (if (i32.eqz (local.get $seen)) (then (return (f64.const nan))))
    ;; Produce the f64. No overflow → exact round-once convert. Overflow+power-of-two → round the
    ;; frozen high bits (sticky-injected to break ties correctly) and scale by 2^exp. Overflow on
    ;; another radix → $f already holds the round-each result.
    (if (i32.eqz (local.get $ovf))
      (then (local.set $f (f64.convert_i64_u (local.get $acc))))
      (else (if (local.get $k)
        (then
          (if (local.get $sticky) (then (local.set $acc (i64.or (local.get $acc) (i64.const 1)))))
          (local.set $f (f64.convert_i64_u (local.get $acc)))
          (local.set $e (i32.add (local.get $exp) (i32.const 1023)))
          (if (i32.ge_s (local.get $e) (i32.const 2047))
            (then (local.set $f (f64.const inf)))
            (else (local.set $f (f64.mul (local.get $f) (f64.reinterpret_i64 (i64.shl (i64.extend_i32_u (local.get $e)) (i64.const 52)))))))))))
    (if (result f64) (local.get $neg) (then (f64.neg (local.get $f))) (else (local.get $f))))`

  // __strws(c: i32) → i32 — ECMA StrWhiteSpace predicate. Covers TAB..CR, SP,
  // NBSP, BOM, LS/PS, and every Unicode Space_Separator. U+180E is *not*
  // whitespace (declassified in Unicode 6.3).
  ctx.core.stdlib['__strws'] = `(func $__strws (param $c i32) (result i32)
    (i32.or
      (i32.or
        (i32.and (i32.ge_s (local.get $c) (i32.const 9)) (i32.le_s (local.get $c) (i32.const 13)))
        (i32.or (i32.eq (local.get $c) (i32.const 32)) (i32.eq (local.get $c) (i32.const 160))))
      (i32.or
        (i32.or
          (i32.eq (local.get $c) (i32.const 0x1680))
          (i32.and (i32.ge_s (local.get $c) (i32.const 0x2000)) (i32.le_s (local.get $c) (i32.const 0x200a))))
        (i32.or
          (i32.or (i32.eq (local.get $c) (i32.const 0x2028)) (i32.eq (local.get $c) (i32.const 0x2029)))
          (i32.or
            (i32.or (i32.eq (local.get $c) (i32.const 0x202f)) (i32.eq (local.get $c) (i32.const 0x205f)))
            (i32.or (i32.eq (local.get $c) (i32.const 0x3000)) (i32.eq (local.get $c) (i32.const 0xfeff))))))))`

  // Every ECMAScript whitespace character occupies one UTF-16 unit.
  ctx.core.stdlib['__skipws'] = `(func $__skipws (param $v i64) (param $i i32) (param $len i32) (result i32)
    (local $sbase i32)
    ${SBASE_INIT}
    (block $done (loop $l
      (br_if $done (i32.ge_s (local.get $i) (local.get $len)))
      (br_if $done (i32.eqz (call $__strws ${chAt('(local.get $i)')})))
      (local.set $i (i32.add (local.get $i) (i32.const 1))) (br $l)))
    (local.get $i))`

  // Number() permits a BigInt primitive, including one returned by a user
  // conversion. All other parsing and primitive conversions stay in ToNumber.
  // A user conversion's primitive is taken first and takes the steps below as
  // any primitive does: it is no object (ToNumber, ECMA-262 7.1.4 step 9), so
  // one pass serves, and the helper never calls itself.
  ctx.core.stdlib['__number'] = () => `(func $__number (param $v i64) (result f64)
    (local $f f64) (local $t i32)
    ${ctx.funcs.runtimeRoots.has('__jz_tp_num') ? `(if ${objectBoxWat('(local.get $v)')}
      (then (local.set $v (call $__to_prim_num (local.get $v)))))` : ''}
    (local.set $f (f64.reinterpret_i64 (local.get $v)))
    (if (f64.eq (local.get $f) (local.get $f)) (then (return (local.get $f))))
    (if ${print(numberNanIR(['local.get', '$f']))} (then (return (local.get $f))))
    (local.set $t (call $__ptr_type (local.get $v)))
    (if (i32.eq (local.get $t) (i32.const ${PTR.BIGINT}))
      (then (return (f64.convert_i64_s (i64.load (call $__ptr_offset (local.get $v)))))))
    (call $__to_num (local.get $v)))`

  ctx.core.stdlib['__to_num'] = () => `(func $__to_num (param $v i64) (result f64)
    (local $t i32) (local $len i32) (local $i i32) (local $c i32) (local $neg i32)
    (local $seen i32) (local $exp i32) (local $expNeg i32) (local $expDigits i32)
    (local $dot i32) (local $sigDigits i32) (local $decExp i32) (local $dropped i32) (local $round i32)
    (local $radix i32) (local $digit i32) (local $sbase i32)
    (local $result f64) (local $f f64) (local $mant i64)
    ;; An object's primitive by the number hint, which shares own lookup and
    ;; inherited Date methods (ToNumber, ECMA-262 7.1.4 steps 8-10), is taken
    ;; first: it is no object (step 9), and the steps below convert it.
    (if ${objectBoxWat('(local.get $v)')}
      (then (local.set $v (call $__to_prim_num (local.get $v)))))
    (local.set $f (f64.reinterpret_i64 (local.get $v)))
    ;; RepresentationPlan boxes every BigInt that reaches a dynamic ToNumber
    ;; edge. Every non-NaN raw f64 here is therefore a genuine Number,
    ;; including subnormals; PTR.BIGINT is handled by the tagged arm below.
    (if (f64.eq (local.get $f) (local.get $f)) (then (return (local.get $f))))
    ${ctx.transform.optimize?.leanRuntime ? '' : `;; A string held in the pointer whose one to six units are ASCII digits is
    ;; their decimal value: no space, sign, prefix, point or exponent stands in
    ;; it (a parser's numeric literal). Any other unit leaves for the grammar.
    (if (i64.eq (i64.and (local.get $v) (i64.const 0xFFFFC00000000000)) (i64.const 0x7FFA400000000000))
      (then
        (local.set $len (i32.wrap_i64 (i64.and (i64.shr_u (local.get $v) (i64.const 42)) (i64.const 7))))
        (block $units
          (br_if $units (i32.eqz (local.get $len)))
          (loop $unit
            (br_if $units (i32.gt_u
              (local.tee $c (i32.sub (i32.wrap_i64 (i64.and (i64.shr_u (local.get $v) (i64.extend_i32_u (i32.mul (local.get $i) (i32.const 7)))) (i64.const 0x7f))) (i32.const 48)))
              (i32.const 9)))
            (local.set $digit (i32.add (i32.mul (local.get $digit) (i32.const 10)) (local.get $c)))
            (br_if $unit (i32.lt_u (local.tee $i (i32.add (local.get $i) (i32.const 1))) (local.get $len))))
          (return (f64.convert_i32_u (local.get $digit))))
        (local.set $len (i32.const 0)) (local.set $i (i32.const 0)) (local.set $c (i32.const 0)) (local.set $digit (i32.const 0))))`}
    (if ${print(numberNanIR(['local.get', '$f']))} (then (return (local.get $f))))
    (if (i64.eq (local.get $v) (i64.const ${NULL_NAN})) (then (return (f64.const 0))))
    (if (i64.eq (local.get $v) (i64.const ${UNDEF_NAN})) (then (return (f64.const nan))))
    (if (i64.eq (local.get $v) (i64.const ${FALSE_NAN})) (then (return (f64.const 0))))
    (if (i64.eq (local.get $v) (i64.const ${TRUE_NAN})) (then (return (f64.const 1))))
    (local.set $t (call $__ptr_type (local.get $v)))
    ;; ToNumber(Symbol) is a TypeError. A Symbol is an ATOM (type 0) with a user
    ;; atom-id (>= 16); null/undefined returned above, and a bare NaN carries
    ;; aux 0, so type==0 && aux>=16 uniquely identifies a Symbol.
    (if (i32.and (i32.eqz (local.get $t))
                 (i32.ge_u (call $__ptr_aux (local.get $v)) (i32.const 16)))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.SYMBOL_TO_NUMBER)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.SYMBOL_TO_NUMBER)}))))
    ;; Implicit ToNumber rejects BigInt. Only the explicit Number entry above
    ;; may read its payload as a floating-point number.
    (if (i32.eq (local.get $t) (i32.const ${PTR.BIGINT}))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.BIGINT_TO_NUMBER)})))
        (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.BIGINT_TO_NUMBER)}))))
    ;; Non-string values go through ToString per JS spec, then re-check the
    ;; type in case ToString itself returned a non-string sentinel.
    (if (i32.ne (local.get $t) (i32.const ${PTR.STRING}))
      (then
        (local.set $v (call $__to_str (local.get $v)))
        (local.set $t (call $__ptr_type (local.get $v)))
        (if (i32.ne (local.get $t) (i32.const ${PTR.STRING}))
          (then (return (f64.const nan))))))
    (local.set $len (call $__str_length (local.get $v)))
    ${SBASE_INIT}
    ;; Trim leading whitespace. An empty / all-whitespace string is +0.
    (local.set $i (call $__skipws (local.get $v) (i32.const 0) (local.get $len)))
    (if (i32.ge_s (local.get $i) (local.get $len)) (then (return (f64.const 0))))
    ;; NonDecimalIntegerLiteral (0x / 0o / 0b). Per the grammar no sign may
    ;; precede the prefix, so it is matched before sign consumption.
    (if (i32.and
      (i32.lt_s (i32.add (local.get $i) (i32.const 1)) (local.get $len))
      (i32.eq ${chAt('(local.get $i)')} (i32.const 48)))
      (then
        (local.set $c ${chAt('(i32.add (local.get $i) (i32.const 1))')})
        (if (i32.or (i32.eq (local.get $c) (i32.const 120)) (i32.eq (local.get $c) (i32.const 88)))
          (then (local.set $radix (i32.const 16))))
        (if (i32.or (i32.eq (local.get $c) (i32.const 111)) (i32.eq (local.get $c) (i32.const 79)))
          (then (local.set $radix (i32.const 8))))
        (if (i32.or (i32.eq (local.get $c) (i32.const 98)) (i32.eq (local.get $c) (i32.const 66)))
          (then (local.set $radix (i32.const 2))))))
    (if (local.get $radix)
      (then
        (local.set $i (i32.add (local.get $i) (i32.const 2)))
        (block $ndDone (loop $ndLoop
          (br_if $ndDone (i32.ge_s (local.get $i) (local.get $len)))
          (local.set $c ${chAt('(local.get $i)')})
          ;; Decode digit; 99 sentinel for any non-[0-9a-fA-F] char so the
          ;; unsigned ">= radix" test rejects it and any out-of-base digit.
          (local.set $digit
            (if (result i32) (i32.and (i32.ge_s (local.get $c) (i32.const 48)) (i32.le_s (local.get $c) (i32.const 57)))
              (then (i32.sub (local.get $c) (i32.const 48)))
              (else (if (result i32) (i32.and (i32.ge_s (local.get $c) (i32.const 97)) (i32.le_s (local.get $c) (i32.const 102)))
                (then (i32.sub (local.get $c) (i32.const 87)))
                (else (if (result i32) (i32.and (i32.ge_s (local.get $c) (i32.const 65)) (i32.le_s (local.get $c) (i32.const 70)))
                  (then (i32.sub (local.get $c) (i32.const 55)))
                  (else (i32.const 99))))))))
          (br_if $ndDone (i32.ge_u (local.get $digit) (local.get $radix)))
          (local.set $result (f64.add (f64.mul (local.get $result) (f64.convert_i32_s (local.get $radix))) (f64.convert_i32_s (local.get $digit))))
          (local.set $seen (i32.const 1))
          (local.set $i (i32.add (local.get $i) (i32.const 1)))
          (br $ndLoop)))
        ;; No digits, or trailing non-whitespace ("0b1.0", "0xg") → NaN.
        (if (i32.eqz (local.get $seen)) (then (return (f64.const nan))))
        (local.set $i (call $__skipws (local.get $v) (local.get $i) (local.get $len)))
        (if (i32.lt_s (local.get $i) (local.get $len)) (then (return (f64.const nan))))
        (return (local.get $result))))
    ;; Sign (StrDecimalLiteral only).
    (if (i32.eq ${chAt('(local.get $i)')} (i32.const 45))
      (then (local.set $neg (i32.const 1)) (local.set $i (i32.add (local.get $i) (i32.const 1)))))
    (if (i32.eq ${chAtSafe('(local.get $i)')} (i32.const 43))
      (then (local.set $i (i32.add (local.get $i) (i32.const 1)))))
    ;; "Infinity" — the only non-numeric token ToNumber accepts: any mismatch,
    ;; short input, or trailing non-whitespace makes the whole string NaN.
    (if (i32.eq ${chAtSafe('(local.get $i)')} (i32.const 73))
      (then
        (block $infBad
          ${infinityAt('$digit', '$infBad')}
          (local.set $i (call $__skipws (local.get $v) (i32.add (local.get $i) (i32.const 8)) (local.get $len)))
          (br_if $infBad (i32.lt_s (local.get $i) (local.get $len)))
          (return (if (result f64) (local.get $neg) (then (f64.const -inf)) (else (f64.const inf)))))
        (return (f64.const nan))))
    ;; Decimal significand. Keep 18 significant decimal digits, track the
    ;; base-10 exponent for skipped digits, and round once before pow10 scaling.
    ${DEC_SIGNIFICAND}
    ;; Scientific notation. 'e'/'E' commits to an ExponentPart — at least one
    ;; digit must follow ("1e", "5e+" are NaN).
    ${sciExponent(`(if (i32.eqz (local.get $expDigits)) (then (return (f64.const nan))))
        (if (local.get $expNeg)
          (then (local.set $decExp (i32.sub (local.get $decExp) (local.get $exp))))
          (else (local.set $decExp (i32.add (local.get $decExp) (local.get $exp)))))`)}
    ;; Reject trailing non-whitespace ("5px", numeric separators "1_0", …).
    (local.set $i (call $__skipws (local.get $v) (local.get $i) (local.get $len)))
    (if (i32.lt_s (local.get $i) (local.get $len)) (then (return (f64.const nan))))
    ;; Eisel-Lemire exact rounding; fallback to __pow10 for ambiguous cases.
    ${EL_SCALE}
    (local.get $result))`

  // NumberToBigInt: a RangeError unless n is an integral Number — finite and
  // equal to its own truncation. NaN fails the f64.eq integrality test;
  // ±Infinity fails the finite test. Non-integers (1.1, .5, …) fail integrality.
  // The throw rides $__jz_err so `assert.throws`/try-catch observe it.
  ctx.core.stdlib['__num_to_bigint'] = `(func $__num_to_bigint (param $n f64) (result f64)
    (if (i32.eqz (i32.and
          (f64.eq (local.get $n) (f64.trunc (local.get $n)))
          (f64.lt (f64.abs (local.get $n)) (f64.const inf))))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.NUMBER_TO_BIGINT_RANGE)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.NUMBER_TO_BIGINT_RANGE)}))))
    (f64.reinterpret_i64 (i64.trunc_sat_f64_s (local.get $n))))`

  // StringToBigInt (ES2024 7.1.14): the whole trimmed string must be a single
  // integer literal. Returns the payload and a status: 0 for a parse, else the
  // error code the caller reports (BigInt(s) throws it as a SyntaxError; loose
  // `==` treats the undefined result as unequal). Unlike parseInt this does
  // NOT stop at the first bad char: "10n" and "000 12" fail. Empty or all-
  // whitespace strings parse to 0n. Radix prefixes 0b/0o/0x (case-insensitive)
  // are recognised only when no sign precedes them, so `-0x1` surfaces its `x`
  // as an invalid decimal digit, as the spec wants. (jz's BigInt is i64-
  // backed, so values past 2^63 wrap.)
  ctx.core.stdlib['__str_to_bigint'] = `(func $__str_to_bigint (param $v i64) (result i64 i32)
    (local $len i32) (local $i i32) (local $end i32) (local $c i32)
    (local $neg i32) (local $sign i32) (local $radix i32) (local $digit i32)
    (local $seen i32) (local $result i64)
    (local.set $len (call $__str_length (local.get $v)))
    (local.set $end (local.get $len))
    ;; Trim leading whitespace (any byte <= 32).
    (block $ws (loop $wsl
      (br_if $ws (i32.ge_s (local.get $i) (local.get $end)))
      (br_if $ws (i32.gt_s (call $__char_at (local.get $v) (local.get $i)) (i32.const 32)))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $wsl)))
    ;; Trim trailing whitespace.
    (block $te (loop $tel
      (br_if $te (i32.le_s (local.get $end) (local.get $i)))
      (br_if $te (i32.gt_s (call $__char_at (local.get $v) (i32.sub (local.get $end) (i32.const 1))) (i32.const 32)))
      (local.set $end (i32.sub (local.get $end) (i32.const 1)))
      (br $tel)))
    ;; Empty / all-whitespace string → 0n.
    (if (i32.ge_s (local.get $i) (local.get $end))
      (then (return (i64.const 0) (i32.const 0))))
    ;; Optional single leading sign — decimal literals only.
    (local.set $c (call $__char_at (local.get $v) (local.get $i)))
    (if (i32.eq (local.get $c) (i32.const 45))
      (then (local.set $neg (i32.const 1)) (local.set $sign (i32.const 1)) (local.set $i (i32.add (local.get $i) (i32.const 1))))
      (else (if (i32.eq (local.get $c) (i32.const 43))
        (then (local.set $sign (i32.const 1)) (local.set $i (i32.add (local.get $i) (i32.const 1)))))))
    (local.set $radix (i32.const 10))
    ;; Radix prefix 0b/0o/0x (case-insensitive) — not allowed after a sign.
    (if (i32.and (i32.eqz (local.get $sign))
          (i32.and (i32.lt_s (i32.add (local.get $i) (i32.const 1)) (local.get $end))
                   (i32.eq (call $__char_at (local.get $v) (local.get $i)) (i32.const 48))))
      (then
        (local.set $c (i32.or (call $__char_at (local.get $v) (i32.add (local.get $i) (i32.const 1))) (i32.const 0x20)))
        (if (i32.eq (local.get $c) (i32.const 98)) (then (local.set $radix (i32.const 2))))
        (if (i32.eq (local.get $c) (i32.const 111)) (then (local.set $radix (i32.const 8))))
        (if (i32.eq (local.get $c) (i32.const 120)) (then (local.set $radix (i32.const 16))))
        (if (i32.ne (local.get $radix) (i32.const 10))
          (then (local.set $i (i32.add (local.get $i) (i32.const 2)))))))
    ;; Strict scan — every remaining char must be a valid radix digit.
    (block $done (loop $lp
      (br_if $done (i32.ge_s (local.get $i) (local.get $end)))
      (local.set $c (call $__char_at (local.get $v) (local.get $i)))
      (local.set $digit (i32.const -1))
      (if (i32.and (i32.ge_s (local.get $c) (i32.const 48)) (i32.le_s (local.get $c) (i32.const 57)))
        (then (local.set $digit (i32.sub (local.get $c) (i32.const 48)))))
      (if (i32.and (i32.ge_s (local.get $c) (i32.const 97)) (i32.le_s (local.get $c) (i32.const 122)))
        (then (local.set $digit (i32.sub (local.get $c) (i32.const 87)))))
      (if (i32.and (i32.ge_s (local.get $c) (i32.const 65)) (i32.le_s (local.get $c) (i32.const 90)))
        (then (local.set $digit (i32.sub (local.get $c) (i32.const 55)))))
      (if (i32.or (i32.lt_s (local.get $digit) (i32.const 0)) (i32.ge_s (local.get $digit) (local.get $radix)))
        (then (return (i64.const 0) (i32.const ${ERR.BIGINT_PARSE_DIGIT}))))
      (local.set $seen (i32.const 1))
      (local.set $result
        (i64.add
          (i64.mul (local.get $result) (i64.extend_i32_s (local.get $radix)))
          (i64.extend_i32_s (local.get $digit))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $lp)))
    ;; A sign or radix prefix with no digits ("-", "0x", "0b") is a SyntaxError.
    (if (i32.eqz (local.get $seen)) (then (return (i64.const 0) (i32.const ${ERR.BIGINT_PARSE_EMPTY}))))
    (if (result i64) (local.get $neg)
      (then (i64.sub (i64.const 0) (local.get $result)))
      (else (local.get $result)))
    (i32.const 0))`

  // ToBigInt (ES2024 7.1.13) for `BigInt(x)`: a Number must be integral, a
  // boxed BigInt is the identity, a boolean is 0n or 1n, a string parses
  // through StringToBigInt (a failed parse is a SyntaxError, $__jz_err), null
  // and undefined are a TypeError.
  ctx.core.stdlib['__to_bigint'] = `(func $__to_bigint (param $v i64) (result f64)
    (local $t i32) (local $status i32) (local $result i64) (local $f f64)
    ;; The primitive conversion precedes Number/BigInt dispatch. A raw Number's
    ;; payload can spell a pointer tag, so inspect objects only in boxed space.
    (if (call $__is_object (local.get $v))
      (then (local.set $v (call $__to_prim_num (local.get $v)))))
    (local.set $f (f64.reinterpret_i64 (local.get $v)))
    (if ${print(isNumberIR(['local.get', '$f']))}
      (then (return (call $__num_to_bigint (local.get $f)))))
    (local.set $t (call $__ptr_type (local.get $v)))
    ;; ToBigInt(bigint) is the identity (ES2024 21.2.1.1 step 2b via BigInt()'s
    ;; own ToPrimitive+dispatch) — mirrors __number's identical PTR.BIGINT arm
    ;; a few lines above it in this same file: a genuine boxed BigInt crossing
    ;; here (phase-c C4b: an exported param feeding BigInt(x) now gets
    ;; host-tag ingress evidence, so a plain host bigint arrives boxed)
    ;; dereferences its own payload cell directly instead of falling through
    ;; to the "not a string" zero fallback below, which pre-dates any caller
    ;; ever being able to deliver a boxed BigInt here.
    (if (i32.eq (local.get $t) (i32.const ${PTR.BIGINT}))
      (then (return (f64.reinterpret_i64 (i64.load (call $__ptr_offset (local.get $v)))))))
    (if (i32.or (i64.eq (local.get $v) (i64.const ${NULL_NAN})) (i64.eq (local.get $v) (i64.const ${UNDEF_NAN})))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.BIGINT_NULLISH)}))) (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.BIGINT_NULLISH)}))))
    (if (i64.eq (local.get $v) (i64.const ${TRUE_NAN})) (then (return (f64.reinterpret_i64 (i64.const 1)))))
    (if (i64.eq (local.get $v) (i64.const ${FALSE_NAN})) (then (return (f64.reinterpret_i64 (i64.const 0)))))
    (if (i32.ne (local.get $t) (i32.const ${PTR.STRING}))
      (then (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.BIGINT_NULLISH)})))
        (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.BIGINT_NULLISH)}))))
    (call $__str_to_bigint (local.get $v))
    (local.set $status)
    (local.set $result)
    ;; The status is the code, raised as its literal: the catch decoder reads
    ;; the codes a program raises off their literals (stdlib-pull catchErrorArms).
    (if (local.get $status)
      (then
        (local.set $f (select (f64.const ${errorCodeLiteral(ERR.BIGINT_PARSE_DIGIT)}) (f64.const ${errorCodeLiteral(ERR.BIGINT_PARSE_EMPTY)})
          (i32.eq (local.get $status) (i32.const ${ERR.BIGINT_PARSE_DIGIT}))))
        (global.set $__jz_last_err_bits (i64.reinterpret_f64 (local.get $f)))
        (throw $__jz_err (local.get $f))))
    (f64.reinterpret_i64 (local.get $result)))`

  // ToBigInt used by BigInt typed storage differs from BigInt(): Numbers
  // reject, even integral ones. Convert objects once before classifying the
  // primitive, then share the existing string/boolean/BigInt conversion.
  ctx.core.stdlib['__to_bigint_strict'] = () => `(func $__to_bigint_strict (param $v i64) (result f64)
    (local $t i32)
    (if (call $__is_object (local.get $v))
      (then (local.set $v (call $__to_prim_num (local.get $v)))))
    (local.set $t (call $__ptr_type (local.get $v)))
    (if (i32.and (i32.and
          (f64.ne (f64.reinterpret_i64 (local.get $v)) (f64.reinterpret_i64 (local.get $v)))
          (i32.eqz ${print(numberNanIR(['f64.reinterpret_i64', ['local.get', '$v']]))}))
          (i32.or (i32.or (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
                         (i32.eq (local.get $t) (i32.const ${PTR.BIGINT})))
            (i32.or (i64.eq (local.get $v) (i64.const ${TRUE_NAN}))
                    (i64.eq (local.get $v) (i64.const ${FALSE_NAN})))))
      (then (return (call $__to_bigint (local.get $v)))))
    (global.set $__jz_last_err_bits (i64.reinterpret_f64 (f64.const ${errorCodeLiteral(ERR.BIGINT_UNDEF_MIX)})))
    (throw $__jz_err (f64.const ${errorCodeLiteral(ERR.BIGINT_UNDEF_MIX)})))`

  // IsLooselyEqual (ES2024 7.2.14) with a BigInt on one side, its payload
  // `b`: a Number compares mathematically (step 14; NaN and the infinities
  // are equal to nothing), a boolean as its ToNumber (steps 10-11), a string
  // through StringToBigInt (step 8; no parse, no equality), a boxed BigInt by
  // content, an object through ToPrimitive. Nullish and Symbol are unequal.
  // __bigint_eq is the dynamic form the static lowering reaches for a
  // partner it cannot kind; $__eq (module/core.js) takes it for a box it
  // meets beside another tag.
  ctx.core.stdlib['__bigint_eq_num'] = `(func $__bigint_eq_num (param $b i64) (param $n f64) (result i32)
    ;; Integral and inside the i64 range: its truncation is exact, and the
    ;; payload converted back must give the same f64 (a payload past 2^53 that
    ;; only rounds to n is unequal). The range test rejects NaN and ±Infinity.
    (i32.and
      (i32.and
        (f64.ge (local.get $n) (f64.const -9223372036854775808))
        (f64.lt (local.get $n) (f64.const 9223372036854775808)))
      (i32.and
        (i64.eq (local.get $b) (i64.trunc_sat_f64_s (local.get $n)))
        (f64.eq (f64.convert_i64_s (local.get $b)) (local.get $n)))))`

  ctx.core.stdlib['__bigint_eq_str'] = `(func $__bigint_eq_str (param $b i64) (param $s i64) (result i32)
    (local $status i32) (local $result i64)
    (call $__str_to_bigint (local.get $s))
    (local.set $status)
    (local.set $result)
    (i32.and (i32.eqz (local.get $status)) (i64.eq (local.get $b) (local.get $result))))`

  ctx.core.stdlib['__bigint_eq'] = `(func $__bigint_eq (param $b i64) (param $v i64) (result i32)
    (local $f f64) (local $t i32)
    ;; The partner uses the tagged-value contract. Equal raw bits do not
    ;; prove equality: an integer payload can spell a subnormal Number.
    (local.set $f (f64.reinterpret_i64 (local.get $v)))
    (if (f64.eq (local.get $f) (local.get $f))
      (then (return (call $__bigint_eq_num (local.get $b) (local.get $f)))))
    (if ${print(numberNanIR(['local.get', '$f']))} (then (return (i32.const 0))))
    (if (i64.eq (local.get $v) (i64.const ${TRUE_NAN})) (then (return (i64.eq (local.get $b) (i64.const 1)))))
    (if (i64.eq (local.get $v) (i64.const ${FALSE_NAN})) (then (return (i64.eqz (local.get $b)))))
    (local.set $t (call $__ptr_type (local.get $v)))
    (if (i32.eq (local.get $t) (i32.const ${PTR.BIGINT}))
      (then (return (i64.eq (local.get $b) (i64.load (call $__ptr_offset (local.get $v)))))))
    (if (i32.eq (local.get $t) (i32.const ${PTR.STRING}))
      (then (return (call $__bigint_eq_str (local.get $b) (local.get $v)))))
    (if (call $__is_object (local.get $v))
      (then (return (call $__bigint_eq (local.get $b) (call $__to_prim_dflt (local.get $v))))))
    (i32.const 0))`

  ctx.core.stdlib['__parseFloat'] = `(func $__parseFloat (param $v i64) (result f64)
    (local $t i32) (local $len i32) (local $i i32) (local $c i32) (local $neg i32)
    (local $seen i32) (local $exp i32) (local $expNeg i32) (local $expDigits i32)
    (local $dot i32) (local $sigDigits i32) (local $decExp i32) (local $dropped i32) (local $round i32)
    (local $result f64) (local $f f64) (local $mant i64) (local $sbase i32)
    (local.set $f (f64.reinterpret_i64 (local.get $v)))
    ;; A Number parses back from its own string: itself, and -0 the 0 that "0" spells.
    (if (f64.eq (local.get $f) (local.get $f)) (then (return (f64.add (local.get $f) (f64.const 0)))))
    (if ${print(numberNanIR(['local.get', '$f']))} (then (return (local.get $f))))
    (local.set $t (call $__ptr_type (local.get $v)))
    ;; parseFloat first applies ToString, then parses the longest decimal prefix.
    ;; Unlike Number(), empty strings and non-decimal prefixes produce NaN/0
    ;; according to the consumed prefix rather than whole-string numeric coercion.
    (if (i32.ne (local.get $t) (i32.const ${PTR.STRING}))
      (then
        (local.set $v (call $__to_str (local.get $v)))
        (local.set $t (call $__ptr_type (local.get $v)))
        (if (i32.ne (local.get $t) (i32.const ${PTR.STRING}))
          (then (return (f64.const nan))))))
    (local.set $len (call $__str_length (local.get $v)))
    ${SBASE_INIT}
    ;; Skip leading StrWhiteSpace (UTF-16 units: NBSP, LS/PS, Zs — not just ASCII).
    (local.set $i (call $__skipws (local.get $v) (i32.const 0) (local.get $len)))
    ;; Sign.
    (if (i32.eq ${chAtSafe('(local.get $i)')} (i32.const 45))
      (then (local.set $neg (i32.const 1)) (local.set $i (i32.add (local.get $i) (i32.const 1)))))
    (if (i32.eq ${chAtSafe('(local.get $i)')} (i32.const 43))
      (then (local.set $i (i32.add (local.get $i) (i32.const 1)))))
    ;; "Infinity" is a StrDecimalLiteral, and the longest prefix that is one is
    ;; the answer (19.2.4 steps 4-6): whatever follows it is ignored.
    (if (i32.eq ${chAtSafe('(local.get $i)')} (i32.const 73))
      (then
        (block $infBad
          ${infinityAt('$exp', '$infBad')}
          (return (select (f64.const -inf) (f64.const inf) (local.get $neg))))
        (return (f64.const nan))))
    ;; Decimal significand. Keep 18 significant decimal digits, track the
    ;; base-10 exponent for skipped digits, and round once before pow10 scaling.
    ${DEC_SIGNIFICAND}
    ;; Scientific notation.
    ${sciExponent(`(if (local.get $expDigits)
          (then
            (if (local.get $expNeg)
              (then (local.set $decExp (i32.sub (local.get $decExp) (local.get $exp))))
              (else (local.set $decExp (i32.add (local.get $decExp) (local.get $exp)))))))`)}
    ;; Eisel-Lemire exact rounding; fallback to __pow10 for ambiguous cases.
    ${EL_SCALE}
    (local.get $result))`

  // A statically OBJECT-typed argument needs ToPrimitive (try valueOf, then
  // toString) before parseInt/parseFloat can treat it as a string — jz's
  // object model has no general dynamic-dispatch machinery to call an
  // arbitrary (possibly user-defined) valueOf/toString method and re-enter
  // ToPrimitive on its result, so this can't silently fall through to
  // treating the object's raw bits as a string pointer (confirmed live:
  // parseInt({valueOf:()=>"42"}) returned null, not 42 — the coercion was
  // skipped, not differently rounded). Reject; string/number/boolean/array
  // arguments are unaffected and keep their existing (correct) handling.
  // valTypeOf(x) used to MISS this once the enclosing function also
  // contained a try/catch anywhere (even unrelated, even textually after
  // this call) — test262 built-ins/parseInt/S15.1.2.2_A1_T7.js, which has
  // exactly this shape (`var object = {valueOf:…}` reassigned again inside a
  // LATER try/catch elsewhere in the function), slipped the object through
  // uncoerced. Root-caused and fixed in emit.js (fix/wrong-values-3):
  // valTypeOf itself was never the bug — the flow-sensitive overlay it reads
  // (ctx.func.localValTypesOverlay, "tier #2") was blocked from EVER
  // recording a fact for `object` ANYWHERE in the function, by a whole-block
  // veto (setFlowVal/nestedWritesOf) that didn't distinguish "reassigned
  // later, at a nested position" from "reassigned later, INSIDE A LOOP" —
  // only the second actually needs a blanket veto (a loop's static body runs
  // dynamically many times); the first only needs to stop trusting the fact
  // FROM THE REASSIGNMENT POINT FORWARD, not retroactively for every read
  // that already dominates it. ctx.schema.slotOf tracks an object literal's
  // OWN property schema independently of that flow-sensitive valType
  // inference (the same resolution src/ir.js's primMethodIdx already relies
  // on for objectToPrimitive), so this still checks it directly too rather
  // than trusting valTypeOf as the sole signal — a second, structural proof
  // for whatever valTypeOf still can't reach (e.g. a name never assigned an
  // object-shaped RHS in THIS function at all, only received boxed through a
  // dynamic path).
  // Where the program has a `[Symbol.toPrimitive]` (the default hint's function,
  // compile/emit/to-primitive.js), an object argument converts: its string at the
  // call for parseInt, in `__parseFloat`'s `__to_str` for parseFloat, a radix by
  // ToNumber. A program with valueOf or toString alone keeps the reject: converting
  // there an argument of no known kind costs watr 508 bytes at size.
  const converts = () => ctx.funcs.runtimeRoots.has(TO_PRIMITIVE.default)
  const rejectObjectArg = (x, who) => {
    if (converts()) return
    const objType = valTypeOf(x) === VAL.OBJECT
    const hasToPrimitiveMethod = typeof x === 'string' && ctx.schema?.slotOf &&
      (ctx.schema.slotOf(x, 'valueOf') >= 0 || ctx.schema.slotOf(x, 'toString') >= 0)
    if (objType || hasToPrimitiveMethod)
      err(`${who}: an object argument (with valueOf/toString) is not supported — jz has no general ToPrimitive dynamic dispatch; call .valueOf()/.toString() (or String()/Number()) yourself before passing the result`)
  }

  // ToString(arg) for the string-input builtins. A statically-known boolean must
  // render as "true"/"false" (spec step 1: ToString) before parsing — otherwise
  // its 0/1 carrier bits are fed to the parser as if a string pointer. Other types
  // (string already, number/object ToPrimitive) stay out of scope per the runner.
  const strInputI64 = (x) => valTypeOf(x) === VAL.BOOL ? asI64(bool(x)) : asI64(emit(x))

  // Native for EVERY host (formerly host-imported off-wasi): the wasm-side
  // parsers are exact (u64 round-once accumulation / Eisel-Lemire), while a
  // host round-trip re-decodes the string box in the embedder — the bench
  // runner's decoder mishandled SSO lanes and slice views, silently corrupting
  // watr's parseInt(hex) calls. Self-contained also means browsers/shells
  // need no env.parseInt/parseFloat import at all.
  ctx.core.emit['Number.parseInt'] = (x, radix) => {
    inc('__parseInt')
    rejectObjectArg(x, 'parseInt')
    rejectObjectArg(radix, 'parseInt')
    const radixIR = radix == null ? ['i32.const', 0] : toI32(toNumF64(radix, emit(radix)))
    // (`__parseInt` reads a value that is no string or number as NaN)
    const str = converts() && !primitiveKind(ctx.summary?.at(ctx.func.current), x) ? toStrI64(x, emit(x)) : strInputI64(x)
    return typed(['call', '$__parseInt', str, radixIR], 'f64')
  }
  ctx.core.emit['parseInt'] = ctx.core.emit['Number.parseInt']

  ctx.core.emit['Number.parseFloat'] = (x) => {
    inc('__parseFloat')
    rejectObjectArg(x, 'parseFloat')
    return typed(['call', '$__parseFloat', strInputI64(x)], 'f64')
  }
  ctx.core.emit['parseFloat'] = ctx.core.emit['Number.parseFloat']

  // Boolean(x) → truthiness (non-zero → 1, zero → 0)
  reg('Boolean', ['__is_truthy'], (x) => {
    if (x === undefined) return typed(['f64.const', 0], 'f64')
    // Via truthyIR so a NUMBER arg gets the NaN-safe f64 test (Boolean(0/0) === false
    // on every platform); other types fall to __is_truthy inside truthyIR.
    return typed(['f64.convert_i32_s', truthyIR(emit(x))], 'f64')
  })

  // === Instance method emitters ===

  const ftoaDefault = (v) => typed(['call', '$__ftoa', v, ['i32.const', 0], ['i32.const', 0]], 'f64')
  // A radix is ToIntegerOrInfinity of its argument, tested against [2, 36] by the kernel
  // (21.1.3.6 step 4, 21.2.3.3 step 4): the word it is tested as saturates, where a wrapped
  // one (2^32 + 16) passed for the radix it wrapped to.
  const radixIR = (node, v) => ['i32.trunc_sat_f64_s', asF64(toNumF64(node, v))]
  const radixWord = (r) => r >= 2 && r < 37 ? Math.trunc(r) : 0
  reg('.number:toString', ['__ftoa', '__num_radix'], (n, radix) => {
    const v = asF64(emit(n))
    if (radix == null) return ftoaDefault(v)
    const rv = emit(radix)
    // Constant radix folds the 10-vs-other choice at compile time; radix 10 keeps
    // __ftoa's shortest-repr (the radix loop would emit float-noise tail digits).
    if (Array.isArray(rv) && rv[0] === 'f64.const' && typeof rv[1] === 'number')
      return rv[1] === 10 ? ftoaDefault(v) : typed(['call', '$__num_radix', v, ['i32.const', radixWord(rv[1])]], 'f64')
    const vt = temp('rv'), rt = tempI32('rr')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${vt}`, v],
      ['local.set', `$${rt}`, radixIR(radix, rv)],
      ['if', ['result', 'f64'], ['i32.eq', ['local.get', `$${rt}`], ['i32.const', 10]],
        ['then', ftoaDefault(['local.get', `$${vt}`])],
        ['else', ['call', '$__num_radix', ['local.get', `$${vt}`], ['local.get', `$${rt}`]]]]], 'f64')
  })

  // Boolean.prototype.toString (20.3.3.3): "true" or "false", never the 0/1 carrier.
  ctx.core.emit['.boolean:toString'] = (b) => bool(b)

  // BigInt.prototype.toString(radix) — i64-exact, default radix 10.
  reg('.bigint:toString', ['__radix_str'], (n, radix) =>
    typed(['call', '$__radix_str', readI64(n, emit(n)), radix == null || isUndefinedLiteral(radix) ? ['i32.const', 10] : radixIR(radix, emit(radix))], 'f64'))

  // ToIntegerOrInfinity of a digits argument, or the default when absent.
  const digitsArg = (d, dflt) => d == null || isUndefinedLiteral(d) ? ['i32.const', dflt]
    : ['i32.trunc_sat_f64_s', asF64(toNumF64(d, emit(d)))]
  const rangeCheck = (f, code, onlyFinite) => ['if',
    onlyFinite
      ? ['i32.and', ['i32.gt_u', ['local.get', `$${f}`], ['i32.const', 100]],
          ['f64.lt', ['f64.abs', ['local.get', onlyFinite]], ['f64.const', 'inf']]]
      : ['i32.gt_u', ['local.get', `$${f}`], ['i32.const', 100]],
    ['then', ['drop', throwCodeIR(code)]]]
  // toExponential's digits: the kernel reads -1 as the digits the value needs, an absent or
  // undefined argument's (21.1.3.2 step 10.b). A present one is range-tested first, so a -1
  // of its own is the RangeError it is and never the kernel's sign.
  const expDigits = (d, f, v) => {
    if (d == null || isUndefinedLiteral(d)) return [['local.set', `$${f}`, ['i32.const', -1]]]
    const check = rangeCheck(f, ERR.TO_EXPONENTIAL_DIGITS, `$${v}`)
    if (valTypeOf(d) === VAL.NUMBER && !censusMaybeUndefined(d)) return [['local.set', `$${f}`, digitsArg(d, -1)], check]
    const dv = temp('ted'), get = typed(['local.get', `$${dv}`], 'f64')
    return [['local.set', `$${dv}`, storedValue(d)],
      ['if', ['i64.eq', asI64(get), ['i64.const', UNDEF_NAN]],
        ['then', ['local.set', `$${f}`, ['i32.const', -1]]],
        ['else', ['local.set', `$${f}`, ['i32.trunc_sat_f64_s', asF64(toNumF64(dv, get))]], check]]]
  }
  // toFixed checks its digits before the receiver's finiteness; the other two after (21.1.3.x).
  reg('.number:toFixed', ['__fmt_fixed'], (n, d) => {
    const v = temp('tfv'), f = tempI32('tff')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${v}`, asF64(emit(n))],
      ['local.set', `$${f}`, digitsArg(d, 0)],
      rangeCheck(f, ERR.TO_FIXED_DIGITS, null),
      ['call', '$__fmt_fixed', ['local.get', `$${v}`], ['local.get', `$${f}`]]], 'f64')
  })
  reg('.number:toExponential', ['__fmt_exp'], (n, d) => {
    const v = temp('tev'), f = tempI32('tef')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${v}`, asF64(emit(n))],
      ...expDigits(d, f, v),
      ['call', '$__fmt_exp', ['local.get', `$${v}`], ['local.get', `$${f}`]]], 'f64')
  })
  reg('.number:toPrecision', ['__fmt_prec', '__ftoa'], (n, p) => {
    const v = temp('tpv'), f = tempI32('tpf')
    if (p == null || isUndefinedLiteral(p))
      return typed(['call', '$__ftoa', asF64(emit(n)), ['i32.const', 0], ['i32.const', 0]], 'f64')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${v}`, asF64(emit(n))],
      ['local.set', `$${f}`, digitsArg(p, 0)],
      ['if', ['i32.and', ['i32.gt_u', ['i32.sub', ['local.get', `$${f}`], ['i32.const', 1]], ['i32.const', 99]],
          ['f64.lt', ['f64.abs', ['local.get', `$${v}`]], ['f64.const', 'inf']]],
        ['then', ['drop', throwCodeIR(ERR.TO_PRECISION_DIGITS)]]],
      ['call', '$__fmt_prec', ['local.get', `$${v}`], ['local.get', `$${f}`]]], 'f64')
  })

  // Number(x) — identity for numbers, i64→f64 conversion for BigInt
  ctx.core.emit['Number'] = (x) => {
    if (x === undefined) return typed(['f64.const', 0], 'f64')
    const vt = valTypeOf(x)
    // A BigInt by its valType, or by the representation plan (a reassigned raw
    // parameter's valType is unknown to the body; its bits are still an i64).
    if (vt === VAL.BIGINT || vt == null && isPlanRawBigint(x)) {
      const v = emit(x)
      if (v.bigintRaw || !censusMaybeUndefined(x) && ctx.summary?.at(ctx.func.current)?.mayBeNullishExpr(x) !== true)
        return typed(['f64.convert_i64_s', readI64(x, v)], 'f64')
      inc('__number')
      return typed(['call', '$__number', asI64(materializeDeferredBigint(v))], 'f64')
    }
    if (vt === VAL.NUMBER || vt === VAL.BOOL || vt === VAL.STRING || vt === VAL.DATE && !ctx.funcs.runtimeRoots.has('__jz_tp_num'))
      return toNumF64(x, emit(x))
    inc('__number')
    return typed(['call', '$__number', asI64(storedValue(x))], 'f64')
  }

  // BigInt(x): exact Numbers use the integral-number check; other values
  // take ToPrimitive(number), then Boolean, String or BigInt conversion.
  ctx.core.emit['BigInt'] = (x) => {
    // Every BigInt() path can fault: a non-integral Number is a RangeError and
    // a malformed String is a SyntaxError, both raised via $__jz_err.
    ctx.runtime.throws = true
    const vt = valTypeOf(x)
    if (vt === VAL.BIGINT) {
      if (typeof x === 'bigint' || (typeof x === 'string' && !isReassigned(ctx.func.body, x))) return emit(x)
      inc('__to_bigint', '__ptr_type')
      const t = temp('bi')
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${t}`, asF64(emit(x))],
        ['if', ['result', 'f64'], ['f64.eq', ['local.get', `$${t}`], ['local.get', `$${t}`]],
          ['then', ['f64.reinterpret_i64', ['i64.trunc_sat_f64_s', ['local.get', `$${t}`]]]],
          ['else', ['if', ['result', 'f64'],
            ptrTypeEq(['local.get', `$${t}`], PTR.STRING),
            ['then', ['call', '$__to_bigint', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]],
            ['else', ['local.get', `$${t}`]]]]]], 'f64')
    }
    if (vt === VAL.NUMBER) {
      inc('__num_to_bigint')
      return typed(['call', '$__num_to_bigint', asF64(emit(x))], 'f64')
    }
    inc('__to_bigint')
    return typed(['call', '$__to_bigint', asI64(emit(x))], 'f64')
  }

  // BigInt.asIntN(bits, bigint) — truncate to signed N-bit
  ctx.core.emit['BigInt.asIntN'] = (bits, val) => {
    const vbits = asI32(emit(bits)), vval = readI64(val, emit(val))
    // (val << (64 - bits)) >> (64 - bits)  — arithmetic shift for sign extension
    const shift = typed(['i64.sub', ['i64.const', 64], ['i64.extend_i32_s', vbits]], 'i64')
    const t = tempI64('bi')
    return typed(['f64.reinterpret_i64', ['block', ['result', 'i64'],
      ['local.set', `$${t}`, shift],
      ['i64.shr_s', ['i64.shl', vval, ['local.get', `$${t}`]], ['local.get', `$${t}`]]]], 'f64')
  }

  // BigInt.asUintN(bits, bigint) — truncate to unsigned N-bit.
  // (val << (64 - bits)) >>> (64 - bits) — logical shift zero-extends the low `bits`.
  // The naive `val & ((1 << bits) - 1)` mask is wrong at bits=64: i64.shl shifts mod 64,
  // so `1 << 64` is `1 << 0 = 1`, making the mask `0` and asUintN(64,·) collapse to 0 —
  // which also zeroed every bigint *literal* (emit reinterprets `Nn` via
  // BigInt.asUintN(64,·).toString() through this very handler in the self-compile).
  ctx.core.emit['BigInt.asUintN'] = (bits, val) => {
    const vbits = asI32(emit(bits)), vval = readI64(val, emit(val))
    const shift = typed(['i64.sub', ['i64.const', 64], ['i64.extend_i32_s', vbits]], 'i64')
    const t = tempI64('bu')
    return typed(['f64.reinterpret_i64', ['block', ['result', 'i64'],
      ['local.set', `$${t}`, shift],
      ['i64.shr_u', ['i64.shl', vval, ['local.get', `$${t}`]], ['local.get', `$${t}`]]]], 'f64')
  }
}
