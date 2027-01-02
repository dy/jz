/**
 * Direct/closure/generic call emission plus the '=>'/'()' emitter properties: isUserFunc, emitSpeculativeCall, emitBuiltinCall, emitDirectFunctionCall, tryDirectClosureCall, tagFnArrayDispatch, recordClosureTableCallSite, emitGenericClosureCall, emitUnknownCalleeCall.
 *
 * @module compile/emit/call
 */

import { callWithArgs } from '../../ir.js'
import { storedValue } from '../../bridge.js'
import { primitiveKind } from '../../evaluation-effects.js'
import { encodePtrHi, i64Hex } from '../../../layout.js'
import {
  PARAM_DEFAULT, PARAM_KIND, PARAM_NAME, PARAM_PATTERN, T, classifyParam, commaList, extractParams, isReassigned, walkAst, callNode, trapValue,
} from '../../ast.js'
import { includeForArrayAccess } from '../../autoload.js'
import { LAYOUT, OPTF, PTR, ctx, err, inc, emitArity, setLinkDemand } from '../../ctx.js'
import {
  MAX_CLOSURE_ARITY, allocPtr, asF64, freshId, isBoundName, isNumericIR, reconstructArgsWithSpreads, temp, tempI32, typed, undefExpr, lenWord, capWord,
} from '../../ir.js'
import { censusMaybeUndefined, hasAmbiguousBoolMerge, valTypeOf } from '../../kind.js'
import { VAL } from '../../reps.js'
import { K, core, tagOf, hasTag, isNullable } from '../../summary/index.js'
import { findFreeVars } from '../analyze.js'
import { plannedTypedStorageCtor } from '../typed-storage-plan.js'
import { attachSigMeta, buildArrayWithSpreads, builtinArity, callMaybeHost, emitNonCallable, materializeMulti, materializeMultiIR, mayBeHostFn, parseCallArgs, withSurplusArgs } from './call-args.js'
import { INTRINSIC_VARIADIC } from '../../builtin-signatures.js'
import { TYPED_HI_MASK, argIR, coerceArg, emit, emitReference, emitCallArgs, emitVoid } from './dispatch.js'
import { emitMethodCall, handsPrimitives } from './method-dispatch.js'
import { isHeldMethod } from '../../function.js'


// A source-defined function (carries a body) — as opposed to an imported name,
// which `ctx.funcs.names` also holds but which has no body and may legitimately
// share a name with a built-in emitter (e.g. an imported `parseInt`).
const isUserFunc = name => !!ctx.funcs.map.get(name)?.body
/** An argument a closure's body may take for a Number that is there (the parameter lattices
 *  below): its kind is a Number's, and the summary does not hold it a Number or nothing. A read
 *  that may miss (an element past the end, a hole, a key a Map lacks) has its elements' kind and
 *  is undefined where it misses; a choice of a Boolean and a Number hands on the Boolean (argIR). */
const numericArg = (arg) => valTypeOf(arg) === VAL.NUMBER && !hasAmbiguousBoolMerge(arg) && !isNullable(ctx.summary?.at(ctx.func.current).kindOfExpr(arg) ?? 0)

// Whether a function may grow the array its parameter `k` holds: a push, unshift or
// splice of the name, a store to its length or to an element, or the name passed where a
// callee may grow it. A grown array moves and leaves a forward at the block it left.
const GROWS = new Set(['push', 'unshift', 'splice'])
const paramGrows = (func, k) => {
  // (per compile, ctx.plans.paramGrowth: a function record → per parameter, whether it may grow, null while it is being read)
  const growsAt = ctx.plans.paramGrowth
  let row = growsAt.get(func)
  if (!row) growsAt.set(func, row = [])
  if (row[k] !== undefined) return row[k] !== false
  const name = func.sig.params[k]?.name
  if (!name || !func.body) return (row[k] = false)
  row[k] = null
  let grows = false
  walkAst(func.body, { enter: n => {
    if (grows) return false
    const op = n[0]
    if (typeof op !== 'string') return
    if (op === '()' && Array.isArray(n[1]) && n[1][0] === '.' && n[1][1] === name && GROWS.has(n[1][2])) { grows = true; return false }
    if ((op === '=' || op.length > 1 && op.endsWith('=') && op !== '==' && op !== '===' && op !== '!=' && op !== '!==' && op !== '<=' && op !== '>=') &&
        Array.isArray(n[1]) && (n[1][0] === '[]' || n[1][0] === '.') && n[1][1] === name) { grows = true; return false }
    if (op === '()' && typeof n[1] === 'string') {
      const g = ctx.funcs.map.get(n[1])
      const args = n[2] == null ? [] : Array.isArray(n[2]) && n[2][0] === ',' ? n[2].slice(1) : [n[2]]
      for (let i = 0; i < args.length; i++) if (args[i] === name && (!g || paramGrows(g, i) !== false)) { grows = true; return false }
    }
  } })
  row[k] = grows
  return grows
}
// How often each name occurs in a function body (a declaration, a read, a write).
const mentionsOf = new WeakMap()
const mentions = (body, name) => {
  let counts = mentionsOf.get(body)
  if (!counts) {
    mentionsOf.set(body, counts = new Map())
    walkAst(body, { enter: n => { for (let i = 1; i < n.length; i++) if (typeof n[i] === 'string') counts.set(n[i], (counts.get(n[i]) ?? 0) + 1) } })
  }
  return counts.get(name) ?? 0
}
/** After a call that may grow an array a local binding passed it, the binding reads where
 *  the array is (`appendRange(dst, …)` grew `dst`): the array leaves a forward behind,
 *  which every later read through the old block would follow, as reads through the name a
 *  push went through never do. A local the function names nowhere else (its declaration and
 *  this argument) is read no more: it keeps its block. */
