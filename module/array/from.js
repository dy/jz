/**
 * Array.from(items, mapfn) — ES2015 22.1.2.1: string/array/typed/general
 * array-like sources, each with its own fast loop shape; IsCallable(mapfn)
 * checked before iterating per spec step 2. Pure move from module/array.js
 * (pipeline-minimality): every helper here (isUndefinedNode/
 * isNonCallableMapFn/arrayFromThrow/nanPtrTypeEq/callbackSetup/
 * staticArrayLikeLength/ARRAY_FROM_MAX_LENGTH/toLengthIR) is private to
 * this one registration — single call site, grep-verified.
 *
 * @module array/from
 */
import { typed, asF64, asI64, temp, tempI32, allocPtr, walk, elemStore, isUndef, resolveValType, ptrTypeEq, freshId, throwTypeErrorIR, cloneIR, storeLen } from '../../src/ir.js'
import { emit } from '../../src/bridge.js'
import { valTypeOf } from '../../src/kind.js'
import { staticPropertyKey } from '../../src/static.js'
import { VAL, lookupValType } from '../../src/reps.js'
import { ctx, inc, err, PTR, setLinkDemand } from '../../src/ctx.js'
import { errorCodeLiteral, ERR } from '../../err-codes.js'
import { DENSE_MAX } from '../core.js'
import { makeCallback, idxArg } from './callback.js'
import { representationProgramHasBigint } from '../../src/compile/representation-plan.js'
import { K, hasTag } from '../../src/summary/kind.js'
import { callNode } from '../../src/ast.js'

// Array.from(items, mapfn): spec step 2 — if mapfn is not undefined and
// IsCallable(mapfn) is false, throw a TypeError before iterating items.
// An explicit `undefined` arrives as the literal node [null, undefined];
// treat it as absent. Statically flag literal forms that can't be callable.
export const isUndefinedNode = (n) => n === undefined
  || (Array.isArray(n) && n[0] == null && n.length === 2 && n[1] === undefined)
const isNonCallableMapFn = (n) => {
  if (!Array.isArray(n)) return false        // undefined / identifier — unknown
  const op = n[0]
  if (op == null) return true                // [null,x] literal — null/number/bigint
  if (op === '=>') return false              // arrow function — callable
  if (op === '{}' || op === 'str' || op === 'strcat' || op === '//' || op === 'bool') return true  // object/string/regexp/boolean literal
  if (op === '[]' && n.length < 3) return true            // array literal
  if (op === '()' && n[1] === 'Symbol') return true       // Symbol(...) result
  return false                               // calls / member access — unknown
}

const arrayFromThrow = code => {
  ctx.runtime.throws = true
  return [
    ['global.set', '$__jz_last_err_bits', ['i64.reinterpret_f64', ['f64.const', errorCodeLiteral(code)]]],
    ['throw', '$__jz_err', ['f64.const', errorCodeLiteral(code)]],
  ]
}

const nanPtrTypeEq = (value, type) => ['i32.and',
  ['f64.ne', cloneIR(value), cloneIR(value)],
  ptrTypeEq(cloneIR(value), type)]

// Dynamic callback values must be rejected before reading items.length, even
// for a zero-length source. Literal arrows are callable by construction.
export const callbackSetup = cb => cb ? [
  cb.setup,
  ...(cb.dynamic ? [[
    'if', ['i32.eqz', nanPtrTypeEq(cb.value, PTR.CLOSURE)],
    ['then', ...arrayFromThrow(ERR.ARRAY_FROM_MAPFN)],
  ]] : []),
] : []

const staticArrayLikeLength = src => {
  if (!Array.isArray(src) || src[0] !== '{}') return null
  const props = src.length === 2 && Array.isArray(src[1]) && src[1][0] === ','
    ? src[1].slice(1) : src.slice(1)
  for (const prop of props) {
    if (!Array.isArray(prop) || prop[0] !== ':') continue
    const key = typeof prop[1] === 'string' ? prop[1] : staticPropertyKey(prop[1])
    if (key === 'length') return prop[2]
  }
  return null
}

