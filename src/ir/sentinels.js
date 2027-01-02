/**
 * The f64 NaN-boxed sentinel/boolean value model: reserved-atom construction
 * (null/undefined/false/true), sentinel-bit matching (isNullish/isUndef/
 * isNull/isBoolAtom), boxed-boolean carriers (boolBoxIR/carrierF64/
 * unboxBoolIR), the nullish-receiver TypeError constructor, and truthiness
 * testing (truthyIR). Merged in one family, not split into a separate
 * 'truthy.js': boolBoxIR calls truthyIR, and truthyIR calls isNullish -- a
 * genuine two-way dependency in the ORIGINAL code between sentinel
 * construction and truthiness testing, not a splitting artifact. See
 * .work/archive/ir-split.md.
 *
 * @module ir/sentinels
 */

import print from 'watr/print'
import { ERROR_CODE_HI, ERR_INFO, errorClass } from '../../err-codes.js'
import { ctx, err, inc, PTR, LAYOUT } from '../ctx.js'
import { VAL, lookupValType } from '../reps.js'
import { boolTagged, valTypeOf, payloadFree as sourcePayloadFree } from '../kind.js'
import { K, NUMBER, NULL_BITS, bitOf, hasTag, tagsOf } from '../summary/kind.js'
import { atomNanHex, nanPrefixHex, nanPrefixMaskHex, i64Hex } from '../../layout.js'
import { typed } from './tag.js'
import { isNumericIR } from './classify.js'
import { temp, tempI64 } from './locals.js'
import { asF64, asI64 } from './numeric.js'

/** Reserved atoms (PTR.ATOM tag, offset=0).
 *    aux=1 → null      (NULL_NAN)
 *    aux=2 → undefined (UNDEF_NAN)
 *    aux=4 → false     (FALSE_NAN)
 *    aux=5 → true      (TRUE_NAN)
 *  See module/symbol.js for the broader reserved-atom-id scheme.
 *  Distinct from 0, NaN, and all pointers. Triggers default params.
 *  At the JS boundary, null and undefined preserve their identity for interop. */
export const NULL_NAN = atomNanHex(1)

export const UNDEF_NAN = atomNanHex(2)

/** Absent boxed-array cell and zombie-entry key sentinel (a dictionary's
 *  entry the reset's slot heal took, before the reset saved a table whole):
 *  occupancy checks and enumeration skip it. Unforgeable: ATOM tag with a saturated aux+offset no
 *  boxing path ever produces (real atom ids are tiny). Every equality family is
 *  deref-free on it: i64.eq mismatches, __str_eq's SSO guard rejects its aux bits,
 *  __same_value_zero's atom arm is bit-equality. */
export { TOMB_NAN } from '../../layout.js'

/** Boxed-boolean carrier. `false`/`true` are reserved atoms — materialized only
 *  where boolean identity is observed (typeof/String/JSON/host boundary); in
 *  branch/arithmetic position booleans stay raw i32/f64 0/1. The atomId encodes
 *  the truth value in its low bit (4=false, 5=true), so `aux & 1` recovers 0/1
 *  and a select of the two atoms boxes it — see boolBoxIR / unboxBoolIR. */

export const FALSE_NAN = atomNanHex(4)

export const TRUE_NAN = atomNanHex(5)

/** WAT-template-ready sentinel expressions for use in stdlib template strings.
 *  `f64.const nan:0xHEX` is 3 bytes shorter than `f64.reinterpret_i64 (i64.const ...)`. */
export const NULL_WAT = `(f64.const nan:${NULL_NAN})`

export const UNDEF_WAT = `(f64.const nan:${UNDEF_NAN})`

const NULL_IR = ['f64.const', `nan:${NULL_NAN}`]

const UNDEF_IR = ['f64.const', `nan:${UNDEF_NAN}`]

export const FALSE_IR = ['f64.const', `nan:${FALSE_NAN}`]

export const TRUE_IR = ['f64.const', `nan:${TRUE_NAN}`]

// .slice() before typed(): NULL_IR is a shared module-level template (like its
// UNDEF_IR/FALSE_IR/TRUE_IR siblings below, which already copy) — typed() tags
// `.type` onto the node it's given, so calling it on the shared array directly
// mutates ONE instance repeatedly. Natively harmless (same idempotent value each
// time, plain GC heap). In the self-hosted kernel `.type=` is a dynamic-key write
// that lazily allocates a per-object props sidecar the FIRST time it's called —
// which happens well after module-init (`__start`), so that sidecar lives ABOVE
// `__heap_reset` in the bump arena and dangles after `_clear` rewinds it: the
// NEXT `nullExpr()` call (next compile) reads NULL_IR's now-stale header propsPtr
// and corrupts memory. A missing `.slice()` this whole time — surfaced only by
// warm-instance reuse actually re-invoking it post-`_clear`.
export const nullExpr = () => typed(NULL_IR.slice(), 'f64')

export const undefExpr = () => typed(UNDEF_IR.slice(), 'f64')

