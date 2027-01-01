/**
 * f64/i32/i64 coercions, int-narrowing range analysis (narrowI32/f64Range),
 * and the ToInt32-wrap / ToNumber-adjacent numeric primitives (toI32, toInt32, f64rem).
 *
 * @module ir/numeric
 */

import { ctx, err, inc, OPTF } from '../ctx.js'
import { I32_MIN, I32_MAX, isLeaf, nodeEqual } from '../ast.js'
import { typed, uncanonIR } from './tag.js'
import { writesLocal } from './classify.js'
import { ATOM, atomNanHex, TOMB_NAN } from '../../layout.js'
import { temp, tempI32 } from './locals.js'
import { boxPtrIR, valKindToPtr } from './pointers.js'
import { wordInt, wordKey, wordRead } from './word-slot.js'
import { int32 } from '../static.js'

// The low 32 bits of a number's truncation, for a test that converts them
// back and compares: equal exactly when the number is an int32, as with the
// saturating i32 truncation. V8 lowers that one on arm64 to a rounding, a
// conversion, a round trip and an out-of-line saturation arm; the i64
// truncation is one instruction.
export const int32Bits = (x) => ['i32.wrap_i64', ['i64.trunc_sat_f64_s', x]]
// IR whose value is an integer when it is not the undefined of a miss: MISS
// when that undefined is among its values, WHOLE when none is, 0 otherwise.
const WHOLE = 1, MISS = 2, UNDEF = `nan:${atomNanHex(ATOM.UNDEF)}`
const both = (a, b) => a && b && Math.max(a, b)
const wholeOrMiss = (v) => {
  if (!Array.isArray(v)) return 0
  const op = v[0]
  if (op === 'f64.convert_i32_s' || op === 'f64.convert_i32_u') return WHOLE
  if (op === 'f64.const') return Number.isInteger(v[1]) ? WHOLE : v[1] === UNDEF ? MISS : 0
  if (op === 'local.tee') return wholeOrMiss(v[2])
  if (op === 'block' || op === 'then' || op === 'else') return v.length > 1 ? wholeOrMiss(v[v.length - 1]) : 0
  if (op === 'if') return v.reduce((k, c) => Array.isArray(c) && (c[0] === 'then' || c[0] === 'else') ? both(k, wholeOrMiss(c)) : k, WHOLE)
  if (op === 'select') return both(wholeOrMiss(v[1]), wholeOrMiss(v[2]))
  return 0
}

/**
 * The element index a number key names, as i32. A number names an element
 * only as an integer the i32 index holds exactly (an array index, a typed
 * array's integer index): a fraction, NaN, ±Infinity, a value past 2^31 or a
 * missing value (a nested read's miss included) names none. It becomes -1,
 * which every bounds test rejects like an index past the length: a read is
 * undefined, a store drops. `indexValid` carries the bit to a consumer whose
 * bounds are proven.
 */
export const keyIndex = (key) => {
  if (key?.type === 'i32') return key
  // An integer element's value is its index; an unsigned one past 2^31 turns
  // negative, which every bounds test rejects as it rejects -1.
  if (Array.isArray(key) && (key[0] === 'f64.convert_i32_s' || key[0] === 'f64.convert_i32_u')) return typed(key[1], 'i32')
  if (Array.isArray(key) && key[0] === 'f64.const' && typeof key[1] === 'number') {
    const v = key[1], ok = (v | 0) === v
    const out = typed(['i32.const', ok ? v | 0 : -1], 'i32')
    if (!ok) out.indexValid = ['i32.const', 0]
    return out
  }
  // (an element of an array that keeps words is the index as it lies: ir/word-slot.js)
  const word = wordKey(key, keyIndex)
  if (word) return word
  const wm = wholeOrMiss(key)
  // An integer whichever arm runs: the truncate is exact.
  if (wm === WHOLE && !key.indexValid) return typed(['i32.trunc_sat_f64_s', asF64(key)], 'i32')
  // An integer or a miss (an integer array's checked element, `perm[i]`):
  // only the miss names no element, and its own bit or a NaN test finds it.
  if (wm) {
    if (key.indexValid) {
      const out = typed(['select', asI32(key), ['i32.const', -1], key.indexValid], 'i32')
      out.indexValid = key.indexValid
      return out
    }
    const t = temp('ix'), get = ['local.get', `$${t}`]
    const out = typed(['block', ['result', 'i32'], ['local.set', `$${t}`, asF64(key)],
      ['select', ['i32.trunc_sat_f64_s', get], ['i32.const', -1], ['f64.eq', get, get]]], 'i32')
    out.indexValid = ['f64.eq', get, get]
    return out
  }
  const t = temp('ix'), i = tempI32('ixi'), ok = tempI32('ixv')
  const out = typed(['block', ['result', 'i32'],
    ['local.set', `$${t}`, asF64(key)],
    ['local.set', `$${ok}`, ['f64.eq', ['f64.convert_i32_s', ['local.tee', `$${i}`, int32Bits(['local.get', `$${t}`])]], ['local.get', `$${t}`]]],
    ['select', ['local.get', `$${i}`], ['i32.const', -1], ['local.get', `$${ok}`]]], 'i32')
  out.indexValid = ['local.get', `$${ok}`]
  return out
}


// An exact integer carrier and the signedness of its numeric interpretation; one that ends a block of steps (a length
// read past the test that its receiver is there) is the block's.
const compareWord = n => {
  if (!Array.isArray(n) || n.ptrKind != null) return null
  if (n[0] === 'f64.convert_i32_s' || n[0] === 'f64.convert_i32_u')
    return { src: n[1], unsigned: n[0] === 'f64.convert_i32_u' }
  if (n.type === 'i32') return { src: n, unsigned: !!n.unsigned }
  if (n[0] === 'f64.const' && Number.isInteger(n[1]) && n[1] >= I32_MIN && n[1] <= 4294967295)
    return { src: ['i32.const', n[1] | 0], unsigned: n[1] > I32_MAX }
  if (n[0] === 'block' && Array.isArray(n[1]) && n[1][0] === 'result' && n[1][1] === 'f64') {
    const word = compareWord(n[n.length - 1])
    return word && { src: ['block', ['result', 'i32'], ...n.slice(2, -1), word.src], unsigned: word.unsigned }
  }
  return null
}
const topBitClear = n => {
  if (!Array.isArray(n)) return false
  const op = n[0]
  if (op === 'i32.load8_u' || op === 'i32.load16_u') return true
  if (op === 'i32.const') return typeof n[1] === 'number' && n[1] >= 0 && n[1] <= I32_MAX
  if (op === 'i32.and') return topBitClear(n[1]) || topBitClear(n[2])
  if (op === 'i32.shr_u') return Array.isArray(n[2]) && n[2][0] === 'i32.const' &&
    typeof n[2][1] === 'number' && (n[2][1] & 31) !== 0
  return false
}

/** Remove exact integer-to-float conversions from a numeric comparison.
 * Equality also depends on signedness: the same word can mean -1 or 2^32-1.
 * A mixed pair can compare in i32 only with a proof that the domains agree. */
