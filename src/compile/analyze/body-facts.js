/**
 * Per-function body fact collection — analyzeBody, its cache seam, and the
 * post-walk wasm-type widening it drives. Split out of analyze.js along the
 * "body facts" seam (pipeline-minimality slice); see analyze.js's module
 * header for the full split rationale and `.work/archive/analyze-traversals.md` for
 * the traversal inventory.
 *
 * Captured cells also require every write to fit signed i32 exactly; integer arithmetic alone can
 * overflow or produce -0. Arithmetic reads preserve the original Number magnitude, including
 * through assignment and copy chains whose only final use is a word conversion. An unbounded
 * recurrence can cross 2^53 and round before that conversion; wrapping its storage early changes
 * the answer.
 *
 * `analyzeBody` caches observations, not an immutable semantic snapshot. Its signature fingerprint
 * covers only the current function signature. Every other dependency has an explicit invalidation
 * owner:
 *
 * | Dependency changed | Invalidation before the next dependent read | Owner |
 * |---|---|---|
 * | Function body or specialization AST | `setFuncBody` / `reanalyzeBody` | Source rewrite and specialization passes |
 * | Current parameter/result signature | Live fingerprint; explicit seams during solving | `body-facts.js`, `narrow/results.js`, `narrow/param-abi.js` |
 * | Function value/type/length overlays and caller facts | `reanalyzeBody`; `clearBodyFacts` for affected callers | `narrow/caller-ctx.js`, `narrow/results.js`, `narrow/param-abi.js` |
 * | Summary, global types/lengths, schema integer census | `clearBodyFacts` at publication/phase boundaries | `plan/index.js`, `compile/index.js` |
 * | Compile session | New fact store | `session.js` |
 *
 * Every rewriting seam, and every plan sweep that reports a change, also advances one program
 * revision. The summary is keyed by it and by the contents of the registries beside the program
 * (schemas, functions, globals, binding schemas), and is rebuilt only when the key moved
 * (`summarizeProgram`, `src/compile/index.js`). `JZ_DEBUG_INVARIANTS=1` checks each reuse against
 * the summary's full inputs, so a rewrite that bypasses the seams fails there. Signature checking
 * does not authorize stale overlay reads. New passes use these existing seams; they must not add
 * another cache or rely on ambient facts staying unchanged accidentally.
 *
 * @module compile/analyze/body-facts
 */
import { ctx, getFactStore } from '../../ctx.js'
import { ASSIGN_OPS, effectiveWriteValue, commaList, collectParamNames, walkAst, some, takeScratchSet, releaseScratchSet, nodeEqual, T } from '../../ast.js'
import { withValueOverlay, withTypedElemOverlay } from '../flow-state.js'
import { makeMapOverlay } from '../map-overlay.js'
import { VAL, meetRange, updateRep } from '../../reps.js'
import { intExprRange, staticPropertyKey, staticArrayElems, exprSchemaId, unsignedShiftFitsI32 } from '../../static.js'
import { exprType } from '../../type.js'
import { K, tagOf, paramOf, hasTag, valOf, core, UNKNOWN } from '../../summary/index.js'
import { definitelyAssigned } from '../../summary/definite.js'
import { ctorFromElemAux, typedElemAux } from '../../../layout.js'
import {
  findMutations, collectI32SafeIndexVars, collectF64StridedIndexVars, collectCellSums, inRangeI32, mayHoldWord, narrowUint32, narrowWordLocals,
  scanObjectArrayFacts, isFreshArrayCtor, stampLoopCounterRanges, stampCountdowns,
  scanBindingUses, hasSingleInitializer, isWritten, USE, BINDING_USE_DECLS, BINDING_USE_INIT, BINDING_USE_USES, BINDING_USE_KIND, BINDING_USE_STORE, BINDING_USE_OP, BINDING_USE_MISS,
  invalidateBindingUsesCache, resetMutationNamesCache,
} from '../analyze-scans.js'
import { makeTypedTracker, joinReassignedTypedLens } from './trackers.js'
import { typedStorageNameCtor } from '../../typed-context.js'
import { typedElementKey } from '../../typed-provenance.js'
import { isPresentNumber, boolTagged } from '../../kind.js'
import { scanIntervalIdx, functionLens, paramEntry, invalidateIntervalProof } from '../../type/interval-proof.js'
import { nrSpan, nrWord } from '../../summary/num-range.js'
import { collectNumberReads, resultName, ANY_NUMBER, WHOLE, INT32 } from '../number-reads.js'
import { idxKey, scanBoundedArrIdx } from '../../type/canonical-bounds.js'

// Stage 2 slice 3a: a plain Map, NOT a WeakMap. Lifecycle is explicit — one
// compile's bodies, replaced with the fact store at compile start — so weak
// semantics bought nothing, and in the self-compiled kernel the WeakMap's
// INVARIANT: this store must hold STRONG refs — a weak/arena-backed store
// rewound by a warm-instance `_clear` mid-lifecycle makes cache behavior
// timing-dependent. Strong refs are bounded by program size and dropped at
// the next reset.
// Session-owned (audit P1 stage 5) — getFactStore().bodyFacts, NOT a private
// module-level Map; see src/session.js's factStore DEPS table.

/**
 * Unified per-body analysis — see module header for slice overview.
 * Returns cached facts; DO NOT MUTATE the returned maps.
 *
 * Validity depends on the body, its signature, the program summary, global
 * type/length facts, function overlays and schema numeric facts. Signature
 * changes are checked on cache hits. Other changes invalidate at their owning
 * mutation/phase seam before a dependent read; the fingerprint is not a proof
 * that ambient facts are unchanged. See the freshness table in this file's header.
 * Use reanalyzeBody for a changed overlay, setFuncBody for AST replacement,
 * invalidateBodies for semantic input changes, and clearBodyFacts when
 * representation facts settle or the phase changes. Returned maps are
 * owned by this cache and must not be modified by consumers.
 */
// `+=`, `||=`, `**=` and the rest: each stores what `effectiveWriteValue` names.
const COMPOUND_OPS = new Set([...ASSIGN_OPS].filter(op => op !== '='))
const EMPTY_BODY_FACT_MAP = new Map()
const EMPTY_BODY_FACT_SET = new Set()
const EMPTY_OBJECT_ARRAY_FACTS = [EMPTY_BODY_FACT_MAP, EMPTY_BODY_FACT_SET, EMPTY_BODY_FACT_SET, EMPTY_BODY_FACT_SET]

