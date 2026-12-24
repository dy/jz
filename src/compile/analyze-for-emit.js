import { ctx } from '../ctx.js'
import { T, isBlockBody, isReassigned, collectAssignedNames, walkAst, MUTATE_OPS, callArgs } from '../ast.js'
import { plainMember } from '../member-uses.js'
import { constIntExpr } from '../static.js'
import { typedElemCtor } from '../type.js'
import { typedCtorName } from '../typed-provenance.js'
import { boundedSteps } from '../type/bounded-counters.js'
import { typedElemAux } from '../../layout.js'
import { VAL, updateRep } from '../reps.js'
import { valTypeOf, boolTagged } from '../kind.js'
import { paramValTrustworthy } from '../param-reps.js'
import { I32_MIN, I32_MAX } from '../ir.js'
import { restoreActiveFunction } from './active-function.js'
import { enterFunc, declareDefaults, seedSummaryParam, seedSummaryLocals } from './func-entry.js'
import { isExported } from './func-exports.js'
import { paramAllUsesNumeric, paramNeverString } from './param-numeric.js'
import { makeMapOverlay, mapOrOverlaySize } from './map-overlay.js'
import {
  analyzeBody, unboxablePtrs, inheritPtrAliases,
  boxedCaptures, reanalyzeBody,
} from './analyze.js'
import { inferLocals } from './infer.js'
import { uint32Cells } from './analyze-scans.js'
import { closureMutatedVars } from './loop-model.js'
import { BIGINT_REP_BOXED, BIGINT_REP_RAW, mintRepresentationPlan, representationParamRep, representationProgramHasBigint } from './representation-plan.js'
import { mintTypedStoragePlan } from './typed-storage-plan.js'
import { narrowBoundedSquare } from './loop-square.js'
import { unrollScalarChains, selectArmUpdatesIn, carryKeys } from './loop-recurrence.js'
import { cseLoads, hoistLoopFields, UNTYPED, ARRAY, TYPED_ANY } from './cse-load.js'
import { guardSentinels } from './sentinel-guard.js'
import { splitTwins } from './twin-locals.js'
import { carryElements } from './carry-elements.js'
import { holdLoopCells } from './loop-cells.js'
import { withBodyTypedFacts } from './flow-state.js'
import { typedIdxProven, receiverMayBeAbsent } from '../type/loop-versioning.js'
import { invalidateIntervalProof, bindingFlows, flowNumbers, WORD_VALUE, WHOLE_VALUE } from '../type/interval-proof.js'
import { arraySliceViews } from './array-view.js'
import { invalidateLocalsCache } from './analyze/body-facts.js'
import { runsImplicitly } from '../evaluation-effects.js'
import { frameNode } from '../function.js'
import { viewsOn } from '../../module/schema.js'
import { K, NUMBER, bitOf, tagsOf, tagOf, core, hasTag, TAGS } from '../summary/kind.js'

// A write of a parameter split into a binding of its own (prepare/split-bindings.js
// `paramWrites`) is the parameter's as the source wrote it, one variable: where one
// may be a string (`key = 'label'`, read or dead), the parameter is a variable a
// string reaches, as it is where nothing split it, and the export boundary keeps the
// host's value there.
const writtenString = (func, name, summary) => (func.paramWrites?.get(name) ?? []).some(v => {
  const k = summary?.kindOfExpr(v)
  return k == null || tagOf(core(k)) === K.ANY || hasTag(k, K.STRING)
})
// What the program's own calls pass a parameter (the summary's join of their
// arguments, the host's seed aside) is Numbers alone: no other kind, no nullish,
// no missing argument; nothing at all where only the host calls.
const internalNumbers = (summary, name) => {
  const k = summary?.internalParamKindOf?.(name)
  return k == null || (k & TAGS & ~bitOf(K.NUMBER)) === 0
}

// Monotonic across all functions so a CSE temp never collides (even after later
// inlining). Per-compile (ctx.transform.cseId, reset in ctx.reset — the
// freshLoopId pattern): a module-level counter made warm-process WAT text
// history-dependent (`cse0/1` then `cse2/3` for the same program).
const freshCseName = () => `${T}cse${ctx.transform.cseId++}`
// Kinds an element store reaches no object field through: elements, or nothing (a primitive, a nullish receiver).
const ELEMENT_ONLY = [K.TYPED, K.ARRAY, K.STRING, K.NUMBER, K.BOOL, K.BIGINT, K.NULLISH, K.ABSENT].reduce((m, t) => m | bitOf(t), 0)
// Kinds whose storage never holds typed elements: a store into one leaves cached typed loads intact.
const UNTYPED_KINDS = new Set([VAL.ARRAY, VAL.OBJECT, VAL.HASH, VAL.STRING, VAL.SET, VAL.MAP])
const isArr = (n) => Array.isArray(n)
const sigParamNames = (func) => func.sig.params.map(p => p.name)
// A typed array's constructor whose elements read as Numbers.
const numberElems = (ctor) => {
  const name = typedCtorName(ctor)
  return !!name && name.endsWith('Array') && name !== 'ArrayBuffer' && !name.startsWith('Big')
}
/** Whether a name of `func` holds a typed array of Numbers wherever the body
 *  reads it, by facts settled before analysis: a parameter every call passes
 *  one, a local made as one or a module binding of one, which the body never
 *  rebinds. */
