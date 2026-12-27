/**
 * The 12-strategy obj.method(args) dispatch chain: LEADING_STRATEGIES (context-free strategies 1-4) then TYPED_STRATEGIES (receiver-typed strategies 5-12), and emitMethodCall, the dispatcher itself.
 *
 * @module compile/emit/method-dispatch
 */

import { positionArgs, storedValue } from '../../bridge.js'
import { i64Hex, oobNanIR, OBJECT_SCHEMA_HI_MASK, objectSchemaGuardHex } from '../../../layout.js'
import { K, tagOf, tagsOf, paramOf, isNullable, hasTag, UNKNOWN } from '../../summary/index.js'
import { bitOf, core } from '../../summary/kind.js'
import { bodyOnlyCharCodeAtCalls } from '../../abi/string.js'
import { T, ACCESSOR_GET, isLeaf, isReassigned, callNode } from '../../ast.js'
import { RESOLVED_PROP_MODULES, includeForRuntimeKeyIteration, includeModule } from '../../autoload.js'
import { LAYOUT, PTR, ctx, emitArity, err, strictCode, inc, setLinkDemand, warnDeopt, holds, exprText } from '../../ctx.js'
import {
  BOXED_MUTATORS, TRUE_NAN, UNDEF_NAN, allocPtr, asF64, asI32, asI64, block64, boolBoxIR, cloneIR, deferBigintBox, dispatchByPtrType, freshId, isBoolAtom, isGlobal, isNullish, isNumberIR, materializeDeferredBigint, ptrOffsetIR, ptrTypeEq, reconstructArgsWithSpreads, temp, tempI32, throwTypeErrorIR, typed, undefExpr, usesDynProps, lenWord, storeLen,
} from '../../ir.js'
import { censusMaybeUndefined, valTypeOf } from '../../kind.js'
import { hostResultAs, methodValType } from '../../kind-traits.js'
import { VAL, lookupValType, repOf, builderCapacity } from '../../reps.js'
import { withRefinements } from '../flow-types.js'
import { inBoundsCharCodeAt } from '../../type.js'
import { representationProgramHasBigint } from '../representation-plan.js'
import { mayHoldHostValue } from '../func-exports.js'
import { buildArrayWithSpreads, callMaybeHost, emitMethodCallSpread, emitNonCallable, mayBeHostFn } from './call-args.js'
import { emit } from './dispatch.js'
import { classMethodCall } from './class-dispatch.js'
import { copyReceiverFacts, isPresentArrayElement, stringOps } from './shared.js'
import { sidecarOverride } from './own-method.js'
import { liftedPropOf } from '../analyze/func-namespaces.js'


// Internal index hooks and property getters share the emitter table with
// methods. Only public property registrations can supply a callable builtin;
// a source key such as "[]" must remain an ordinary property lookup.
const builtinMethod = (method, kind = null) => {
  if (!RESOLVED_PROP_MODULES[method]) return null
  const key = kind ? `.${kind}:${method}` : `.${method}`
  return ctx.core.getters.has(key) ? null : ctx.core.emit[key]
}

// A builtin's answer as a value among the answers other receivers give.
const builtinResult = (method, kind, value) => {
  value = materializeDeferredBigint(value)
  return methodValType(method, null, kind, ctx) === VAL.BOOL ? boolBoxIR(value) : asF64(value)
}
// The same of a call that runs the builtin alone, a raw Boolean where its kind says Boolean.
const builtinAlone = ({ obj, method, vt }, value) => methodValType(method, obj, vt, ctx) == null && methodValType(method, null, vt, ctx) === VAL.BOOL ? boolBoxIR(value) : value

// Map/Set methods whose generic (`.${method}`) emitter assumes a collection
// receiver and dereferences a key/value argument. Every one needs ≥1 argument
// (`.get(k)` / `.has(v)` / `.add(v)` / `.delete(v)` / `.set(k[,v])`), so a
// zero-arg call on a not-proven-collection receiver cannot be the collection
// op — it is a user/closure method and must not reach the collection emitter.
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
// Whether some object of the program may own a member of the name: a store
// the summary saw, a builtin's own property, a layout's field.
const ownMemberPossible = method => ctx.summary?.memberMayBeOwn(method) ||
  ctx.summary?.builtinMemberMayBeOwn(method) || ctx.schema.list.some(schema => schema.includes(method))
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
const tryArraySplice = (callee, obj, method, parsed) => method === 'splice' && valTypeOf(obj) === VAL.ARRAY && ctx.summary?.memberMayBeOwnOn('splice', VAL.ARRAY) === false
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
// `recv` is the local holding the receiver's raw f64 bits. The helper is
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
    : ptrTypeEq(['local.get', `$${recv}`], PTR.OBJECT)
  return typed(['if', ['result', 'f64'],
    ['i32.and', isObjectTag,
      ['i32.eq', ['call', '$__ptr_aux', ['i64.reinterpret_f64', ['local.get', `$${recv}`]]], ['i32.const', dateSid]]],
    ['then', callMethod(recv, dateEmitter)],
    ['else', fallback]], 'f64')
}

