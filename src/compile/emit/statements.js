/**
 * canThrow, emitFinalizers plus the '...' catch-all and the ;/{/,/let/const/export/block/throw/catch/finally/return emitter properties.
 *
 * @module compile/emit/statements
 */

import { ctx, err } from '../../ctx.js'
import {
  materializeErrorIR, applyBigintRepresentationAction, asParamType, asPtrOffset, block64, carrierF64Narrow, deferBigintBox, materializeDeferredBigint, numberCarrierIR, freshId, nullableBoolBoxIR, tcoTailRewrite, temp, tempI32, tempI64, typed, undefExpr,
} from '../../ir.js'
import { ASSIGN_OPS, REFS_THROUGH_ARROWS, blockList, refsName } from '../../ast.js'
import { K, bitOf, tagOf, tagsOf } from '../../summary/kind.js'
import { hasAmbiguousBoolMerge, isPresentNumber, valTypeOf } from '../../kind.js'
import { VAL } from '../../reps.js'
import { isTerminator } from '../../type.js'
import { withFinallyStack, withTryState } from '../flow-state.js'
import { representationProgramHasBigint, representationReturnAction } from '../representation-plan.js'
import { bindTuple, emit, emitBlockBody, emitDecl, emitIdentitySafe, emitVoid, toBool } from './dispatch.js'
import { storedValue, storedValueNarrow } from '../../bridge.js'
import { numericArrayExpr } from '../numeric-arrays.js'
import { runsImplicitly, storeMayReject } from '../../evaluation-effects.js'
import { frameNode } from '../../function.js'


/** The Wasm type of the active function's one result: a pointer result is an i32 offset. */
const resultType = () => ctx.func.current?.ptrKind != null ? 'i32' : ctx.func.current?.results[0] || 'f64'

/** `expr` as the active function's result, in the carrier its callers read.
 *  A pointer result is its offset, a number result its Wasm type. A Boolean result (every
 *  return a Boolean, `valResult`) is 0 or 1, the caller's to box: the truth of the value,
 *  chosen before it is emitted, as ToInt32 of a boxed Boolean is 0. In any other f64 result,
 *  and in a closure's or a dispatcher's (`boxedResult`), a Boolean is its atom: the caller
 *  knows no kind, and a raw 1 would read as the number. So a copy of a function that returns
 *  Booleans alone, where its origin returned more, boxes too: `valResult` is the origin's.
 *  `expr` is emitted once, before the carrier is chosen (an emission repeated over the arms
 *  of a conditional loses its i32 conversion in the self-compiled kernel). */
export function emitResult(expr) {
  const ty = resultType(), pk = ctx.func.current?.ptrKind, val = ctx.func.valResult
  if (pk == null && ty === 'i32' && val === VAL.BOOL) return toBool(expr)
  const tagged = pk == null && ty === 'f64'
  const boxes = tagged && (ctx.func.boxedResult || val !== VAL.BOOL)
  // a Boolean beside a number is boxed where its arm is emitted: joined, it is a number
  const mixed = boxes && hasAmbiguousBoolMerge(expr)
  let ir = mixed ? emitIdentitySafe(expr) : emit(expr)
  ir = applyBigintRepresentationAction(ir, expr, representationReturnAction(ctx, expr))
  if (tagged && val === VAL.BOOL && ctx.func.valResultMayBeUndefined) ir = nullableBoolBoxIR(ir)
  if (tagged && (ctx.func.boxedResult || val !== VAL.NUMBER || ctx.func.valResultMayBeUndefined)) ir = numberCarrierIR(expr, ir)
  if (pk != null) return asPtrOffset(ir, pk)
  if (mixed) return ir
  return boxes ? carrierF64Narrow(expr, ir, 'return') : asParamType(ir, ty)
}

const BIGINT_THROWING_OPS = new Set(['+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>', 'u+',
  '+=', '-=', '*=', '/=', '%=', '**=', '&=', '|=', '^=', '<<=', '>>=', '>>>=', '++', '--'])