export function foldIntCompare(op, a, b) {
  // A missing integer element compares as undefined, never as zero. Keep
  // that answer in the guard while comparing present elements as words.
  // The right operand must be a leaf: moving an effect into an arm would
  // skip it on a miss, and moving an earlier read could change its value.
  if (a.checkedNumRead) {
    const y = compareWord(b)
    if (y && (y.src[0] === 'local.get' || y.src[0] === 'i32.const')) {
      const checked = mapCheckedRead(a, hit => foldIntCompare(op, hit, b), op === 'ne' ? 1 : 0, true)
      if (checked) return checked
    }
  }
  const x = compareWord(a), y = compareWord(b)
  if (!x || !y) return null
  const eq = op === 'eq' || op === 'ne', same = x.unsigned === y.unsigned
  if (!same && !(eq ? topBitClear(x.src) || topBitClear(y.src) : topBitClear((x.unsigned ? y : x).src))) return null
  return typed(['i32.' + op + (eq ? '' : x.unsigned || y.unsigned ? '_u' : '_s'), x.src, y.src], 'i32')
}

/** Coerce node to f64. Pointer-kinded i32 offsets rebox via NaN-tag fusion, not numeric convert.
 *  The `unsigned` flag (set by `>>>` codegen) opts into `convert_i32_u` so the canonical
 *  `(x >>> 0)` uint32 idiom converts to a positive f64 in [0, 2^32) instead of sign-flipping. */
export const asF64 = n => {
  if (n == null) err(`compiler internal: expected emitted IR value in ${ctx.func.current?.name || '<module>'}, got empty value`)
  // A v128 (SIMD) value can't be NaN-boxed into the uniform f64 closure ABI — there is no
  // lossless f64 carrier for 128 bits. This is reached only at a closure boundary: a SIMD
  // value captured by, passed to, returned from, or flowing through a `(…)=>…` used as a
  // VALUE — most commonly an IIFE `(() => f32x4.…)()`, which jz lowers via the closure path.
  // Without this guard the coercion emits `f64.convert_i32_s(<v128>)` and dies in the wasm
  // validator with an opaque type error. Keep SIMD inside a NAMED top-level function called
  // directly (`let sdf = (x) => f32x4.…; sdf(v)` lowers to a typed v128 `call`, no boxing),
  // and extract scalars with `f64x2.lane` / `f32x4.lane` before crossing a closure boundary.
  if (n.type === 'v128') err(`SIMD (v128) values can't cross a closure/IIFE boundary — closures use the uniform f64 ABI. Move the SIMD into a named top-level function called directly, or extract a lane (f64x2.lane / f32x4.lane) to an f64 first.`)
  if (n.ptrKind != null) return boxPtrIR(n, valKindToPtr(n.ptrKind), n.ptrAux || 0)
  if (n.type === 'f64') return n
  // A word truncated from a number that is one exactly (module/array.js, an
  // element of a dense array of words): the number is the load it truncated.
  if (n.wordOf) return n.wordOf
  if (n.type === 'i64') {
    // Cancel the reinterpret round-trip at construction: reinterpret is bit-preserving
    // both ways, so f64.reinterpret_i64(i64.reinterpret_f64(X)) === X. Folding here keeps
    // the pair out of the IR entirely (smaller tree for every downstream pass) instead of
    // letting fusedRewrite untangle it post-emit.
    if (Array.isArray(n) && n[0] === 'i64.reinterpret_f64' && Array.isArray(n[1])) return typed(n[1], 'f64')
    return typed(['f64.reinterpret_i64', n], 'f64')
  }
  // A `.unsigned` const carries its uint32 value as a signed i32 bit pattern, so
  // widen via `>>> 0` (e.g. -1 → 4294967295); a plain const copies through verbatim.
  if (n[0] === 'i32.const' && typeof n[1] === 'number') return typed(['f64.const', n.unsigned ? n[1] >>> 0 : n[1]], 'f64')
  return typed([n.unsigned ? 'f64.convert_i32_u' : 'f64.convert_i32_s', n], 'f64')
}

/** Coerce node to i32 (saturating — fast, correct for values < 2^31). */
export const asI32 = n => {
  if (n.type === 'i32') return n
  const checked = n.checkedNumRead && i32CheckedRead(n)
  if (checked) return checked
  // Peephole: trunc_sat_f64_s(convert_i32_*(x)) === x. The argument of f64.convert_i32_*
  // is i32 by WASM validation, so peel unconditionally and re-tag.
  if (Array.isArray(n) && (n[0] === 'f64.convert_i32_s' || n[0] === 'f64.convert_i32_u')) {
    const inner = n[1]
    return Array.isArray(inner) ? typed(inner, 'i32') : inner
  }
  // Provably i32-ranged values keep the single-op bare trunc (exact there —
  // no saturation can fire); everything else wraps through i64: this coercion
  // feeds i32-NARROWED param/cell boundaries, where the narrowing proof is
  // "the value is consumed by int32 ops" — ES ToInt32 semantics, which WRAP
  // mod 2^32. Bare trunc_sat saturates at INT32_MAX, so `(u >>> 0)` on a
  // narrowed param read 0x7fffffff for any hi-word ≥ 2^31 (every negative
  // f64's upper half — the bug that corrupted extractF64Bits' static slots
  // for negative fields). Same lowering and |x| ≥ 2^63 boundary as toI32.
  // An exact-int tree of {+,−,×,neg,select} over i32 leaves computes in the
  // mod-2^32 ring (narrowI32): the same value the wrap below yields, with no
  // conversion at all (`stream[r++]`'s index is `r − 1` over the incremented
  // local, not `wrap(trunc(f64(r) − 1))`).
  const nw = narrowI32(n, true, tempI32)
  if (nw) return nw.node
  // The i64 form throughout: exact for every value this boundary can carry,
  // and the fast one — V8's arm64 lowering of `i32.trunc_sat_f64_s` adds a
  // float round-trip and range checks (a 5e7-iteration micro: i64 wrap 294
  // ns, the guarded i64 form 343, bare i32 trunc_sat 446).
  return typed(['i32.wrap_i64', ['i64.trunc_sat_f64_s', n]], 'i32')
}

/** Coerce node to i32 by SATURATING at INT32_MIN/INT32_MAX (NaN -> 0) — the ES
 *  ToIntegerOrInfinity contract a position/index/length argument needs (String/Array
 *  `.slice`/`.indexOf`/`.includes`/… position args), as opposed to asI32's ToInt32-WRAP
 *  contract (bitwise-op operands, i32-narrowed storage). Using asI32 for a position
 *  argument is a real, silent-wrong bug whenever the value isn't PROVABLY i32-ranged
 *  (asI32's fallback then goes through `i64.trunc_sat_f64_s` + `i32.wrap_i64`, and
 *  wrapping i64::MAX/MIN's low 32 bits gives -1/0 instead of saturating): e.g.
 *  `str.includes(needle, Infinity)` — or any position >= 2^63, e.g. `1e20` — would wrap to
 *  -1 and read back downstream as "index from the end" instead of "past the end".
 *  `i32.trunc_sat_f64_s` alone already implements exactly the wanted mapping (±Infinity
 *  -> INT32_MAX/MIN, NaN -> 0, in-range -> truncated value) with no i64 detour needed —
 *  the ONE-op direct form is not just correct here but cheaper than asI32's fallback. */
export const asI32Sat = n => {
  if (n.type === 'i32' && !n.unsigned) return n
  if (Array.isArray(n) && n[0] === 'f64.convert_i32_s') {
    const inner = n[1]
    return Array.isArray(inner) ? typed(inner, 'i32') : inner
  }
  return typed(['i32.trunc_sat_f64_s', asF64(n)], 'i32')
}