// Runtime discriminator for an unresolved/non-Date receiver of a Date-only
// flat emitter. Receiver and arguments evaluate once, in JS order. Argument
// temps let the Date emitter retain omitted-vs-explicit-undefined semantics;
// a host external receives the same values as an args array; other values
// throw after argument evaluation. Dynamic spreads are rejected because their
// runtime arity cannot preserve Date setters' optional-argument defaults.
function unresolvedDateMethod(obj, method, parsed) {
  const dateEmitter = builtinMethod(method, 'date')
  if (!dateEmitter || method === 'valueOf') return null
  const noArgs = emitArity(dateEmitter) <= 1
  if (parsed.hasSpread && !noArgs)
    err(`Spread arguments on Date method .${method}() with a non-Date or unresolved receiver are unsupported — spread's runtime-determined argument count can't preserve .${method}()'s optional-argument defaults; call with explicit positional arguments, or narrow the receiver to a provably-Date value first`)
  const recv = temp('dateRecv'), argv = temp('dateArgs'), pt = tempI32('datePt')
  const hostMethod = ctx.transform.targetProfile.envImports ? temp('dateMethod') : null
  const argTemps = parsed.hasSpread ? [] : parsed.normal.map(() => temp('dateArg'))
  inc('__ptr_type')
  let nonDate = throwTypeErrorIR('call')
  if (ctx.transform.targetProfile.envImports) {
    includeForRuntimeKeyIteration()
    const as = hostResultAs(methodValType(method, obj, null, ctx))
    inc('__ext_method'); includeHostInvoke(as)
    setLinkDemand('external')
    nonDate = typed(['if', ['result', 'f64'],
      ['i32.eq', ['local.get', `$${pt}`], ['i32.const', PTR.EXTERNAL]],
      ['then', hostInvoke(
        ['i64.reinterpret_f64', ['local.get', `$${hostMethod}`]],
        ['i64.reinterpret_f64', ['local.get', `$${recv}`]],
        ['i64.reinterpret_f64', ['local.get', `$${argv}`]], as)],
      ['else', nonDate]], 'f64')
  }
  const argNames = argTemps.map(name => name)
  const arrayArgs = parsed.hasSpread
    ? reconstructArgsWithSpreads(parsed.normal, parsed.spreads)
    : argNames
  const dispatch = block64(
    ['local.set', `$${pt}`, ['call', '$__ptr_type', ['i64.reinterpret_f64', ['local.get', `$${recv}`]]]],
    ...(hostMethod ? [['if', ['i32.eq', ['local.get', `$${pt}`], ['i32.const', PTR.EXTERNAL]],
      ['then', ['local.set', `$${hostMethod}`, ['f64.reinterpret_i64', ['call', '$__ext_method',
        ['i64.reinterpret_f64', ['local.get', `$${recv}`]], asI64(emit(['str', method]))]]]]]] : []),
    ...argTemps.map((name, i) => ['local.set', `$${name}`, asF64(storedValue(parsed.normal[i]))]),
    ['local.set', `$${argv}`, asF64(buildArrayWithSpreads(arrayArgs))],
    dateAuxFallback(recv, method,
      (r, emitter) => emitArity(emitter) <= 1 ? emitter(r) : emitter(r, ...argNames), nonDate, pt))
  return block64(
    ['local.set', `$${recv}`, asF64(emit(obj))],
    ['if', ['result', 'f64'], isNullish(['local.get', `$${recv}`]),
      ['then', throwTypeErrorIR()],
      ['else', dispatch]])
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
  const { obj, method, parsed, vt, callMethod } = c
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
      const onFallback = (o) => asF64(vt ? callMethod(o, builtin) : orHosts(c, o, dateAuxFallback(o, method, callMethod, callMethod(o, builtin))))
      return sidecarOverride(emit(obj), method,
        (p, o) => ctx.closure.call(typed(['local.get', `$${p}`], 'f64'), [], false, false, typed(['local.get', `$${o}`], 'f64')),  // CALL the override
        onFallback, vt)                                                      // else the builtin method
    }
  }
}

// 7. Known type → static dispatch. Sidecar-bearing builtins can still have an
// own callable property with the same name; when the summary observed such a
// write, probe it before falling back to the prototype emitter.
function tryStaticDispatch(c) {
  const { obj, method, parsed, vt, callMethod } = c
  const emitter = vt && builtinMethod(method, vt)
  if (!emitter) return
  const mayShadow = vt !== VAL.STRING && usesDynProps(vt) &&
    ctx.summary?.memberMayBeOwnOn(method, vt) && ctx.closure.call && ctx.core.emit.str
  if (!mayShadow) return builtinAlone(c, callMethod(obj, emitter))

  includeModule('collection')
  const callOverride = (prop, receiver) => ownMethodCall(typed(['local.get', `$${prop}`], 'f64'),
    parsed, false, typed(['local.get', `$${receiver}`], 'f64'))
  return sidecarOverride(emit(obj), method, callOverride, receiver => builtinResult(method, vt, callMethod(receiver, emitter)), vt)
}

