/**
 * How a BigInt travels.
 *
 * In its bits where a BigInt is all a value may be and it is never missing: an f64 reinterpreting the i64. In a box
 * everywhere else: an 8-byte cell of the bits, NaN-boxed as every other heap kind is (PTR.BIGINT, layout.js), so that a
 * tag tells it from the Number, the text or the nothing that may stand in its place. A tag is never asked of bits: one
 * 64-bit word in 131,072 spells a box.
 *
 * Every place a value is written to says which of the two it holds, and its writers and its readers ask it the one
 * question: a binding `holdsBits`, a parameter its `bits` (compile/bigint-params.js), a result `returnsBits`, a field its
 * layout's slot (module/schema.js slotBits), a dissolved literal's its own (compile/flat-slots.js flatSlotRaw), an element
 * its array, a typed one in bits, every other slot in a box. An emitted value says so itself: its producer marks bits
 * (`rawBigInt`), and one the run finds to be a BigInt or another value brings its own way to tell (`toldBigint`). A value
 * without a mark holds a BigInt in its box.
 *
 * @module ir/bigint
 */

import { censusMaybeUndefined, valTypeOf } from '../kind.js'
import { DBG_INVARIANTS, assertUnmarked } from '../debug.js'
import { ERR } from '../../err-codes.js'
import { ctx, inc, PTR } from '../ctx.js'
import { VAL } from '../reps.js'
import { CARRIER } from '../summary/contract.js'
import { BIGINT } from '../summary/kind.js'
import { bitLocals, factsOf, rawBigInt, typed } from './tag.js'
import { temp, tempI32, blockTyped } from './locals.js'
import { mkPtrIR, ptrOffsetIR } from './pointers.js'
import { asF64, asI64, fromI64 } from './numeric.js'
import { throwCodeIR } from './sentinels.js'

/** A box of the bits `i64IR`. */
export function boxBigInt(i64IR) {
  inc('__alloc')
  const p = tempI32('bbig')
  return blockTyped('f64',
    ['local.set', `$${p}`, ['call', '$__alloc', ['i32.const', 8]]],
    ['i64.store', ['local.get', `$${p}`], i64IR],
    mkPtrIR(PTR.BIGINT, 0, ['local.get', `$${p}`]))
}
/** The bits (i64) of a value that is a box. */
export const unboxBigInt = (f64expr) => typed(['i64.load', ptrOffsetIR(f64expr, VAL.BIGINT)], 'i64')
/** Whether an f64 is a box: a NaN by that tag (a Number's bits spell any tag, 12.0 this one's). `t` names the temp the
 *  value is teed into already; else one is made. */
export function isBigIntBox(f64expr, t = null) {
  const get = ['local.get', `$${t ??= temp('bbox')}`]
  const first = f64expr[0] === 'local.tee' ? f64expr : ['local.tee', `$${t}`, f64expr]
  inc('__ptr_type')
  return typed(['i32.and', ['f64.ne', first, get],
    ['i32.eq', ['call', '$__ptr_type', ['i64.reinterpret_f64', get]], ['i32.const', PTR.BIGINT]]], 'i32')
}

// What an emitted value says of itself.

/** `ir`, which the run finds to be a BigInt or another value, with its producer's own way to tell: `fork(hit, other, type)`
 *  is the value taken apart, once, what `hit` makes of its BigInt's bits (an i64, evaluated in place) or `other` of the
 *  value it is else (an f64, free to be read again), an IR of `type`. As it stands, `ir` is what its mark says: the bits or
 *  the other value's atom, which is some BigInt's bits too, or a value as a slot of any kind holds it. */
export function toldBigint(ir, fork) {
  ir.bigintFork = fork
  return ir
}
const forks = (ir) => typeof ir.bigintFork === 'function'
/** Whether `ir` is a BigInt for certain, in its bits. */
export const isBits = (ir) => ir.bigintRaw === true && !forks(ir)
/** What a fork hands on as it is. */
export const asIs = (v) => v

/** The emitted value `ir` taken apart (toldBigint): by its producer's way, or by its box. */
export function forkBigint(ir, hit, other, type) {
  if (forks(ir)) return ir.bigintFork(hit, other, type)
  if (isBits(ir)) return hit(asI64(ir))
  if (DBG_INVARIANTS) assertUnmarked(ir)
  const t = temp('bigV'), v = typed(['local.get', `$${t}`], 'f64')
  return typed(['if', ['result', type], isBigIntBox(['local.tee', `$${t}`, asF64(ir)], t),
    ['then', hit(unboxBigInt(v))], ['else', other(v)]], type)
}
/** The emitted value `ir`, a BigInt in its bits, and the local `flag` set beside it: whether it is one. */
export function flagBigint(ir, flag) {
  const set = (is, v) => blockTyped('f64', ['local.set', `$${flag}`, ['i32.const', is]], v)
  return forkBigint(ir, (bits) => set(1, fromI64(bits)), (v) => set(0, v), 'f64')
}
/** The emitted value `ir` kept past what runs next: the steps that take it, whether it is a BigInt (an i32), its bits (an
 *  i64) and the value it is else (an f64). `wrap`: what it passes through unchanged on its way. */