const TAG_AUX_MASK = i64Hex((BigInt(LAYOUT.TAG_MASK) << BigInt(LAYOUT.TAG_SHIFT)) |
  (BigInt(LAYOUT.AUX_MASK) << BigInt(LAYOUT.AUX_SHIFT)))

/** A numeric NaN in the generic value carrier. `get` is a stable f64 read.
 *  Exclude finite values/infinities first, then admit non-box NaNs and the
 *  reserved ATOM/aux=0 numeric domain (with any low payload). Actual positive
 *  quiet pointer-tag collisions need a Number-domain proof at their producer. */
export function numberNanIR(get) {
  const bits = ['i64.reinterpret_f64', get]
  return ['i32.and', ['f64.ne', get, get], ['i32.or',
    ['i64.ne', ['i64.and', bits, ['i64.const', nanPrefixMaskHex()]], ['i64.const', nanPrefixHex()]],
    ['i64.eqz', ['i64.and', bits, ['i64.const', TAG_AUX_MASK]]]]]
}

/** A Number in the generic value carrier: a value equal to itself, or the NaN
 *  that is a number. Self-equality alone sends the number NaN with the boxes. */
export const isNumberIR = (get) => ['i32.or', ['f64.eq', get, get], numberNanIR(get)]

/** Whether an f64 expression carries no NaN payload: a canonicalized value,
 *  an integer conversion, a constant, or a choice (if, select, block) of such. */
const payloadFree = (v) => Array.isArray(v) && (v.numberCanonical ||
  v[0] === 'f64.const' && (typeof v[1] === 'number' || v[1] === 'nan') ||
  /^f64\.convert_i(?:32|64)_[su]$/.test(v[0]) ||
  v[0] === 'select' && v.length === 4 && payloadFree(v[1]) && payloadFree(v[2]) ||
  v[0] === 'block' && payloadFree(v[v.length - 1]) ||
  v[0] === 'if' && v.length === 5 && v[3]?.[0] === 'then' && v[4]?.[0] === 'else' &&
    payloadFree(v[3][v[3].length - 1]) && payloadFree(v[4][v[4].length - 1]))

/** A Number entering a generic value slot cannot retain pointer-looking NaN
 *  bits. Uniform numeric computation and typed storage do not use this edge.
 *
 *  The invariant this keeps: an f64 whose static kind is exactly Number may hold
 *  a NaN of any bits (raw storage holds them: a float typed array's element, a
 *  numeric array's, a data view's); an f64 of any other kind is a box or a
 *  Number with the one NaN. So a Number is normalized where it joins another
 *  kind: a generic slot it enters (numberCarrierIR, at the store), a read of
 *  raw storage that may miss (module/typedarray.js, module/array.js), whose hit
 *  is the Number beside the miss's undefined, and a typed element handed on to a
 *  callback, a comparator or a pair (module/typedarray.js staticElemArg,
 *  __typed_get_idx; a speed build's inline read, optimize/typed-decode.js).
 *  ToNumber of a read that may miss is
 *  exactly a Number again and takes the step back (numberOfCanonIR, ir/coerce.js
 *  toNumF64); a step whose value only arithmetic, comparisons or truncations
 *  read is dropped by optimize/nan-canon.js. */
export function canonicalNumberIR(value) {
  if (value.type === 'i32' || value.type === 'v128' || payloadFree(value)) return value
  const name = temp('cn'), get = ['local.get', `$${name}`]
  const out = typed(['block', ['result', 'f64'], ['local.set', `$${name}`, asF64(value)],
    ['select', ['f64.const', 'nan'], get, ['f64.ne', get, get]]], 'f64')
  out.numberCanonical = true
  return out
}

/** The value a canonicalNumberIR step normalizes, or null for any other IR. */
export const numberOfCanonIR = (v) => Array.isArray(v) && v.numberCanonical && v[0] === 'block' && v.length === 4 &&
  v[2]?.[0] === 'local.set' && v[3]?.[0] === 'select' && v[3][3]?.[0] === 'f64.ne' ? v[2][2] : null

/** Preserve a checked read's undefined arm while normalizing its Number arm. */
export function numberCarrierIR(node, value) {
  // a word or a lane vector holds no NaN box
  if (value.type === 'i32' || value.type === 'v128' || value.numberArmsCanonical) return value
  if (value.checkedNumRead) {
    const missing = n => n?.[0] === 'f64.const' && n[1] === `nan:${UNDEF_NAN}`
    const hit = n => {
      if (missing(n)) return n
      if (n[0] === 'block') {
        const tail = hit(n[n.length - 1])
        return tail && [...n.slice(0, -1), tail]
      }
      if (n[0] === 'if' && n.length === 5 && n[3]?.[0] === 'then' && n[3].length === 2 &&
          n[4]?.[0] === 'else' && n[4].length === 2 && missing(n[4][1]))
        return [...n.slice(0, 3), ['then', canonicalNumberIR(typed(n[3][1], 'f64'))], n[4]]
      if (n[0] === 'select' && n.length === 4 && missing(n[2]))
        return ['select', canonicalNumberIR(typed(n[1], 'f64')), n[2], n[3]]
      return null
    }
    const normalized = hit(value)
    if (!normalized) return value
    const result = typed(normalized, 'f64')
    result.checkedNumRead = true
    result.numberArmsCanonical = true
    if (value.indexValid) result.indexValid = value.indexValid
    return result
  }
  // (a value its source proves free of a payload enters as it is: kind/payload.js)
  if ((value.presentNumRead || isNumericIR(value) || ctx.summary?.at(ctx.func.current).kindOfExpr(node) === NUMBER) && !sourcePayloadFree(node))
    return canonicalNumberIR(value)
  // A choice one of whose values is a checked read (`c ? a[i] : 0`): each
  // checked read normalized where it lies, the other values as they are.
  return checkedArms(value) ?? value
}

