/**
 * Variable-storage abstraction: the boxed/global/local 3-way dispatch used
 * by =, ++/--, +=, etc. (readVar/writeVar), plus the name-scoping predicates
 * (isBoundName/isGlobal/isConst) and the dyn-props-shadow-needed classifier
 * (usesDynProps/needsDynShadow) it sits next to in the original file.
 *
 * @module ir/vars
 */

import { ctx, inc } from '../ctx.js'
import { isI32 } from '../ast.js'
import { VAL, lookupValType, repOf, repOfGlobal, numericStorage } from '../reps.js'
import { intExprRange } from '../static.js'
import { numberStorageValue, toNumF64, coerceNullishToNum } from './coerce.js'
import { isNumericIR } from './classify.js'
import { rawBigInt, typed } from './tag.js'
import { holdsBits } from './bigint.js'
import { numberCarrierIR } from './sentinels.js'
import { numericOnlyNames } from '../compile/analyze-scans.js'
import { NUMBER } from '../summary/kind.js'
import { temp, tempI32 } from './locals.js'
import { asF64, asI32, toWord } from './numeric.js'
import { markCell } from './mem-alias.js'

export function usesDynProps(vt) {
  return vt === VAL.ARRAY || vt === VAL.STRING || vt === VAL.CLOSURE
    || vt === VAL.TYPED || vt === VAL.SET || vt === VAL.MAP || vt === VAL.REGEX
    || vt === VAL.DATE || vt === VAL.BUFFER
}

/** May a computed-key access (`obj[expr]`, a dynamic write) reach this object?
 *  A schema field lives in its slot only (module/collection.js
 *  buildObjectSchemaSetArm's invariant), so nothing is mirrored for it: the
 *  answer governs the shared static instance of a constant literal (a
 *  reachable one allocates per evaluation, module/object.js) and the carrier
 *  width of a slot store a dynamic reader may observe (emit-assign.js).
 *  `target` is the var name receiving the literal (or null when escaping).
 *  `sid` (dyn-reach slice) is the call site's OWN resolved schema id, when it
 *  has one locally — passed explicitly rather than re-derived here because
 *  every call site already resolves it for its own purposes (a construction's
 *  litId/schemaId, an assign's tSid, a ptrAux, a chainSid walk) and the exact
 *  SAME resolution the write-hazard scan used to build dynPointsTo must be
 *  reused, not approximated afresh, or the two sides can silently diverge on
 *  schema-merge/poisoned-binding edges (CARRIER PROGRAM §15/§16's granularity-
 *  mismatch lesson, module/schema.js:441-453 — the write side and every
 *  read-side dyn-props probe must agree at IDENTICAL schema granularity). */
export function needsDynShadow(target, sid) {
  if (!ctx.module.required.has('collection')) return false
  // Functions/CLOSURE always need dynamic props so cross-module property
  // access (fn.parse, i32.parse aliases) sees the same value as schema slots.
  const vt = typeof target === 'string' ? (ctx.func.localReps?.get(target)?.val || ctx.scope.globalValTypes?.get(target)) : null
  if (vt === 'closure' || usesDynProps(vt)) return true
  // A module-wide dynamic-key access (`obj[expr]`) means SOME object may later
  // be read through __dyn_get_any or enumerated — but only objects of a schema
  // a dyn-key receiver can actually resolve to (schemaDynReach,
  // module/schema.js, fed by collectSlotWriteHazards' hz.dynPointsTo —
  // program-facts.js); a schema no such access can ever name is unreachable.
  // Fail closed on BOTH remaining uncertainties: this call site's own sid
  // unresolvable (it can't ask schemaDynReach a specific question), and
  // schemaDynReach's own 'ALL' sentinel (some dyn-key receiver in the program
  // was itself unresolvable).
  if (ctx.types?.anyDynKey) return sid == null || !ctx.schema.schemaDynReach || ctx.schema.schemaDynReach(sid)
  const dyn = ctx.types?.dynKeyVars
  return target != null && dyn ? dyn.has(target) : false
}

