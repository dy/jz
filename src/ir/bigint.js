/**
 * BigInt carrier boxing — the phase-C representation campaign's box/unbox
 * pairing family (.work/archive/phase-c-unification.md). PTR.BIGINT (layout.js, tag 5)
 * is the representation for an unprovable BigInt flow: an 8-byte cell holding
 * the raw i64 payload, NaN-boxed like every other heap kind. Moved verbatim —
 * same relative order, same conditional structure, same doc comments — this is
 * the file .work/archive/phase-c-unification.md names as load-bearing (readI64's
 * maybeUnboxBigInt-vs-unboxBigInt dispatch, the i64Hex hazard notes elsewhere
 * in ir/pointers.js). No logic touched.
 *
 * @module ir/bigint
 */

import { censusMaybeUndefined, isPresentNumber } from '../kind.js'
import { ctx, err, inc, PTR } from '../ctx.js'
import { VAL } from '../reps.js'
import { valTypeOf } from '../kind.js'
import { BIGINT_REP_BOXED, BIGINT_REP_CLOSED, BIGINT_REP_RAW, REP_EDGE_BOX, REP_EDGE_KEEP, REP_EDGE_REJECT, REP_EDGE_TAG_BOX, REP_EDGE_UNBOX, STORAGE_READ_METHODS, RAW_BIGINT, callContractOf, memberStorageRep, representationActiveMaterializedRep, representationGlobalMayBox, representationProvesBigint, valueSource } from '../compile/representation-plan.js'
import { CARRIER } from '../summary/contract.js'
import { K, hasTag } from '../summary/kind.js'
import { typed } from './tag.js'
import { temp, tempI32, blockTyped } from './locals.js'
import { staticPropertyKey } from '../static.js'
import { mkPtrIR, ptrOffsetIR } from './pointers.js'
import { asF64, asI64, fromI64 } from './numeric.js'
import { flatSlotOf, flatSlotRaw } from '../compile/flat-slots.js'

// === BigInt carrier boxing (.work/archive/carrier-representation-design.md) —
// PTR.BIGINT (layout.js, tag 5) is THE representation for an unprovable
// BigInt flow: an 8-byte cell holding the raw i64 payload, NaN-boxed the
// same way every other heap kind (STRING/OBJECT/…) is. Boxing is
// unconditional (the CARRIER_BOX flag and its JZ_CARRIER_BOX toggle were
// deleted once the boxed arm became the ratified default — genuine
// Number|BigInt unions in real programs make it the lawful semantics, not
// an interim). INVARIANT: any change here must keep "any input program
// legitimately reaching boxing compiles by DEFAULT" (5 banked unprovable
// sites: layout.js's i64Hex bits param, 4 in the watr npm dependency, plus
// subscript's BigInt literal parser via jessie).
//
// The fail-fast diagnostic below is OPT-IN, live-read via
// `JZ_BIGINT_STRICT=1` — for an inference session verifying residual
// unprovable sites are gone; scope it around exactly the compile() call
// that needs it.
export const bigintStrict = () => typeof process !== 'undefined' && process.env?.JZ_BIGINT_STRICT === '1'

/** Strict-mode diagnostic for a RepresentationPlan edge that cannot stay
 *  raw. `kind` names the edge class and `who` its binding or expression. */
export function bigintEraseErr(kind, who) {
  err(`BigInt value at this ${kind} can't be proven a single, uniform kind (${who}) — give it one statically-provable BigInt path for its whole lifetime (arithmetic/comparison between two BigInt operands, a BigInt64Array/BigUint64Array element, or BigInt()/Number() conversion of a provably-typed source) instead of letting it cross through a dynamically-kinded slot.`)
}