// The value IR with the checked reads among its results (an if's arms, a
// select's operands, a block's tail) normalized, or null where it has none.
function checkedArms(n) {
  if (!Array.isArray(n)) return null
  if (n.checkedNumRead) { const v = numberCarrierIR(null, n); return v.numberArmsCanonical ? v : null }
  const keep = (out) => { const r = typed(out, n.type ?? 'f64'); for (const k of ['ptrKind', 'ptrAux', 'valKind']) if (n[k] !== undefined) r[k] = n[k]; return r }
  if (n[0] === 'block' && n.length > 1) { const t = checkedArms(n[n.length - 1]); return t && keep([...n.slice(0, -1), t]) }
  if (n[0] === 'select' && n.length === 4) {
    const a = checkedArms(n[1]), b = checkedArms(n[2])
    return a || b ? keep(['select', a ?? n[1], b ?? n[2], n[3]]) : null
  }
  if (n[0] === 'if' && n.length === 5 && n[3]?.[0] === 'then' && n[4]?.[0] === 'else' && n[3].length > 1 && n[4].length > 1) {
    const a = checkedArms(n[3][n[3].length - 1]), b = checkedArms(n[4][n[4].length - 1])
    return a || b ? keep([...n.slice(0, 3), a ? [...n[3].slice(0, -1), a] : n[3], b ? [...n[4].slice(0, -1), b] : n[4]]) : null
  }
  return null
}

/** Whether `ir` is read out of memory, on every path. */
const loaded = (ir) => {
  if (!Array.isArray(ir)) return false
  const op = ir[0], last = ir[ir.length - 1]
  if (op === 'f64.load') return true
  if (op === 'f64.reinterpret_i64') return Array.isArray(ir[1]) && ir[1][0] === 'i64.load'
  if (op === 'f64.const') return typeof ir[1] === 'string' && ir[1].startsWith('nan:')
  if (op === 'local.tee' || op === 'block' || op === 'then' || op === 'else') return loaded(last)
  return op === 'if' && last[0] === 'else' && loaded(last) && loaded(ir[ir.length - 2])
}
/** Whether a Boolean read by `node` (emitted as `ir`) is its atom: a field's or an element's is, which a reader that
 *  knows no kind tells from a number, and so is that of a name a field's reads share (analyze-for-emit.js). An
 *  expression's may be the raw 0 or 1, as any other name's, in a local or in a cell. */
export const boolAtom = (node, ir) => typeof node === 'string' ? ir[0] === 'local.get' && ir.type === 'f64' && ctx.func.fieldCaches?.has(node) === true
  : Array.isArray(node) && (node[0] === '.' || node[0] === '[]') && loaded(ir)
/** The truth of a value that is a Boolean, or missing, read by `get`: `atom`, its atom alone (boolAtom). */
export const boolTruthIR = (get, atom = false) => {
  const isTrue = ['i64.eq', ['i64.reinterpret_f64', get()], ['i64.const', TRUE_NAN]]
  return typed(atom ? isTrue : ['i32.or', ['i32.and', ['f64.eq', get(), get()], ['f64.ne', get(), ['f64.const', 0]]], isTrue], 'i32')
}

/** The 0 or 1 of a Boolean in either carrier, its atom or the raw Number (a cell's). */
const boolWordIR = (e) => {
  const i = truthyIR(e)
  if (!Array.isArray(i) || i[0] !== 'call' || i[1] !== '$__is_truthy') return i
  // (a value of another kind would be asked by the runtime: this one is a Boolean)
  const t = temp('bool')
  return typed(['block', ['result', 'i32'], ['local.set', `$${t}`, asF64(e)], boolTruthIR(() => typed(['local.get', `$${t}`], 'f64'))], 'i32')
}

/** Materialize the boxed-boolean carrier from a 0/1-valued expression: a select
 *  of the two atom literals, or the literal itself when the input folds to a
 *  constant. Used only at observation/escape sites — never in branch or
 *  arithmetic position. */
export function boolBoxIR(e) {
  const i = boolWordIR(e)
  if (Array.isArray(i) && i[0] === 'i32.const') return typed((i[1] ? TRUE_IR : FALSE_IR).slice(), 'f64')
  // A select of the two atoms: no pointer arithmetic, no helper frame
  // (`__mkptr` with a computed aux); truthyIR reads the condition back.
  return typed(['select', TRUE_IR.slice(), FALSE_IR.slice(), i], 'f64')
}