// __alloc_hdr reserves 16 + len*8 bytes in a wasm32 i32 size. Keep that
// computation non-wrapping; larger legal JS lengths reject as unsupported.
const ARRAY_FROM_MAX_LENGTH = DENSE_MAX
const toLengthIR = (raw, num, len) => [
  ['local.set', `$${num}`, ['call', '$__to_num', ['i64.reinterpret_f64', ['local.get', `$${raw}`]]]],
  ['if', ['f64.gt', ['local.get', `$${num}`], ['f64.const', ARRAY_FROM_MAX_LENGTH]],
    ['then', ...arrayFromThrow(ERR.ARRAY_FROM_LENGTH)]],
  ['local.set', `$${len}`, ['select',
    ['i32.trunc_sat_f64_s', ['local.get', `$${num}`]],
    ['i32.const', 0],
    ['f64.gt', ['local.get', `$${num}`], ['f64.const', 0]]]],
]

/** `X.from(src, mapFn, thisArg)` by `from`, where the program may leave the map function undefined, which is to give
 *  none (ECMA-262 23.1.2.1 step 2, 23.2.2.1 step 3): the arguments first, then the call with it or without. Null
 *  where it is there. */
export const mapFnMayMiss = (src, mapFn, thisArg, from) => {
  const view = ctx.summary?.at(ctx.func.current)
  if (mapFn === undefined || Array.isArray(mapFn) && mapFn[0] === '=>' || !view?.mayBeNullishExpr(mapFn)) return null
  const held = [src, mapFn, ...thisArg === undefined ? [] : [thisArg]].map((e, i) => [temp('fm' + i), e, asF64(emit(e))]), [s, m, that] = held.map(h => h[0])
  for (const [t, e] of held) view.alias(t, e, false)
  try {
    const without = asF64(from(s)), mapped = asF64(from(s, m, that))
    return typed(['block', ['result', 'f64'], ...held.map(([t, , v]) => ['local.set', `$${t}`, v]),
      ['if', ['result', 'f64'], isUndef(typed(['local.get', `$${m}`], 'f64')), ['then', without], ['else', mapped]]], 'f64')
  } finally { for (const [t] of held) view.unalias(t) }
}