/** Materialize a boxed BigInt: alloc an 8-byte cell, store the raw i64
 *  payload, return the NaN-boxed PTR.BIGINT pointer (f64). `i64IR` must
 *  already be the raw i64 bits (asI64'd) — this function only allocates +
 *  stores + tags, the same division of labor as boolBoxIR/allocPtr (callers
 *  own extracting the payload). Retired as a live consequence by Slice 1
 *  (bigintEraseErr above, ir.js's own carrierF64/carrierF64Narrow, emit.js's
 *  coerceArg/return/ternary sites) — kept as a function because
 *  test/pointers.js's __box_bigint/__unbox_bigint test-only intrinsics
 *  (module/core.js) call it directly, unconditionally, bypassing the
 *  fixpoint entirely; not part of THIS slice's deletion surface (Slice 2/3). */
export function boxBigInt(i64IR) {
  inc('__alloc')
  const p = tempI32('bbig')
  return blockTyped('f64',
    ['local.set', `$${p}`, ['call', '$__alloc', ['i32.const', 8]]],
    ['i64.store', ['local.get', `$${p}`], i64IR],
    mkPtrIR(PTR.BIGINT, 0, ['local.get', `$${p}`]))
}

/** Mark emitted f64 IR as a raw BigInt the producer computed in the i64
 *  domain (an arithmetic, bitwise or update emitter that took the BigInt
 *  path): its value is a BigInt whatever the plan's or the kind's own
 *  claim, so a carrier edge on it acts without a kind gate. */
export function rawBigInt(ir) {
  ir.bigintRaw = true
  return ir
}

/** Attach a lazy, branch-aware BOX materializer to emitted f64 IR. Checked
 *  BigInt reads use this because their miss sentinel and one valid i64 value
 *  can have identical bits; boxing the completed expression cannot recover
 *  which branch produced it. Raw consumers can retain the original IR;
 *  consumers needing a tagged value invoke the alternate recipe. */
export function deferBigintBox(ir, materialize) {
  ir.bigintBox = materialize
  return ir
}

/** Resolve a checked producer's branch-aware result before a consumer strips
 *  the annotated IR wrapper through a numeric coercion or local hoist. */
export function materializeDeferredBigint(ir) {
  return ir && typeof ir.bigintBox === 'function' ? ir.bigintBox() : ir
}

/** Recover the raw i64 payload from a boxed BigInt pointer (f64). Safe to
 *  route through the generic forwarding-aware ptrOffsetIR — PTR.BIGINT is
 *  never in FORWARDING_MASK (its cell never grows/relocates), so the chase
 *  is a no-op single load+compare, the same cost every other non-relocating
 *  tag (OBJECT/TYPED/…) already pays there. */
export function unboxBigInt(f64expr) {
  return typed(['i64.load', ptrOffsetIR(f64expr, VAL.BIGINT)], 'i64')
}