/** Coerce node to i32 offset for a ptr-narrowed return / store. Same-kind unboxed
 *  ptr passes through; otherwise extract low 32 bits from the NaN-boxed f64
 *  (NOT trunc — that would convert numerically). */
export const asPtrOffset = (n, ptrKind) => {
  if (n.ptrKind === ptrKind) return n
  const f = asF64(n)
  // A box built here from constant tags holds its offset operand in that word.
  if (Array.isArray(f) && f[0] === 'call' && f[1] === '$__mkptr' && f[2]?.[0] === 'i32.const' && f[3]?.[0] === 'i32.const' && Array.isArray(f[4]))
    return typed(f[4].slice(), 'i32')
  // Peel the inner reinterpret round-trip before wrapping: i64.reinterpret_f64(f64.reinterpret_i64(Y)) === Y.
  const bits = Array.isArray(f) && f[0] === 'f64.reinterpret_i64' && Array.isArray(f[1]) ? f[1] : ['i64.reinterpret_f64', f]
  return typed(['i32.wrap_i64', bits], 'i32')
}

/** Coerce emitted IR to a target WASM param type ('i32' | 'i64' | 'f64'). */

// i32 target: toI32 (not asI32) — same reasoning as writeVar's i32-local
// coercion: a strict superset of the `|0` wrap
// contract that ALSO tries narrowI32's ring recovery first. Covers BOTH of
// asParamType's consumers safely: call-ARGUMENT coercion (target is the
// callee's own i32-typed param cell — a consistent-wrap "storage" write,
// exactly like a local assignment) and RETURN coercion (target is the
// caller-observed function result — but `t==='i32'` there is only ever
// reached once narrowI32Results has ALREADY strictly proven the return
// tail's own magnitude fits, via the identical exprType(strict) proof
// tryI32Arith consults — so the value toI32 recovers here is faithful by
// construction, never an unproven wrap escaping bare).
export const asParamType = (n, t) => t === 'i32' ? toI32(n) : t === 'i64' ? asI64(n) : t === 'v128' ? n : asF64(n)

// Sound upper bound on the value of a masking expr (`&` / `>>>`), so a product
// against it can be proven < 2^53 and narrow to i32.mul instead of the guarded f64
// path. `& m` with a non-negative mask m clamps the result to [0, m] (regardless of
// the other operand's sign); `>>> k` is logical, so it's ≤ 2^(32−k). Anything else
// (signed shift, plain locals, negative mask) stays the full i32 range.
export const maskBound = (x) => {
  if (!Array.isArray(x)) return 2 ** 31
  if (x[0] === 'i32.const') return x[1] >= 0 ? x[1] : 2 ** 31
  if (x[0] === 'i32.and') return Math.min(maskBound(x[1]), maskBound(x[2]))
  if (x[0] === 'i32.shr_u') {
    const k = Array.isArray(x[2]) && x[2][0] === 'i32.const' ? (x[2][1] & 31) : 0
    return k > 0 ? 2 ** (32 - k) : 2 ** 31
  }
  return 2 ** 31
}

// A bound on a word's distance from zero, its sign either way: all the ring below asks
// of a leaf. A signed shift by k lies within 2^(31-k), a negation within its operand's
// bound; an `or`, `xor` or `and` of words within [-2^k, 2^k), which agree in every bit
// from k up, lies there too (`-(n & 1) | 1` is -1 or 1). The ring's alone: a tight
// `maskBound` also says the value is not negative, which the `*` operator's admission
// reads (emit/i32-bounds.js), and a word read unsigned keeps maskBound's.
const wordMag = (x) => {
  if (!Array.isArray(x)) return 2 ** 31
  const op = x[0]
  if (op === 'i32.const' && typeof x[1] === 'number') return Math.abs(x[1])
  if (op === 'i32.shr_s' && x[2]?.[0] === 'i32.const' && typeof x[2][1] === 'number') return 2 ** (31 - (x[2][1] & 31))
  if (op === 'i32.sub' && x[1]?.[0] === 'i32.const' && x[1][1] === 0) return wordMag(x[2])
  if (op === 'i32.or' || op === 'i32.xor' || op === 'i32.and') {
    const m = Math.max(wordMag(x[1]), wordMag(x[2]))
    const p = m < 2 ** 31 ? 2 ** (32 - Math.clz32(m)) : 2 ** 31
    return Math.min(p, maskBound(x))
  }
  return maskBound(x)
}

/**
 * Narrow an f64 arithmetic tree under ToInt32 — the general int-accumulator path.
 *
 * ToInt32 is reduction mod 2^32, and {+, −, ×} form a RING under that modulus:
 * operands may wrap to i32 eagerly and the final result still equals ToInt32 of
 * the JS value — PROVIDED the original f64 computation was exact (no rounding).
 * Exactness is tracked structurally: every interior node's worst-case magnitude
 * (`maxAbs`, real un-wrapped value) must stay below 2^53. Leaves are peeled
 * `f64.convert_i32_*` wrappers (≤2^31/2^32) and integer constants.
 *
 * `/` is NOT a ring op (fractions): it narrows only at the ToInt32 ROOT, with a
 * FAITHFUL numerator (i32 value == JS value — wrapped sums excluded) and a
 * constant integer divisor. i32.div_s truncates toward zero exactly like
 * ToInt32 of the f64 quotient (error < ulp/2 < distance-to-integer for any i32
 * numerator); c ∈ {0,−1,1} are diverted (trap / INT_MIN trap / identity).
 *
 * `local` names a fresh i32 local, for a form that reads an operand again (a
 * magnitude); without one such an operand has to be a read of a local.
 *
 * Returns {node (i32-typed), maxAbs, faithful} or null — callers use `.node`.
 */
