/**
 * Spread/argument marshalling for calls: attachSigMeta, materializeMulti (public), emitSpreadCopy, buildArrayWithSpreads (public), parseCallArgs, emitArraySpreadMutation, emitSpreadElementLoop, emitAsValue, emitVariadicSpreadMethodCall, emitMethodCallSpread.
 *
 * @module compile/emit/call-args
 */

import { callWithArgs, mintsBigint } from '../../ir.js'
import { T, commaList, callNode } from '../../ast.js'
import { includeForArrayAccess, includeForArrayLiteral, includeForCallableValue, includeForStringOnly } from '../../autoload.js'
import { PTR, ctx, emitArity, inc, setLinkDemand } from '../../ctx.js'
import { unbounded } from '../../summary/contract.js'
import { demandHostReceiver } from '../func-exports.js'
import { INTRINSIC_ARITY, INTRINSIC_VARIADIC } from '../../builtin-signatures.js'
import { storedValue } from '../../bridge.js'
import {
  TOMB_NAN, throwTypeErrorIR, allocPtr, asF64, behind, block64, dispatchByPtrType, flat, freshId, isBits, isNumericIR, isPureIR, rawBigInt, returnsBits, multiCount, ptrTypeEq, reconstructArgsWithSpreads, taggedBigint, temp, tempI32, typed, undefExpr, walk, lenWord,
} from '../../ir.js'
import { valTypeOf } from '../../kind.js'
import { VAL } from '../../reps.js'
import { durableArrSnapNode, hasDurableReset, madeByCall } from '../../../module/collection/durable.js'
import { persistBindingPtr } from '../emit-assign.js'
import { withExpectedValue } from '../flow-state.js'
import { copyReceiverFacts } from './shared.js'
import { arrayView, viewBase } from '../array-view.js'
import { numericLanes } from '../numeric-arrays.js'
import { ARRAY_RAW } from '../../../layout.js'
import { emit, emitCallArgs, emitVoid } from './dispatch.js'


/** A proven non-callable value still evaluates its arguments before TypeError (a function made for one is seen by nothing).
 *  `recvIR` supplies a receiver a caller's nullish guard already evaluated, so
 *  the arguments stay on the arm where the property read actually succeeds. */
export function emitNonCallable(callee, parsed, recvIR = null) {
  const receiver = recvIR ?? asF64(emit(callee))
  const args = parsed.hasSpread
    ? [buildArrayWithSpreads(reconstructArgsWithSpreads(parsed.normal, parsed.spreads))]
    : parsed.normal.filter(a => !Array.isArray(a) || a[0] !== '=>').map(a => emit(a))
  return block64(['drop', receiver], ...args.map(a => ['drop', asF64(a)]), throwTypeErrorIR('call'))
}

/** Whether a value of summary kind `k` may be a host function: one the summary
 *  cannot bound, in a module the host can hand values to. */
export const mayBeHostFn = k => (k == null || unbounded(k)) && demandHostReceiver()

/** Call a value that may be a host function (an EXTERNAL box): the host invokes
 *  it with the arguments as an array; any other value takes the closure call,
 *  which tests for a closure. The arguments evaluate once, ahead of either. */
export function callMaybeHost(calleeIR, parsed, receiver = null) {
  includeForArrayAccess()
  if (!ctx.closure.call) includeForCallableValue()
  inc('__ext_invoke', '__ptr_type')
  setLinkDemand('external')
  const ct = temp('callee'), recv = typed(['local.get', `$${ct}`], 'f64')
  const setup = [['local.set', `$${ct}`, asF64(calleeIR)]]
  const values = parsed.hasSpread
    ? [buildArrayWithSpreads(reconstructArgsWithSpreads(parsed.normal, parsed.spreads))]
    : parsed.normal
  const args = values.map(value => {
    const t = temp('arg')
    setup.push(['local.set', `$${t}`, ctx.closure.argIR(value)])
    return typed(['local.get', `$${t}`], 'f64')
  })
  let arrayIR = args[0]
  if (!parsed.hasSpread) {
    const arr = allocPtr({ type: PTR.ARRAY, len: args.length, tag: 'args' })
    arrayIR = ['block', ['result', 'f64'], arr.init,
      ...args.map((a, i) => ['f64.store', ['i32.add', ['local.get', `$${arr.local}`], ['i32.const', i * 8]], a]), arr.ptr]
  }
  return typed(['block', ['result', 'f64'], ...setup,
    ['if', ['result', 'f64'], ptrTypeEq(recv, PTR.EXTERNAL),
      ['then', ['f64.reinterpret_i64', ['call', '$__ext_invoke',
        ['i64.reinterpret_f64', recv], ['i64.reinterpret_f64', receiver ?? undefExpr()], ['i64.reinterpret_f64', arrayIR]]]],
      ['else', ctx.closure.call(recv, args, parsed.hasSpread, true, receiver)]]], 'f64')
}

