/**
 * A BigInt among an operator's operands.
 *
 * ToNumeric takes each operand, and the two must agree: two BigInts meet in the integer operator, two Numbers in the
 * float's, and one of each is a TypeError (ECMA-262 2024, 13.15.3 and 6.1.6). What an operand may be is said by its type
 * and by the kinds the summary lists for it; where they leave it open, the run tells a BigInt by its box (ir/bigint.js).
 * The type table asks here what an operator answers (kind/val-type-of.js), so that a result's type and its form agree.
 *
 * @module compile/emit/bigint
 */

import { fold } from 'watr/optimize'
import { ERR } from '../../../err-codes.js'
import { ctx, err, inc } from '../../ctx.js'
import {
  asF64, asI64, asIs, boxBigInt, canonicalNumberIR, coerceAtomsToNum, forkBigint, fromI64, holdBigint, isBigIntBox, payloadOp,
  rawBigInt, readI64, taggedBigint, temp, tempI64, throwCodeIR, toldBigint, toNumF64, typed, unboxBigInt, wideBig,
} from '../../ir.js'
import { ACCESSOR_GET } from '../../ast.js'
import { mayConvert } from '../../kind-traits.js'
import { valTypeOf } from '../../kind.js'
import { TO_PRIMITIVE_METHODS } from '../../member-uses.js'
import { VAL } from '../../reps.js'
import { K, NULL_BITS, UNKNOWN, bitOf, core, hasTag, paramOf, tagOf, tagsOf, unknownKind } from '../../summary/kind.js'
import { emit } from './dispatch.js'
import { hasEffect } from '../../evaluation-effects.js'

/** Whether `n` is a Number's literal, bare or prepared (0 is none: the self-hosted compiler's own `0n` was once one). */
export const numLiteralNode = (n) =>
  (typeof n === 'number' && n !== 0) || (Array.isArray(n) && n[0] == null && typeof n[1] === 'number' && n[1] !== 0)

const viewHere = () => ctx.summary?.at(ctx.func.current)

/** Whether an operand of a kind a method converts may reach one of the program's: its schema's slot, its class's method or
 *  getter, or a write the program makes somewhere, under a key only the run knows too. Only where the ToPrimitive prelude stands (emit/to-primitive.js). */
export const objectMayPrimitiveMethod = (node) => {
  if (!ctx.funcs.runtimeRoots.has('__jz_tp_num')) return false
  const k = viewHere()?.kindOfExpr(node)
  const sid = k != null && tagOf(k) === K.OBJECT ? paramOf(k) : UNKNOWN
  if (sid === UNKNOWN) return true
  const brand = ctx.schema.brandOf?.(sid), methods = brand && ctx.transform.classes?.get(brand)?.methods
  return TO_PRIMITIVE_METHODS.some(name => [name, name + ACCESSOR_GET].some(slot =>
    ctx.schema.list[sid]?.includes(slot) || methods?.has(slot)) || ctx.summary.memberMayBeOwn(name) || ctx.summary.mayCallOwn(name, k))
}
const PRIMITIVE = bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT) | NULL_BITS
// Whether a conversion of the program's may run on `node`, of type `vt`: it answers a primitive of any kind, a BigInt too.
const converts = (node, vt = valTypeOf(node)) => vt != null ? mayConvert(vt) && objectMayPrimitiveMethod(node)
  : ctx.funcs.runtimeRoots.has('__jz_tp_num') && (kindTags(node) === 0 || (kindTags(node) & ~PRIMITIVE) !== 0)
// The f64 local's value `v` as a primitive (7.1.1, hint number).
const primitiveOf = (v) => {
  inc('__is_object', '__to_prim_num')
  return typed(['if', ['result', 'f64'], ['call', '$__is_object', asI64(v)],
    ['then', ['f64.reinterpret_i64', ['call', '$__to_prim_num', asI64(v)]]], ['else', v]], 'f64')
}

/** What `node`, of type `vt`, is to an operator:
 *  'bigint'  a BigInt;
 *  'absent'  a BigInt or nothing (an element past its array's end, a key a Map lacks), and nothing is a Number;
 *  'byRun'   a BigInt or another value, or an object a method of the program's converts to either, told by the box;
 *  'number'  no BigInt: what ToNumber makes of it;
 *  null      nothing is known of it, in a program that makes no BigInt itself (program-facts/bigints.js): told by the box
 *            beside one of the host's; beside any other the operator is a Number's, and refuses a BigInt it meets. */