/** Apply one frozen RepresentationPlan edge action to a definite BigInt.
 *
 *  UNBOX goes through `maybeUnboxBigInt`, not the unconditional `unboxBigInt`
 *  (range-boundary BOX/UNBOX OOB fix, 2026-08): `action` here is a FIXPOINT
 *  verdict (edgeMaterializable, representation-plan.js), not a runtime fact —
 *  the fixpoint's own doc comments (edgeMaterializable's neighboring
 *  isMaterializedCallProducer/resultForwardsSingleParam slices, Shape #8's
 *  trail) already document that this proof is order-sensitive: a body built
 *  before its callee's own plan has settled can call this with `ir` genuinely
 *  RAW while `action` says UNBOX. `unboxBigInt` trusts its input completely —
 *  `ptrOffsetIR`'s `$__ptr_offset` masks the low 32 bits off WHATEVER i64
 *  it's handed and `i64.load`s there, no tag check, by design (the hot,
 *  every-heap-kind dereference path). A raw BigInt payload's own bits are
 *  exactly as capable of decoding to a garbage address as a corrupted
 *  pointer would be — confirmed live: 0x7fffffffffffffffn / 0xffffffffffffffffn
 *  (i64 max and the 2^64-1 wrapped pattern) both carry 0xFFFFFFFF in their
 *  low 32 bits, so an UNBOX wrongly applied to either (proof says boxed,
 *  runtime value is raw) makes `$__ptr_offset` return an address ~4 GiB out,
 *  and `i64.load` there traps ("memory access out of bounds") in any
 *  realistically-sized instance — not a hypothetical, this is byte-for-byte
 *  what `__unbox_bigint` applied directly to either literal reproduces
 *  (test/pointers.js's own boundary pins, `__box_bigint` first, never hit
 *  this — only a bare, unmatched UNBOX does). Every other BigInt boundary
 *  value in test/pointers.js's own pins (5n, -5n, 0n, i64 min, …) has small
 *  low-32 bits and merely reads/traps-silently-into adjacent heap garbage
 *  instead of a hard trap — same corruption, quieter failure mode, not
 *  safer.
 *
 *  `maybeUnboxBigInt` (already the established answer for every OTHER
 *  not-fully-closed BigInt read in this file/emit.js — readI64's schema-slot
 *  arm, bigIntOperand/bigIntUnary's CONSERVATIVE PAIRING) tags-checks via
 *  `$__ptr_type` first and only dereferences a genuine PTR.BIGINT; a
 *  mis-proven raw value takes the `else` (bits-are-already-the-payload)
 *  branch instead of dereferencing — no trap, and the CORRECT value once the
 *  proof is eventually right elsewhere. One extra `$__ptr_type` call
 *  (an i64 shift+and, already the cheapest primitive in this file) on every
 *  plan-directed UNBOX; BOX is unaffected (a box-side mis-proof double-boxes
 *  a garbage payload — a silent wrong-value bug already tracked separately,
 *  e.g. test/data.js's `.member`-call KNOWN-WRONG pin — never a dereference,
 *  so it cannot trap and is out of this fix's scope). */

// valTypeOf (kind.js) now resolves a `.`-member callee through frozen
// ProgramIndex IDs (the same authority representationActiveMaterializedRep's own
// `()` branch, above, and representation-plan.js's calleeNameOf/
// resolveMemberCallee already consult) — a `.`-member call proves exactly
// as BIGINT here as the equivalent bare-name call always did, so this gate
// needs no separate `.`-member admission path. (An earlier version of this
// fix re-derived the answer from representationActiveMaterializedRep's own
// CARRIER verdict — REP_EDGE_BOX/UNBOX-shaped, call-site-insensitive — as a
// stand-in for "is this proven BigInt"; that mismatched abstraction (a
// carrier-choice fact used as a semantic-kind proof) is what regressed
// watr's float_memory family, see .work/archive/member-callee-binding-write-notes.md.
// valTypeOf asks the plain semantic question directly and needs no proxy.)
export function applyBigintRepresentationAction(ir, node, action) {
  // A checked producer's branch-aware recipe is itself the stronger proof:
  // its outer nullable expression intentionally has no exact valTypeOf kind.
  // KEEP here means "already in the planned representation"; for a deferred
  // producer that planned representation is its tagged alternate, not the raw
  // hot-path IR returned to immediate consumers such as strict comparison.
  if (ir && typeof ir.bigintBox === 'function' &&
      (action === REP_EDGE_KEEP || action === REP_EDGE_BOX || action === REP_EDGE_TAG_BOX || isPlanTaggedBigint(node))) {
    const box = materializeDeferredBigint(ir)
    // (a binding of raw bits takes the producer's own, and unboxes one that makes none, bigIntUnary's by the run)
    return action !== REP_EDGE_UNBOX ? box : box !== ir ? ir : fromI64(maybeUnboxBigInt(asF64(ir)))
  }
  // The edge acts on a BigInt the kind proves, on a carrier the plan itself
  // materialized (edgeMaterializable's ready-producer admission: a join of
  // `typeof v === 'bigint' ? v : BigInt(v)` has no valTypeOf kind, yet its
  // materialized BOXED value must unbox into the RAW binding it initializes,
  // or the binding's raw reads take the box's pointer bits), or on a node
  // the plan's own semantic proves a BigInt (a call whose callee's contract
  // names one, returned by a function with the other carrier).
  if (ir?.bigintRaw !== true && valTypeOf(node) !== VAL.BIGINT && !isPlanTaggedBigint(node) && !isPlanRawBigint(node) &&
      !representationProvesBigint(ctx, node)) return ir
  if (action === REP_EDGE_BOX) return boxBigInt(readI64(node, ir))
  if (action === REP_EDGE_TAG_BOX) return tagBoxBigInt(asF64(ir))
  if (action === REP_EDGE_UNBOX) return fromI64(maybeUnboxBigInt(asF64(ir)))
  return ir
}