// === Variable storage abstraction ===
// Centralizes the boxed/global/local 3-way dispatch (used by =, ++/--, +=, etc.)

// These predicates run for every storage lookup. Scan the short parameter list
// directly, without creating a captured callback for each query.
const isParam = name => {
  const params = ctx.func.current?.params
  if (params == null) return undefined
  for (let i = 0; i < params.length; i++) if (params[i].name === name) return true
  return false
}

/** Bound in the current function frame — a declared local or a parameter. */
export const isBoundName = name =>
  ctx.func.locals?.has(name) || isParam(name)

/** Whether `name` stands for no value of its own: an object kept as its fields' locals, a rest list as the call's arguments,
 *  a string as its bytes. A read of one of them is each reader's; the name is nothing to hand over or to test. */
export const isInPieces = name => typeof name === 'string' &&
  (ctx.func.flatObjects?.has(name) || ctx.func.restView?.has(name) || ctx.func.concatBufs?.has(name)) === true

/** Check if name is a module-scope global (not shadowed by local/param). */
export function isGlobal(name) {
  return ctx.scope.globals.has(name) && !ctx.func.locals?.has(name) && !isParam(name)
}

/** Check if assigning to name would violate const. Only applies when not shadowed. */
export function isConst(name) {
  return ctx.scope.consts?.has(name) && !ctx.func.locals?.has(name) && !isParam(name)
}

/** Get i32 memory address for a boxed variable's cell. Cell locals are always i32. */
export function boxedAddr(name) {
  return ['local.get', `$${ctx.func.boxed.get(name)}`]
}

// '$'-prefixed name memo. readVar/writeVar run per IR node; rebuilding the
// `$name` string each time costs an alloc+copy in the self-host kernel AND
// produces a fresh instance per use — making watr's name-keyed lookups
// content-compare. The memo returns ONE canonical instance per name, so
// construction is a map hit and every downstream comparison is bit-eq.
// Module-level: in-kernel it lives per instance (arena strings are immortal),
// natively it is a plain cross-compile cache; the name vocabulary is bounded.
let DOLLAR = new Map()

export const dollar = (name) => {
  let v = DOLLAR.get(name)
  if (v === undefined) { v = '$' + name; DOLLAR.set(name, v) }
  return v
}

// Self-host-only: DOLLAR's keys/values are both arena strings built during compile
// (the `name`s come from the source being compiled) AND the Map's own backing
// table is itself an arena allocation. Natively the arena is the host GC heap, so
// stale entries (or a `.clear()`) are enough — the old backing store just becomes
// garbage. In-kernel the arena is a bump allocator that `_clear` rewinds between
// compiles: `.clear()` alone leaves the Map pointing at its OLD backing table,
// which a later allocation can overwrite while still "owned" by DOLLAR (as opposed
// to the entries becoming merely unreachable) — so a warm-instance compile loop
// must swap in a FRESH Map (not just empty this one) after every `_clear`
// (see scripts/self.js setupSelf) — `.clear()` alone still traps
// `__hash_set_local` on the 2nd compile of a warm instance.
export const clearDollar = () => { DOLLAR = new Map() }

// A closure writing a binding it captured may write a cell made as the module
// started (the closure built then, called in a round): module state below the
// post-init mark, as a durable object's field is. The cell's prior value is
// saved once a round, the field's own record (module/core/durable-log.js
// `__durable_cell_snap`), so the reset returns it and no cell names the memory
// the reset gave back. The function that made a cell writes it only in the
// activation that made it, never older than the round; a number or a boolean
// names no memory.
export const capturedCellSave = (name, valIR) => ctx.transform.alloc !== false && ctx.scope.globals.has('__heap_reset') &&
  !!ctx.func.closureAux?.get('parentBoxedCaptures')?.has(name) &&
  !(valIR?.valKind === VAL.NUMBER || valIR?.valKind === VAL.BOOL || (valIR?.type === 'i32' && valIR.ptrKind == null) || isNumericIR(valIR)) &&
  (inc('__durable_cell_snap', '__durable_obj_snap', '__is_eph_bits'), true)
