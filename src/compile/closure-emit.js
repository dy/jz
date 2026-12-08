import { DBG_INVARIANTS, assertCtxInvariants } from '../debug.js'
import { ctx, inc, PTR, declGlobal } from '../ctx.js'
import { T, isBlockBody, isReassigned, withLoc } from '../ast.js'
import { hasAmbiguousBoolMerge } from '../kind.js'
import { typedElemAux } from '../../layout.js'
import { VAL, updateRep } from '../reps.js'
import {
  MAX_CLOSURE_ARITY, asF64, boxedAddr, isUndef, undefExpr, carrierF64,
  applyBigintRepresentationAction, freshId, dollar,
} from '../ir.js'
import { restoreActiveFunction, publishLoopRewinds } from './active-function.js'
import { enterPreparedFunction, publishPreparedFunctionPlan } from './function-plan.js'
import { makeMapOverlay } from './map-overlay.js'
import { unboxablePtrs, inheritPtrAliases, boxedCaptures, reanalyzeBody } from './analyze.js'
import { restViewAliases } from './analyze-scans.js'
import { inferLocals } from './infer.js'
import { cellNumbers } from './analyze-for-emit.js'
import {
  mintRepresentationPlan, representationProgramHasBigint, representationReturnAction,
} from './representation-plan.js'
import { mintTypedStoragePlan } from './typed-storage-plan.js'
import { emit, emitBlockBody, emitIdentitySafe, bindingStore } from './emit.js'
import { fillStringDecls } from '../abi/string.js'
import { dropUnreadFieldCaches } from './emit/field-caches.js'
import { enterFunc, emitPreboxedLocalInits, placePreboxedLocalInits, seedSummaryParam, seedSummaryLocals } from './func-entry.js'
import { paramAllUsesNumeric } from './param-numeric.js'
import { unbounded } from '../summary/index.js'
import { arraySliceViews } from './array-view.js'
import { frameNode } from '../function.js'

const normalizeClosureBody = cb => {
  if (Array.isArray(cb.body) && cb.body[0] === ';') cb.body = withLoc(['{}', cb.body], cb.body)
}

// A closure that captures no cell: read-only, shared by every such closure.
const EMPTY_NAMES = new Set()

const closureSig = cb => {
  const params = [{ name: '__env', type: 'f64' }, { name: '__argc', type: 'i32' }]
  const width = ctx.closure.width ?? MAX_CLOSURE_ARITY
  for (let i = 0; i < width; i++) params.push({ name: `__a${i}`, type: 'f64' })
  if (ctx.closure.receiver) params.push({ name: '__this', type: 'f64' })
  return { params, results: ['f64'], scope: cb.scope }   // scope: the summary's key for the closure (src/summary at)
}

const enterClosureFrame = cb => enterFunc(closureSig(cb), cb.body, {
  uniq: Math.max(ctx.func.uniq, 100),
  directClosures: cb.directClosures ? new Map(cb.directClosures) : null,
  closure: true,
})

