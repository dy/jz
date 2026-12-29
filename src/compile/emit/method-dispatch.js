/**
 * The 12-strategy obj.method(args) dispatch chain: LEADING_STRATEGIES (context-free strategies 1-4) then TYPED_STRATEGIES (receiver-typed strategies 5-12), and emitMethodCall, the dispatcher itself.
 *
 * @module compile/emit/method-dispatch
 */

import { schemaValueIR } from '../../../module/schema.js'
import { positionArgs, storedValue } from '../../bridge.js'
import { DATA_VIEW_FLAG, i64Hex, oobNanIR, OBJECT_SCHEMA_HI_MASK, objectSchemaGuardHex } from '../../../layout.js'
import { K, tagOf, tagsOf, paramOf, isNullable, hasTag, UNKNOWN } from '../../summary/index.js'
import { bitOf, isDataView, isTypedArray, kindBeside, oneKind } from '../../summary/kind.js'
import { T, ACCESSOR_GET, BUILTIN_MEMBER, commaList, isLeaf, isReassigned, callNode } from '../../ast.js'
import { RESOLVED_PROP_MODULES, includeForRuntimeKeyIteration, includeModule } from '../../autoload.js'
import { BOX_TAG0 } from '../../../layout.js'
import { LAYOUT, PTR, ctx, err, strictCode, inc, setLinkDemand, warnDeopt, holds, exprText } from '../../ctx.js'
import {
  BOXED_MUTATORS, MAX_CLOSURE_ARITY, NULL_NAN, TRUE_NAN, UNDEF_NAN, allocPtr, asF64, asI32, asI64, block64, boolBoxIR, behind, boxedPtrTypeEq, cloneIR, dispatchByPtrType, isBoolAtom, isNullish, isNumberIR, mintsBigint, ptrOffsetIR, ptrTypeEq, reconstructArgsWithSpreads, taggedBigint, temp, tempI32, tempI64, throwTypeErrorIR, typed, undefExpr, usesDynProps, lenWord, storeLen,
} from '../../ir.js'
import { censusMaybeUndefined, valTypeOf } from '../../kind.js'
import { hostResultAs, methodValType } from '../../kind-traits.js'
import { anyMethod, builtinMethod as kindHas, objectMethod as objectHas } from '../../kind/methods.js'
import { VAL, lookupValType, repOf, builderCapacity } from '../../reps.js'
import { withRefinements } from '../flow-types.js'
import { inBoundsCharCodeAt } from '../../type.js'
import { mayHoldHostValue } from '../func-exports.js'
import { buildArrayWithSpreads, callMaybeHost, builtinArity, countHeld, emitMethodCallSpread, emitNonCallable, heldArgs, heldFns, mayBeHostFn, parseCallArgs } from './call-args.js'
import { emit } from './dispatch.js'
import { classMethodCall, forksByClass } from './class-dispatch.js'
import { copyReceiverFacts, isPresentArrayElement, stringOps } from './shared.js'
import { builtinOnly, mayOwnMethod, heldFunction } from './own-method.js'
import { kindOf, methodReceivers } from './method-presence.js'
import { liftedPropOf } from '../analyze/func-namespaces.js'
import { RECEIVER, apartFn, apartCall, isAnything, isApart, isLent, laidApart, lentMember, toldOf } from './apart.js'


// Internal index hooks and property getters share the emitter table with
// methods. Only public property registrations can supply a callable builtin;
// a source key such as "[]" must remain an ordinary property lookup.
const builtinMethod = (method, kind = null) => {
  if (!RESOLVED_PROP_MODULES[method]) return null
  const key = kind ? `.${kind}:${method}` : `.${method}`
  return ctx.core.getters.has(key) ? null : ctx.core.emit[key]
}

// A Map's and a Set's methods that take a key.
const COLLECTION_METHODS = new Set(['get', 'set', 'has', 'add', 'delete'])

// String char-index methods bound generically (no `.string:` qualifier — no array
// name collision). `String.prototype.{charCodeAt,charAt}` each take at most one
// argument (the index), so a call supplying ≥2 args on a not-proven-string receiver
// cannot be the string built-in — it is a user method that happens to share the
// name (e.g. the self-compile abi's `ctx.abi.string.ops.charCodeAt(sF64,iI32,ctx,oobNan)`).
// It must fall through to dynamic dispatch, mirroring COLLECTION_METHODS' arity guard.
const STR_INDEX_METHODS = new Set(['charCodeAt', 'charAt'])
const strIndexSurplus = (method, parsed) => STR_INDEX_METHODS.has(method) && !parsed.hasSpread && parsed.normal.length > 1
// A kind of primitives alone (or a missing value): the host keeps nothing of one it is handed.
const PRIMITIVE_TAGS = bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT) | bitOf(K.NULLISH) | bitOf(K.ABSENT)
const primitiveKind = k => k != null && (tagsOf(k) & ~PRIMITIVE_TAGS) === 0
// A host function called with an array of arguments (i64 bits each); `as`, the
// conversion its result takes where the call is typed as a builtin's
// (kind-traits.js hostResultAs), selects the import that applies it.
const includeHostInvoke = as => inc(as ? '__ext_invoke_as' : '__ext_invoke')
const hostInvoke = (fn, recv, args, as) => ['f64.reinterpret_i64', as
  ? ['call', '$__ext_invoke_as', fn, recv, args, ['i32.const', as]]
  : ['call', '$__ext_invoke', fn, recv, args]]
// Whether the summary lets `obj` hold a value of `tag` (unknown: it may).
const mayBeKind = (obj, tag) => { const k = ctx.summary?.at(ctx.func.current)?.kindOfExpr(obj); return k == null || hasTag(k, tag) }

// Leading method-call strategies (chain positions 1–4). Each is *context-free* —
// it depends only on the parsed call, not on the receiver-type analysis (`vt` /
// `callMethod`) that emitMethodCall computes below — so they factor out into an
// ordered, first-match-wins table. A strategy returns its IR, or `undefined` to
// fall through to the next. (Positions 5–12 thread shared mid-function state and
// stay inline.) New context-free strategies just push onto LEADING_STRATEGIES.

// 1. SRoA flat object: `o.method(args)` — flatObjectCandidate dissolved `o` into
// `o#i` field locals and deleted `$o`, so the method closure lives in the field
// local, not a heap slot. Read it directly and dispatch. Without this, every
// path below loads from `local.get $o`, which no longer exists (watr then reports
// "Unknown local $o"). Mirrors the flat `.`/`[]` hooks.
function tryFlatObjectMethod(callee, obj, method, parsed) {
  if (typeof obj === 'string' && ctx.closure.call) {
    const flat = ctx.func.flatObjects?.get(obj)
    const fi = flat ? flat.names.indexOf(method) : -1
    if (fi >= 0) {
      const kind = ctx.summary.kindOfExpr(callee)
      return ownMethodCall(typed(['local.get', `$${obj}#${fi}`], 'f64'), parsed,
        tagOf(kind) !== K.CLOSURE || isNullable(kind))
    }
  }
}

/** Call the closure held in `propRead` as the method: a spread call passes its arguments as one array.
 *  `targets`: the closures the summary says the field holds (ctx.closure.targetsOf). */
const ownMethodCall = (propRead, parsed, check = false, receiver = null, targets = null) => parsed.hasSpread
  ? ctx.closure.call(propRead, [buildArrayWithSpreads(reconstructArgsWithSpreads(parsed.normal, parsed.spreads))], true, check, receiver, targets)
  : ctx.closure.call(propRead, parsed.normal, false, check, receiver, targets)

// 2. String-buffer SRoA: `line.charCodeAt(j)` where `line` was dissolved into
// raw (buf, len) locals by tryConcatBufferDecl (emit.js, above) — a bare byte
// load, never the SSO-vs-heap dispatch (we KNOW it's a plain heap region we
// just wrote: no __mkptr/__sso_norm ever ran on it, so there is no SSO
// representation to test for). MUST run before tryCharCodeAtFast below: a
// dissolved `line` has no `$line` local — falling into the param/generic
// paths would emit `local.get $line` for a binding that no longer exists.
// Still bounds-checks unless inBoundsCharCodeAt separately proves the index
// safe — concatBufEligible only proves every USE is length/charCodeAt, not
// that every index is in range.
function tryConcatBufCharCodeAt(callee, obj, method, parsed) {
  if (method !== 'charCodeAt' || parsed.hasSpread || parsed.normal.length !== 1 || typeof obj !== 'string') return
  const bufR = ctx.func.concatBufs?.get(obj)
  if (!bufR) return
  // The buffer holds UTF-16 code units (tryConcatBufferDecl stores i32.store16 per
  // unit): a unit at position `i` is the 16-bit load at byte offset `i << 1`.
  const rawLoad = (i) => ['f64.convert_i32_u', ['i32.load16_u', ['i32.add', ['local.get', `$${bufR.buf}`], ['i32.shl', i, ['i32.const', 1]]]]]
  if (inBoundsCharCodeAt(ctx).has(callee))
    return typed(rawLoad(asI32(emit(parsed.normal[0]))), 'f64')
  const idxIR = asI32(emit(parsed.normal[0]))
  if (isLeaf(idxIR))
    return typed(['if', ['result', 'f64'],
      ['i32.ge_u', idxIR, ['local.get', `$${bufR.len}`]],
      ['then', oobNanIR()],
      ['else', rawLoad(idxIR)]], 'f64')
  const t = tempI32('cbi')
  return typed(['block', ['result', 'f64'],
    ['local.set', `$${t}`, idxIR],
    ['if', ['result', 'f64'],
      ['i32.ge_u', ['local.get', `$${t}`], ['local.get', `$${bufR.len}`]],
      ['then', oobNanIR()],
      ['else', rawLoad(['local.get', `$${t}`])]]], 'f64')
}