/** The i32 condition a boolBoxIR select carries, else null. */
const boolSelectCond = (e) => Array.isArray(e) && e[0] === 'select' && e.length === 4 &&
  Array.isArray(e[1]) && e[1][0] === 'f64.const' && e[1][1] === TRUE_IR[1] &&
  Array.isArray(e[2]) && e[2][0] === 'f64.const' && e[2][1] === FALSE_IR[1] ? e[3] : null

/** Canonical carrier for BOOL|nullish. Evaluate once, preserve null/undefined
 *  and an existing boolean atom, and box only a raw present boolean. Unlike BigInt, raw 0/1 cannot collide with
 *  a nullish sentinel, so this normalization is safe after emission. */
export function nullableBoolBoxIR(e) {
  const t = temp('nbool')
  const get = () => typed(['local.get', `$${t}`], 'f64')
  return typed(['block', ['result', 'f64'],
    ['local.set', `$${t}`, asF64(e)],
    ['if', ['result', 'f64'], ['i32.or', isNullish(get()), isBoolAtom(get())],
      ['then', get()], ['else', boolBoxIR(get())]]], 'f64')
}

/** The truth value `node` holds, emitted as `e`, as a reader that tells it from a number takes it: its atom, and null or
 *  undefined where it may be missing (`h(flags[i])`, past the end of `flags`). A binding every read of which converts
 *  holds its Number, NaN for undefined (emit/dispatch.js boolCarrier), and is handed on as that. */
export const boolIdentityIR = (node, e) => {
  if (boolAtom(node, e)) return e
  const view = ctx.summary?.at(ctx.func.current)
  if (e.type === 'i32' || view?.mayBeNullishExpr(node) !== true) return boolBoxIR(e)
  return typeof node === 'string' && view.numericDemand(node) && !boolTagged(node) ? e : nullableBoolBoxIR(e)
}

/** `JZ_BIGINT_STRICT=1` refuses a program where a BigInt would travel in a box (ir/bigint.js): read as a compile runs,
 *  for a session that looks for the places left to prove. */
export const bigintStrict = () => typeof process !== 'undefined' && process.env?.JZ_BIGINT_STRICT === '1'
/** Its refusal: `kind` names the edge and `who` its binding or expression. */
export function bigintEraseErr(kind, who) {
  err(`BigInt value at this ${kind} can't be proven a single, uniform kind (${who}) — give it one statically-provable BigInt path for its whole lifetime (arithmetic/comparison between two BigInt operands, a BigInt64Array/BigUint64Array element, or BigInt()/Number() conversion of a provably-typed source) instead of letting it cross through a dynamically-kinded slot.`)
}

/** Value-preserving f64 carrier for a value entering an untyped slot — container
 *  stores, collection keys/values, dyn-prop writes, generic call args. A boolean
 *  keeps its identity as the TRUE/FALSE atom box (typeof/String/strict-eq survive
 *  the round-trip); a proven Number canonicalizes its NaN before entering this
 *  slot. Other values retain their carrier. Never use in branch
 *  or arithmetic position — truthyIR/toNumF64 own those (raw 0/1 there by design).
 *  Callers emit(node) ONCE and pass both (emitting per-arm inside a ternary wrapped
 *  by different coercions is the self-host-fragile shape — see emit.js 'return'). */
export function carrierF64(node, emitted, kind = 'collection') {
  if (valTypeOf(node) === VAL.BOOL) return boolIdentityIR(node, emitted)
  // A BigInt takes its box at the caller's edge (bridge.js storedValue). The strict mode is a diagnostic of one
  // that goes into a slot of any kind; it chooses no form.
  if (bigintStrict() && valTypeOf(node) === VAL.BIGINT &&
      !(Array.isArray(node) && node[0] === '?:'))
    bigintEraseErr(kind, typeof node === 'string' ? node : 'this expression')
  return asF64(numberCarrierIR(node, emitted))
}

/** BOOL-preserving carrier for statically narrow slots (a BigInt has taken its slot's form before: bridge.js). */
export function carrierF64Narrow(node, emitted, kind = 'collection') {
  if (valTypeOf(node) === VAL.BOOL) return boolIdentityIR(node, emitted)
  return asF64(emitted)
}

/** The 0 or 1 of the Boolean `node` holds, emitted as the f64 `e`: an atom's lowest aux bit; a cell's, or a choice's of
 *  the two, by its truth. */
export const unboxBoolIR = (node, e) => boolAtom(node, e)
  ? typed(['i32.and', ['i32.wrap_i64', ['i64.shr_u', ['i64.reinterpret_f64', e], ['i64.const', String(LAYOUT.AUX_SHIFT)]]], ['i32.const', 1]], 'i32')
  : boolWordIR(e)

