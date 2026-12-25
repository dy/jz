/**
 * Stdlib module bridge — `module/*` imports from here, not `src/compile/emit.js`.
 *
 * Emit impls bind on `ctx.bridge` at reset(). Registration: `wat(name, body)`
 * for WAT stdlib and `reg(name, deps, fn)` for emit.
 * `method`/`call` remain sugar for simple `$stdlib` calls.
 *
 * @module bridge
 */

import { ctx, emitter, registerName } from './ctx.js'
import { callWithArgs, typed, block64, undefExpr, asF64, asI32, asI32Sat, asI64, applyBigintRepresentationAction, bigintEraseErr, bigintStrict, carrierF64, carrierF64Narrow, numberCarrierIR, temp, tempI32, toNumF64, isUndef, flatSlotNumber, flatSlotRaw, isPlanRawBigint, readI64, readI64MayUnbox } from './ir.js'
import { isUndefinedLiteral } from './ast.js'
import { REP_EDGE_BOX, REP_EDGE_REJECT, representationStorageWriteAction } from './compile/representation-plan.js'
import { hasAmbiguousBoolMerge, valTypeOf } from './kind.js'
import { NUMBER } from './summary/kind.js'
import { VAL } from './reps.js'

export { emitter } from './ctx.js'

export const emit = (...a) => ctx.bridge.emit(...a)
export const emitReference = (...a) => ctx.bridge.emitReference(...a)
export const toBool = (...a) => ctx.bridge.toBool(...a)
// A statement, or a block of them, its value dropped (an inlined callback's body, module/array/callback.js).
export const emitVoid = (...a) => ctx.bridge.emitVoid(...a)
// Identity-safe re-emission of an ambiguous BOOL-merge node (kind.js
// hasAmbiguousBoolMerge, .work/archive/todo.md §deletion-sweep) — the
// escape-site twin of `emit` for consumers (container/closure-arg boxing)
// that need a merge's own BOOL arm to keep its atom identity. Bridged the
// same way `emit` is (module/*.js and emit-assign.js can't import emit.js
// directly — the acyclic bridge indirection) — bound alongside it at reset().
export const emitIdentitySafe = (...a) => ctx.bridge.emitIdentitySafe(...a)

// THE represented-carrier chokepoint (research.md §Carrier invariant, "Decision:
// box-at-production via ONE producer chokepoint") — the single sound producer
// for any BOXED-VALUE storage position (array/object/Map/Set element, closure
// arg, stdlib 'I' slot): emit ONCE, before branching on hasAmbiguousBoolMerge.
// A raw `carrierF64(node, emit(node))` is post-hoc powerless for an ambiguous
// BOOL∪NUMBER merge (`cond && 1`, `cond ? 1 : false`) — the merge's own
// valTypeOf already collapsed to NUMBER, so carrierF64 never recognizes it as
// BOOL-carrying; by the time a plain `emit(node)` result exists, the coerced
// false and a genuine 0 are the same bits. emitIdentitySafe re-emits the
// merge with its own BOOL arm boxed to its atom BEFORE that collapse.
// Previously hand-reimplemented (the unsound half only) at 16 raw call sites
// across module/array.js, module/collection.js, module/object.js (a local,
// unguarded clone), module/function.js — this promotion is the fix (MECHANISM
// A). Formerly local to src/compile/emit-assign.js:42 (the same pattern
// module/*.js already bridges emit/emitIdentitySafe through).
const storedValueLegacy = node => hasAmbiguousBoolMerge(node) ? emitIdentitySafe(node) : carrierF64(node, emit(node))

/** Plan-driven BigInt twin for tagged ABI slots; BOOL handling stays exactly
 * on storedValue's established path when no BigInt transform is selected. */
export const storedValuePlanned = (node, action) => {
  if (bigintStrict() && action === REP_EDGE_BOX)
    bigintEraseErr('collection', typeof node === 'string' ? node : 'this expression')
  if (hasAmbiguousBoolMerge(node)) return emitIdentitySafe(node)
  const emitted = emit(node)
  if (valTypeOf(node) === VAL.BOOL) return carrierF64(node, emitted)
  return asF64(numberCarrierIR(node, applyBigintRepresentationAction(emitted, node, action)))
}

export const storedValue = node => {
  const action = representationStorageWriteAction(ctx, node)
  return action === REP_EDGE_REJECT ? storedValueLegacy(node) : storedValuePlanned(node, action)
}