// 2b. charCodeAt with a statically in-bounds index — emit the i32 (OOB-impossible)
// contract directly; the generic path keeps the f64/NaN JS-spec result. See
// analyze.js inBoundsCharCodeAt.
function tryCharCodeAtFast(callee, obj, method, parsed) {
  if (method === 'charCodeAt' && !parsed.hasSpread && parsed.normal.length === 1
      && stringOps(obj)?.charCodeAt && inBoundsCharCodeAt(ctx).has(callee)) {
    const recv = emit(obj)
    // jsstring carrier: receiver is an externref boundary param. Route to
    // `wasm:js-string.charCodeAt` directly — the in-bounds proof rules out the
    // OOB trap the builtin would otherwise raise.
    if (recv?.type === 'externref') {
      ctx.core.jsstring.add('charCodeAt')
      return typed(['call', '$__jss_charCodeAt', recv, asI32(emit(parsed.normal[0]))], 'i32')
    }
    return typed(stringOps(obj).charCodeAt(
      asF64(recv), asI32(emit(parsed.normal[0])), ctx, false, true), 'i32')
  }
}

// 3. splice(start, deleteCount, ...items): the one array method that both deletes
// and inserts. callMethod's spread machinery models per-element mutators
// (push/concat), not a single delete+insert, so a spread of inserts would be
// misapplied. Handle the full arg list here: delete-only (no inserts) falls
// through to the inline `.splice` emitter; any insert items route through
// __arr_splice, which grows/shifts in place (the caller's pointer stays valid via
// array forwarding) and returns the removed elements. Guard against a spread in
// the start/deleteCount slots (`splice(...x)`) — that form has no static arity.
function trySpliceInsert(callee, obj, method, parsed) {
  if (method === 'splice' && ctx.core.emit['.splice']) {
    const combined = reconstructArgsWithSpreads(parsed.normal, parsed.spreads)
    const inserts = combined.slice(2)
    const headSpread = combined[0]?.[0] === '__spread' || combined[1]?.[0] === '__spread'
    if (headSpread) {
      // `splice(...args)`: the arity is the array's at runtime. The whole
      // argument list lands in one array, and the call reads its positions
      // from it: no start is 0, no count deletes to the end, an explicit
      // count coerces (23.1.3.31 steps 3-8); the rest are the inserts.
      inc('__arr_splice', '__arr_idx', '__len', '__ptr_offset')
      ctx.module.include('number'); inc('__to_num')
      const recv = temp('spr'), args = temp('spa'), n = tempI32('spn'), start = tempI32('sps'), count = tempI32('spd'), off = tempI32('spo')
      const arg = (i) => ['call', '$__arr_idx', ['i64.reinterpret_f64', ['local.get', `$${args}`]], ['i32.const', i]]
      const toIndex = (f64) => { const t = temp('spv'); return ['block', ['result', 'i32'], ['local.set', `$${t}`, f64],
        ['i32.trunc_sat_f64_s', ['if', ['result', 'f64'], ['f64.eq', ['local.get', `$${t}`], ['local.get', `$${t}`]], ['then', ['local.get', `$${t}`]],
          ['else', ['call', '$__to_num', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]]]]] }
      const recvLen = lenWord(['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${recv}`]]])
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${recv}`, asF64(emit(obj))],
        ['local.set', `$${args}`, asF64(buildArrayWithSpreads(combined))],
        ['local.set', `$${n}`, lenWord(['local.tee', `$${off}`, ['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${args}`]]]])],
        ['local.set', `$${start}`, ['if', ['result', 'i32'], ['i32.eqz', ['local.get', `$${n}`]], ['then', ['i32.const', 0]], ['else', toIndex(arg(0))]]],
        ['if', ['i32.lt_s', ['local.get', `$${start}`], ['i32.const', 0]],
          ['then', ['local.set', `$${start}`, ['i32.add', ['local.get', `$${start}`], recvLen]],
            ['if', ['i32.lt_s', ['local.get', `$${start}`], ['i32.const', 0]], ['then', ['local.set', `$${start}`, ['i32.const', 0]]]]]],
        ['if', ['i32.gt_s', ['local.get', `$${start}`], recvLen], ['then', ['local.set', `$${start}`, recvLen]]],
        ['local.set', `$${count}`, ['if', ['result', 'i32'], ['i32.eqz', ['local.get', `$${n}`]], ['then', ['i32.const', 0]],
          ['else', ['if', ['result', 'i32'], ['i32.eq', ['local.get', `$${n}`], ['i32.const', 1]], ['then', ['i32.sub', recvLen, ['local.get', `$${start}`]]],
            ['else', toIndex(arg(1))]]]]],
        ['if', ['i32.lt_s', ['local.get', `$${count}`], ['i32.const', 0]], ['then', ['local.set', `$${count}`, ['i32.const', 0]]]],
        ['if', ['i32.gt_s', ['local.get', `$${count}`], ['i32.sub', recvLen, ['local.get', `$${start}`]]],
          ['then', ['local.set', `$${count}`, ['i32.sub', recvLen, ['local.get', `$${start}`]]]]],
        // the inserts: the argument array past its first two slots, in place
        ['if', ['i32.gt_s', ['local.get', `$${n}`], ['i32.const', 2]],
          ['then',
            ['memory.copy', ['local.get', `$${off}`], ['i32.add', ['local.get', `$${off}`], ['i32.const', 16]], ['i32.shl', ['i32.sub', ['local.get', `$${n}`], ['i32.const', 2]], ['i32.const', 3]]],
            storeLen(['local.get', `$${off}`], ['i32.sub', ['local.get', `$${n}`], ['i32.const', 2]])],
          ['else', storeLen(['local.get', `$${off}`], ['i32.const', 0])]],
        ['call', '$__arr_splice', ['i64.reinterpret_f64', ['local.get', `$${recv}`]], ['local.get', `$${start}`], ['local.get', `$${count}`], ['i64.reinterpret_f64', ['local.get', `$${args}`]]]], 'f64')
    }
    if (inserts.length) {
      const positions = positionArgs([combined[0], combined[1]])
      inc('__arr_splice')
      const recv = temp('spr')
      return typed(['block', ['result', 'f64'],
        ['local.set', `$${recv}`, asF64(emit(obj))],
        ...positions.setup,
        ['call', '$__arr_splice',
          ['i64.reinterpret_f64', ['local.get', `$${recv}`]],
          positions.index(0),
          positions.index(1),
          asI64(buildArrayWithSpreads(inserts))]], 'f64')
    }
  }
}

// 3b. toSpliced(start, deleteCount, ...items) (23.1.3.35): a copy of the
// receiver, spliced in place through the splice strategy above (its
// positions, inserts and spreads take one path), and returned.
function tryToSpliced(callee, obj, method, parsed) {
  if (method !== 'toSpliced' || !ctx.core.emit['.splice']) return
  const helper = ctx.summary?.at(ctx.func.current).arrayDenseOfExpr(obj) ? '__arr_from' : '__arr_dense'
  inc(helper)
  const c = temp('tsp'), copy = ['__raw_local', c]
  ctx.func.localValTypesOverlay.set(c, VAL.ARRAY)
  const spliced = trySpliceInsert(callee, copy, 'splice', parsed) ?? ctx.core.emit['.splice'](copy, ...parsed.normal)
  return typed(['block', ['result', 'f64'],
    ['local.set', `$${c}`, ['call', '$' + helper, asI64(emit(obj))]],
    ['drop', asF64(spliced)],
    ['local.get', `$${c}`]], 'f64')
}

// 4. Function property call: fn.prop(args) → direct call to fn$prop, where the
// property holds that function for good (`liftedPropOf`). One stored anything
// else (a reassignment anywhere, through any alias) is a mutable slot and is
// read before the call.
function tryFnPropCall(callee, obj, method, parsed) {
  if (typeof obj === 'string') {
    const fname = liftedPropOf(obj, method)
    if (fname) {
      // The direct call of the lifted function, with its spreads in place: the
      // call path packs a rest parameter and materializes a tuple result
      // (`fn.coefs = (fs) => [a, b]`: the caller holds one pointer, not N lanes).
      const args = []
      for (let pos = 0; pos <= parsed.normal.length; pos++) {
        for (const sp of parsed.spreads) if (sp.pos === pos) args.push(['...', sp.expr])
        if (pos < parsed.normal.length) args.push(parsed.normal[pos])
      }
      const call = callNode(fname, ...args)
      return emit(call)
    }
  }
}

// (a receiver known an array with no property of its own under the name: another's splice may be a class's, or its own)
const tryArraySplice = (callee, obj, method, parsed) => method === 'splice' && valTypeOf(obj) === VAL.ARRAY && ctx.summary?.callMayBeOwnOn('splice', VAL.ARRAY) === false
  ? trySpliceInsert(callee, obj, method, parsed) : undefined

const LEADING_STRATEGIES = [tryFlatObjectMethod, tryConcatBufCharCodeAt, tryCharCodeAtFast, tryArraySplice, tryToSpliced, tryFnPropCall]

// Strategies 5–12 share the receiver's resolved value type and the
// `callMethod` shim — packaged once into a dispatch-context record `c` =
// `{ obj, method, parsed, vt, callMethod }` so each strategy is a named
// function in TYPED_STRATEGIES, same first-match-wins contract as
// LEADING_STRATEGIES. The last entry (external fallback) is total.

// 5. Boxed object: delegate method to inner value (slot 0)
function tryBoxedDelegate({ obj, method, callMethod }) {
  if (typeof obj === 'string' && ctx.schema.isBoxed?.(obj) && !ctx.summary?.memberMayBeOwn(method)
      && !ctx.schema.list[ctx.schema.idOf(obj)]?.includes(method)) {
    const innerVt = repOf(obj)?.val
    const innerEmitter = builtinMethod(method, innerVt) || builtinMethod(method)
    if (innerEmitter) {
      const innerName = `${obj}${T}inner`
      if (!ctx.func.locals.has(innerName)) ctx.func.locals.set(innerName, 'f64')
      const boxBase = tempI32('bb')
      // Load current inner value from boxed object's slot 0 (may have been updated by prior mutations)
      // Boxed handle is OBJECT-kind, never ARRAY — skip forwarding.
      const loadInner = [
        ['local.set', `$${boxBase}`, ptrOffsetIR(asF64(emit(obj)), lookupValType(obj) || VAL.OBJECT)],
        ['local.set', `$${innerName}`, ctx.abi.object.ops.load(['local.get', `$${boxBase}`], 0)]]
      const result = callMethod(innerName, innerEmitter)
      // Mutating methods may reallocate; writeback inner value to boxed slot
      if (BOXED_MUTATORS.has(method)) {
        const wb = ctx.abi.object.ops.store(['local.get', `$${boxBase}`], 0, ['local.get', `$${innerName}`])
        return block64(...loadInner, asF64(result), wb)
      }
      // Non-mutating: just load inner and call
      return block64(...loadInner, asF64(result))
    }
  }
}