/** A direct call of `func`, emitted as `callIR`, saying of its value what the function's
 *  signature and its contract do: a pointer's kind, a word's sign, a BigInt's bits. */
export function attachSigMeta(callIR, func) {
  const sig = func?.sig
  if (sig?.ptrKind != null) callIR.ptrKind = sig.ptrKind
  if (sig?.ptrAux != null) callIR.ptrAux = sig.ptrAux
  if (sig?.unsignedResult) callIR.unsigned = true
  return func && returnsBits(func) ? rawBigInt(callIR) : callIR
}

/**
 * Materialize a multi-value function call as a heap array.
 * Call → store each result in temp → copy to allocated array → return pointer.
 */
export function materializeMulti(callNode) {
  const name = callNode[1]
  const func = ctx.funcs.map.get(name)
  const n = func.sig.results.length
  const argList = commaList(callNode[2])
  const emittedArgs = emitCallArgs(argList, func.sig.params, func)
  return materializeMultiIR(callWithArgs(name, emittedArgs, func.sig), n, name)
}

/** Pack an already-emitted multi-value call of `callee`, independent of argument lowering.
 *  Lanes that keep raw Numbers make an array tagged ARRAY_RAW (compile/numeric-arrays.js). */
export function materializeMultiIR(callIR, n, callee) {
  const temps = Array.from({ length: n }, () => temp())
  const out = allocPtr({ type: 1, aux: numericLanes(callee) ? ARRAY_RAW : 0, len: n, tag: 'marr' })
  const ir = [out.init, callIR]
  for (let k = n - 1; k >= 0; k--) ir.push(['local.set', `$${temps[k]}`])
  for (let k = 0; k < n; k++)
    ir.push(['f64.store', ['i32.add', ['local.get', `$${out.local}`], ['i32.const', k * 8]], ['local.get', `$${temps[k]}`]])
  ir.push(out.ptr)
  return block64(...ir)
}

/**
 * Copy a spread source's elements into a destination array.
 *
 * `dest` is the destination data-base i32 local; `posLocal` the element index to
 * start writing at — advanced by the source length on exit. An ARRAY source is a
 * contiguous block of f64 NaN-boxes, so it copies with a single `memory.copy`; a
 * string/typed source needs a per-element decode. The source's *type* is
 * loop-invariant — it cannot change while the spread runs — so when it is not
 * statically known it is resolved exactly once (one `__ptr_type`) and branched,
 * never re-checked per element. Returns a list of IR instructions.
 */
function emitSpreadCopy(dest, posLocal, srcLocal, srcLenLocal, staticVT, arrayBase = null, dense = false) {
  const srcI64 = () => ['i64.reinterpret_f64', ['local.get', `$${srcLocal}`]]
  const destAddr = idx => ['i32.add', ['local.get', `$${dest}`], ['i32.shl', idx, ['i32.const', 3]]]
  const arrCopy = () => {
    inc('__ptr_offset')
    const copy = ['memory.copy', destAddr(['local.get', `$${posLocal}`]),
      arrayBase || ['call', '$__ptr_offset', srcI64()],
      ['i32.shl', ['local.get', `$${srcLenLocal}`], ['i32.const', 3]]]
    if (dense) return copy
    inc('__arr_values')
    return ['block', copy, ['call', '$__arr_values', destAddr(['local.get', `$${posLocal}`]), ['local.get', `$${srcLenLocal}`]]]
  }
  const scalarLoop = () => {
    const sidx = `${T}sidx${freshId(ctx)}`
    ctx.func.locals.set(sidx, 'i32')
    // When the source is statically known to be a typed array, __typed_idx suffices.
    // Otherwise (STRING, or unknown type whose runtime value may be a string) dispatch on
    // ptr_type: STRING→__str_idx, else→__typed_idx.
    // The old gate (ctx.module.modules['string']) was wrong: for `[...s]` with an untyped
    // param the string module is never loaded, so __typed_idx was used for strings —
    // __typed_idx calls __len which returns 0 for strings, making i>=len always true and
    // storing UNDEF into every element slot. Pull in the string module here so __str_idx
    // is registered before inc() adds it to the dependency set.
    const read = ctx.plans.bigint ? '__typed_idx_tagged' : '__typed_idx'
    const elem = staticVT === VAL.TYPED
      ? (inc(read), ['call', '$' + read, srcI64(), ['local.get', `$${sidx}`]])
      : (includeForStringOnly(),
        ['if', ['result', 'f64'],
          ['i32.eq', ['call', '$__ptr_type', srcI64()], ['i32.const', PTR.STRING]],
          ['then', (inc('__str_idx'), ['call', '$__str_idx', srcI64(), ['local.get', `$${sidx}`]])],
          ['else', (inc(read), ['call', '$' + read, srcI64(), ['local.get', `$${sidx}`]])]
        ])
    // (the walk sets its counter on each entry: this loop re-executes when the
    // spread sits inside a JS loop, and a stale `sidx` would skip the copy)
    return ['block', ...walk(sidx, ['local.get', `$${srcLenLocal}`],
      [['f64.store', destAddr(['i32.add', ['local.get', `$${posLocal}`], ['local.get', `$${sidx}`]]), elem]])]
  }
  const advance = ['local.set', `$${posLocal}`,
    ['i32.add', ['local.get', `$${posLocal}`], ['local.get', `$${srcLenLocal}`]]]
  if (staticVT === VAL.ARRAY) return [arrCopy(), advance]
  if (staticVT === VAL.STRING || staticVT === VAL.TYPED) return [scalarLoop(), advance]
  inc('__ptr_type')
  const tt = tempI32(`${T}spt`)
  return [
    ['local.set', `$${tt}`, ['call', '$__ptr_type', srcI64()]],
    dispatchByPtrType(tt, [[PTR.ARRAY, arrCopy()]], scalarLoop(), null),
    advance,
  ]
}