export function holdBigint(ir, wrap = asIs) {
  const t = temp('bigV'), f = tempI32('bigF'), value = typed(['local.get', `$${t}`], 'f64')
  const big = typed(['local.get', `$${f}`], 'i32'), told = forks(ir) || isBits(ir)
  if (DBG_INVARIANTS && !told) assertUnmarked(ir)
  // (one its box tells is kept in it: its bits are read where they are asked)
  const steps = told ? [['local.set', `$${t}`, wrap(flagBigint(ir, f))]]
    : [['local.set', `$${t}`, wrap(asF64(ir))], ['local.set', `$${f}`, isBigIntBox(value, t)]]
  return { steps, big, bits: told ? asI64(value) : unboxBigInt(value), value }
}
/** What `wrap` makes of the value `ir`, which it passes on unchanged: with its facts, and with its way to tell its BigInt
 *  wrapped alike, or a consumer that takes it apart would lose what `wrap` adds. A box is made inside the wrap, which may
 *  ask the value it passes on (an escape's test); `any`: one that asks nothing and passes on a value of any type. */
export function passedOn(ir, wrap, any = false) {
  const out = factsOf(ir, wrap(ir))
  return !forks(ir) ? out : toldBigint(out, (hit, other, type) => {
    if (any || hit === boxBigInt) return wrap(ir.bigintFork(hit, other, type))
    const { steps, big, bits, value } = holdBigint(ir, wrap)
    return blockTyped(type, ...steps, ['if', ['result', type], big, ['then', hit(bits)], ['else', other(value)]])
  })
}
/** The value `ir` behind `steps`, unchanged. */
export const behind = (steps, ir) => passedOn(ir, (v) =>
  typed(['block', ...(v.type === undefined || v.type === 'void' ? [] : [['result', v.type]]), ...steps, v], v.type), true)

// The two forms a place takes a value in.

/** An emitted value as a place of any kind takes it: a BigInt that comes in bits in a box, any other value as it is. */
export const taggedBigint = (ir) => {
  if (ir?.bigintRaw === true) return forks(ir) ? ir.bigintFork(boxBigInt, asIs, 'f64') : boxBigInt(asI64(ir))
  if (DBG_INVARIANTS) assertUnmarked(ir)
  return ir
}
/** An emitted BigInt as a place that holds bits takes it (an f64): as it comes, or out of its box. */
export const bitsOf = (ir) => {
  if (ir.bigintRaw === true) return ir
  if (DBG_INVARIANTS && !forks(ir)) assertUnmarked(ir)
  return rawBigInt(forks(ir) ? ir.bigintFork(fromI64, asIs, 'f64') : fromI64(unboxBigInt(asF64(ir))))
}
/** The bits (i64) of `node`, a BigInt, emitted as `ir`: where it may be missing, a TypeError, for nothing else is made of a
 *  missing one where a BigInt is wanted (7.1.13; 13.15.3 step 5). */
export const readI64 = (node, ir) => ctx.summary?.at(ctx.func.current)?.mayBeNullishExpr(node) === true
  ? forkBigint(ir, asIs, () => throwCodeIR(ERR.BIGINT_UNDEF_MIX, 'i64'), 'i64') : asI64(bitsOf(ir))
/** An emitted value as the plain binding `name` holds it. */
export const boundValue = (ir, name) => ir && holdsBits(name) ? bitsOf(ir) : taggedBigint(ir)

// What a place holds.

/** What a local the emitter makes holds of a BigInt, where no kind names it: a box (`true`: a receiver kept, an argument
 *  of a spread, a closure's parameter), or its bits (`false`: a callback's parameter fed from a typed array, a captured
 *  binding of BigInts). */
export const mintsBigint = (name, boxed) => { (ctx.func.bigintLocals ??= new Map()).set(name, boxed) }
/** Whether the binding `name` holds a BigInt's bits: where a BigInt is all it is ever given, whatever a test or the last
 *  write says of its value where it is read. */
export const holdsBits = (name) => {
  if (!ctx.plans.bigint) return false
  const minted = ctx.func.bigintLocals?.get(name)
  if (minted !== undefined) return !minted
  const view = ctx.summary?.at(ctx.func.current)
  const param = ctx.scope.globals?.has(name) ? undefined : ctx.func.current?.params?.find(p => p.name === name)
  return param !== undefined ? param.bits === true : view?.bindingKindOf(name) === BIGINT
}
/** The locals (by `$name`) of the frame's emitted function `fn` that hold a BigInt's bits: what a reader of the frame that
 *  tells a pointer by its tag leaves alone (optimize/loop-compact.js). Null where the program makes no BigInt. */
export const localsInBits = (fn) => {
  if (!ctx.plans.bigint) return null
  const held = new Set()
  for (const { name } of ctx.func.current?.params ?? []) if (holdsBits(name)) held.add(`$${name}`)
  for (const names of [ctx.func.locals, ctx.func.boxed]) for (const name of names?.keys() ?? []) if (holdsBits(name)) held.add(`$${name}`)
  return bitLocals(fn, held)
}
/** Whether `func` hands a BigInt back in its bits: a function called by its name alone, every completion of which is one
 *  (summary/contract.js). Any other callable answers as a slot of any kind holds a value. */
export const returnsBits = (func) => ctx.plans.bigint && ctx.plans.programIndex.resultContract(func)?.carrier === CARRIER.RAW_I64

/** A BigInt for certain, never missing: its bits (readI64) say all of it, and are no f64 to compare or test (a negative
 *  one's spell a NaN). */
export const isPresentBigint = (node) => typeof node === 'string' && holdsBits(node) ||
  valTypeOf(node) === VAL.BIGINT && !censusMaybeUndefined(node) && !ctx.summary?.at(ctx.func.current)?.mayBeNullishExpr(node)
