/**
 * compoundAssign plus the =/+=/-=/*=//=/%=/**=/&=/|=/^=/>>=/<<=/>>>=/||=/&&=/??= emitter properties.
 *
 * @module compile/emit/assignment
 */

import { ctx, err, inc } from '../../ctx.js'
import { isReassigned } from '../../ast.js'
import {
  applyBindingWriteAction, asF64, asI32, boxBigInt, f64rem, fromI64, isBoundName, isConst, isNullish, isNullishLit, readI64, readVar, temp, throwTypeErrorIR, toNumF64, toStrI64, truthyIR, typed, writeVar,
} from '../../ir.js'
import { hasAmbiguousBoolMerge, valTypeOf, boolTagged, isPresentNumber } from '../../kind.js'
import { VAL, repOf, builderCapacity } from '../../reps.js'
import { numericConstruction } from '../numeric-arrays.js'
import { intExprRange } from '../../static.js'
import { wholeKey, typedIdxProven } from '../../type.js'
import { emitElementAssign, emitPropertyAssign } from '../emit-assign.js'
import { withInitializerScope } from '../flow-state.js'
import {
  REP_EDGE_BOX, representationBindingWriteAction, representationCompoundAssignAction,
} from '../representation-plan.js'
import { plannedTypedStorageCtor } from '../typed-storage-plan.js'
import { I64_ARITH_OP, bigIntDivIR, bigIntDomainsCanMix, bigIntOperand, bigintMixReject } from './bigint.js'
import { emit, emitIdentitySafe, boolCarrier, toBool, markInstrumented, whereNew, withEscapeFlag, siteFlag, bindingStore, keptAs, evaluatedFirst, buildPlace } from './dispatch.js'
import { emitArrayViewDef } from '../array-view.js'
import { runsAccessor, runsConversion } from '../../evaluation-effects.js'
import { isSideEffectFree, wrapsOf, writesNothing } from './shared.js'
import { stripCanon } from './arithmetic.js'
import {
  addBoundedFaithful, addFitsI32, addRangeFitsI32, mulBoundedFaithful, mulFitsI32, mulRangeFitsI32, subRangeFitsI32,
} from './i32-bounds.js'