function sideOf(node, vt = valTypeOf(node)) {
  if (vt === VAL.BIGINT) return Array.isArray(node) && viewHere()?.mayBeNullishExpr(node) ? 'absent' : 'bigint'
  if (!ctx.plans.bigint) return 'number'
  if (vt != null) return converts(node, vt) ? 'byRun' : 'number'
  const k = viewHere()?.kindOfExpr(node) ?? K.NONE
  return unknownKind(k) ? ctx.plans.ownBigint ? 'byRun' : null : converts(node, vt) ? 'byRun' : !hasTag(k, K.BIGINT) ? 'number' : tagOf(core(k)) !== K.BIGINT ? 'byRun' : (k & NULL_BITS) !== 0 ? 'absent' : 'bigint'
}
const lists = (side) => side === 'bigint' || side === 'absent' || side === 'byRun'
/** Whether `node` may be a BigInt, by its type or by kinds the summary bounds. */
export const mayBeBigint = (node) => lists(sideOf(node))
// `side` beside `other`: beside a BigInt one that is missing is refused, as a Number is. One nothing is known of is told by
// its box.
const beside = (side, other) => side === null ? lists(other) ? 'byRun' : null
  : side !== 'absent' ? side : other === 'bigint' ? 'bigint' : 'byRun'
// `side` alone, a unary operator's: missing it is a Number (NaN, -1).
const alone = (side) => side === 'absent' ? 'byRun' : side

/** The type of `a op b`, `ta` and `tb` the operands' own: none where the run decides between a BigInt and a Number, a
 *  value of any kind then, its BigInt in a box. `b` undefined: a unary operator's. */
export function numericType(a, b, ta, tb) {
  const sa = sideOf(a, ta), sb = b === undefined ? null : sideOf(b, tb)
  if (b === undefined) { const x = alone(sa); return x === 'bigint' ? VAL.BIGINT : x === 'byRun' ? null : VAL.NUMBER }
  const x = beside(sa, sb), y = beside(sb, sa)
  return x === 'bigint' || y === 'bigint' ? VAL.BIGINT : x !== 'number' && y !== 'number' && (x === 'byRun' || y === 'byRun') ? null : VAL.NUMBER
}
/** The type of the sum `a + b` where a side may be a BigInt, undefined where none may: none beside a side that may join
 *  as text (`v + 1n` is 's1'). */
export function sumType(a, b, ta, tb) {
  const sa = sideOf(a, ta), sb = sideOf(b, tb)
  if (!lists(sa) && !lists(sb)) return undefined
  return joinsText(a, sa, ta) || joinsText(b, sb, tb) ? null : numericType(a, b, ta, tb)
}
const NUMERIC = bitOf(K.NUMBER) | bitOf(K.BIGINT) | bitOf(K.BOOL) | NULL_BITS
const kindTags = (node) => tagsOf(viewHere()?.kindOfExpr(node) ?? K.NONE)
// Whether a side of a sum may be text, or an object that becomes one.
const joinsText = (node, side, vt = valTypeOf(node)) => {
  if (side === 'bigint' || vt === VAL.NUMBER || vt === VAL.BIGINT || vt === VAL.BOOL) return false
  const tags = kindTags(node)
  return tags === 0 || (tags & ~NUMERIC) !== 0
}

/** A BigInt an operator computed, `raw` its i64 IR: its bits, marked as such (ir/bigint.js rawBigInt). */
export const bigintResult = (raw) => rawBigInt(fromI64(raw))

// A BigInt beside a Number's literal is refused as the program is compiled; one that may be missing is a Number then.
function refuseMix(op, a, b, sa, sb) {
  const big = sa === 'bigint'
  if (big !== (sb === 'bigint') && numLiteralNode(big ? b : a))
    err(`Cannot mix BigInt and other types in \`${op}\` (TypeError in JS) — convert explicitly with BigInt() or Number()`)
}
const mixed = (type) => throwCodeIR(ERR.BIGINT_UNDEF_MIX, type)

