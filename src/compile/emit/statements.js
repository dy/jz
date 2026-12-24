/**
 * canThrow, emitFinalizers plus the '...' catch-all and the ;/{/,/let/const/export/block/throw/catch/finally/return emitter properties.
 *
 * @module compile/emit/statements
 */

import { ctx, err } from '../../ctx.js'
import {
  materializeErrorIR, applyBigintRepresentationAction, asParamType, asPtrOffset, block64, carrierF64Narrow, numberCarrierIR, freshId, nullableBoolBoxIR, tcoTailRewrite, temp, tempI32, tempI64, typed, undefExpr,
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
  // An optional call (`f?.()`, `o.m?.()`) is a call where its callee is present.
  if (op === '()' || op === '?.()') {
    const callee = body[1]
    if (spreadsMayThrow(op === '()' ? body[2] : [',', ...body.slice(2)], view)) return true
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
    const rt = ctx.func.current?.results[0] || 'f64'
    const pk = ctx.func.current?.ptrKind
    // Emit ONCE, before branching on pk — self-compile miscompile: the equivalent inline
    // form `pk != null ? asPtrOffset(emit(expr), pk) : asParamType(emit(expr), rt)`
    // (emit(expr) repeated once per ternary arm, only one ever executing) is behaviorally
    // identical in JS but the self-compiled kernel drops the f64.convert_i32_s/u rebox on
    // the taken arm's result — an i32-typed return tail comes back bare (unconverted) in
    // a non-narrowed (f64-result) function, so the wasm validator sees "expected f64, got
    // i32" at every return site shaped like `return (expr)|0` inside a function whose
    // result the narrower left at f64 (e.g. blocked by an unrelated same-name shadow
    // elsewhere — narrowI32Results itself is unaffected either way). compile/index.js's
    // sibling call site (`const ir = emit(body); … ptrKind != null ? asPtrOffset(ir, …) :
    // asParamType(ir, …)`) already used this materialize-then-branch shape and was never
    // affected — mirroring it here is both the fix and the more idiomatic form (DRY: one
    // emit call instead of a copy per arm). Root cause not fully localized beyond "the
    // self-compiled kernel, at every optimize level 0-2, treats a value produced by a call
    // repeated textually across both arms of a ternary differently from one materialized
    // to a local first" — pinned in test/parser-bugs.js rather than chased further into
    // the kernel's own call/branch codegen. See .work/archive/todo.md (groundtruth archive).
    // Closure-convention bodies return into a boxed-value position (the ftN f64
    // slot): a BOOL value must cross as its true/false atom — the result-side
    // mirror of closure.call's carrierF64 args. Raw funcs keep the plain 0/1
    // ONLY when the function's return kind is proven uniformly BOOL, OR when
    // there's just one return statement at all (see ctx.func.mixedAtomReturn,
    // set in index.js emitFunc — its comment has the full "why >=2 returns"
    // rationale, including the Set/Map single-return regression a coarser
    // `valResult !== VAL.BOOL` gate caused; also documents the ADDITIVE
    // single-return admission when the lone return is an ambiguous BOOL-merge).
    // A genuinely mixed func (>= 2 return statements, not provably uniform
    // BOOL, or a single ambiguous-merge return) must box a statically-BOOL
    // return tail here: an unproven-kind call result is exactly the
    // "dynamic/unknown" operand the rest of the compiler already assumes
    // carries booleans as their atom (emitStrictEq's BOOL-vs-unknown branch,
    // '+'​'s atom-aware numSide, __to_num) — leaving it raw silently crossed
    // `return false` as the plain float 0, indistinguishable from a real 0 at
    // the call site (audit #5 item 2, ledger "KERNEL LEG ZERO FAILS" —
    // boolconst). carrierF64 is a no-op (byte-identical to asParamType/asF64)
    // whenever this return's own static valType isn't BOOL, so uniform-NUMBER
    // (or any non-bool-mixed) funcs are untouched.
    //
    // An ambiguous BOOL-merge return (`s => cond ? 1 : false`,
    // .work/archive/todo.md §deletion-sweep) needs the SAME box but carrierF64
    // is post-hoc powerless for it: `expr`'s own valTypeOf collapses to NUMBER
    // (the merge's benign coercion), so carrierF64 never recognizes it as
    // BOOL-carrying — by the time `emitted` exists, the coerced false and a
    // genuine 0 are already the same bits. emitIdentitySafe re-emits the merge
    // with its own BOOL arm boxed to its atom BEFORE that collapse, so it must
    // replace `emit(expr)` itself here (not wrap its result) — single emission
    // preserved (still exactly one of emit/emitIdentitySafe runs).
    const boxes = pk == null && rt === 'f64' && (ctx.func.boxedResult || ctx.func.mixedAtomReturn)
    const resultBool = pk == null && rt === 'i32' && ctx.func.valResult === VAL.BOOL
    const ambiguous = boxes && hasAmbiguousBoolMerge(expr)
    // A proven boolean i32 result needs truthiness conversion. ToInt32 on an
    // opaque f64 boolean carrier turns every NaN-boxed true/false atom into 0.
    // Select the boolean emitter up front so expr is still evaluated once.
    let emitted = resultBool ? toBool(expr) : ambiguous ? emitIdentitySafe(expr) : emit(expr)
    if (!resultBool) {
      emitted = applyBigintRepresentationAction(emitted, expr, representationReturnAction(ctx, expr))
      if (pk == null && rt === 'f64' && ctx.func.valResult === VAL.BOOL && ctx.func.valResultMayBeUndefined)
        emitted = nullableBoolBoxIR(emitted)
    }
    // Slice 2 (CARRIER PROGRAM, .work/archive/carrier-representation-design.md §7)
    // return def-side wiring — carrierF64Narrow (ir.js), NOT the plain
    // carrierF64 `boxes` used pre-Slice-2: see its own doc comment for why an
    // unconditional inline-BIGINT box is wrong at ANY return position (a
    // uniform function OR a closure/mixed-atom-return one) — it only fires
    // for a bare name independently proven boxed by some OTHER sink in this
    // same body (a dict store earlier, a closure capture, …), the one case
    // where re-using the decision here introduces no NEW ambiguity a caller
    // wasn't already going to see. `ctx.func.boxedResult`/`mixedAtomReturn`
    // (`boxes`) keep their PRE-Slice-2 BOOL-atom-boxing behavior verbatim —
    // carrierF64Narrow's BOOL branch is carrierF64's, untouched.
    //
    // `!ctx.func.exported` gates only the plain (non-`boxes`) path: even the
    // bare-name-proven case must skip a proven-BIGINT export's own
    // unambiguous i64 ABI (Bug 1, synthesizeBoundaryWrappers — see below).
    // Not needed on the `boxes` path: `ctx.func.boxedResult` never applies to
    // a top-level export (closures aren't exports), and `mixedAtomReturn` on
    // an exported function means the export's OWN return type isn't a proven
    // uniform BIGINT (mixedAtomReturn's condition is `valResult !== VAL.BOOL`
    // regardless of what it IS, but a proven-uniform-BIGINT export would take
    // the OTHER, `needsBox`-shaped ABI instead) — so its wrapper already takes
    // the dynamic/tagged result ABI a box is correct for.
    if (!resultBool && pk == null && rt === 'f64' &&
        (ctx.func.boxedResult || ctx.func.valResult !== VAL.NUMBER || ctx.func.valResultMayBeUndefined))
      emitted = numberCarrierIR(expr, emitted)
    const ir = resultBool ? emitted
      : pk != null ? asPtrOffset(emitted, pk)
      : boxes ? (ambiguous ? emitted : carrierF64Narrow(expr, emitted, 'return'))
      : asParamType(emitted, rt)
    const ty = pk != null ? 'i32' : rt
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