const numberArrays = (func, paramReps) => {
  const body = frameNode(func), reps = paramReps.get(func.name), params = sigParamNames(func), local = new Map()
  walkAst(body, { enter: n => {
    if (n[0] !== 'let' && n[0] !== 'const') return
    for (let k = 1; k < n.length; k++) {
      const d = n[k]
      if (isArr(d) && d[0] === '=' && typeof d[1] === 'string') local.set(d[1], local.has(d[1]) ? null : typedElemCtor(d[2]))
    }
  } })
  return name => {
    const k = params.indexOf(name)
    const ctor = k >= 0 ? reps?.get(k)?.typedCtor : local.has(name) ? local.get(name) : ctx.scope.globalTypedElem?.get(name)
    return numberElems(ctor) && !isReassigned(body, name)
  }
}
// `value` is the only value ever written to `name` (its declaration aside).
const soleWrite = (body, name, value) => {
  let writes = 0, own = true
  walkAst(body, { enter: (n, parent) => {
    if (!MUTATE_OPS.has(n[0]) || n[1] !== name || parent?.[0] === 'let' || parent?.[0] === 'const') return
    writes++
    own &&= n[0] === '=' && n[2] === value
  } })
  return writes === 1 && own
}

export function analyzeFuncForEmit(func, programFacts) {
  const { paramReps } = programFacts
  if (func.raw) return null

  const _o = ctx.transform.optimize
  if (_o && isBlockBody(func.body)) {
    // Existing closure writes survive these rewrites; generated locals are private.
    // Share the census, then let ordinary type analysis handle the new arithmetic.
    const cm = closureMutatedVars(frameNode(func))
    if (_o.loopSquare !== false) func.body = narrowBoundedSquare(func.body, cm)
    if (_o.carryKeys === true) func.body = carryKeys(func.body, cm, numberArrays(func, paramReps), new Set(sigParamNames(func)))
    if (_o.unrollScalarChain === true) func.body = unrollScalarChains(func.body, cm, ctx.summary?.at(func.sig))
    if (_o.selectArmUpdates === true) func.body = selectArmUpdatesIn(func.body, cm)
  }

  const { name, body, sig } = func
  const previousFrame = enterFunc(sig, body, { exported: isExported(func), loc: func.loc })
  try {

  const block = isBlockBody(body)
  // MapOverlay (see emitClosureBody's own doc for the same fix applied to a
  // sibling site) avoids an O(programSize) full clone of `new Map(ctx.scope.
  // globalTypedElem)`/`new Map(ctx.scope.globalTypedLen)` paid PER FUNCTION
  // (analyzeFuncForEmit runs once per function in ctx.func.list — thousands
  // for a bundled multi-module program). `globalTypedElem`/`globalTypedLen`
  // must be frozen module-scope tables by this point (last written during
  // infer.js/plan/scope.js's own passes and the pendingTypedLens sweep, all
  // upstream of plan(), with no write site downstream of here) so overlaying
  // a live reference as `base` is safe: it can never go stale mid-loop. `own`
  // starts empty; the param-typedCtor seeding just below writes into it via
  // `.set` exactly like the pre-overlay code did.
  ctx.func.typedElem = ctx.scope.globalTypedElem ? makeMapOverlay(ctx.scope.globalTypedElem) : null
  // typedLen mirrors typedElem's per-function lifecycle EXACTLY — a stale entry from a
  // sibling function's same-named local would prove a wrong bound (names are per-function).
  ctx.func.typedLen = ctx.scope.globalTypedLen ? makeMapOverlay(ctx.scope.globalTypedLen) : null

  const _reps = paramReps.get(name)
  if (_reps) {
    for (const [k, r] of _reps) {
      if (k >= sig.params.length) continue
      const pname = sig.params[k].name
      // Incoming constructor and payload facts cannot describe a reassigned parameter.
      const reassigned = isReassigned(frameNode(func), pname)
      if (r.typedCtor && !reassigned) {
        if (!ctx.func.typedElem) ctx.func.typedElem = new Map()
        if (!ctx.func.typedElem.has(pname)) ctx.func.typedElem.set(pname, r.typedCtor)
        updateRep(pname, { val: VAL.TYPED })
        // Unanimous static length from the call sites (validateTypedLenParams:
        // module-local callee, never-written param, settled ctor) — the body's
        // reads gain the static-length proof family, `.length` folds literal.
        if (r.typedLen != null) {
          if (!ctx.func.typedLen) ctx.func.typedLen = new Map()
          if (!ctx.func.typedLen.has(pname)) ctx.func.typedLen.set(pname, r.typedLen)
        }
      }
      // lenBoundOf (ledger-performance.md §6.1): a caller-proven relation —
      // this param's value never exceeds a SIBLING param's runtime
      // `.length` — independent of typedCtor (the receiver here is
      // whatever the sibling param denotes, e.g. a string; not necessarily
      // typed). validateLenBoundOfParams already required the receiver
      // param to survive its own reassignment check, so no `reassigned`
      // guard is needed here beyond the one already folded into that
      // validation.
      if (r.lenBoundOf != null) {
        const recvName = sig.params[r.lenBoundOf]?.name
        if (recvName != null) {
          if (!ctx.func.lenBoundOf) ctx.func.lenBoundOf = new Map()
          if (!ctx.func.lenBoundOf.has(pname)) ctx.func.lenBoundOf.set(pname, recvName)
        }
      }
      // paramValTrustworthy: `r.val` and `r.possibleKinds` are independent
      // lattices over the same call sites (param-reps.js's own header) — a
      // parameter fed by a mix of easily-proven and unresolved-argument call
      // sites (e.g. a compiler-internal helper whose receiver sometimes comes
      // from a plain literal, sometimes from an array-element read whose own
      // kind this fixpoint's `val` meet never got to observe) can settle
      // `val` to a single, UNCHALLENGED kind from the one site that WAS
      // provable, while `possibleKinds`' own wider census (closed coverage:
      // every site enumerated) proves the parameter is genuinely polymorphic.
      // Trusting `val` alone there hardcodes a receiver type tag
      // (emitTypeTag, src/ir.js) that's wrong for every other-kinded call —
      // fix/selfhost-hash-read's own root cause (a HASH-representation
      // parameter compiled with an unconditionally-hardcoded PTR.OBJECT tag).
      if (r.val && !reassigned && paramValTrustworthy(r) && !ctx.func.localReps?.get(pname)?.val) updateRep(pname, { val: r.val })
      // Incoming payload facts hold until the parameter is reassigned.
      if (r.presentVal && !reassigned && !ctx.func.localReps?.get(pname)?.presentVal) updateRep(pname, { presentVal: r.presentVal })
      // recvArrTyped: same reassignment hazard as r.val (an entry-time class proof
      // doesn't survive a body write) — module/array.js's unproven-receiver numeric-
      // key guard reads this to skip its runtime ptrTypeEq test (reps.js doc).
      if (r.recvArrTyped && !reassigned) updateRep(pname, { recvArrTyped: true })
      if (r.arrayElemSchema != null) updateRep(pname, { arrayElemSchema: r.arrayElemSchema })
      // Closed-union param facts ride the lattice as canonical 'a,b,…' keys.
      if (typeof r.arrayElemSchemaSet === 'string')
        updateRep(pname, { arrayElemSchemaSet: r.arrayElemSchemaSet.split(',').map(Number) })
      if (typeof r.schemaIdSet === 'string' && !reassigned)
        updateRep(pname, { schemaIdSet: r.schemaIdSet.split(',').map(Number), val: VAL.OBJECT })
      // Proven-possible maybe-miss arg (narrow's veto): the UNDEF box can
      // arrive, so this param's arithmetic coerces (undefined → NaN) and its
      // nullish compares stay live. Targeted — unknown-caller params keep the
      // cheaper nullable-only treatment below.
      // (nullable only: rep-level `missArg` had no reader and isn't a REP_FIELD —
      // the maybe-miss distinction lives in the param lattice, not the ValueRep.)
      if (r.missArg) updateRep(pname, { nullable: true })
      if (r.arrayElemValType != null) updateRep(pname, { arrayElemValType: r.arrayElemValType })
      if (r.arrayHoles) updateRep(pname, { arrayHoles: true })
      if (r.arrayElemRange != null) updateRep(pname, { arrayElemRange: r.arrayElemRange })
      if (r.arrayLen != null) updateRep(pname, { arrayLen: r.arrayLen })
      if (r.intConst != null) updateRep(pname, { intConst: r.intConst })
      if (r.range != null && !reassigned) updateRep(pname, { range: r.range })
      // Cross-function never-relocation proof (analyzeParamNeverGrown) — the
      // raw-base array read (module/array.js arrBase) keys off this rep.
      if (r.neverGrown) updateRep(pname, { neverGrown: true })
      // mayBeUndefined (Slice 2, .work/archive/todo.md §deletion-sweep
      // §3) — narrow.js's inter-procedural join already proved this param's
      // ENTRY value can be a census-shaped read at some live call site.
      // Unconditional (no `!reassigned` guard, unlike r.val/r.recvArrTyped
      // just above): this is a safe-direction, monotonic fact like `nullable`
      // (the caller-side nullability block right below seeds THAT one the
      // same unconditional way) — never an exact-kind claim a stale seed
      // could make wrong, only ever an extra soundness carve-out a stale seed
      // makes unnecessary. A body write the fixpoint couldn't see keeps the
      // flag one step more conservative than strictly needed; per the
      // design's own fail-closed direction that's the safe side to be wrong on.
      // `presence` mirrors mayBeUndefined's own stamp here — 'maybe-undef',
      // the only state this paramReps-sourced fact can prove (a param's
      // positive-presence proof, if any, is a body-local decl question the
      // caller-side join below has no view into).
      if (r.mayBeUndefined) updateRep(pname, { mayBeUndefined: true, presence: 'maybe-undef' })
    }
  }
  // The program summary: a parameter every call passes as one kind takes it,
  // where the call-site lattice above saw nothing (a class method's receiver,
  // called through the class dispatch; a callee the census never named).
  const summary = ctx.summary?.at(sig)
  const paramBounds = summary?.paramRangesOf(name)
  if (summary) for (let i = 0; i < sig.params.length; i++) {
    const p = sig.params[i]
    if (p.rest || func.defaults?.[p.name] || isReassigned(frameNode(func), p.name)) continue
    seedSummaryParam(p.name, summary)   // a parameter already typed by the call lattice still takes the summary's exact shape
    // The ABI proves integrality; a signed-word hull preserves its magnitude
    // even on tiers that skip the separate caller interval walk. Wider source
    // values may wrap at a word-only ABI and cannot keep their original hull.
    const bound = paramBounds?.[i]
    if (p.type === 'i32' && summary.valOf(p.name) === VAL.NUMBER && bound &&
        bound[0] >= I32_MIN && bound[1] <= I32_MAX)
      updateRep(p.name, { range: bound })
  }
  // Caller-side nullability: a NO-DEFAULT param observes the UNDEF pad whenever a
  // site omits its position (narrow's missing rule poisons r.val) or when callers
  // are unknown (exported / value-used — no fact at all). A later body write
  // (`nbar = 4` inside `if (nbar == null)`) sets val=NUMBER, which used to
  // constant-fold the very null-check guarding it — under-arity callers then read
  // the raw UNDEF box as NaN (window-function's taylor manual-default idiom).
  // `nullable` only suppresses the nullish-compare FOLD; arithmetic typing keeps.
  // `r.nullable` alongside a SETTLED val is narrow.js's BIGINT re-derivation:
  // a `c ? BigInt(x) : null` site proves the kind yet still passes null — the
  // callee's `x == null` sentinel must stay a live bit-compare.
  {
    const restIdx = func.rest ? sig.params.length - 1 : -1
    // A rest parameter is constructed by the call ABI as a fresh ARRAY on
    // every entry. This is intrinsic parameter provenance, not a caller guess;
    // publish it through the same ValueRep authority as every other carrier
    // fact. A body reassignment invalidates the entry fact in the usual way.
    if (restIdx >= 0) {
      const restName = sig.params[restIdx].name
      if (!isReassigned(body, restName)) updateRep(restName, { val: VAL.ARRAY })
    }
    for (let k = 0; k < sig.params.length; k++) {
      if (k === restIdx) continue                       // rest arrays are never undefined
      const pname = sig.params[k].name
      if (func.defaults?.[pname] != null) continue      // default fires on the UNDEF pad
      const r = _reps?.get(k)
      if (!r || r.val == null || r.nullable) updateRep(pname, { nullable: true })
    }
  }
  // Trust numeric export params. An exported f64 param used only in numeric
  // positions is marked VAL.NUMBER so its uses skip the `__to_num` coercion
  // entirely (not just hoist it). External callers reach jz through interop's
  // `mem.wrapVal`, which passes a JS number straight to f64 — so the coercion
  // only ever fired for a *string* arg to a numeric param (a type misuse). When
  // that lone coercion is the only `__to_num` consumer, dropping it lets the whole
  // ToNumber string-parse dep tree (`__to_str`→`__ftoa_shortest`/`__mkstr`/…)
  // treeshake away — a ~4× module shrink that, decisively, lets V8 tier the hot
  // fill loop up properly (the bloated module JITs the *identical* loop ~2× slower).
  // Block AND expression bodies: value-bound arrows (`export let f = (a,b) => a*b`) are
  // skipped by narrowValResults, so without trusting their params here they'd fall to the
  // i64 boundary carrier. The closure path runs the same proof at line ~1300.
  if (isExported(func)) {
    for (let i = 0; i < sig.params.length; i++) {
      const p = sig.params[i]
      if (p.type === 'f64' && p.ptrKind == null && !p.jsstring
          && !func.defaults?.[p.name] && !ctx.func.boxed?.has(p.name)
          && !ctx.func.localReps?.get(p.name)?.val
          // The settled boundary owns BigInt ingress. A body-use numeric
          // proof cannot replace that tagged lane with the host's ToNumber.
          && !(representationParamRep(ctx, func, i) & (BIGINT_REP_RAW | BIGINT_REP_BOXED))
          // Numeric either by PROOF (ToNumber-forcing uses, in this body or,
          // through the program summary's numeric demand, wherever the value
          // flows: a slot every read of which converts, a callee's parameter),
          // or by the export boundary contract (never used as a string →
          // wrapVal guarantees a number). The latter catches `acc + cre` float
          // kernels whose `+` would otherwise pull a per-iteration
          // string-concat fork (julia, floatbeats). A sum read as a string
          // somewhere it flows is a use as a string (the summary's demand).
          && !summary?.stringDemand(p.name)
          && !writtenString(func, p.name, summary)
          && (summary?.numericDemand(p.name) || paramAllUsesNumeric(frameNode(func), p.name) || paramNeverString(frameNode(func), p.name))
          // The boundary's ToNumber is the host's alone: a call from inside the
          // program passes its argument as it is, so every such argument must be a
          // Number already. Where one may be a string or an object, the parameter
          // stays as that join says, JavaScript's semantics there (`n + 1` with
          // n = '10' is '101'), and the host's value then crosses as it is.
          && internalNumbers(summary, p.name))
        // An f64 slot holds a genuine number (the JS API's ToNumber made
        // `undefined` NaN), and neither proof admits a nullish test, so the
        // UNDEF-pad nullability is moot: reads and loop bounds stay plain.
        updateRep(p.name, { val: VAL.NUMBER, nullable: false })
    }
  }
  // Cache repeated element reads when no intervening store reaches them:
  // distinct storage families, disjoint array cells, or unequal indices on
  // the same element grid. Before analyze so new temps get ordinary storage.
  // mapOrOverlaySize (not `.size` directly): ctx.func.typedElem is now a MapOverlay
  // when globalTypedElem exists (the clone-elimination fix above) — see its own doc.
  // The pass mutates the body in place; a shared load binds a new local, so a
  // body-facts entry cached before it (a plan-time walk) no longer lists the
  // body's locals: drop it (the seam doc above invalidateLocalsCache). A body
  // that may run an accessor an object holds keeps its loads: the accessor may
  // store the element (analyze/frame-effects.js runsAccessor; a closure has no
  // census of its own).
  const cseReads = []
  // A field of an object the summary shapes, under a name no accessor bears:
  // a plain slot load (cse-load.js fieldOf).
  const fieldRead = summary ? (n) => {
    const prop = n[2]
    if (prop === 'length' || ctx.summary?.memberMayBeOwn?.(prop)) return false
    const sids = summary.shapesOfExpr(n[1])
    // A name some class or literal gives an accessor is a field on the layouts that hold none.
    return !!sids?.length && plainMember(summary, sids, prop)
  } : null
  const typedLoads = mapOrOverlaySize(ctx.func.typedElem) > 0
  // A BigInt element read that may miss keeps its own load: the shared temp
  // is an i64, which has no room for the miss (a number's temp carries it).
  const bigintFree = (ctor) => ctor == null || /^(?:new\.)?Big/.test(ctor) ? null : ctor
  const loadStorage = (n, read) => {
    const ctor = typedLoads ? bigintFree(ctx.func.typedElem.get(n)) : null
    if (ctor) return ctor
    const vt = valTypeOf(n)
    if (vt === VAL.ARRAY || summary?.arrayCellOf(n) != null) {
      // Scalar i64/i32 temps cannot represent a missing BigInt/boolean.
      // Cache Number values and nested array pointers, whose temps retain misses.
      if (read && valTypeOf(read) !== VAL.NUMBER && summary?.arrayCellOf(read) == null) return null
      return ARRAY
    }
    return UNTYPED_KINDS.has(vt) ? UNTYPED : null
  }
  const loadsCached = _o && _o.loadCSE !== false && block && !(func.frame ? func.frame.runsAccessor : viewsOn())
  // A temp holding a field's pointer names the field it was read from: a push
  // that moves the array rebinds the field too (module/array.js `.push`).
  const fieldCaches = ctx.func.fieldCaches = new Map()
  const cacheName = read => {
    const name = freshCseName()
    summary?.alias(name, read, false)
    if (read[0] === '[]') cseReads.push([name, read])
    else {
      fieldCaches.set(name, read)
      // the temp holds the field's value: a field every store of which is integral is an integer here too
      if (typeof read[1] === 'string' && ctx.schema.slotIntCertainAt?.(read[1], read[2]) === true) updateRep(name, { intCertain: true })
    }
    return name
  }
  const readonlyCall = n => n[0] === '()' && typeof n[1] === 'string' && (ctx.funcs.map.get(n[1])?.frame?.writesOuter === false ||
    n[1].startsWith('math.') && callArgs(n).every(a => valTypeOf(a) === VAL.NUMBER))
  const userCode = n => runsImplicitly(summary, n)
  // An element store into an array, a typed array or a string (or a primitive
  // or nullish receiver) writes no field: by its val type or, where the emitter
  // has none (a method's result), by every kind the summary names.
  const fieldStore = recv => {
    const vt = valTypeOf(recv)
    if (vt === VAL.ARRAY || vt === VAL.TYPED || vt === VAL.STRING) return false
    const k = summary?.kindOfExpr(recv)
    return k == null || tagsOf(k) === 0 || (tagsOf(k) & ~ELEMENT_ONLY) !== 0
  }
  // Two parameters every call passes its own fresh typed array hold two buffers
  // while the body keeps them (plan/literals.js analyzeParamDistinctness).
  const distinct = func.distinctParams ? new Set([...func.distinctParams].filter(n => !isReassigned(frameNode(func), n))) : null
  const disjointArrays = (a, b) => {
    if (a !== b && distinct?.has(a) && distinct.has(b)) return true
    if (!summary) return false
    const ca = summary.arrayCellOf(a), cb = summary.arrayCellOf(b)
    return ca != null && cb != null && ca !== cb
  }
  // A loop's invariant field and element reads move before it first: a read
  // hoisted there is then one the straight-line cache below can share. Its
  // temp holds what the read yields: an array element the summary holds to
  // Numbers, a missing one too (the f64 temp keeps the miss), or to arrays.
  // An array's element read moves where it tests what it reads (a cell that
  // may be a hole or missing, an index the length may not hold): a dense
  // array's element inside its fixed length is a load alone, which a register
  // held through the loop would only cost (a mat4 product's 31 coefficients
  // read each pass ran 0.8× held). A typed array's elements stay where they
  // are, the emitter's to hoist with its bounds proofs; one of a constructor
  // not yet known stores into no array's storage.
  const hoistStorage = (n, read) => {
    const s = loadStorage(n)
    if (s == null && !read && valTypeOf(n) === VAL.TYPED) return TYPED_ANY
    if (s !== ARRAY || !read) return read ? null : s
    const k = summary?.kindOfExpr(read), at = typeof read[2] === 'number' ? read[2] : read[2]?.[1]
    const tests = k == null || hasTag(k, K.ABSENT) || hasTag(k, K.NULLISH) || summary?.arrayDenseOfExpr(n) !== true || !(summary?.keptLenOf(n) > at)
    return tests && (k != null && tagOf(core(k)) === K.NUMBER || summary?.arrayCellOf(read) != null) ? s : null
  }
  const hoistedFields = loadsCached && fieldRead
    ? hoistLoopFields(body, cacheName, fieldRead, n => summary.mayBeNullishExpr(n) === false, readonlyCall, userCode, fieldStore, summary.objectsDisjoint, hoistStorage, disjointArrays, n => valTypeOf(n) === VAL.NUMBER,
      n => summary.shapesOfExpr(n[1])?.length === 1) : 0
  if ((loadsCached && (typedLoads || fieldRead)
      && cseLoads(body, loadStorage, cacheName, n => valTypeOf(n) === VAL.NUMBER, readonlyCall, userCode, fieldRead, fieldStore,
        disjointArrays, summary?.objectsDisjoint) > 0) || hoistedFields > 0)
    invalidateLocalsCache(body)

  if (block) {
    seedLocalIntConsts(body)
  }
  // Reuse the signature-validated body cache unless new whole-program array
  // facts need to participate in local storage and reduction proofs.
  const arrayReps = programFacts.arrayReps?.get(func)
  if (arrayReps) for (const [name, rep] of arrayReps) updateRep(name, rep)
  // These whole-program facts were unavailable to the earlier body cache.
  let bodyFacts = block ? (arrayReps ? reanalyzeBody(body) : analyzeBody(body)) : null
  if (bodyFacts) ctx.func.locals = bodyFacts.locals
  // Sentinel guards (compile/sentinel-guard.js) read the settled lengths and
  // local types, version the sentinel-bounded reads, and hand the body back.
  if (block && _o && _o.sentinelGuards !== false && guardSentinels(body, bodyFacts)) {
    bodyFacts = reanalyzeBody(body)
    ctx.func.locals = bodyFacts.locals
  }
  // Loop cells (compile/loop-cells.js) hold the typed elements a loop reads and
  // writes at fixed indexes in locals, behind one test that its arrays are apart.
  if (block && _o && _o.loopCells !== false) {
    const held = holdLoopCells(body, bodyFacts, distinct, () => reanalyzeBody(body))
    if (held) { bodyFacts = held; ctx.func.locals = bodyFacts.locals }
  }
  // Twin locals (compile/twin-locals.js) version a counted loop in the source
  // when its checked twin would widen the fast copy's locals.
  if (block && _o && _o.versionTypedBounds !== false && _o.twinLocals !== false) {
    const split = splitTwins(body, bodyFacts, () => reanalyzeBody(body))
    if (split) { bodyFacts = split; ctx.func.locals = bodyFacts.locals }
  }
  // Carried elements (compile/carry-elements.js) keep an element a loop stores
  // for its next pass in a local across the back edge.
  if (block && _o && _o.carryElements !== false) {
    const carried = carryElements(body, bodyFacts, func.distinctParams, () => reanalyzeBody(body))
    if (carried) { bodyFacts = carried; ctx.func.locals = bodyFacts.locals }
  }
  // A cached load the body proves in bounds holds what the element does, as the
  // load itself would: its temp is present where the element is. A typed array's
  // always is; an array's where its cell holds no hole and no stored nullish (a
  // hole inside the length reads undefined as a read past it does). Only while
  // the temp's one write is that load; a versioned copy may write it from an
  // unproven twin.
  if (cseReads.length && bodyFacts) {
    const held = read => {
      const s = loadStorage(read[1], read)
      if (s !== ARRAY) return s != null && s !== UNTYPED
      const e = summary?.elemOfKind(summary.kindOfExpr(read[1]))
      return e != null && !hasTag(e, K.ABSENT) && !hasTag(e, K.NULLISH)
    }
    const present = withBodyTypedFacts(bodyFacts, () => cseReads.filter(([name, read]) =>
      soleWrite(body, name, read) && !receiverMayBeAbsent(read[1], read[2]) && typedIdxProven(read[1], read[2], read) && held(read)))
    for (const [name, read] of present) summary?.alias(name, read, true)
    invalidateIntervalProof(body)
  }
  if (bodyFacts?.valTypes) {
    for (const [name, vt] of bodyFacts.valTypes) updateRep(name, { val: vt })
  }
  // Never-relocated array bindings — the `[]` reader skips the forwarding follow.
  if (bodyFacts?.neverGrown) for (const name of bodyFacts.neverGrown) updateRep(name, { neverGrown: true })
  // Own-name-current bindings — grown only through their own name, every grow
  // written back: the reader and the push site skip the follow as well.
  if (bodyFacts?.ownCurrent) for (const name of bodyFacts.ownCurrent) updateRep(name, { ownCurrent: true })
  // Proven uint32 accumulator locals — readVar tags reads `.unsigned` so the
  // f64 round-trip widens with convert_i32_u (not _s).
  if (bodyFacts?.unsignedLocals) for (const n of bodyFacts.unsignedLocals) updateRep(n, { unsigned: true })
  // SRoA flat-object bindings — `let o = {...}` dissolved into `o#i` field
  // locals. Consumed by the codegen flat hooks (emitDecl, `.`/`[]` read+write).
  ctx.func.flatObjects = bodyFacts ? bodyFacts.flatObjects : null
  // No-copy slice views — `let t = s.slice(...)` bindings proven non-escaping.
  // Consumed by emitDecl to lower the initializer to a SLICE_BIT view.
  ctx.func.sliceViews = bodyFacts ? bodyFacts.sliceViews : null
  // Array slice views (compile/array-view.js): a slice read only as a spread
  // source keeps its array and a range. Consumed by the definition, spread
  // and read emitters.
  ctx.func.arrayViews = block && _o && _o.arrayViews !== false ? arraySliceViews(body) : null
  // Resolve write constraints and physical local storage from the settled kinds.
  const candidates = sig.params
    .filter(p => !ctx.func.localReps?.get(p.name)?.val)
    .map(p => p.name)
  inferLocals(body, candidates)
  // analyzeBody's locals slice (line above bodyFacts) ran BEFORE inferLocals
  // bound elem-alias schema ids (`const p = ps[i]` → p.schemaId via
  // analyzeValTypes). With strict-int32 slots in the program, re-derive the
  // widths so exprType's slotI32CertainAt consult resolves through p — then
  // `const x = hitX ? p.x : nx` declares i32 and the raw i32 slot load lands
  // without an f64 round-trip. Gated: programs without strict slots skip the
  // extra walk.
  if (block && ctx.schema.slotI32Certain?.size) {
    ctx.func.locals = reanalyzeBody(body).locals
  }
  declareDefaults(func)
  // A closure a parameter default makes captures too, and one an expression
  // body makes writes a parameter through its cell as one a block makes does.
  boxedCaptures(frameNode(func))
  if (block) {
    // Lower provably-monomorphic pointer locals to i32 offset storage.
    // VAL.TYPED unbox requires a known element ctor (aux byte) — without it,
    // the use site can't pick the right i32.store{8,16}/i32.store width and
    // the rebox path can't reconstruct the NaN-box. Heterogeneous decls (two
    // `let arr = ...` with different ctors, or a multi-ctor ternary) leave
    // typedElem unset; skip unbox so reads/writes go through `__typed_set_idx`.
    const unbox = unboxablePtrs(body, ctx.func.locals, ctx.func.boxed)
    if (unbox.size > 0) {
      for (const [n, kind] of unbox) {
        const fields = { ptrKind: kind }
        if (kind === VAL.DATE) fields.ptrAux = ctx.schema.ensureDateSid()
        // An object is boxed again by its layout, which its one initializer gives. A name whose
        // assignments disagreed answers none by name (module/schema.js idOf), and its first version
        // keeps the name once they are split (prepare/split-bindings.js). A union's cursor has no one
        // layout, and is never boxed; any other object without one stays boxed.
        if (kind === VAL.OBJECT && ctx.schema.idOf(n) == null && !ctx.schema.inlineUnionCursors?.get(ctx.func.current)?.has(n)) {
          const sid = ctx.func.localReps?.get(n)?.schemaId
          if (sid == null) continue
          fields.ptrAux = sid
        }
        if (kind === VAL.TYPED) {
          // The body's own ctor, else the program summary's (a typed field
          // read through a parameter): recorded so the emitter's raw loads see it.
          let ctor = ctx.func.typedElem?.get(n)
          if (ctor == null && (ctor = summary?.typedCtorOf(n))) (ctx.func.typedElem ||= new Map()).set(n, ctor)
          const aux = typedElemAux(ctor)
          if (aux == null) continue
          fields.ptrAux = aux
        }
        ctx.func.locals.set(n, 'i32')
        updateRep(n, fields)
      }
    }
  }
  // Pointer-ABI params (from narrowing loop above): params already have type='i32' and
  // ptrKind set. Register them in ctx.func.localReps so readVar tags local.gets correctly.
  // Boxed capture still works: the boxed-init path (below) uses a ptrKind-tagged local.get
  // so asF64 reboxes to NaN-form before f64.store to the cell.
  for (const p of sig.params) {
    if (p.ptrKind == null) continue
    const fields = { ptrKind: p.ptrKind }
    if (p.ptrAux != null) fields.ptrAux = p.ptrAux
    updateRep(p.name, fields)
  }
  for (const p of sig.params) {
    if (p.jsstring) updateRep(p.name, { carrier: 'jsstring', val: VAL.STRING })
  }

  // P1 predictor (slice 4): plan-time ptrKind inheritance for alias-init decls
  // (the reassigned ping-pong class unboxablePtrs rejects). Emit asserts
  // agreement under JZ_DEBUG_INVARIANTS.
  if (block) inheritPtrAliases(body, ctx.func.locals, ctx.func.boxed)

  // Closure-capture narrowing: a boxed var whose every write (owner body AND
  // nested arrows) is a word keeps its CELL in i32, so readVar/writeVar skip
  // the f64↔i32 round-trip (cellNumbers). Params are excluded: their cell is
  // seeded from the raw f64 param value, which would desync an i32-read cell.
  let cellTypes = null
  if (ctx.func.boxed.size) {
    const boxedNames = new Set(ctx.func.boxed.keys())
    const held = cellNumbers(body, boxedNames, sig.params)
    // and one every definition of which is an unsigned word holds the word, read unsigned
    const words = uint32Cells(body, boxedNames)
    for (const name of boxedNames) {
      if (sig.params.some(p => p.name === name)) continue
      if (held.get(name) === WORD_VALUE) (cellTypes ??= new Set()).add(name)
      else if (words.has(name)) { (cellTypes ??= new Set()).add(name); updateRep(name, { unsigned: true }) }
    }
  }

  // Snapshot each param's JS-boundary carrier while reps are live — synthesizeBoundaryWrappers
  // runs after they're torn down. A dynamic f64 param crosses as i64 (the carrier JSC can't
  // canonicalize) iff it can hold a NaN-box, i.e. it isn't proven numeric. Numeric (NUMBER /
  // BOOL → 0/1) params keep f64; pointer-ABI (ptrKind, type i32) and jsstring params are
  // classified directly in the wrapper, so leave their flag false here. A parameter the
  // summary reads as a number is one too: its arithmetic is emitted raw, so the host's
  // ToNumber must reach it (a closure-captured parameter has no local rep to say so).
  if (isExported(func)) for (const p of sig.params) {
    if (p.jsstring || p.ptrKind != null || p.type !== 'f64') { p.boundaryI64 = false; continue }
    const rv = ctx.func.localReps?.get(p.name)?.val
    p.boundaryI64 = rv !== VAL.NUMBER && rv !== VAL.BOOL && summary?.valOf(p.name) !== VAL.NUMBER
  }

  seedSummaryLocals(summary)
  // TypedStoragePlan snapshots the settled receiver/result/storage ctor facts.
  // Every typed emitter consumes this frozen plan rather than re-reading the
  // mutable inference maps with its own priority chain.
  mintTypedStoragePlan(ctx, func, sig, body, ctx.func.localReps)
  // RepresentationPlan v2 Slice 1: freeze semantic kinds, current carriers,
  // normalized targets, and edge actions after every local fact settles.
  if (representationProgramHasBigint(ctx))
    mintRepresentationPlan(ctx, func, sig, body, ctx.func.localReps, {
      exported: isExported(func),
      valResult: func.valResult,
      valResultMayBeUndefined: func.valResultMayBeUndefined,
    })

  // Linear ownership transfer: every collection below was created for this
  // function and has no remaining analysis writer. FunctionPlan keeps these
  // exact values opaque until its sole emission consumer installs them.
  const facts = {
    block,
    locals: ctx.func.locals,
    boxed: ctx.func.boxed,
    cellTypes,
    flatObjects: ctx.func.flatObjects,
    fieldCaches: ctx.func.fieldCaches,
    sliceViews: ctx.func.sliceViews,
    arrayViews: ctx.func.arrayViews,
    distinctParams: func.distinctParams || null,
    leanHashLocals: ctx.func.leanHashLocals,
    i32HashLocals: ctx.func.i32HashLocals,
    leanHashDomains: ctx.func.leanHashDomains,
    typedElem: ctx.func.typedElem,
    typedLen: ctx.func.typedLen,
    localReps: ctx.func.localReps,
  }
  return facts
  } finally {
    restoreActiveFunction(ctx, previousFrame)
  }
}

