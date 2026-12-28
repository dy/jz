/**
 * How a BigInt travels.
 *
 * In its bits where a BigInt is all a value may be and it is never missing: an f64 reinterpreting the i64. In a box
 * everywhere else: an 8-byte cell of the bits, NaN-boxed as every other heap kind is (PTR.BIGINT, layout.js), so that a
 * tag tells it from the Number, the text or the nothing that may stand in its place. A tag is never asked of bits: one
 * 64-bit word in 131,072 spells a box.
 *
 * Every place a value is written to says which of the two it holds, and its writers and its readers ask it the one
 * question: a binding `holdsBits`, a parameter its `bits` (compile/bigint-params.js), a result its contract
 * (summary/contract.js), a field its layout's slot (module/schema.js), an element its array, a typed one in bits, every
 * other slot in a box. An emitted value says what it is itself where its producer knows (`rawBigInt`, `ownBigintBox`,
 * `toldBigint`); one read from a place is what the place holds (`readI64MayUnbox`).
 *
 * @module ir/bigint
 */

import { censusMaybeUndefined, isPresentNumber, valTypeOf } from '../kind.js'
import { ERR } from '../../err-codes.js'
import { ctx, inc, PTR } from '../ctx.js'
import { VAL } from '../reps.js'
import { valueSource } from '../ast.js'
import { CARRIER } from '../summary/contract.js'
import { BIGINT, K, core, hasTag, tagOf, valOf } from '../summary/kind.js'
import { typed } from './tag.js'
import { temp, tempI32, blockTyped } from './locals.js'
import { staticPropertyKey } from '../static.js'
import { mkPtrIR, ptrOffsetIR } from './pointers.js'
import { asF64, asI64, fromI64 } from './numeric.js'
import { throwCodeIR } from './sentinels.js'
import { flatSlotOf, flatSlotRaw } from '../compile/flat-slots.js'