// Block-bodied callbacks require closures in every arm of a fork. Lower each
// source callback once, then reuse its construction expression on the mutually
// exclusive paths. Re-emitting the AST minted a whole body (including its
// nested closures) per arm. Expression arrows stay available for inlining.
function onceCallbacks(c) {
  const { method, parsed } = c, isBlock = arg => Array.isArray(arg) && arg[0] === '=>' && arg[2]?.[0] === '{}'
  if (!parsed.normal.some(isBlock)) return c
  const once = { ...parsed, normal: parsed.normal.map(arg => {
    if (!isBlock(arg)) return arg
    const name = temp('callback'), value = emit(arg)
    copyReceiverFacts(arg, name)
    ctx.summary?.at(ctx.func.current).alias(name, arg)
    // Keep the source kind visible to builtin overload selection. A bare
    // WAT construction loses CLOSURE and replace treats it as text.
    return [',', ['=', name, value], name]
  }) }
  return { ...c, parsed: once, callMethod: (recv, emitter) => emitMethodCallSpread(recv, emitter, once, method) }
}

// 7b. A RegExp's `test` and `exec` over a receiver of no static type: an instance is
// an OBJECT of its literal's layout, which the run asks (module/regex.js
// `__is_regexp`); any other value takes the chain below.
const REGEX_METHODS = new Set(['test', 'exec'])
function tryRegexFork(c) {
  if (c.vt || c.regexTested || !REGEX_METHODS.has(c.method) || !ctx.module.demanded.has('regex')) return
  const { method, obj } = c, emitter = builtinMethod(method, VAL.REGEX), k = ctx.summary?.at(ctx.func.current)?.kindOfExpr(obj)
  if (!emitter || k != null && !hasTag(k, K.REGEX)) return
  if (k != null && tagOf(core(k)) === K.REGEX) return c.callMethod(obj, emitter)
  const t = temp('regexRecv'), value = storedValue(obj), once = onceCallbacks({ ...c, obj: t, regexTested: true })
  inc('__is_regexp')
  return block64(['local.set', `$${t}`, value], ['if', ['result', 'f64'], ['call', '$__is_regexp', ['i64.reinterpret_f64', ['local.get', `$${t}`]]],
    ['then', builtinResult(method, VAL.REGEX, once.callMethod(t, emitter))], ['else', asF64(runTyped(once))]])
}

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
function tryRuntimePtrTypeFork({ obj, method, parsed, vt, callMethod }) {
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
  if (!vt && (strEmitter || typedEmitter || bufferEmitter)) {
    ({ parsed, callMethod } = onceCallbacks({ method, parsed, callMethod }))
    const t = `${T}rt${freshId(ctx)}`, tt = `${T}rtt${freshId(ctx)}`
    ctx.func.locals.set(t, 'f64'); ctx.func.locals.set(tt, 'i32')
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
    const materializeBuiltinResult = (kind, value) => builtinResult(method, kind, value)
    // A spread call probes too (ownMethodCall): an unknown `out.push(...bytes)`
    // with an own `push` ran the array builtin over the object's memory otherwise.
    const canShadowProbe = genEmitter && ctx.closure.call && ctx.core.emit.str
    // The core stub can only miss. When this program actually defines such an
    // own method, load the real schema/sidecar lookup before stdlib linking.
    const ownMethodPossible = ownMemberPossible(method)
    if (canShadowProbe && ownMethodPossible) includeModule('collection')
    const missing = emitNonCallable(undefExpr(), parsed)
    // Object-prototype emitters accept every non-null receiver, including
    // primitives. Reuse their registration instead of treating them as arrays.
    const objectMethod = genEmitter && (builtinMethod(method, VAL.OBJECT) === genEmitter
      || method === 'toString' || method === 'valueOf')
    let generic
    if (genEmitter) {
      const families = COLLECTION_METHODS.has(method) ? [[PTR.MAP, K.MAP, VAL.MAP], [PTR.SET, K.SET, VAL.SET]]
        : ['forEach', 'keys', 'values', 'entries'].includes(method) ? [[PTR.ARRAY, K.ARRAY, VAL.ARRAY], [PTR.MAP, K.MAP, VAL.MAP], [PTR.SET, K.SET, VAL.SET]] : [[PTR.ARRAY, K.ARRAY, VAL.ARRAY]]
      const tags = [], specific = []
      for (const [tag, kind, val] of families) {
        if (!mayBe(kind)) continue
        const emitter = builtinMethod(method, val) ?? genEmitter
        if (emitter === genEmitter) tags.push(tag)
        else specific.push([tag, materializeBuiltinResult(val, callMethod(t, emitter))])
      }
      let inherited = missing
      if (objectMethod || tags.length) {
        const builtin = materializeBuiltinResult(VAL.ARRAY, callMethod(t, genEmitter))
        const accepts = tags.map(tag => ['i32.eq', ['local.get', `$${tt}`], ['i32.const', tag]])
          .reduce((a, b) => ['i32.or', a, b], ['i32.const', 0])
        inherited = objectMethod ? builtin
          : typed(['if', ['result', 'f64'], accepts, ['then', builtin], ['else', missing]], 'f64')
      }
      inherited = dispatchByPtrType(tt, specific, inherited)
      // One override probe serves both builtin and plain-object receivers.
      // No probe is needed when the summary proves this name is never stored.
      generic = canShadowProbe && ownMethodPossible
        ? sidecarOverride(typed(['local.get', `$${t}`], 'f64'), method,
            (p, o) => ownMethodCall(typed(['local.get', `$${p}`], 'f64'), parsed, false, typed(['local.get', `$${o}`], 'f64')),
            () => inherited)
        : inherited
    } else generic = tryDynamicPropCall({ obj: t, method, parsed, vt: null })
    // A host object owns its methods, a string's or an array's name among them:
    // the host answers for a receiver the summary cannot bound, where the
    // property call above (a program with closures) does not already ask it.
    const hostLeg = !strictCode() && mayHoldHostValue(receiverKind) && (genEmitter || !generic)
    generic ??= missing
    if (hostLeg) generic = typed(['if', ['result', 'f64'], ['i32.eq', ['local.get', `$${tt}`], ['i32.const', PTR.EXTERNAL]],
      ['then', asF64(externalMethodFallback({ obj: t, method, parsed, leg: true }))], ['else', generic]], 'f64')
    const cases = []
    if (strEmitter && mayBe(K.STRING)) cases.push([PTR.STRING, materializeBuiltinResult(VAL.STRING, callMethod(t, strEmitter))])
    if (typedEmitter && mayBe(K.TYPED)) cases.push([PTR.TYPED, materializeBuiltinResult(VAL.TYPED, callMethod(t, typedEmitter))])
    if (bufferEmitter && mayBe(K.BUFFER)) cases.push([PTR.BUFFER, materializeBuiltinResult(VAL.BUFFER, callMethod(t, bufferEmitter))])
    // A boxed BigInt receiver (`x.toString(16)` on a carrier the program
    // could not kind) takes the `.bigint:` emitter; `t` holds the box, so the
    // emitter's readI64 unboxes it (ir/bigint.js isTaggedLocal).
    const bigintEmitter = mayBe(K.BIGINT) && representationProgramHasBigint(ctx) && builtinMethod(method, 'bigint')
    if (bigintEmitter) {
      (ctx.func.taggedLocals ??= new Set()).add(t)
      cases.push([PTR.BIGINT, materializeBuiltinResult(VAL.BIGINT, callMethod(t, bigintEmitter))])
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
    const own = () => typed(['local.get', `$${t}`], 'f64')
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
    return typed(cloneIR(block64(
      ['local.set', `$${t}`, asF64(emit(obj))],
      mayBe(K.NUMBER) ? ['if', ['result', 'f64'],
        ['f64.eq', ['local.get', `$${t}`], ['local.get', `$${t}`]],
        ['then', primitive],
        ['else', tagged]] : tagged)), 'f64')
  }
}

// 8b. Number-only method (toFixed/toPrecision/toExponential/toString-with-radix
// when no string fork applies) on an untyped receiver: a runtime number check
// (the number NaN with it: `x.toFixed(2)` of NaN is "NaN", 21.1.3.3 step 4)
// routes to the `.number:` emitter; a NaN-boxed receiver probes the dynamic-prop
// sidecar (a user's own `.toFixed` closure must win — ES own-property shadowing)
// and otherwise yields `undefined`, the same result the dynamic path produced.
function tryRuntimeNumberMethod(c) {
  const { obj, method, parsed, vt, callMethod } = c
  const numEmitter = builtinMethod(method, 'number')
  if (vt || !numEmitter || parsed.hasSpread) return
  const t = `${T}rn${freshId(ctx)}`
  ctx.func.locals.set(t, 'f64')
  // With no closure in the program no own method can shadow the builtin: a
  // Number takes it, any other value the dispatch an unknown receiver takes.
  if (!ctx.closure.call) return block64(
    ['local.set', `$${t}`, asF64(emit(obj))],
    ['if', ['result', 'f64'],
      isNumberIR(['local.get', `$${t}`]),
      ['then', asF64(callMethod(t, numEmitter))],
      ['else', asF64(externalMethodFallback({ obj: t, method, parsed }))]])
  // Only a genuinely mayBeUndefined receiver pays for the nullish
  // guard — same `censusMaybeUndefined` predicate as every other check in
  // this design (see tryRuntimePtrTypeFork's comment for the measured SIZE
  // cost of gating on "vt unknown" alone instead).
  const mayBeUndef = censusMaybeUndefined(obj)
  return block64(
    ['local.set', `$${t}`, asF64(emit(obj))],
    ['if', ['result', 'f64'],
      isNumberIR(['local.get', `$${t}`]),
      ['then', asF64(callMethod(t, numEmitter))],
      // A genuinely nullish receiver here (e.g. `m.get('missing').toFixed(2)`,
      // a NUMBER-census absent read — no proven vt, so this fork engaged at all) has no
      // sidecar override to find; real JS throws TypeError on the PROPERTY READ itself
      // (`x.toFixed` on null/undefined), before any call happens. A real (non-nullish)
      // pointer without an override still reads `undefined` (own-property-not-found is
      // out of this fix's scope — the pre-existing, unchanged behavior).
      ['else', sidecarOverride(typed(['local.get', `$${t}`], 'f64'), method,
        (p, o) => ctx.closure.call(typed(['local.get', `$${p}`], 'f64'), parsed.normal, false, false, typed(['local.get', `$${o}`], 'f64')),
        (o) => orHosts(c, o, mayBeUndef ? typed(['if', ['result', 'f64'],
          isNullish(typed(['local.get', `$${o}`], 'f64')),
          ['then', throwTypeErrorIR()],
          ['else', undefExpr()]], 'f64') : undefExpr()))]])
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
    let call = mayBeHostFn(kind) ? callMaybeHost(propRead, parsed, self)
      : ctx.closure.call ? ownMethodCall(propRead, parsed, tagOf(kind) !== K.CLOSURE || isNullable(kind), self, ctx.closure.targetsOf(kind))
      : emitNonCallable(prop, parsed, propRead)
    if (own.length !== shapes.length || mayDelete) {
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
      const fallback = runTyped({ ...c, obj: recv, skipOwn: true })
      call = typed(['if', ['result', 'f64'], guard, ['then', call],
        ['else', methodValType(method, null, c.vt, ctx) === VAL.BOOL ? boolBoxIR(fallback) : asF64(fallback)]], 'f64')
    }
    return block64(['local.set', `$${recv}`, value], call)
  } finally { view.unalias(recv) }
}