export const narrowI32 = (x, isRoot, local = null) => {
  if (!Array.isArray(x)) return null
  // A NaN brought to its one form (`canonOf`, the number before it): ToInt32 takes either to 0.
  if (x.canonOf) return narrowI32(x.canonOf, isRoot, local)
  // `maskBound` (magnitude bound from `&`/`>>>` structure, defaulting to the full
  // i32 magnitude when it can't prove tighter) gives this leaf's REAL worst-case
  // value instead of the blanket i32 ceiling — so a masked leaf (bytebeat's
  // `t*(m&63)` under its `&255` sink) keeps the ring below 2^53 and narrows to
  // `i32.mul` here, same as it would if the `*` operator's OWN admission
  // (emit.js `mulFitsI32`) had proven it — but this narrowing only ever fires
  // under a proven ToInt32 root (toI32's callers: `&`/`|`/`^`/`<<`/`>>>`/an i32-
  // typed local destination), where wraparound is provably harmless —
  // unlike `mulFitsI32`, which guards a value that may escape as a
  // plain f64 number with no further truncation to absorb the wrap.
  if (x.type === 'i32') return { node: x, maxAbs: x.unsigned ? maskBound(x) : wordMag(x), faithful: true }
  // An element load the summary bounds to the integers of one signed word, never missing
  // (module/array.js numHullOf): a leaf by its truncation, of the hull's own magnitude.
  // `s += a[i]` under ToInt32 then adds words, where the sum's own truncation is a
  // conversion each way, an addition and a rounding between one trip's sum and the next.
  // An integer of a wider hull, never missing (a field every store of which is a word of
  // either sign, module/core.js emitSchemaSlotRead): a leaf of the ring by its low word,
  // which is not its value.
  if (x.numHull) {
    const h = x.numHull, maxAbs = Math.max(Math.abs(h.lo), Math.abs(h.hi))
    const word = hullWord(x, true)
    if (word) return { node: word, maxAbs, faithful: true }
    const low = h.int && !h.raw && maxAbs < 2 ** 52 ? hullWord(x, false) : null
    if (low) return { node: low, maxAbs, faithful: false }
  }
  const op = x[0]
  // A signed remainder already has its dividend's sign except at zero. The
  // copysign restores -0 for Number consumers; ToInt32 erases that distinction.
  // Keep the dividend's tee and divisor evaluation, dropping only its saved read.
  if (op === 'f64.copysign' && x[1]?.[0] === 'f64.convert_i32_s' && x[2]?.[0] === 'f64.convert_i32_s') {
    const rem = x[1][1], sign = x[2][1]
    if (rem?.[0] === 'i32.rem_s' && rem[1]?.[0] === 'local.tee' &&
        sign?.[0] === 'local.get' && sign[1] === rem[1][1] &&
        !writesLocal(rem[2], sign[1])) return narrowI32(x[1], false, local)
  }
  if (op === 'f64.convert_i32_s' || op === 'f64.convert_i32_u')
    // Peel — same as toI32's peephole. _u values ∈ [0, 2^32): the re-tag IS the
    // wrap (ring-compatible), but the i32 view differs from the JS value above
    // 2^31, so _u is not faithful.
    return {
      node: Array.isArray(x[1]) ? typed(x[1], 'i32') : x[1],
      maxAbs: op === 'f64.convert_i32_s' ? wordMag(x[1]) : 2 ** 32,
      faithful: op === 'f64.convert_i32_s',
    }
  if (op === 'f64.const' && typeof x[1] === 'number' && Number.isInteger(x[1]) && Math.abs(x[1]) < 2 ** 52)
    return { node: typed(['i32.const', x[1] | 0], 'i32'), maxAbs: Math.abs(x[1]), faithful: Math.abs(x[1]) < 2 ** 31 }
  if (op === 'f64.add' || op === 'f64.sub' || op === 'f64.mul') {
    const a = narrowI32(x[1], false, local), b = narrowI32(x[2], false, local)
    if (!a || !b) return null
    const maxAbs = op === 'f64.mul' ? a.maxAbs * b.maxAbs : a.maxAbs + b.maxAbs
    if (maxAbs >= 2 ** 53) return null
    const iop = op === 'f64.add' ? 'i32.add' : op === 'f64.sub' ? 'i32.sub' : 'i32.mul'
    return { node: typed([iop, a.node, b.node], 'i32'), maxAbs, faithful: false }
  }
  if (op === 'f64.neg') {
    const a = narrowI32(x[1], false, local)
    if (!a) return null
    return { node: typed(['i32.sub', ['i32.const', 0], a.node], 'i32'), maxAbs: a.maxAbs, faithful: false }
  }
  // A word's magnitude: 0 less it where it is negative, 2^31 its own low word.
  // A word never negative is its own.
  if (op === 'f64.abs') {
    const a = narrowI32(x[1], false, local)
    if (!a || x[1][0] === 'f64.convert_i32_u' || a.node.unsigned || topBitClear(a.node)) return a
    if (!a.faithful) return null
    const again = Array.isArray(a.node) && a.node[0] === 'local.get' ? a.node[1] : null
    if (again == null && !local) return null
    const name = again ?? `$${local('mag')}`, get = () => ['local.get', name]
    return {
      node: typed(['select', again ? get() : ['local.tee', name, a.node], ['i32.sub', ['i32.const', 0], get()], ['i32.ge_s', get(), ['i32.const', 0]]], 'i32'),
      maxAbs: a.maxAbs, faithful: a.maxAbs < 2 ** 31,
    }
  }
  // ToInt32 distributes over conditionals of two ring values. Preserve
  // conditional evaluation for `if`; a `select` already evaluates both arms.
  const cond = op === 'if' && x.length === 5 && x[1]?.[0] === 'result' && x[1][1] === 'f64' &&
    x[3]?.[0] === 'then' && x[3].length === 2 && x[4]?.[0] === 'else' && x[4].length === 2
  if ((op === 'select' && x.length === 4) || cond) {
    const left = cond ? x[3][1] : x[1], right = cond ? x[4][1] : x[2]
    const a = narrowI32(left, false, local), b = narrowI32(right, false, local)
    if (!a || !b) return null
    const node = typed(cond ? ['if', ['result', 'i32'], x[2], ['then', a.node], ['else', b.node]] : ['select', a.node, b.node, x[3]], 'i32')
    // two uint32 arms join to a uint32: the i32 bits keep their unsigned magnitude
    const isU = (e) => Array.isArray(e) && (e[0] === 'f64.convert_i32_u' || e.unsigned === true)
    if (isU(left) && isU(right)) node.unsigned = true
    return { node, maxAbs: Math.max(a.maxAbs, b.maxAbs), faithful: a.faithful && b.faithful }
  }
  if (op === 'f64.div' && isRoot) {
    const a = narrowI32(x[1], false, local)
    if (!a || !a.faithful) return null
    const c = Array.isArray(x[2]) && x[2][0] === 'f64.const' && typeof x[2][1] === 'number' ? x[2][1] : null
    if (c == null || !Number.isInteger(c) || c === 0 || c === 1 || Math.abs(c) >= 2 ** 31) return null
    // c = −1 would trap on INT_MIN; 0 − x wraps INT_MIN → INT_MIN, matching ToInt32(2^31).
    const node = c === -1
      ? typed(['i32.sub', ['i32.const', 0], a.node], 'i32')
      : typed(['i32.div_s', a.node, ['i32.const', c]], 'i32')
    return { node, maxAbs: 2 ** 31, faithful: c !== -1 }
  }
  return null
}

// Conservative VALUE-RANGE for a pure f64 expression tree: returns { lo, hi } bounding
// every value the node can take, or null when unknown. SOUND by construction — each rule
// over-approximates using the SAME f64 ops the runtime uses (f64 +/−/× are monotone in
// each argument, so combining endpoint-bounds with plain JS doubles yields bounds that
// contain the true value). A null/non-finite endpoint anywhere collapses to null, so a
// non-null result also PROVES the value is finite (never NaN, never ±∞). Used by toI32 to
// drop the +∞-guard `select` (and the i64 round-trip when the value fits i32) — the guard
// exists only to remap +∞→0, so a proof of finiteness retires it.
const fin = (lo, hi) => (Number.isFinite(lo) && Number.isFinite(hi) && lo <= hi) ? { lo, hi } : null

// Range of the i32 that feeds an `f64.convert_i32_*`, refined by a narrowing load width.
const convRange = (child, signed) => {
  if (Array.isArray(child)) {
    const o = child[0]
    // A counter read carries the hull its loop proves (ir/vars.js readVar).
    if (child.irange) return { lo: child.irange[0], hi: child.irange[1] }
    if (o === 'i32.load8_u') return { lo: 0, hi: 255 }
    if (o === 'i32.load8_s') return { lo: -128, hi: 127 }
    if (o === 'i32.load16_u') return { lo: 0, hi: 65535 }
    if (o === 'i32.load16_s') return { lo: -32768, hi: 32767 }
    if (o === 'i32.const' && typeof child[1] === 'number') return signed ? { lo: child[1] | 0, hi: child[1] | 0 } : { lo: child[1] >>> 0, hi: child[1] >>> 0 }
  }
  return signed ? { lo: I32_MIN, hi: I32_MAX } : { lo: 0, hi: 4294967295 }
}