export function analyzeBody(body, storage = true) {
  // Non-object bodies (`() => 0`, `() => x`, missing) have nothing to observe
  // for any slice and can't be WeakMap-keyed. Return empty maps without caching.
  if (body === null || typeof body !== 'object') return {
    locals: new Map(), valTypes: new Map(), arrElemSchemas: new Map(), arrElemSchemaSets: new Map(),
    arrElemValTypes: new Map(), arrayHoles: new Set(), arrElemTypedCtors: new Map(), typedElems: new Map(), typedLens: new Map(),
    escapes: new Map(), flatObjects: new Map(),
  }
  const bodyFacts = getFactStore().bodyFacts
  let hit = bodyFacts.get(body)
  if (hit) {
    // B1 live freshness gate (walk-count design §2.4/§5 item 3): a hit whose
    // __sig no longer matches this function's CURRENT signature was cached
    // under an earlier, not-yet-final signature/fact state (e.g.
    // narrow.js's refreshCallerLocals, a plan-time speculative-hypothesis
    // write that deliberately leaves its entry for the next reader to
    // distrust — see sigFingerprint's own doc). Drop it and fall through to
    // a real recompute instead of returning stale locals/valTypes. Skips
    // whenever either side is null — no reference to compare against is
    // "unknown", not "known unchanged" (same fail-open rule the former
    // DBG_INVARIANTS-only assertBodyFactsFresh used).
    if (hit.__sig == null || !ctx.func.current || hit.__sig === sigFingerprint(ctx.func.current)) {
      if (!storage || !hit.__storagePending) return hit
    } else { bodyFacts.delete(body); hit = null }
  }
  // The names declared in the body and the arrays whose initial contents it
  // described: two tables keyed by the body's names, dropped at exit.
  const elemOrigin = hit ? null : takeScratchSet()
  // Program queries also visit bodies without entering their emission frame.
  // Their chained range facts are scratch state, not facts about the caller.
  const frame = ctx.func, previous = frame.localReps, scoped = frame.body !== body
  if (scoped) frame.localReps = makeMapOverlay(previous)
  try { return hit ? refineStorageFacts(body, hit, bodyFacts) : computeBodyFacts(body, bodyFacts, elemOrigin, storage) }
  finally {
    if (scoped) frame.localReps = previous
    if (elemOrigin) releaseScratchSet(elemOrigin)
  }
}

/** Kind, shape, element, length and storage-identity queries: the walk's own
 * observations. `locals` holds the names, each without a type: storage, the reads
 * that hit and the bindings' numbers are a full query's, which settles them over the
 * same epoch's cached observations (refineStorageFacts). */
export const analyzeValueFacts = body => analyzeBody(body, false)

// The numbers of every local and parameter over its lifetime come from the
// interval proof: they decide a local's storage (widenLocalTypes), bound its
// reads (its range) and say which hold integers wherever finite (intCertain).
const bindingRequests = (locals) => {
  let requests
  for (const name of locals.keys()) (requests ||= new Map()).set(name, undefined)
  for (const p of ctx.func.current?.params || []) if (!locals.has(p.name)) (requests ||= new Map()).set(p.name, undefined)
  return requests
}
// A body's element counts: its own locals' as the walk tracked them, the function's for the rest.
const bodyLens = (locals, typedLens) => n => locals.has(n) ? typedLens?.get(n) ?? null : functionLens(n)
// The element reads other provers hold in bounds (the canonical scans, the guards).
const presentBy = (nodes, missBlind) => n => nodes.has(n) || missBlind.has(n) || getFactStore().guardProven.has(n)
const publishBindingHulls = (hulls, locals) => {
  if (hulls) for (const name of hulls.keys()) {
    const v = hulls.get(name)
    // (no Boolean: the proof values none, and one carried as its atom is no number at all)
    if (v?.whole && v.lo <= v.hi && !boolTagged(name)) updateRep(name, { intCertain: true })
    // (a range is an integer hull, never -0: a word's storage may read it; a parameter's are its callers')
    const range = v?.nz && locals.has(name) ? nrSpan(v) : null
    if (!range) continue
    // Independent whole-binding proofs meet. A fractional recurrence may
    // bound its word projection more tightly than the integer interpreter.
    meetRange(name, range)
  }
}

// A binding integral wherever its integer typed reads hit (`intOrMiss`): a miss
// leaves undefined, which arithmetic carries as NaN and a key's test finds, never
// a fraction. Where one such read is unproven, the walk again with every read
// taken as hitting: what is integral there and not over the first walk is. A
// key alone reads it (expr-type.js wholeOrMissKey: a name, a step of one, a sum,
// a difference or a product of such), so the walk asks of a key's names alone.
const keyNames = (k, out) => {
  if (typeof k === 'string') out.add(k)
  else if (Array.isArray(k) && (k[0] === 'postfix' || (k[0] === '++' || k[0] === '--') && k.length === 2)) keyNames(k[1], out)
  else if (Array.isArray(k) && (k[0] === '+' || k[0] === '-' || k[0] === '*') && k.length === 3) { keyNames(k[1], out); keyNames(k[2], out) }
}
function publishMissable(body, hulls, lens) {
  const names = new Set()
  walkAst(body, { enter: n => { if (n[0] === '=>') return false; if (n[0] === '[]' && n.length === 3) keyNames(n[2], names) } })
  let hits = null
  for (const name of names) if (hulls.has(name) && !hulls.get(name)?.whole) (hits ||= new Map()).set(name, undefined)
  if (!hits) return
  scanIntervalIdx(body, lens, { entry: paramEntry(), bindings: hits, present: () => true })
  for (const [name, v] of hits) if (v?.whole && v.lo <= v.hi && !boolTagged(name)) updateRep(name, { intOrMiss: true })
}

const untyped = (locals) => { const names = new Map(); for (const name of locals.keys()) names.set(name, undefined); return names }

function refineStorageFacts(body, facts, cache) {
  let result
  withValueOverlay(facts.valTypes, () => withTypedElemOverlay(facts.typedElems, () => {
    const { types, typedReads, ranges } = facts.__storagePending
    for (const [name, range] of ranges) updateRep(name, { range })
    // Copy only the storage map; kind/schema/length observations remain shared
    // and previously returned maps stay immutable. No declaration walk repeats.
    const locals = new Map(types)
    const [unsignedLocals, wordLocals, readPresent] = settleStorage(body, locals, typedReads, facts.valTypes, facts.typedLens)
    dissolveFlat(locals, facts.flatObjects)
    result = { ...facts, locals, unsignedLocals, wordLocals, readPresent, __storagePending: null }
  }))
  cache.set(body, result)
  return result
}

// Payload width alone cannot authorize integer storage: a missing read is
// undefined. Which typed reads hit, the numbers each binding holds and each
// local's storage, settled under the walk's kinds and constructors: the interval
// interpreter and the canonical-loop recognizer run once, over the whole body.
// Canonical proofs use node identity so an access outside the loop cannot borrow its bound.
function settleStorage(body, locals, typedReads, valTypes, typedLens) {
  const hulls = bindingRequests(locals), missBlind = missBlindReads(body, locals), lens = bodyLens(locals, typedLens)
  const readPresent = new Set()
  if (hulls || typedReads.length) {
    const keys = typedReads.length ? new Set() : null
    if (keys) scanBoundedArrIdx(body, null, null, readPresent, ctx.summary?.at(body))
    scanIntervalIdx(body, lens, { out: keys, entry: paramEntry(), bindings: hulls, present: presentBy(readPresent, missBlind) })
    for (const e of typedReads) if (keys.has(e) || keys.has(idxKey(e[1], e[2])) || getFactStore().guardProven.has(e)) readPresent.add(e)
  }
  // a counter bounded by a length the walk typed (`i < a.length` over a typed
  // local) has its hull once the declarations it reads have theirs; every
  // other local's numbers over its lifetime are the proof's (before widening:
  // an observed local needs its complete hull, not just its init)
  stampLoopCounterRanges(body)
  stampCountdowns(body)
  publishBindingHulls(hulls, locals)
  if (hulls && typedReads.some(r => !readPresent.has(r) && !missBlind.has(r))) publishMissable(body, hulls, lens)
  const [unsignedLocals, wordLocals] = finalizeLocals(body, locals, valTypes, readPresent, hulls, missBlind)
  return [unsignedLocals, wordLocals, readPresent]
}