// 10. Generic only — but a collection emitter (`.get`/`.set`/`.has`/`.add`/
// `.delete`) assumes a Map/Set receiver: a proven collection already
// dispatched via `.${vt}:${method}` above, so reaching here means the
// receiver is not a proven collection. A zero-arg call then cannot be the
// collection op (each needs ≥1 key/value arg) — it is a user/closure
// method (e.g. `new C().get()`). Skip the collection emitter so it falls
// through to closure/dynamic dispatch instead of crashing on `emit(key)`.
// Whether a receiver of no known kind may be an object the host handed the module, whose own method of the name the
// host then calls.
const mayBeHosts = ({ obj, vt, hostTested }) => vt == null && !hostTested && !strictCode() && mayHoldHostValue(ctx.summary?.at(ctx.func.current)?.kindOfExpr(obj))
// `rest`, but for a host object in the local `o` the host's method.
const orHosts = (c, o, rest) => !mayBeHosts(c) ? rest : typed(['if', ['result', 'f64'], ptrTypeEq(['local.get', `$${o}`], PTR.EXTERNAL),
  ['then', asF64(externalMethodFallback({ obj: o, method: c.method, parsed: c.parsed, leg: true }))], ['else', asF64(rest)]], 'f64')
// The receiver evaluated once: a host object takes the host's method call
// (externalMethodFallback), any other value `rest(receiver)`. A name is read
// again in each arm (a read is pure), so a global string keeps its own shape.
function hostReceiverFork({ obj, method, parsed }, rest) {
  if (typeof obj === 'string') return typed(['if', ['result', 'f64'], ptrTypeEq(asF64(emit(obj)), PTR.EXTERNAL),
    ['then', asF64(externalMethodFallback({ obj, method, parsed, leg: true }))], ['else', asF64(rest(obj))]], 'f64')
  const t = temp('hostRecv'), view = ctx.summary.at(ctx.func.current), value = asF64(emit(obj))
  copyReceiverFacts(obj, t)
  view.alias(t, obj, false)
  try {
    return block64(['local.set', `$${t}`, value], ['if', ['result', 'f64'], ptrTypeEq(['local.get', `$${t}`], PTR.EXTERNAL),
      ['then', asF64(externalMethodFallback({ obj: t, method, parsed, leg: true }))], ['else', asF64(rest(t))]])
  } finally { view.unalias(t) }
}