// `get`, when supplied, resolves a `(local.get $V)` to $V's single defining value node
// (a `name → defExpr | null` map/function built from a one-def-per-local scan). This lets the
// range see through the temps that inlining introduces — e.g. `floor(mul(convert($px),0.03125))`
// stashed in `$xi` before truncation — so the i32-fit proof survives the indirection. SOUND
// without code motion: a single-textual-def local holds exactly the value its def computes, so
// the def's range bounds every value the local can take, even if the def's inputs vary across
// iterations. A self-referential (loop-carried) single def is caught by the `seen` cycle guard
// and yields null (unknown), which is conservative.
// Saturating integer conversions also accept NaN (as zero). In that mode,
// bounds describe only numeric outcomes; a NaN-only arm is an empty interval.
// Other consumers keep the default finite-value contract.
const NAN_RANGE = { lo: Infinity, hi: -Infinity }
// A constant that is NaN as a Number: NaN itself and the boxes ToNumber reads
// as NaN, undefined and a hole. Any other payload is a value of its own (a
// string's digits, true's 1), which no range bounds.
const NAN_CONSTS = new Set(['nan', UNDEF, `nan:${TOMB_NAN}`].map(s => s.toLowerCase()))
const nanConst = (v) => typeof v === 'number' ? Number.isNaN(v) : typeof v === 'string' && NAN_CONSTS.has(v.replace(/^[-+]/, '').toLowerCase())
/** The facts a comparison `X <op> k` (or `k <op> X`) establishes for the f64
 *  local X: `t` holds where the test is true, `f` where it is false. `X < k`
 *  bounds X above by k on the true side and below by k on the false side;
 *  strictness only shrinks a closed interval. The false side may also carry
 *  NaN, which every NaN-admitting consumer already maps. Null for any other
 *  condition. */
const compareFacts = c => {
  if (!Array.isArray(c)) return null
  const op = c[0]
  if (op !== 'f64.lt' && op !== 'f64.gt' && op !== 'f64.le' && op !== 'f64.ge') return null
  const name = x => Array.isArray(x) && (x[0] === 'local.get' || x[0] === 'local.tee') && typeof x[1] === 'string' ? x[1] : null
  const konst = x => Array.isArray(x) && x[0] === 'f64.const' && typeof x[1] === 'number' ? x[1] : null
  let x = name(c[1]), k = konst(c[2]), flipped = false
  if (x == null || k == null) { x = name(c[2]); k = konst(c[1]); flipped = true }
  if (x == null || k == null) return null
  const below = (op === 'f64.lt' || op === 'f64.le') !== flipped   // X ≤ k where the test holds
  const above = { name: x, lo: k, hi: Infinity }, under = { name: x, lo: -Infinity, hi: k }
  return below ? { name: x, t: under, f: above } : { name: x, t: above, f: under }
}

export const f64Range = (n, get, allowNaN = false) => {
  const seen = get ? new Set() : null
  // What a comparison establishes for a local inside the arm it guards: a chain
  // of { name, lo, hi, next } facts, one side possibly infinite, intersected on
  // read.
  const factsOf = (c, env) => {
    const f = compareFacts(c)
    return f ? [{ ...f.t, next: env }, { ...f.f, next: env }] : [env, env]
  }
  // A fact holds for the reads of an arm only while the arm leaves the local alone.
  const writes = (n, x) => Array.isArray(n) && ((n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === x || n.some(m => writes(m, x)))
  const arm = (a, env, refined) => r(a, refined !== env && writes(a, refined.name) ? env : refined)
  const r = (n, env = null) => {
    if (!Array.isArray(n)) return null
    // an element load the summary bounds (module/array.js numHullOf); one that may
    // be missing instead (`raw`) may be a NaN, as a query admitting one reads it
    if (n.numHull) return n.numHull.raw && !allowNaN ? null : fin(n.numHull.lo, n.numHull.hi)
    const op = n[0]
    if (op === 'local.tee' && n.length === 3) return r(n[2], env)
    // A value block (the emitter's checked element read: its index and bound
    // set, then the loaded element or the undefined box) answers as its last
    // expression does. Only a labeled block can be left by a branch with
    // another value. A fact about a local the statements write is stale there.
    if (op === 'block' && n.length >= 3 && Array.isArray(n[1]) && n[1][0] === 'result') {
      let e = env
      for (let i = 2; i < n.length - 1; i++) {
        for (let f = e; f; f = f.next) if (writes(n[i], f.name)) { e = null; break }
        if (!e) break
      }
      return r(n[n.length - 1], e)
    }
    if (op === 'local.get' && typeof n[1] === 'string') {
      let lo = -Infinity, hi = Infinity, fact = false
      for (let e = env; e; e = e.next) if (e.name === n[1]) { fact = true; if (e.lo > lo) lo = e.lo; if (e.hi < hi) hi = e.hi }
      // The flow interval the optimizer tagged at this read (optimize/int-range.js tagFlowRanges);
      // it admits NaN, so only a NaN-admitting query may use it.
      if (allowNaN && n.range) { fact = true; if (n.range.lo > lo) lo = n.range.lo; if (n.range.hi < hi) hi = n.range.hi }
      let rng = null
      if (get && !seen.has(n[1])) {                  // a loop-carried / cyclic def is unknown
        const def = typeof get === 'function' ? get(n[1]) : get.get(n[1])
        // The caller may supply a finite all-writes enclosure for a counted
        // recurrence, instead of a single defining expression.
        if (def && !Array.isArray(def)) rng = fin(Math.min(0, def.lo), Math.max(0, def.hi))
        else if (def) {
          seen.add(n[1]); const d = r(def); seen.delete(n[1])
          // A conditional or skipped definition leaves the Wasm local at zero.
          // Include it before composing arithmetic around the read, not only at
          // the final conversion (zero plus an offset need not convert to zero).
          rng = d && fin(Math.min(0, d.lo), Math.max(0, d.hi))
        }
      }
      if (!fact) return rng
      return fin(Math.max(lo, rng ? rng.lo : -Infinity), Math.min(hi, rng ? rng.hi : Infinity))
    }
    if (op === 'f64.const') {
      if (allowNaN && nanConst(n[1])) return NAN_RANGE
      return typeof n[1] === 'number' ? fin(n[1], n[1]) : null
    }
    if (op === 'f64.convert_i32_s') return convRange(n[1], true)
    if (op === 'f64.convert_i32_u') return convRange(n[1], false)
    if (op === 'f64.neg') { const a = r(n[1], env); return a && fin(-a.hi, -a.lo) }
    if (op === 'f64.abs') { const a = r(n[1], env); return a && fin(a.lo > 0 ? a.lo : a.hi < 0 ? -a.hi : 0, Math.max(-a.lo, a.hi)) }
    // The magnitude of the first operand under either sign (the remainder's
    // sign follows its dividend: `a - trunc(a / b) * b` under copysign).
    if (op === 'f64.copysign') { const a = r(n[1], env); return a && fin(-Math.max(-a.lo, a.hi), Math.max(-a.lo, a.hi)) }
    if (op === 'f64.sqrt') { const a = r(n[1], env); return a && a.lo >= 0 && fin(Math.sqrt(a.lo), Math.sqrt(a.hi)) }
    // Rounding ops preserve finiteness and are monotonic, so the range maps elementwise. This lets
    // `Math.floor(x)|0` over a bounded x (every grid/image/audio index: `px*scale`, perm[] lookups)
    // drop the +∞-guard + i64 round-trip in toI32 down to a single i32.trunc_sat_f64_s. `nearest`
    // (round-half-to-even) lands in {floor,ceil} so its bounds are floor(lo)..ceil(hi).
    if (op === 'f64.floor') { const a = r(n[1], env); return a && fin(Math.floor(a.lo), Math.floor(a.hi)) }
    if (op === 'f64.ceil')  { const a = r(n[1], env); return a && fin(Math.ceil(a.lo), Math.ceil(a.hi)) }
    if (op === 'f64.trunc') { const a = r(n[1], env); return a && fin(Math.trunc(a.lo), Math.trunc(a.hi)) }
    if (op === 'f64.nearest') { const a = r(n[1], env); return a && fin(Math.floor(a.lo), Math.ceil(a.hi)) }
    if (op === 'f64.add') { const a = r(n[1], env), b = r(n[2], env); return a && b && fin(a.lo + b.lo, a.hi + b.hi) }
    if (op === 'f64.sub') { const a = r(n[1], env), b = r(n[2], env); return a && b && fin(a.lo - b.hi, a.hi - b.lo) }
    if (op === 'f64.mul') {
      const a = r(n[1], env), b = r(n[2], env); if (!a || !b) return null
      const p = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi]
      return fin(Math.min(...p), Math.max(...p))
    }
    if (op === 'f64.div') {
      const c = Array.isArray(n[2]) && n[2][0] === 'f64.const' && typeof n[2][1] === 'number' ? n[2][1] : null
      if (c == null || c === 0) return null               // variable / zero divisor → may be ±∞
      const a = r(n[1], env); if (!a) return null
      const p = [a.lo / c, a.hi / c]
      return fin(Math.min(...p), Math.max(...p))
    }
    if (op === 'if' && n.length === 5 && n[1]?.[0] === 'result' && n[1][1] === 'f64' &&
        n[3]?.[0] === 'then' && n[3].length === 2 && n[4]?.[0] === 'else' && n[4].length === 2) {
      const [t, f] = factsOf(n[2], env)
      const a = arm(n[3][1], env, t), b = arm(n[4][1], env, f)
      return a && b && fin(Math.min(a.lo, b.lo), Math.max(a.hi, b.hi))
    }
    if (op === 'select' && n.length === 4) {
      const [t, f] = factsOf(n[3], env)
      const a = arm(n[1], env, t), b = arm(n[2], env, f)
      return a && b && fin(Math.min(a.lo, b.lo), Math.max(a.hi, b.hi))
    }
    // A block's value is its tail's (a checked read: the index staged, then
    // the element or the miss), read after the statements, which may write a
    // local an enclosing test bounded.
    if (op === 'block' && n[1]?.[0] === 'result' && n[1][1] === 'f64' && n.length > 2) {
      let e = env
      for (let f = env; f && e; f = f.next) for (let i = 2; i < n.length - 1; i++) if (writes(n[i], f.name)) { e = null; break }
      return r(n[n.length - 1], e)
    }
    if (op === 'f64.min') { const a = r(n[1], env), b = r(n[2], env); return a && b && fin(Math.min(a.lo, b.lo), Math.min(a.hi, b.hi)) }
    if (op === 'f64.max') { const a = r(n[1], env), b = r(n[2], env); return a && b && fin(Math.max(a.lo, b.lo), Math.max(a.hi, b.hi)) }
    return null
  }
  return r(n)
}