// Date discrimination for flat-key fallbacks. ToPrimitive, runtime-type and
// generic Date-only paths all need the same aux test when the static kind is
// unresolved: Date shares PTR.OBJECT's coarse tag with ordinary objects.
//
// emitNewDate's OWN `aux` field (module/date.js emitNewDate: `{type:
// PTR.OBJECT, aux: ctx.schema.dateSid, …}`) is always `ctx.schema.dateSid` —
// a schema registered under the property name `'\x00time'` (module/date.js
// init), a NUL-prefixed key no real object-literal source can ever spell —
// so it can never alias any other (content-addressed) schema id. Testing
// `ptrType===PTR.OBJECT && aux===dateSid` is therefore a SOUND, cheap
// runtime discriminator: aux lives in the NaN-box's own high bits
// (`$__ptr_aux`, the same accessor `emitTypedInstanceof` above uses for its
// own aux compare), no extra heap load.
//
// `recv` names the receiver, a temporary or its binding. The helper is
// gated on a `.date:` handler, so unrelated methods return their fallback
// unchanged and pay no emitted check. `ptrTypeLocal` lets a caller that
// already computed `$__ptr_type` into a local (tryRuntimePtrTypeFork does,
// for its own STRING/TYPED cases) reuse it instead of a second call.
function dateAuxFallback(recv, method, callMethod, fallback, ptrTypeLocal) {
  const dateEmitter = builtinMethod(method, 'date')
  if (!dateEmitter) return fallback
  const dateSid = ctx.schema.ensureDateSid?.()
  if (dateSid == null) err('internal: Date schema registration is unavailable')
  inc('__ptr_aux')
  const isObjectTag = ptrTypeLocal
    ? ['i32.eq', ['local.get', `$${ptrTypeLocal}`], ['i32.const', PTR.OBJECT]]
    : ptrTypeEq(asF64(emit(recv)), PTR.OBJECT)
  return typed(['if', ['result', 'f64'],
    ['i32.and', isObjectTag,
      ['i32.eq', ['call', '$__ptr_aux', asI64(emit(recv))], ['i32.const', dateSid]]],
    ['then', callMethod(recv, dateEmitter)],
    ['else', fallback]], 'f64')
}

// 6. valueOf/toString are ToPrimitive hooks (ES2024 7.1.1) that an own data
// property shadows. An assigned `obj.valueOf`/`obj.toString` must win over
// the builtin emitter for any receiver that can carry a dynamic-prop
// sidecar — a sidecar-bearing static type (array/typed/object) OR a
// statically-unknown receiver (e.g. an array-element read `arr[0]`, whose
// type is only known at runtime). Probe the sidecar and call it when it
// holds a closure, else fall back to the builtin (generic when untyped:
// `.valueOf` returns the receiver, `.toString` runs type-aware __to_str).
// Parallels the member-READ check in module/core.js emitPropAccess (which
// stays scoped to known sidecar types). (watr's `str()` attaches
// `bytes.valueOf = () => s`, recovered via `.valueOf()`.)
function trySidecarToPrimitive(c) {
  const { method, parsed, vt, callMethod } = c
  if ((method === 'valueOf' || method === 'toString') && ctx.closure.call
      && !parsed.hasSpread && parsed.normal.length === 0
      && (vt === VAL.ARRAY || vt === VAL.TYPED || vt === VAL.OBJECT || !vt)) {
    const builtin = (vt && builtinMethod(method, vt)) || builtinMethod(method)
    if (builtin) {
      includeForRuntimeKeyIteration()
      // Date carve-out, unresolved receivers only (.work/archive/printer-trio.md
      // residual): a PROVEN vt reaching this arm is ARRAY/TYPED/OBJECT,
      // never DATE — strategy 7's tryStaticDispatch already owns any
      // proven-Date receiver before this fork ever runs — so dateAuxFallback
      // (see its own doc) only ever engages on the `!vt` arm, same carve-out
      // as tryRuntimePtrTypeFork below.
      return forked(c, (o) => asF64(vt ? callMethod(o, builtin) : orHosts(c, o, dateAuxFallback(o, method, callMethod, callMethod(o, builtin)))))
    }
  }
}

// 7. Known type → static dispatch, after the value's own member of the name where a store the summary saw may
// have given one (a DataView shares its kind with the typed arrays and has none of their methods).
function tryStaticDispatch(c) {
  const { obj, method, parsed, vt, k, callMethod, typedArrays = false } = c
  const emitter = vt && builtinMethod(method, vt)
  if (!emitter || vt === VAL.TYPED && isDataView(k)) return
  if (vt === VAL.TYPED && !typedArrays && !isTypedArray(k)) return onceHeld(obj, recv => behind([['if',
    boxedPtrTypeEq(asF64(emit(recv)), PTR.TYPED, DATA_VIEW_FLAG, DATA_VIEW_FLAG), ['then', ['drop', emitNonCallable(undefExpr(), parsed)]]]],
    tryStaticDispatch({ obj: recv, method, parsed, vt, k, callMethod, typedArrays: true })))
  if (!mayOwnMethod(method, k)) return builtinAlone(obj, method, vt, callMethod(obj, emitter))
  return forked(c, (o, held) => builtinResult(method, vt, held.callMethod(o, emitter)))
}
// A builtin's answer beside another value's: boxed, a Boolean as its atom.
const builtinResult = (method, vt, value) => {
  value = taggedBigint(value)
  return methodValType(method, null, vt, ctx) === VAL.BOOL ? boolBoxIR(value) : asF64(value)
}
// The same of a call that runs the builtin alone: a BigInt comes in raw bits off a receiver of one kind, where the
// call's own kind (kind-traits.js) says so, and a Boolean as 0 or 1 where it says that.
const builtinAlone = (obj, method, vt, value) => {
  const told = methodValType(method, obj, vt, ctx) != null, one = oneKind(kindOf(obj))
  const boxed = (typeof value?.bigintFork === 'function' ? !one : value?.bigintRaw === true && !(told && one)) || !told && methodValType(method, null, vt, ctx) === VAL.BOOL
  return boxed ? builtinResult(method, vt, value) : value
}

/** A call whose receiver's kind leaves open what it runs, each part evaluated once and in the order of ECMA-262
 *  13.3.6.1 whatever arm is taken: the receiver; what it holds under the name, where a store of the program may have given
 *  it a function (`mayOwnMethod`) or the host answers for it; the arguments. A function it holds is called, the host's by
 *  the host, and any other receiver takes `builtin(o, held)`: `o` names the receiver, `held` is the call with its
 *  arguments held. `blocks`: a function of statements is one closure, made ahead of the arms. A binding stays the
 *  receiver by its own name where no argument may write it: a builtin that moves an array writes the pointer there. */
function forked(c, builtin, blocks = false) {
  const { obj, method, vt, k } = c, count = countHeld(c.parsed, blocks), own = mayOwnMethod(method, k), expect = ctx.func._expect
  const hosts = mayBeHosts(c) && (own || count >= 0 || isLent()), named = typeof obj === 'string' && !blocks && (count < 0 || keepsName(obj, method))
  return onceHeld(obj, (o) => heldArgs(c.parsed, count, blocks, (parsed, setup) => {
    const held = { ...c, obj: o, parsed, callMethod: caller(parsed, method), hosted: hosts }
    if (!own && !hosts) { ctx.func._expect = expect; return behind(setup, builtin(o, held)) }
    const p = tempI64('vp'), r = named ? temp('vr') : o, recv = () => typed(['local.get', `$${r}`], 'f64'), member = () => ['local.get', `$${p}`]
    const fn = () => typed(['f64.reinterpret_i64', member()], 'f64')
    const view = ctx.summary.at(ctx.func.current), hostFn = hosts || mayBeHostFn(view.kindOfExpr(['.', obj, method]))
    if (hosts) { includeForRuntimeKeyIteration(); setLinkDemand('external') }
    // what it holds under the name: the bits of a function, or zero
    let read
    if (own && ctx.transform.accessorNames?.has(method) && (hasTag(k, K.OBJECT) || hasTag(k, K.CLOSURE))) {
      const got = asI64(emit(['.', o, method])), other = hosts ? heldFunction(asI64(recv()), method, { own: false, hosts }) : ['i64.const', 0]
      read = ['block', ['result', 'i64'], ['local.set', `$${p}`, got],
        ['if', ['result', 'i64'], ['i32.or', ptrTypeEq(fn(), PTR.CLOSURE), ptrTypeEq(fn(), PTR.EXTERNAL)], ['then', member()], ['else', other]]]
    } else read = lentMember((bits) => heldFunction(bits, method, { own, hosts }), asI64(recv()))
    const as = hostResultAs(methodValType(method, obj, vt, ctx))
    // One call of either function; a list spread, more arguments than a closure's slots and a fixed memory, whose refusal
    // names the call, have each its own (a function written among the arguments is one closure of the two).
    const mine = (parsed) => ownMethodCall(fn(), parsed, false, recv()), his = (parsed) => hostCall(member(), asI64(recv()), parsed, as)
    const apart = own && !parsed.hasSpread && !ctx.memory.fixed && parsed.normal.length <= (ctx.closure.width ?? MAX_CLOSURE_ARITY)
    const called = apart ? ctx.closure.callApart(fn(), parsed.normal, recv(), hostFn ? { as, quiet: handsPrimitives(parsed) } : null)
      : !hostFn ? mine(parsed) : !own ? his(parsed) : heldFns(parsed, (parsed, setup) => block64(...setup,
        ['if', ['result', 'f64'], ptrTypeEq(fn(), PTR.EXTERNAL), ['then', his(parsed)], ['else', mine(parsed)]]))
    ctx.func._expect = null
    return block64(...(named ? [['local.set', `$${r}`, asF64(storedValue(obj))]] : []), ['local.set', `$${p}`, read], ...setup,
      ['if', ['result', 'f64'], ['i64.eqz', member()], ['then', builtin(o, held)], ['else', called]])
  }), !named)
}
// A binding nothing writes after its declaration: a `const` of the module, a name of the function's never assigned.
const settled = (name) => ctx.func.locals.has(name) || ctx.func.current?.params?.some(p => p.name === name)
  ? !ctx.func.boxed?.has(name) && !isReassigned(ctx.func.body, name) : ctx.scope.consts?.has(name) === true