// ToNumber of `v`, a value of `node`'s kinds that is no BigInt.
function numberOf(node, v) {
  const tags = kindTags(node) & ~bitOf(K.BIGINT)
  if (tags === bitOf(K.NUMBER)) return v
  if (tags !== 0 && (tags & ~NUMERIC) === 0) return coerceAtomsToNum(v)
  ctx.module.include('number')
  return toNumF64(null, v)
}
// An operand kept until both have run: whether it is a BigInt (null: for certain, or never), its bits, its number. `late`:
// its conversion by a method of the program's, which waits for the other side's value (13.15.3).
function operand(side, node, ir) {
  if (side === 'byRun') {
    const t = converts(node) ? temp('bigO') : null
    const h = holdBigint(t === null ? ir : primitiveOf(typed(['local.get', `$${t}`], 'f64')))
    const kept = { big: h.big, bits: h.bits, number: () => numberOf(node, h.value) }
    return t === null ? { ...kept, steps: h.steps, late: [] } : { ...kept, steps: [['local.set', `$${t}`, asF64(taggedBigint(ir))]], late: h.steps }
  }
  const sure = side === 'bigint', t = sure ? tempI64('bigO') : temp('bigO'), v = typed(['local.get', `$${t}`], sure ? 'i64' : 'f64')
  return { steps: [['local.set', `$${t}`, sure ? readI64(node, ir) : asF64(ir)]], late: [], big: null, bits: v, number: () => toNumF64(node, v) }
}
const fork = (test, then, other, type) => typed(['if', ['result', type], test, ['then', then], ['else', other]], type)
// What `other` makes of the Number `value`, which joins a BigInt: its NaN the one NaN.
const joined = (value, other, type) => {
  const n = temp('bigN')
  return typed(['block', ['result', type], ['local.set', `$${n}`, canonicalNumberIR(typed(value, 'f64'))], other(typed(['local.get', `$${n}`], 'f64'))], type)
}
// An operator's result that is a BigInt or a Number by the run: a value of any kind, taken apart by `told`.
const eitherResult = (told) => toldBigint(told(boxBigInt, asIs, 'f64'), told)

/** `a op b` where a side may be a BigInt, null where none may and the operator is a Number's. `big` makes the i64 of two
 *  BigInts' bits, `num` the f64 of two Numbers; `join`, a sum's, takes the two where a side may be text (its third
 *  argument: whether a side is a BigInt for certain). Each side is evaluated once, in source order, and a mix is refused
 *  once both have been. */
export function bigIntBinary(op, a, b, big, num, join) {
  const sa = sideOf(a), sb = sideOf(b)
  if (!lists(sa) && !lists(sb)) return null
  refuseMix(op, a, b, sa, sb)
  if (join && (joinsText(a, sa) || joinsText(b, sb))) return join(a, b, sa === 'bigint' || sb === 'bigint')
  const x = beside(sa, sb), y = beside(sb, sa), certain = x === 'bigint' || y === 'bigint'
  const ia = emit(a), ib = emit(b), late = x === 'bigint' && sa === 'absent' && hasEffect(ctx.summary?.at(ctx.func.current), b)
  if (x === 'bigint' && y === 'bigint' && !late) return bigintResult(big(readI64(a, ia), readI64(b, ib)))
  const l = operand(late ? 'byRun' : x, a, ia), r = operand(y, b, ib)
  const after = (value, type) => typed(['block', ['result', type], ...l.steps, ...r.steps, ...l.late, ...r.late, value], type)
  const bigs = () => typed(big(l.bits, r.bits), 'i64'), nums = () => num(l.number(), r.number())
  if (x === 'number' || y === 'number')
    return certain ? rawBigInt(after(mixed('f64'), 'f64')) : after(fork(l.big ?? r.big, mixed('f64'), typed(nums(), 'f64'), 'f64'), 'f64')
  if (certain) return bigintResult(after(fork(l.big && r.big ? ['i32.and', l.big, r.big] : l.big ?? r.big, bigs(), mixed('i64'), 'i64'), 'i64'))
  return eitherResult((hit, other, type) => after(fork(l.big, fork(r.big, hit(bigs()), mixed(type), type),
    fork(r.big, mixed(type), joined(nums(), other, type), type), type), type))
}

/** `-x`, `~x` or `~~x` where the operand may be a BigInt, null where it may not (13.5.5, 13.5.6). `big` makes the i64 of a
 *  BigInt's bits, `num` the f64 of a Number. */
export function bigIntUnary(node, big, num) {
  const side = alone(sideOf(node))
  if (!lists(side)) return null
  const ir = emit(node)
  if (side === 'bigint') return bigintResult(big(readI64(node, ir)))
  if (converts(node)) {
    const { steps, late, big: is, bits, number } = operand(side, node, ir)
    return eitherResult((hit, other, type) => typed(['block', ['result', type], ...steps, ...late,
      fork(is, hit(typed(big(bits), 'i64')), joined(num(number()), other, type), type)], type))
  }
  return eitherResult((hit, other, type) =>
    forkBigint(ir, (bits) => hit(typed(big(bits), 'i64')), (v) => joined(num(numberOf(node, v)), other, type), type))
}