/** Operand captured by the exact ToInt32 fast path, before its two arms.
 *  Match the threshold and both consumers so an arbitrary branch cannot
 *  borrow the conversion's semantics. */
export const guardedInt32Operand = n => {
  if (!Array.isArray(n) || n[0] !== 'if' || n.length !== 5 ||
      (n[2]?.[0] !== 'f64.lt' && n[2]?.[0] !== 'f64.ge') || n[2][1]?.[0] !== 'f64.abs') return null
  const held = n[2][1][1]
  const read = held?.[0] === 'local.tee' && held.length === 3 ? ['local.get', held[1]] : isLeaf(held) ? held : null
  const fast = ['i32.wrap_i64', ['i64.trunc_sat_f64_s', read]], slow = ['call', '$__to_int32', read]
  const slowFirst = n[2][0] === 'f64.ge'
  return read && nodeEqual(n[1], ['result', 'i32']) &&
    nodeEqual(n[2][2], ['f64.const', 2 ** 63]) &&
    nodeEqual(n[3], ['then', slowFirst ? slow : fast]) &&
    nodeEqual(n[4], ['else', slowFirst ? fast : slow]) ? held : null
}

/** Operand of a ToInt32 conversion. An arbitrary select is not a conversion:
 *  its zero arm and infinity test must refer to the value actually converted. */
export const int32Operand = n => {
  if (!Array.isArray(n)) return null
  if (n[0] === 'select' && n.length === 4 && n[2]?.[0] === 'i32.const' && Number(n[2][1]) === 0) {
    const w = n[1], c = n[3], inf = c?.[2]
    if (w?.[0] !== 'i32.wrap_i64' || w[1]?.[0] !== 'i64.trunc_sat_f64_s' ||
        c?.[0] !== 'f64.ne' || inf?.[0] !== 'f64.const' ||
        (inf[1] !== Infinity && inf[1] !== 'inf' && inf[1] !== 'Infinity')) return null
    const e = w[1][1]
    const name = e?.[0] === 'local.tee' || e?.[0] === 'local.get' ? e[1] : null
    return name != null && c[1]?.[0] === 'local.get' && c[1][1] === name ? e : null
  }
  if (n[0] === 'i32.wrap_i64' && n[1]?.[0] === 'i64.trunc_sat_f64_s') return n[1][1]
  if (n[0] === 'call' && n[1] === '$__to_int32' && n.length === 3) return n[2]
  return null
}

/** The i32 a value already is, or the exact ToInt32 of what the ring or a range proves:
 *  an i32, a peeled convert, a checked integer element read (its miss arm 0), an
 *  exact-int tree, a bounded f64 tree; null where only the runtime knows. */