// Whether a call's arguments leave the binding its receiver is read from as it is: the push of a build does (its literal
// reserved the room under the binding's name, reps.js builderCapacity: a build's rounds give the binding nothing else).
const keepsName = (name, method) => settled(name) || method === 'push' && builderCapacity(name) != null

// 8. Unknown receiver with registered family emitters → runtime
// dispatch by ptr type. analyze.js defaults untyped `.slice()` results to VAL.ARRAY,
// which is a guess, not a proof; runtime dispatch resolves whether the operand is
// actually a string, typed array, ArrayBuffer, or plain array. Concretely-typed values whose
// kind IS proven (BUFFER, MAP, a proven STRING/TYPED/ARRAY, …) never reach here —
// `vt` is set and strategy 7 (tryStaticDispatch) already dispatched them statically.
//
// TYPED joined this fork (previously string-only): a typed array read through a
// fully-erased receiver — a dyn-prop field (`s.a = new Float64Array(4)` on an empty
// object, then `s.a.set(b)`), or any other path where the compiler never pins a
// ctor — used to reach ONLY the STRING-vs-generic choice below. `.set` has no
// `.string:` form, so it fell straight to the generic (Map.prototype.set) emitter,
// silently mistaking the source array for a Map key; `.forEach`/`.fill` on the same
// shape misfired too — the generic Array emitter reads a typed array's BYTE-length
// header as a raw element count. Adding the `.typed:${method}` case to the SAME
// dispatch (rather than a second, competing fork ahead of or behind this one) keeps
// the five method names TYPED shares with STRING (at/includes/indexOf/lastIndexOf/
// slice) resolving through one ordered decision, STRING still checked first — a
// separate fork would have to re-decide that priority itself and could invert it
// for some method, silently misrouting a real string through the typed/generic arm.
function tryRuntimePtrTypeFork(c) {
  const { obj, method, parsed, vt } = c
  // VAL.ARRAY is structurally incompatible with PTR.STRING — no fork needed.
  // Only fork when vt is truly unknown (!vt), not for proven types.
  // A charAt/charCodeAt given more than its index, on a receiver that may be
  // a string, is the string's builtin (which evaluates and ignores the rest)
  // where the run finds a string, and any other value's own method of the
  // name otherwise (tryGenericEmitter's strIndexMisfit, decided at run time).
  const strIndex = !vt && strIndexSurplus(method, parsed) && mayBeKind(obj, K.STRING)
  const strEmitter = builtinMethod(method, 'string') ?? (strIndex ? builtinMethod(method) : null)
  const typedEmitter = builtinMethod(method, 'typed')
  const bufferEmitter = builtinMethod(method, VAL.BUFFER)
  const genEmitter = strIndex ? null : builtinMethod(method)
  if (!vt && (strEmitter || typedEmitter || bufferEmitter)) return forked(c, (t, held) => {
    const { parsed, callMethod } = held, tt = tempI32('rtt')
    // Finite numbers have no tag. Boxed primitives are selected below before
    // any heap-backed builtin can read their payload as an object header.
    const view = ctx.summary?.at(ctx.func.current), receiverKind = view?.kindOfExpr(obj)
    // A union has no single valType, but its tag set still excludes families.
    // Do not emit the typed-array machinery for an Array|String receiver.
    const mayBe = kind => !receiverKind || hasTag(receiverKind, kind)
    const numEmitter = mayBe(K.NUMBER) && builtinMethod(method, 'number')
    const mayBeUndef = view?.mayBeNullishExpr(obj) !== false
    // A runtime tag must select the builtin's receiver family. Other objects
    // use a property call; primitive payloads must never reach an array helper.
    const missing = emitNonCallable(undefExpr(), parsed)
    const own = () => typed(['local.get', `$${t}`], 'f64')
    // Object-prototype emitters accept every non-null receiver, including
    // primitives. Reuse their registration instead of treating them as arrays.
    const objectMethod = genEmitter && (builtinMethod(method, VAL.OBJECT) === genEmitter
      || method === 'toString' || method === 'valueOf')
    let generic
    if (genEmitter) {
      const tags = [], specific = []
      for (const [tag, kind, val] of [[PTR.ARRAY, K.ARRAY, VAL.ARRAY], [PTR.MAP, K.MAP, VAL.MAP], [PTR.SET, K.SET, VAL.SET]]) {
        if (!mayBe(kind) || !kindHas(kind, method)) continue
        const emitter = builtinMethod(method, val) ?? genEmitter
        if (emitter === genEmitter) tags.push(tag)
        else specific.push([tag, builtinResult(method, val, callMethod(t, emitter))])
      }
      let inherited = missing
      if (objectMethod || tags.length) {
        const builtin = builtinResult(method, VAL.ARRAY, callMethod(t, genEmitter))
        const accepts = tags.map(tag => ['i32.eq', ['local.get', `$${tt}`], ['i32.const', tag]])
          .reduce((a, b) => ['i32.or', a, b], ['i32.const', 0])
        inherited = objectMethod ? builtin
          : typed(['if', ['result', 'f64'], accepts, ['then', builtin], ['else', missing]], 'f64')
      }
      generic = typed(dispatchByPtrType(tt, specific, inherited), 'f64')
    } else generic = missing
    // A host object owns its methods, a string's or an array's name among them:
    // the host answers for a receiver the summary cannot bound.
    generic = orHosts(held, t, generic)
    const cases = []
    if (strEmitter && mayBe(K.STRING)) cases.push([PTR.STRING, builtinResult(method, VAL.STRING, callMethod(t, strEmitter))])
    if (typedEmitter && mayBe(K.TYPED)) {
      // (a DataView shares the typed arrays' tag and has none of their methods)
      const answer = builtinResult(method, VAL.TYPED, callMethod(t, typedEmitter))
      cases.push([PTR.TYPED, receiverKind && isTypedArray(receiverKind) ? answer : typed(['if', ['result', 'f64'],
        boxedPtrTypeEq(['local.get', `$${t}`], PTR.TYPED, DATA_VIEW_FLAG, DATA_VIEW_FLAG), ['then', missing], ['else', answer]], 'f64')])
    }
    if (bufferEmitter && mayBe(K.BUFFER)) cases.push([PTR.BUFFER, builtinResult(method, VAL.BUFFER, callMethod(t, bufferEmitter))])
    // A boxed BigInt receiver (`x.toString(16)` on a carrier the program
    // could not kind) takes the `.bigint:` emitter; `t` holds the box, so the
    // emitter's readI64 unboxes it (ir/bigint.js holdsBits).
    const bigintEmitter = mayBe(K.BIGINT) && ctx.plans.bigint && builtinMethod(method, 'bigint')
    if (bigintEmitter) {
      mintsBigint(t, true)
      cases.push([PTR.BIGINT, builtinResult(method, VAL.BIGINT, callMethod(t, bigintEmitter))])
    }
    // Date carve-out — see dateAuxFallback's doc for the discrimination
    // rationale (.work/archive/printer-trio.md residual). `tt` is already computed
    // below (the ptr-type local this fork uses for its own STRING/TYPED
    // dispatch), so pass it through instead of paying for a second
    // `$__ptr_type` call.
    const fallback = mayBe(K.DATE) ? dateAuxFallback(t, method, callMethod, generic, tt) : generic
    const primitive = numEmitter ? asF64(callMethod(t, numEmitter)) : objectMethod ? generic : missing
    // A Boolean is an atom as well: its own methods (Boolean.prototype's
    // toString and valueOf), never a number's (`true.toString()` is "true").
    const boolean = method === 'toString' ? typed(['select', asF64(emit(['str', 'true'])), asF64(emit(['str', 'false'])),
      ['i64.eq', ['i64.reinterpret_f64', own()], ['i64.const', TRUE_NAN]]], 'f64') : method === 'valueOf' ? own() : missing
    let atom = numEmitter && mayBe(K.BOOL) ? typed(['if', ['result', 'f64'], isBoolAtom(own()), ['then', boolean], ['else', primitive]], 'f64') : primitive
    // So is a Symbol, in a program that makes them: its toString is its
    // descriptive string (module/symbol.js), after the arguments it ignores.
    if (method === 'toString' && numEmitter && ctx.features.symbols) {
      inc('__is_symbol', '__sym_string')
      atom = typed(['if', ['result', 'f64'], ['call', '$__is_symbol', ['i64.reinterpret_f64', own()]],
        ['then', block64(...parsed.normal.map(arg => ['drop', asF64(emit(arg))]),
          ['f64.reinterpret_i64', ['call', '$__sym_string', ['i64.reinterpret_f64', own()]]])],
        ['else', atom]], 'f64')
    }
    if (mayBe(K.NUMBER) || mayBe(K.BOOL) || mayBeUndef) cases.push([PTR.ATOM, atom])
    if (!bigintEmitter && mayBe(K.BIGINT)) cases.push([PTR.BIGINT, objectMethod ? generic : missing])
    let boxed = dispatchByPtrType(tt, cases, fallback)
    if (mayBeUndef) boxed = typed(['if', ['result', 'f64'],
      isNullish(typed(['local.get', `$${t}`], 'f64')),
      ['then', throwTypeErrorIR('read')], ['else', boxed]], 'f64')
    // Each mutually exclusive use owns its IR, including shared callback setup.
    const tagged = block64(
      ['local.set', `$${tt}`, ['call', '$__ptr_type', ['i64.reinterpret_f64', ['local.get', `$${t}`]]]], boxed)
    return typed(cloneIR(mayBe(K.NUMBER) ? ['if', ['result', 'f64'],
      ['f64.eq', ['local.get', `$${t}`], ['local.get', `$${t}`]],
      ['then', primitive],
      ['else', tagged]] : tagged), 'f64')
  }, true)
}