/** A value written into the plain binding `name`, in its carrier: the plan's
 *  write edge, and where the plan leaves the binding alone and it may hold
 *  another kind (`let s = 0n` before `s = s + b[i]`, a generic sum that may be a
 *  string), a BigInt boxed, as every generic slot holds one: its raw word would
 *  read as the Number it spells. */
export function applyBindingWriteAction(ir, node, name, action) {
  ir = applyBigintRepresentationAction(ir, node, action)
  // (a value that is a box where it is a BigInt, a generic step's: the binding may hold one)
  if (action === REP_EDGE_REJECT && typeof name === 'string' && ir && typeof ir.bigintBox === 'function') (ctx.func.taggedLocals ??= new Set()).add(name)
  if (action !== REP_EDGE_REJECT || valTypeOf(node) !== VAL.BIGINT || valTypeOf(name) === VAL.BIGINT) return ir
  // (the binding holds a box from here on, whatever the flow calls the name after this write:
  // a reader that takes its raw bits unboxes, and its step reads through the box, isTaggedLocal)
  if (typeof name === 'string') (ctx.func.taggedLocals ??= new Set()).add(name)
  return boxBigInt(readI64(node, ir))
}

/** Box a BigInt whose carrier the plan could not settle: a NaN-box (a box
 *  already, a nullish sentinel of a nullable result) passes as itself, a
 *  plain bit pattern is the raw payload and boxes. The twin of
 *  `maybeUnboxBigInt` for the return edge into a boxed contract
 *  (representation-plan/common.js returnEdgeAction); a raw payload whose
 *  bits spell a NaN is the collision class only a settled carrier closes. */
function tagBoxBigInt(f64expr) {
  const t = temp('tbig')
  return typed(['if', ['result', 'f64'],
    ['f64.ne', ['local.tee', `$${t}`, materializeDeferredBigint(f64expr)], ['local.get', `$${t}`]],
    ['then', ['local.get', `$${t}`]],
    ['else', boxBigInt(['i64.reinterpret_f64', ['local.get', `$${t}`]])]], 'f64')
}

/** Runtime twin of unboxBigInt for a value with no STATIC boxed-or-raw proof
 *  either way (CONSERVATIVE PAIRING — coordinator ruling, see
 *  .work/archive/context-sensitivity-survey.md): tag-checks
 *  the value at runtime via `$__ptr_type` (the same primitive every
 *  registry-aware dynamic reader — $__dyn_get/$__typeof/$__to_num/$__eq's
 *  own PTR.BIGINT arms — already dispatches on) and unboxes through
 *  unboxBigInt's own ptrOffsetIR deref when it IS a real box; otherwise the
 *  f64 bit pattern already IS the raw payload (this slot's write side never
 *  boxes a NUMBER-typed store — module/object.js's storedValue/
 *  storedValueNarrow split — so a non-boxed instance needs no decoding, only
 *  reinterpreting). One memory read either way (`f64expr` teed once, reused
 *  for the tag check and both arms) — cost lands only on the caller's own
 *  choice to invoke this, never on a proven-BIGINT or proven-not-BIGINT
 *  read. Returns i64, matching unboxBigInt's own convention. */