export const i32Narrowed = n => {
  if (n.ptrKind != null) return null
  if (n.type === 'i32') return n
  // Peephole: i32.wrap_i64(i64.trunc_sat_f64_s(f64.convert_i32_*(x))) === x for all i32
  // inputs (both signed and unsigned variants round-trip identically). The argument of
  // f64.convert_i32_* is i32 by WASM validation, so peel unconditionally and re-tag.
  if (Array.isArray(n) && (n[0] === 'f64.convert_i32_s' || n[0] === 'f64.convert_i32_u')) {
    const inner = n[1]
    return Array.isArray(inner) ? typed(inner, 'i32') : inner
  }
  // A checked read of an integer element (module/typedarray.js, tagged
  // checkedNumRead): its hit arm converts an integer load, its miss arm is
  // undefined, which ToInt32 takes to 0. The read stays in the i32 ring: the
  // load itself on a hit, zero on a miss (`u8[i] << 8 | u8[i + 1]`, `parent[p] | 0`).
  if (n.checkedNumRead && Array.isArray(n)) {
    const checked = i32CheckedRead(n)
    if (checked) return checked
  }
  // an element load the summary bounds, inside the length (module/array.js numHullOf)
  if (n.numHull) {
    const word = hullWord(n, false)
    if (word) return word
  }
  // a checked read of one, its miss undefined, which ToInt32 takes to 0
  const hulled = hulledRead(n)
  if (hulled) return hulled
  if (Array.isArray(n) && n[0] === 'f64.const' && typeof n[1] === 'number') {
    const v = n[1]
    return typed(['i32.const', int32(v)], 'i32')
  }
  // General int-arithmetic narrowing: an exact-int f64 tree of {+,−,×,neg,/C}
  // computes in i32 (mod-2^32 ring) — no trunc/guard at all.
  const nw = narrowI32(n, true, tempI32)
  if (nw) return nw.node
  // Value-range narrowing: a NON-integer f64 tree (e.g. `10 + 200·(u8[i]/255)`) the ring
  // path rejects, but whose numeric values are bounded — so the +∞ guard is dead.
  // Finite and within (−2^63, 2^63): i64.trunc_sat does not saturate, so its wrap IS
  // ToInt32 (mod 2^32; NaN converts to zero). The i64 form is also the fast one — V8's
  // arm64 lowering of `i32.trunc_sat_f64_s` adds a float round-trip and range checks
  // (a 5e7-iteration micro: i64 wrap 294 ns, guarded 343, bare i32 trunc_sat 446).
  // Beyond ±2^63 we fall through to the guarded path (which already saturates there —
  // the documented boundary). Pervasive in pixel/colour packing: `(base + scale·v)|0`.
  const rng = f64Range(n, null, true)
  if (rng && rng.lo >= -9223372036854775808 && rng.hi < 9223372036854775808)
    return typed(['i32.wrap_i64', ['i64.trunc_sat_f64_s', n]], 'i32')
  return null
}

// The address clamp of a select-form checked read (module/typedarray.js):
// `select(i, 0, valid)` keeps a load that always runs inside its array. In an
// arm the guard `valid` selects, the clamp is the index. Returns a copy, the
// path to the clamp alone: the select form may still be the one that is kept.
const unclamp = (n, valid) => {
  if (!Array.isArray(n)) return n
  if (n[0] === 'select' && n.length === 4 && n[3]?.[0] === 'local.get' && n[3][1] === valid &&
      n[2]?.[0] === 'i32.const' && n[2][1] === 0) return n[1]
  let out = n
  for (let i = 1; i < n.length; i++) {
    const c = unclamp(n[i], valid)
    if (c === n[i]) continue
    if (out === n) out = Object.assign(n.slice(), n)
    out[i] = c
  }
  return out
}

// Shared by integer conversion and comparison. Only callers holding the
// checkedNumRead proof may replace the missing arm with its numeric answer.
// (`missIs`: where no checkedNumRead proof stands, the miss arm the caller's answer is for)
const mapCheckedRead = (n, hitOf, miss, branchOnly = false, missIs = null) => {
  if (!Array.isArray(n)) return null
  if (n[0] === 'block' && n[1]?.[0] === 'result' && n[1][1] === 'f64') {
    const tail = mapCheckedRead(n[n.length - 1], hitOf, miss, branchOnly, missIs)
    return tail && typed(['block', ['result', 'i32'], ...n.slice(2, -1), tail], 'i32')
  }
  const branch = n[0] === 'if' && n.length === 5 && n[3]?.[0] === 'then' && n[3].length === 2 && n[4]?.[0] === 'else' && n[4].length === 2
  if (!branch && !(n[0] === 'select' && n.length === 4)) return null
  if (missIs && !missIs(branch ? n[4][1] : n[2])) return null
  // a select turned into a branch runs its hit under the guard
  const guarded = !branch && branchOnly && n[3]?.[0] === 'local.get' ? unclamp(n[1], n[3][1]) : null
  const hit = hitOf(branch ? n[3][1] : guarded ?? n[1])
  if (!hit) return null
  const cond = branch ? n[2] : n[3], absent = ['i32.const', miss]
  return typed(branch || branchOnly
    ? ['if', ['result', 'i32'], cond, ['then', hit], ['else', absent]]
    : ['select', hit, absent, cond], 'i32')
}
const i32CheckedRead = (n, signedOnly = false) => mapCheckedRead(n, v =>
  v[0] === 'f64.convert_i32_s' || v[0] === 'f64.convert_i32_u' && (!signedOnly || topBitClear(v[1]))
    ? typed(v[1], 'i32') : hullWord(v, signedOnly), 0)
// ToInt32 of a number read off memory whose truncation is proven a word: where the
// integer registers run (optimize/int-narrow.js narrowInts: levels 2, 3 and size)
// the 32-bit truncation, the form the lane lifts read (vectorize/lane-tables.js),
// which that pass then gives the level's own form (wordTruncation) by the proof left
// on the node, `wordOf` or the operand's `numHull`; elsewhere the level's form now,
// the low word of the 64-bit truncation. Neither saturates there, a NaN reads 0 in
// both, and on x64 V8 the 32-bit one is the dearest of the forms where its number
// outlives it (bench/lowering.mjs).
const memoryWord = x => typed(ctx.transform.optimize?.intNarrow ? ['i32.trunc_sat_f64_s', x] : int32Bits(x), 'i32')

/** The word of a number read off memory that is one exactly (module/array.js: an
 *  element of a dense array of words, an integer of one signed word, never -0). A
 *  float consumer reads the number itself (asF64, `wordOf`). */
export const exactWord = x => Object.assign(memoryWord(x), { wordOf: x })

// A load the summary bounds (module/array.js numHullOf), finite: ToInt32 of a
// number whose truncation is a word is that truncation; of any other below
// 2^63, the low word of its i64 truncation. A signed word's value is an integer's.
// A Number of the hull or, where `raw`, the load as stored, which may be a missing
// value (a hole's, undefined's or null's box, a NaN): each form takes the NaN to 0.
const hullWord = (v, signedOnly) => {
  const h = v.numHull
  if (!h || signedOnly && !(h.int && h.lo >= I32_MIN && h.hi <= I32_MAX && !h.raw)) return null
  const x = h.raw ?? v, cell = wordRead(x)
  if (cell) return h.lo >= I32_MIN && h.hi <= I32_MAX && h.int ? wordInt(cell, !!h.raw) : null
  if (h.lo > -0x80000001 && h.hi < 0x80000000) return memoryWord(x)
  return h.lo > -(2 ** 63) && h.hi < 2 ** 63 ? typed(int32Bits(x), 'i32') : null
}

// ToInt32 of a bounds-checked element read whose hit arm the summary bounds
// (module/array.js numHullOf) and whose miss arm is undefined: the hit arm's
// truncation, the miss 0, undefined's or a NaN's. (A read whose miss throws keeps its throw.)
const undefinedConst = m => Array.isArray(m) && m[0] === 'f64.const' && m[1] === `nan:${atomNanHex(ATOM.UNDEF)}`
const hulledRead = n => mapCheckedRead(n, v => v.numHull ? hullWord(v, false) : null, 0, true, m => undefinedConst(m) || Array.isArray(m) && m[0] === 'f64.const' && m[1] === 'nan')

/** A signed word's value: an i32, an integer element's read with its
 *  convert peeled, a checked read of one (its miss the 0 ToInt32 takes
 *  undefined to). Null for a number the ring would have to truncate. */