// 8b. A Number's method (toFixed, toPrecision, toExponential) on a receiver of no known kind: a Number's, the number
// NaN's with it (`x.toFixed(2)` of NaN is "NaN", 21.1.3.3 step 4).
function tryRuntimeNumberMethod(c) {
  const numEmitter = builtinMethod(c.method, 'number')
  if (c.vt || !numEmitter) return
  return forked(c, (o, held) => typed(['if', ['result', 'f64'], isNumberIR(asF64(emit(o))),
    ['then', asF64(held.callMethod(o, numEmitter))],
    ['else', otherCall(held)]], 'f64'))
}

// A known own slot or getter precedes builtin methods. Read the property through
// the shared accessor path, holding the receiver before arguments can replace it.
function trySchemaClosureCall(c) {
  const { obj, method, parsed } = c
  if (c.skipOwn) return
  const view = ctx.summary.at(ctx.func.current), sid = view.objectSidOfExpr(obj)
  const shapes = view.shapesOfExpr(obj)
  if (!shapes?.length) return
  const own = shapes.filter(id => ctx.schema.list[id]?.some(p => p === method || p === method + ACCESSOR_GET))
  if (!own.length) return
  const mayDelete = own.some(id => ctx.summary.deletableSchema(id))
  const recv = temp('ownRecv'), value = storedValue(obj)
  copyReceiverFacts(obj, recv)
  if (sid != null) (ctx.func.refinements ??= new Map()).set(recv, { schemaId: sid, notNullish: view.mayBeNullishExpr(obj) === false })
  view.alias(recv, obj, false)
  try {
    const kind = view.kindOfExpr(['.', recv, method])
    const prop = ['.', recv, method], propRead = asF64(emit(prop)), self = typed(['local.get', `$${recv}`], 'f64')
    const callOf = (fn, parsed) => mayBeHostFn(kind) ? callMaybeHost(fn, parsed, self)
      : ctx.closure.call ? ownMethodCall(fn, parsed, tagOf(kind) !== K.CLOSURE || isNullable(kind), self, ctx.closure.targetsOf(kind))
      : emitNonCallable(prop, parsed, fn)
    let call
    if (own.length === shapes.length && !mayDelete) call = callOf(propRead, parsed)
    else {
      const tag = ['i64.and', ['i64.reinterpret_f64', ['local.get', `$${recv}`]], ['i64.const', OBJECT_SCHEMA_HI_MASK]]
      let guard
      for (const id of own) {
        const match = ['i64.eq', cloneIR(tag), ['i64.const', objectSchemaGuardHex(id)]]
        guard = guard ? ['i32.or', guard, match] : match
      }
      if (mayDelete) {
        includeModule('collection')
        guard = ['i32.and', guard, asI32(ctx.core.emit.__holds_member(recv, ['str', method]))]
      }
      const either = (test, fn, parsed) => typed(['if', ['result', 'f64'], test, ['then', callOf(fn, parsed)],
        ['else', builtinResult(method, c.vt, runTyped({ ...c, obj: recv, parsed, callMethod: caller(parsed, method), skipOwn: true }))]], 'f64')
      // (arguments that compute stand once, behind the member's read)
      call = heldArgs(parsed, countHeld(parsed), false, (args, setup) => {
        if (!setup.length) return either(guard, propRead, args)
        const holds = tempI32('own'), fn = temp('vp')
        return block64(['local.set', `$${holds}`, guard],
          ['local.set', `$${fn}`, ['if', ['result', 'f64'], ['local.get', `$${holds}`], ['then', propRead], ['else', undefExpr()]]],
          ...setup, either(['local.get', `$${holds}`], typed(['local.get', `$${fn}`], 'f64'), args))
      })
    }
    return block64(['local.set', `$${recv}`, value], call)
  } finally { view.unalias(recv) }
}

// Whether a receiver of no known kind may be an object the host handed the module, whose own method of the name the
// host then calls.
// (`hosted`: `forked` has asked it already)
const mayBeHosts = ({ obj, vt, hosted }) => !hosted && vt == null && !strictCode() && mayHoldHostValue(ctx.summary?.at(ctx.func.current)?.kindOfExpr(obj))
// `rest`, but for a host object in the name `o` the host's method.
const orHosts = (c, o, rest) => !mayBeHosts(c) ? rest : typed(['if', ['result', 'f64'], ptrTypeEq(asF64(emit(o)), PTR.EXTERNAL),
  ['then', asF64(externalMethodFallback({ obj: o, method: c.method, parsed: c.parsed, leg: true }))], ['else', asF64(rest)]], 'f64')
// The call beside a builtin's, of a value in the name `c.obj` whose kind has no method of the name and that holds none of
// its own: the host's method, or a TypeError after the arguments (ECMA-262 13.3.6.2 step 4).
const otherCall = (c) => asF64(orHosts(c, c.obj, emitNonCallable(undefExpr(), c.parsed)))

// 10. A method whose emitter takes any receiver: one kind's prototype has it (an array's `push`, a string's `trim`, a
// Date's `getTime`) and its code reads the value as that kind's. It runs on a value of a kind that has it
// (method-presence.js), after the value's own member of the name where it may hold one; any other value takes
// `otherCall`. A receiver of one known kind is tested by neither.
function tryGenericEmitter(c) {
  const { obj, method, parsed, vt, k } = c
  // (a RegExp's `test` and `exec` have the form of its kind alone)
  const ofRegex = !vt && !builtinMethod(method) && hasTag(k, K.REGEX) && ctx.module.demanded.has('regex')
  const kind = ofRegex ? VAL.REGEX : vt, generic = builtinMethod(method, ofRegex ? VAL.REGEX : null)
  // (an object or a dictionary is given Object.prototype's alone; a char read of two arguments is a value's own member
  // where the receiver is no string, tryRuntimePtrTypeFork)
  if (!generic || (vt === VAL.OBJECT || vt === VAL.HASH) && !objectHas(method) || vt !== VAL.STRING && strIndexSurplus(method, parsed)) return
  const receivers = methodReceivers(k, method), hosts = mayBeHosts(c)
  // none of the kinds the receiver may be has the method: an own member's call, the host's, or a TypeError
  if (receivers.kind === 0) return hosts || mayOwnMethod(method, k) ? undefined : emitNonCallable(obj, parsed)
  const own = mayOwnMethod(method, k)
  // (a key left out is undefined, of an empty spread too)
  const emitter = COLLECTION_METHODS.has(method) ? Object.assign((recv, key = [, undefined], ...rest) => generic(recv, key, ...rest), { argc: builtinArity(generic, `.${method}`) }) : generic
  const run = (recv, call) => trySpliceInsert(null, recv, method, call.parsed) ?? call.callMethod(recv, emitter)
  if (receivers.every && !hosts && !own) return builtinAlone(obj, method, kind, run(obj, c))
  return forked(c, (o, held) => {
    // (a dropped call keeps the statement's expectation, so a builtin skips the result it would compute, `.push`'s
    // length; one beside another arm gives its value)
    const expect = ctx.func._expect, x = () => asF64(emit(o)), beside = () => { ctx.func._expect = null; return builtinResult(method, kind, run(o, held)) }
    if (receivers.every) return orHosts(held, o, beside())
    const has = receivers.test(x)
    if (own || hosts) return typed(['if', ['result', 'f64'], has, ['then', beside()], ['else', otherCall(held)]], 'f64')
    ctx.func._expect = expect
    return behind([['if', ['i32.eqz', has], ['then', ['drop', emitNonCallable(undefExpr(), held.parsed)]]]], builtinAlone(obj, method, kind, run(o, held)))
  })
}
// What a receiver of no known kind holds under a name (`$__member_of`), read by the host of its own (`$__member_of_host`):
// GetV, which throws of a nullish one; undefined of a Number or a string, whose methods the strategies before have tried.
const memberOf = (hosts) => {
  const fn = hosts ? '__member_of_host' : '__member_of', tag = (t) => `(i32.eq (local.get $t) (i32.const ${BOX_TAG0 + t}))`
  ctx.runtime.throws = true
  inc(fn, '__dyn_get_expr', '__throw_property_nullish')
  if (hosts) { inc('__ext_method'); setLinkDemand('external') }
  ctx.core.stdlib[fn] ??= () => `(func $${fn} (param $o i64) (param $k i64) (result i64) (local $t i32)
    (if (i32.or (i64.eq (local.get $o) (i64.const ${NULL_NAN})) (i64.eq (local.get $o) (i64.const ${UNDEF_NAN}))) (then (call $__throw_property_nullish) (unreachable)))
    (local.set $t (i32.wrap_i64 (i64.shr_u (local.get $o) (i64.const ${LAYOUT.TAG_SHIFT}))))
    ${hosts ? `(if ${tag(PTR.EXTERNAL)} (then (return (call $__ext_method (local.get $o) (local.get $k)))))` : ''}
    (if (i32.or (f64.eq (f64.reinterpret_i64 (local.get $o)) (f64.reinterpret_i64 (local.get $o))) ${tag(PTR.STRING)}) (then (return (i64.const ${UNDEF_NAN}))))
    (call $__dyn_get_expr (local.get $o) (local.get $k)))`
  return fn
}
// `use` of the receiver's name, read again as often as its code asks: any other expression is evaluated once, into a
// local that keeps what is known of it, and so is a name where code between may write it (`always`).
function onceHeld(obj, use, always = false) {
  if (typeof obj === 'string' && !always) return use(obj)
  const recv = temp('recv'), view = ctx.summary.at(ctx.func.current), expect = ctx.func._expect, value = asF64(storedValue(obj))
  if (typeof obj === 'string') staged(recv, obj)
  copyReceiverFacts(obj, recv)
  view.alias(recv, obj, false)
  try {
    ctx.func._expect = expect
    return behind([['local.set', `$${recv}`, value]], use(recv))
  } finally { view.unalias(recv) }
}