export const cellSnap = (cell, value) => ['if', ['i32.lt_u', ['local.get', `$${cell}`], ['global.get', '$__heap_reset']],
  ['then', ['if', ['call', '$__is_eph_bits', ['i64.reinterpret_f64', value]],
    ['then', ['call', '$__durable_cell_snap', ['local.get', `$${cell}`]]]]]]

/** A value of the storage of `name`, a read of it or what a write of it answers (`d = c = o[i]`): one
 *  holding an unsigned word (narrowUint32, uint32Cells) widens with convert_i32_u, not _s; one holding a
 *  BigInt's bits says so (ir/bigint.js). */
const asRead = (name, node) => {
  if (node.type === 'i32' && repOf(name)?.unsigned) { node.unsigned = true; node.wrapSafe = true }
  if (node.type === 'f64' && holdsBits(name)) rawBigInt(node)
  return node
}

/** Read variable value: boxed → f64.load, global → global.get, local → local.get.
 *  Unboxed pointer locals (repOf(name).ptrKind) tag the returned node with `.ptrKind`
 *  so downstream coercions know it's an i32 offset, not a numeric. */
export function readVar(name) {
  if (ctx.func.boxed?.has(name)) {
    // i32-narrowed cell (closure-capture narrowing — see analyzeFuncForEmit's
    // cellTypes): the cell stores a raw i32, load it directly.
    if (ctx.func.cellTypes?.has(name)) {
      return asRead(name, typed(markCell(['i32.load', boxedAddr(name)], name), 'i32'))
    }
    return asRead(name, typed(markCell(['f64.load', boxedAddr(name)], name), 'f64'))
  }
  if (isGlobal(name)) {
    // A module-level integer const (`const N = 16384`) is an immutable compile-time
    // value: emit i32.const directly (when it fits i32) so `x % N` / `x & N` / `x / N`
    // and counters bounded by N take the native integer path, instead of the global
    // folding to an f64 constant and routing through the f64 round-trip. Value-preserving
    // — an f64 consumer widens the i32.const via convert, which folds back to f64.const.
    const ci = ctx.scope.constInts?.get?.(name)
    if (ci != null && isI32(ci)) return typed(['i32.const', ci], 'i32')
    // Fractional pre-folded const (`const nv = 2610/16384`): same immutability
    // argument as the integer arm — substitute the literal so downstream
    // compile-time folds (constant-exponent pow, ranges) see the value.
    const cn = ctx.scope.constNums?.get?.(name)
    if (cn != null) { const node = typed(['f64.const', cn], 'f64'); node.valKind = VAL.NUMBER; return node }
    const gt = ctx.scope.globalTypes.get(name) || 'f64'
    const node = typed(['global.get', dollar(name)], gt)
    const grep = repOfGlobal(name)
    if (gt === 'f64' && (lookupValType(name) === VAL.NUMBER || grep?.val === VAL.NUMBER)) node.valKind = VAL.NUMBER
    // ptrKind tags a raw i32 pointer offset — meaningful only for an i32-STORED
    // global (a typed-array/buffer carrier unboxed by unboxConstTypedGlobals). An
    // f64 global holds a NaN-boxed value: object/array reads unbox at the access
    // site via the schema/reinterpret path, never an i32 reinterpret of the storage.
    // Attaching ptrKind to an f64 global makes `asF64` box the f64 *as if it were an
    // i32* (i64.extend_i32_u on a global.get of type f64 → invalid wasm). Gate on the
    // storage type so the tag follows the declared ABI.
    if (gt === 'i32' && grep?.ptrKind != null) {
      node.ptrKind = grep.ptrKind
      if (grep.ptrAux != null) node.ptrAux = grep.ptrAux
    }
    return asRead(name, node)
  }
  const t = ctx.func.locals?.get(name) || ctx.func.current?.params?.find(p => p.name === name)?.type || 'f64'
  const rep = repOf(name)
  // Const-arg propagation: param proven to be the same integer literal at every static
  // call site (cross-call fixpoint sets rep.intConst). Substitute the read with the
  // literal — lets watr fold guards and treeshake unused params without touching the
  // param ABI (which the V8 inliner is sensitive to: narrowing nStages from f64→i32
  // tanked biquad ~60%). Type follows the local's declared type to preserve any
  // coercions the surrounding code expects.
  if (rep?.intConst != null) {
    return t === 'i32' ? typed(['i32.const', rep.intConst], 'i32')
                       : typed(['f64.const', rep.intConst], 'f64')
  }
  const node = typed(['local.get', dollar(name)], t)
  if (t === 'f64' && (lookupValType(name) === VAL.NUMBER || rep?.val === VAL.NUMBER)) node.valKind = VAL.NUMBER
  // A counter's hull rides its read: a ToInt32 of `floor(y) + gy` then knows
  // the sum finite and drops its guard (ir/numeric.js f64Range).
  if (t === 'i32') { const range = intExprRange(name); if (range) node.irange = range }
  // Proven uint32 accumulator local (narrowUint32): a later asF64 must widen with
  // convert_i32_u (the i32 bit pattern is an unsigned value), not _s. `.wrapSafe`
  // marks it as the always-ToUint32-sunk kind so the arithmetic widening guards
  // keep it on the i32 path — wrapping is its intended semantics, not a leak.
  if (t === 'i32' && (rep?.unsigned || ctx.func.refinements?.get(name)?.unsigned)) { node.unsigned = true; node.wrapSafe = true }
  if (rep?.ptrKind != null) {
    node.ptrKind = rep.ptrKind
    // closureAux: emission-minted table idx for an unboxed CLOSURE local (slice-4 P2) —
    // per-function emission state; the map only ever holds CLOSURE names.
    const aux = rep.ptrAux ?? ctx.func.closureAux?.get(name) ?? ctx.schema.idOf?.(name)
    if (aux != null) node.ptrAux = aux
    // structInline cursor into a PACKED (i32-cell) array: slot access must
    // pick the packedI32 ops, not the f64 slot layout — the flag rides the
    // node because a standalone object of the same sid keeps f64 slots.
    if (rep.ptrKind === VAL.OBJECT && ctx.schema.inlineCellCursors?.get(ctx.func.current)?.has(name))
      node.cellI32 = true
    // Union cursor (unionInlinePass): packed i32 cells; the slot comes from
    // the refinement chain (schema.slotOf), never a single sid aux.
    if (rep.ptrKind === VAL.OBJECT && ctx.schema.inlineUnionCursors?.get(ctx.func.current)?.has(name)) {
      node.cellI32 = true
      node.unionKey = ctx.schema.inlineUnionCursors.get(ctx.func.current).get(name)
    }
  }
  // A nullable cursor local or a boxed union parameter keeps its OBJECT box.
  // Preserve its packed layout without ptrKind: that tag means raw i32 storage
  // and would make asF64 box an already-boxed value a second time.
  else if (ctx.schema.inlineCellCursors?.get(ctx.func.current)?.has(name)) node.cellI32 = true
  else if (ctx.schema.inlineUnionCursors?.get(ctx.func.current)?.has(name)) {
    node.cellI32 = true
    node.unionKey = ctx.schema.inlineUnionCursors.get(ctx.func.current).get(name)
  }
  return asRead(name, node)
}