export function maybeUnboxBigInt(f64expr) {
  const t = temp('mbig')
  return typed(['if', ['result', 'i64'],
    isBigIntBox(['local.tee', `$${t}`, materializeDeferredBigint(f64expr)], t),
    ['then', unboxBigInt(['local.get', `$${t}`])],
    ['else', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]], 'i64')
}

/** True iff the f64 carrier holds a PTR.BIGINT box: a NaN-box with that tag.
 *  A raw Number's bits spell any tag (12.0 reads as BIGINT), so the NaN test
 *  comes first. `t` names a temp the value is already teed into; else one is
 *  minted. */
export function isBigIntBox(f64expr, t = null) {
  const get = ['local.get', `$${t ??= temp('bbox')}`]
  const first = f64expr[0] === 'local.tee' ? f64expr : ['local.tee', `$${t}`, f64expr]
  inc('__ptr_type')
  return typed(['i32.and', ['f64.ne', first, get],
    ['i32.eq', ['call', '$__ptr_type', ['i64.reinterpret_f64', get]], ['i32.const', PTR.BIGINT]]], 'i32')
}

/** True iff `node` is a `.prop` read (bare-name receiver only — the same
 *  "structural fallback gets false" scope module/core.js emitSchemaSlotRead's
 *  own doc comment establishes for a chain receiver) of a
 *  schema slot the write-side census observed BIGINT on AND boxes wide
 *  (ctx.schema.slotBigintBoxedAt), but cannot PROVE uniformly BIGINT
 *  (ctx.schema.slotBigintProvenAt — `slotHazarded`'s `pointsTo==='ALL'`
 *  blanket is genuinely load-bearing, not narrowable). INVARIANT: this
 *  read-side gap must stay closed — `readI64`'s own
 *  `typeof node === 'string'` guard structurally
 *  cannot see a `.`-node operand at all, so an arithmetic-core call site
 *  reading a possible-but-unproven schema field via `LAYOUT.NAN_PREFIX_BITS`-
 *  shaped source falls to the naive `asI64` reinterpret without it —
 *  misreading a real box's own NaN-tag bits as the payload. Deliberately
 *  does NOT touch emitSchemaSlotRead's own return value (module/core.js):
 *  that value must stay box-preserving f64 for every OTHER consumer this
 *  same read reaches (the WASM export boundary's host-side generic decode,
 *  $__eq, $__typeof, $__dyn_get) — all already correctly PTR.BIGINT-aware
 *  at the point THEY dereference. Eagerly unboxing at the
 *  read site itself breaks exactly that class: a
 *  plain `export let f = () => obj.bigField` regresses from a correct
 *  BigInt result to NaN once the read pre-decodes the box — this narrower,
 *  readI64-scoped version is required instead. */
export const isSchemaSlotBigintPossible = (node) =>
  Array.isArray(node) && node[0] === '.' && typeof node[2] === 'string' &&
  (typeof node[1] === 'string'
    // (a literal dissolved into locals owns its slots' carrier, whatever others of its layout hold)
    ? flatSlotOf(node) !== null ? isTaggedFlatRead(node)
      : ctx.schema.slotBigintBoxedAt?.(node[1], node[2]) === true && ctx.schema.slotBigintProvenAt?.(node[1], node[2]) !== true
    // (a receiver that is no name, of several layouts the summary lists: a choice of literals, an inlined argument)
    : ctx.schema.slotBigintBoxedIn?.(node[1], node[2]) === true)

/** Emission-tier fact for a local the emitter itself bound from a tagged
 *  carrier: a BigInt/nullish ternary's boxed arm, an inline callback
 *  parameter fed from an array element (module/array/callback.js).
 *  RepresentationPlan owns general carriers; this transient marks the
 *  locals no plan names. */