const refreshGrown = (func, argNodes) => {
  const out = []
  for (let k = 0; k < argNodes.length && k < func.sig.params.length; k++) {
    const x = argNodes[k]
    if (typeof x !== 'string' || ctx.func.boxed?.has(x)) continue
    // a local of the box, or a module binding the program alone writes
    const local = ctx.func.locals?.has(x)
    const g = !local && ctx.scope.userGlobals?.has(x) ? ctx.scope.globals.get(x) : null
    if (local ? ctx.func.locals.get(x) !== 'f64' : !(g?.mut && g.type === 'f64' && !g.export && ctx.funcs.exports?.[x] == null)) continue
    if (local && Array.isArray(ctx.func.body) && mentions(ctx.func.body, x) <= (ctx.func.current?.sig?.params?.some(p => p.name === x) ? 1 : 2)) continue
    // (an array a Map or a Set may hold as a key keeps the address it was hashed by; one of a
    // length nothing changes never moves)
    const view = ctx.summary?.at(ctx.func.current), kd = view?.kindOfExpr(x)
    if (kd == null || tagOf(kd) !== K.ARRAY || isNullable(kd) || hasTag(kd, K.ABSENT) || view.arrayMayBeKeyExpr(x) ||
        view.keptLenOf(x) != null || !paramGrows(func, k)) continue
    if (out.some(n => n.refreshes === x)) continue
    inc('__ptr_offset_fwd')
    const get = [local ? 'local.get' : 'global.get', `$${x}`], set = local ? 'local.set' : 'global.set'
    const bits = ['i64.reinterpret_f64', get], off = ['i32.wrap_i64', bits]
    const stmt = ['if', ['i32.eq', capWord(off), ['i32.const', -1]],
      ['then', [set, `$${x}`, ['f64.reinterpret_i64', ['i64.or',
        ['i64.and', bits, ['i64.const', '0xFFFFFFFF00000000']],
        ['i64.extend_i32_u', ['call', '$__ptr_offset_fwd', off]]]]]]]
    stmt.refreshes = x
    out.push(stmt)
  }
  return out
}
function emitSpeculativeCall(callee, spec, argNodes, func) {
  const params = func.sig.params
  const specAt = new Map(spec.guards.map(g => [g.k, g.aux]))
  const rt = func.sig.results[0] || 'f64'
  const seq = [], slots = []
  for (let k = 0; k < params.length; k++) {
    if (k < argNodes.length) {
      const ir = coerceArg(argIR(argNodes[k]), params[k], argNodes[k], func)
      // Temp width follows the PARAM's ABI (coerceArg's contract), not the IR
      // tag — pointer-ABI coercions (`__ptr_offset`) come back untagged i32.
      const pt = params[k].ptrKind != null || params[k].type === 'i32' ? 'i32' : 'f64'
      const t = pt === 'i32' ? tempI32('sa') : temp('sa')
      seq.push(['local.set', `$${t}`, ir])
      slots.push({ local: t, type: pt })
    } else {
      slots.push(null)  // arity pad — fresh per use below
    }
  }
  for (let k = params.length; k < argNodes.length; k++) seq.push(...emitVoid(argNodes[k]))
  const get = (k) => slots[k]
    ? typed(['local.get', `$${slots[k].local}`], slots[k].type)
    : params[k].type === 'i32' ? typed(['i32.const', 0], 'i32') : undefExpr()
  let cond = null
  for (const [k, aux] of specAt) {
    const c = ['i64.eq',
      ['i64.and', ['i64.reinterpret_f64', get(k)], ['i64.const', TYPED_HI_MASK]],
      ['i64.const', i64Hex(BigInt(encodePtrHi(PTR.TYPED, aux)) << 32n)]]
    cond = cond ? ['i32.and', cond, c] : c
  }
  const thenArgs = params.map((p, k) => specAt.has(k)
    ? ['i32.wrap_i64', ['i64.and', ['i64.reinterpret_f64', get(k)], ['i64.const', LAYOUT.OFFSET_MASK]]]
    : get(k))
  const elseArgs = params.map((p, k) => get(k))
  const ifIR = ['if', ['result', rt], cond,
    ['then', ['call', `$${spec.clone}`, ...thenArgs]],
    ['else', ['call', `$${callee}`, ...elseArgs]]]
  return attachSigMeta(typed(['block', ['result', rt], ...seq, ifIR], rt), func)
}