// Narrow-admission twin of storedValue — same single-emission/BOOL-identity
// discipline, but routes the non-ambiguous fallback through carrierF64Narrow
// (ir.js) instead of carrierF64: for a statically narrow slot (a typed or
// numeric array's element; a flat SRoA field's value other than a BigInt,
// whose carrier flatStoredValue below decides).
export const storedValueNarrow = (node) => hasAmbiguousBoolMerge(node) ? emitIdentitySafe(node) : carrierF64Narrow(node, emit(node))

// A write of a flat (SRoA) slot `name.key` takes the slot's own carrier
// (ir/bigint.js flatSlotRaw): a raw slot the payload, unboxed where the
// source is tagged; a tagged slot a BigInt boxed, as every ordinary storage
// slot does, and anything else as the narrow slot takes it: a Number as it comes
// where every read is a Number's, else with the one NaN (ir/sentinels.js).
export const flatStoredValue = (name, key, node) => {
  if (flatSlotRaw(name, key))
    return readI64MayUnbox(node) ? typed(['f64.reinterpret_i64', readI64(node, emit(node))], 'f64') : storedValueNarrow(node)
  if (valTypeOf(node) === VAL.BIGINT || isPlanRawBigint(node)) return storedValue(node)
  const value = storedValueNarrow(node)
  return flatSlotNumber(name, key) ? value : asF64(numberCarrierIR(node, value))
}

// Schema storage owns the host decoder's raw-carrier evidence as well as boxing.
export const storedFieldValue = (node, sid, prop, boxed = ctx.schema.slotBigintBoxedBySid(sid, prop)) => {
  const host = ctx.summary?.hostSchema(sid)
  // An exact Number slot takes its value as it comes, a NaN's payload with it: each generic reader
  // of the slot normalizes what it reads (module/schema.js schemaValueIR, __schema_value). The
  // host's decoder reads a slot as it lies, so a layout the host sees takes the wide carrier.
  if (!host && ctx.summary?.fieldKind(sid, prop) === NUMBER) return storedValueNarrow(node)
  if (host) boxed = true
  // (a raw slot, one of BigInts alone, takes the payload whatever carrier its value comes in)
  if (sid != null && !boxed && (valTypeOf(node) === VAL.BIGINT || ctx.schema.slotVTBySid(sid, prop) === VAL.BIGINT)) {
    let slots = ctx.schema.slotRawBigint.get(sid)
    if (!slots) ctx.schema.slotRawBigint.set(sid, slots = new Set())
    slots.add(ctx.schema.list[sid].indexOf(prop))
    return typed(['f64.reinterpret_i64', readI64(node, emit(node))], 'f64')
  }
  return asF64(numberCarrierIR(node, (boxed ? storedValue : storedValueNarrow)(node)))
}

// Non-boxing twin of storedValue: for positions guarded by a static-kind-
// driven fast path downstream (an i32-PROVEN emit shortcut, a typeof-operand
// switch) that must keep firing unmodified for the overwhelmingly common
// non-ambiguous case — the non-ambiguous branch is byte-identical to a plain
// `emit(node)`. Reinvented inline at src/compile/emit.js:1176 (that file owns
// emit/emitIdentitySafe directly, no bridge round-trip needed there) and at
// module/core.js's typeof operand — this is the bridged copy for module/*.js
// consumers (.work/archive/todo.md §deletion-sweep).
export const argIR = (node) => hasAmbiguousBoolMerge(node) ? emitIdentitySafe(node) : emit(node)

/** Capture argument values before reading a method's length or coercing its
 * positions. A conversion hook may mutate later arguments or throw; neither
 * can skip their evaluation. Numeric operands keep their existing carrier. */
export function positionArgs(nodes) {
  const setup = []
  const args = nodes.map(node => {
    if (node == null || isUndefinedLiteral(node)) return null
    const kind = valTypeOf(node), numeric = kind === VAL.NUMBER || kind === VAL.BOOL
    const ir = numeric ? emit(node) : storedValue(node)
    const word = numeric && ir.type === 'i32' && !ir.unsigned
    const name = word ? tempI32('pos') : temp('pos')
    setup.push(['local.set', `$${name}`, word ? ir : asF64(ir)])
    // A boxed temporary must use its own facts, not the source's raw BigInt
    // plan. Unknown arguments need the full ToNumber implementation.
    return { node: numeric ? node : name, numeric, value: typed(['local.get', `$${name}`], word ? 'i32' : 'f64') }
  })
  return { setup, index(i, fallback) {
    const arg = args[i]
    if (!arg) return fallback ?? ['i32.const', 0]
    if (!arg.numeric) ctx.module.include('number')
    const value = asI32Sat(toNumF64(arg.node, arg.value))
    return fallback == null || arg.value.type === 'i32' ? value
      : ['if', ['result', 'i32'], isUndef(arg.value), ['then', fallback], ['else', value]]
  } }
}