const COERCING_OPS = new Set([...BIGINT_THROWING_OPS, 'u-', '~', '<', '<=', '>', '>=', '==', '!='])
const PRIMITIVE_TAGS = bitOf(K.NUMBER) | bitOf(K.STRING) | bitOf(K.BOOL) | bitOf(K.BIGINT)
const mayBePrimitive = (recv, view) => {
  const k = view?.kindOfExpr(recv)
  return k == null || tagOf(k) === K.ANY || (tagsOf(k) & PRIMITIVE_TAGS) !== 0
}
// A spread normalizes its source (collection.js __iter_arr): a value not
// proven an array, typed array, string, set or map throws without a call.
const ITERABLE_TAGS = bitOf(K.ARRAY) | bitOf(K.TYPED) | bitOf(K.STRING) | bitOf(K.SET) | bitOf(K.MAP)
const spreadsMayThrow = (items, view) => {
  const list = Array.isArray(items) && items[0] === ',' ? items.slice(1) : [items]
  return list.some(e => {
    if (!Array.isArray(e) || e[0] !== '...') return false
    const k = view?.kindOfExpr(e[1])
    return k == null || tagOf(k) === K.ANY || (tagsOf(k) & ~ITERABLE_TAGS) !== 0
  })
}
function canThrow(body, seen = new Set(), view = ctx.summary?.at(ctx.func.current)) {
  if (!Array.isArray(body)) return false
  const op = body[0]
  if (op === 'throw') return true
  // Prepared delete stores receiver/key as separate operands. Nullish bases,
  // key conversion and non-configurable properties can throw without a call.
  if (op === 'delete') return true
  // Membership rejects primitive receivers before converting its key.
  if (op === 'in') return true
  // A getter, a setter, or the toString or valueOf that converts a key or an
  // operand (a computed key's ToPropertyKey among them) may throw: their calls
  // appear during emission. A store of a RegExp accessor's name has no setter to take it.
  if (runsImplicitly(view, body) || storeMayReject(view, body)) return true
  // A constructor a binding yields may be no function, or the host's, which
  // runs its own test (class-dispatch.js valueInstanceof).
  if (op === 'instanceof' && Array.isArray(body[2]) && body[2][0] === '__ctor_value') return true
  // BigInt arithmetic can throw without a call in this subtree: division by
  // zero, and a Number beside a BigInt at runtime (the joint dispatch's
  // TypeError) in every arithmetic, bitwise and shift operator and its
  // compound. A program proven to have no BigInts keeps its Number-only fast path.
  if (BIGINT_THROWING_OPS.has(op) && representationProgramHasBigint(ctx)) {
    const active = view === ctx.summary?.at(ctx.func.current)
    for (let i = 1; i < body.length; i++)
      if (!(active && isPresentNumber(ctx, body[i])) && tagsOf(view?.kindOfExpr(body[i]) ?? 0) !== bitOf(K.NUMBER)) return true
  }
  // Implicit ToPrimitive can invoke user code or exhaust both methods. Its
  // calls appear during emit, so a source-only call scan cannot discard the catch.
  if (ctx.funcs.runtimeRoots.has('__jz_tp_num') && COERCING_OPS.has(op)) return true
  // Any unresolved property receiver can be nullish. Its runtime check must
  // retain catch/finally even without an explicit throw or call in the source.
  if ((op === '.' || op === '[]') && (valTypeOf(body[1]) == null ||
      view?.mayBeNullishExpr(body[1]))) return true
  // Typed element assignment can throw during ToNumber/ToBigInt even for an
  // OOB index. Keep a surrounding catch visible; the typed emitter either
  // emits the supported runtime throw or rejects an unrepresentable catch.
  if (ASSIGN_OPS.has(op) && Array.isArray(body[1]) && body[1][0] === '[]' && valTypeOf(body[1][1]) === VAL.TYPED) return true
  // ArraySetLength performs ToUint32 and ToNumber, then validates their
  // equality. A dynamic key can select length without a source-level call.
  if (ASSIGN_OPS.has(op) && Array.isArray(body[1]) && (body[1][0] === '.' || body[1][0] === '[]') &&
      (body[1][0] === '[]' || body[1][2] === 'length') &&
      (valTypeOf(body[1][1]) == null || valTypeOf(body[1][1]) === VAL.ARRAY)) return true
  // A store on a primitive throws (emit-assign.js primitiveStore, __dyn_set).
  if ((ASSIGN_OPS.has(op) || op === '++' || op === '--') && Array.isArray(body[1]) &&
      (body[1][0] === '.' || body[1][0] === '[]') && mayBePrimitive(body[1][1], view)) return true
  if (op === '=>') return false
  if (op === '[' && spreadsMayThrow(body[1], view)) return true
  if (op === '()') {
    const callee = body[1]
    if (spreadsMayThrow(body[2], view)) return true
    // A call can throw unless we can see the whole callee and prove it can't:
    // only direct calls into a resolvable, non-raw function body are traceable.
    // Indirect/method/builtin calls (callee not a plain name, or a name we can't
    // resolve) are conservatively throwing — a user `try` must wrap them.
    if (typeof callee !== 'string') return true
    const bodyName = ctx.func.directClosures?.get(callee)
    const f = ctx.funcs.map?.get(bodyName || callee)
    if (!f?.body || f.raw) return true
    if (!seen.has(f.name)) {
      seen.add(f.name)
      if (canThrow(frameNode(f), seen, ctx.summary?.at(f.sig))) return true
    }
  }
  for (let i = 1; i < body.length; i++) if (canThrow(body[i], seen, view)) return true
  return false
}