/** Seed the closure's captured/call-site facts on its active analysis frame. */
function seedClosureFrame(cb, prevSchemaVars, prevTypedElems) {
  ctx.func.boxedResult = true
  if (cb.intConsts) for (const [name, v] of cb.intConsts) updateRep(name, { intConst: v })
  if (cb.intCertain) for (const name of cb.intCertain) updateRep(name, { intCertain: true })
  if (cb.nullables) for (const name of cb.nullables) updateRep(name, { nullable: true })
  // A captured census value keeps its monotone maybe-undefined/presence fact
  // inside the closure; otherwise a locally-settled kind could erase it.
  if (cb.mayBeUndefineds) for (const name of cb.mayBeUndefineds)
    updateRep(name, { mayBeUndefined: true, presence: 'maybe-undef' })
  if (cb.valTypes) for (const [name, vt] of cb.valTypes) updateRep(name, { val: vt })
  if (cb.schemaVars) {
    ctx.schema.vars = makeMapOverlay(prevSchemaVars, new Map(cb.schemaVars))
    for (const [name, sid] of cb.schemaVars) updateRep(name, { schemaId: sid })
  }
  const globalTE = ctx.scope.globalTypedElem
  ctx.func.typedElem = cb.typedElems
    ? makeMapOverlay(globalTE, new Map(cb.typedElems))
    : globalTE ? makeMapOverlay(globalTE) : prevTypedElems
  const globalTL = ctx.scope.globalTypedLen
  ctx.func.typedLen = cb.typedLens
    ? makeMapOverlay(globalTL, new Map(cb.typedLens))
    : globalTL ? makeMapOverlay(globalTL) : null
  if (cb.boxed) for (const v of cb.boxed) ctx.func.boxed.set(v, v)
  // The closure record's sets are read (`has`) and never written past this
  // point: the frame keeps them as they are.
  ctx.func.cellTypes = cb.cellI32
  if (cb.cellU32) for (const name of cb.cellU32) updateRep(name, { unsigned: true })
  const parentBoxedCaptures = cb.boxed || EMPTY_NAMES

  for (const p of cb.params) ctx.func.locals.set(p, 'f64')
  // Closure bodies bypass analyzeFuncForEmit, so publish the same intrinsic
  // rest-array entry fact here. A body assignment invalidates it.
  if (cb.rest && !isReassigned(cb.body, cb.rest)) updateRep(cb.rest, { val: VAL.ARRAY })
  // A rest that never escapes is a view of the argument slots (rest-view.js):
  // emitClosureBody reads the aliases and packs no array.
  if (cb.rest) {
    const aliases = restViewAliases(cb.body, cb.rest)
    if (aliases) (ctx.func.closureAux ??= new Map()).set('restView', aliases)
  }
  // All direct named-function callers emitted before closure planning begins,
  // so closure parameter lattices are complete at this boundary.
  const ptRow = ctx.closure.paramTypes?.get(cb.name)
  const minArgc = ctx.closure.minArgc?.get(cb.name) ?? 0
  if (ptRow) for (let i = 0; i < cb.params.length; i++) {
    if (ptRow[i] === true && !ctx.func.localReps?.get(cb.params[i])?.val)
      updateRep(cb.params[i], i < minArgc ? { val: VAL.NUMBER } : { val: VAL.NUMBER, nullable: true })
  }
  const tcRow = ctx.closure.paramTypedCtors?.get(cb.name)
  if (tcRow) for (let i = 0; i < cb.params.length; i++) {
    const ctor = tcRow[i]
    if (ctor && !ctx.func.localReps?.get(cb.params[i])?.val) {
      updateRep(cb.params[i], { val: VAL.TYPED })
      ;(ctx.func.typedElem ||= new Map()).set(cb.params[i], ctor)
    }
  }
  // The program summary: a parameter every call of the closure passes as one
  // kind (a method called through the receiver's schema slot, a callback the
  // lattice above never saw) takes that kind; a closure that escapes to
  // unknown code keeps its parameters boxed.
  const summary = ctx.summary?.at(cb.scope)
  for (const p of cb.params) {
    if (cb.defaults?.[p] || isReassigned(frameNode(cb), p)) continue
    seedSummaryParam(p, summary)
  }
  // Usage-only numeric proof for a parameter the call lattice never saw. A
  // parameter it did see keeps the summary's kind: no entry coercion backs
  // the claim, and `v => v * 2` called with a string returned the string (a
  // NaN-box survives f64 arithmetic with its payload).
  for (const p of cb.params)
    if (!ctx.func.localReps?.get(p)?.val && !cb.defaults?.[p] && (summary?.kindOf(p) ?? 0) === 0 &&
        paramAllUsesNumeric(frameNode(cb), p, new Set(), true, false))
      updateRep(p, { val: VAL.NUMBER })
  // A parameter the summary cannot bound (an escaped callback's: a typed
  // array method's, a comparator's) holds whatever its any slot received: a
  // BigInt in it is a box (the closure-arg edge every caller applies), so a
  // BigInt read of it tests the tag (ir/bigint.js isTaggedLocal).
  for (const p of cb.params)
    if (!ctx.func.localReps?.get(p)?.val && unbounded(summary?.kindOf(p) ?? 0))
      (ctx.func.taggedLocals ??= new Set()).add(p)

  for (const name of cb.captures)
    ctx.func.locals.set(name, ctx.func.boxed.has(name) ? 'i32' : 'f64')
  if (cb.self != null) ctx.func.locals.set(cb.self, 'f64')
  return parentBoxedCaptures
}