/** The numbers of a frame's cells (`names`: the bindings its closures write)
 *  as rungs: the meet of their writes in the frame and in every closure
 *  (type/interval-proof.js flowNumbers), walked in the active frame. A
 *  parameter starts from what it carries; a binding declared bare only where
 *  the summary holds it to numbers before any read; a scanner's position its
 *  closures advance under a test of a length steps no wider than it holds
 *  (type/bounded-counters.js). One integral wherever finite is intCertain in
 *  the frame, and in each closure that captures it (module/function.js). */
export function cellNumbers(body, names, params) {
  const { flows, unvalued, bare } = bindingFlows([{ body, current: true }], names)
  const view = ctx.summary?.at(body), start = new Map()
  for (const name of names) {
    if (unvalued.has(name) || bare.has(name) && view?.bindingKindOf(name) !== NUMBER) continue
    const p = params.find(q => q.name === name)
    const top = !p ? WORD_VALUE : p.ptrKind != null || core(view?.bindingKindOf(name) ?? K.NONE) !== NUMBER ? null
      : p.type === 'i32' ? WORD_VALUE : p.intLevel ? WHOLE_VALUE : null
    if (top) start.set(name, top)
  }
  const held = flowNumbers(flows, start, boundedSteps(body, names))
  for (const name of held.keys()) if (!boolTagged(name)) updateRep(name, { intCertain: true })
  return held
}