// Updates evaluate effectful receivers/keys and ToPropertyKey once, before
// GetValue and the RHS. Both read and write use that reference. Plain writes
// leave key coercion to the store, after the RHS. Primitive keys keep their
// index representation; temps retain the receiver's type/layout facts.
const implicitEffect = (n, view) => {
  if (!Array.isArray(n)) return false
  if (runsAccessor(view, n, true) || runsConversion(view, n, true)) return true
  for (let i = 1; i < n.length; i++) if (implicitEffect(n[i], view)) return true
  return false
}
const effectful = (n) => Array.isArray(n) && (!isSideEffectFree(n) || implicitEffect(n, ctx.summary?.at(ctx.func.current)))
// An effect that may write what a reference beside it reads, its receiver's binding or a name of its key:
// a call of Math's pure functions is none (`out[i] += Math.sin(ph)`, a key the plan wrote with `Math.imul`).
const disturbs = (n) => Array.isArray(n) && (!writesNothing(n) || implicitEffect(n, ctx.summary?.at(ctx.func.current)))
const NUMBER_KEY_OPS = new Set(['+', '-', '*', '/', '%', 'u+', 'u-', '~', '|', '&', '^', '<<', '>>', '>>>'])
// These expressions cannot call user code or observe memory. Their private
// operands keep the same values across the RHS, so saving the key adds no work.
function stableNumberKey(node, rhs) {
  if (typeof node === 'string') return isPresentNumber(ctx, node) &&
    (isConst(node) || isBoundName(node) && !ctx.func.boxed?.has(node)) && !isReassigned(rhs, node)
  if (!Array.isArray(node)) return false
  if (node[0] == null) return typeof node[1] === 'number'
  if (!NUMBER_KEY_OPS.has(node[0])) return false
  for (let i = 1; i < node.length; i++) if (!stableNumberKey(node[i], rhs)) return false
  return true
}
function stagedReference(name, update = true, rhs) {
  if (!Array.isArray(name) || (name[0] !== '.' && name[0] !== '[]')) return null
  const pre = [], held = []
  let writeback = null
  const view = ctx.summary?.at(ctx.func.current)
  const stage = (node, tag, always = false, key = false) => {
    // Primitive literals keep the same value across all operand effects.
    if (Array.isArray(node) && (node[0] == null || node[0] === 'str')) return node
    // User code cannot replace an uncaptured private binding. Keep its
    // original index/receiver proofs unless an operand itself writes it.
    // Scalar-replaced records remain bound through their field locals only.
    if (always && !key && typeof node === 'string' &&
        (isConst(node) || (isBoundName(node) || ctx.func.flatObjects?.has(node)) && !ctx.func.boxed?.has(node)) &&
        !isReassigned(rhs, node) && !(name[0] === '[]' && isReassigned(name[2], node))) always = false
    if (always && !key && tag === 'key' && stableNumberKey(node, rhs)) always = false
    if (!always && !effectful(node)) return node
    // Staging a host field's copied container also retains its owner. The
    // eventual store must write back to that owner, even if the RHS replaces
    // the original binding. Preserve the ordinary reference evaluation order.
    if (tag === 'ref' && name[0] === '[]' && Array.isArray(node) &&
        node[0] === '.' && typeof node[2] === 'string' && valTypeOf(node[1]) == null) {
      const owner = stage(node[1], 'owner', true), spelled = ['.', owner, node[2]]
      keptAs(node, spelled)
      node = spelled
      writeback = [owner, node[2]]
    }
    const h = temp(tag)
    // A named receiver read before the right side: a store that grows the
    // array moves its storage, and the binding, where it still names the old
    // block, follows it with the temp (emit-assign.js persistBindingPtr).
    if (tag === 'ref' && typeof node === 'string' && !ctx.func.flatObjects?.has(node)) (ctx.func.stagedBindings ??= new Map()).set(h, node)
    // A Boolean beside a Number is held as itself, of no one kind: as a key
    // it names a property (`W[c ? true : i] = v`), where its number names an element.
    const merge = hasAmbiguousBoolMerge(node)
    const vt = merge ? null : valTypeOf(node)
    if (vt) {
      const k = ctx.summary?.at(ctx.func.current).kindOfExpr(node)
      ctx.func.localValTypesOverlay.set(h, k != null && ctx.summary.valOfKind(k) === vt ? k : vt)
    }
    const ctor = vt === VAL.TYPED ? plannedTypedStorageCtor(ctx, node) : null
    if (ctor) (ctx.func.localTypedElemsOverlay ||= new Map()).set(h, ctor)
    const sid = vt === VAL.OBJECT ? ctx.summary?.at(ctx.func.current).objectSidOfExpr(node) : null
    // the transient channel ctx.schema.idOf and class dispatch read first: a class instance held here keeps its class
    if (sid != null) (ctx.func.refinements ??= new Map()).set(h, { schemaId: sid, notNullish: ctx.summary.at(ctx.func.current).mayBeNullishExpr(node) === false })
    // (one of a few shapes: the store through the temp takes the slot of the shape a guard proves, emit-assign.js shapesOf)
    else if (vt === VAL.OBJECT) { const shapes = ctx.summary?.at(ctx.func.current).shapesOfExpr(node); if (shapes?.length) (ctx.func.refinements ??= new Map()).set(h, { shapes }) }
    let range = vt === VAL.NUMBER ? intExprRange(node) : null
    const len = tag === 'key' && valTypeOf(recv) === VAL.TYPED
      ? ctx.func.typedLen?.get(name[1]) ?? ctx.scope.globalTypedLen?.get(name[1]) ?? repOf(name[1])?.arrayLen : null
    const extent = len > 0 && typedIdxProven(name[1], node, name) ? len : null
    const value = merge ? emitIdentitySafe(node) : emit(node)
    // A captured Number keeps its actual carrier and current hull. Staging
    // fixes the value before later operand effects; it must not erase the
    // integer/extent proof that already justified the original expression.
    const boundedWord = tag === 'key' && range && range[0] >= -2147483648 && range[1] <= 2147483647 &&
      isPresentNumber(ctx, node) && wholeKey(node)
    const word = vt === VAL.NUMBER && !key && (value.type === 'i32' && value.ptrKind == null || boundedWord)
    if (word) {
      ctx.func.locals.set(h, 'i32')
      // An occurrence can have a tighter hull than its counter's lifetime
      // (postincrement includes the terminal value). The saved old key keeps
      // that fixed-extent fact even when the source counter has advanced.
      if (extent != null)
        range = [Math.max(0, range?.[0] ?? 0), Math.min(extent - 1, range?.[1] ?? extent - 1)]
      if (range || value.unsigned)
        (ctx.func.refinements ??= new Map()).set(h, { rlo: range?.[0], rhi: range?.[1], unsigned: !!value.unsigned })
    }
    pre.push(['local.set', `$${h}`, word ? asI32(value) : asF64(value)])
    // GetValue rejects a nullish base after evaluating the key expression,
    // but before invoking that key's conversion hooks.
    if (key && ctx.summary?.at(ctx.func.current).mayBeNullishExpr(recv) !== false &&
        !(typeof recv === 'string' && repOf(recv)?.ptrKind != null))
      pre.push(['if', isNullish(asF64(emit(recv))), ['then', ['drop', throwTypeErrorIR()]]])
    if (key && vt) {
      pre.push(['local.set', `$${h}`, ['f64.reinterpret_i64', toStrI64(node, typed(['local.get', `$${h}`], 'f64'))]])
      ctx.func.localValTypesOverlay.set(h, VAL.STRING)
    }
    if (key && !vt) {
      // Unknown keys retain primitive payloads (including symbol atoms).
      // Only an object can run user code during ToPropertyKey.
      inc('__is_object', '__to_key')
      const bits = ['i64.reinterpret_f64', ['local.get', `$${h}`]]
      pre.push(['if', ['call', '$__is_object', bits], ['then',
        ['local.set', `$${h}`, ['f64.reinterpret_i64', ['call', '$__to_key', bits]]]]])
    }
    // The temp holds the value of `node`: the summary answers for it what it answers for the
    // expression (summary/query.js alias), a field's slot read through it as through the receiver.
    // A key is converted where it is staged, and is no longer what its expression reads.
    if (!key && view) { view.alias(h, node, false); held.push(h) }
    return h
  }
  const keyKind = name[0] === '[]' ? valTypeOf(name[2]) : null
  const coercingKey = update && name[0] === '[]' && (keyKind == null ||
    ![VAL.NUMBER, VAL.STRING, VAL.BOOL, VAL.BIGINT].includes(keyKind))
  const rhsEffect = disturbs(rhs) || !update && runsConversion(ctx.summary?.at(ctx.func.current), ['=', name, rhs], true)
  // A key with an effect may reassign the receiver's binding: the receiver is
  // taken first, whatever it is. A key with a call in it is held for the call's
  // cost, whatever the call.
  const keyDisturbs = name[0] === '[]' && (coercingKey || disturbs(name[2]))
  const keyHeld = name[0] === '[]' && (keyDisturbs || rhsEffect || effectful(name[2]))
  // Read-modify-write uses the same container for GetValue and PutValue.
  // Even a syntactically plain field can invoke a host getter at runtime.
  // (the staging's own emits leave the write's expectation as they found it: the
  // store reads it next, and `(t[i++] = 1) > 0` takes the assignment's value)
  const expect = ctx.func._expect
  const recv = stage(name[1], 'ref', keyDisturbs || rhsEffect || update && Array.isArray(name[1]))
  const key = keyHeld ? stage(name[2], 'key', coercingKey || rhsEffect, coercingKey) : name[2]
  ctx.func._expect = expect
  if (writeback) (ctx.func.externalFieldRefs ??= new Map()).set(recv, writeback)
  return pre.length ? { ref: [name[0], recv, key], pre, held } : null
}
const afterStaging = (pre, out) => out?.type ? typed(['block', ['result', out.type], ...pre, out], out.type) : ['block', ...pre, ...(out ? [out] : [])]
export const putReference = (ref, value, source = ref) => ref[0] === '[]'
  ? emitElementAssign(ref[1], ref[2], value, source) : emitPropertyAssign(ref[1], ref[2], value)