// SRoA: a non-escaping object literal's binding dissolves into field locals.
// The dead `o` local is dropped: every `o` reference is rewritten by the
// codegen flat hooks, so a stray `local.get $o` becomes a loud wasm
// validation error instead of a silent miscompile.
function dissolveFlat(locals, flatObjects) {
  for (const [name, props] of flatObjects) {
    for (let i = 0; i < props.names.length; i++) locals.set(`${name}#${i}`, 'f64')
    locals.delete(name)
  }
}

function finalizeLocals(body, locals, valTypes, presentNodes, lifetimes, missBlind) {
  // The walk typed each write before the bindings had their hulls: a product or a remainder of
  // a name it could not bound yet was a float, and its binding with it. A binding every value
  // of which is a word over its lifetime (the proof's) starts as one again; the widening
  // below holds it to that only where each of its writes is a word under the hulls.
  if (lifetimes) for (const [name, type] of locals) if (type === 'f64' && nrWord(lifetimes.get(name))) locals.set(name, 'i32')
  const unsignedLocals = narrowUint32(body, locals, e => e[0] === '[]' &&
    typeof e[1] === 'string' && (typedElemAux(typedStorageNameCtor(ctx, e[1], locals)) & 7) === 5 && presentNodes.has(e))
  for (const nm of unsignedLocals) updateRep(nm, { unsigned: true })
  let reads = null
  const readNumbers = () => {
    if (reads === null) {
      const { numbers, missing, stored } = bodyNumberReads(body, locals, lifetimes)
      for (const name of stored) if (locals.has(name) && !numbers.has(name)) updateRep(name, { stored: true })
      for (const name of missing) numbers.add(name)
      reads = numbers
    }
    return reads
  }
  const wordLocals = ctx.transform.optimize?.wordLocals
    ? narrowWordLocals(body, locals, nm => valTypes.get(nm) === VAL.NUMBER, readNumbers) : EMPTY_BODY_FACT_SET
  widenLocalTypes(body, locals, valTypes, presentNodes, unsignedLocals, wordLocals, lifetimes, missBlind, readNumbers)
  // A narrowing above retypes a never-reassigned decl whose initializer
  // reads the narrowed name (`const np = 20 + t % 101` over `const t = s
  // >>> 0`): the first pass typed it f64 through t's provisional f64. Re-
  // derive such decls under the final local types, to a fixpoint (a
  // retyped decl may feed the next). Initializers processDecl types by
  // their own shape (`>>>`, a typed read) are left as they are.
  if (unsignedLocals.size) {
    let narrowed = new Set(unsignedLocals)
    while (narrowed.size) {
      const next = new Set()
      walkAst(body, { enter: n => {
        if (n[0] === '=>') return false
        if (n[0] !== 'const' && n[0] !== 'let') return
        for (let i = 1; i < n.length; i++) {
          const d = n[i]
          if (!Array.isArray(d) || d[0] !== '=' || typeof d[1] !== 'string' || !Array.isArray(d[2])) continue
          const [name, rhs] = [d[1], d[2]]
          if (locals.get(name) !== 'f64' || rhs[0] === '>>>' || rhs[0] === '[]' || unsignedLocals.has(name)) continue
          if (!some(rhs, x => x.some(c => typeof c === 'string' && narrowed.has(c)))) continue
          if (n[0] === 'let' && isWritten(body, name)) continue
          // a proven SIGNED hull only: a bare uint32 name flowing through (`c ? h : h2`)
          // keeps its magnitude in f64 storage
          const r = intExprRange(rhs)
          if (r && r[0] >= -0x80000000 && r[1] <= 0x7fffffff && exprType(rhs, locals) === 'i32') { locals.set(name, 'i32'); next.add(name) }
        }
      } })
      narrowed = next
    }
  }
  return [unsignedLocals, wordLocals]
}