/** An operand of `>>>`, which takes no BigInt (6.1.6.2.11): its Number, or the TypeError `code` where the run finds a
 *  BigInt; null where it is none; refused as the program is compiled, by `what`, where it is one. */
export function bigIntNumericOperand(node, code, what) {
  const side = sideOf(node)
  if (!lists(side)) return null
  if (side === 'bigint') return err(what)
  return forkBigint(emit(node), () => throwCodeIR(code), (v) => numberOf(node, v), 'f64')
}

/** `x + 1` or `x - 1` (`fn` its instruction) of an operand that may be a BigInt, a step's: a value of any kind, its BigInt
 *  in a box. `old`: a local that takes the operand's own ToNumeric, a postfix step's value. */
export function numericStep(node, fn, old) {
  const t = temp('step'), value = typed(['local.get', `$${t}`], 'f64'), number = numberOf(node, value)
  return typed(['block', ['result', 'f64'],
    ['local.set', `$${t}`, asF64(taggedBigint(emit(node)))],
    ...(converts(node) ? [['local.set', `$${t}`, primitiveOf(value)]] : []),
    ['if', ['result', 'f64'], isBigIntBox(value, t),
      ['then', ...(old ? [['local.set', `$${old}`, value]] : []), boxBigInt(payloadOp(fn, unboxBigInt(value), ['i64.const', 1]))],
      ['else', [`f64.${fn}`, old ? ['local.tee', `$${old}`, number] : number, ['f64.const', 1]]]]], 'f64')
}

// JS division/remainder by zero throw a catchable RangeError, not a wasm trap
// (which an optimizer may remove when unused). Capture both operands before
// checking. Division by -1 negates in the signed-i64 lane, including INT64_MIN.
export function bigIntDivIR(op, av, right) {
  if (wideBig()) return payloadOp(op === '/' ? 'div_s' : 'rem_s', av, right)
  // Ask the shared folder before demanding runtime: even -1n lowers through
  // subtraction. Later DCE cannot undo data/schema registration.
  const bv = fold(right)
  if (bv[0] === 'i64.const') {
    const divisor = BigInt.asIntN(64, BigInt(bv[1]))
    if (divisor !== 0n) return op === '/' && divisor === -1n
      ? ['i64.sub', ['i64.const', 0], av]
      : [op === '/' ? 'i64.div_s' : 'i64.rem_s', av, bv]
  }
  ctx.runtime.throws = true
  const a = tempI64('bigDivA'), b = tempI64('bigDivB')
  const getA = ['local.get', `$${a}`], getB = ['local.get', `$${b}`]
  return ['block', ['result', 'i64'],
    ['local.set', `$${a}`, av],
    ['local.set', `$${b}`, bv],
    ['if', ['i64.eqz', getB], ['then',
      ['drop', throwCodeIR(ERR.BIGINT_DIVIDE_ZERO)]]],
    op === '/'
      ? ['if', ['result', 'i64'], ['i64.eq', getB, ['i64.const', -1]],
        ['then', ['i64.sub', ['i64.const', 0], getA]],
        ['else', ['i64.div_s', getA, getB]]]
      : ['i64.rem_s', getA, getB]]
}

// BigInt shifts reverse direction for negative counts. Unlike wasm shifts,
// counts do not wrap modulo 64: a far left shift wraps the VALUE to zero;
// a far right shift sign-extends. Compare magnitudes unsigned so negating
// INT64_MIN still counts as a far shift. Capture both operands in source order,
// including when the result is zero or the RHS writes the LHS binding.
export function bigIntShiftIR(op, av, bv) {
  if (wideBig()) return payloadOp(op === '<<' ? 'shl' : 'shr', av, bv)
  const a = tempI64('bshiftA'), b = tempI64('bshiftN')
  const getA = ['local.get', `$${a}`], getB = ['local.get', `$${b}`]
  const shift = (fn, count) => {
    const far = ['i64.gt_u', count, ['i64.const', 63]]
    return fn === 'shl'
      ? ['if', ['result', 'i64'], far, ['then', ['i64.const', 0]], ['else', ['i64.shl', getA, count]]]
      : ['i64.shr_s', getA, ['select', ['i64.const', 63], count, far]]
  }
  return ['block', ['result', 'i64'],
    ['local.set', `$${a}`, av],
    ['local.set', `$${b}`, bv],
    ['if', ['result', 'i64'], ['i64.lt_s', getB, ['i64.const', 0]],
      ['then', shift(op === '<<' ? 'shr_s' : 'shl', ['i64.sub', ['i64.const', 0], getB])],
      ['else', shift(op === '<<' ? 'shl' : 'shr_s', getB)]]]
}
