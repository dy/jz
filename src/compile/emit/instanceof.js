/**
 * The whole instanceof family: foldInstanceof, INSTANCEOF_TAG, emitTagInstanceof, typedCtorNameOf, emitTypedInstanceof, emitErrorInstanceof, emitInstanceof. Single consumer: comparisons.js's 'instanceof' property.
 *
 * @module compile/emit/instanceof
 */

import { ERR_CLASS_NAMES } from '../../../err-codes.js'
import {
  TYPED_ELEM_NAMES, TYPED_ELEM_VIEW_FLAG, DATA_VIEW_FLAG, encodeTypedElemAux,
} from '../../../layout.js'
import { PTR, ctx, inc, err, setLinkDemand } from '../../ctx.js'
import { asF64, asI64, emitNum, isPureIR, boxedPtrTypeEq, temp, typed } from '../../ir.js'
import { valTypeOf } from '../../kind.js'
import { K, hasTag, tagsOf, bitOf, NULL_BITS } from '../../summary/kind.js'
import { VAL, repOf } from '../../reps.js'
import { plannedTypedStorageInfo } from '../typed-storage-plan.js'
import { emit } from './dispatch.js'
import { storedValue } from '../../bridge.js'
import { classInstanceof, isOneLayout, valueInstanceof } from './class-dispatch.js'
import { isBrand } from '../../ast.js'
import { hasExternalIngress } from '../func-exports.js'


// === instanceof (.work/archive/todo.md §deletion-sweep §4) ===
// Both source modes preserve native instanceof tests for the same emitter.
// Prepare validates the constructor identity before this dispatch.

/** Fold `a instanceof X` to a compile-time-known boolean while still evaluating `a`
 *  for any side effects (dropping a *value* the language spec still requires to be
 *  computed is unsound — `[sideEffect()] instanceof Array` must run sideEffect()).
 *  Same idiom as tryIntDivTrunc's constant-divisor-zero fold above: '(drop va)' then
 *  the constant, wrapped in a result-block; skipped entirely when `va` is already
 *  proven pure (a bare literal array/collection/typed-array construction has no
 *  effect to preserve, so the fold costs zero extra bytes — the acceptance bar this
 *  slice's "no runtime dispatch emitted" pin checks). */
const foldInstanceof = (va, bool) =>
  isPureIR(va) ? emitNum(bool ? 1 : 0)
    : typed(['block', ['result', 'i32'], ['drop', va], ['i32.const', bool ? 1 : 0]], 'i32')

// Array/Map/Set/ArrayBuffer: single-tag predicates. valTypeOf already resolves every
// literal/constructor shape that proves these kinds (VT['[']=ARRAY, CALLEE_VAL['new.Set']
// =SET, etc, kind.js/kind-traits.js) — reusing it here is "matching every OTHER
// valTypeOf-driven instanceof fold", not a new inference.
const INSTANCEOF_TAG = { Array: [VAL.ARRAY, PTR.ARRAY], Map: [VAL.MAP, PTR.MAP], Set: [VAL.SET, PTR.SET], ArrayBuffer: [VAL.BUFFER, PTR.BUFFER] }
const PRIMITIVE_BITS = bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT) | NULL_BITS

/** The value may be undefined or null: the summary's kind carries NULLISH, or
 *  ABSENT (an uninitialized `let` returned on one path, a record field assigned
 *  on the other). The reads that would fault on such a value keep the other
 *  path's constructor fact; `instanceof` IS the test for that presence, so it
 *  stays a runtime test. */
const mayBeMissing = (a) => {
  // A parameter's presence rides its representation (narrow/index.js: the
  // callers' kinds, the absent one included), not the body's kind of the name.
  if (typeof a === 'string') { const r = repOf(a); if (r?.nullable || r?.mayBeUndefined) return true }
  const k = ctx.summary?.at(ctx.func.current).kindOfExpr(a)
  return k != null && (hasTag(k, K.NULLISH) || hasTag(k, K.ABSENT))
}

function emitTagInstanceof(a, rhs) {
  const [wantVal, wantPtr] = INSTANCEOF_TAG[rhs]
  const vt = valTypeOf(a)
  if (vt != null && !mayBeMissing(a)) return foldInstanceof(emit(a), vt === wantVal)
  return boxedPtrTypeEq(asF64(emit(a)), wantPtr)
}

/** TypedArray ctors (the 8 TYPED_ELEM_NAMES, Float16Array and Uint8ClampedArray — see
 *  prepare's INSTANCEOF_ALLOW comment for why BigInt64Array/BigUint64Array are
 *  excluded from RHS entirely, not just this arm). Static ctor name comes from either
 *  a literal `new X(...)` call node (prepare's runtime-ctor path always emits
 *  `['()', 'new.X', args]`) or a bound name's narrowed `typedCtor` rep field — both
 *  carry the SAME 'new.X' / 'new.X.view' string shape (layout.js's typedElemAux
 *  convention), so one extractor covers both. */