// f64 ops whose result is always a plain NUMBER (never a NaN-boxed carrier) and can
// be NaN — their truthiness must test NaN by value, not by bit pattern (see truthyIR).
const NUM_F64_TRUTHY_OPS = new Set([
  'f64.add', 'f64.sub', 'f64.mul', 'f64.div', 'f64.neg', 'f64.abs', 'f64.sqrt',
  'f64.min', 'f64.max', 'f64.ceil', 'f64.floor', 'f64.trunc', 'f64.nearest', 'f64.copysign',
])

const numericTruthy = e => {
  const t = temp('tb')
  const g = () => typed(['local.get', `$${t}`], 'f64')
  return typed(['block', ['result', 'i32'],
    ['local.set', `$${t}`, e],
    ['i32.and', ['f64.ne', g(), ['f64.const', 0]], ['f64.eq', g(), g()]]], 'i32')
}

// i32 ops whose result is already a 0/1 boolean (comparisons + eqz) — safe to use
// directly as a truthiness without a redundant `!= 0`.
// Ops whose result is already a canonical i32 boolean (0 or 1) — a condition built
// from one needs no `i32.ne(_, 0)` normalization. Every wasm comparison returns 0/1,
// so the f64/f32/i64 relations belong here too (they were missing — a `a > b ? …`
// f64 compare was wrapped in a dead `i32.ne(f64.gt …, 0)` in every branch/select).
const I32_BOOL_OPS = new Set(['i32.eq', 'i32.ne', 'i32.lt_s', 'i32.lt_u', 'i32.gt_s', 'i32.gt_u',
  'i32.le_s', 'i32.le_u', 'i32.ge_s', 'i32.ge_u', 'i32.eqz',
  'f64.eq', 'f64.ne', 'f64.lt', 'f64.gt', 'f64.le', 'f64.ge',
  'f32.eq', 'f32.ne', 'f32.lt', 'f32.gt', 'f32.le', 'f32.ge',
  'i64.eq', 'i64.ne', 'i64.lt_s', 'i64.lt_u', 'i64.gt_s', 'i64.gt_u',
  'i64.le_s', 'i64.le_u', 'i64.ge_s', 'i64.ge_u', 'i64.eqz'])

// A local.get or local.tee is evaluated once; subsequent uses read its local.
// Runtime helpers and their inline expansion share this complete predicate.
export function valueTruthyIR(ref, bigint = false) {
  const value = ['local.get', ref[1]], bits = ['i64.reinterpret_f64', value]
  let boxed = ['i32.and',
    ['i32.and',
      ['i64.ne', bits, ['i64.const', NULL_NAN]],
      ['i32.and', ['i64.ne', bits, ['i64.const', UNDEF_NAN]], ['i64.ne', bits, ['i64.const', '0x7FFA400000000000']]]],
    ['i64.ne', bits, ['i64.const', FALSE_NAN]]]
  if (bigint) boxed = ['if', ['result', 'i32'],
    ['i32.eq', ['i32.and', ['i32.wrap_i64', ['i64.shr_u', bits, ['i64.const', LAYOUT.TAG_SHIFT]]], ['i32.const', LAYOUT.TAG_MASK]], ['i32.const', PTR.BIGINT]],
    ['then', ['i64.ne', ['i64.load', ['call', '$__ptr_offset', bits]], ['i64.const', 0]]],
    ['else', boxed]]
  boxed = ['if', ['result', 'i32'], numberNanIR(value), ['then', ['i32.const', 0]], ['else', boxed]]
  // A branch, not a select: measured on the parser and the encoder, a select
  // that pays both arms every time ran 7% and 17% slower than the predicted
  // branch.
  return ['if', ['result', 'i32'], ['f64.eq', ref, value],
    ['then', ['f64.ne', value, ['f64.const', 0]]], ['else', boxed]]
}