// 11. Dynamic property function call on non-external values. Two emission shapes:
// (1) closure-only fork — receiver carries no PTR.EXTERNAL (sidecar-bearing static
//     types OR wasi target, where __ext_invoke doesn't exist); and (2) full fork
//     adding a PTR.EXTERNAL → __ext_invoke leg for opaque js receivers.
// Gated on ctx.module.demanded.has('fn'), not bare ctx.closure.call truthiness:
// the latter only proves the `fn` module is LOADED, which eager preload
// (region-arena / opts._eagerStdlib) makes true for every compile regardless
// of source content. A program that never demanded 'fn' cannot have created a
// closure value anywhere, so no receiver of unknown type could ever hold one
// as an own property — this whole dynamic-dispatch strategy is moot and MUST
// decline (falling through to strategy 12's externalMethodFallback, which is
// the actual reject for e.g. `[3,1,2].frobnicate()` — see src/ctx.js's
// ctx.module.demanded doc). `ctx.closure.call` itself stays the join's second
// half: eager preload means it's callable even when demanded is empty, so the
// IR-building code below is unaffected once this gate lets a real case through.
function tryDynamicPropCall({ obj, method, parsed, vt, k, callMethod }) {
  if (ctx.closure.call && ctx.module.demanded.has('fn')) {
    // A proven closure's unshadowed call is an invocation, not a property
    // dispatch. This includes protocol methods narrowed by typeof guards.
    const own = ctx.summary.mayCallOwn(method, k)
    if (vt === VAL.CLOSURE && method === 'call' && !parsed.hasSpread && !own) {
      const invoke = (fn, receiver, ...args) => ctx.closure.call(
        asF64(emit(fn)), args, false, false, receiver == null ? null : asF64(storedValue(receiver)))
      invoke.argc = Infinity   // the closure takes every argument
      return callMethod(obj, invoke)
    }
    // Its `bind` is Function.prototype.bind's: the bound function (module/function.js).
    if (vt === VAL.CLOSURE && method === 'bind' && !own)
      return ctx.closure.bound(emit(obj), parsed.hasSpread
        ? [buildArrayWithSpreads(reconstructArgsWithSpreads(parsed.normal, parsed.spreads))] : parsed.normal, parsed.hasSpread)
    includeForRuntimeKeyIteration()
    if (strictCode())
      err(`strict mode: method call \`${typeof obj === 'string' ? obj : '<expr>'}.${method}(...)\` on a value of unknown type pulls dynamic dispatch stdlib. Annotate the receiver type or pass { strict: false }.`)
    const objTmp = temp('mobj')
    holds(objTmp, obj)
    const propTmp = temp('mprop')
    // The program summary names the receiver's shape (an element of an array
    // of one shape, a field of one shape), or that shape or nullish: one
    // masked compare proves the tag and schema at runtime, then the method is
    // a payload-slot load. The only other value the summary admits is
    // nullish (an out-of-range element), which JS answers with a TypeError.
    const rk = ctx.summary?.kindOfExpr(obj)
    const sid = rk != null && tagOf(rk) === K.OBJECT && paramOf(rk) !== UNKNOWN ? paramOf(rk) : null
    const slot = sid != null ? ctx.schema.list[sid]?.indexOf(method) : -1
    const bits = ['i64.reinterpret_f64', ['local.get', `$${objTmp}`]]
    const slotLoad = () => schemaValueIR(['local.get', `$${objTmp}`], slot, ctx.abi.object.ops.load(['i32.wrap_i64', ['i64.and', bits, ['i64.const', LAYOUT.OFFSET_MASK]]], slot), sid)
    // An element read the interval prover puts in bounds is exactly the shape.
    const exact = slot >= 0 && (!isNullable(rk) || isPresentArrayElement(obj))
    let propRead = exact ? typed(slotLoad(), 'f64')
      : slot >= 0
      ? typed(['if', ['result', 'f64'],
          ['i64.eq', ['i64.and', bits, ['i64.const', OBJECT_SCHEMA_HI_MASK]], ['i64.const', objectSchemaGuardHex(sid)]],
          ['then', slotLoad()],
          ['else', throwTypeErrorIR('read')]], 'f64')
      // Primitive receivers skip the override probe — see sidecarOverride (own-method.js).
      : typed(['if', ['result', 'f64'],
          ['i32.and',
            ['f64.ne', ['local.get', `$${objTmp}`], ['local.get', `$${objTmp}`]],
            ['i64.ne',
              ['i64.and', bits, ['i64.const', i64Hex(BigInt(LAYOUT.TAG_MASK) << BigInt(LAYOUT.TAG_SHIFT))]],
              ['i64.const', i64Hex(BigInt(PTR.STRING) << BigInt(LAYOUT.TAG_SHIFT))]]],
          ['then', ['f64.reinterpret_i64', ['call', '$__dyn_get_expr', bits, asI64(emit(['str', method]))]]],
          ['else', undefExpr()]], 'f64')
    if (ctx.transform.accessorNames?.has(method) && (vt == null || vt === VAL.OBJECT || vt === VAL.CLOSURE)) {
      const view = ctx.summary.at(ctx.func.current)
      view.alias(objTmp, obj, false)
      try { propRead = emit(['.', objTmp, method]) }
      finally { view.unalias(objTmp) }
    }
    // The receiver may be a host object, whose method the host reads; the
    // method, what a slot or a property holds, may be a host function.
    const hostRecv = slot < 0 && !usesDynProps(vt) && ctx.transform.targetProfile.envImports
    const hostFn = mayBeHostFn(ctx.summary.at(ctx.func.current).kindOfExpr(['.', obj, method]))
    const closureOnly = !hostRecv && !hostFn
    if (!parsed.hasSpread && method !== 'call' && method !== 'apply' && method !== 'bind' && ctx.closure.apart(parsed.normal)) {
      // (the member read by a function of the module too, a nullish receiver its throw)
      const known = slot >= 0 || ctx.transform.accessorNames?.has(method), as = hostResultAs(methodValType(method, obj, vt, ctx)), recv = typed(['local.get', `$${objTmp}`], 'f64')
      if (!closureOnly) setLinkDemand('external')
      const read = known ? propRead : typed(['f64.reinterpret_i64', ['call', `$${memberOf(hostRecv)}`, bits, asI64(emit(['str', method]))]], 'f64')
      return block64(['local.set', `$${objTmp}`, asF64(emit(obj))],
        ...(known && slot < 0 && (vt == null || censusMaybeUndefined(obj)) ? [['if', isNullish(recv), ['then', ['drop', throwTypeErrorIR()]]]] : []),
        ctx.closure.callApart(read, parsed.normal, recv, closureOnly ? null : { as, quiet: handsPrimitives(parsed) }, true))
    }
    if (slot >= 0) inc('__ptr_type'); else inc('__dyn_get_expr', '__ptr_type')
    const as = hostResultAs(methodValType(method, obj, vt, ctx))
    if (!closureOnly) { includeHostInvoke(as); setLinkDemand('external') }
    if (hostRecv) {
      inc('__ext_method')
      propRead = typed(['if', ['result', 'f64'], ptrTypeEq(['local.get', `$${objTmp}`], PTR.EXTERNAL),
        ['then', ['f64.reinterpret_i64', ['call', '$__ext_method', bits, asI64(emit(['str', method]))]]],
        ['else', propRead]], 'f64')
    }
    // The closure leg passes its arguments inline (the closure ABI's slots);
    // only a spread call, or the host leg's `__ext_invoke`, needs them as an
    // array. Arguments are evaluated once before the callability check,
    // after the receiver and the property read (JS order), and each leg
    // reads the temps: the array is built inside the host leg alone.
    const setup = []
    let closureArgs, extArrayIR, arrTmp
    if (parsed.hasSpread) {
      const arrayIR = buildArrayWithSpreads(reconstructArgsWithSpreads(parsed.normal, parsed.spreads))
      arrTmp = temp('margs')
      setup.push(['local.set', `$${arrTmp}`, asF64(arrayIR)])
      closureArgs = [typed(['local.get', `$${arrTmp}`], 'f64')]
      extArrayIR = ['local.get', `$${arrTmp}`]
    } else {
      const tmps = parsed.normal.map((a, i) => { const t = temp('marg'); setup.push(['local.set', `$${t}`, ctx.closure.argIR(a)]); return t })
      closureArgs = tmps.map(t => typed(['local.get', `$${t}`], 'f64'))
      if (!closureOnly) {
        const arr = allocPtr({ type: PTR.ARRAY, len: tmps.length, tag: 'margs' })
        extArrayIR = ['block', ['result', 'f64'], arr.init,
          ...tmps.map((t, i) => ['f64.store', ['i32.add', ['local.get', `$${arr.local}`], ['i32.const', i * 8]], ['local.get', `$${t}`]]),
          arr.ptr]
      }
    }
    const missing = throwTypeErrorIR('call')
    const hostCallee = ptrTypeEq(['local.get', `$${propTmp}`], PTR.EXTERNAL)
    const fallback = closureOnly ? missing
      : ['if', ['result', 'f64'], !hostFn ? ptrTypeEq(['local.get', `$${objTmp}`], PTR.EXTERNAL)
          : hostRecv ? ['i32.or', ptrTypeEq(['local.get', `$${objTmp}`], PTR.EXTERNAL), hostCallee] : hostCallee,
          ['then', hostInvoke(
            ['i64.reinterpret_f64', ['local.get', `$${propTmp}`]],
            ['i64.reinterpret_f64', ['local.get', `$${objTmp}`]],
            ['i64.reinterpret_f64', extArrayIR], as)],
          ['else', missing]]
    let dispatch = ['if', ['result', 'f64'], ptrTypeEq(['local.get', `$${propTmp}`], PTR.CLOSURE),
      ['then', ctx.closure.call(typed(['local.get', `$${propTmp}`], 'f64'), closureArgs, parsed.hasSpread, false, typed(['local.get', `$${objTmp}`], 'f64'))],
      ['else', fallback]]
    // Function.prototype's `call`, `apply` and `bind`, where the function holds no own one under the name.
    const inherited = (value) => {
      const fn = ptrTypeEq(['local.get', `$${objTmp}`], PTR.CLOSURE)
      return ['if', ['result', 'f64'], own ? ['i32.and', fn, ['i32.eqz', ptrTypeEq(['local.get', `$${propTmp}`], PTR.CLOSURE)]] : fn,
        ['then', value], ['else', dispatch]]
    }
    // Method closures observe the explicit receiver; lexical arrows ignore it. A spread call's
    // arguments are one array: the receiver is its first, and the arguments the rest of it for
    // `call`, the list its second for `apply`.
    if (method === 'call' || method === 'apply' && closureArgs.length <= 2) {
      const at = (i) => { inc('__arr_idx'); return typed(['call', '$__arr_idx', asI64(closureArgs[0]), ['i32.const', i]], 'f64') }
      const list = !parsed.hasSpread ? method === 'apply' && closureArgs.length === 2 ? closureArgs[1] : null
        : method === 'apply' ? at(1) : ctx.core.emit['.slice'](arrTmp, [, 1])
      dispatch = inherited(ctx.closure.call(typed(['local.get', `$${objTmp}`], 'f64'),
        list ? [list] : closureArgs.slice(1), !!list, false, parsed.hasSpread ? at(0) : closureArgs[0]))
    }
    // `bind` makes the bound function (module/function.js).
    if (method === 'bind') dispatch = inherited(ctx.closure.bound(typed(['local.get', `$${objTmp}`], 'f64'), closureArgs, parsed.hasSpread))
    return block64(
      ['local.set', `$${objTmp}`, asF64(emit(obj))],
      ...(slot < 0 && (vt == null || censusMaybeUndefined(obj))
        ? [['if', isNullish(typed(['local.get', `$${objTmp}`], 'f64')), ['then', ['drop', throwTypeErrorIR()]]]]
        : []),
      ['local.set', `$${propTmp}`, propRead],
      ...setup, dispatch)
  }
}