/**
 * Stage a spread source once, for every consumer of its elements: the value
 * in an f64 local, normalized to an index-iterable (`__iter_arr`: a Set's
 * keys, a Map's entries; an array, a typed array or a string passes through,
 * only when `collection` is loaded – otherwise no Set or Map exists); its
 * element count in an i32 local, by its kind: a string counts characters
 * (`__str_len`; `__len` reads 0 on a string), an array, a typed array or a
 * materialized multi-value its header, an unknown kind decides at runtime.
 * `val` is the staged value's kind, or undefined for a multi-value.
 * A consumer that copies through emitSpreadCopy passes `ranges`: an array
 * slice view then stages in place, its `start` the view's first element
 * (compile/array-view.js), where any other consumer reads a copy.
 */
function stageSpreadSource(expr, ranges = false) {
  const view = ranges ? arrayView(expr) : null
  if (view) {
    // the view's array and count, or its ordinary value staged as any source
    const raw = temp('avr'), plain = stageSpreadSource(raw)
    return { local: plain.local, lenLocal: plain.lenLocal, val: undefined, start: view.start, ir: [
      ['local.set', `$${raw}`, ['local.get', `$${expr}`]],
      ['if', ['i32.ge_s', ['local.get', `$${view.count}`], ['i32.const', 0]],
        ['then', ['local.set', `$${plain.local}`, ['local.get', `$${raw}`]], ['local.set', `$${plain.lenLocal}`, ['local.get', `$${view.count}`]]],
        ['else', ...plain.ir]],
    ] }
  }
  const local = `${T}sp${freshId(ctx)}`
  const lenLocal = `${T}spl${freshId(ctx)}`
  ctx.func.locals.set(local, 'f64')
  ctx.func.locals.set(lenLocal, 'i32')
  const n = multiCount(expr)
  if (!n) ctx.module.include('collection')
  const srcExpr = !n ? callNode('__iter_arr', expr) : expr
  const val = n ? undefined : valTypeOf(srcExpr)
  const srcI64 = () => ['i64.reinterpret_f64', ['local.get', `$${local}`]]
  const lenIR = val === VAL.STRING
    ? (inc('__str_len'), ['call', '$__str_len', srcI64()])
    : (val === VAL.ARRAY || val === VAL.TYPED || n)
      ? (inc('__len'), ['call', '$__len', srcI64()])
      : (inc('__str_len', '__len', '__ptr_type'),
        ['if', ['result', 'i32'],
          ['i32.eq', ['call', '$__ptr_type', srcI64()], ['i32.const', PTR.STRING]],
          ['then', ['call', '$__str_len', srcI64()]],
          ['else', ['call', '$__len', srcI64()]]])
  const ir = [
    ['local.set', `$${local}`, n ? materializeMulti(expr) : asF64(ctx.core.emit['__iter_arr'](expr, expr, true))],
    ['local.set', `$${lenLocal}`, lenIR],
  ]
  return { local, lenLocal, val, ir }
}