export const arrayFromEmit = (src, mapFn, thisArg) => mapFnMayMiss(src, mapFn, thisArg, arrayFrom) ?? arrayFrom(src, mapFn, thisArg)
const arrayFrom = (src, mapFn, thisArg) => {
  if (isUndefinedNode(mapFn)) mapFn = undefined
  if (!mapFn && thisArg !== undefined) {
    const s = temp('afsrc'), value = asF64(emit(src)), ignored = asF64(emit(thisArg))
    const view = ctx.summary.at(ctx.func.current)
    view.alias(s, src, false)
    try { return typed(['block', ['result', 'f64'], ['local.set', `$${s}`, value],
      ['drop', ignored], arrayFromEmit(s)], 'f64') }
    finally { view.unalias(s) }
  }

  // Call arguments evaluate left-to-right before Array.from performs its
  // IsCallable check or reads items.length. Even an obviously invalid mapfn
  // must not erase effects from constructing/evaluating the source argument.
  if (mapFn && isNonCallableMapFn(mapFn)) {
    const s = temp('afbadsrc'), m = temp('afbadmap')
    const srcIR = asF64(emit(src)), mapIR = asF64(emit(mapFn))
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${s}`, srcIR],
      ['local.set', `$${m}`, mapIR],
      ...(thisArg === undefined ? [] : [['drop', asF64(emit(thisArg))]]),
      ...arrayFromThrow(ERR.ARRAY_FROM_MAPFN)], 'f64')
  }

  const sourceVt = resolveValType(src, valTypeOf, lookupValType)
  const read = representationProgramHasBigint(ctx) ? '__typed_idx_tagged' : '__typed_idx'
  if (mapFn && !ctx.closure.call) ctx.module.include('fn')
  if (sourceVt === VAL.CLOSURE)
    err('Array.from: a function/generator source is not supported: jz has no iterator-protocol dispatch for a callable')
  // A Set or a Map gives its entries in order: a fresh array of them
  // (module/collection.js `__iter_arr`), taken after the mapper is evaluated.
  const entries = sourceVt === VAL.SET || sourceVt === VAL.MAP
  if (entries && !mapFn) return asF64(emit(callNode('__iter_arr', src)))
  const staticLength = staticArrayLikeLength(src)
  if ((staticLength != null && valTypeOf(staticLength) === VAL.BIGINT) ||
      ((sourceVt === VAL.OBJECT || sourceVt === VAL.HASH) && valTypeOf(['.', src, 'length']) === VAL.BIGINT))
    err('Array.from: BigInt array-like length is unsupported (ToLength must throw)')

  // Array.from(string) → array of single-char strings. The generic __arr_from
  // path memory-copies f64 slots and is invalid for byte-backed strings.
  if (sourceVt === VAL.STRING) {
    inc('__codepoint_at', '__codepoint_string', '__str_len', '__dense_check')
    const s = temp('sfs'), len = tempI32('sfl'), i = tempI32('sfi'), pos = tempI32('sfp'), cp = tempI32('sfcp')
    const srcIR = asF64(emit(src))
    const cb = mapFn && makeCallback(mapFn, [null, { val: VAL.NUMBER }], null, thisArg)
    const lenIR = ['local.get', `$${len}`]
    const out = allocPtr({ type: PTR.ARRAY, len: lenIR, tag: 'sfr' })
    const ch = typed(['call', '$__codepoint_string', ['local.get', `$${cp}`]], 'f64')
    const item = cb ? cb.stored([ch, idxArg(cb, i)]) : ch
    const id = freshId(ctx)
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${s}`, srcIR],
      ...callbackSetup(cb),
      ['local.set', `$${len}`, ['call', '$__str_len', ['i64.reinterpret_f64', ['local.get', `$${s}`]]]],
      ['call', '$__dense_check', lenIR],
      out.init,
      ['local.set', `$${i}`, ['i32.const', 0]],
      ['local.set', `$${pos}`, ['i32.const', 0]],
      ['block', `$brk${id}`, ['loop', `$loop${id}`,
        ['br_if', `$brk${id}`, ['i32.ge_s', ['local.get', `$${pos}`], lenIR]],
        ['local.set', `$${cp}`, ['i32.trunc_f64_u', ['call', '$__codepoint_at', ['i64.reinterpret_f64', ['local.get', `$${s}`]], ['local.get', `$${pos}`]]]],
        elemStore(out.local, i, asF64(item)),
        ['local.set', `$${i}`, ['i32.add', ['local.get', `$${i}`], ['i32.const', 1]]],
        ['local.set', `$${pos}`, ['i32.add', ['local.get', `$${pos}`], ['select', ['i32.const', 2], ['i32.const', 1], ['i32.gt_u', ['local.get', `$${cp}`], ['i32.const', 65535]]]]],
        ['br', `$loop${id}`]]],
      storeLen(['local.get', `$${out.local}`], ['local.get', `$${i}`]),
      out.ptr], 'f64')
  }

  // Preserve the raw-copy fast path for statically-known Array/TypedArray
  // sources without a mapper.
  if (!mapFn && (sourceVt === VAL.ARRAY || sourceVt === VAL.TYPED)) {
    const copy = sourceVt === VAL.TYPED || ctx.summary?.at(ctx.func.current).arrayDenseOfExpr(src) ? '__arr_from' : '__arr_dense'
    inc(copy)
    return typed(['call', '$' + copy, asI64(emit(src))], 'f64')
  }

  // Known Array/TypedArray/Set/Map + mapper: each element is read afresh, so
  // callback mutations of not-yet-visited slots are visible. An array is
  // walked as its iterator walks it (ES §23.1.2.1 step 5), to its length at
  // each step: a mapper that grows it is visited further, one that shrinks it
  // stops there, and the result grows past the first length by push. A typed
  // array's length and a collection's entries are fixed.
  if (mapFn && (sourceVt === VAL.ARRAY || sourceVt === VAL.TYPED || entries)) {
    inc('__len', read, ...(sourceVt === VAL.TYPED ? ['__dense_check'] : []))
    const s = temp('afs'), len = tempI32('afl'), i = tempI32('afi'), item = temp('afv')
    const srcIR = asF64(emit(src))
    const cb = makeCallback(mapFn, [null, { val: VAL.NUMBER }], null, thisArg)
    const out = allocPtr({ type: PTR.ARRAY, len: ['local.get', `$${len}`], tag: 'aff' })
    const s64 = ['i64.reinterpret_f64', ['local.get', `$${s}`]]
    const value = asF64(cb.stored([typed(['local.get', `$${item}`], 'f64'), idxArg(cb, i)]))
    const live = sourceVt === VAL.ARRAY, r = live ? temp('afr') : null, v = live ? temp('afm') : null
    if (live) inc('__arr_push1')
    return typed(['block', ['result', 'f64'],
      ['local.set', `$${s}`, srcIR],
      ...callbackSetup(cb),
      ...(entries ? [['local.set', `$${s}`, asF64(ctx.core.emit['__iter_arr'](['__raw_local', s], src))]] : []),
      ['local.set', `$${len}`, ['call', '$__len', s64]],
      ...(sourceVt === VAL.TYPED ? [['call', '$__dense_check', ['local.get', `$${len}`]]] : []),
      out.init,
      ...(live ? [['local.set', `$${r}`, out.ptr]] : []),
      ...walk(i, live ? ['call', '$__len', s64] : ['local.get', `$${len}`], [
        ['local.set', `$${item}`, ['call', `$${read}`, s64, ['local.get', `$${i}`]]],
        ...(live ? [['local.set', `$${v}`, value],
          ['if', ['i32.lt_s', ['local.get', `$${i}`], ['local.get', `$${len}`]],
            ['then', elemStore(out.local, i, ['local.get', `$${v}`])],
            ['else', ['local.set', `$${r}`, ['call', '$__arr_push1', ['i64.reinterpret_f64', ['local.get', `$${r}`]], ['local.get', `$${v}`]]]]]]
          : [elemStore(out.local, i, value)])]),
      // (a source the mapper shrank: the result ends where the walk did)
      ...(live ? [['if', ['i32.lt_s', ['local.get', `$${i}`], ['local.get', `$${len}`]],
        ['then', storeLen(['local.get', `$${out.local}`], ['local.get', `$${i}`])]],
        typed(['local.get', `$${r}`], 'f64')] : [out.ptr])], 'f64')
  }

  // General array-like path. Construct/evaluate the source once, evaluate the
  // mapper next, then perform Get(items, "length") exactly once followed by
  // ToLength. Each iteration performs a fresh indexed Get. This replaces the
  // old literal shortcut, which reordered object-property effects, ignored
  // duplicate/computed keys, and silently omitted indices past a fixed cap.
  ctx.module.include('collection')
  ctx.module.include('array')
  ctx.runtime.schemaTblConsumed = true
  ctx.schema.errorSid('TypeError')
  const checkExternalIterable = sourceVt == null && ctx.transform.targetProfile.envImports
  if (checkExternalIterable) { setLinkDemand('external'); inc('__ext_has_iterator') }
  setLinkDemand('typedarray')
  inc('__str_points', '__length.value', '__ptr_type', read, '__str_idx', '__dyn_get_any_t', '__to_num')

  const s = temp('afsrc'), t = tempI32('aft'), rawLen = temp('afrawlen')
  const num = temp('afnum'), len = tempI32('aflen'), i = tempI32('afi')
  const srcIR = asF64(emit(src))
  const cb = mapFn && makeCallback(mapFn, [null, { val: VAL.NUMBER }], null, thisArg)
  const lenIR = ['local.get', `$${len}`]
  const out = allocPtr({ type: PTR.ARRAY, len: lenIR, tag: 'afobj' })
  const idxF64 = typed(['f64.convert_i32_s', ['local.get', `$${i}`]], 'f64')
  const objectIndex = ['f64.reinterpret_i64', ['call', '$__dyn_get_any_t',
    ['i64.reinterpret_f64', ['local.get', `$${s}`]],
    ['i64.reinterpret_f64', idxF64],
    ['local.get', `$${t}`]]]
  const indexed = typed(['if', ['result', 'f64'],
    ['i32.or',
      ['i32.eq', ['local.get', `$${t}`], ['i32.const', PTR.ARRAY]],
      ['i32.eq', ['local.get', `$${t}`], ['i32.const', PTR.TYPED]]],
    ['then', ['call', `$${read}`, ['i64.reinterpret_f64', ['local.get', `$${s}`]], ['local.get', `$${i}`]]],
    ['else', ['if', ['result', 'f64'],
      ['i32.eq', ['local.get', `$${t}`], ['i32.const', PTR.STRING]],
      ['then', ['call', '$__str_idx', ['i64.reinterpret_f64', ['local.get', `$${s}`]], ['local.get', `$${i}`]]],
      ['else', objectIndex]]]], 'f64')
  const item = cb ? cb.stored([indexed, idxArg(cb, i)]) : indexed
  ctx.runtime.throws = true
  // (a Set or a Map, where the summary lets one come here, gives its entries' array)
  const k = ctx.summary?.at(ctx.func.current)?.kindOfExpr(src)
  const isType = (type) => ['i32.eq', ['local.get', `$${t}`], ['i32.const', type]]
  return typed(['block', ['result', 'f64'],
    ['local.set', `$${s}`, srcIR],
    ...callbackSetup(cb),
    ['local.set', `$${t}`, ['call', '$__ptr_type', ['i64.reinterpret_f64', ['local.get', `$${s}`]]]],
    ['if', isType(PTR.STRING), ['then',
      ['local.set', `$${s}`, ['call', '$__str_points', ['i64.reinterpret_f64', ['local.get', `$${s}`]]]],
      ['local.set', `$${t}`, ['i32.const', PTR.ARRAY]]]],
    ...(!k || hasTag(k, K.SET) || hasTag(k, K.MAP) ? [['if', ['i32.or', isType(PTR.SET), isType(PTR.MAP)], ['then',
      ['local.set', `$${s}`, asF64(ctx.core.emit['__iter_arr'](['__raw_local', s], ['__raw_local', s]))],
      ['local.set', `$${t}`, ['i32.const', PTR.ARRAY]]]]] : []),
    ...(checkExternalIterable ? [[
      'if', ['i32.eq', ['local.get', `$${t}`], ['i32.const', PTR.EXTERNAL]],
      ['then', ['if',
        ['call', '$__ext_has_iterator', ['i64.reinterpret_f64', ['local.get', `$${s}`]]],
        ['then', ...arrayFromThrow(ERR.ARRAY_FROM_ITERABLE)]]],
    ]] : []),
    ['local.set', `$${rawLen}`, ['call', '$__length.value', ['i64.reinterpret_f64', ['local.get', `$${s}`]]]],
    ['if', nanPtrTypeEq(typed(['local.get', `$${rawLen}`], 'f64'), PTR.BIGINT),
      ['then', ['drop', throwTypeErrorIR()]]],
    ...toLengthIR(rawLen, num, len),
    out.init,
    ...walk(i, lenIR, [elemStore(out.local, i, asF64(item))]),
    out.ptr], 'f64')
}