// The method `name` of the host object whose bits are `recv`, and the call of a host function `fn` (its bits) on it, its
// result converted to the primitive the call is typed as (`as`). Up to four primitive arguments go inline: the host can
// keep nothing the call hands it, and the module builds no array (interop.js __ext_invoke_inline).
const hostMethod = (recv, name) => {
  includeForRuntimeKeyIteration()
  setLinkDemand('external')
  inc('__ext_method')
  return ['call', '$__ext_method', recv, asI64(emit(['str', name]))]
}
export const handsPrimitives = (parsed) => !parsed.hasSpread && parsed.normal.length <= 4 &&
  parsed.normal.every(a => primitiveKind(ctx.summary?.at(ctx.func.current)?.kindOfExpr(a)))
function hostCall(fn, recv, parsed, as) {
  if (handsPrimitives(parsed)) {
    inc('__ext_invoke_inline')
    ctx.module.keepsNothing.add('$__ext_invoke_inline')
    const args = parsed.normal.map(a => asI64(storedValue(a)))
    while (args.length < 4) args.push(['i64.const', UNDEF_NAN])
    return ['f64.reinterpret_i64', ['call', '$__ext_invoke_inline', fn, recv, ['i32.const', parsed.normal.length], ['i32.const', as], ...args]]
  }
  includeHostInvoke(as)
  return hostInvoke(fn, recv, ['i64.reinterpret_f64', buildArrayWithSpreads(reconstructArgsWithSpreads(parsed.normal, parsed.spreads))], as)
}

// 12. Unknown callee — assume external method. Total: always returns.
// `leg`: the host's arm beside a builtin's, which a host object alone takes: no deopt.
function externalMethodFallback({ obj, method, parsed, leg = false }) {
  // A method no builtin has here is unsupported; one of another kind's, or an own
  // record's that is missing, throws. Unknown receivers may still be host objects, dispatched below.
  const vt = typeof obj === 'string' ? (lookupValType(obj) ?? valTypeOf(obj)) : valTypeOf(obj)
  if (vt != null && vt !== VAL.OBJECT && vt !== VAL.HASH && anyMethod(method)) return emitNonCallable(obj, parsed)
  if (vt != null && vt !== VAL.OBJECT && vt !== VAL.HASH)
    err(`\`${typeof obj === 'string' ? obj : '<expr>'}.${method}(...)\` — '${method}' is not implemented for a ${vt} receiver, and jz-native values have no host fallthrough (the call could only yield undefined). Check the method name; if it's a real JS API, it's a missing jz builtin.`)
  if (vt === VAL.OBJECT || vt === VAL.HASH) {
    // GetV(obj, method) on a nullish base throws during the property read, so
    // the arguments stay unevaluated on that arm; a present receiver evaluates
    // them and then throws for the non-callable member. Both arms throw, so the
    // test costs nothing a run reaches — no maybe-undefined census gates it,
    // and that census under-approximates an out-of-bounds element read anyway.
    // A property a host value filled may hold a host function, which the host calls.
    const rt = temp('mrecv')
    holds(rt, obj)
    const recv = () => typed(['local.get', `$${rt}`], 'f64')
    const view = ctx.summary.at(ctx.func.current), hostFn = mayBeHostFn(view.kindOfExpr(['.', obj, method]))
    const value = asF64(emit(obj))
    let call
    if (hostFn) {
      copyReceiverFacts(obj, rt)
      view.alias(rt, obj, false)
      try { call = callMaybeHost(emit(['.', rt, method]), parsed, recv()) } finally { view.unalias(rt) }
    } else call = emitNonCallable(obj, parsed, recv())
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${rt}`, value],
      ['if', ['result', 'f64'], isNullish(recv()),
        ['then', throwTypeErrorIR()],
        ['else', call]]], 'f64')
  }
  if (strictCode())
    err(`strict mode: method call \`${typeof obj === 'string' ? obj : '<expr>'}.${method}(...)\` on a value of unknown type falls through to host \`__ext_invoke\`. Annotate the receiver type or pass { strict: false }.`)
  // RequireObjectCoercible (ES 13.3 — the nullish-receiver
  // check) must run BEFORE the target-capability branch below chooses
  // host `__ext_invoke` dispatch vs the wasi no-op stub — a member-access
  // semantic, not a dispatch-strategy detail. The nullish check
  // originally lived AFTER the `!envImports` early return a few lines down:
  // under host:'wasi' (envImports always false) that return fired first on
  // EVERY call reaching this TOTAL fallback, so the check below it was dead
  // code — a genuinely nullish receiver (e.g. `m.get('missing').toFixed(2)`
  // with no closures anywhere else in the program, so strategy 8b never
  // engaged) silently read `undefined` instead of throwing, while the
  // identical js-host build (envImports=true) reached the same check and
  // threw correctly. `censusMaybeUndefined` is the same narrow, load-bearing
  // gate every other site in this design uses (see tryRuntimePtrTypeFork's
  // comment for the measured SIZE cost of gating on "vt unknown" alone
  // instead) — a receiver that is provably never nullish takes the ORIGINAL,
  // byte-identical path below, unaffected by this fix.
  const mayBeUndef = censusMaybeUndefined(obj)
  const dispatch = (recv) => {
    // Under wasi there is no host `__ext_invoke` — the call lowers to a
    // no-op returning `undefined`. This is by-design so polymorphic code
    // can target js and wasi from one source; users who want fail-fast
    // pass `strict: true` (handled above).
    if (!ctx.transform.targetProfile.envImports) return undefExpr()
    if (!leg) warnDeopt('deopt-method', `method call \`${exprText(obj) ?? '<expr>'}.${method}(…)\` on a value whose type couldn't be resolved dispatches through the JS host (\`__ext_invoke\`) — a wasm→JS round-trip per call, orders of magnitude slower than a direct call. Restructure so the receiver's type is provable, or keep it off the hot path.`)
    const held = temp('hostReceiver'), bits = ['i64.reinterpret_f64', ['local.get', `$${held}`]]
    return block64(['local.set', `$${held}`, recv], hostCall(hostMethod(bits, method), bits, parsed, hostResultAs(methodValType(method, obj, null, ctx))))
  }
  if (!mayBeUndef) return dispatch(asF64(emit(obj)))
  // Evaluate the receiver once, guard first, THEN pick the host/no-op
  // dispatch strategy for the non-null arm — the method name/args are only
  // evaluated on that arm (matches real JS: GetV(obj,'method') on a
  // nullish base throws before Arguments is ever evaluated).
  const rt = temp('mrecv')
  return typed(['block', ['result', 'f64'],
    ['local.set', `$${rt}`, asF64(emit(obj))],
    ['if', ['result', 'f64'],
      isNullish(typed(['local.get', `$${rt}`], 'f64')),
      ['then', throwTypeErrorIR()],
      ['else', dispatch(typed(['local.get', `$${rt}`], 'f64'))]]], 'f64')
}

const TYPED_STRATEGIES = [
  tryBoxedDelegate, trySchemaClosureCall, trySidecarToPrimitive, tryStaticDispatch, tryRuntimePtrTypeFork,
  tryRuntimeNumberMethod, tryGenericEmitter, tryDynamicPropCall,
  externalMethodFallback,
]
const runTyped = (c) => { for (const strategy of TYPED_STRATEGIES) { const r = strategy(c); if (r !== undefined) return r } }

// A builtin's emitter run on the receiver, with the arguments `parsed`. A known kind does not prove presence: GetV rejects
// a missing receiver before argument evaluation, for qualified and generic builtin handlers. An argument of a `push` may
// give the receiver's binding another array: the one pushed to is held, and the pointer it moved to goes to the binding
// only where it still names that array (`stagedBindings`).
const caller = (parsed, method) => (objArg, methodEmitter) => {
  const named = typeof objArg === 'string'
  const present = ctx.summary?.at(ctx.func.current).mayBeNullishExpr(objArg) !== true || named && repOf(objArg)?.ptrKind != null
  if (present && !(named && method === 'push' && countHeld(parsed) >= 0 && !keepsName(objArg, method)))
    return emitMethodCallSpread(objArg, methodEmitter, parsed, method)
  const recv = temp('methodRecv'), value = storedValue(objArg)
  copyReceiverFacts(objArg, recv)
  if (named) staged(recv, objArg)
  const result = emitMethodCallSpread(recv, methodEmitter, parsed, method)
  return present ? behind([['local.set', `$${recv}`, value]], result) : guardMethodReceiver(recv, value, result, objArg)
}
// The temporary `held` stands for the binding `name`, which follows an array it moves (emit-assign.js persistBindingPtr).
const staged = (held, name) => { (ctx.func.stagedBindings ??= new Map()).set(held, name) }