/** Builtin / module-emitter call: `Math.max(...)`, `JSON.parse(...)`, etc. The
 *  emitter accepts the same `...args` flat shape as the AST (with `['...', x]`
 *  spread markers re-inserted in original position). */
function emitBuiltinCall(callee, parsed) {
  if (parsed.hasSpread) {
    if (callee.startsWith('math.')) {
      // Expansion finishes before conversion, and owns the values even when
      // a later argument or valueOf mutates the original spread receiver.
      const name = temp('args')
      const source = buildArrayWithSpreads(reconstructArgsWithSpreads(parsed.normal, parsed.spreads))
      ctx.func.localValTypesOverlay.set(name, VAL.ARRAY)
      const args = INTRINSIC_VARIADIC.has(callee) ? [['...', name]]
        : Array.from({ length: emitArity(ctx.core.emit[callee], callee) ?? 0 }, (_, i) => ['[]', name, [null, i]])
      const value = ctx.core.emit[callee](...args)
      return typed(['block', ['result', value.type], ['local.set', `$${name}`, asF64(source)], value], value.type)
    }
    const allArgs = []
    let ni = 0
    for (const s of parsed.spreads) {
      while (ni < s.pos) allArgs.push(parsed.normal[ni++])
      allArgs.push(['...', s.expr])
    }
    while (ni < parsed.normal.length) allArgs.push(parsed.normal[ni++])
    return ctx.core.emit[callee](...allArgs)
  }
  // Math reads an argument left out as undefined, as JS passes it: `Math.atan2(y)` is
  // atan2(y, NaN). max, min and hypot take any number of them.
  const math = callee.startsWith('math.'), fixed = math && !INTRINSIC_VARIADIC.has(callee)
  const n = fixed ? emitArity(ctx.core.emit[callee], callee) ?? 0 : parsed.normal.length
  const view = ctx.summary?.at(ctx.func.current)
  // Arguments finish before conversion or Object.assign's property copies.
  // Hooks may write a later argument's source; ignored Math arguments still run.
  const capture = callee === 'Object.assign' || math && (parsed.normal.length > n ||
    parsed.normal.length > 1 && parsed.normal.some(a => !primitiveKind(view, a) || hasTag(view?.kindOfExpr(a) ?? -1, K.BIGINT)))
  // Any other builtin ignores an argument past its arity, which still runs.
  // (A compiler-made `__` call passes what its emitter takes.)
  if (!capture && !math && !callee.startsWith('__'))
    return withSurplusArgs(parsed.normal, builtinArity(ctx.core.emit[callee], callee), args => ctx.core.emit[callee](...args))
  if (!capture) return ctx.core.emit[callee](...parsed.normal,
    ...Array.from({ length: n - parsed.normal.length }, () => [, undefined]))
  const args = [], setup = [], aliases = []
  try {
    for (let i = 0; i < parsed.normal.length; i++) {
      const a = parsed.normal[i]
      if (i >= n) { setup.push(...emitVoid(a)); continue }
      const name = temp('arg')
      const value = storedValue(a)
      setup.push(['local.set', `$${name}`, value])
      // A guarded read or conversion may be narrower than its source kind.
      // Its captured value keeps that Number proof through operand conversion.
      if (isNumericIR(value)) (ctx.func.refinements ??= new Map()).set(name, { val: VAL.NUMBER, notNullish: true })
      view?.alias(name, a, false)
      aliases.push(name); args.push(name)
    }
    while (args.length < n) args.push([, undefined])
    const value = ctx.core.emit[callee](...args)
    return setup.length ? typed(['block', ['result', value.type], ...setup, value], value.type) : value
  } finally { for (const name of aliases) { view?.unalias(name); ctx.func.refinements?.delete(name) } }
}

/** Direct call to a known top-level user function — emits `(call $callee args)`.
 *  Handles rest params (collect into trailing array), in-spread fixed params
 *  (runtime split), default-param padding, multi-value return materialization. */