function typedCtorNameOf(a) {
  return plannedTypedStorageInfo(ctx, a)?.name ?? null
}

function emitTypedInstanceof(a, rhs) {
  const provenName = typedCtorNameOf(a)
  if (provenName != null && !mayBeMissing(a)) return foldInstanceof(emit(a), provenName === rhs)
  const vt = valTypeOf(a)
  if (vt != null && vt !== VAL.TYPED && !mayBeMissing(a)) return foldInstanceof(emit(a), false)
  // Runtime: PTR.TYPED tag AND element-code match. Mask off TYPED_ELEM_VIEW_FLAG before
  // comparing — a VIEW typed array (`new Int32Array(buffer)`) and an OWNED one
  // (`new Int32Array(4)`) are both really `instanceof Int32Array` in JS; only the
  // element-type bits and the flags beside them (which the allowlist keeps
  // collision-free — see prepare's comment) are load-bearing for identity.
  inc('__ptr_aux')
  // The test is the program's word that a typed array may arrive here, from the
  // host or from a value of unknown kind, though no constructor names one: the
  // arm it guards needs the typed emitters in place and the element helpers'
  // width dispatch (module/core.js `__typed_idx` is the array body without it).
  ctx.module.include('typedarray')
  setLinkDemand('typedarray')
  setLinkDemand('typedRuntime')
  const elemCode = rhs === 'DataView' ? DATA_VIEW_FLAG : encodeTypedElemAux(rhs, false)
  // Compute `a` exactly ONCE into a local — the bits are read twice below (tag,
  // then aux), and re-embedding the same emitted subtree twice would both
  // duplicate any side effects AND re-run the underlying WAT computation at
  // runtime (not just alias IR node identity — see emitSchemaSlotGuarded's
  // cloneIR comment for the identity half of this caution).
  const tv = temp('einstv')
  const bits = () => ['i64.reinterpret_f64', ['local.get', `$${tv}`]]
  return typed(['block', ['result', 'i32'],
    ['local.set', `$${tv}`, asF64(emit(a))],
    ['if', ['result', 'i32'],
      boxedPtrTypeEq(['local.get', `$${tv}`], PTR.TYPED),
      ['then', ['i32.eq',
        ['i32.and', ['call', '$__ptr_aux', bits()], ['i32.const', ~TYPED_ELEM_VIEW_FLAG]],
        ['i32.const', elemCode]]],
      ['else', ['i32.const', 0]]]], 'i32')
}

/** Error family (7 classes, .work/archive/todo.md §deletion-sweep §4's error-family arm). `Error`
 *  itself is the base every one of the 7 extends (jz's flat one-level hierarchy — no
 *  deeper chain to walk), so it matches ANY Error-schema object regardless of which
 *  concrete class built it; a specific subclass (TypeError, …) must match exactly
 *  (siblings never satisfy each other's instanceof — ES 13.10.2 OrdinaryHasInstance
 *  over jz's non-overlapping prototype set). */