/** Zero-argument methods still evaluate supplied arguments after their receiver. */
export function withIgnoredArgs(obj, ignored, build) {
  if (!ignored.length) return build(obj)
  const recv = temp('methodValue')
  return block64(['local.set', `$${recv}`, asF64(storedValue(obj))],
    ...ignored.map(arg => ['drop', asF64(emit(arg))]),
    build(typed(['local.get', `$${recv}`], 'f64')))
}

export const bool = (...a) => ctx.bridge.bool(...a)
/** Index expr → i32 IR. */
export const idx = (...a) => ctx.bridge.idx(...a)
export const spread = (...a) => ctx.bridge.spread(...a)

/** Attach a pre-built handler (e.g. from method/emitter) to ctx.core.emit.
 *  Sugar for the DEFAULT dialect (CONTRIBUTING "Stdlib registration"), not
 *  the structured reg()/wat() one — but a FLAT key (no `:`) still goes
 *  through registerName's same guarded write as reg()/wat()/registerGetter,
 *  and throws on collision. This used to be a bare `ctx.core.emit[name] =
 *  handler`, deliberately unguarded, on the theory that a later, more
 *  specific module shadowing an earlier generic default (e.g. date.js's
 *  Date-specific `.valueOf` over string.js's generic Object.prototype
 *  fallback) was a load-bearing specialization idiom. It wasn't: that exact
 *  pair WAS the bug (.work/archive/printer-trio.md) — date.js's handler is only
 *  correct for a PROVEN Date receiver, but the flat `.valueOf` key is the
 *  fallback for every UNRESOLVED-type receiver, so the "override" silently
 *  broke `.valueOf()` on every array/object/map/set whose static type
 *  wasn't proven. A flat key has exactly one legitimate owner; two bind()
 *  (or bind()-vs-raw) writers for the same flat name is always a mistake,
 *  same as two reg() writers. Type-qualified keys (`.date:valueOf`,
 *  `.string:padStart`, …) stay unguarded — namespaced by design, one
 *  physical owner (the type's own module) per key, so cross-module
 *  collision there isn't a realistic hazard the way a shared flat name is.
 *  A raw (non-bind) assignment clobbering a bind()-registered flat key is
 *  still only catchable post-hoc — `verifyEmitIntegrity` (src/ctx.js),
 *  after every module's init(ctx) (src/autoload.js includeModule), which is
 *  mechanism-agnostic: it flags the protected name being overwritten
 *  regardless of whether a raw assignment or a bind()/reg() call did it. */
export const bind = (name, handler) => {
  if (name.includes(':')) { ctx.core.emit[name] = handler; return handler }
  registerName(ctx.core.emit, ctx.core.regEmitOrder, ctx.core.regEmitDialect, ctx.core.regEmitModule, ctx.core.regEmitValue, name, 'bind', handler)
  return handler
}

/** Register a host import once, idempotent on (module, name). Stdlib modules
 *  call this from each use site without re-adding the env/wasi import.
 *  `keeps`: the host may keep a value it is handed (a callback it schedules);
 *  any other runtime import keeps nothing (optimize/arena-rewind.js).
 *  An import registered here is a shim of the runtime's own (the seed, the
 *  clock, a line printed, a timer armed, WASI): it calls no export while it
 *  runs, where a function the user imports may (optimize/effects.js SHIMS
 *  says what each does). */
export const hostImport = (mod, name, fn, keeps = false) => {
  if (ctx.module.imports.some(i => i[1] === `"${mod}"` && i[2] === `"${name}"`)) return
  ctx.module.imports.push(['import', `"${mod}"`, `"${name}"`, fn])
  if (!keeps) ctx.module.keepsNothing.add(fn[1])
  ctx.module.callsNothing.add(fn[1])
}

/** WAT stdlib→stdlib deps for `resolveIncludes()`. */
export const deps = (map) => Object.assign(ctx.core.stdlibDeps, map)