function emitDirectFunctionCall(callee, parsed, callArgs) {
  const func = ctx.funcs.map.get(callee)

  // Rest param case: collect all args (including expanded spreads) into array
  if (func?.rest) {
    const fixedParamCount = func.sig.params.length - 1
    // A spread positioned within the fixed-param range supplies fixed params from
    // inside the spread — they can't be sliced out statically. Build the full args
    // array A and split it at runtime: fixed[k] = A[k], rest = A.slice(fixedParamCount).
    // (Otherwise the static slice below is exact and skips the extra alloc + copy.)
    if (fixedParamCount > 0 && parsed.spreads.some(s => s.pos < fixedParamCount)) {
      const combined = reconstructArgsWithSpreads(parsed.normal, parsed.spreads)
      const aVal = temp('ra'), aOff = tempI32('rao'), aLen = tempI32('ral'), rLen = tempI32('rln')
      const rest = allocPtr({ type: PTR.ARRAY, len: ['local.get', `$${rLen}`], tag: 'rr' })
      const fixedLoads = []
      for (let k = 0; k < fixedParamCount; k++) {
        const load = typed(['if', ['result', 'f64'],
          ['i32.gt_s', ['local.get', `$${aLen}`], ['i32.const', k]],
          ['then', ['f64.load', ['i32.add', ['local.get', `$${aOff}`], ['i32.const', k * 8]]]],
          ['else', undefExpr()]], 'f64')
        fixedLoads.push(coerceArg(load, func.sig.params[k]))
      }
      const callIR = typed(['block', ['result', ...func.sig.results],
        ['local.set', `$${aVal}`, asF64(buildArrayWithSpreads(combined))],
        ['local.set', `$${aOff}`, ['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${aVal}`]]]],
        ['local.set', `$${aLen}`, lenWord(['local.get', `$${aOff}`])],
        ['local.set', `$${rLen}`, ['select',
          ['i32.sub', ['local.get', `$${aLen}`], ['i32.const', fixedParamCount]],
          ['i32.const', 0],
          ['i32.gt_s', ['local.get', `$${aLen}`], ['i32.const', fixedParamCount]]]],
        rest.init,
        ['memory.copy', ['local.get', `$${rest.local}`],
          ['i32.add', ['local.get', `$${aOff}`], ['i32.const', fixedParamCount * 8]],
          ['i32.shl', ['local.get', `$${rLen}`], ['i32.const', 3]]],
        ['call', `$${callee}`, ...fixedLoads, rest.ptr]], func.sig.results[0])
      return func.sig.results.length > 1 ? materializeMultiIR(callIR, func.sig.results.length, callee) : attachSigMeta(callIR, func)
    }
    // Pad missing fixed args with `undefined` so default-param init triggers per spec.
    const fixedParams = func.sig.params.slice(0, fixedParamCount)
    const emittedFixed = emitCallArgs(parsed.normal.slice(0, fixedParamCount), fixedParams, func)

    // Reconstruct with spreads, then take rest args
    const combined = reconstructArgsWithSpreads(parsed.normal, parsed.spreads)
    const restArgsFinal = combined.slice(fixedParamCount)

    // Build array: emit code for normal args + code to expand spreads
    const arrayIR = buildArrayWithSpreads(restArgsFinal)
    const callIR = typed(['call', `$${callee}`, ...emittedFixed, arrayIR], func.sig.results[0])
    return func.sig.results.length > 1 ? materializeMultiIR(callIR, func.sig.results.length, callee) : attachSigMeta(callIR, func)
  }

  // Regular function call with a spread (`mat3(M, ...xyz)`): build the full
  // argument array at runtime and read each fixed slot out of it, `undefined`
  // past its end, the same split the rest-param path does for its fixed prefix.
  if (parsed.hasSpread && func) {
    const combined = reconstructArgsWithSpreads(parsed.normal, parsed.spreads)
    const aVal = temp('sa'), aOff = tempI32('sao'), aLen = tempI32('sal')
    const loads = func.sig.params.map((p, k) => coerceArg(typed(['if', ['result', 'f64'],
      ['i32.gt_s', ['local.get', `$${aLen}`], ['i32.const', k]],
      ['then', ['f64.load', ['i32.add', ['local.get', `$${aOff}`], ['i32.const', k * 8]]]],
      ['else', undefExpr()]], 'f64'), p))
    const resultType = func.sig.results.length === 1 ? func.sig.results[0] : null
    const callIR = ['call', `$${callee}`, ...loads]
    const setup = [
      ['local.set', `$${aVal}`, asF64(buildArrayWithSpreads(combined))],
      ['local.set', `$${aOff}`, ['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${aVal}`]]]],
      ['local.set', `$${aLen}`, lenWord(['local.get', `$${aOff}`])]]
    if (func.sig.results.length > 1)
      return typed(['block', ['result', 'f64'], ...setup, materializeMultiIR(callIR, func.sig.results.length, callee)], 'f64')
    return attachSigMeta(typed(['block', ['result', resultType], ...setup, callIR], resultType), func)
  }
  if (parsed.hasSpread) err(`Spread not supported in calls to non-variadic function ${callee} — pass arguments individually, or give ${callee} a rest parameter (...args)`)
  // Speculative typed dispatch (narrow's speculateTypedParams): route the call
  // through a per-arg tag guard to the typed clone; a miss takes the original
  // call unchanged. Guard positions must be covered by real args — a site
  // relying on arity-padding at a speculated position would guard `undefined`
  // every call, pure loss.
  const spec = func && ctx.types.specFns?.get(callee)
  if (spec && func.sig.results.length === 1 && spec.guards.every(g => g.k < parsed.normal.length))
    return emitSpeculativeCall(callee, spec, parsed.normal, func)
  // Missing arguments are padded; excess arguments retain their effects.
  // Multi-value return: materialize as heap array (caller expects single pointer).
  if (func?.sig.results.length > 1) return materializeMulti(callNode(callee, ...commaList(callArgs)))
  const args = func ? emitCallArgs(parsed.normal, func.sig.params, func)
                    : parsed.normal.map(a => coerceArg(argIR(a), undefined, a))
  // attachSigMeta also handles the unsigned-uint32 flag (every tail was `>>>`),
  // so consumer's asF64 uses `f64.convert_i32_u` instead of `_s` ([0, 2^32) range).
  const rt = func?.sig.results[0] || 'f64'
  const call = typed(func ? callWithArgs(callee, args, func.sig) : ['call', `$${callee}`, ...args], rt)
  const refresh = func && func.sig.results.length <= 1 && ctx.transform.optimize?.refreshGrown === true ? refreshGrown(func, parsed.normal) : []
  if (refresh.length) {
    if (!func.sig.results.length) return attachSigMeta(typed(['block', call, ...refresh], rt), func)
    const t = rt === 'i32' ? tempI32('cr') : rt === 'i64' ? null : temp('cr')
    if (t) return attachSigMeta(typed(['block', ['result', rt], ['local.set', `$${t}`, call], ...refresh, ['local.get', `$${t}`]], rt), func)
  }
  return attachSigMeta(call, func)
}

/** Const-bound closure — direct call to its body, skipping call_indirect.
 *  emitDecl registered name→bodyName when it saw the closure.make IR. Returns
 *  null if arity exceeds the closure-table slot width (caller falls through to
 *  the generic closure path). */
function tryDirectClosureCall(callee, parsed) {
  const bodyName = ctx.func.directClosures.get(callee)
  const W = ctx.closure.width ?? MAX_CLOSURE_ARITY
  const n = parsed.normal.length
  if (n > W) return null
  // Per-param "every direct call site passed a number" lattice. Every call of a
  // closure only called by name flows through here (emitDecl opens the rows of
  // any other, emit/dispatch.js rowsSeeEveryCall), so once the body is emitted
  // (module end, after all calls) a param only ever seen with numeric args is marked
  // VAL.NUMBER — its body uses then skip __to_num, the same boxing win the numeric
  // export-param path gives. An arg we can't prove numeric poisons the slot to false.
  const pt = (ctx.closure.paramTypes ||= new Map())
  let row = pt.get(bodyName); if (!row) pt.set(bodyName, row = [])
  // Parallel typed-array ctor lattice: a param passed the SAME typed-array ctor at
  // every direct call site is a TYPED param, so its body reads (`buf[i]`) take the
  // typed fast-path instead of the dynamic `__typed_idx`/`__len` route that drags in
  // the string runtime. `null` (sticky) once two sites disagree or an arg isn't a
  // known typed array — the same monotone meet as the numeric row. Mirrors the named-fn
  // applyTypedPointerParamAbi, restricted to non-escaping (directly-called) closures.
  const tc = (ctx.closure.paramTypedCtors ||= new Map())
  let tcRow = tc.get(bodyName); if (!tcRow) tc.set(bodyName, tcRow = [])
  for (let i = 0; i < n; i++) {
    const numeric = numericArg(parsed.normal[i])
    row[i] = row[i] === undefined ? numeric : (row[i] && numeric)
    const arg = parsed.normal[i]
    const ctor = valTypeOf(arg) === VAL.TYPED ? plannedTypedStorageCtor(ctx, arg) : null
    if (tcRow[i] === undefined) tcRow[i] = ctor
    else if (tcRow[i] !== ctor) tcRow[i] = null
  }
  // Track the fewest args any call passed: a slot at index ≥ minArgc is omitted by some call
  // site (padded with UNDEF_NAN), so it may be undefined — emitClosureBody flags it nullable.
  const mn = (ctx.closure.minArgc ||= new Map())
  const prev = mn.get(bodyName)
  mn.set(bodyName, prev === undefined ? n : (n < prev ? n : prev))
  // Body signature is uniform $ftN: (env f64, argc i32, a0..a{W-1} f64) → f64.
  // We pass the closure NaN-box itself as env (body extracts captures via __ptr_offset(__env)).
  // Slots are untyped boxed-value positions: a BOOL arg crosses as its atom box
  // (the paramTypes numeric lattice above already poisons on non-NUMBER args, so
  // the body never assumes raw numerics for these slots). Each argument takes the
  // closure ABI's edge as call_indirect's does (ctx.closure.argIR): an ambiguous
  // BOOL merge its identity, a BigInt the body reads tagged its box.
  const slots = parsed.normal.map(a => ctx.closure.argIR(a))
  while (slots.length < W) slots.push(undefExpr())
  return typed(['call', `$${bodyName}`,
    asF64(emit(callee)),
    typed(['i32.const', n], 'i32'),
    ...slots, ...(ctx.closure.receiver ? [undefExpr()] : [])], 'f64')
}

/** Tag the generic call_indirect of `constFnArr[idx](args)` for the optimizer's
 *  devirtConstFnArrayCalls pass (optimize/index.js). The candidate set — a
 *  module-const array of capture-free arrows — is recorded when the DECL emits,
 *  which happens in buildStartFn AFTER function bodies emit; so emit only marks
 *  the site (receiver name), and the rewrite runs in optimizeFunc where the
 *  facts are complete. `key`: the local holding the element's index, where the
 *  table's elements never change (the call dispatches on the index), with the
 *  callability test around the call, whose miss arm the dispatch keeps. */
export const tagFnArrayDispatch = (ir, arrName, open = true, key = null) => {
  let ci = null
  // closure.call evaluates the callee and arguments before its final call.
  // A checked call spills them first, so the first indirect call can belong
  // to an argument. Postorder selects the outer call in both forms.
  walkAst(ir, { exit: (n) => {
    if (n[0] === 'call_indirect') ci = n
  } })
  if (!ci) return ir
  ci.dvArr = arrName; ci.dvOpen = open
  if (key) walkAst(ir, { enter: (n) => {
    if (n[0] === 'if' && Array.isArray(n[3]) && n[3][0] === 'then' && n[3][1] === ci && n[3].length === 2 &&
        Array.isArray(n[4]) && n[4][0] === 'else') { n.dvKeyed = ci; ci.dvKey = key; return false }
  } })
  return ir
}

/** Closure-TABLE call-site PARAM lattice — evidence side. `arrName` is a
 *  proven-safe table (ctx.scope.closureTableLatticeCandidates, dyn-closure-
 *  tables.js): every call `arrName[idx](args)` accumulates into a per-array-
 *  name row, exactly the reduction tryDirectClosureCall runs per bodyName
 *  (numeric AND-join, typed-ctor agreement, min arg count) — just keyed by
 *  the ARRAY name since the literal (and therefore its elements' bodyNames)
 *  hasn't emitted yet at this call site's own emit time. A dynamic index
 *  means ANY element could be the one invoked, so every call site's evidence
 *  is conservatively applied to every element alike when the array literal
 *  resolves it (isGlobal decl path, below). Also fires for the IMPERATIVE-
 *  construction class (ctx.scope.imperativeClosureTableLatticeCandidates,
 *  dyn-closure-tables.js) — same accumulator, resolved by compile/index.js's
 *  early-merge step instead of the const-literal decl's own emit time.
 *  `argNodes` null: a call whose arguments the row cannot read one by one (a
 *  spread), or whose callee the kinds do not prove a closure, every slot open. */
function recordClosureTableCallSite(arrName, argNodes) {
  const W = ctx.closure.width ?? MAX_CLOSURE_ARITY
  const n = argNodes ? Math.min(argNodes.length, W) : W
  const evid = (ctx.scope.closureTableArgEvidence ||= new Map())
  let e = evid.get(arrName)
  if (!e) evid.set(arrName, e = { numRow: [], tcRow: [], minArgc: undefined })
  for (let i = 0; i < n; i++) {
    const arg = argNodes ? argNodes[i] : null
    const numeric = arg != null && numericArg(arg)
    e.numRow[i] = e.numRow[i] === undefined ? numeric : (e.numRow[i] && numeric)
    const ctor = arg != null && valTypeOf(arg) === VAL.TYPED ? plannedTypedStorageCtor(ctx, arg) : null
    e.tcRow[i] = e.tcRow[i] === undefined ? ctor : (e.tcRow[i] !== ctor ? null : e.tcRow[i])
  }
  const passed = argNodes ? n : 0
  e.minArgc = e.minArgc === undefined ? passed : Math.min(e.minArgc, passed)
}

/** Generic closure call: callee is a value holding a NaN-boxed closure pointer.
 *  Uniform convention: fn.call packs all args into an array and trampolines.
 *  `receiver`: the one it is called on, already evaluated, where the callee is no member. */
export function emitGenericClosureCall(callee, parsed, receiver = null) {
  let member = callee
  while (Array.isArray(member) && member[0] === '(') member = member[1]
  const kind = ctx.summary.kindOfExpr(callee)
  const open = valTypeOf(callee) !== VAL.CLOSURE && tagOf(core(kind)) !== K.CLOSURE
  // An element read past the end is undefined whatever the elements are, and a
  // call of undefined throws: `ops[k](x)` tests what it read.
  const nullable = censusMaybeUndefined(callee) ||
    (tagOf(core(kind)) === K.CLOSURE && isNullable(kind)) || (Array.isArray(member) && member[0] === '[]')
  const table = Array.isArray(callee) && callee[0] === '[]' && typeof callee[1] === 'string' ? callee[1] : null
  const arrName = parsed.hasSpread ? null : table
  const dvName = (ctx.transform.optFlags & OPTF.devirtClosureTables) && arrName ? arrName : null
  // A table only ever called by index (`const ops = [arrows]`, every use `ops[k](…)`)
  // holds its literal's closures for good: element k is the k-th arrow.
  const fixedTable = dvName && !open && ctx.scope.closureTableLatticeCandidates?.has(arrName)
  // Every call of a lattice table reaches its rows, one they cannot read opening them.
  if (table && (ctx.scope.closureTableLatticeCandidates?.has(table) ||
      ctx.scope.imperativeClosureTableLatticeCandidates?.has(table)))
    recordClosureTableCallSite(table, open || parsed.hasSpread ? null : parsed.normal)
  let ir, calleeIR
  if ((ctx.closure.receiver || open && ctx.transform.targetProfile.envImports) && Array.isArray(member) && (member[0] === '.' || member[0] === '[]')) {
    const t = temp('recv')
    receiver = typed(['local.get', `$${t}`], 'f64')
    calleeIR = asF64(emitReference(member, t))
  } else calleeIR = asF64(emit(callee))
  if (!dvName && !parsed.hasSpread && ctx.closure.apart?.(parsed.normal) && (open || !ctx.transform.optimize?.inlineDynCalls)) {
    const host = open && ctx.transform.targetProfile.envImports
    if (host) { includeForArrayAccess(); setLinkDemand('external') }
    ir = ctx.closure.callApart(calleeIR, parsed.normal, receiver, host ? { as: 0, quiet: handsPrimitives(parsed) } : null, open || nullable)
  } else if (!open || !ctx.transform.targetProfile.envImports) {
    const args = parsed.hasSpread
      ? [buildArrayWithSpreads(reconstructArgsWithSpreads(parsed.normal, parsed.spreads))]
      : parsed.normal
    ir = ctx.closure.call(calleeIR, args, parsed.hasSpread, open || nullable, receiver, open ? null : ctx.closure.targetsOf(kind))
  } else ir = callMaybeHost(calleeIR, parsed, receiver)
  return dvName ? tagFnArrayDispatch(ir, dvName, open, fixedTable ? calleeIR.elemKey : null) : ir
}

/** The method a chain read, called on what it was read off (`·held.call(recv, …)`, prepare/conditionals.js):
 *  the value's own call, and no member's named `call`. */
const emitHeldCall = (held, parsed) => {
  const [recv, ...normal] = parsed.normal
  return emitGenericClosureCall(held, { ...parsed, normal, spreads: parsed.spreads.map(s => ({ ...s, pos: s.pos - 1 })) }, asF64(storedValue(recv)))
}

/** Last-resort fallback: assume `(call $callee args)` against an import / unknown
 *  identifier. Matches arg count to the env-import signature when known — wasm
 *  validates arity strictly, so JS-style "pad missing / drop extra" needs to be
 *  done here rather than by the host. */
function emitUnknownCalleeCall(callee, argList) {
  let calleeArity = null
  if (typeof callee === 'string') {
    const imp = ctx.module.imports?.find(i =>
      Array.isArray(i) && i[0] === 'import' && i[3]?.[0] === 'func' && i[3]?.[1] === `$${callee}`)
    if (imp) {
      let n = 0
      for (let k = 2; k < imp[3].length; k++) if (Array.isArray(imp[3][k]) && imp[3][k][0] === 'param') n++
      calleeArity = n
    }
  }
  const emittedArgs = argList.map(a => asF64(emit(a)))
  if (calleeArity != null) {
    while (emittedArgs.length < calleeArity) emittedArgs.push(undefExpr())
    if (emittedArgs.length > calleeArity) emittedArgs.length = calleeArity
  }
  return typed(['call', `$${callee}`, ...emittedArgs], 'f64')
}
export const callOps = {
  // Internal method-receiver read, introduced by class/object lowering.
  this: () => typed(['local.get', '$__this'], 'f64'),
  // === Call ===

  // Arrow as value → closure
  '=>': (rawParams, body) => {
    if (!ctx.closure.make) err('Closures require fn module (auto-included)')
    // the summary's key for this closure (src/summary at): its parameter node, its body where it has none
    const scope = rawParams ?? body
    const noProto = rawParams?.noProto === true || body?.noProto === true
    const binding = ctx.func.arrowBinding
    ctx.func.arrowBinding = null

    const raw = extractParams(rawParams)
    const params = [], defaults = {}
    let restParam = null, bodyPrefix = []
    for (const r of raw) {
      const c = classifyParam(r)
      if (c[PARAM_KIND] === 'rest') { restParam = c[PARAM_NAME]; params.push(c[PARAM_NAME]) }
      else if (c[PARAM_KIND] === 'plain') params.push(c[PARAM_NAME])
      else if (c[PARAM_KIND] === 'default') { params.push(c[PARAM_NAME]); defaults[c[PARAM_NAME]] = c[PARAM_DEFAULT] }
      else {
        const tmp = `${T}p${freshId(ctx)}`
        params.push(tmp)
        if (c[PARAM_KIND] === 'destruct-default') defaults[tmp] = c[PARAM_DEFAULT]
        bodyPrefix.push(['let', ['=', c[PARAM_PATTERN], tmp]])
      }
    }

    // Prepend destructuring to body (if any destructured params)
    if (bodyPrefix.length) {
      if (Array.isArray(body) && body[0] === '{}' && Array.isArray(body[1]) && body[1][0] === ';')
        body = ['{}', [';', ...bodyPrefix, ...body[1].slice(1)]]
      else if (Array.isArray(body) && body[0] === '{}')
        body = ['{}', [';', ...bodyPrefix, body[1]]]
      else body = ['{}', [';', ...bodyPrefix, ['return', body]]]
    }

    // Find free variables in body that aren't params → captures
    const paramSet = new Set(params)
    const captures = []
    findFreeVars(body, paramSet, captures)
    for (const def of Object.values(defaults)) findFreeVars(def, paramSet, captures)

    // A local the closure writes is held in a cell (analyze-scans.js boxedCaptures):
    // one it would hold by value is a body that analysis never read, its writes lost.
    const lost = captures.find(c => !ctx.func.boxed?.has(c) && isReassigned(body, c))
    if (lost != null) throw new Error(`a closure writes ${lost}, which its maker holds in no cell`)
    // Pass closure info including rest param and defaults.
    // self: the capture that is the closure itself, a binding no cell holds
    const self = binding != null && captures.includes(binding) && !ctx.func.boxed?.has(binding) ? binding : null
    const closureInfo = { params, body, captures, restParam, scope, noProto, self, fresh: trapValue(body) != null }
    if (Object.keys(defaults).length) closureInfo.defaults = defaults
    return ctx.closure.make(closureInfo)
  },

  // Linear callee-kind dispatcher. Each strategy below is its own named function
  // (extracted to module scope above); this body is just the routing table.
  '()': (callee, callArgs) => {
    const argList = commaList(callArgs)
    const parsed = parseCallArgs(argList)

    // Closure devirtualization: a module-global callee proven (by plan.js) to hold
    // one statically-known function rewrites to that function, so the
    // known-top-level-function branch emits a direct `call`, dropping the
    // indirect/trampoline path.
    // A builtin's value wrapper forwards its arguments as they are: the
    // builtin takes them typed, where a call of the wrapper would box them.
    if (typeof callee === 'string' && ctx.funcs.globalDevirt?.has(callee)) {
      callee = ctx.funcs.globalDevirt.get(callee)
      callee = ctx.funcs.builtinWrapped?.get(callee) ?? callee
    }

    if (Array.isArray(callee) && callee[0] === '.') {
      const [, held, method] = callee
      return method === 'call' && isHeldMethod(held) ? emitHeldCall(held, parsed) : emitMethodCall(callee, parsed, callArgs)
    }

    if (typeof callee === 'string' && ctx.core.emit[callee] && !isBoundName(callee) && !isUserFunc(callee))
      return emitBuiltinCall(callee, parsed)

    if (typeof callee === 'string' && ctx.funcs.names.has(callee) && !isBoundName(callee))
      return emitDirectFunctionCall(callee, parsed, callArgs)

    if (typeof callee === 'string' && !parsed.hasSpread && ctx.func.directClosures?.has(callee)) {
      const direct = tryDirectClosureCall(callee, parsed)
      if (direct) return direct
    }

    const calleeKind = valTypeOf(callee)
    if (calleeKind != null && calleeKind !== VAL.CLOSURE &&
        (typeof callee !== 'string' || isBoundName(callee))) return emitNonCallable(callee, parsed)

    if (ctx.closure.call) return emitGenericClosureCall(callee, parsed)

    // A value in a program that makes no closure (a field a scalarized literal
    // held, plan/literals.js): a host function, or no function at all.
    if (typeof callee === 'string' && isBoundName(callee))
      return mayBeHostFn(ctx.summary.kindOfExpr(callee)) ? callMaybeHost(emit(callee), parsed) : emitNonCallable(callee, parsed)

    return emitUnknownCalleeCall(callee, argList)
  },
}