/** Analysis-only half of closure lowering; publishes before any body IR emits. */
export function analyzeClosureBodyForEmit(cb) {
  normalizeClosureBody(cb)
  const prevSchemaVars = ctx.schema.vars
  const prevTypedElems = ctx.func.typedElem
  const previousFrame = enterClosureFrame(cb)
  // The closure body being emitted names the closures minted inside it (the
  // wasm name section only); the frame carries no name authority.
  const prevEmitting = ctx.closure.emitting
  ctx.closure.emitting = cb.name
  try {
    const parentBoxedCaptures = seedClosureFrame(cb, prevSchemaVars, prevTypedElems)
    const block = isBlockBody(cb.body)
    if (block) {
      // The body facts mint SRoA slot locals (`o#i`) and record which bindings
      // they dissolve; the frame needs both, or a read of the dissolved binding
      // resolves nothing (`let out = [0, 0, 0]; out[0]` in a property arrow).
      const facts = reanalyzeBody(cb.body)
      for (const [k, v] of facts.locals)
        if (!ctx.func.locals.has(k)) ctx.func.locals.set(k, v)
      ctx.func.flatObjects = facts.flatObjects
      ctx.func.sliceViews = facts.sliceViews
      ctx.func.arrayViews = ctx.transform.optimize?.arrayViews !== false ? arraySliceViews(cb.body) : null
      inferLocals(cb.body, cb.params.filter(p => !ctx.func.localReps?.get(p)?.val))
      boxedCaptures(frameNode(cb), cb.params, cb.self != null ? [...cb.captures, cb.self] : cb.captures)
      for (const name of ctx.func.boxed.keys())
        if (parentBoxedCaptures.has(name) && ctx.func.locals.get(name) === 'f64')
          ctx.func.locals.set(name, 'i32')
      // the closure's own cells hold what their writes in it and its closures store
      const ownCells = new Set([...ctx.func.boxed.keys()].filter(name => !cb.captures.includes(name) && name !== cb.self))
      if (ownCells.size) cellNumbers(cb.body, ownCells, ctx.func.current?.params || [])
      const unbox = unboxablePtrs(cb.body, ctx.func.locals, ctx.func.boxed)
      for (const [name, kind] of unbox) {
        if (cb.params.includes(name) || cb.captures.includes(name) || name === cb.self) continue
        const fields = { ptrKind: kind }
        if (kind === VAL.DATE) fields.ptrAux = ctx.schema.ensureDateSid()
        if (kind === VAL.TYPED) {
          let ctor = ctx.func.typedElem?.get(name)
          if (ctor == null && (ctor = ctx.summary?.at(cb.scope).typedCtorOf(name))) (ctx.func.typedElem ||= new Map()).set(name, ctor)
          const aux = typedElemAux(ctor)
          if (aux == null) continue
          fields.ptrAux = aux
        }
        ctx.func.locals.set(name, 'i32')
        updateRep(name, fields)
      }
      inheritPtrAliases(cb.body, ctx.func.locals, ctx.func.boxed)
    // A closure an expression body makes writes this frame's parameter through
    // its cell, as one a block makes (`(t) => ((() => { t = 7 })(), t)` answered 10).
    } else boxedCaptures(frameNode(cb), cb.params, cb.self != null ? [...cb.captures, cb.self] : cb.captures)

    const boxedCaptureNames = new Set(cb.captures.filter(name => parentBoxedCaptures.has(name)))
    const boxedValueCaptureNames = new Set(cb.captures.filter(name =>
      ctx.func.boxed.has(name) && !parentBoxedCaptures.has(name)))
    const boxedParamNames = new Set(cb.params.filter(name => ctx.func.boxed.has(name)))
    // Classification happens before emission because emitDecl consults
    // preboxed while lowering the body. Reordering this after emit previously
    // made mutually-recursive arrows capture stale null cells.
    const seeded = new Set([...boxedCaptureNames, ...boxedValueCaptureNames, ...boxedParamNames])
    const aux = ctx.func.closureAux ??= new Map()
    aux.set('parentBoxedCaptures', parentBoxedCaptures)
    aux.set('boxedCaptureNames', boxedCaptureNames)
    aux.set('boxedValueCaptureNames', boxedValueCaptureNames)
    aux.set('boxedParamNames', boxedParamNames)
    if (ctx.func.boxed.size) {
      const preboxed = ctx.func.preboxed ??= new Set()
      for (const [name, cell] of ctx.func.boxed) {
        preboxed.add(name)
        if (seeded.has(name)) {
          if (!boxedCaptureNames.has(name)) ctx.func.locals.set(cell, 'i32')
        } else ctx.func.locals.set(cell, 'i32')
      }
    }

    const repSig = {
      name: cb.name,
      params: cb.params.map(name => ({ name, type: 'f64' })),
      results: ['f64'],
      scope: cb.scope,
    }
    seedSummaryLocals(ctx.summary?.at(cb.scope))
    mintTypedStoragePlan(ctx, cb, repSig, cb.body, ctx.func.localReps)
    // A closure's result crosses its ABI (`$ftN`, an any slot) tagged: its
    // result contract (summary/contract.js) is the boxed carrier, which its
    // return edges convert to and every caller reads (body-data.js callRep,
    // ir/bigint.js isTaggedCallResult).
    if (representationProgramHasBigint(ctx))
      mintRepresentationPlan(ctx, cb, repSig, cb.body, ctx.func.localReps, { generic: true, captures: cb.bigintReps })
    return publishPreparedFunctionPlan(ctx, cb, ctx.func)
  } finally {
    ctx.closure.emitting = prevEmitting
    ctx.schema.vars = prevSchemaVars
    restoreActiveFunction(ctx, previousFrame)
  }
}