const guardMethodReceiver = (recv, value, result, obj) => laidApart()
  ? behind([['local.set', `$${recv}`, ['call', `$${present()}`, asF64(value)]]], result)
  : behind([['local.set', `$${recv}`, value],
    ['if', isNullish(typed(['local.get', `$${recv}`], 'f64'), obj), ['then', ['drop', throwTypeErrorIR('read')]]]], result)
// Its argument, which is no nullish one: the test and the throw in one function of the module.
const present = () => {
  ctx.runtime.throws = true
  inc('__present', '__throw_property_nullish')
  ctx.core.stdlib.__present ??= () => `(func $__present (param $v f64) (result f64)
    (if (i32.or (i64.eq (i64.reinterpret_f64 (local.get $v)) (i64.const ${NULL_NAN})) (i64.eq (i64.reinterpret_f64 (local.get $v)) (i64.const ${UNDEF_NAN}))) (then (call $__throw_property_nullish) (unreachable)))
    (local.get $v))`
  return '__present'
}

// 0. A class method (jzify/classes.js): a direct call of the class's function
// with the receiver when the summary names the receiver's class; a schema-id
// compare per class that has the method when it does not, every other
// receiver taking the chain below on the same value.
function tryClassMethodCall(c) {
  const count = countHeld(c.parsed)
  // (arguments that compute stand once, ahead of the arms of a receiver of several classes)
  return count < 0 || !forksByClass(c.obj, c.method) ? classCall(c) : onceHeld(c.obj, (o) => heldArgs(c.parsed, count, false, (parsed, setup) =>
    behind(setup, classCall({ ...c, obj: o, parsed, callMethod: caller(parsed, c.method) }))), true)
}
function classCall(c) {
  const { obj, method, parsed } = c
  const args = []
  for (let pos = 0; pos <= parsed.normal.length; pos++) {
    for (const s of parsed.spreads) if (s.pos === pos) args.push(['...', s.expr])
    if (pos < parsed.normal.length) args.push(parsed.normal[pos])
  }
  return classMethodCall(obj, method, args, (recv) => runTyped({ ...c, obj: recv, vt: null }))
}

// The methods of a string that take a pattern or a text (module/regex.js byValue).
const MATCHED = new Set(['search', 'match', 'matchAll', 'replace', 'replaceAll', 'split'])
// A method of a receiver of no known kind as a call of one function of the module (emit/apart.js), a method and what is told of
// its arguments. Ahead of arguments that compute, the member is read here: a builtin's name, that is, whose member is one read.
function methodApart(obj, method, parsed) {
  if (!isApart() || parsed.hasSpread || !isAnything(obj)) return
  const told = toldOf(parsed.normal), lends = countHeld(parsed) >= 0
  // (a pattern's method at a site that hands it none stays there: the function would hold the runtime's matcher for any value)
  if (told?.[0] === 0 && MATCHED.has(method) && ctx.module.demanded.has('regex') && !hasTag(kindOf(parsed.normal[0]), K.REGEX)) return
  if (!told || lends && (!RESOLVED_PROP_MODULES[method] || ctx.transform.accessorNames?.has(method))) return
  const fn = apartFn(`${method}(${told})${lends ? ' lent' : ''}`, told, (args) => emitMethodCall(['.', RECEIVER, method], parseCallArgs(args), args), { lends })
  if (!lends) return apartCall(fn, [asF64(storedValue(obj))], parsed.normal, obj)
  const recv = temp('ar'), held = () => typed(['local.get', `$${recv}`], 'f64')
  return behind([['local.set', `$${recv}`, ['call', `$${present()}`, asF64(storedValue(obj))]]],
    apartCall(fn, [held(), ...(fn.lent ? [fn.lent(asI64(held()))] : [])], parsed.normal, obj))
}

/** Method-call dispatch: `obj.method(args)`. Linear strategy chain, first
 *  match wins. 1–4 are context-free (LEADING_STRATEGIES); 5–12 share the
 *  resolved receiver type + callMethod shim via the dispatch-context record
 *  (TYPED_STRATEGIES — the last entry is total):
 *    1. SRoA flat-object method (read closure from `o#i` local)
 *    2. charCodeAt with statically-proven in-bounds index → i32 fast path
 *    3. splice with insert items → __arr_splice (the one method that delete+insert)
 *    4. fn.prop direct call to fn$prop (skipped for reassigned wrapper-composition)
 *    5. Boxed-schema receiver → delegate to inner value at slot 0 (+ writeback)
 *    6. Known own schema slot/getter call
 *    7. valueOf / toString — sidecar own-property shadow check
 *    8. Known-type static dispatch via .${vt}:${method}
 *    9. Unknown / guessed-ARRAY runtime ptr-type fork over string/typed vs generic
 *    10. Generic emitter (with collection/strIndex arity guards + object shadow)
 *    11. Dynamic property closure call (with PTR.EXTERNAL fallback if non-wasi)
 *    12. External method fallback via __ext_invoke (or undefined under wasi)
 */
/** `__builtin_member(r).m(…)`, the method the builtin's prototype gives `r` past any the program put before it (`super.set(k, v)`
 *  in a class over Map, jzify/open-model.js): the receiver and the arguments held, the builtin's dispatch asks for no own member. */
function emitBuiltinMember(recv, method, given) {
  const view = ctx.summary?.at(ctx.func.current), sets = [], held = []
  const hold = (node) => {
    if (Array.isArray(node) && node[0] === '...') return ['...', hold(node[1])]
    const t = temp('bm')
    sets.push(['local.set', `$${t}`, storedValue(node)])
    copyReceiverFacts(node, t)
    view?.alias(t, node, false)
    held.push(t)
    return t
  }
  const r = hold(recv), args = given.map(hold)
  try { return block64(...sets, asF64(builtinOnly(() => emitMethodCall(['.', r, method], parseCallArgs(args), args.length > 1 ? [',', ...args] : args[0])))) }
  finally { for (const t of held) view?.unalias(t) }
}

export function emitMethodCall(callee, parsed, callArgs) {
  const [, obj, method] = callee
  if (Array.isArray(obj) && obj[0] === '()' && obj[1] === BUILTIN_MEMBER) return emitBuiltinMember(obj[2], method, commaList(callArgs))
  const shared = methodApart(obj, method, parsed)
  if (shared) return shared
  // GetV rejects a nullish receiver before any method strategy or argument.
  // Keep the surviving value present throughout nested fallback dispatch.
  const view = ctx.summary?.at(ctx.func.current)
  // Native string receivers keep their externref carrier. Their builtin
  // rejects invalid receivers; routing through the boxed guard loses both
  // that carrier and the original charCodeAt bounds proof.
  const nativeString = typeof obj === 'string' && repOf(obj)?.carrier === 'jsstring'
  // A push of a build through its own binding (`xs = []; for (…) xs.push(v)`, the binding a `let`
  // an init call sets) follows the assignment with nothing between: the binding holds its array.
  // Through the name, the push finds the room its literal reserved (reps.js builderCapacity).
  const building = typeof obj === 'string' && method === 'push' && builderCapacity(obj) != null
  if (building && !ctx.func.refinements?.get(obj)?.notNullish && view?.mayBeNullishExpr(obj) === true)
    return withRefinements(new Map([[obj, { val: VAL.ARRAY, notNullish: true }]]), callee, () => emitMethodCall(callee, parsed, callArgs))
  if (!building && !nativeString && view?.mayBeNullishExpr(obj) === true && !isPresentArrayElement(obj)) {
    // (the receiver's emission overwrites the statement's expectation: a dropped
    // call keeps it, so a builtin skips the result it would compute, `.push`'s length)
    const expect = ctx.func._expect
    const recv = temp('methodRecv'), value = storedValue(obj)
    copyReceiverFacts(obj, recv)
    view.alias(recv, obj)
    try {
      ctx.func._expect = expect
      const result = emitMethodCall(['.', recv, method], parsed, callArgs)
      return guardMethodReceiver(recv, value, result, obj)
    } finally { view.unalias(recv) }
  }

  // Strategies 1–4 (context-free, order-sensitive, first match wins).
  for (const strategy of LEADING_STRATEGIES) {
    const r = strategy(callee, obj, method, parsed)
    if (r !== undefined) return r
  }

  let vt = valTypeOf(obj)
  // A reassigned slice/concat receiver may carry a stale `vt` — a reassignment
  // inside a nested closure escapes analyzeValTypes' poisoning (its walk stops
  // at `=>`). Drop to runtime dispatch, but only for guessy types: STRING/ARRAY
  // dispatch correctly either way, and BUFFER/TYPED are construction proofs
  // (`new ArrayBuffer`/`new XxxArray`) — the runtime String/Array fallback has
  // branches for each family, but keeping construction proofs avoids needless
  // dispatch. jzify also splits every `var x = init` into `let x; x = init`,
  // marking single-assignment vars "reassigned"; those constructions still
  // establish the receiver family.
  if (typeof obj === 'string' && isReassigned(ctx.func.body, obj)
    && (method === 'slice' || method === 'concat')
    && vt !== VAL.STRING && vt !== VAL.ARRAY
    && vt !== VAL.BUFFER && vt !== VAL.TYPED) vt = null

  // (`k`: what the summary says the receiver holds, or the emitter knows beside it)
  const c = { obj, method, parsed, vt, k: kindBeside(kindOf(obj), vt), callMethod: caller(parsed, method) }
  const cls = tryClassMethodCall(c)
  return cls !== undefined ? cls : runTyped(c)
}