/** Emit pending `finally` cleanups for an abrupt control-flow exit.
 *  Inner cleanups run before outer cleanups. While emitting each cleanup, remove
 *  it from the active stack so `return` inside `finally` does not re-enter it.
 *  `minDepth` scopes the exit: only trys ENTERED at control-frame depth >= minDepth
 *  are being exited by this branch. A `continue`/`break` targeting a loop that
 *  CONTAINS the try runs its finally (the branch leaves the try body); a try that
 *  contains the whole loop stays live (control never leaves it) and must not run —
 *  each entry records ctx.func.stack.length at try entry, so a frame at index i
 *  scopes to entries with depth > i. `return` exits every frame (minDepth 0).
 *  A copy runs where the exit is, inside the `try_table` of its own statement and of
 *  every `catch` within it the exit leaves; a throw from it belongs to none of their
 *  handlers but to those around the statement. An entry with an `escape` (a statement
 *  whose body has a handler, a cleanup that may throw) takes the copy's throw past them
 *  by a catch clause of its own to that block, around the statement, which throws it
 *  again there. */
export function emitFinalizers(minDepth = 0) {
  const stack = ctx.func.finallyStack || []
  if (stack.length === 0) return []
  const saved = stack.slice()
  const out = []
  for (let i = saved.length - 1; i >= 0 && saved[i].depth >= minDepth; i--) {
    const entry = saved[i], copy = withFinallyStack(saved.slice(0, i), () => emitVoid(entry.cleanup))
    if (!entry.escape) { out.push(...copy); continue }
    entry.escaped = true
    out.push(['try_table', ['catch', '$__jz_err', entry.escape], ...copy])
  }
  return out
}
export const spreadOp = {
  // === Spread operator ===
  // Note: spread is handled specially in call contexts; this catches stray uses
  '...': () => err('Spread (...) can only be used in function/method calls or array literals'),

}
// The escape flag in a handler. A frame the exception left skipped its
// epilogue, and with it the flag it held for the frames around it: the
// handler takes the lowest the flag stood at since the outermost frame that
// reads it was entered (`$__esc_low`, which every such frame hands its flag
// to as it clears it, optimize/arena-rewind.js). What no frame wrote below
// its mark stays released; with no such global the flag goes to zero, an
// escape with no address.
const flagCaught = () => !ctx.plans.escapeFlag ? []
  : !ctx.scope.globals.has('__esc_low') ? [['global.set', '$__esc', ['i32.const', 0]]]
  : [['if', ['i32.lt_u', ['global.get', '$__esc_low'], ['global.get', '$__esc']], ['then', ['global.set', '$__esc', ['global.get', '$__esc_low']]]]]

// The mark of the outermost frame reading the escape flag (`$__base`,
// optimize/arena-rewind.js), as it stood where a `try` began and as a handler
// puts it back: a frame the exception left skipped the epilogue that would
// have, and a mark left standing past its frame makes every later frame one
// inside another, which keeps whole what it would give back in part.
const baseHeld = () => {
  if (!ctx.plans.escapeFlag || !ctx.scope.globals.has('__base')) return { save: [], back: [] }
  const held = tempI32('tb')
  return { save: [['local.set', `$${held}`, ['global.get', '$__base']]], back: [['global.set', '$__base', ['local.get', `$${held}`]]] }
}