/**
 * Build an array from items, handling ['__spread', expr] markers.
 * Split into sections (normal arrays and spreads), then copy all into result.
 *
 * Every caller hand-builds a `['[', …]` IR node below (or, on the spread path,
 * allocates a PTR.ARRAY directly) — this is emit-TIME array construction, not
 * a user-source array literal prepare() ever saw, so none of the ordinary
 * `includeForArrayLiteral()` call sites in prepare/index.js run for it. Most
 * callers are safe by COINCIDENCE (spread/rest syntax in the source already
 * pulled 'array' in during prepare — see prepare/index.js's `'...'`/rest-param
 * handlers), but externalMethodFallback's __ext_invoke arg-marshalling reaches
 * here for a receiver whose method resolves via GENERIC_METHOD_MODULES/the
 * registration-derived RESOLVED_PROP_MODULES row alone (e.g. `.toFixed()`),
 * neither of which mention 'array' — that dependency belongs to THIS
 * mechanism (packing call args for the host boundary), not to whichever
 * property name happened to trigger it. Same fix shape as emitSpreadCopy's
 * own includeForStringOnly() call a few dozen lines up (__str_idx) — pull the
 * module in at the actual point of need instead of trusting an incidental
 * upstream autoload to have already covered it. Idempotent (includeModule
 * no-ops once 'array' is in ctx.module.modules for this compile), so the
 * already-covered callers pay one extra Set/Map lookup, nothing else.
 */
// A staged view's first element; an ordinary source copies from its own start.
const rangeBase = (sec) => sec.start ? (inc('__ptr_offset'), viewBase(sec.local, sec)) : null

/** The items of an argument list, a spread of a literal (prepare's placedArgs) as the literal's own, a hole of it undefined. */
const itemsOf = (items) => items.flatMap(item => Array.isArray(item) && item[0] === '__spread' && Array.isArray(item[1]) && item[1][0] === '['
  ? itemsOf(item[1].slice(1).map(x => x == null ? [, undefined] : Array.isArray(x) && x[0] === '...' ? ['__spread', x[1]] : x)) : [item])

export function buildArrayWithSpreads(given) {
  includeForArrayLiteral()
  const items = itemsOf(given)
  if (!items.some(item => Array.isArray(item) && item[0] === '__spread'))
    return emit(['[', ...items])

  const sections = []
  let currentArray = []

  for (let i = 0; i < items.length; i++) {
    if (Array.isArray(items[i]) && items[i][0] === '__spread') {
      if (currentArray.length > 0) {
        sections.push({ type: 'array', items: currentArray })
        currentArray = []
      }
      sections.push({ type: 'spread', expr: items[i][1] })
    } else {
      currentArray.push(items[i])
    }
  }
  if (currentArray.length > 0) {
    sections.push({ type: 'array', items: currentArray })
  }

  const len = tempI32('len')
  const pos = tempI32('pos')
  const out = allocPtr({ type: 1, len: ['local.get', `$${len}`], tag: 'arr' })
  const result = out.local

  const ir = [['local.set', `$${len}`, ['i32.const', 0]]]
  inc('__len')

  // Emit each expression once. Only a later effect requires an earlier spread
  // to snapshot its elements; constants and local reads need no extra copy.
  let lastEffect = -1
  for (let s = 0; s < sections.length; s++) {
    const sec = sections[s]
    sec.setup = []
    if (sec.type === 'array') {
      sec.itemLocals = []
      for (let i = 0; i < sec.items.length; i++) {
        const it = `${T}ai${freshId(ctx)}`
        ctx.func.locals.set(it, 'f64')
        sec.itemLocals.push(it)
        const value = sec.items[i] == null ? ['f64.const', `nan:${TOMB_NAN}`] : storedValue(sec.items[i])
        if (!isPureIR(value)) lastEffect = s
        sec.setup.push(['local.set', `$${it}`, value])
      }
    } else {
      // The length is read once per spread (the total-len sum and the copy);
      // its kind matches emitSpreadCopy's element decode.
      const src = stageSpreadSource(sec.expr, true)
      sec.local = src.local
      sec.lenLocal = src.lenLocal
      sec.val = src.val
      sec.dense = ctx.summary?.at(ctx.func.current).arrayDenseOfExpr(sec.expr) === true
      sec.setup = src.ir
      sec.start = src.start
      if (!isPureIR(src.ir[0][2])) lastEffect = s
    }
  }

  // Consume the staged expressions in source order, accumulating their lengths.
  for (let s = 0; s < sections.length; s++) {
    const sec = sections[s]
    ir.push(...sec.setup)
    if (sec.type === 'spread') {
      if (s < lastEffect) {
        const copy = allocPtr({ type: PTR.ARRAY, len: ['local.get', `$${sec.lenLocal}`], tag: 'spread' })
        const at = tempI32('spreadPos')
        if (sec.val !== VAL.ARRAY) { inc('__dense_check'); ir.push(['call', '$__dense_check', ['local.get', `$${sec.lenLocal}`]]) }
        ir.push(copy.init, ['local.set', `$${at}`, ['i32.const', 0]],
          ...emitSpreadCopy(copy.local, at, sec.local, sec.lenLocal, sec.val, rangeBase(sec), sec.dense),
          ['local.set', `$${sec.local}`, copy.ptr])
        sec.val = VAL.ARRAY
        sec.dense = true
        sec.start = null
      }
    }
    if (sec.type === 'array') {
      ir.push(['local.set', `$${len}`, ['i32.add', ['local.get', `$${len}`], ['i32.const', sec.items.length]]])
    } else {
      ir.push(['local.set', `$${len}`, ['i32.add', ['local.get', `$${len}`], ['local.get', `$${sec.lenLocal}`]]])
    }
  }

  // Allocate exact, then store the captured values. A length taken from a
  // typed array or a string (a byte an element) may pass what an array holds
  // (module/core.js DENSE_MAX); one taken from arrays may not.
  if (sections.some(sec => sec.type === 'spread' && sec.val !== VAL.ARRAY)) {
    inc('__dense_check')
    ir.push(['call', '$__dense_check', ['local.get', `$${len}`]])
  }
  ir.push(out.init, ['local.set', `$${pos}`, ['i32.const', 0]])
  for (const sec of sections) {
    if (sec.type === 'array') {
      for (const it of sec.itemLocals) {
        ir.push(
          ['f64.store',
            ['i32.add', ['local.get', `$${result}`], ['i32.shl', ['local.get', `$${pos}`], ['i32.const', 3]]],
            ['local.get', `$${it}`]],
          ['local.set', `$${pos}`, ['i32.add', ['local.get', `$${pos}`], ['i32.const', 1]]]
        )
      }
    } else {
      ir.push(...emitSpreadCopy(result, pos, sec.local, sec.lenLocal, sec.val, rangeBase(sec), sec.dense))
    }
  }

  ir.push(out.ptr)
  return block64(...ir)
}