function seedLocalIntConsts(body) {
  // Seed immutable local integer facts with the shared numeric evaluator.
  // Binding eligibility and the i32 storage limit belong to this analysis.
  const decls = []
  let assigned = null   // the names the body writes, gathered once: the walk rewrites nothing
  walkAst(body, { enter: node => {
    const op = node[0]
    if (op === '=>') return false
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < node.length; i++) {
        const decl = node[i]
        if (Array.isArray(decl) && decl[0] === '=' && typeof decl[1] === 'string' && !(assigned ??= collectAssignedNames(body, new Set())).has(decl[1])) decls.push(decl)
      }
      return false
    }
  } })
  // A name declared more than once (a loop body copied per iteration keeps its
  // block-scoped names; each copy binds `const sb = s * 4` to its own value)
  // is one constant only when every declaration evaluates to the same value.
  const byName = new Map()
  for (const decl of decls) (byName.get(decl[1]) ?? byName.set(decl[1], []).get(decl[1])).push(decl)
  const seeded = new Set()
  let changed = true
  while (changed) {
    changed = false
    for (const [name, group] of byName) {
      if (seeded.has(name)) continue
      let value = null
      for (const decl of group) {
        const v = constIntExpr(decl[2])
        // (-0 is no word's: a remainder's sign, a reciprocal's, keeps it)
        if (v == null || !Number.isInteger(v) || Object.is(v, -0) || v < I32_MIN || v > I32_MAX || (value != null && v !== value)) { value = null; break }
        value = v
      }
      if (value != null) { updateRep(name, { intConst: value }); seeded.add(name); changed = true }
    }
  }
}