/**
 * Phase: emit one closure body to WAT IR.
 *
 * Closures share a uniform signature (env f64, argc i32, a0..a{W-1} f64) → f64
 * so any closure can be invoked via call_indirect on $ftN. This function
 * builds one body fn given the body record (cb) created by ctx.closure.make.
 *
 * Installs a previously-published FunctionPlan; no durable fact is discovered
 * here. Exit restores ctx.schema.vars explicitly while typedElem/typedLen return
 * with the displaced ActiveFunction record. Returns the WAT IR for the func node.
 */
export function emitClosureBody(cb, functionPlan) {
  normalizeClosureBody(cb)
  const prevSchemaVars = ctx.schema.vars
  const previousFrame = enterPreparedFunction(ctx, functionPlan)
  try {
  ctx.func.boxedResult = true
  if (cb.schemaVars) ctx.schema.vars = makeMapOverlay(prevSchemaVars, new Map(cb.schemaVars))

  // The one-shot prepared frame carries the already-built Set views, so
  // emission allocates no duplicate classification state.
  const parentBoxedCaptures = ctx.func.closureAux.get('parentBoxedCaptures')
  const boxedCaptureNames = ctx.func.closureAux.get('boxedCaptureNames')
  const boxedValueCaptureNames = ctx.func.closureAux.get('boxedValueCaptureNames')
  const boxedParamNames = ctx.func.closureAux.get('boxedParamNames')
  const W = ctx.closure.width ?? MAX_CLOSURE_ARITY
  const fn = ['func', `$${cb.name}`]
  fn.push(['param', '$__env', 'f64'])
  fn.push(['param', '$__argc', 'i32'])
  for (let i = 0; i < W; i++) fn.push(['param', `$__a${i}`, 'f64'])
  if (ctx.closure.receiver) fn.push(['param', '$__this', 'f64'])
  fn.push(['result', 'f64'])

  // The classification is plan-time; this emission-only half materializes the
  // already-decided null-initialized local cells before the body reads them.
  const block = isBlockBody(cb.body)
  const preboxedLocalInits = placePreboxedLocalInits(emitPreboxedLocalInits(name =>
    boxedCaptureNames.has(name) || boxedValueCaptureNames.has(name) || boxedParamNames.has(name)), block ? cb.body : null)

  // Rest name (if present) is last in cb.params — handled separately below.
  const fixedParamN = cb.params.length - (cb.rest ? 1 : 0)
  // Rest param: the helper locals precede the body, whose slot-view reads
  // name them. A rest that never escapes (analysis: `restView`) is a view of
  // the argument slots (rest-view.js); any other packs them into an array.
  let restOff, restLen, restIdx, view = null
  if (cb.rest) {
    restLen = `${T}restLen${freshId(ctx)}`
    ctx.func.locals.set(restLen, 'i32')
    const aliases = ctx.func.closureAux.get('restView')
    if (aliases) {
      view = { fixedN: fixedParamN, slots: W - fixedParamN, len: restLen, spill: `${T}restSpill${freshId(ctx)}`, spillUsed: false }
      ctx.func.restView = new Map([[cb.rest, view], ...[...aliases].map(a => [a, view])])
    } else {
      restOff = `${T}restOff${freshId(ctx)}`
      restIdx = `${T}restIdx${freshId(ctx)}`
      ctx.func.locals.set(restOff, 'i32')
      ctx.func.locals.set(restIdx, 'i32')
      inc('__alloc_hdr', '__mkptr')
    }
  }

  ctx.func.repsFrozen = true
  if (DBG_INVARIANTS) assertCtxInvariants(ctx, 'pre-emit')
  const bodyIR = block
    ? emitBlockBody(cb.body)
    // The closure ABI result is a boxed-value position; preserve a false atom
    // in a BOOL∪NUMBER expression body before it collapses to raw 0.
    : [hasAmbiguousBoolMerge(cb.body)
      ? emitIdentitySafe(cb.body)
      : carrierF64(cb.body,
        applyBigintRepresentationAction(emit(cb.body), cb.body, representationReturnAction(ctx, cb.body)))]
  if (block) dropUnreadFieldCaches(bodyIR)
  // (a string local's decoding, where the body declares it: abi/string.js)
  fillStringDecls(ctx)

  // Pre-allocate cache locals for env unpacking
  const envBase = cb.captures.length > 0 ? `${T}envBase${freshId(ctx)}` : null
  if (envBase) ctx.func.locals.set(envBase, 'i32')
  // A view has no storage: neither the rest nor its aliases is a local.
  if (view) {
    for (const name of ctx.func.restView.keys()) ctx.func.locals.delete(name)
    if (view.spillUsed) ctx.func.locals.set(view.spill, 'i32')
  }

  // Insert locals (captures + params + declared)
  // Build default-param initializer IR before local declarations are emitted:
  // default expressions can allocate temporaries (for example `param = []`).
  const defaultParamInits = []
  if (cb.defaults) {
    for (const [pname, defVal] of Object.entries(cb.defaults)) {
      // A parameter the callers give a number beside a Boolean default takes its atom.
      // A BigInt default lands in the parameter's planned BigInt carrier.
      const value = asF64(bindingStore(pname, defVal))
      if (boxedParamNames.has(pname)) {
        defaultParamInits.push(['if', isUndef(['f64.load', boxedAddr(pname)]),
          ['then', ['f64.store', boxedAddr(pname), value]]])
      } else {
        defaultParamInits.push(['if', isUndef(['local.get', `$${pname}`]),
          ['then', ['local.set', `$${pname}`, value]]])
      }
    }
  }

  for (const [l, t] of ctx.func.locals) fn.push(['local', dollar(l), t])

  // Load captures from env: boxed → i32.load (raw cell pointer), immutable → f64.load value.
  // env is the CLOSURE pointer (PTR.CLOSURE) — never an ARRAY, no forwarding chain.
  // Inline the offset extraction (low 32 bits) instead of calling __ptr_offset per invocation.
  if (envBase) {
    fn.push(['local.set', `$${envBase}`,
      ['i32.wrap_i64', ['i64.reinterpret_f64', ['local.get', '$__env']]]])
    for (let i = 0; i < cb.captures.length; i++) {
      const name = cb.captures[i]
      const addr = ['i32.add', ['local.get', `$${envBase}`], ['i32.const', i * 8]]
      if (parentBoxedCaptures.has(name)) {
        fn.push(['local.set', `$${name}`, ['i32.load', addr]])
      } else if (boxedValueCaptureNames.has(name)) {
        fn.push(
          ['local.set', `$${ctx.func.boxed.get(name)}`, ['call', '$__alloc', ['i32.const', 8]]],
          ['f64.store', boxedAddr(name), ['f64.load', addr]])
      } else {
        fn.push(['local.set', `$${name}`, ['f64.load', addr]])
      }
    }
  }

  if (cb.self != null) fn.push(['local.set', `$${cb.self}`, ['local.get', '$__env']])

  // Unpack fixed params directly from inline slots (caller padded missing with UNDEF_NAN).
  for (let i = 0; i < fixedParamN && i < W; i++) {
    const pname = cb.params[i]
    if (boxedParamNames.has(pname)) {
      fn.push(
        ['local.set', `$${ctx.func.boxed.get(pname)}`, ['call', '$__alloc', ['i32.const', 8]]],
        ['f64.store', boxedAddr(pname), ['local.get', `$__a${i}`]])
    } else {
      fn.push(['local.set', `$${pname}`, ['local.get', `$__a${i}`]])
    }
  }

  // Rest param: len = max(argc - fixedParams, 0). A view reads the argument
  // slots in place; past the inline slots it reads the spread site's spill
  // array, whose offset is taken here, before any call the body makes
  // republishes it. Otherwise pack args a[fixedParams..argc-1] into a fresh
  // array: the first `restSlots = width - fixedParams` from the inline slots,
  // any overflow (argc > width, only reachable via a spread call) straight
  // from the spill array. This gives unbounded variadic arity.
  if (cb.rest) {
    const fixedN = fixedParamN
    const restSlots = W - fixedN
    declGlobal('__closure_spill', 'i32')
    fn.push(['local.set', `$${restLen}`,
      ['select',
        ['i32.sub', ['local.get', '$__argc'], ['i32.const', fixedN]],
        ['i32.const', 0],
        ['i32.gt_s', ['local.get', '$__argc'], ['i32.const', fixedN]]]])
    if (view) {
      if (view.spillUsed) fn.push(['local.set', `$${view.spill}`, ['global.get', '$__closure_spill']])
    } else {
      fn.push(['local.set', `$${restOff}`,
        ['call', '$__alloc_hdr',
          ['local.get', `$${restLen}`], ['local.get', `$${restLen}`]]])
      for (let i = 0; i < restSlots; i++) {
        fn.push(['if', ['i32.gt_s', ['local.get', `$${restLen}`], ['i32.const', i]],
          ['then', ['f64.store',
            ['i32.add', ['local.get', `$${restOff}`], ['i32.const', i * 8]],
            ['local.get', `$__a${fixedN + i}`]]]])
      }
      // Overflow beyond the inline slots: copy args[width..argc-1] from the spill array
      // (set by the spread-call site). rest[i] = spill[(fixedN+i)*8] for i in [restSlots, restLen).
      const rid = freshId(ctx)
      fn.push(['if', ['i32.gt_s', ['local.get', `$${restLen}`], ['i32.const', restSlots]],
        ['then',
          ['local.set', `$${restIdx}`, ['i32.const', restSlots]],
          ['block', `$restEnd${rid}`,
            ['loop', `$restLoop${rid}`,
              ['br_if', `$restEnd${rid}`, ['i32.ge_s', ['local.get', `$${restIdx}`], ['local.get', `$${restLen}`]]],
              ['f64.store',
                ['i32.add', ['local.get', `$${restOff}`], ['i32.mul', ['local.get', `$${restIdx}`], ['i32.const', 8]]],
                ['f64.load', ['i32.add', ['global.get', '$__closure_spill'],
                  ['i32.mul', ['i32.add', ['local.get', `$${restIdx}`], ['i32.const', fixedN]], ['i32.const', 8]]]]],
              ['local.set', `$${restIdx}`, ['i32.add', ['local.get', `$${restIdx}`], ['i32.const', 1]]],
              ['br', `$restLoop${rid}`]]]]])
      const restValue = ['call', '$__mkptr', ['i32.const', PTR.ARRAY], ['i32.const', 0], ['local.get', `$${restOff}`]]
      if (boxedParamNames.has(cb.rest)) {
        fn.push(
          ['local.set', `$${ctx.func.boxed.get(cb.rest)}`, ['call', '$__alloc', ['i32.const', 8]]],
          ['f64.store', boxedAddr(cb.rest), restValue])
      } else {
        fn.push(['local.set', `$${cb.rest}`, restValue])
      }
    }
  }

  // Default params for closures (check sentinel after unpack)
  // Only `undefined` triggers default per spec — `null`/`0`/`false` pass through.
  fn.push(...defaultParamInits)
  fn.push(...preboxedLocalInits)
  fn.push(...bodyIR)
  // I: Skip trailing fallback when last statement is return
  // Implicit fall-through return is `undefined` per JS spec, not 0.
  if (block && !(bodyIR.at(-1)?.[0] === 'return' || bodyIR.at(-1)?.[0] === 'return_call')) fn.push(undefExpr())
  if (ctx.func.boundsMotion) fn.hasBoundsOwners = true
  publishLoopRewinds(ctx, cb.name)
  return fn
  } finally {
    ctx.schema.vars = prevSchemaVars
    // typedElem/typedLen are members of previousFrame, so restoring the one
    // record restores the complete function-local authority.
    restoreActiveFunction(ctx, previousFrame)
  }
}