// === Call IR helpers ===

/** Split a flat argList into normal positional args + spread positions. */
export function parseCallArgs(args) {
  const normal = []
  const spreads = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (Array.isArray(arg) && arg[0] === '...') {
      spreads.push({ pos: normal.length, expr: arg[1] })
    } else {
      normal.push(arg)
    }
  }
  return { normal, spreads, hasSpread: spreads.length > 0 }
}

/** Capture the receiver and argument values, then append or prepend in bulk.
 * One grow, one optional tail shift and one length update per call. */
function emitArraySpreadMutation(objArg, parsed, method) {
  inc('__len'); inc('__arr_grow'); inc('__set_len'); inc('__ptr_offset')
  const o = `${T}po${freshId(ctx)}`,
        ol = `${T}pol${freshId(ctx)}`,
        si = `${T}psi${freshId(ctx)}`,
        base = `${T}pb${freshId(ctx)}`
  ctx.func.locals.set(o, 'f64'); ctx.func.locals.set(ol, 'i32')
  ctx.func.locals.set(si, 'i32'); ctx.func.locals.set(base, 'i32')

  const objIsArr = valTypeOf(objArg) === VAL.ARRAY
  const ir = []
  ir.push(['local.set', `$${o}`, asF64(emit(objArg))])
  const original = typeof objArg === 'string' ? temp('pushReceiver') : null
  if (original) ir.push(['local.set', `$${original}`, ['local.get', `$${o}`]])
  // A trailing spread keeps its prefix in locals. Other forms first gather
  // the argument values, before any mutation of the captured receiver.
  const trailing = parsed.spreads.length === 1 &&
    parsed.spreads[0].pos === parsed.normal.length
  const prefix = trailing ? parsed.normal.map(value => {
    const t = temp('pushValue')
    ir.push(['local.set', `$${t}`, storedValue(value)])
    return t
  }) : []
  let source = parsed.spreads[0].expr
  if (!trailing) {
    source = temp('pushArgs')
    ctx.func.localValTypesOverlay.set(source, VAL.ARRAY)
    ir.push(['local.set', `$${source}`, buildArrayWithSpreads(reconstructArgsWithSpreads(parsed.normal, parsed.spreads))])
  }
  const { local: sa, lenLocal: sl, val: srcVT, ir: stage, start } = stageSpreadSource(source, method !== 'unshift')
  ir.push(...stage)
  const count = prefix.length ? ['i32.add', ['local.get', `$${sl}`], ['i32.const', prefix.length]] : ['local.get', `$${sl}`]
  const newLength = ['i32.add', ['local.get', `$${ol}`], count]
  // Old length: inline as `i32.load (off-8)` if obj is known ARRAY (matches .push handler).
  if (objIsArr) {
    ir.push(['local.set', `$${ol}`,
      lenWord(['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${o}`]]])])
  } else {
    ir.push(['local.set', `$${ol}`, ['call', '$__len', ['i64.reinterpret_f64', ['local.get', `$${o}`]]]])
  }
  // Single grow for the full spread (vs per-element grow check in the generic loop).
  ir.push(['local.set', `$${o}`, ['call', '$__arr_grow', ['i64.reinterpret_f64', ['local.get', `$${o}`]],
    newLength]])
  // base captured AFTER grow (grow may relocate the array).
  ir.push(['local.set', `$${base}`, ['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${o}`]]]])
  let arrayBase = start ? viewBase(sa, { start }) : null
  if (method === 'unshift') {
    if (hasDurableReset() && !madeByCall(objArg)) inc('__durable_arr_snap')
    // The tail move preserves an aliased array's argument values. Read that
    // moved range instead of allocating a temporary copy for self-prepend.
    const from = tempI32('prependSource')
    arrayBase = ['local.get', `$${from}`]
    ir.push(['local.set', `$${from}`, ['call', '$__ptr_offset', ['i64.reinterpret_f64', ['local.get', `$${sa}`]]]],
      ['if', ['i32.eq', arrayBase, ['local.get', `$${base}`]],
        ['then', ['local.set', `$${from}`, ['i32.add', arrayBase, ['i32.shl', count, ['i32.const', 3]]]]]])
    ir.push(durableArrSnapNode(base, ['i64.reinterpret_f64', ['local.get', `$${sa}`]], objArg),
      ['memory.copy',
        ['i32.add', ['local.get', `$${base}`], ['i32.shl', count, ['i32.const', 3]]],
        ['local.get', `$${base}`], ['i32.shl', ['local.get', `$${ol}`], ['i32.const', 3]]])
  }
  // Bulk-copy the spread: an ARRAY source is a contiguous f64 block → memory.copy.
  ir.push(['local.set', `$${si}`, method === 'unshift' ? ['i32.const', 0] : ['local.get', `$${ol}`]])
  for (const value of prefix) ir.push(
    ['f64.store', ['i32.add', ['local.get', `$${base}`], ['i32.shl', ['local.get', `$${si}`], ['i32.const', 3]]], ['local.get', `$${value}`]],
    ['local.set', `$${si}`, ['i32.add', ['local.get', `$${si}`], ['i32.const', 1]]])
  ir.push(...emitSpreadCopy(base, si, sa, sl, srcVT, arrayBase))
  // Single set_len for the full spread.
  ir.push(['call', '$__set_len', ['i64.reinterpret_f64', ['local.get', `$${o}`]],
    newLength])
  // Keep the local's cached pointer current only while it still names the
  // captured receiver. Argument evaluation can replace that binding.
  if (original) ir.push(['if', ['i64.eq',
    ['i64.reinterpret_f64', asF64(emit(objArg))], ['i64.reinterpret_f64', ['local.get', `$${original}`]]],
    ['then', persistBindingPtr(objArg, ['local.get', `$${o}`])]])
  ir.push(['f64.convert_i32_s', newLength])
  return block64(...ir)
}

/** Consume a spread in order, retaining its kind for each indexed read. */
function emitSpreadElementLoop(spreadExpr, bodyFn) {
  const { local: arr, lenLocal: len, val, ir: stage } = stageSpreadSource(spreadExpr)
  const idx = `${T}spidx${freshId(ctx)}`
  ctx.func.locals.set(idx, 'i32')
  // Emission-minted temps ride the transient overlay (slice 3c-a class) for
  // the loop body's `arr[idx]` read: the staged source's kind (a string reads
  // a character, an array or a typed array its element; an unknown kind keeps
  // the polymorphic read) and the counter's, a number, so the read is an
  // element read and not ToPropertyKey's runtime key dispatch. Durable reps
  // stay clean.
  if (val) ctx.func.localValTypesOverlay.set(arr, val)
  ctx.func.localValTypesOverlay.set(idx, VAL.NUMBER)
  return [...stage, ...walk(idx, ['local.get', `$${len}`], bodyFn(arr, idx, len))]
}

function emitAsValue(fn) {
  return withExpectedValue(null, fn)
}

/** Concat observes sources only after its whole argument list is evaluated. */
function emitVariadicSpreadMethodCall(objArg, parsed, methodEmitter) {
  const recv = temp('spreadRecv'), args = temp('spreadArgs'), acc = temp('spreadResult')
  const ir = [
    ['local.set', `$${recv}`, storedValue(objArg)],
    ['local.set', `$${args}`, buildArrayWithSpreads(reconstructArgsWithSpreads(parsed.normal, parsed.spreads))],
  ]
  copyReceiverFacts(objArg, recv)
  ctx.func.localValTypesOverlay.set(args, VAL.ARRAY)
  ir.push(['local.set', `$${acc}`, asF64(emitAsValue(() => methodEmitter(recv)))],
    ...emitSpreadElementLoop(args, (arr, idx) => [
      ['local.set', `$${acc}`, asF64(emitAsValue(() => methodEmitter(acc, ['[]', arr, idx])))],
    ]))
  return block64(...ir, ['local.get', `$${acc}`])
}

/** Fixed methods consume an argument list once, not one call per spread item.
 * Keep only the fixed prefix in locals, but evaluate every supplied argument
 * before invoking the method. Dispatch by supplied count so optional arguments
 * retain the distinction between omission and an explicit undefined value. */
function emitFixedSpreadMethodCall(objArg, methodEmitter, parsed, method) {
  const recv = temp('spreadRecv'), count = tempI32('spreadCount')
  const arity = Math.max(0, emitArity(methodEmitter, `.${method}`) - 1)
  // A literal array's iterator contributes exactly its elements. Reuse those
  // expressions directly: no temporary argument array, iterator or count fork.
  const items = []
  for (const item of reconstructArgsWithSpreads(parsed.normal, parsed.spreads)) {
    const source = Array.isArray(item) && item[0] === '__spread' ? item[1] : null
    if (Array.isArray(source) && source[0] === '[' &&
        !source.slice(1).some(n => Array.isArray(n) && n[0] === '...'))
      items.push(...source.slice(1).map(n => n ?? [, undefined]))
    else items.push(item)
  }
  const dynamic = items.some(n => Array.isArray(n) && n[0] === '__spread')
  const slots = Array.from({ length: arity }, () => temp('spreadArg'))
  const setup = [['local.set', `$${recv}`, storedValue(objArg)]]
  if (dynamic) setup.push(['local.set', `$${count}`, ['i32.const', 0]])
  copyReceiverFacts(objArg, recv)
  for (const slot of slots) mintsBigint(slot, true)
  let position = 0
  const capture = node => {
    if (!arity || !dynamic && position >= arity) return [['drop', asF64(emit(node))]]
    if (!dynamic) {
      const slot = slots[position++]
      if (valTypeOf(node) === VAL.NUMBER && ctx.summary?.at(ctx.func.current).mayBeNullishExpr(node) === false)
        ctx.func.localValTypesOverlay.set(slot, VAL.NUMBER)
      return [['local.set', `$${slot}`, storedValue(node)]]
    }
    const value = temp('spreadValue')
    return [['local.set', `$${value}`, storedValue(node)],
      ...slots.map((slot, i) => ['if', ['i32.eq', ['local.get', `$${count}`], ['i32.const', i]],
        ['then', ['local.set', `$${slot}`, ['local.get', `$${value}`]]]]),
      ['if', ['i32.lt_u', ['local.get', `$${count}`], ['i32.const', arity]],
        ['then', ['local.set', `$${count}`, ['i32.add', ['local.get', `$${count}`], ['i32.const', 1]]]]]]
  }
  for (const item of items) {
    if (Array.isArray(item) && item[0] === '__spread')
      setup.push(...emitSpreadElementLoop(item[1], (arr, idx) => capture(['[]', arr, idx])))
    else setup.push(...capture(item))
  }
  const min = Math.min(arity, dynamic ? parsed.normal.length : items.length)
  const max = dynamic ? arity : min
  const calls = Array.from({ length: max - min + 1 }, (_, n) =>
    asF64(emitAsValue(() => methodEmitter(recv, ...slots.slice(0, min + n)))))
  // (a BigInt each count's call answers in its bits joins as one; else each in its box)
  const bits = calls.every(ir => isBits(ir)), arms = bits ? calls : calls.map(ir => taggedBigint(ir))
  let call = arms[arms.length - 1]
  for (let n = arms.length - 2; n >= 0; n--)
    call = ['if', ['result', 'f64'], ['i32.eq', ['local.get', `$${count}`], ['i32.const', min + n]],
      ['then', arms[n]], ['else', call]]
  const out = block64(...setup, call)
  return bits ? rawBigInt(out) : out
}

// A surplus argument the call need not evaluate: reading a literal, a name or
// a function expression has no effect.
const passive = n => !Array.isArray(n) || n[0] == null || n[0] === 'str' || n[0] === '=>'
// An operand that reads the same after a later argument's effects: a literal
// or a function expression (a name could be written by one).
const inert = n => Array.isArray(n) ? n[0] == null || n[0] === 'str' || n[0] === '=>' : typeof n !== 'string'
/** How many arguments of a call are evaluated once, ahead of the arms a fork lowers the call in: those up to the last
 *  that computes, whose code would stand in each arm, and in each arm of a call it holds in turn. A literal, a name and
 *  a function expression stay in place (`blocks`: but a function of statements, whose closure is made once). -1 where
 *  none computes, or where a list spread ahead of one that does would be walked after it. */
export function countHeld({ normal, spreads }, blocks = false) {
  const computes = (n) => !passive(n) || blocks && isBlockFn(n)
  let n = normal.length
  while (n > 0 && !computes(normal[n - 1])) n--
  if (!spreads.length) return n || -1
  return spreads.length === 1 && n <= spreads[0].pos && (n > 0 || computes(spreads[0].expr)) ? spreads[0].pos : -1
}
const isBlockFn = n => isArrow(n) && n[2]?.[0] === '{}'

/** `lower(parsed, setup)` with the first `count` arguments (`countHeld`) and a list spread after them held in
 *  temporaries, by their names; `setup` evaluates them in order. A name among them is held too: a later argument may
 *  write it. */
export function heldArgs(parsed, count, blocks, lower) {
  if (count < 0) return lower(parsed, [])
  const setup = [], names = []
  const hold = (node) => inert(node) && !(blocks && isBlockFn(node)) ? node : holdOperand(node, setup, names)
  try {
    const normal = parsed.normal.map((node, i) => i < count ? hold(node) : node)
    return lower({ ...parsed, normal, spreads: parsed.spreads.map(s => ({ ...s, expr: hold(s.expr) })) }, setup)
  } finally { releaseOperands(names) }
}

/** `lower(parsed, setup)` with each function written among the arguments held as its closure. */
export function heldFns(parsed, lower) {
  const setup = [], names = []
  try {
    return lower({ ...parsed, normal: parsed.normal.map(node => isArrow(node) ? holdOperand(node, setup, names) : node) }, setup)
  } finally { releaseOperands(names) }
}
export const isArrow = n => Array.isArray(n) && n[0] === '=>'

// `node`'s value in a temporary that keeps what is known of it, until `releaseOperands`.
function holdOperand(node, setup, names) {
  const stored = storedValue(node), word = stored[0] === 'f64.convert_i32_s' && valTypeOf(node) === VAL.NUMBER
  const value = word ? stored[1] : stored, name = word ? tempI32('arg') : temp('arg')
  copyReceiverFacts(node, name)
  // A guarded read or conversion may be narrower than its source kind.
  if (isNumericIR(value)) (ctx.func.refinements ??= new Map()).set(name, { val: VAL.NUMBER, notNullish: true })
  ctx.summary?.at(ctx.func.current).alias(name, node, false)
  setup.push(['local.set', `$${name}`, value])
  names.push(name)
  return name
}
const releaseOperands = (names) => { for (const name of names) { ctx.summary?.at(ctx.func.current).unalias(name); ctx.func.refinements?.delete(name) } }

const prefixed = (setup, ir) => !setup.length ? ir
  : !ir?.type || ir.type === 'void' ? typed(['block', ...setup, ...flat(ir)], 'void') : behind(setup, ir)

/** JS evaluates every argument, left to right, even one its callee ignores.
 *  A builtin emitter lowers only the first `max` operands (a method's receiver
 *  among them): when a later one can have an effect, the operands before it
 *  are held in that order (a literal or a function expression left in place),
 *  then the surplus runs, then `lower` gets the held operands. Surplus
 *  literals and names keep the call exactly as it was. */
export function withSurplusArgs(nodes, max, lower) {
  let last = nodes.length - 1
  while (last >= max && passive(nodes[last])) last--
  if (last < max) return lower(nodes)
  const setup = [], names = []
  try {
    const operands = nodes.slice(0, max).map(node => inert(node) ? node : holdOperand(node, setup, names))
    for (let i = max; i <= last; i++) setup.push(...emitVoid(nodes[i]))
    return prefixed(setup, lower(operands))
  } finally { releaseOperands(names) }
}

/** The operands a builtin emitter lowers, its receiver included: its own
 *  parameters, or what it states (`argc`, an ad-hoc emitter's too). A variadic
 *  one, or one naming none (`(...args)`) the table does not say takes none,
 *  lowers them all. */
export const builtinArity = (handler, name) => {
  if (INTRINSIC_VARIADIC.has(name)) return Infinity
  const n = emitArity(handler) ?? 0
  return n > 0 || INTRINSIC_ARITY[name] === 0 ? n : Infinity
}

/** Method-emitter call: directly, or via one of the spread fast paths. */
export function emitMethodCallSpread(objArg, methodEmitter, parsed, method) {
  if (!parsed.hasSpread) return withSurplusArgs([objArg, ...parsed.normal], builtinArity(methodEmitter, `.${method}`),
    ([recv, ...args]) => methodEmitter(recv, ...args))
  if (method === 'push' || method === 'unshift')
    return emitArraySpreadMutation(objArg, parsed, method)
  if (method !== 'concat' && method !== 'splice')
    return emitFixedSpreadMethodCall(objArg, methodEmitter, parsed, method)
  return emitVariadicSpreadMethodCall(objArg, parsed, methodEmitter)
}