/** Write variable value. void_ → local.set (no result); otherwise → local.tee.
 *  valIR is raw emit result — coerced to f64 for boxed/global, to local type for locals. */
/** A value written to a binding: a Number entering storage that may also hold
 *  a box drops its NaN payload. Not where the binding is a Number, where word
 *  storage (an i32 cell, local or global) converts every NaN alike, or where
 *  every read of it consumes a Number (analyze-scans.js numericOnlyNames). */
export function bindingCarrierIR(name, valIR, source) {
  if (valIR.type === 'i32') return valIR
  const word = ctx.func.boxed?.has(name) ? !!ctx.func.cellTypes?.has(name)
    : ctx.func.locals.has(name) ? ctx.func.locals.get(name) === 'i32'
    : ctx.scope.globalTypes?.get(name) === 'i32'
  if (word) return valIR
  const view = ctx.summary?.at(ctx.func.current)
  if (view?.kindOfExpr(name) === NUMBER || !isGlobal(name) && numericOnlyNames(ctx.func.body, view)?.has(name)) return valIR
  return numberCarrierIR(source, valIR)
}

export function writeVar(name, valIR, void_, source) {
  valIR = bindingCarrierIR(name, valIR, source)
  // Loop-guard hull channel invalidation (emit.js's loopGuardHi/boundedHi,
  // sort lever): a `while(name < bound)`-derived upper-bound fact for `name`
  // is only valid until the FIRST write to `name` — writeVar is the single
  // choke point every bare-name write path (`=`, `+=`, `++`/`--`, a for-loop
  // step) funnels through, so one delete here covers all of them. Emission
  // order matches evaluation order up to this point, so any comparison that
  // already READ the fact (via boundedHi, before this write emitted) stays
  // sound — only what's emitted AFTER this write loses it.
  ctx.types.loopGuardHi?.delete(name)
  // Nested assignments also end the previous value fact. Their enclosing
  // expression may read the binding before the block driver runs again.
  // A direct declaration/statement publishes its new fact after this write.
  ctx.func.localValTypesOverlay?.delete(name)
  if (ctx.func.boxed?.has(name)) {
    const addr = boxedAddr(name)
    // i32-narrowed cell: store the raw i32 (mirrors the integer-global write
    // gate below — the storage type decides the coercion).
    const i32Cell = ctx.func.cellTypes?.has(name)
    const st = i32Cell ? 'i32.store' : 'f64.store'
    const v = i32Cell ? asI32(valIR) : asF64(valIR)
    const saves = !i32Cell && capturedCellSave(name, valIR)
    const store = (value) => markCell([st, addr, value], name)
    if (void_ && !saves) return typed(['block', store(v)], 'void')
    const t = i32Cell ? tempI32() : temp()
    const save = saves ? [cellSnap(ctx.func.boxed.get(name), ['local.get', `$${t}`])] : []
    if (void_) return typed(['block', ['local.set', `$${t}`, v], ...save, store(['local.get', `$${t}`])], 'void')
    return asRead(name, typed(['block', ['result', i32Cell ? 'i32' : 'f64'],
      ['local.set', `$${t}`, v],
      ...save,
      store(['local.get', `$${t}`]),
      ['local.get', `$${t}`]], i32Cell ? 'i32' : 'f64'))
  }
  if (isGlobal(name)) {
    // Scalar globals are f64 by default, but integer-global inference (plan/scope.js)
    // narrows purpose-focused counters/sizes to i32 — coerce the write to match.
    // toWord, as a local's gate below: a binding held as a word because every read of
    // it converts holds what the read would have made of the value, 0 for +Infinity;
    // asI32 takes an infinity for -1.
    const gt = ctx.scope.globalTypes.get(name) || 'f64'
    const v = gt === 'i32' ? toWord(valIR, repOfGlobal(name)?.stored) : asF64(valIR)
    if (void_) return typed(['block', ['global.set', dollar(name), v]], 'void')
    const t = gt === 'i32' ? tempI32() : temp()
    return asRead(name, typed(['block', ['result', gt],
      ['local.set', `$${t}`, v],
      ['global.set', dollar(name), ['local.get', `$${t}`]],
      ['local.get', `$${t}`]], gt))
  }
  // NOTE: an unknown name is NOT minted here — a write-legalized binding lets a
  // later-emitted read of the same undeclared name resolve to 0 instead of
  // rejecting (test262 pins the ReferenceError: `x = x`, `x++`, `x + (x = 1)`
  // — 50 in-scope failures from an unconditional mint). The one structural
  // write-only binder, a bare undeclared `for (k in o)` head, is declared at
  // its prepare lowering instead.
  // A PARAMETER has no `let`/`const` decl for analyzeBody to seed into
  // ctx.func.locals — mirrors readVar's identical fallback (above) to the
  // signature's declared type. Needed once narrowMutatedParams (narrow.js)
  // lets an i32-specialized param be reassigned: without this fallback the
  // write defaulted to 'f64' (an i32 param was never written before this
  // lever — the mutation guard excluded it), coercing the RHS through
  // asF64 into a local the wasm signature declares i32 — a validation-
  // failing local.set type clash (the narrow.js comment's "generic f64
  // assign path").
  const local = ctx.func.locals.get(name), param = local ? null : ctx.func.current?.params?.find(p => p.name === name)
  const t = local || param?.type || 'f64'
  const ptrKind = repOf(name)?.ptrKind
  let coerced
  if (ptrKind != null) {
    // Local stores unboxed i32 offset. If RHS is already a same-kind offset, pass through;
    // otherwise extract low 32 bits from the NaN-boxed f64.
    coerced = valIR.ptrKind === ptrKind
      ? valIR
      : typed(['i32.wrap_i64', ['i64.reinterpret_f64', asF64(valIR)]], 'i32')
  } else {
    // i32 target: toWord (not asI32) — a strict superset (same `|0`/ToInt32
    // wrap contract, ir.js docstrings) that ALSO tries narrowI32's ring-
    // arithmetic recovery first. Needed because
    // tryI32Arith (emit.js) requires a magnitude proof before admitting
    // `i32.add`/`i32.sub` (a value that might escape BARE, e.g. via `return`,
    // can no longer trust an unproven wrap) — but an assignment INTO an
    // i32-typed local like the loop-counter idiom `i = i + 1` has no such
    // escape (every read of `i` re-applies this SAME wrap), so it doesn't
    // need tryI32Arith's admission at all: narrowI32's own (looser, ring-safe
    // under 2^53) recovery already re-narrows the resulting f64.add here,
    // right at the one assignment site that's provably safe to wrap.
    coerced = t === 'v128' ? valIR : t === 'f64' ? asF64(valIR) : toWord(valIR, repOf(name)?.stored || param?.word === 2)
  }
  if (t === 'f64' && numericStorage(name)) {
    if (!void_) {
      const tmp = temp('assigned'), ref = typed(['local.get', `$${tmp}`], 'f64')
      return typed(['block', ['result', 'f64'], ['local.set', `$${tmp}`, asF64(valIR)],
        ['local.set', dollar(name), numberStorageValue(ref)], ref], 'f64')
    }
    coerced = source === undefined ? numberStorageValue(valIR) : toNumF64(source, valIR)
  }
  // A numeric shadow (compile/num-shadow.js) takes the value's ToNumber.
  const shadow = t === 'f64' ? ctx.func.numShadow?.get(name) : null
  if (shadow) {
    const ref = typed(['local.get', dollar(name)], 'f64')
    const num = source !== undefined ? toNumF64(source, ref)
      : coerced.type === 'i32' || isNumericIR(coerced) ? ref : coerceNullishToNum(ref)
    const set = [['local.set', dollar(name), coerced], ['local.set', `$${shadow}`, num]]
    return void_ ? typed(['block', ...set], 'void') : typed(['block', ['result', 'f64'], ...set, ref], 'f64')
  }
  if (void_) return typed(['local.set', dollar(name), coerced], 'void')
  const teeNode = asRead(name, typed(['local.tee', dollar(name), coerced], t))
  if (ptrKind != null) teeNode.ptrKind = ptrKind
  return teeNode
}

/** Check if f64 expr is nullish (NULL_NAN or UNDEF_NAN). Returns i32.
 *  Peepholes: fold known NaN-boxed sentinel literals; elide on numeric literals;
 *  unboxed pointer locals are proven non-null by unboxPointers.
 *  Inlines directly: (i32.or (i64.eq bits NULL_NAN) (i64.eq bits UNDEF_NAN))
 *  rather than calling $__is_nullish — saves WASM call dispatch in V8 JIT. */