/** Twin → general forms, nearest first: `general({ __str_concat_raw: ['__str_concat_raw_fresh'] })`
 *  says every `__str_concat_raw` site is also correct calling `__str_concat_raw_fresh`.
 *  The size tier links one body for the family when the general one is reachable anyway. */
export const general = (map) => Object.assign(ctx.core.stdlibGeneral, map)

/** WAT stdlib body (+ optional deps edge for resolveIncludes). */
export const wat = (name, body, depNames = []) => {
  registerName(ctx.core.stdlib, ctx.core.regStdlibOrder, ctx.core.regStdlibDialect, ctx.core.regStdlibModule, ctx.core.regStdlibValue, name, 'wat', body)
  if (depNames.length) deps({ [name]: depNames })
}

/** Emit handler with explicit WAT dependencies. Register its WAT with wat(). */
export const reg = (name, depNames, fn) => {
  const h = emitter(depNames, fn)
  registerName(ctx.core.emit, ctx.core.regEmitOrder, ctx.core.regEmitDialect, ctx.core.regEmitModule, ctx.core.regEmitValue, name, 'reg', h)
  return h
}

/** Tag a hand-wrapped handler with `.deps` (pow/** dual lowering). */
export const tag = (handler, deps) => {
  handler.deps = deps
  return handler
}

const cast = { I: asI64, F: asF64, N: asF64, i: asI32 }

// 'I' is the boxed-value slot (receivers, collection keys/values) — a boolean
// crosses it as its TRUE/FALSE atom so identity survives the container round-trip
// (typeof / String / strict-eq); 'F'/'i' are numeric positions and stay raw.
// storedValue (not a raw carrierF64(emit)): a 17th site of the same MECHANISM
// A gap the design's 16-site enumeration didn't name (it lives in this file,
// not module/array|collection|object|function.js) — found while promoting
// the chokepoint here. An ambiguous BOOL∪NUMBER merge (`cond && 1`) passed as
// an 'I'-sig stdlib arg (any `call()`/`method()` registration) collapsed the
// same way the 16 named sites did.
// An 'i' position takes its argument's Number first (`'ab'.at('1')` is 'b'):
// a string's box is no NaN to the word conversion. An 'N' position is that Number
// whole, for a kernel that tests it before it is a word (a count: negative, past
// a word, infinite), every NaN its zero.
const coerce = (sig, nodes) =>
  sig.split('').map((c, i) => nodes[i] === undefined ? cast[c](undefExpr()) : c === 'I'
    ? asI64(storedValue(nodes[i]))
    : c === 'i' ? asI32(toNumF64(nodes[i], emit(nodes[i]), true))
    : c === 'N' ? asF64(toNumF64(nodes[i], emit(nodes[i]), true)) : cast[c](emit(nodes[i])))

const wrap = (fmt, call) => {
  if (fmt === 'i64') return typed(['f64.reinterpret_i64', call], 'f64')
  if (fmt === 'i32') return typed(['f64.convert_i32_s', call], 'f64')
  return typed(call, 'f64')
}

// Intrinsic calls share the direct-call rule for excess argument effects.
// Matching arity retains the bare call and allocates no signature or temporaries.
const intrinsicCall = (stdlib, sig, ret, nodes) => {
  const args = coerce(sig, nodes)
  if (nodes.length <= sig.length) return ['call', `$${stdlib}`, ...args]
  for (let i = sig.length; i < nodes.length; i++) args.push(emit(nodes[i]))
  return callWithArgs(stdlib, args, {
    params: sig.split('').map(c => ({ type: c === 'I' ? 'i64' : c === 'i' ? 'i32' : 'f64' })),
    results: [ret],
  })
}

/** `(…args) → call($stdlib, coerced…)`. fmt: f64 · i64 · i32 */
export const call = (stdlib, sig, fmt = 'f64') => {
  const h = emitter([stdlib], (...nodes) =>
    wrap(fmt, intrinsicCall(stdlib, sig, fmt, nodes)))
  h.argc = sig.length
  return h
}

/** method `(recv, …args) → call($stdlib, …)`. sig: I · F · N · i per arg. */
export const method = (stdlib, sig, ret = 'f64') => {
  const h = emitter([stdlib], (...nodes) => {
    const c = intrinsicCall(stdlib, sig, ret, nodes)
    return typed(ret === 'i32' ? ['f64.convert_i32_s', c] : c, 'f64')
  })
  h.argc = sig.length
  return h
}