function tryGenericEmitter(c) {
  const { obj, method, parsed, vt, callMethod } = c
  const collectionMisfit = COLLECTION_METHODS.has(method) &&
    !parsed.hasSpread && parsed.normal.length === 0
  // (a proven string's surplus arguments are just evaluated; a receiver that
  // may be one forks at run time, tryRuntimePtrTypeFork)
  const strIndexMisfit = vt !== VAL.STRING && strIndexSurplus(method, parsed)
  // A proven plain-object/dict receiver never inherits the Array/collection
  // builtins these generic emitters serve — an own property of the same name
  // shadows them (ES prototype semantics). Skip the builtin so the dynamic
  // property-call dispatch below reads the actual slot/sidecar closure. This
  // is the type-based generalization of the collection/strIndex arity guards
  // above: it is what lets self-compile user methods whose names collide with
  // builtins — `ctx.schema.slotOf(o,p)`, `node.map(...)`, `s.get(k)` — dispatch
  // correctly instead of being hijacked by `Array.prototype.{find,map,…}`.
  const objectShadow = vt === VAL.OBJECT || vt === VAL.HASH
  if (builtinMethod(method) && !collectionMisfit && !strIndexMisfit && !objectShadow) {
    // A receiver of no known kind the host may have handed the module is a host
    // object where its tag says so, whose own method of the name the host calls;
    // any other value takes the builtin below.
    if (mayBeHosts(c))
      return hostReceiverFork(c, recv => builtinResult(method, vt, tryGenericEmitter({ ...c, obj: recv, hostTested: true })))
    // Only an actual Date-only alias needs a brand guard. Shared names such
    // as toString/valueOf retain their generic inherited implementation.
    const generic = builtinMethod(method)
    const callFlat = receiver => generic === builtinMethod(method, 'date')
      ? unresolvedDateMethod(receiver, method, parsed)
      : trySpliceInsert(null, receiver, method, parsed) ?? callMethod(receiver, generic)
    // Statically-UNKNOWN receiver: an OWN property named like the builtin shadows it
    // (ES prototype semantics) — the runtime analogue of `objectShadow` above. Without
    // this fork, subscript's `d.map(a)` descriptor mapper (or any user method colliding
    // with Array.prototype names) is hijacked by the builtin and reads array layout off
    // an object. Probe the dyn-prop sidecar: own closure wins, else the builtin runs —
    // emitted ONCE (the builtin bodies are large inline emitters; a dual-arm emission
    // doubled closure-heavy golden sizes). __dyn_get_expr guards real-number receivers
    // itself, so no f===f pre-fork is needed. Gated on ctx.module.demanded (NOT
    // ctx.core.emit.str/.closure.call truthiness — those only prove the STRING/
    // FN modules are LOADED, which the region-arena/opts._eagerStdlib eager
    // preload makes true for every compile regardless of source content; a
    // string-and-closure-less program genuinely has no user string-keyed
    // closure props to shadow, and demanded is the one signal that still says
    // so under eager preload — see src/ctx.js's ctx.module.demanded doc):
    // a program that never demanded 'string' has no string literal to probe
    // with, and one that never demanded 'fn' has no closure value that could
    // ever occupy the shadowing property.
    //
    // Was additionally widened here (fix/param-mutation-propagation) to also
    // fire for `vt === VAL.ARRAY && ARRAY_INDUCERS.has(method)` on a bare
    // parameter — defense-in-depth against infer.js's methodEvidence source,
    // which back then still guessed VAL.ARRAY from `<param>.push(...)` usage
    // alone. fix/string-method-guess retired methodEvidence's positive
    // induce entirely (both the ARRAY half and the STRING half — see that
    // module's header): a parameter's `vt` can no longer reach a pointer
    // kind from body-usage syntax, only from real proof (paramReps' sound
    // cross-function call-site census, or a genuine local-construction
    // proof). With the guess itself gone, `vt == null` is once again the
    // COMPLETE unproven-receiver test — the widening had no other purpose
    // and cost a real, measured size/speed regression on proven-array
    // parameters reached only through a recursive or forwarding call chain
    // (every such site now re-triggered the probe on a receiver that was
    // actually soundly ARRAY). Removed; confirmed the makeByteBuf-idiom
    // repro (test/data.js) still passes on `vt == null` alone, same as the
    // STRING twin — nothing downstream can hand this branch a wrongly-proven
    // ARRAY/STRING `vt` anymore.
    const knownOwnShadow = vt != null && vt !== VAL.STRING && usesDynProps(vt) &&
      ctx.summary?.memberMayBeOwnOn(method, vt)
    const unknownOwnShadow = vt == null && ctx.module.demanded.has('string') &&
      ctx.module.demanded.has('fn')
    if ((knownOwnShadow || unknownOwnShadow) && ctx.closure.call && ctx.core.emit.str) {
      // A known builtin receiver normally takes this generic emitter directly,
      // but an observed own-property write requires the same sidecar lookup as
      // an unknown receiver. Ensure the real lookup replaces the core miss stub.
      // The core stub can only miss: where some object may own the member (a
      // layout's field as well), the real lookup answers the probe.
      if (knownOwnShadow || ownMemberPossible(method)) includeModule('collection')
      // HOISTED override probe: for a stable module-global receiver (the same
      // proof as charCodeAt shape-1b — never assigned in this function, and the
      // body's only calls are .charCodeAt, so nothing that runs here can change
      // the receiver or its props), the probe's answer is loop-invariant.
      // Register a per-(receiver, method) entry-prologue probe (drained by
      // collectParamInits) and reduce the per-site cost to one predictable
      // branch on the cached i32 + the lean builtin arm. jessie's space paid
      // the full 3-frame probe per CHARACTER without this.
      if (typeof obj === 'string' && ctx.func.charDecompGlobals && isGlobal(obj)
          && ctx.func.body && !isReassigned(ctx.func.body, obj) && bodyOnlyCharCodeAtCalls(ctx.func.body)) {
        const key = `${obj}#${method}`
        let ph = (ctx.func.probeHoist ??= new Map()).get(key)
        if (!ph) {
          const ovr = `${obj}$ovr$${method}`, is = `${obj}$ovrIs$${method}`
          ctx.func.locals.set(ovr, 'f64')
          ctx.func.locals.set(is, 'i32')
          inc('__dyn_get_expr', '__ptr_type')
          ph = { ovr, is, recvIR: () => asF64(emit(obj)), keyIR: () => asI64(emit(['str', method])) }
          ctx.func.probeHoist.set(key, ph)
        }
        return typed(['if', ['result', 'f64'], ['local.get', `$${ph.is}`],
          ['then', ownMethodCall(typed(['local.get', `$${ph.ovr}`], 'f64'), parsed, false, asF64(emit(obj)))],
          ['else', asF64(callFlat(obj))]], 'f64')
      }
      // Fallback arm: a bare-name receiver re-references the ORIGINAL binding
      // (variable reads are pure) instead of the probe's spilled temp — so a
      // module-global string receiver reaches the ABI op as `global.get` and
      // the charCodeAt shape-1b entry decomposition can fire (the layered-
      // parser `cur.charCodeAt(idx)` hot shape; a local temp would hide it).
      return sidecarOverride(emit(obj), method,
        (p, o) => ownMethodCall(typed(['local.get', `$${p}`], 'f64'), parsed, false, typed(['local.get', `$${o}`], 'f64')),
        (o) => {
          const value = materializeDeferredBigint(callFlat(typeof obj === 'string' ? obj : o))
          return methodValType(method, null, vt, ctx) === VAL.BOOL ? boolBoxIR(value) : asF64(value)
        })
    }
    return builtinAlone(c, callFlat(obj))
  }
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
function tryDynamicPropCall({ obj, method, parsed, vt, callMethod }) {
  if (ctx.closure.call && ctx.module.demanded.has('fn')) {
    // A proven closure's unshadowed call is an invocation, not a property
    // dispatch. This includes protocol methods narrowed by typeof guards.
    if (vt === VAL.CLOSURE && method === 'call' && !parsed.hasSpread &&
        !ctx.summary.memberMayBeOwnOn('call', VAL.CLOSURE)) {
      const invoke = (fn, receiver, ...args) => ctx.closure.call(
        asF64(emit(fn)), args, false, false, receiver == null ? null : asF64(storedValue(receiver)))
      invoke.argc = Infinity   // the closure takes every argument
      return callMethod(obj, invoke)
    }
    // Its `bind` is Function.prototype.bind's: the bound function (module/function.js).
    if (vt === VAL.CLOSURE && method === 'bind' && !ctx.summary.memberMayBeOwnOn('bind', VAL.CLOSURE))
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
    const slotLoad = () => ctx.abi.object.ops.load(['i32.wrap_i64', ['i64.and', bits, ['i64.const', LAYOUT.OFFSET_MASK]]], slot)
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
    // Method closures observe the explicit receiver; lexical arrows ignore it. A spread call's
    // arguments are one array: the receiver is its first, and the arguments the rest of it for
    // `call`, the list its second for `apply`.
    if (method === 'call' || method === 'apply' && closureArgs.length <= 2) {
      const at = (i) => { inc('__arr_idx'); return typed(['call', '$__arr_idx', asI64(closureArgs[0]), ['i32.const', i]], 'f64') }
      const list = !parsed.hasSpread ? method === 'apply' && closureArgs.length === 2 ? closureArgs[1] : null
        : method === 'apply' ? at(1) : ctx.core.emit['.slice'](arrTmp, [, 1])
      const own = ctx.closure.call(typed(['local.get', `$${objTmp}`], 'f64'),
        list ? [list] : closureArgs.slice(1), !!list, false, parsed.hasSpread ? at(0) : closureArgs[0])
      dispatch = ['if', ['result', 'f64'], ptrTypeEq(['local.get', `$${objTmp}`], PTR.CLOSURE),
        ['then', own],
        ['else', dispatch]]
    }
    // A closure's `bind`, where it has no own one, makes the bound function (module/function.js).
    if (method === 'bind') {
      const fn = ptrTypeEq(['local.get', `$${objTmp}`], PTR.CLOSURE)
      dispatch = ['if', ['result', 'f64'], ctx.summary.memberMayBeOwnOn('bind', VAL.CLOSURE)
        ? ['i32.and', fn, ['i32.eqz', ptrTypeEq(['local.get', `$${propTmp}`], PTR.CLOSURE)]] : fn,
        ['then', ctx.closure.bound(typed(['local.get', `$${objTmp}`], 'f64'), closureArgs, parsed.hasSpread)],
        ['else', dispatch]]
    }
    return block64(
      ['local.set', `$${objTmp}`, asF64(emit(obj))],
      ...(slot < 0 && (vt == null || censusMaybeUndefined(obj))
        ? [['if', isNullish(typed(['local.get', `$${objTmp}`], 'f64')), ['then', ['drop', throwTypeErrorIR()]]]]
        : []),
      ['local.set', `$${propTmp}`, propRead],
      ...setup, dispatch)
  }
}

// 12. Unknown callee — assume external method. Total: always returns.
// `leg`: the host's arm beside a builtin's, which a host object alone takes: no deopt.
function externalMethodFallback({ obj, method, parsed, leg = false }) {
  // Missing builtins remain unsupported; missing own record methods throw.
  // Unknown receivers may still be host objects, dispatched below.
  const vt = typeof obj === 'string' ? (lookupValType(obj) ?? valTypeOf(obj)) : valTypeOf(obj)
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
    includeForRuntimeKeyIteration()
    setLinkDemand('external')
    // The host method's result converts to the primitive the call is typed as.
    const as = hostResultAs(methodValType(method, obj, null, ctx))
    // Up to four primitive arguments go inline: the host can keep nothing the
    // call hands it, and the module builds no array (interop.js __ext_invoke_inline).
    const view = ctx.summary?.at(ctx.func.current)
    if (!parsed.hasSpread && parsed.normal.length <= 4 && parsed.normal.every(a => primitiveKind(view?.kindOfExpr(a)))) {
      inc('__ext_method', '__ext_invoke_inline')
      ctx.module.keepsNothing.add('$__ext_invoke_inline')
      const held = temp('hostReceiver'), bits = ['i64.reinterpret_f64', ['local.get', `$${held}`]]
      const args = parsed.normal.map(a => asI64(storedValue(a)))
      while (args.length < 4) args.push(['i64.const', UNDEF_NAN])
      return block64(['local.set', `$${held}`, recv], ['f64.reinterpret_i64', ['call', '$__ext_invoke_inline',
        ['call', '$__ext_method', bits, asI64(emit(['str', method]))], bits, ['i32.const', parsed.normal.length], ['i32.const', as], ...args]])
    }
    inc('__ext_method'); includeHostInvoke(as)
    const combined = reconstructArgsWithSpreads(parsed.normal, parsed.spreads)
    const arrayIR = buildArrayWithSpreads(combined)
    const held = temp('hostReceiver'), bits = ['i64.reinterpret_f64', ['local.get', `$${held}`]]
    return block64(['local.set', `$${held}`, recv], hostInvoke(
      ['call', '$__ext_method', bits, asI64(emit(['str', method]))], bits,
      ['i64.reinterpret_f64', arrayIR], as))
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
  tryBoxedDelegate, trySchemaClosureCall, trySidecarToPrimitive, tryStaticDispatch, tryRegexFork, tryRuntimePtrTypeFork,
  tryRuntimeNumberMethod, tryGenericEmitter, tryDynamicPropCall,
  externalMethodFallback,
]
const runTyped = (c) => { for (const strategy of TYPED_STRATEGIES) { const r = strategy(c); if (r !== undefined) return r } }

// The guard returns the method's value unchanged, including the representation
// facts that distinguish an i32 pointer from a number and a raw bigint from f64.
function guardMethodReceiver(recv, value, result) {
  const wrap = ir => {
    const out = typed(['block', ...(ir.type === 'void' ? [] : [['result', ir.type]]),
      ['local.set', `$${recv}`, value],
      ['if', isNullish(typed(['local.get', `$${recv}`], 'f64')), ['then', ['drop', throwTypeErrorIR('read')]]], ir], ir.type)
    for (const key of ['ptrKind', 'ptrAux', 'srcPtrKind', 'schemaSid', 'valKind', 'bigintRaw'])
      if (ir[key] !== undefined) out[key] = ir[key]
    return out
  }
  const guarded = wrap(result)
  if (result.bigintBox) deferBigintBox(guarded, () => wrap(materializeDeferredBigint(result)))
  return guarded
}

// 0. A class method (jzify/classes.js): a direct call of the class's function
// with the receiver when the summary names the receiver's class; a schema-id
// compare per class that has the method when it does not, every other
// receiver taking the chain below on the same value.
function tryClassMethodCall(c) {
  const { obj, method, parsed } = c
  const args = []
  for (let pos = 0; pos <= parsed.normal.length; pos++) {
    for (const s of parsed.spreads) if (s.pos === pos) args.push(['...', s.expr])
    if (pos < parsed.normal.length) args.push(parsed.normal[pos])
  }
  return classMethodCall(obj, method, args, (recv) => runTyped({ ...c, obj: recv, vt: null }))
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
export function emitMethodCall(callee, parsed, callArgs) {
  const [, obj, method] = callee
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
      return guardMethodReceiver(recv, value, result)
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

  // Method-emitter shim — threads parsed/method through the shared dispatcher so
  // strategies keep the simple `callMethod(receiver, emitter)` shape.
  const c = {
    obj, method, parsed, vt,
    callMethod: (objArg, methodEmitter) => {
      // A known kind does not prove presence. GetV rejects a missing receiver
      // before argument evaluation, for qualified and generic builtin handlers.
      if (ctx.summary?.at(ctx.func.current).mayBeNullishExpr(objArg) !== true ||
          typeof objArg === 'string' && repOf(objArg)?.ptrKind != null)
        return emitMethodCallSpread(objArg, methodEmitter, parsed, method)
      const recv = temp('methodRecv'), value = storedValue(objArg)
      copyReceiverFacts(objArg, recv)
      const result = emitMethodCallSpread(recv, methodEmitter, parsed, method)
      return guardMethodReceiver(recv, value, result)
    },
  }
  const cls = tryClassMethodCall(c)
  return cls !== undefined ? cls : runTyped(c)
}