function emitErrorInstanceof(a, rhs) {
  // Fold, tier 1: LHS is a literal `new X(...)`/`X(...)` call node — prepare's generic
  // "unknown ctor → plain call" path (.work/archive/todo.md §deletion-sweep §2) keeps the literal
  // class name as the callee string, so no schema/rep lookup is even needed.
  const litClass = Array.isArray(a) && a[0] === '()' && typeof a[1] === 'string' && ERR_CLASS_NAMES.includes(a[1]) ? a[1] : null
  if (litClass) return foldInstanceof(emit(a), rhs === 'Error' || litClass === rhs)
  // Fold, tier 2: a bound name whose ValueRep already proves its EXACT schema id.
  // Brand model: each class has its OWN sid (module/schema.js's
  // errorSid), so a settled schemaId settles the WHOLE question — which class, not
  // merely "some Error" (the old shared-sid design could only fold the base
  // `rhs === 'Error'` case; a specific-subclass check still needed the runtime arm).
  if (typeof a === 'string') {
    const sid = repOf(a)?.schemaId
    if (sid != null) {
      if (!ctx.schema.isErrorSid(sid)) return foldInstanceof(emit(a), false)
      return foldInstanceof(emit(a), rhs === 'Error' || ctx.schema.errorClassOf(sid) === rhs)
    }
  }
  const vt = valTypeOf(a)
  if (vt != null && vt !== VAL.OBJECT) return foldInstanceof(emit(a), false)
  // Runtime: real Error object only — tag+sid compare (rhs === 'Error') or an
  // OR-chain over every class the program actually constructs (base 'Error'), or
  // a single tag+sid compare for one specific class. `used` (ctx.features.errorClasses,
  // src/prepare/index.js's whole-program scan) is null whenever no Error class is
  // EVER constructed — without external ingress, fold to false rather than emit an always-false
  // compare (mirrors ir.js toStrI64's ctx.features.error gate). A SPECIFIC class
  // that is never constructed anywhere is equally sound to fold false: no runtime
  // pointer could ever carry a sid that was never minted — one level more precise
  // than the old shared-sid design's blanket `ctx.features.error` gate.
  const used = ctx.features.errorClasses
  const external = hasExternalIngress()
  const own = used && (rhs === 'Error' || used.has(rhs))
  if (!own && !external) return foldInstanceof(emit(a), false)
  const t = temp('einst')
  const recv = () => typed(['local.get', `$${t}`], 'f64'), bits = () => ['i64.reinterpret_f64', recv()]
  // (the classes in ERR_CLASS_NAMES' order, never the order the scan met them in: each takes its schema id here)
  let body = !own ? ['i32.const', 0]
    : isOneLayout(recv, (rhs === 'Error' ? ERR_CLASS_NAMES.filter(c => used.has(c)) : [rhs]).flatMap(c => ctx.schema.errorSids(c)))
  if (external) {
    ctx.module.include('collection'); inc('__ext_is_error')
    body = ['if', ['result', 'i32'], boxedPtrTypeEq(['local.get', `$${t}`], PTR.EXTERNAL),
      ['then', ['call', '$__ext_is_error', bits(), ['i32.const', ERR_CLASS_NAMES.indexOf(rhs)]]],
      ['else', body]]
  }
  return typed(['block', ['result', 'i32'],
    ['local.set', `$${t}`, storedValue(a)],
    body], 'i32')
}

export function emitInstanceof(a, rhs) {
  if (isBrand(rhs)) return classInstanceof(a, rhs)
  if (Array.isArray(rhs) && rhs[0] === '__ctor_value') return valueInstanceof(a, rhs[1])
  if (rhs === 'Number' || rhs === 'Boolean' || rhs === 'String') {
    const vt = valTypeOf(a)
    const tags = tagsOf(ctx.summary?.at(ctx.func.current).kindOfExpr(a) ?? 0)
    if (vt === VAL.NUMBER || vt === VAL.STRING || vt === VAL.BOOL || vt === VAL.BIGINT ||
        tags !== 0 && (tags & ~PRIMITIVE_BITS) === 0)
      return foldInstanceof(emit(a), false)
    err(`instanceof: ${rhs} requires a proven primitive input; boxed primitives are unsupported`)
  }
  if (rhs === 'RegExp') {
    const vt = valTypeOf(a)
    if (vt != null && !mayBeMissing(a)) return foldInstanceof(emit(a), vt === VAL.REGEX)
    ctx.module.include('regex'); inc('__is_regexp')
    return typed(['call', '$__is_regexp', asI64(storedValue(a))], 'i32')
  }
  if (rhs === 'Date') {
    const vt = valTypeOf(a)
    if (vt != null && vt !== VAL.OBJECT && !mayBeMissing(a)) return foldInstanceof(emit(a), vt === VAL.DATE)
    ctx.module.include('date')
    const t = temp('einst'), recv = () => typed(['local.get', `$${t}`], 'f64')
    return typed(['block', ['result', 'i32'], ['local.set', `$${t}`, storedValue(a)], isOneLayout(recv, [ctx.schema.ensureDateSid()])], 'i32')
  }
  if (rhs === 'Object') {
    const vt = valTypeOf(a)
    const tags = tagsOf(ctx.summary?.at(ctx.func.current).kindOfExpr(a) ?? 0)
    if (vt === VAL.NUMBER || vt === VAL.STRING || vt === VAL.BOOL || vt === VAL.BIGINT ||
        tags !== 0 && (tags & ~PRIMITIVE_BITS) === 0) return foldInstanceof(emit(a), false)
    inc('__is_object')
    return typed(['call', '$__is_object', asI64(storedValue(a))], 'i32')
  }
  if (rhs in INSTANCEOF_TAG) return emitTagInstanceof(a, rhs)
  if (rhs === 'DataView' || TYPED_ELEM_NAMES.includes(rhs) || rhs === 'Float16Array' || rhs === 'Uint8ClampedArray') return emitTypedInstanceof(a, rhs)
  return emitErrorInstanceof(a, rhs)
}