export const isTaggedLocal = (name) => ctx.func.taggedLocals?.has(name) === true

/** Extract raw i64 bits, unboxing when the plan, the tagged-local fact, or
 *  the schema-slot census says the emitted value is a PTR.BIGINT box. */
export const isPlanTaggedBigint = node =>
  representationActiveMaterializedRep(ctx, node) === (BIGINT_REP_BOXED | BIGINT_REP_CLOSED)
/** The plan holds the value's raw i64 bits (a reassigned raw parameter, whose valType
 *  the body cannot name): a BigInt for certain, unlike a tagged carrier, which may hold a Number. */
export const isPlanRawBigint = node =>
  representationActiveMaterializedRep(ctx, node) === (BIGINT_REP_RAW | BIGINT_REP_CLOSED)

/** A BigInt for certain: of that type and never missing, or one whose raw bits the plan holds. Its bits
 *  (readI64) say all of it; they are no f64 to compare or test (a negative one's spell a NaN). */
export const isPresentBigint = node => valTypeOf(node) === VAL.BIGINT && !censusMaybeUndefined(node) &&
  !ctx.summary?.at(ctx.func.current)?.mayBeNullishExpr(node) || isPlanRawBigint(node)

/** Shared proof gate for consumers that need to distinguish a tagged BigInt
 *  carrier from the raw-i64 path before calling readI64. */
const isBoxedStorageMethodRead = node => {
  if (!Array.isArray(node) || node[0] !== '()' || !Array.isArray(node[1]) ||
      (node[1][0] !== '.' && node[1][0] !== '?.')) return false
  if (valTypeOf(node) !== VAL.BIGINT && !hasTag(ctx.summary?.at(ctx.func.current)?.kindOfExpr(node) ?? 0, K.BIGINT)) return false
  const receiver = node[1][1], method = node[1][2], recv = valTypeOf(receiver)
  if (recv === VAL.TYPED) return STORAGE_READ_METHODS.has(method)
  if (recv === VAL.ARRAY || recv === VAL.MAP || recv === VAL.HASH) return true
  // A schema slot holding a callable crosses the generic closure ABI boxed;
  // class prototype methods are not slots and retain their named raw result.
  if (recv !== VAL.OBJECT || typeof receiver !== 'string') return false
  const sid = ctx.summary?.at(ctx.func.current)?.sidOf(receiver)
  return sid != null && ctx.schema.list[sid]?.includes(method) === true
}

/** A call crosses in its callee's contract carrier: boxed for a boxed one
 *  and, by tag, for one naming no carrier (its return edges box every BigInt
 *  they know of); raw for a raw one. Without a contract: a call through a
 *  computed callee (`T[k]()`) returns through the closure ABI's any slot,
 *  boxed; an import's crosses its any lane boxed; a builtin's (`BigInt(s)`)
 *  is raw, and a builtin method's is its receiver's (isBoxedStorageMethodRead). */
const isTaggedCallResult = node => {
  if (!Array.isArray(node) || node[0] !== '()') return false
  const contract = callContractOf(ctx, node)
  if (contract) return contract.carrier === CARRIER.BOXED || contract.carrier === CARRIER.ANY
  if (typeof node[1] === 'string') return !ctx.core.emit[node[1]]
  return !(Array.isArray(node[1]) && (node[1][0] === '.' || node[1][0] === '?.'))
}

const isTaggedFlatRead = node => { const slot = flatSlotOf(node); return slot != null && !flatSlotRaw(slot.name, slot.key) }

/** An array element is a tagged slot: every element write boxes a BigInt
 *  (the plan's storage-write edge, module/array.js taggedStoredValue), so an
 *  indexed read of any non-typed receiver carries a box, and a write's own
 *  value is the stored carrier. Schema slots (a static key on an object)
 *  own their carrier: isSchemaSlotBigintPossible. */