/** A box of the bits `i64IR`. */
export function boxBigInt(i64IR) {
  inc('__alloc')
  const p = tempI32('bbig')
  return ownBigintBox(blockTyped('f64',
    ['local.set', `$${p}`, ['call', '$__alloc', ['i32.const', 8]]],
    ['i64.store', ['local.get', `$${p}`], i64IR],
    mkPtrIR(PTR.BIGINT, 0, ['local.get', `$${p}`])))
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

/** `ir`, the bits of a BigInt its producer computed or read, whatever its node is typed. */
export function rawBigInt(ir) {
  ir.bigintRaw = true
  return ir
}
/** `ir`, a value of any kind that holds a BigInt in its box: a slot takes it as it is, a reader of bits unboxes. */
export function ownBigintBox(ir) {
  ir.bigintBoxed = true
  return ir
}
/** `ir`, which the run finds to be a BigInt or another value, with its producer's own way to tell: `fork(hit, other, type)`
 *  is the value taken apart, once, what `hit` makes of its BigInt's bits (an i64, evaluated in place) or `other` of the
 *  value it is else (an f64, free to be read again), an IR of `type`. A read that may miss is one: `ir` itself is then the bits or the miss's atom, which are a BigInt's
 *  bits too, and only a reader that knows the read present takes it as it is. */
export function toldBigint(ir, fork) {
  ir.bigintFork = fork
  return ir
}
const forks = (ir) => typeof ir.bigintFork === 'function'
/** What a fork hands on as it is. */
export const asIs = (v) => v

/** The value of `node`, emitted as `ir`, taken apart (toldBigint): by its producer's way, or by its box. */
export function forkBigint(ir, node, hit, other, type) {
  if (forks(ir)) return ir.bigintFork(hit, other, type)
  if (isBits(ir, node)) return hit(asI64(ir))
  const t = temp('bigV'), v = typed(['local.get', `$${t}`], 'f64')
  return typed(['if', ['result', type], isBigIntBox(['local.tee', `$${t}`, asF64(ir)], t),
    ['then', hit(unboxBigInt(v))], ['else', other(v)]], type)
}
/** The value of `node`, emitted as `ir`, a BigInt in its bits, and the local `flag` set beside it: whether it is one. */
export function flagBigint(ir, node, flag) {
  const set = (is, v) => blockTyped('f64', ['local.set', `$${flag}`, ['i32.const', is]], v)
  return forkBigint(ir, node, (bits) => set(1, fromI64(bits)), (v) => set(0, v), 'f64')
}
/** The value of `node`, emitted as `ir`, kept past what runs next: the steps that take it, whether it is a BigInt (an
 *  i32), its bits (an i64) and the value it is else (an f64). `wrap`: what it passes through unchanged on its way. */
export function holdBigint(ir, node, wrap = asIs) {
  const t = temp('bigV'), f = tempI32('bigF'), value = typed(['local.get', `$${t}`], 'f64')
  const big = typed(['local.get', `$${f}`], 'i32'), told = forks(ir)
  // (one its box tells is kept in it: its bits are read where they are asked)
  const steps = told ? [['local.set', `$${t}`, wrap(flagBigint(ir, node, f))]]
    : [['local.set', `$${t}`, wrap(asF64(taggedBigint(ir, node)))], ['local.set', `$${f}`, isBigIntBox(value, t)]]
  return { steps, big, bits: told ? asI64(value) : unboxBigInt(value), value }
}

// The facts that say what an emitted value's bits are (named, not enumerated: the self-hosted compiler lists no named
// property of an array).
const VALUE_FACTS = ['ptrKind', 'ptrAux', 'srcPtrKind', 'schemaSid', 'valKind', 'bigintRaw', 'bigintBoxed', 'unsigned']
export const sameFacts = (a, b) => VALUE_FACTS.every(k => a[k] === b[k]) && a.bigintFork === b.bigintFork
/** `to`, another read of the value `from` emits, with its facts. */
export function factsOf(from, to) {
  for (const k of VALUE_FACTS) if (from[k] !== undefined) to[k] = from[k]
  return to
}
/** What `wrap` makes of the value `ir`, which it passes on unchanged: with its facts, and with its way to tell its BigInt
 *  wrapped alike, or a consumer that takes it apart would lose what `wrap` adds. A box is made inside the wrap, which may
 *  ask the value it passes on (an escape's test); `any`: one that asks nothing and passes on a value of any type. */
export function passedOn(ir, wrap, any = false) {
  const out = factsOf(ir, wrap(ir))
  return !forks(ir) ? out : toldBigint(out, (hit, other, type) => {
    if (any || hit === boxBigInt) return wrap(ir.bigintFork(hit, other, type))
    const { steps, big, bits, value } = holdBigint(ir, undefined, wrap)
    return blockTyped(type, ...steps, ['if', ['result', type], big, ['then', hit(bits)], ['else', other(value)]])
  })
}
/** The value `ir` behind `steps`, unchanged. */
export const behind = (steps, ir) => passedOn(ir, (v) =>
  typed(['block', ...(v.type === undefined || v.type === 'void' ? [] : [['result', v.type]]), ...steps, v], v.type), true)

// The two forms a place takes a value in.

/** Whether `ir`, the emitted value of `node`, is a BigInt's bits: by its producer's mark, or by the node's type where it is
 *  not read from a place that holds a box. */
const isBits = (ir, node) => ir.bigintRaw === true ||
  ir.bigintBoxed !== true && node !== undefined && valTypeOf(node) === VAL.BIGINT && !readI64MayUnbox(node)
/** The emitted value of `node` as a place of any kind takes it: a BigInt that comes in bits in a box, any other value as it
 *  is. */
export function taggedBigint(ir, node) {
  if (ir == null || ir.bigintBoxed === true) return ir
  if (forks(ir)) return ownBigintBox(ir.bigintFork(boxBigInt, asIs, 'f64'))
  return ctx.plans.bigint && isBits(ir, node) ? boxBigInt(asI64(ir)) : ir
}
/** The emitted value of `node`, a BigInt, as a place that holds bits takes it (an f64): as it comes, or out of its box. */
export const bitsOf = (ir, node) =>
  forks(ir) && ir.bigintBoxed !== true || isBits(ir, node) ? ir : forkBigint(ir, node, fromI64, asIs, 'f64')
/** The bits (i64) of `node`, a BigInt, emitted as `ir`: where it may be missing, a TypeError, for nothing else is made of a
 *  missing one where a BigInt is wanted (7.1.13; 13.15.3 step 5). A value of another kind is its word, which the reader has
 *  told apart. */
export function readI64(node, ir) {
  const misses = ctx.summary?.at(ctx.func.current)?.mayBeNullishExpr(node) === true
  if (!misses && forks(ir) && ir.bigintBoxed !== true) return asI64(ir)
  return forkBigint(ir, node, asIs, misses ? () => throwCodeIR(ERR.BIGINT_UNDEF_MIX, 'i64') : asI64, 'i64')
}
/** The emitted value of `node` as the plain binding `name` holds it. */
export const boundValue = (ir, node, name) => !ir || !holdsBits(name) ? taggedBigint(ir, node) : bitsOf(ir, node)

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

/** A BigInt for certain, never missing: its bits (readI64) say all of it, and are no f64 to compare or test (a negative
 *  one's spell a NaN). */
export const isPresentBigint = (node) => typeof node === 'string' && holdsBits(node) ||
  valTypeOf(node) === VAL.BIGINT && !censusMaybeUndefined(node) && !ctx.summary?.at(ctx.func.current)?.mayBeNullishExpr(node)

/** The result contract of the callable the call `node` reaches: a function's of the program, called by name or as a member
 *  the program index resolves, else the closure's or the closures' the summary names; null for a builtin, an import or a
 *  callee nobody can name. */
export const callContractOf = (node) => {
  if (!Array.isArray(node) || node[0] !== '()') return null
  const callee = node[1], index = ctx.plans.programIndex
  const func = typeof callee === 'string' ? ctx.funcs.map.get(callee)
    : Array.isArray(callee) && callee[0] === '.' && typeof callee[2] === 'string' ? index?.sourceFunctionById(index.resolveMemberSourceId(callee[1], callee[2])) : null
  if (func?.body) return index?.resultContract(func) ?? ctx.summary?.resultContract(func.name) ?? null
  return ctx.summary?.at(ctx.func.current).calleeContract(node) ?? null
}
// A call's result is as its callee's contract hands it back. One through a computed callee comes through the closures' any
// slot, an import's through its any lane; a builtin's (`BigInt(s)`) is bits, a builtin method's by its receiver.
const isTaggedCallResult = (node) => {
  if (!Array.isArray(node) || node[0] !== '()') return false
  const contract = callContractOf(node)
  if (contract) return contract.carrier === CARRIER.BOXED || contract.carrier === CARRIER.ANY
  if (typeof node[1] === 'string') return !ctx.core.emit[node[1]]
  return !(Array.isArray(node[1]) && node[1][0] === '.')
}
const isBoxedMethodResult = (node) => {
  if (!Array.isArray(node) || node[0] !== '()' || !Array.isArray(node[1]) || node[1][0] !== '.') return false
  const view = ctx.summary?.at(ctx.func.current), k = view?.kindOfExpr(node) ?? 0
  if (valTypeOf(node) !== VAL.BIGINT && !hasTag(k, K.BIGINT)) return false
  const receiver = node[1][1], method = node[1][2], recv = valOf(core(view?.kindOfExpr(receiver) ?? 0))
  // a receiver of several kinds answers through an arm each, every arm's answer as a slot holds it (emit/method-dispatch.js)
  if (recv === null) return callContractOf(node) == null
  // (and where a member of the receiver's own may answer in the builtin's place)
  if (recv === VAL.TYPED) return method === 'at' || k !== 0 && tagOf(core(k)) !== K.BIGINT
  if (recv === VAL.ARRAY || recv === VAL.MAP || recv === VAL.HASH) return true
  // a slot that holds a callable answers as a closure does; a class's method is no slot
  if (recv !== VAL.OBJECT || typeof receiver !== 'string') return false
  const sid = view?.sidOf(receiver)
  return sid != null && ctx.schema.list[sid]?.includes(method) === true
}

const isTaggedFlatRead = (node) => { const slot = flatSlotOf(node); return slot != null && !flatSlotRaw(slot.name, slot.key) }
/** Whether `node` is a read of a field whose layout's slot holds a box, and which is not unboxed as it is read
 *  (module/schema.js; every other reader of the slot tells the box by its tag). */
export const isSchemaSlotBigintPossible = (node) =>
  Array.isArray(node) && node[0] === '.' && typeof node[2] === 'string' &&
  (typeof node[1] === 'string'
    // (a literal dissolved into locals owns its slots' carrier, whatever others of its layout hold)
    ? flatSlotOf(node) !== null ? isTaggedFlatRead(node)
      : ctx.schema.slotBigintBoxedAt?.(node[1], node[2]) === true && ctx.schema.slotBigintProvenAt?.(node[1], node[2]) !== true
    // (a receiver that is no name, of several layouts the summary lists: a choice of literals, an inlined argument)
    : ctx.schema.slotBigintBoxedIn?.(node[1], node[2]) === true)
// Whether `node` is a read of an element, or a write whose value is the element's: a typed array's present one is bits,
// any other a slot's.
const isTaggedElemRead = (node) => {
  if (!Array.isArray(node)) return false
  if (node[0] === '=') return isTaggedElemRead(node[1]) || isSchemaSlotBigintPossible(node[1]) || isTaggedFlatRead(node[1])
  if (node[0] !== '[]') return false
  // a flat array's element is a local of the slot's own carrier
  if (flatSlotOf(node)) return isTaggedFlatRead(node)
  const recv = valTypeOf(node[1])
  return recv !== VAL.TYPED || !isPresentNumber(ctx, node[2])
}
// `o['a']` is the field `o.a`, as it is emitted (module/array.js `[]`).
const asField = (node) => {
  const key = Array.isArray(node) && node[0] === '[]' && valTypeOf(node[1]) === VAL.OBJECT ? staticPropertyKey(node[2]) : null
  return key == null ? node : ['.', node[1], key]
}
// A member an accessor answers for: what its getter returns, or what was handed to its setter, as every slot holds one but
// a raw one.
const isTaggedAccess = (node) => Array.isArray(node) && node[0] === '.' && ctx.transform.accessorNames?.has(node[2]) === true &&
  (flatSlotOf(node) ? isTaggedFlatRead(node) : ctx.schema.slotBigintRawAt?.(node[1], node[2]) !== true)

/** Whether `node`'s value comes from a place that holds a BigInt in a box, by the node's own shape: a slot, a call's
 *  result, an accessor's answer. */
export const isTaggedRead = (node) => {
  node = asField(valueSource(node))
  return isSchemaSlotBigintPossible(node) || isBoxedMethodResult(node) || isTaggedElemRead(node) ||
    isTaggedFlatRead(node) || isTaggedCallResult(node) || isTaggedAccess(node)
}
/** Whether the emitted value of `node`, a BigInt that says nothing of itself, may be a box. */
export const readI64MayUnbox = (node) => {
  const source = valueSource(node)
  return typeof source === 'string' ? !holdsBits(source) : isTaggedRead(source)
}