export function truthyIR(e) {
  // An i32 *constant* is a concrete number, not a known 0/1 boolean — fold it to its
  // truthiness (nonzero → 1).
  if (Array.isArray(e) && e[0] === 'i32.const') return typed(['i32.const', e[1] ? 1 : 0], 'i32')
  if (e.type === 'i32') {
    // A comparison/eqz result is already 0/1 → use directly. Any *other* i32 may be a
    // concrete narrowed integer (e.g. `Boolean(n)` where n is an i32 number), which is
    // NOT a 0/1 boolean — normalize via `!= 0` so its truthiness is correct.
    if (Array.isArray(e) && I32_BOOL_OPS.has(e[0])) return e
    return typed(['i32.ne', e, ['i32.const', 0]], 'i32')
  }
  // Unboxed pointer offsets: truthy iff non-zero offset.
  if (e.ptrKind != null) return typed(['i32.ne', e, ['i32.const', 0]], 'i32')
  if (Array.isArray(e)) {
    if (e[0] === 'f64.convert_i32_s' || e[0] === 'f64.convert_i32_u')
      return typed(['i32.ne', e[1], ['i32.const', 0]], 'i32')
    if (e[0] === 'call' && e[1] === '$__is_truthy') return typed(e, 'i32')
    // Fold literal f64 constants: zero/NaN → 0, any other number → 1.
    if (e[0] === 'f64.const' && typeof e[1] === 'number') {
      return typed(['i32.const', (e[1] !== 0 && !Number.isNaN(e[1])) ? 1 : 0], 'i32')
    }
    // Fold NaN-boxed sentinel literals in `f64.const nan:0x...` form (boolean
    // atoms, null/undefined): TRUE → 1, everything else nullish/false → 0.
    if (e[0] === 'f64.const' && typeof e[1] === 'string' && e[1].startsWith('nan:')) {
      const bits = e[1].slice(4)
      if (bits === TRUE_NAN) return typed(['i32.const', 1], 'i32')
      if (bits === FALSE_NAN || bits === UNDEF_NAN || bits === NULL_NAN) return typed(['i32.const', 0], 'i32')
    }
    // A boxed boolean (boolBoxIR) is as truthy as the condition it selects on.
    const cond = boolSelectCond(e)
    if (cond) return typed(cond, 'i32')
    // Known empty/absent atoms fold immediately. Other literal bits still need
    // the shared numeric-NaN test; a reinterpret is not proof of a pointer.
    if (e[0] === 'f64.reinterpret_i64' && Array.isArray(e[1]) && e[1][0] === 'i64.const') {
      const bits = String(e[1][1])
      const FALSY = new Set([UNDEF_NAN, NULL_NAN, FALSE_NAN, nanPrefixHex(), '0x7FFA400000000000'])
      if (FALSY.has(bits)) return typed(['i32.const', 0], 'i32')
      return typed(['i32.and', ['f64.ne', e, ['f64.const', 0]], ['i32.eqz', numberNanIR(e)]], 'i32')
    }
    // Fresh pointer constructors never produce nullish. Treat as always truthy.
    if (e[0] === 'call' && typeof e[1] === 'string' &&
        (e[1].startsWith('$__mkptr') || e[1] === '$__alloc' ||
         e[1] === '$__alloc_hdr' || e[1].startsWith('$__alloc_hdr_'))) {
      return typed(['i32.const', 1], 'i32')
    }
    // Pointer-typed local reads: value is never a plain number — truthy iff not nullish.
    // (local.get $x) where $x's valType is a non-STRING pointer kind.
    if (e[0] === 'local.get' && typeof e[1] === 'string') {
      const name = e[1][0] === '$' ? e[1].slice(1) : e[1]
      const vt = lookupValType(name)
      if (vt === VAL.ARRAY || vt === VAL.OBJECT || vt === VAL.SET || vt === VAL.MAP ||
          vt === VAL.CLOSURE || vt === VAL.TYPED || vt === VAL.BUFFER || vt === VAL.REGEX || vt === VAL.DATE) {
        return typed(['i32.eqz', isNullish(e, name)], 'i32')
      }
      // A plain NUMBER is truthy iff non-zero AND not NaN. `f64.eq x x` tests NaN by
      // VALUE (false for ANY NaN bits), so this is correct on every platform — unlike
      // __is_truthy, which bit-compares the canonical number-NaN and so mis-reads
      // x86's sign-set 0xFFF8.. NaN (from f64.div(0,0) / %) as a truthy box. (local.get
      // is pure → duplicated, not teed.) Bigint carriers are reinterpret/i64 shapes
      // and never reach here as VAL.NUMBER.
      if (vt === VAL.NUMBER) {
        const g = () => typed(['local.get', e[1]], 'f64')
        return typed(['i32.and', ['f64.ne', g(), ['f64.const', 0]], ['f64.eq', g(), g()]], 'i32')
      }
    }
    // Direct number-producing f64 expression (arithmetic, or the `%` / __rem helper):
    // same NaN-safe test, single-evaluated through a temp (the value may be a call).
    if (NUM_F64_TRUTHY_OPS.has(e[0]) || (e[0] === 'call' && e[1] === '$__rem')) return numericTruthy(e)
  }
  // Composite IR tagged by emit as a definite NUMBER. Use value-based NaN
  // truthiness; opaque f64 carriers (strings/objects/bigints/nullish/booleans)
  // remain on __is_truthy so NaN-boxed payloads stay truthy/falsy by tag.
  if (e.valKind === VAL.NUMBER) return numericTruthy(e)
  inc('__is_truthy')
  return typed(['call', '$__is_truthy', asI64(e)], 'i32')
}


// Shared peephole for the NaN-box sentinel checks. When the operand's bits are
// statically known — an unboxed pointer (never an atom → 0), a numeric `f64.const`
// (never an atom → 0), or a boxed `(f64.const nan:…)` / `(f64.reinterpret_i64
// (i64.const …))` literal — resolve `onBits(bitsHex)` / 0 at compile time; else
// hand the expr to `fallback` for the runtime test. One place owns the literal set.
const constI32 = (b) => typed(['i32.const', b ? 1 : 0], 'i32')

const matchF64Bits = (f64expr, onBits, fallback) => {
  if (f64expr.ptrKind != null) return constI32(0)
  if (Array.isArray(f64expr)) {
    if (f64expr[0] === 'f64.const') {
      const lit = String(f64expr[1])
      return lit.startsWith('nan:') ? onBits(lit.slice(4)) : constI32(0)
    }
    if (f64expr[0] === 'f64.reinterpret_i64' && Array.isArray(f64expr[1]) && f64expr[1][0] === 'i64.const')
      return onBits(String(f64expr[1][1]))
  }
  return fallback(f64expr)
}