export const i32Word = n => {
  if (n.ptrKind != null) return null
  if (n.type === 'i32') return n.unsigned && !topBitClear(n) ? null : n
  if (Array.isArray(n) && (n[0] === 'f64.convert_i32_s' || n[0] === 'f64.convert_i32_u' && topBitClear(n[1])))
    return Array.isArray(n[1]) ? typed(n[1], 'i32') : n[1]
  return n.checkedNumRead && Array.isArray(n) ? i32CheckedRead(n, true) : null
}

/** ToInt32 of a quotient of two signed words (`~~(i / w)`, `(a / b) | 0`): the
 *  integer division, exact (a dividend below 2^53 keeps the quotient's
 *  rounding off the next integer), a zero divisor taking it to 0 (±Infinity
 *  and NaN convert to 0) and -1 to the negation (INT_MIN / -1 is 2^31, whose
 *  word is INT_MIN). The divisor's and dividend's hulls (`divisorRange`,
 *  `dividendRange`, the `/` emitter's) drop the tests they rule out. */
const wordQuotient = n => {
  if (!Array.isArray(n) || n[0] !== 'f64.div' || n.length !== 3) return null
  const o = ctx.transform.optimize
  if (!o || o.intDivLower === false) return null
  const word = v => Array.isArray(v) && v[0] === 'f64.convert_i32_s' && !v[1]?.unsigned ? (Array.isArray(v[1]) ? typed(v[1], 'i32') : v[1]) : null
  const a = word(n[1]), b = word(n[2])
  if (a == null || b == null) return null
  const dr = n.divisorRange, ar = n.dividendRange
  const zero = !(dr && (dr[0] > 0 || dr[1] < 0))
  const minusOne = !(dr && (dr[0] > -1 || dr[1] < -1)) && !(ar && ar[0] > I32_MIN)
  if (!zero && !minusOne) return typed(['i32.div_s', a, b], 'i32')
  const ta = `$${tempI32('qa')}`, tb = `$${tempI32('qb')}`
  let div = ['i32.div_s', ['local.get', ta], ['local.get', tb]]
  if (minusOne) div = ['if', ['result', 'i32'], ['i32.eq', ['local.get', tb], ['i32.const', -1]], ['then', ['i32.sub', ['i32.const', 0], ['local.get', ta]]], ['else', div]]
  if (zero) div = ['if', ['result', 'i32'], ['i32.eqz', ['local.get', tb]], ['then', ['i32.const', 0]], ['else', div]]
  return typed(['block', ['result', 'i32'], ['local.set', ta, a], ['local.set', tb, b], div], 'i32')
}

// The number a word is taken of: a host function's comes as its bits (i64), and any NaN is 0.
const converted = (n) => uncanonIR(n.type === 'i64' ? asF64(n) : n)

/** Coerce node to i32 with wrapping (JS `|0` semantics: values > 2^31 wrap to negative).
 *  Per ECMAScript ToInt32, NaN and ±∞ map to 0. `i64.trunc_sat_f64_s` handles NaN
 *  and -∞ correctly, but +∞ saturates to i64_max which wraps to -1 — guard +∞ via
 *  branchless `select`. For non-leaf inputs `n` is stashed in a temp f64 local so it's
 *  evaluated exactly once (avoid side-effect re-execution and bytecode duplication). */
export const toI32 = n => {
  n = converted(n)
  const narrowed = i32Narrowed(n)
  if (narrowed) return narrowed
  const quotient = wordQuotient(n)
  if (quotient) return quotient
  // Leaf nodes are cheap to duplicate; for everything else, evaluate once via local.tee.
  // `i32.wrap_i64(i64.trunc_sat_f64_s x)` is exact ToInt32 for |x| < 2^63 (the
  // overwhelming common range), maps NaN/−∞→0, and +∞ is guarded to 0 by the
  // select. For |x| ≥ 2^63 it saturates rather than wrapping mod 2^32 — a
  // deliberately-allowed asm.js-style boundary (no per-`|0` helper/guard cost).
  const wrap = x => typed(['i32.wrap_i64', ['i64.trunc_sat_f64_s', x]], 'i32')
  if (isLeaf(n)) {
    return typed(['select', wrap(n), ['i32.const', 0], ['f64.ne', n, ['f64.const', Infinity]]], 'i32')
  }
  const t = temp('inf')
  return typed(['select',
    wrap(['local.tee', `$${t}`, n]),
    ['i32.const', 0],
    ['f64.ne', ['local.get', `$${t}`], ['f64.const', Infinity]]
  ], 'i32')
}

/** Exact ES ToInt32 for element stores (SetValueInBuffer / SetViewValue) and
 *  Atomics values: the value mod 2^32 for EVERY finite f64, NaN/±∞ → 0. toI32's
 *  `|0` dialect saturates at |x| ≥ 2^63 (the documented boundary); a typed store
 *  has no such exception, so the unknown tail calls the __to_int32 kernel
 *  (module/core.js), which recovers the low word from the significand beyond
 *  the i64 range. Same compile-time lowerings; the call evaluates `n` once. */
export const toInt32 = n => {
  n = converted(n)
  const narrowed = i32Narrowed(n)
  if (narrowed) return narrowed
  inc('__to_int32')
  // The kernel's own first test, inline where bytes buy speed (inlineToNum: the
  // per-site fast path of a conversion): a value under 2^63 in magnitude is the
  // low word of its saturating i64 truncation; the call takes the rest (NaN, the
  // infinities, a magnitude whose low word lies beyond the i64 in the
  // significand). A pixel store of a sum only the runtime bounds
  // (`ink[p] = v > 255 ? 255 : v`) then converts without a call.
  if (ctx.transform.optFlags & OPTF.inlineToNum) {
    const t = isLeaf(n) ? null : temp('tint')
    const get = () => t ? ['local.get', `$${t}`] : n
    return typed(['if', ['result', 'i32'],
      ['f64.lt', ['f64.abs', t ? ['local.tee', `$${t}`, n] : n], ['f64.const', 9223372036854775808]],
      ['then', ['i32.wrap_i64', ['i64.trunc_sat_f64_s', get()]]],
      ['else', ['call', '$__to_int32', get()]]], 'i32')
  }
  return typed(['call', '$__to_int32', n], 'i32')
}

/** Extract i64 from BigInt-as-f64. */
export const asI64 = n => {
  const f = asF64(n)
  // Cancel reinterpret round-trip: i64.reinterpret_f64(f64.reinterpret_i64(Y)) === Y.
  if (Array.isArray(f) && f[0] === 'f64.reinterpret_i64' && Array.isArray(f[1])) return typed(f[1], 'i64')
  return typed(['i64.reinterpret_f64', f], 'i64')
}

/** Wrap i64 result back to BigInt-as-f64. */
export const fromI64 = n => {
  // Cancel reinterpret round-trip: f64.reinterpret_i64(i64.reinterpret_f64(X)) === X.
  if (Array.isArray(n) && n[0] === 'i64.reinterpret_f64' && Array.isArray(n[1])) return typed(n[1], 'f64')
  return typed(['f64.reinterpret_i64', n], 'f64')
}

// JS `%` on the f64 path. Delegates to the exact `__rem` (binary fmod) stdlib —
// the textbook `a - b*trunc(a/b)` is inexact for large a/b and wrong on the
// ±Inf / 0 / NaN edges. The i32.rem_s fast path in emit.js handles the common
// integer-with-nonzero-literal-divisor case; everything else lands here.
export const f64rem = (a, b) => (inc('__rem'), typed(['call', '$__rem', a, b], 'f64'))