export const statementOps = {
  // === Statements ===

  // Prepared branch bodies are bare statement lists. Share the block driver's
  // flow refinements, invalidation and dead-tail handling with function bodies.
  ';': (...args) => emitBlockBody(['{}', [';', ...args]]),
  '{': (...args) => args.map(emit).filter(x => x != null),
  ',': (...args) => {
    // In statement position the sequence has no value: each element is a statement
    // (`j++, k += step` is two writes, not a value block whose value is dropped).
    if (ctx.func._expect === 'void') {
      const out = []
      for (let i = 0; i < args.length; i++) {
        // `let t = f()` then its pulls `a = t[0], b = t[1]`: an array pattern over a
        // multi-value call binds the results, no array between (bindTuple)
        const a = args[i], d = Array.isArray(a) && a[0] === 'let' && a.length === 2 && Array.isArray(a[1]) && a[1][0] === '=' ? a[1] : null
        const tuple = d && bindTuple(d[1], d[2], args, i + 1)
        if (tuple) { out.push(...tuple.ir); i += tuple.pulls; continue }
        out.push(...emitVoid(a))
      }
      return out
    }
    const results = args.map(emit).filter(x => x != null)
    if (results.length === 0) return null
    if (results.length === 1) return results[0]
    const last = results[results.length - 1]
    // Flatten: multi-instruction arrays (from ';') need spreading, typed nodes need drop
    const spread = r => Array.isArray(r) && Array.isArray(r[0]) ? r : [r]
    const dropSpread = r => r.type ? [['drop', r]] : spread(r)
    // If last expression is void (store, etc.), add explicit return value
    if (!last.type) {
      return block64(
        ...results.flatMap(dropSpread),
        ['f64.const', 0])
    }
    const seq = typed(['block', ['result', last.type],
      ...results.slice(0, -1).flatMap(dropSpread), last], last.type)
    // The sequence's VALUE is `last` — carry its value metadata, or downstream
    // coercions misread the carrier: an i32 OBJECT/CLOSURE pointer without its
    // ptrKind gets f64.convert_i32_s'd (`return (fn.a = 1, fn)` returned the raw
    // heap offset as a number). Same bug-class as the ternary's tagPtr (below).
    if (last.ptrKind != null) { seq.ptrKind = last.ptrKind; if (last.ptrAux != null) seq.ptrAux = last.ptrAux }
    if (last.unsigned) seq.unsigned = last.unsigned
    // (a word read off a dense array of words: a float consumer takes the sequence ending in its load, ir/numeric.js asF64)
    if (last.wordOf) seq.wordOf = typed(['block', ['result', 'f64'], ...seq.slice(2, -1), last.wordOf], 'f64')
    // (a BigInt read that may find nothing: the sequence boxes as the read does, ir/bigint.js deferBigintBox)
    if (last.bigintBox) deferBigintBox(seq, () => typed(['block', ['result', 'f64'], ...seq.slice(2, -1), materializeDeferredBigint(last)], 'f64'))
    return seq
  },
  'let': emitDecl,
  'const': emitDecl,
  'export': () => null,
  // 'block' can appear from jzify transforming labeled blocks or as WASM block IR
  'block': (...args) => {
    // WASM block IR: first arg is ['result', type] → pass through, preserve type
    if (Array.isArray(args[0]) && args[0][0] === 'result')
      return typed(['block', ...args], args[0][1])
    return emitVoid(['{}', args.length === 1 ? blockList(args[0]) : [';', ...args]])
  },

  'throw': expr => {
    ctx.runtime.throws = ctx.runtime.userThrows = ctx.runtime.thrown = true
    const thrown = temp()
    // The exception payload is an untyped ANY slot — exactly the boxed-value
    // contract storedValue exists for (container stores, collection keys/
    // values, generic call args; see its own doc comment above). A plain
    // `asF64(emit(expr))` was the 18th unnamed site of the MECHANISM A gap
    // bridge.js's storedValue doc comment describes: a bare Boolean thrown
    // value (`throw true`) emits as a raw i32 0/1 then f64-converts to a
    // plain 0.0/1.0 float — bit-identical to a genuinely thrown 0/1 number —
    // so `catch (e) { e === true }` reads false and `typeof e` reads
    // 'number', both wrong per ES 12.13 (audit-#12, BOOL_CARRIER family).
    // storedValue also correctly boxes an AMBIGUOUS BOOL∪NUMBER throw
    // (`throw cond && 1`) via emitIdentitySafe, and leaves every other kind
    // (number/string/object/BigInt) byte-identical to the old asF64(emit()).
    return typed(['block',
      ['local.set', `$${thrown}`, storedValue(expr)],
      ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['local.get', `$${thrown}`]]],
      ['throw', '$__jz_err', ['local.get', `$${thrown}`]]], 'void')
  },

  'catch': (body, errName, handler) => {
    if (!canThrow(body)) return emitVoid(body)

    ctx.runtime.throws = ctx.runtime.userThrows = true
    const id = freshId(ctx)
    ctx.func.locals.set(errName, 'f64')
    const bodyIR = withTryState(true, () => emitVoid(body))
    // Coded transport only becomes observable through the binding. A handler
    // that never reads it keeps the raw value and links no decoder; the scan
    // descends into closures and counts a same-named string, so it errs toward
    // materializing. Narrower than prepare's registration, which asks only
    // whether a binding exists — so every materialized class is registered.
    const caughtIR = errName != null && refsName(handler, errName, REFS_THROUGH_ARROWS)
      ? materializeErrorIR(typed(['local.get', `$${errName}`], 'f64')) : null
    const handlerIR = emitVoid(handler)
    const base = baseHeld()
    return typed(['block', `$outer${id}`, ['result', 'f64'],
      ...base.save,
      ['block', `$catch${id}`, ['result', 'f64'],
        ['try_table', ['catch', '$__jz_err', `$catch${id}`],
          ...bodyIR],
        ['f64.const', 0],
        ['br', `$outer${id}`]],
      ['local.set', `$${errName}`],
      ...base.back,
      // This catch fully HANDLES the error — nothing downstream
      // rethrows it — so $__jz_last_err_bits must not keep pointing at it. Left
      // set, a LATER genuine trap (OOB, stack overflow, …) unrelated to this
      // catch would read this stale marker at the host boundary and misdecode
      // as the already-handled error instead of a RuntimeError (interop.js's
      // decodeThrown only resets the marker on a decode that reaches the host —
      // an error fully handled in-wasm never does). Zeroed here, BEFORE the
      // handler runs, mirroring decodeThrown's own "consume on every decode"
      // reset — a `throw` inside the handler (rethrow or a new error) sets the
      // marker again via the 'throw' emitter above, so escaping-throw decode is
      // unaffected.
      ['global.set', '$__jz_last_err_bits', ['i64.const', 0]],
      ...flagCaught(),
      ...(caughtIR ? [['local.set', `$${errName}`, caughtIR]] : []),
      ...handlerIR,
      ['f64.const', 0]], 'f64')
  },

  'finally': (body, cleanup) => {
    if (!canThrow(body)) {
      const parentStack = ctx.func.finallyStack || []
      const activeStack = parentStack.concat([{ cleanup, depth: ctx.func.stack.length }])
      const bodyIR = withFinallyStack(activeStack, () => emitVoid(body))
      const cleanupIR = isTerminator(body) ? [] : withFinallyStack(parentStack, () => emitVoid(cleanup))
      return [...bodyIR, ...cleanupIR]
    }

    ctx.runtime.throws = ctx.runtime.userThrows = true
    const id = freshId(ctx)
    const errLocal = temp('err')
    const parentStack = ctx.func.finallyStack || []
    // (a copy a `return`, `break` or `continue` of the body runs, emitFinalizers, throws past
    // this statement's handler and those within it, to `escape`)
    const entry = { cleanup, depth: ctx.func.stack.length, escape: canThrow(cleanup) ? `$fin_esc${id}` : null, escaped: false }
    const activeStack = parentStack.concat([entry])

    const bodyIR = withTryState(true, () => withFinallyStack(activeStack, () => emitVoid(body)))
    const normalCleanup = withFinallyStack(parentStack, () => emitVoid(cleanup))
    const throwCleanup = withFinallyStack(parentStack, () => emitVoid(cleanup))
    const base = baseHeld()

    const statement = ['block', `$fin_done${id}`,
      ...base.save,
      ['block', `$fin_catch${id}`, ['result', 'f64'],
        ['try_table', ['catch', '$__jz_err', `$fin_catch${id}`],
          ...bodyIR],
        ...normalCleanup,
        ['br', `$fin_done${id}`]],
      ['local.set', `$${errLocal}`],
      ...base.back,
      // Mirrors 'catch' above: zero BEFORE throwCleanup runs, not
      // after. Two outcomes, both correct: (1) throwCleanup falls through
      // normally → the rethrow below unconditionally re-sets the marker to
      // errLocal's real bits before throwing, so escaping-throw decode is
      // unaffected. (2) throwCleanup itself terminates early (a `return`/`break`
      // in the `finally` block, which per spec SWALLOWS the pending exception —
      // the rethrow below is then dead code, never reached) → the marker stays
      // zeroed instead of dangling at the now-suppressed error's stale value,
      // so a later genuine trap in this instance decodes as RuntimeError, not
      // the swallowed error.
      ['global.set', '$__jz_last_err_bits', ['i64.const', 0]],
      ...flagCaught(),
      ...throwCleanup,
      ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['local.get', `$${errLocal}`]]],
      ['throw', '$__jz_err', ['local.get', `$${errLocal}`]]]
    if (!entry.escaped) return statement
    // a copy's throw, out of the statement: thrown again where the statement ends abruptly
    return ['block', `$fin_out${id}`,
      ['block', entry.escape, ['result', 'f64'], statement, ['br', `$fin_out${id}`]],
      ['local.set', `$${errLocal}`],
      ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['local.get', `$${errLocal}`]]],
      ['throw', '$__jz_err', ['local.get', `$${errLocal}`]]]
  },

  'return': expr => {
    // A tuple's every answer (ast.js eachAnswer) returns its own lanes: a choice branches first, so
    // only the selected elements and finalizers run, and a sequence runs what stands ahead of its last.
    if (ctx.func.current?.results.length > 1 && Array.isArray(expr)) {
      if (expr[0] === '?:') return emitVoid(['if', expr[1], ['return', expr[2]], ['return', expr[3]]])
      if (expr[0] === ',' || expr[0] === '(') return [...expr.slice(1, -1).flatMap(emitVoid), ...emitVoid(['return', expr[expr.length - 1]])]
    }
    const finalizers = emitFinalizers()
    const finalizerBlock = () => [['block', ...finalizers]]
    if (ctx.func.current?.results.length > 1 && Array.isArray(expr) && expr[0] === '[') {
      // Each lane is an element carrier: the caller stores the lanes into an
      // array as they are and the host decodes them, so a lane takes the
      // container store's form (a boolean its atom, a BigInt its planned box).
      // The lanes of a literal whose cell keeps raw Numbers keep their bits, as
      // its elements would (compile/numeric-arrays.js; the array a call builds
      // of them is tagged). No lane is a hole (prepare/handlers.js returnArity).
      const raw = numericArrayExpr(expr)
      const vals = expr.slice(1).map(e => raw ? storedValueNarrow(e) : storedValue(e))
      if (finalizers.length === 0) return typed(['return', ...vals], 'void')
      const names = vals.map(() => temp('ret'))
      return [
        ...vals.map((v, i) => ['local.set', `$${names[i]}`, v]),
        ...finalizerBlock(),
        typed(['return', ...names.map(n => ['local.get', `$${n}`])], 'void'),
      ]
    }
    // A value-less `return;` yields `undefined` per spec (not null). The function
    // result is never i32-narrowed when a bare return is present (see hasBareReturn
    // guard in narrowI32Results), so the f64 UNDEF carrier is type-compatible.
    if (expr == null) return [...finalizers, typed(['return', undefExpr()], 'void')]
    const ir = emitResult(expr), ty = resultType()
    const tcoed = tcoTailRewrite(ir, ty)
    if (Array.isArray(tcoed) && tcoed[0] === 'return_call' && finalizers.length === 0) {
      return typed(tcoed, 'void')
    }
    if (finalizers.length > 0) {
      const name = ty === 'i32' ? tempI32('ret') : ty === 'i64' ? tempI64('ret') : temp('ret')
      return [
        ['local.set', `$${name}`, tcoed],
        ...finalizerBlock(),
        typed(['return', ['local.get', `$${name}`]], 'void'),
      ]
    }
    return typed(['return', tcoed], 'void')
  },

}