// The kinds whose box holds an address of memory, which is never zero: beside them a low word of zero is null or
// undefined and nothing else. (A function without a cell, a truth value and the empty string hold a zero there too, a
// Number any word, and the host's object a handle.)
const AT_ADDRESS = bitOf(K.ARRAY) | bitOf(K.OBJECT) | bitOf(K.HASH) | bitOf(K.MAP) | bitOf(K.SET) | bitOf(K.TYPED)
const atAddress = (kind) => { const tags = tagsOf(kind) & ~NULL_BITS; return tags !== 0 && (tags & ~AT_ADDRESS) === 0 }

/** Whether a value of `kind` is one of the missing ones the kind admits, as an i32: undefined alone where null is none of
 *  them, and of an address the word it is in (marked `absent`, for the loops' copies: optimize/specialize.js). */
export const isMissing = (f64expr, kind) => atAddress(kind)
  ? matchF64Bits(f64expr, bits => constI32(bits === NULL_NAN || bits === UNDEF_NAN), (e) => {
    const test = typed(['i32.eqz', ['i32.wrap_i64', ['i64.reinterpret_f64', e]]], 'i32')
    test.absent = true
    return test
  })
  : tagsOf(kind) !== 0 && !hasTag(kind, K.NULLISH) ? isUndef(f64expr) : isNullish(f64expr)

/** Whether a value is null or undefined, as an i32. `node`: the expression it is the value of, whose kind may say more. */
export const isNullish = (f64expr, node = null) => node != null && atAddress(ctx.summary?.at(ctx.func.current)?.kindOfExpr(node) ?? 0)
  ? isMissing(f64expr, ctx.summary.at(ctx.func.current).kindOfExpr(node))
  : matchF64Bits(f64expr, bits => constI32(bits === NULL_NAN || bits === UNDEF_NAN), (e) => {
    // (local.get $x): inline the test, reinterpreting twice (V8 CSEs it). Any
    // other expression evaluates once into an i64 temp: the two compares
    // inline cost less than the helper's frame at every nullish test of a
    // read (`r.done == null`).
    if (Array.isArray(e) && e[0] === 'local.get') {
      const bits = ['i64.reinterpret_f64', e]
      return typed(['i32.or',
        ['i64.eq', bits, ['i64.const', NULL_NAN]],
        ['i64.eq', ['i64.reinterpret_f64', e], ['i64.const', UNDEF_NAN]]], 'i32')
    }
    const t = tempI64('nz')
    return typed(['i32.or',
      ['i64.eq', ['local.tee', `$${t}`, ['i64.reinterpret_f64', e]], ['i64.const', NULL_NAN]],
      ['i64.eq', ['local.get', `$${t}`], ['i64.const', UNDEF_NAN]]], 'i32')
  })

/** Check if f64 expr is exactly `undefined` (UNDEF_NAN). Returns i32.
 *  Used by default-param semantics — only `undefined` (or missing arg) triggers
 *  the default; `null` should pass through. */
export const isUndef = (f64expr) => matchF64Bits(f64expr,
  bits => constI32(bits === UNDEF_NAN),
  (e) => typed(['i64.eq', ['i64.reinterpret_f64', e], ['i64.const', UNDEF_NAN]], 'i32'))

/** Check if f64 expr is exactly `null` (NULL_NAN). Returns i32.
 *  Strict `=== null` must match only null — not undefined (use isUndef for that). */
export const isNull = (f64expr) => matchF64Bits(f64expr,
  bits => constI32(bits === NULL_NAN),
  (e) => typed(['i64.eq', ['i64.reinterpret_f64', e], ['i64.const', NULL_NAN]], 'i32'))

const errorClassSid = name => ctx.schema.errorSid(errorClass(name))
const CATCH_ERROR_PASS = '(func $__catch_error (param $v f64) (result f64) (local.get $v))'

/** Catch is the only Wasm boundary where coded transport becomes observable.
 *  Call one demanded decoder; ordinary thrown values pass through unchanged.
 *  It passes every value until stdlib-pull, with the program's code whole,
 *  gives it an arm per code the program can raise (catchErrorFunc). */
export function materializeErrorIR(value) {
  ctx.module.include('string')
  if (!ctx.core.stdlib.__catch_error) {
    // The classes' ids are minted here, where the emitted code's are: the
    // start function's schema tables are written before stdlib-pull.
    for (const info of Object.values(ERR_INFO)) errorClassSid(info.name)
    ctx.core.stdlib.__catch_error = CATCH_ERROR_PASS
  }
  inc('__catch_error', '__alloc_hdr', '__mkptr')
  return typed(['call', '$__catch_error', value], 'f64')
}

/** `__catch_error` with an arm for each code of `codes`: the Error of the
 *  code's class and message. With no code it passes every value. */