function computeBodyFacts(body, bodyFacts, elemOrigin, storage) {
  const locals = new Map()
  // (a name of the module's own statements is a global, whose storage the plan gave it: no local of theirs)
  const hold = ctx.func.atModuleScope ? (name, type) => { if (name.includes(T) || !ctx.scope.globals.has(name)) locals.set(name, type) }
    : (name, type) => { locals.set(name, type) }
  // A bare `let x` assigned on every path before it is read (summary/definite.js)
  // never holds its declared undefined: its first assignment types it, as an
  // initializer would, and the later ones widen it. Any other bare binding may
  // be read undefined and is f64 storage.
  const definite = definitelyAssigned(body), pending = new Set()   // the definite bare names this walk has not typed yet
  const valTypes = new Map()
  const arrElemSchemas = new Map()
  let arrElemSchemaSets = null  // name → Set<sid> | null — closed heterogeneous union
  // The element kind (arrElemValTypes), holes (arrayHoles: an unwritten slot
  // of `Array(n)` reads undefined) and typed element constructor
  // (arrElemTypedCtors: `Array.from(nCh, () => new Float32Array(n))`, so
  // `arr[i][j]` inlines) of each array declared here are the program
  // summary's cell (src/summary): one cell per array, joining every store
  // through every alias, callback and callee. Read at the declaration, never
  // observed: a mutation this body cannot see (`unshift` in a helper, a
  // callback's index store) is in the cell already.
  const arrElemValTypes = new Map()
  let arrayHoles = null
  let arrElemTypedCtors = null
  const typedElems = new Map()
  let typedLens = null
  let escapes = null // name → bool: local holds allocation, true if it escapes

  const doSchemas = !!ctx.schema?.register
  // Per-walk local schema map for chained `arr.push(name)` resolution.
  let localSchemaMap = null
  const summary = ctx.summary?.at(body)

  // === Observation helpers ===
  //
  // These trust the AST: any `arr.push(...)` syntactically present has `arr` as
  // a body-relevant name (decl, param, or global) since closure boundaries are
  // skipped at walk time. Pure typo names produce harmless dead Map entries
  // that are never queried (consumers index by known local/param names).
  // Removing the legacy `ctx.func.locals.has(arr)` filter makes analyzeBody's
  // output context-pure — cache hits don't depend on transient ctx state.

  const observeArrSchema = (arr, sid) => {
    if (!doSchemas) return
    if (typeof arr !== 'string') return
    // Set lattice rides every singular observation: sid disagreement ACCUMULATES
    // (the tagged-union stream — 8 record variants pushed into one array) while
    // an unknown-schema source (sid == null) poisons both lattices. The closed
    // union is what discriminant refinement and union-agreeing slot reads
    // consume; the singular fact keeps its monomorphic consumers unchanged.
    if (arrElemSchemaSets?.get(arr) !== null) {
      arrElemSchemaSets ||= new Map()
      if (sid == null) arrElemSchemaSets.set(arr, null)
      else {
        let s = arrElemSchemaSets.get(arr)
        if (!s) arrElemSchemaSets.set(arr, s = new Set())
        s.add(sid)
      }
    }
    if (arrElemSchemas.get(arr) === null) return
    if (sid == null) { arrElemSchemas.set(arr, null); return }
    if (!arrElemSchemas.has(arr)) arrElemSchemas.set(arr, sid)
    else if (arrElemSchemas.get(arr) !== sid) arrElemSchemas.set(arr, null)
  }

  /** The summary's element facts of the array `name` declares: the kind when
   *  no producer is nullish (a null element has no numeric path), holes as
   *  presence, a typed element's constructor. Elements the cell knows are not
   *  objects poison the schema census below, whose push observation would
   *  otherwise stand after an `unshift('y')` it cannot see. */
  const readElemFacts = (name) => {
    if (!summary || tagOf(summary.kindOf(name)) !== K.ARRAY) return
    const e = summary.elemKindOf(name)
    if (e == null) return
    if (!hasTag(e, K.NULLISH)) {
      const ev = valOf(core(e))
      if (ev != null) {
        arrElemValTypes.set(name, ev)
        if (hasTag(e, K.ABSENT)) (arrayHoles ||= new Set()).add(name)
        if (ev === VAL.TYPED && paramOf(e) !== UNKNOWN) (arrElemTypedCtors ||= new Map()).set(name, ctorFromElemAux(paramOf(e)))
      }
    }
    if (tagOf(core(e)) !== K.OBJECT) { arrElemSchemas.set(name, null); (arrElemSchemaSets ||= new Map()).set(name, null) }
  }

  const trackVal = name => {
    const k = summary?.kindOf(name) ?? K.NONE
    const vt = valOf(k) ?? (!hasTag(k, K.NULLISH) && tagOf(core(k)) !== K.BIGINT ? valOf(core(k)) : null)
    if (vt) valTypes.set(name, vt)
    else valTypes.delete(name)
  }
  const trackTyped = makeTypedTracker(n => typedElems.get(n), (n, c) => typedElems.set(n, c), n => typedElems.delete(n),
    n => typedLens?.get(n),
    (n, l) => { (typedLens ||= new Map()).set(n, l) },
    n => typedLens?.delete(n), body)

  // The integer element reads, whose presence settleStorage proves.
  const typedReads = []

  // A name the loop versions declare alike (`const srcIdx = upIdx - k` in each
  // copy of the loop): one initializer in every declaration and no assignment,
  // so its hull is the initializer's wherever it is read.
  const declInits = new Map()
  const sameInitializers = (name) => {
    if (isWritten(body, name)) return false
    if (!declInits.size) walkAst(body, { enter: n => {
      if (n[0] === '=>') return false
      if (n[0] === 'let' || n[0] === 'const') for (let i = 1; i < n.length; i++) { const d = n[i]; if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') { let l = declInits.get(d[1]); if (!l) declInits.set(d[1], l = []); l.push(d[2]) } }
    } })
    const inits = declInits.get(name)
    if (!inits || inits.length < 2) return false
    return inits.every(i => nodeEqual(i, inits[0]))
  }
  // === Per-decl observation (called for each `let`/`const` `name = rhs`) ===
  const processDecl = (name, rhs) => {
    // wasm type (locals slice). A `>>> 0` result is an unsigned uint32 that doesn't fit a
    // *signed* i32, so a binding initialized from one must be f64 — else reads and arithmetic
    // see the value as negative for inputs ≥ 2³¹. But `x >>> k` with a constant shift k where
    // (k & 31) ≥ 1 lands in [0, 2³¹−1] (max 0xFFFFFFFF >>> 1 = 0x7FFFFFFF), which DOES fit a
    // signed i32 — keep it on the fast integer path (FFT index math: `nn >>> 1`, `n2 >>> 2`).
    // Only `>>> 0` (and variable shifts, which could be 0) need widening. (ToUint32 accumulators
    // init from a literal and narrowUint32 re-narrows them — so this only governs `let u = x >>> k`.)
    const shr = Array.isArray(rhs) && rhs[0] === '>>>'
    const shrFitsI32 = shr && unsignedShiftFitsI32(rhs[2])
    const wt = (shr && !shrFitsI32) ? 'f64' : exprType(rhs, locals)
    if (!locals.has(name)) hold(name, wt)
    else if (locals.get(name) === 'i32' && wt === 'f64') locals.set(name, 'f64')
    // Stamp the closed integer hull EARLY (mirrors analyzeValTypes's own later
    // declRange stamping below in this file, same predicate: a never-reassigned
    // decl whose init the range evaluator can bound). This copy exists because
    // of a real ordering gap: `exprType`'s `*` case needs a magnitude BOUND on
    // each operand (intExprRange → repOf(name).range) to prove a product fits
    // i32, and that bound must be visible from THIS SAME top-down walk — one
    // decl chaining off the previous (`raw` → `tri` → `dq`, the delayline q16
    // split) — not just from analyzeValTypes's separate walk, which runs its
    // own stamping AFTER analyzeBody (and this widenLocalTypes-feeding walk)
    // already finished, too late for a later sibling decl in the SAME body to
    // see an earlier one's bound. Without this, `tri`'s range is invisible
    // when `dq = DMIN*65536 + tri*DSPAN` is typed here, `bound(tri)` falls to
    // the unproven 2^31 default, `dq*` fails the magnitude check, and `dq`
    // starts life as f64 storage — permanently, since widenLocalTypes only
    // ever DEMOTES i32→f64, never promotes the other way. Confirmed via a
    // minimal repro isolating the exact mechanism (not guessed).
    // A binding's hull (summary/index.js noteHull, keepHull): the guard's lower
    // bound of a versioned declaration, and every value an assignment gives the
    // binding after it. It meets the initializer's own hull where the binding
    // takes no other value; one an assignment widened holds more than the
    // initializer does, and is the binding's range as it stands.
    // (an end at -0 is a value that may be -0, which no integer hull holds: no hull of the binding's writes then)
    let declRange = intExprRange(rhs)
    const hull = summary?.hullOf?.(name), held = hull && Number.isInteger(hull[0]) && Number.isInteger(hull[1]) && !Object.is(hull[0], -0) && !Object.is(hull[1], -0)
    if (held) declRange = declRange && !isWritten(body, name) ? [Math.max(declRange[0], hull[0]), Math.min(declRange[1], hull[1])] : hull
    if (declRange && Number.isFinite(declRange[0]) && Number.isFinite(declRange[1]) && declRange[0] <= declRange[1] && (held || hasSingleInitializer(body, name) || sameInitializers(name)))
      updateRep(name, { range: declRange })

    // val type (valTypes slice)
    trackVal(name)

    // typed-array element ctor (typedElems slice)
    trackTyped(name, rhs)

    // arr-elem schema (arrElemSchemas slice) — schema bindings + array-literal init + alias + call return
    if (doSchemas) {
      const sid = exprSchemaId(rhs, localSchemaMap || EMPTY_BODY_FACT_MAP)
      if (sid != null) (localSchemaMap ||= new Map()).set(name, sid)
      {
        const rawElems = staticArrayElems(rhs)
        if (rawElems) {
          const elems = rawElems.filter(e => e != null)
          if (elems.length && elems.length === rawElems.length) {
            let common = exprSchemaId(elems[0], localSchemaMap || EMPTY_BODY_FACT_MAP)
            for (let k = 1; k < elems.length && common != null; k++) {
              if (exprSchemaId(elems[k], localSchemaMap || EMPTY_BODY_FACT_MAP) !== common) common = null
            }
            if (common != null) observeArrSchema(name, common)
          }
        }
      }
      if (Array.isArray(rhs) && rhs[0] === '()' && typeof rhs[1] === 'string') {
        const f = ctx.funcs.map?.get(rhs[1])
        if (f?.arrayElemSchema != null) observeArrSchema(name, f.arrayElemSchema)
        // Return-channel closed union ('a,b,…' canonical key from
        // narrowReturnArrayElems): fold each member through the observer —
        // the set lattice unions, the singular lattice poisons. Exactly right.
        else if (typeof f?.arrayElemSchemaSet === 'string')
          for (const sid of f.arrayElemSchemaSet.split(',')) observeArrSchema(name, +sid)
      }
      if (typeof rhs === 'string' && arrElemSchemas.has(rhs)) {
        const sid2 = arrElemSchemas.get(rhs)
        if (sid2 != null) observeArrSchema(name, sid2)
        else { const s2 = arrElemSchemaSets?.get(rhs); if (s2) for (const sid of s2) observeArrSchema(name, sid) }
      }
      if (typeof rhs === 'string') {
        const repSid = ctx.func.localReps?.get(rhs)?.arrayElemSchema
        if (repSid != null) observeArrSchema(name, repSid)
        else { const rs = ctx.func.localReps?.get(rhs)?.arrayElemSchemaSet; if (rs) for (const sid of rs) observeArrSchema(name, sid) }
      }
      // The program summary: an array whose every element, from every
      // construction and store in the program, is one shape (a factory's
      // result built by pushes, an element read from another such array).
      const sumSid = summary?.arrayElemSidOf(name)
      if (sumSid != null) observeArrSchema(name, sumSid)
    }
    // A decl whose initial contents this body fully described (the schema census's push gate).
    {
      const rawElems = staticArrayElems(rhs)
      if ((rawElems && rawElems.every(e => e != null)) || isFreshArrayCtor(rhs)) elemOrigin.add(name)
    }
    readElemFacts(name)
  }

  // arrElem invalidation rule — fires on `=` reassign of tracked name to non-array
  const isArrayProducingRhs = (rhs) =>
    Array.isArray(rhs) && (staticArrayElems(rhs) != null ||
      (rhs[0] === '()' && Array.isArray(rhs[1]) && rhs[1][0] === '.' &&
       (rhs[1][2] === 'slice' || rhs[1][2] === 'concat')))

  const markEscape = (name) => { if (escapes?.has(name)) escapes.set(name, true) }

  const isStaticIndex = (key) =>
    typeof key === 'number' || typeof key === 'string' ||
    (Array.isArray(key) && ((key[0] == null && Number.isInteger(key[1])) || key[0] === 'str')) ||
    staticPropertyKey(key) != null

  const markEscapeValue = (expr) => {
    if (typeof expr === 'string') { markEscape(expr); return }
    if (!Array.isArray(expr)) return
    const op = expr[0]
    if (op === 'str') return
    if (op === ':') { markEscapeValue(expr[2]); return }
    if (op === '.' && typeof expr[1] === 'string' && escapes?.has(expr[1])) return
    if (op === '[]' && typeof expr[1] === 'string' && escapes?.has(expr[1])) {
      if (!isStaticIndex(expr[2])) markEscape(expr[1])
      markEscapeValue(expr[2])
      return
    }
    for (let i = 1; i < expr.length; i++) markEscapeValue(expr[i])
  }

  const markEscapeArgs = (args) => {
    if (args == null) return
    const list = Array.isArray(args) && args[0] === ',' ? args.slice(1) : [args]
    for (const a of list) markEscapeValue(Array.isArray(a) && a[0] === '...' ? a[1] : a)
  }

  // === Single walk ===
  function walk(node) {
    if (!Array.isArray(node)) return
    const op = node[0]
    if (op === '=>') return  // don't cross closure boundary
    if (op === '[]' && node.length === 3 && typeof node[1] === 'string') {
      const aux = typedElemAux(typedStorageNameCtor(ctx, node[1], locals))
      if (aux != null && (aux & 7) <= 5 && !(aux & 32)) typedReads.push(node)
    }

    if (op === 'let' || op === 'const') {
      for (let i = 1; i < node.length; i++) {
        const a = node[i]
        // analyzeBody: bare-name decl
        if (typeof a === 'string') { if (!locals.has(a)) { if (definite.has(a)) pending.add(a); else hold(a, 'f64') } continue }
        if (!Array.isArray(a) || a[0] !== '=') continue
        // analyzeBody: destructuring decl — set destructured names to f64, walk rhs only
        if (typeof a[1] !== 'string') {
          for (const n of collectParamNames([a[1]])) if (!locals.has(n)) hold(n, 'f64')
          walk(a[2])
          continue
        }
        const name = a[1], rhs = a[2]
        processDecl(name, rhs)
        if (Array.isArray(rhs) && (rhs[0] === '[' || rhs[0] === '{}')) {
          (escapes ||= new Map()).set(name, false)
        }
        markEscapeValue(rhs)
        // Walk rhs only — never enter the `=` node so the reassignment-invalidation
        // rule won't misfire on the binding's own initializer.
        walk(rhs)
      }
      return
    }

    if (op === 'return' && node[1] != null) {
      markEscapeValue(node[1])
    }

    if (op === '()' && node.length > 2) {
      markEscapeArgs(node[2])
    }

    // arr.push(...) — observe the element schemas. Mutation evidence describes
    // only the ADDED elements — the slice may settle only when the array's
    // prior contents are known (elemOrigin decl, or an entry this body already
    // recorded from a construction source); see elemOrigin.
    if (op === '()' && Array.isArray(node[1]) && node[1][0] === '.' && node[1][2] === 'push' && typeof node[1][1] === 'string') {
      const arr = node[1][1]
      if (elemOrigin.has(arr) || arrElemSchemas.has(arr) || arrElemSchemaSets?.has(arr)) {
        for (const a of commaList(node[2])) observeArrSchema(arr, Array.isArray(a) && a[0] === '...' ? null : exprSchemaId(a, localSchemaMap || EMPTY_BODY_FACT_MAP))
      }
    }

    // `=` reassignment — locals widen, valTypes/typedElems track,
    // arrElemSchemas invalidate when rhs isn't array-producing.
    if (op === '=' && typeof node[1] === 'string') {
      const name = node[1], rhs = node[2]
      walk(rhs)
      markEscape(name)
      markEscapeValue(rhs)
      const wt = exprType(rhs, locals)
      if (!locals.has(name) && pending.delete(name)) hold(name, wt)
      else if (locals.has(name) && locals.get(name) === 'i32' && wt === 'f64') locals.set(name, 'f64')
      trackVal(name)
      trackTyped(name, rhs)
      if (arrElemSchemas.has(name) && !isArrayProducingRhs(rhs)) observeArrSchema(name, null)
      return
    }

    // A compound assignment stores what its operator makes of the two (`i ||= x` either
    // of them, `i **= x` a power): the local widens as it does for `i = i op x`.
    if (COMPOUND_OPS.has(op) && typeof node[1] === 'string') {
      const name = node[1]
      if (locals.get(name) === 'i32' && exprType(effectiveWriteValue(op, name, node[2]), locals) === 'f64') locals.set(name, 'f64')
    }
    if (op === '/=' && typeof node[1] === 'string') {
      if (locals.has(node[1])) locals.set(node[1], 'f64')
    }

    if (op === 'for') {
      if (node[1] != null) markEscapeValue(node[1])
    }

    if (op === '[' || op === '{}') {
      for (let i = 1; i < node.length; i++) {
        const c = node[i]
        if (Array.isArray(c) && c[0] === ',') {
          for (let j = 1; j < c.length; j++) {
            if (Array.isArray(c[j]) && c[j][0] === '...') markEscapeValue(c[j][1])
          }
        } else if (Array.isArray(c) && c[0] === '...') {
          markEscapeValue(c[1])
        }
      }
    }

    if (op === '[]' && typeof node[1] === 'string' && escapes?.has(node[1])) {
      const key = node[2]
      if (!isStaticIndex(key)) markEscape(node[1])
    }

    for (let i = 1; i < node.length; i++) walk(node[i])
  }

  // Install the in-progress valTypes as a lookup overlay so successive decls
  // resolve chains (`const a = new TypedArr(); const b = a[0]` → b: NUMBER)
  // and shorthand-bound `{a}` props see a's type. Restored after walk completes.
  let unsignedLocals = EMPTY_BODY_FACT_SET, wordLocals = EMPTY_BODY_FACT_SET, readPresent = EMPTY_BODY_FACT_SET, storagePending = null
  stampLoopCounterRanges(body)
  withValueOverlay(valTypes, () =>
    withTypedElemOverlay(typedElems, () => {
    walk(body)
    // (a definite name no assignment of this body typed, one a closure assigns or
    // none reads: declared as any other bare binding)
    for (const a of pending) if (!locals.has(a)) hold(a, 'f64')
    joinReassignedTypedLens(body, n => typedElems.has(n), n => typedLens?.get(n) ?? ctx.func.typedLen?.get(n) ?? ctx.scope.globalTypedLen?.get(n) ?? null,
      (n, l) => { (typedLens ||= new Map()).set(n, l) })
    if (storage) { [unsignedLocals, wordLocals, readPresent] = settleStorage(body, locals, typedReads, valTypes, typedLens); return }
    // A value query leaves the storage to the consumer that asks for it, with the types and the ranges the
    // walk gave: unproven, so none is published.
    const ranges = new Map()
    for (const name of locals.keys()) {
      const range = ctx.func.localReps?.get(name)?.range
      if (range) ranges.set(name, range)
    }
    storagePending = { types: locals, typedReads, ranges }
  }))

  // No-copy slice views (`let t = s.slice(...)` bindings proven non-escaping,
  // consumed by emitDecl to lower the initializer to a SLICE_BIT view),
  // never-relocated array bindings (reads may skip the realloc-forwarding
  // follow) and the object literals dissolveFlat dissolves are independent
  // post-overlay facts over the same body — no cross-dependency between the three (walk-count design A1,
  // .work/archive/walk-count-design.md §1.3/§5 item 1) — so one fused scan computes
  // all three instead of three separate full-body scans.
  const [flatObjects, sliceViews, neverGrown, ownCurrent] = doSchemas
    ? scanObjectArrayFacts(body)
    : EMPTY_OBJECT_ARRAY_FACTS
  if (storage) dissolveFlat(locals, flatObjects)

  const result = {
    locals: storage ? locals : untyped(locals), valTypes, arrElemSchemas,
    arrElemSchemaSets: arrElemSchemaSets || EMPTY_BODY_FACT_MAP,
    arrElemValTypes,
    arrayHoles: arrayHoles || EMPTY_BODY_FACT_SET,
    arrElemTypedCtors: arrElemTypedCtors || EMPTY_BODY_FACT_MAP,
    typedElems,
    typedLens: typedLens || EMPTY_BODY_FACT_MAP,
    escapes: escapes || EMPTY_BODY_FACT_MAP,
    flatObjects, sliceViews, unsignedLocals, wordLocals, neverGrown, ownCurrent, readPresent,
  }
  // null (not '') when ctx.func.current is unset at capture time — some legitimate
  // callers (plan/literals.js's AST-rewrite passes, narrow.js's refreshCallerLocals)
  // never set it, and a bare '' would then collide with a genuinely-empty signature's
  // real fingerprint. null is an explicit "no reference to compare against" sentinel —
  // see the live freshness gate above (cache-hit path), which skips the check
  // whenever either side is null. Always computed (walk-count design B1) — this
  // is the cache-coherence contract now, not a debug-only extra.
  result.__storagePending = storagePending
  result.__sig = ctx.func.current ? sigFingerprint(ctx.func.current) : null
  bodyFacts.set(body, result)
  return result
}

/** Signature fingerprint of the WASM-type fields a retyping pass can flip:
 *  param .type/.ptrKind/.ptrAux and sig.results/.ptrKind/.ptrAux/
 *  .unsignedResult. Consulted on every bodyFacts cache-hit read (analyzeBody,
 *  above) to catch a retype of THIS body's OWN function signature surviving
 *  underneath an entry captured before the retype — the "silent stale-types
 *  miscompile" class session.js's DEPS table calls out, and exactly the
 *  shape every hypothesis-probe / emit-time site in narrow.js and index.js
 *  used to pair an invalidate with an immediate re-read to avoid (see
 *  reanalyzeBody below) before this gate went live (walk-count design B1,
 *  .work/archive/walk-count-design.md §2.4/§5 item 3 — promoted from a
 *  JZ_DEBUG_INVARIANTS-only assert-and-crash to an always-on check whose
 *  mismatch now self-heals via recompute instead of throwing).
 *
 *  Deliberately NARROW, not a full recompute-and-compare: JZ_DEBUG_CACHE
 *  tried that and was abandoned (.work/archive/todo.md) because it fired on ambient
 *  staleness the design accepts as benign (ctx.func.localReps /
 *  ctx.func.typedElem overlay swaps, ctx.schema.slotI32Certain rounds — the
 *  bodyFacts row's own "intentionally staleable" comment above analyzeBody).
 *  A signature fingerprint mismatch is never benign: the cached
 *  locals/valTypes were derived from param/result WASM types that no longer
 *  hold, so it alone is worth checking on every read.
 *
 *  Relies on ctx.func.current tracking "whose signature is this read
 *  happening under" — the same save/restore idiom every retyping pass
 *  already wraps its analyzeBody calls in. A caller that never sets it
 *  (plan/literals.js's AST-rewrite passes; narrow.js's refreshCallerLocals,
 *  which retypes ambient overlays, not the signature) captures/reads `null`
 *  on that side; the gate SKIPS whenever either side is null — no reference
 *  to compare against is "unknown", not "known unchanged", so it fails open
 *  rather than false-firing on a caller that was never part of this
 *  contract. */
function sigFingerprint(sig) {
  if (!sig) return ''
  let s = ''
  for (const p of sig.params) s += p.type + '.' + (p.ptrKind ?? '') + '.' + (p.ptrAux ?? '') + ','
  return s + '|' + sig.results.join(',') + '|' + (sig.ptrKind ?? '') + '.' + (sig.ptrAux ?? '') + '.' + (sig.unsignedResult ?? '')
}

/** The names some read of the body takes as a number (compile/number-reads.js), the slots it passes
 *  them through being what the signatures and the module's variables are now: a parameter or a result
 *  its reader takes by its word (narrow/words.js), a word every write of which is one. */
function bodyNumberReads(body, locals, lifetimes) {
  const isGlobalWord = (name) => !locals.has(name) && ctx.scope.globals.get(name)?.type === 'i32' && ctx.scope.globalReps?.get(name)?.ptrKind == null
  // (a query may read another function's body under this frame: a return is the body's own)
  const sig = ctx.func.current, own = sig?.word && ctx.funcs.list.some(f => f.sig === sig && f.body === body) ? sig.word : null
  const uses = scanBindingUses(body)
  // (a hull says nothing of -0, which its word is not)
  const rangeLevel = (name) => {
    const numbers = lifetimes?.get(name), span = nrSpan(numbers)
    return nrWord(numbers) ? INT32 : span !== null && span[0] > -4294967296 && span[1] < 4294967296 ? WHOLE : undefined
  }
  // (a word some call answers: an int32, or an unsigned word)
  const answers = new Map()
  return collectNumberReads([{ body, view: ctx.summary?.at(body), own }], {
    paramKey: (callee, k) => ctx.funcs.map.get(callee)?.sig?.params[k]?.word ?? null,
    resultKey: (callee) => {
      const func = ctx.funcs.map.get(callee), sig = func?.sig
      if (sig?.results.length !== 1 || sig.results[0] !== 'i32' || sig.ptrKind != null) return null
      const key = resultName(callee)
      answers.set(key, sig.unsignedResult || func.valResult === VAL.BOOL ? WHOLE : INT32)
      return key
    },
    typedCtorOf: (name) => typedStorageNameCtor(ctx, name, locals),
    excused: isGlobalWord,
    known: (name) => {
      if (answers.has(name)) return answers.get(name)
      const level = rangeLevel(name), p = sig?.params.find(p => p.name === name)
      if (level !== undefined) return level
      // (a word parameter's reads were asked over the program: what rests on it reads as its word does)
      return p ? p.word ? INT32 : p.holds ?? ANY_NUMBER : locals.has(name) ? undefined : ANY_NUMBER
    },
    // (a name its range bounds is its number in a cell, which a sum of words is not)
    outside: (name) => locals.has(name) ? rangeLevel(name) !== undefined && !mayHoldWord(uses.get(name)) : !sig?.params.some(p => p.name === name),
  })
}

/**
 * Post-walk wasm-type widening over `locals`, in place — analyzeBody stage 2.
 *
 * Pass A/B widen comparisons and assignments after their inputs widen: a
 * word is the carrier every write gives the local, provisionally. Then the
 * one decision: a local stays a word where the interval proof finds every
 * value it holds over its lifetime one (`lifetimes`, its binding values), or
 * where it holds integers of any size and every read of it re-applies
 * ToInt32 (none takes it as a number); it is a Number otherwise.
 */
const WIDEN_CMP_OPS = new Set(['<', '>', '<=', '>=', '==', '!='])
/** A use that is the value stored, its result discarded, to an integer element
 *  of modular width: the store keeps the low bits of the word alone. A float,
 *  clamped or BigInt element, a named key and an absent index keep the number. */
const wordStoreOf = (body, locals) => u => {
  const dest = u[BINDING_USE_KIND] === USE.BARE ? u[BINDING_USE_STORE] : null
  if (!Array.isArray(dest) || typeof dest[1] !== 'string' || !typedElementKey(dest[2], isPresentNumber(ctx, dest[2], body))) return false
  const aux = typedElemAux(typedStorageNameCtor(ctx, dest[1], locals))
  return aux != null && (aux & 7) <= 5 && !(aux & (32 | 64))
}
/** The checked integer reads a binding is declared from, once, every use of
 *  which asks for its word or cannot tell a missing element from zero (a test
 *  undefined and zero answer alike, a step a test excluded both from:
 *  analyze-scans.js). The binding keeps the word, the bounds check stays and
 *  its missing arm is zero at the conversion: an element's number either way,
 *  as the proof reads it. */
function missBlindReads(body, locals) {
  let out = null
  const wordStore = wordStoreOf(body, locals)
  for (const binding of scanBindingUses(body).values()) {
    const init = binding[BINDING_USE_INIT], uses = binding[BINDING_USE_USES]
    if (binding[BINDING_USE_DECLS] !== 1 || !Array.isArray(init) || init[0] !== '[]' || !uses?.length || exprType(init, locals) !== 'i32') continue
    if (uses.every(u => u[BINDING_USE_KIND] === USE.WORD || wordStore(u) || u[BINDING_USE_MISS] === true ||
        u[BINDING_USE_KIND] === USE.BOOL_TEST && u[BINDING_USE_OP] !== 'typeof')) (out ||= new Set()).add(init)
  }
  return out ?? EMPTY_BODY_FACT_SET
}
function widenLocalTypes(body, locals, valTypes, readPresent, unsignedLocals, wordLocals, lifetimes, missBlind, readNumbers) {
  const i32SafeIdx = collectI32SafeIndexVars(body, locals)
  // Names this scope's own locals map might be reassigned FROM INSIDE A NESTED
  // ARROW — a captured, mutated variable. analyzeBody runs before boxedCaptures
  // populates ctx.func.boxed, so recompute the same "some arrow writes this
  // name" fact locally via findMutations (which already doesn't skip `=>`):
  // both widening walks below look past a `=>` for them, where a closure's
  // float write (`let env = 0; let set = () => { env = 1.5 }`) widens the
  // local the enclosing function's result narrowing reads. The proof holds
  // no value of such a name.
  const nestedNames = new Set()
  findMutations(body, locals, nestedNames)
  const numbersOf = (name) => lifetimes?.get(name) ?? null
  const f64IdxVars = collectF64StridedIndexVars(body, locals)  // counters that trunc anyway — don't keep i32
  const keepI32 = (name) => unsignedLocals.has(name) || wordLocals.has(name) || i32SafeIdx.has(name) || (!!numbersOf(name)?.int && !f64IdxVars.has(name))
  // An accumulator a loop feeds from f64 cells read as words is a float, where nothing reads it as a word in a
  // loop: held as a word it converts a cell each round (analyze-scans.js collectCellSums). Only where a float
  // sum may be reordered (relaxedFloat): there it lifts to float lanes, four accumulators to the round; in
  // the strict tiers a float sum runs in the loop's order, one add a cell, and the word's lanes are the faster.
  const cells = ctx.transform.optimize?.relaxedFloat ? ctx.summary?.at(body) : null
  if (cells?.wordReadRange) {
    for (const name of collectCellSums(body, locals, e => Array.isArray(e) && e[0] === '[]' && cells.wordReadRange(e) != null)) locals.set(name, 'f64')
  }
  const widenPass = (node) => {
    if (!Array.isArray(node)) return
    const op = node[0]
    if (WIDEN_CMP_OPS.has(op)) {
      const a = node[1], b = node[2]
      const ta = exprType(a, locals), tb = exprType(b, locals)
      if (ta === 'i32' && tb === 'f64' && typeof a === 'string' && locals.has(a) && !keepI32(a)) locals.set(a, 'f64')
      if (tb === 'i32' && ta === 'f64' && typeof b === 'string' && locals.has(b) && !keepI32(b)) locals.set(b, 'f64')
    }
    if (op === '=>') { if (nestedNames.size) widenPass(node[2]) }
    else for (let i = 1; i < node.length; i++) widenPass(node[i])
  }
  widenPass(body)

  // Width lost by a typed read or unsigned value must propagate through
  // copies/arithmetic, even when an index use would otherwise permit wrapping.
  // A checked integer read no use can tell from zero keeps its word (missBlindReads).
  const widenValue = (name, rhs) => {
    if (locals.get(name) !== 'i32' || unsignedLocals.has(name) || wordLocals.has(name) || missBlind.has(rhs) ||
        exprType(rhs, locals, null, false, body, readPresent) !== 'f64') return false
    // A closed magnitude hull cannot override the producer's zero-sign or
    // presence proof. Explicit word-only consumers were handled above.
    locals.set(name, 'f64')
    return true
  }
  let widened = true
  while (widened) {
    widened = false
    const recheck = (node) => {
      if (!Array.isArray(node)) return
      const op = node[0]
      if (op === '=>') { if (nestedNames.size) recheck(node[2]); return }
      if (op === 'let' || op === 'const') {
        for (let i = 1; i < node.length; i++) {
          const a = node[i]
          if (Array.isArray(a) && a[0] === '=' && typeof a[1] === 'string') {
            const name = a[1], rhs = a[2]
            if (widenValue(name, rhs)) widened = true
          }
        }
      }
      if (op === '=' && typeof node[1] === 'string') {
        const name = node[1], rhs = node[2]
        if (widenValue(name, rhs)) widened = true
      }
      if (COMPOUND_OPS.has(op) && typeof node[1] === 'string') {
        const name = node[1]
        if (widenValue(name, effectiveWriteValue(op, name, node[2]))) widened = true
      }
      if (op === '/=' && typeof node[1] === 'string') {
        const name = node[1]
        if (locals.get(name) === 'i32') { locals.set(name, 'f64'); widened = true }
      }
      for (let i = 1; i < node.length; i++) recheck(node[i])
    }
    recheck(body)
  }

  // The decision: a carrier is no proof, since integer arithmetic may exceed
  // one word and a comparison observes that width just like a returned value.
  // An unsigned or word-only local is its own word (narrowUint32, narrowWordLocals),
  // and a Boolean one its 0 or 1 (no number: Pass E keeps one beside its atoms).
  for (const [name, type] of locals) {
    if (type !== 'i32' || unsignedLocals.has(name) || wordLocals.has(name) || valTypes.get(name) === VAL.BOOL) continue
    const v = numbersOf(name)
    if (nrWord(v) || v?.int && (inRangeI32(name) || !readNumbers().has(name))) continue
    locals.set(name, 'f64')
  }
  // Pass E: a binding that carries its Booleans as atoms (kind.js boolTagged,
  // emit/dispatch.js boolCarrier) is stored as the tagged f64, never the raw
  // i32 the stores alone suggest.
  const view = ctx.summary?.at(body)
  if (view) for (const [name, t] of locals) if (t === 'i32' && boolTagged(name, view)) locals.set(name, 'f64')
}

/** Drop the cached analyzeBody entry for this body. Used by emitFunc after
 *  seeding cross-call param VAL facts so the next walk picks up fresh
 *  `ctx.func.localReps` (drives exprType receiver-type lookups).
 *  Same hook as `invalidateValTypesCache` — split names preserve caller intent. */
export function invalidateLocalsCache(body) {
  if (body && typeof body === 'object') getFactStore().bodyFacts.delete(body)
}

/** Body-fact freshness has two causes:
 *  - Representation overlays/signatures changed: reanalyzeBody pairs eviction
 *    with a read; clearBodyFacts evicts affected bodies, or all anonymous and
 *    named bodies at a phase boundary. Neither changes the semantic program.
 *  - The program changed: setFuncBody and invalidateRewrittenBody own AST
 *    rewrites; invalidateBodies owns changed semantic inputs (e.g. an export's
 *    boundaryTyped contract). These advance the summary's program revision.
 *  The summary's result contracts read narrowed carriers from live signatures.
 */
export function reanalyzeBody(body, read = () => analyzeBody(body)) {
  invalidateLocalsCache(body)
  return read()
}

/** A pass that rewrites `body` in place (keeping its identity) drops the
 *  per-body facts the old shape keyed: the binding-use census, the interval
 *  proof and the mutation memo of every node. It reanalyzes before its next read. */
export function invalidateRewrittenBody(body) {
  getFactStore().revision++
  invalidateBindingUsesCache(body)
  invalidateIntervalProof(body)
  resetMutationNamesCache()
}

/** Replace `func.body` and drop any bodyFacts entry for the new node — see
 *  the seam doc above `invalidateLocalsCache`. */
export function setFuncBody(func, node) {
  getFactStore().revision++
  func.body = node
  invalidateLocalsCache(node)
}

/** A semantic input changed for these bodies and their summary. */
export function invalidateBodies(bodies) {
  getFactStore().revision++
  clearBodyFacts(bodies)
}

/** Evict derived representation facts, keeping semantic facts valid. Omit
 *  bodies to include anonymous roots at a program-wide phase boundary. */
export function clearBodyFacts(bodies) {
  if (bodies) for (const body of bodies) invalidateLocalsCache(body)
  else getFactStore().bodyFacts.clear()
}