export const isTaggedElemRead = node => {
  if (!Array.isArray(node)) return false
  if (node[0] === '=') return isTaggedElemRead(node[1]) || isSchemaSlotBigintPossible(node[1]) || isTaggedFlatRead(node[1])
  if (node[0] !== '[]') return false
  // a flat array's element is a local of the slot's own carrier
  const slot = flatSlotOf(node)
  if (slot) return !flatSlotRaw(slot.name, slot.key)
  const recv = valTypeOf(node[1])
  return recv === VAL.TYPED ? !isPresentNumber(ctx, node[2]) : recv !== VAL.OBJECT || staticPropertyKey(node[2]) == null
}

/** A member an accessor answers for: what its getter returns, or what was handed to its setter, tagged as
 *  every slot's value is but a raw one's (representation-plan memberStorageRep). */
const isTaggedAccess = node => Array.isArray(node) && node[0] === '.' && ctx.transform.accessorNames?.has(node[2]) === true &&
  memberStorageRep(ctx, node) !== RAW_BIGINT

/** A name of several kinds that a test proves a BigInt (`typeof v === 'bigint'`): the box every slot of several
 *  kinds holds one in, or the raw bits where the plan settled no carrier for it. */
const isGuardedBigint = name => ctx.func.refinements?.get(name)?.val === VAL.BIGINT && !isPlanRawBigint(name) &&
  ctx.summary?.at(ctx.func.current).valOf(name) !== VAL.BIGINT

/** A module binding a write may have stored a box in (representationGlobalMayBox). */
const isBoxedGlobal = name => ctx.scope.globals.has(name) && representationGlobalMayBox(ctx, name)

/** A value whose BigInt is in a box by where it is read from: a slot, a call's result, an accessor's
 *  answer. Told by the node's own shape, so before the body's plan is built as after. */
export const isTaggedRead = node => {
  // Groups, sequences and assignments forward the final value's storage or call carrier.
  node = valueSource(node)
  return isSchemaSlotBigintPossible(node) || isBoxedStorageMethodRead(node) || isTaggedElemRead(node) ||
    isTaggedFlatRead(node) || isTaggedCallResult(node) || isTaggedAccess(node)
}

export const readI64MayUnbox = node => {
  if (isTaggedRead(node)) return true
  node = valueSource(node)
  return (typeof node === 'string' && (isTaggedLocal(node) || isBoxedGlobal(node) || isGuardedBigint(node))) || isPlanTaggedBigint(node)
}

export function readI64(node, emitted) {
  if (emitted && typeof emitted.bigintBox === 'function')
    return maybeUnboxBigInt(materializeDeferredBigint(emitted))
  if (readI64MayUnbox(node))
    // maybeUnboxBigInt, not unboxBigInt (range-boundary BOX/UNBOX OOB fix,
    // 2026-08 — the same fix already applied to applyBigintRepresentationAction's
    // UNBOX arm above and to emit.js's coerceArg): isPlanTaggedBigint's verdict
    // is representationActiveMaterializedRep's own FIXPOINT proof (edgeMaterializable),
    // not a runtime fact — order-sensitive by the same mechanism those two
    // call sites' doc comments already document, so a body built (or, under
    // self-host, a KERNEL BUILT from source containing an order-hazardous
    // consumer of this same fixpoint elsewhere — traced live, see
    // .work/archive/todo.md's selfhost-fixpoint-divergence entry) before this proof
    // has genuinely settled can reach here with `node` truly RAW while the
    // verdict claims BOXED. unboxBigInt trusts its input completely and
    // dereferences unconditionally; maybeUnboxBigInt tag-checks first and
    // only dereferences a genuine PTR.BIGINT, falling back to the bits-are-
    // already-the-payload reinterpret otherwise — this was the one remaining
    // unguarded isPlanTaggedBigint-consuming call site of the three.
    return maybeUnboxBigInt(emitted)
  return asI64(emitted)
}