export function catchErrorFunc(codes) {
  const arms = [...codes].filter(code => ERR_INFO[code]).sort((a, b) => a - b).map(code => {
    const info = ERR_INFO[code], sid = errorClassSid(info.name)
    ctx.schema.namedUses.push({ sid, funcName: '__catch_error' })
    const msg = print(ctx.core.emit.str(info.message))
    const name = print(ctx.core.emit.str(info.name))
    return `(if (i32.eq (local.get $code) (i32.const ${code})) (then
        (local.set $msg ${msg}) (local.set $name ${name})
        (local.set $sid (i32.const ${sid})) (br $found)))`
  })
  if (!arms.length) return CATCH_ERROR_PASS
  return `(func $__catch_error (param $v f64) (result f64)
      (local $code i32) (local $sid i32) (local $p i32) (local $msg f64) (local $name f64)
      (if (i32.ne (i32.wrap_i64 (i64.shr_u (i64.reinterpret_f64 (local.get $v)) (i64.const 32)))
                 (i32.const ${ERROR_CODE_HI})) (then (return (local.get $v))))
      (local.set $code (i32.wrap_i64 (i64.reinterpret_f64 (local.get $v))))
      (block $found ${arms.join('')} (return (local.get $v)))
      (local.set $p (call $__alloc_hdr (i32.const 0) (i32.const ${ctx.abi.object.ops.allocSlots(2)})))
      (f64.store (local.get $p) (local.get $msg))
      (f64.store offset=8 (local.get $p) (local.get $name))
      (call $__mkptr (i32.const ${PTR.OBJECT}) (local.get $sid) (local.get $p)))`
}

/** Throw runtime error `code` (err-codes.js) by its shared thrower: the site is a call, the
 *  throw allocates nothing, and a catch or the host makes the Error of the code's class and
 *  message (catchErrorFunc above, interop's decodeThrown). */
export function throwCodeIR(code, type = 'f64') {
  ctx.runtime.throws = true
  const helper = ctx.core.throwCode(code)
  inc(helper)
  return typed(['block', ['result', type], ['call', '$' + helper], ['unreachable']], type)
}

/** Throw a schema-branded Error whose message the compile writes (a property's name in it),
 *  by the ordinary constructor and transport; a constant error is a code (throwCodeIR).
 * Call the registered intrinsic directly: a source binding may shadow its name.
 * Strings and the constructor's allocation runtime are demand-linked. */
export function throwErrorIR(className, message) {
  ctx.runtime.throws = true
  ctx.module.include('string')
  // A constant error is thrown by one shared helper, as throwTypeErrorIR's are:
  // the site is a call, the error's allocation and literals live once.
  if (!ctx.memory.shared && ctx.core.throwHelper) {
    const helper = ctx.core.throwHelper(className, message)
    ctx.schema.errorSid(className)
    inc(helper)
    return typed(['block', ['result', 'f64'], ['call', '$' + helper], ['unreachable']], 'f64')
  }
  const t = temp('err')
  const value = ctx.core.emit[className](['str', message])
  return typed(['block', ['result', 'f64'],
    ['local.set', `$${t}`, value],
    ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['local.get', `$${t}`]]],
    ['throw', '$__jz_err', ['local.get', `$${t}`]]], 'f64')
}

export function throwTypeErrorIR(kind = 'read') {
  // the shared helper raises the error's code (module/core.js): no literal, no schema of its own
  const helper = kind === 'call' ? '__throw_not_callable' : '__throw_property_nullish'
  ctx.runtime.throws = true
  inc(helper)
  return typed(['block', ['result', 'f64'], ['call', '$' + helper], ['unreachable']], 'f64')
}

/** Mask that clears the boolean atom's truth bit, mapping TRUE_NAN→FALSE_NAN.
 *  `(bits & BOOL_ATOM_MASK) === FALSE_NAN` recognizes both in one i64.and+i64.eq.
 *  Built via i64Hex (32-bit-half formatting), NOT raw `.toString(16)` on the
 *  BigInt — this mask has bit 63 set, and under self-host BigInts are raw
 *  signed i64 bits (kind-erased), so `.toString(16)` on a bit-63-set value
 *  renders a signed "-…" fragment (the same nanPrefixMaskHex regression class
 *  i64Hex exists to avoid — see layout.js): the root cause of the
 *  in-kernel "Bad int 0x000000-100000001" watr parse failure when done wrong. */
const BOOL_ATOM_MASK = i64Hex(~(1n << BigInt(LAYOUT.AUX_SHIFT)))

/** Check if f64 expr is a boxed-boolean atom (TRUE_NAN or FALSE_NAN). Returns i32.
 *  Single-eval: masks the truth bit and compares to FALSE_NAN once. */
export const isBoolAtom = (f64expr) => matchF64Bits(f64expr,
  bits => constI32(bits === TRUE_NAN || bits === FALSE_NAN),
  (e) => typed(['i64.eq',
    ['i64.and', ['i64.reinterpret_f64', e], ['i64.const', BOOL_ATOM_MASK]],
    ['i64.const', FALSE_NAN]], 'i32'))