// The write through a staged reference, after the staging's own statements.
const staged = (name, update, rhs, write) => {
  const s = stagedReference(name, update, rhs)
  if (!s) return null
  // (a temp's name recurs across the bodies a scope covers: its alias ends with the write)
  try { return afterStaging(s.pre, write(s.ref)) }
  finally { const view = ctx.summary?.at(ctx.func.current); for (const h of s.held) view?.unalias(h) }
}
/** Lower a compound member write through its staged reference: `build` receives the reference to read and write. */
export function throughReference(name, rhs, build) {
  return staged(name, true, rhs, build) ?? build(name)
}
/** `ref op= val` as `ref = ref op val`: the rebuilt binary keeps the plan's
 *  compound identity, so its BigInt arm is boxed for the tagged slot it
 *  lands in (representationComputedExprAction). */
const memberCompound = (op, name, val) => throughReference(name, val, ref => {
  const bin = [op, ref, val]
  ctx.plans.compoundOf.set(bin, ref)
  return putReference(ref, bin)
})

/** Compound assignment: read → op → write back (via readVar/writeVar).
 *  `arithOp` (one of '+' '-' '*' '/' '%') is the base symbol for BigInt routing.
 *  Bitwise assignments use the ordinary binary/assignment lowering. */
function compoundAssign(name, val, f64op, i32op, arithOp) {
  if (typeof name === 'string' && isConst(name)) err(`Assignment to const '${name}' — const bindings can't be reassigned after initialization; declare it with let instead`)
  const void_ = ctx.func._expect === 'void'
  // BigInt target/operand: route through the SAME i64 arithmetic the spelled-out
  // binary form uses (asI64 both sides, i64.<op>, fromI64) — see e.g. binary '+'
  // below (asI64(emit(a)), i64.add, fromI64). The f64 path further down silently
  // rounds away magnitude ≥ 2^53 for a proven-BIGINT accumulator: `n += 1n` on a
  // large n was a no-op (f64.add(n, 1) == n once n exceeds f64's integer precision).
  // bigintMixReject keeps the same TypeError-on-provable-mix contract the binary
  // op enforces (`n += 1` on a BigInt n throws in JS, not silently masks to 0).
  // A target or operand whose BigInt domain is known at runtime alone (a
  // tagged local beside a BigInt literal): the binary form's joint dispatch
  // decides, throwing on a Number beside a BigInt, and the compound identity
  // boxes the BigInt arm on the way back (`value -= 4n` on a Number|BigInt
  // local ran i64 arithmetic on the Number's bits).
  // (as where the binding's conversion may run a valueOf ahead of what the right runs: the binary
  // form evaluates both operands before it converts either, emit/dispatch.js evaluatedFirst)
  if (arithOp && typeof name === 'string' && (bigIntDomainsCanMix(name, val, true) || evaluatedFirst([arithOp, name, val]))) {
    const bin = [arithOp, name, val]
    ctx.plans.compoundOf.set(bin, name)
    return emit(['=', name, bin])
  }
  if (arithOp && (valTypeOf(name) === VAL.BIGINT || valTypeOf(val) === VAL.BIGINT)) {
    bigintMixReject(`${arithOp}=`, name, val)
    // `name` is always a bare identifier here — censusMaybeUndefined never fires
    // true for it (that predicate only matches `.`/`[]`/`.get()` AST shapes), so
    // readVar(name) stays the plain raw path; only `val` (the RHS, which CAN be a
    // dict/Map maybeUndefined read) needs bigIntOperand's runtime guard.
    const left = readI64(name, readVar(name)), right = bigIntOperand(val)
    const rawBits = arithOp === '/' || arithOp === '%'
      ? bigIntDivIR(arithOp, left, right) : [`i64.${I64_ARITH_OP[arithOp]}`, left, right]
    // Shape #6 emission companion: this op always computes a FRESH raw i64
    // result (readI64 unboxed the input, i64.<op> ran) — when `name` is
    // plan-materialized BOXED, that raw result must be boxed before it lands
    // back in name's storage slot, or the next plan-aware read (readI64's
    // own isPlanTaggedBigint arm) misreads its raw i64 bits as a box
    // pointer. representationBindingWriteAction can't be reused here: it
    // keys off the AST node collectDefs recorded as this def's rhs (the
    // whole compound node), which this handler never receives — only
    // `name`/`val`. representationCompoundAssignAction is the name-keyed
    // twin (source is always RAW_BIGINT here, by construction — so the
    // action is only ever KEEP/BOX/REJECT, never UNBOX; applied directly
    // rather than through applyBigintRepresentationAction's valTypeOf(node)
    // gate, which would wrongly veto on a proven-bigint LITERAL operand
    // paired with a not-yet-proven `name`, per bigintMixReject's own
    // asymmetric OR guard just above).
    return writeVar(name,
      representationCompoundAssignAction(ctx, name) === REP_EDGE_BOX ? boxBigInt(rawBits) : fromI64(rawBits),
      void_)
  }
  const va = readVar(name)
  // A quotient is the binary operator's, written back: its forms (a multiplication by a divisor's
  // exact reciprocal) are that emitter's (emit/arithmetic.js), where a division stood here.
  if (arithOp === '/') {
    const bin = ['/', name, val]
    ctx.plans.compoundOf.set(bin, name)
    return emit(['=', name, bin], ctx.func._expect)
  }
  const vb = emit(val)
  // Peel f64.convert_i32_s/u when va is i32 — typed-array integer reads wrap their
  // i32.load in convert_i32_* by default, but the i32 arithmetic path can use the
  // raw i32 directly (eliminates per-iter widen + saturating-trunc roundtrip on
  // hot accumulator loops like `let s = 0; for (...) s += i32arr[i]`).
  let vbi = vb
  if (i32op && va.type === 'i32' && vb.type !== 'i32' &&
      Array.isArray(vb) && (vb[0] === 'f64.convert_i32_s' || vb[0] === 'f64.convert_i32_u')) {
    const inner = vb[1]
    vbi = Array.isArray(inner) ? typed(inner, 'i32') : inner
  }
  // INVARIANT: this admission needs the magnitude gate —
  // worse than the old (already-unsound) mulFitsI32, which needed at least one
  // bound. `name op= val` desugars to the exact binary-op arithmetic below, so
  // it must pass the SAME bilateral-bound proof the binary `+`/`-`/`*` operators
  // now require (addFitsI32/mulFitsI32 + their typed-magnitude/AST-range twins,
  // reused verbatim — no second bound tracker). Matters when this compound-
  // assign's OWN result crosses to a DIFFERENT (non-i32) consumer as a VALUE
  // (`y = (x *= huge)` with y f64-typed) — an unfaithfully-wrapped i32 result
  // would be trusted at THAT boundary the same way a bare `return` trusts one
  // (fixed alongside this at narrowI32Results, narrow.js). Value-neutral for
  // the common "write straight back into x's own i32 storage" case either way
  // (ir.js `writeVar` now coerces via `toI32`, which recovers the identical
  // wrapped result through narrowI32 when this gate falls to the f64 arm).
  // `%` is inherently sound on this path, so it stays ungated.
  const compoundFitsI32 = arithOp === '*' ? (mulFitsI32(va, vbi) || mulBoundedFaithful(va, vbi) || mulRangeFitsI32(name, val))
    : arithOp === '+' ? (addFitsI32(va, vbi) || addBoundedFaithful(va, vbi) || addRangeFitsI32(name, val))
    : arithOp === '-' ? (addFitsI32(va, vbi) || addBoundedFaithful(va, vbi) || subRangeFitsI32(name, val))
    : true
  if (i32op && va.type === 'i32' && vbi.type === 'i32' && compoundFitsI32)
    return writeVar(name, i32op(va, vbi), void_)
  // Both operands coerce like '+' operands: toNumF64 folds a checked read's
  // UNDEF miss arm to canonical NaN and ToNumber-coerces non-numeric carriers,
  // while proven-NUMBER values pass through unchanged (asF64 identity — hot
  // accumulators pay nothing). A bare asF64 carries a sentinel payload through
  // f64 arithmetic to the boundary (decoded back as `undefined`; JS: NaN) —
  // `s += a[i]` and `let u; s += u` are accumulator shapes the binary '+'
  // emitter never sees. An operand's NaN guard (sqrt, min, max, negation) is dead
  // under +, −, × and ÷ as it is in the binary forms: the operation carries the NaN
  // on and is guarded where its own result escapes (`s += Math.sqrt(x)`).
  const unguard = arithOp !== '%' ? stripCanon : (v) => v
  return writeVar(name, f64op(asF64(unguard(toNumF64(name, va))), asF64(unguard(toNumF64(val, vb)))), void_)
}
export const assignmentOps = {
  // === Assignment ===

  '=': (name, val) => {
    if (typeof name === 'string' && isConst(name)) err(`Assignment to const '${name}' — const bindings can't be reassigned after initialization; declare it with let instead`)
    // A member write takes its reference once, before the RHS: the element
    // store emits the receiver in more than one position (the address, the
    // bounds guard), and a member's `++`/`--` (prepare: `m = m ± 1`, `+1`/`-1`
    // an op of its own; a plan rewrite may have copied the reference) reads
    // and writes through the same reference.
    if (Array.isArray(name) && (name[0] === '[]' || name[0] === '.')) {
      const update = Array.isArray(val) && (val[0] === '+1' || val[0] === '-1')
      const out = staged(name, update, val, ref => putReference(ref, update ? [val[0], ref] : val, name))
      if (out) return out
    }
    if (Array.isArray(name) && name[0] === '[]') return emitElementAssign(name[1], name[2], val, name)
    if (Array.isArray(name) && name[0] === '.')  return emitPropertyAssign(name[1], name[2], val)
    if (Array.isArray(name) && name[0] === '__raw_prop')  return emitPropertyAssign(name[1], name[2], val, true)   // the accessor probe's plain-store arm
    if (typeof name !== 'string') err(`Assignment to non-variable: ${JSON.stringify(name)} — jz assigns to a plain variable, obj.prop, or arr[i] only`)
    // An array slice view keeps its array and a range (compile/array-view.js).
    if (ctx.func.arrayViews?.has(name)) {
      const def = ctx.func._expect === 'void' ? emitArrayViewDef(name, val, { emit, toBool }) : (ctx.func.arrayViews.delete(name), null)
      if (def) return typed(['block', ...def], 'void')
    }
    const tagged = boolTagged(name)
    if (isNullishLit(val)) (ctx.func.maybeNullish ??= new Set()).add(name)   // null-flow: later arithmetic on this var coerces
    const void_ = ctx.func._expect === 'void'
    // `name = name + …` over a plain binding is an append of the binding's build: the
    // buffer is the binding's alone while no other reader holds its value
    // (compile/string-builder.js seals every read that could keep it).
    const selfAccum = Array.isArray(val) && val[0] === '+' && val[1] === name && buildPlace(name)
    // Literal reassignment adopts the same settled layout as declaration.
    // Without the target, a reordered literal allocates its own schema while
    // subsequent binding reads still use the planned field offsets.
    const objectLiteral = Array.isArray(val) && val[0] === '{}'
    let ev
    if (objectLiteral) ctx.schema.targetStack.push({ name, active: true })
    // (a literal the binding's function then builds takes the build's room, as a declared builder's does: dispatch.js)
    const reserved = Array.isArray(val) && val[0] === '[' && builderCapacity(name) != null
    try { ev = reserved ? numericConstruction(val, ctx.core.emit['[capacity'](name, val.slice(1), val)) : withInitializerScope(selfAccum ? name : null, wrapsOf(name, val), () => tagged && hasAmbiguousBoolMerge(val) ? emitIdentitySafe(val) : emit(val)) }
    finally { if (objectLiteral) ctx.schema.targetStack.pop() }
    const repAction = representationBindingWriteAction(ctx, name, val)
    ev = applyBindingWriteAction(ev, val, name, repAction)
    ev = boolCarrier(name, val, ev)
    return writeVar(name, ev, void_, val)
  },

  // Compound assignments: read-modify-write with type coercion
  '+=': (name, val) => {
    const expect = ctx.func._expect
    // A member: the same binary and write lowering through the reference, evaluated once.
    if (typeof name !== 'string') return memberCompound('+', name, val)
    // String concatenation: desugar to name = name + val (+ handler knows about strings).
    // Also desugar when either side has unknown type — the `+` operator picks runtime
    // string/numeric dispatch (`__is_str_key`); compoundAssign would force f64.add and
    // silently corrupt string concatenations through unknown-typed values. The rebuilt
    // node keeps the plan's compound identity (ctx.plans.compoundOf) so a tagged
    // binding's BigInt arm is boxed on the way back.
    const vt = typeof name === 'string' ? valTypeOf(name) : null
    const vtB = valTypeOf(val)
    if (vt === VAL.STRING || vtB === VAL.STRING || ((vt == null || vtB == null) && ctx.core.stdlib['__str_concat'])) {
      const sum = ['+', name, val]
      ctx.plans.compoundOf.set(sum, name)
      // (a statement stays one, as the spelled-out assignment is: nothing is made to be dropped,
      // and a module binding's append is asked of the binding, dispatch.js emitSite)
      return emit(['=', name, sum], expect)
    }
    return compoundAssign(name, val, (a, b) => typed(['f64.add', a, b], 'f64'), (a, b) => typed(['i32.add', a, b], 'i32'), '+')
  },
  ...Object.fromEntries([
    ['-=', 'sub'], ['*=', 'mul'],
  ].map(([op, fn]) => [op, (name, val) => {
    const sym = op.slice(0, -1)
    if (typeof name !== 'string') return memberCompound(sym, name, val)
    return compoundAssign(name, val,
      (a, b) => typed([`f64.${fn}`, a, b], 'f64'),
      (a, b) => typed([`i32.${fn}`, a, b], 'i32'),
      sym
    )
  }])),
  // (a quotient of Numbers is the binary operator's, written back: compoundAssign)
  '/=': (name, val) => typeof name !== 'string' ? memberCompound('/', name, val) : compoundAssign(name, val, null, null, '/'),
  '%=': (name, val) => {
    if (typeof name !== 'string') return memberCompound('%', name, val)
    return compoundAssign(name, val, f64rem, (a, b) => typed(['i32.rem_s', a, b], 'i32'), '%')
  },
  // `**` is always f64 (and has its own const-exponent lowering) — full desugar.
  '**=': (name, val) => throughReference(name, val, ref => emit(['=', ref, ['**', ref, val]])),

  // Prepare writes a bare binding's as `x = x | v`; a pass after it can make one
  // again (a record's field held in a local: `o.n |= v`), which is that same
  // assignment. Member assignments share the binary operation and write path,
  // not a second i64 gate.
  ...Object.fromEntries(['&=', '|=', '^=', '<<=', '>>=', '>>>='].map(op => [op, (name, val) => {
    const sym = op.slice(0, -1)
    if (typeof name !== 'string') return memberCompound(sym, name, val)
    const bin = [sym, name, val]
    ctx.plans.compoundOf.set(bin, name)
    return emit(['=', name, bin])
  }])),

  // Logical compound assignments: a ||= b → a = a || b, a &&= b → a = a && b
  // Logical/nullish compound assignments: read → check → conditionally write
  // For complex LHS (obj.prop, arr[i]): emit as check(read(lhs)) ? write(lhs, val) : read(lhs)
  ...Object.fromEntries(['||=', '&&=', '??='].map(op => [op, (name, val) => {
    // An escape site (emit/dispatch.js) raises its flag in the arm that assigns.
    const site = ctx.plans.escapeFlag && ctx.plans.escapeSites?.has(ctx.error.node) ? ctx.error.node : null
    if (site) markInstrumented(site)
    // A member: read, test, and write through the reference, evaluated once.
    if (typeof name !== 'string') {
      const baseOp = op.slice(0, -1) // '||', '&&', '??'
      return throughReference(name, val, ref => {
        const assign = ['=', ref, val]
        if (site) { ctx.plans.escapeSites.add(assign); (ctx.plans.siteOrigin ??= new WeakMap()).set(assign, ctx.plans.siteOrigin?.get(site) ?? site) }
        return emit([baseOp, ref, assign])
      })
    }
    if (isConst(name)) err(`Assignment to const '${name}' — const bindings can't be reassigned after initialization; declare it with let instead`)
    const void_ = ctx.func._expect === 'void'
    const t = temp()
    const va = readVar(name)
    // Condition: ||= → truthy check, &&= → truthy check, ??= → nullish check
    const lhs = typed(['local.tee', `$${t}`, asF64(va)], 'f64')
    const cond = op === '??=' ? isNullish(lhs) : truthyIR(lhs)
    // &&= and ??= assign when cond is true (truthy / nullish); ||= assigns when cond is false
    const assigned0 = asF64(bindingStore(name, val))
    const asked = site && ctx.plans.siteAsked?.has(ctx.plans.siteOrigin?.get(site) ?? site)
    const assigned = !site ? assigned0 : asked ? whereNew(assigned0, siteFlag(site, name)) : withEscapeFlag(assigned0, siteFlag(site, name))
    const [thenExpr, elseExpr] = op === '||='
      ? [['local.get', `$${t}`], assigned]
      : [assigned, ['local.get', `$${t}`]]
    const result = typed(['if', ['result', 'f64'], cond, ['then', thenExpr], ['else', elseExpr]], 'f64')
    // Write back — writeVar owns the cell/global/local discipline INCLUDING the
    // i32-narrowed-cell width (a direct f64.store here desynced narrowed cells).
    return writeVar(name, result, void_)
  }])),

}
