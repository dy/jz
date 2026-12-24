import { DBG_INVARIANTS } from '../../debug.js'
import { ASSIGN_OPS, MUTATE_OPS, commaList, isLiteralStr, returnExprs } from '../../ast.js'
import { staticPropertyKey } from '../../static.js'

import { BIGINT_JOINT_BINARY_OPS, censusMaybeUndefinedKind, isPresentNumber, nullishArm, valTypeOf } from '../../kind.js'
import { VAL } from '../../reps.js'
import { K as SUMMARY_KIND, core as summaryCore, hasTag as summaryHasTag, tagOf as summaryTagOf, contractVal } from '../../summary/index.js'
import {
  ANY_BIGINT, BIGINT_DEMAND_TAG_REQUIRED, BIGINT_KIND_BIT, BIGINT_REP_BOXED, BIGINT_REP_NONE, BIGINT_REP_RAW, BIGINT_REP_TOP, BOXED_BIGINT,
  CONDITIONAL_ASSIGN_OPS, DEF_OWNER, DEF_RHS, EDGE_KIND, EDGE_KIND_NAME, JOIN_OPS, NO_BIGINT, NUMERIC_VALUE_OPS,
  RAW_BIGINT, REP_EDGE_BOX, REP_EDGE_HOST_BOX, REP_EDGE_KEEP, REP_EDGE_REJECT, REP_EDGE_TAG_BOX, REP_EDGE_UNBOX, STORAGE_READ_METHODS,
  bigintRepBits, bigintRepIsClosed, bitOfKind, callMember, canBeBigint, collectDefs, collectLocalClosures, contractRep, defaultWrites,
  definiteBigint, edgeAction, excludesBigint, isBigintOrigin, isExported, joinRep, joinSem, memberReceiver, representationGlobalCarrier,
  noBigintSemantic, packSemantic, programPlanRecord, returnEdgeAction, sameSem, semAll, semBottom, semKind,
  semanticClosed, semanticFromRep, semanticObserved, semanticWithoutBigint, targetRepFor, valueSource,
} from './common.js'
import { boundaryDataOf, ensureBoundary } from './boundaries.js'
import { deriveLocalProvenance } from './provenance.js'
import { plannedTypedStorageCtor } from '../typed-storage-plan.js'
import { flatSlotOf, flatSlotRaw } from '../flat-slots.js'


const NON_BIGINT_OPS = new Set([
  'typeof', '!', '>', '<', '>=', '<=', '==', '!=', '===', '!==', 'u+', '>>>',
  'str', 'bool', 'new', 'delete', 'in', 'instanceof',
])
// A producer query carries the three-bit representation plus one readiness bit.
// Keep this transient fact scalar: fixpoint queries must not allocate records.
const PRODUCER_REP = 7, PRODUCER_READY = 8

const joinArms = node => node[0] === '?:' ? [node[2], node[3]] : [node[1], node[2]]

// Static bracket keys use the same slot reader as dot access (module/array.js).
const rawSchemaRead = (ctx, node) => {
  const recv = node[1]
  const prop = node[0] === '.' ? node[2] : isLiteralStr(node[2]) ? node[2][1]
    : valTypeOf(recv) === VAL.OBJECT ? staticPropertyKey(node[2]) : null
  return prop != null && ctx.schema.slotBigintRawAt?.(recv, prop) === true
}
// The carrier a member slot holds: a typed element or a raw schema slot is
// raw; every other element/property slot is tagged (module/array.js and
// collection.js taggedStoredValue, emit-assign.js storedValue). A write's
// own value is the stored carrier. A literal dissolved into locals owns its
// slots', whatever others of its layout hold (compile/flat-slots.js).
export const memberStorageRep = (ctx, member) => {
  const flat = flatSlotOf(member)
  return (flat ? flatSlotRaw(flat.name, flat.key)
    : (member[0] === '[]' && valTypeOf(member[1]) === VAL.TYPED && isPresentNumber(ctx, member[2]) &&
      plannedTypedStorageCtor(ctx, member[1]) != null) || rawSchemaRead(ctx, member)) ? RAW_BIGINT : BOXED_BIGINT
}

const directCallBoundary = (ctx, name) => {
  const func = ctx.funcs.map.get(name)
  return func ? boundaryDataOf(ctx, func) : null
}

// A local—or a parameter on a covered direct boundary—whose complete def
// set uses plain writes can have every incoming edge normalized at
// emitDecl / the '=' handler. Keep this
// readiness private: readers get only a scalar projection, never the Set.
//
// BOX/UNBOX admission is plain valTypeOf(node) === VAL.BIGINT — no
// `.`-member widening needed here. kind.js's valTypeOf (VT['()']) now
// resolves a `.`-member callee through the same frozen ProgramIndex IDs
// this file's own calleeNameOf/resolveMemberCallee already consult, so a
// `.`-member call proves exactly as BIGINT here as the equivalent
// bare-name call always did — one authority, not a second proof re-derived
// from `source`'s own representation bits (the prior approach here, and
// ir.js's independent applyBigintRepresentationAction widening, both
// removed with kind.js's own fix: .work/archive/member-callee-binding-write-notes.md).
//
// Already fully self-contained (every dependency an explicit parameter or a
// module-level import) before this slice — buildBodyData's own materialization
// fixpoint is its only caller, at 5 sites, but nothing here reads that
// fixpoint's local state, so it lives at module scope like this file's
// other single-purpose predicates.
const edgeMaterializable = (source, target, node, sourceReady = false) => {
  // A branch-aware/storage producer marked ready can materialize its present
  // BigInt arm directly even when the coarse pre-emission carrier is open.
  if (sourceReady && target === BOXED_BIGINT) return true
  const action = edgeAction(source, target)
  if (action === REP_EDGE_BOX)
    return sourceReady || valTypeOf(node) === VAL.BIGINT || isBigintOrigin(node)
  if (action === REP_EDGE_UNBOX)
    return sourceReady || valTypeOf(node) === VAL.BIGINT || isBigintOrigin(node)
  if (action !== REP_EDGE_KEEP) return false
  // NONE is unchanged on a tagged union edge. A raw KEEP is also a real
  // identity. BOXED→BOXED is ready only when the upstream producer family
  // has itself materialized, not merely because its eventual target is BOXED.
  return bigintRepBits(source) === BIGINT_REP_NONE ||
    (source === RAW_BIGINT && target === RAW_BIGINT) ||
    (source === BOXED_BIGINT && target === BOXED_BIGINT && sourceReady)
}

function buildBodyData(ctx, identity, sig, body, localReps, boundary, options) {
  const { defs, bindings } = options
  const provenance = options.provenance
  const summary = ctx.summary?.at(sig)
  const taintedNames = options.localProvenance?.names || provenance?.namesByFunc.get(identity)
  const localStorage = options.localProvenance ? options.localProvenance.storage : null
  const localStorageRead = node => {
    if (!localStorage || !Array.isArray(node)) return false
    const recv = memberReceiver(node), cm = callMember(node)
    if (recv != null && localStorage.has(recv)) return true
    return !!cm && STORAGE_READ_METHODS.has(cm[2]) && localStorage.has(cm[1])
  }
  const mayCarryBigint = node => localStorageRead(node) || !provenance || provenance.exprMay(node, identity, taintedNames)
  const params = new Map((sig?.params || []).map((p, i) => [p.name, i]))
  // Closure-forwarding slice (.work/archive/phase-c-unification.md §C4b queue):
  // same-body local closures, structurally (name → {params, body}) — a call
  // to one of these is invisible to directCallBoundary (closures never enter
  // ctx.funcs.map), so currentOf/plannedOf's ordinary callee lookup always
  // misses it. Used below to recognize the specific shape that needs a
  // representation verdict OTHER than the generic unresolved-call fallback.
  const localClosures = collectLocalClosures(body)
  // Shape #9 sibling (.work/archive/shape9-boxed-arg-raw-callee.md residual 2): every
  // directCallBoundary consumer below (semanticOf/currentOf/plannedOf/
  // walkEdges/emittedCandidate) resolved ONLY a bare-name callee
  // (`typeof node[1] === 'string'`) — a `.`-member callee the frozen
  // ProgramIndex proves (Shape #8/#7-residual, `resolveMemberCallee`,
  // the SAME function solveBigintProvenance's own exprMay/exprRep/scan/
  // visitCallSites already use) was invisible here even when fully resolved
  // there, so a binding write like watr's own `n = i64.parse(n)` never
  // reached its callee's proven representation. One authority, reused
  // verbatim (never re-derived): null whenever `provenance` itself is absent
  // or the node isn't a resolvable `.`-member call, exactly like every other
  // `provenance?.` guarded fact in this function.
  const calleeNameOf = node =>
    typeof node[1] === 'string' ? node[1] : provenance?.resolveMemberCallee(node[1])?.name ?? null
  // A direct callee's result carrier is its contract's (ProgramIndex holds
  // the one the plan's summary published), the carrier its own return edges
  // convert every tail to. A contract naming no carrier (`any`) leaves the
  // callee body's own target when that body is built (callee before caller),
  // else the open carrier; its semantic is the body's joined tails when
  // built, else the boundary's.
  const calleeBodyOf = name => {
    const callee = ctx.funcs.map.get(name)
    const handle = callee && ctx.plans.representations.get(callee)
    return handle ? ctx.plans.representationData.get(handle)?.body ?? null : null
  }
  const directCallClaim = name => {
    const callee = ctx.funcs.map.get(name)
    return callee ? contractRep(ctx.plans.programIndex?.resultContract(callee) ?? ctx.summary?.resultContract(callee.name)) : null
  }
  const directCallRep = name => directCallClaim(name) ?? calleeBodyOf(name)?.resultTarget ?? ANY_BIGINT
  // A module binding's program-wide carrier where it may hold a BigInt, else undefined.
  const globalCarrierOf = name => {
    const carrier = ctx.scope.globals?.has(name) ? representationGlobalCarrier(ctx, name) : NO_BIGINT
    return carrier === NO_BIGINT ? undefined : carrier
  }
  const semanticNames = new Map()
  const currentNames = new Map()
  const targetNames = new Map()
  // Ordinary Maps, deliberately: semantic/current caches must be cleared
  // between widening sweeps. They remain private plan data, never exposed.
  const nodeSemantic = new Map()
  const nodeCurrent = new Map()
  const nodeTarget = new Map()
  const edges = []

  for (const [name, k] of params) {
    const p = boundary.params[k]
    semanticNames.set(name, p?.semantic || semAll())
    currentNames.set(name, p?.current ?? ANY_BIGINT)
  }
  if (localReps) for (const [name, rep] of localReps) {
    if (semanticNames.has(name) || defs.has(name)) continue
    if (provenance && !taintedNames?.has(name) && !provenance.globals.has(name)) {
      semanticNames.set(name, noBigintSemantic())
      currentNames.set(name, NO_BIGINT)
      continue
    }
    semanticNames.set(name, semanticFromRep(rep))
    if (excludesBigint(semanticNames.get(name))) currentNames.set(name, NO_BIGINT)
    else if (rep?.val === VAL.BIGINT) currentNames.set(name, RAW_BIGINT)
    else currentNames.set(name, ANY_BIGINT)
  }

  // A same-body local closure's call: valTypeOf's own closure lookup
  // (calleeValType, kind-traits.js) answers only a closure the frame already
  // dispatches directly, a fact emission records; this body is analyzed
  // before it emits, so the summary's contract of the callee is read here.
  const closureCalleeKind = node => {
    if (!Array.isArray(node) || node[0] !== '()' || typeof node[1] !== 'string' || !localClosures.has(node[1])) return null
    const contract = summary?.calleeContract(node)
    return contract ? contractVal(contract) : null
  }

  const semanticJoinArm = node => {
    if (boundary.covered === true && typeof node === 'string') {
      const k = params.get(node)
      const observed = k == null ? null : boundary.params[k]?.observed
      if (observed != null && semanticObserved(observed) && semanticClosed(observed)) return observed
    }
    return semanticOf(node)
  }

  const semanticOf = node => {
    if (typeof node === 'number') return semKind(VAL.NUMBER)
    if (node == null) return packSemantic(0, true, true)
    if (typeof node === 'string') {
      if (semanticNames.has(node)) return semanticNames.get(node)
      if (provenance?.globals.has(node)) {
        const rep = provenance.globalReps.get(node) ?? ANY_BIGINT
        return bigintRepIsClosed(rep) && bigintRepBits(rep) !== BIGINT_REP_TOP ? semKind(VAL.BIGINT) : semAll()
      }
      if (provenance && !taintedNames?.has(node)) return noBigintSemantic()
      if (defs.has(node)) return semBottom()
      return semanticFromRep(localReps?.get(node))
    }
    if (!Array.isArray(node)) return semAll()
    const cached = nodeSemantic.get(node)
    if (cached) return cached
    const summaryKind = summary?.kindOfExpr(node) ?? SUMMARY_KIND.NONE
    let out
    // Join structure is precise even when provenance says neither arm can
    // carry BigInt. Preserve its actual kind/nullish union instead of falling
    // to noBigintSemantic's coarse all-kinds set (which widens an enclosing
    // BigInt join).
    if (nullishArm(node)) out = packSemantic(0, true, true)
    else if ((node[0] === ',' || node[0] === '(')) out = semanticOf(node[node.length - 1])
    else if (node[0] === '?:') out = joinSem(semanticJoinArm(node[2]), semanticJoinArm(node[3]))
    else if (node[0] === '&&' || node[0] === '||' || node[0] === '??')
      out = joinSem(semanticJoinArm(node[1]), semanticJoinArm(node[2]))
    else if (summaryTagOf(summaryCore(summaryKind)) === SUMMARY_KIND.BIGINT)
      out = semKind(VAL.BIGINT,
        summaryHasTag(summaryKind, SUMMARY_KIND.NULLISH) || summaryHasTag(summaryKind, SUMMARY_KIND.ABSENT))
    // The summary names an assignment's value less what a typed element's
    // store rejects (`a[i] = v` into a BigInt64Array completes with a BigInt);
    // any other assignment is its right side.
    else if (node[0] === '=') out = semanticOf(node[2])
    else if (CONDITIONAL_ASSIGN_OPS.has(node[0])) out = joinSem(semanticOf(node[1]), semanticOf(node[2]))
    else if (!mayCarryBigint(node) && !NUMERIC_VALUE_OPS.has(node[0])) {
      const vt = valTypeOf(node) ?? closureCalleeKind(node)
      out = vt ? semKind(vt) : noBigintSemantic()
    }
    else if (isBigintOrigin(node)) out = semKind(VAL.BIGINT)
    else if (node[0] === '()' && typeof node[1] === 'string' &&
             (node[1] === 'BigInt' || node[1].startsWith('BigInt.')))
      out = semKind(VAL.BIGINT)
    else if (node[0] === '()' && calleeNameOf(node) && directCallBoundary(ctx, calleeNameOf(node))) {
      // The callee body's joined tail semantic once built (callee before
      // caller: a join whose arm is this call proves `definiteBigint` when
      // the callee's tails do), else the boundary's contract semantic.
      const calleeName = calleeNameOf(node)
      out = calleeBodyOf(calleeName)?.resultSemantic ?? directCallBoundary(ctx, calleeName).result.semantic
    }
    else if (summaryTagOf(summaryCore(summaryKind)) === SUMMARY_KIND.NUMBER)
      out = semKind(VAL.NUMBER, summaryHasTag(summaryKind, SUMMARY_KIND.NULLISH) || summaryHasTag(summaryKind, SUMMARY_KIND.ABSENT))
    else if (NUMERIC_VALUE_OPS.has(node[0])) {
      const operands = node.slice(1).filter(x => x !== undefined).map(semanticOf)
      const anyBig = operands.some(canBeBigint)
      const allBig = operands.length > 0 && operands.every(definiteBigint)
      // A self-referential def is BOTTOM on the first widening round. Do not
      // manufacture a Number member from that temporary lack of evidence;
      // the next round will classify it from the other concrete defs.
      if (operands.some(x => !semanticObserved(x))) out = semBottom()
      else if (allBig) out = semKind(VAL.BIGINT)
      else if (anyBig) out = packSemantic(
        BIGINT_KIND_BIT | bitOfKind(VAL.NUMBER),
        operands.every(x => semanticClosed(x)),
        false,
      )
      else out = semKind(VAL.NUMBER)
    } else if (NON_BIGINT_OPS.has(node[0])) {
      const vt = valTypeOf(node)
      out = semKind(vt || (node[0] === 'typeof' ? VAL.STRING : VAL.BOOL))
    } else {
      const census = censusMaybeUndefinedKind(node)
      const vt = valTypeOf(node) ?? closureCalleeKind(node)
      if (census) out = semKind(census, true)
      else if (vt) out = semKind(vt,
        vt === VAL.BIGINT && summary?.mayBeNullishExpr(node) === true)
      else out = semanticWithoutBigint(summaryKind) ?? semAll()
    }
    nodeSemantic.set(node, out)
    return out
  }

  // Semantic binding fixpoint. Definitions are body-local and joins widen;
  // recursive cycles with no seed remain BOTTOM and are opened after settle.
  let semanticChanged = true
  while (semanticChanged) {
    semanticChanged = false
    for (const [name, list] of bindings) {
      let next = params.has(name) ? semanticNames.get(name) : semBottom()
      for (const def of list) {
        const value = def[DEF_RHS] == null
          ? packSemantic(0, true, true)
          : semanticOf(def[DEF_RHS])
        next = joinSem(next, value)
      }
      const prev = semanticNames.get(name) || semBottom()
      if (!sameSem(prev, next)) { semanticNames.set(name, next); semanticChanged = true }
    }
    if (semanticChanged) nodeSemantic.clear()
  }
  for (const name of defs.keys()) {
    const sem = semanticNames.get(name)
    if (!semanticObserved(sem)) semanticNames.set(name, semanticFromRep(localReps?.get(name)))
    // The program summary is the kind authority. Preserve its BigInt tag and
    // its separate presence bit when the older provenance walk under-classifies
    // a checked storage read (for-of lowering is the canonical case), and its word
    // that a name holds none: a closure read from a table beside a BigInt's box.
    const sk = summary?.kindOf(name)
    if (summaryTagOf(sk ?? 0) === SUMMARY_KIND.BIGINT)
      semanticNames.set(name, semKind(VAL.BIGINT,
        summaryHasTag(sk, SUMMARY_KIND.NULLISH) || summaryHasTag(sk, SUMMARY_KIND.ABSENT)))
    else if (canBeBigint(semanticNames.get(name))) {
      const none = semanticWithoutBigint(sk ?? 0)
      if (none !== null) semanticNames.set(name, none)
    }
  }
  nodeSemantic.clear()

  // The carrier a call the plan names no direct callee for crosses in: a
  // closure's or closure set's contract, a builtin's is
  // raw (`BigInt(s)`: isBigintOrigin decides first; a typed array method
  // stays in the element domain, `.typed:reduce` normalizing its callback's
  // result), and a callee the summary cannot name (a parameter, a slot of an
  // unknown shape, a dynamic method), or whose contract names no carrier (a
  // wrapper hands back what its argument answered), returns through the closure
  // ABI's any slot: a possible BigInt crosses it boxed, and the caller reads a
  // box, never raw bits (`value | rhs()`, rhs a closure returning 4n).
  const typedReceiver = recv => valTypeOf(recv) === VAL.TYPED || summary?.valOfExpr(recv) === VAL.TYPED
  const callRep = node => {
    if (node[0] !== '()') return null
    if (typeof node[1] === 'string' && ctx.core.emit[node[1]] && !ctx.funcs.map.get(node[1])?.body) return null
    const contract = summary?.calleeContract(node), named = contract && contractRep(contract)
    if (named != null) return named
    if (!canBeBigint(semanticOf(node))) return null
    // An optional call (`recv?.reduce(…)`) joins its result with undefined:
    // the chain's lowering boxes a raw BigInt inside the successful arm
    // (emit/dispatch.js liftOptionalChain).
    const cm = callMember(node)
    return cm && cm[0] !== '?.' && typedReceiver(cm[1]) ? RAW_BIGINT : BOXED_BIGINT
  }

  // The carrier a written place takes: a name's own; a member's is its slot's or its accessor's, told by the
  // member alone, for what it reads back may be another value (`o.p = 7n` is 7n where the getter answers nothing).
  const placeRep = (at, of) => memberReceiver(at) != null ? memberStorageRep(ctx, at) : of(at)
  const currentOf = node => {
    const sem = semanticOf(node)
    if (excludesBigint(sem)) return NO_BIGINT
    if (typeof node === 'string') return globalCarrierOf(node) ?? currentNames.get(node) ?? provenance?.globalReps.get(node) ?? ANY_BIGINT
    if (!Array.isArray(node)) return ANY_BIGINT
    const cached = nodeCurrent.get(node)
    if (cached != null) return cached
    let out
    if (isBigintOrigin(node)) out = RAW_BIGINT
    else if (node[0] === '()' && calleeNameOf(node) && directCallBoundary(ctx, calleeNameOf(node)))
      out = directCallRep(calleeNameOf(node))
    else if (valueSource(node) !== node) out = placeRep(valueSource(node), currentOf)
    else {
      const recv = memberReceiver(node)
      const cm = callMember(node)
      if (recv != null) out = memberStorageRep(ctx, node)
      // Shape #6 layer 1: every STORAGE_READ_METHODS call (get/pop/shift/at),
      // not just 'get' — exprRep (solveBigintProvenance, above) already
      // recognizes the full set; this local carrier proof lagged behind it.
      else if (cm && STORAGE_READ_METHODS.has(cm[2])) out = BOXED_BIGINT
      else if (node[0] === '?:') {
        const a = node[2], b = node[3]
        if ((valTypeOf(a) === VAL.BIGINT && nullishArm(b)) || (valTypeOf(b) === VAL.BIGINT && nullishArm(a)))
          out = BOXED_BIGINT
        else out = joinRep(currentOf(a), currentOf(b))
      } else if (node[0] === '&&' || node[0] === '||' || node[0] === '??')
        out = joinRep(currentOf(node[1]), currentOf(node[2]))
      else if (node[0] === '()' && callRep(node) != null) out = callRep(node)
      else if (NUMERIC_VALUE_OPS.has(node[0]) && canBeBigint(sem)) out = RAW_BIGINT
      else if (definiteBigint(sem)) out = RAW_BIGINT
      else out = ANY_BIGINT
    }
    nodeCurrent.set(node, out)
    return out
  }
  // What a write takes in before it converts it: a compound assignment or a step stands for its own
  // result (collectDefs), a BigInt fresh from its operation; any other write takes its right side.
  const isComputed = def => def[DEF_RHS] === def[DEF_OWNER]
  const definedRep = def => !isComputed(def) ? currentOf(def[DEF_RHS]) : excludesBigint(semanticOf(def[DEF_RHS])) ? NO_BIGINT : RAW_BIGINT

  let representationChanged = true
  while (representationChanged) {
    representationChanged = false
    nodeCurrent.clear()
    for (const [name, list] of bindings) {
      let out = params.has(name) ? (currentNames.get(name) ?? ANY_BIGINT) : null
      for (const def of list) {
        const next = def[DEF_RHS] == null ? NO_BIGINT : definedRep(def)
        out = out == null ? next : joinRep(out, next)
      }
      out ??= ANY_BIGINT
      if (currentNames.get(name) !== out) { currentNames.set(name, out); representationChanged = true }
    }
  }
  nodeCurrent.clear()
  for (const [name, rep] of options.captures ?? []) {
    if (!semanticNames.has(name)) semanticNames.set(name, semanticFromRep(localReps?.get(name)))
    currentNames.set(name, rep)
  }
  for (const [name, sem] of semanticNames)
    targetNames.set(name, options.captures?.get(name) ?? targetRepFor(sem, currentNames.get(name) ?? ANY_BIGINT))

  const addEdge = (kind, source, target, _detail, host = false) => {
    const action = kind === 'return' ? returnEdgeAction(source, target) : edgeAction(source, target, host)
    if (action === REP_EDGE_REJECT) programPlanRecord(ctx).rejects++
    // KEEP is the default edge equation and needs no retained record. Canonical
    // storage contains only an actual normalization or unresolved obligation.
    if (action !== REP_EDGE_KEEP) edges.push(EDGE_KIND[kind], source, target, action)
    return action
  }

  // One insertion order for planned nodes, reused by every materialization pass.
  // Array iteration also visits nodes first planned while a pass is running.
  const plannedNodes = []
  const plannedOf = node => {
    const sem = semanticOf(node)
    if (excludesBigint(sem)) return NO_BIGINT
    if (typeof node === 'string') return targetNames.get(node) ?? provenance?.globalReps.get(node) ?? ANY_BIGINT
    if (!Array.isArray(node)) return ANY_BIGINT
    const cached = nodeTarget.get(node)
    if (cached != null) return cached
    let target, normalizedElsewhere = false
    if (node[0] === '()' && calleeNameOf(node) && directCallBoundary(ctx, calleeNameOf(node))) {
      target = directCallRep(calleeNameOf(node))
      normalizedElsewhere = true // the callee's return edges own this transition
    } else {
      const recv = memberReceiver(node)
      const cm = callMember(node)
      const written = MUTATE_OPS.has(node[0]) ? node[1] : null
      if (recv != null || written != null) {
        target = placeRep(written ?? node, plannedOf)
        normalizedElsewhere = true // the binding's or the storage's write edge owns the carrier
      // Shape #6 layer 1 (mirrors currentOf's identical fix above): the full
      // STORAGE_READ_METHODS set, not just 'get'.
      } else if (cm && STORAGE_READ_METHODS.has(cm[2])) {
        target = BOXED_BIGINT
        normalizedElsewhere = true
      } else target = targetRepFor(sem, currentOf(node))
    }
    nodeTarget.set(node, target)
    plannedNodes.push(node)
    if (node[0] === '?:') {
      addEdge('join-arm', plannedOf(node[2]), target, node)
      addEdge('join-arm', plannedOf(node[3]), target, node)
    } else if (node[0] === '&&' || node[0] === '||' || node[0] === '??') {
      addEdge('join-arm', plannedOf(node[1]), target, node)
      addEdge('join-arm', plannedOf(node[2]), target, node)
    } else {
      const current = currentOf(node)
      if (!normalizedElsewhere && current !== target) addEdge('result', current, target, node)
    }
    return target
  }

  const resultExprs = !Array.isArray(body) || body[0] !== '{}' ? [body] : returnExprs(body)
  let bodyResultSemantic = semBottom(), bodyResultCurrent = null
  for (const expr of resultExprs) if (expr != null) {
    bodyResultSemantic = joinSem(bodyResultSemantic, semanticOf(expr))
    const rep = currentOf(expr)
    bodyResultCurrent = bodyResultCurrent == null ? rep : joinRep(bodyResultCurrent, rep)
  }
  if (!semanticObserved(bodyResultSemantic) || definiteBigint(boundary.result.semantic) ||
      boundary.result.demand === BIGINT_DEMAND_TAG_REQUIRED)
    bodyResultSemantic = boundary.result.semantic
  bodyResultCurrent ??= ANY_BIGINT
  // The result's carrier is the contract's (the boundary's `claimed`): every
  // return tail converts to it once, whatever the tail's own producer. A
  // contract naming no carrier leaves the body's own walk under the
  // contract's rule: a closure, a dispatcher, an export or a value-used
  // function returns through an any slot (its callers unknown, or the host's
  // generic decode), so a tail that can be a BigInt boxes; a direct-only
  // function's tails keep their joined carrier. A result the ABI carries as
  // i32, a pointer or several lanes holds no BigInt lane.
  const anySlotResult = options.generic || boundary.covered === false || sig?.dispatcher === true
  const bodyResultTarget = sig?.results?.length === 1 && sig.results[0] === 'f64'
    ? boundary.result.claimed ?? (anySlotResult && canBeBigint(bodyResultSemantic)
      ? BOXED_BIGINT : targetRepFor(bodyResultSemantic, bodyResultCurrent))
    : NO_BIGINT

  const walkEdges = (node, root = false) => {
    if (!Array.isArray(node)) return
    const op = node[0]
    if (Array.isArray(op)) { for (let i = 0; i < node.length; i++) walkEdges(node[i]); return }
    if (!root && op === '=>') return
    if (op === '?:' || op === '&&' || op === '||' || op === '??') plannedOf(node)
    if (op === 'let' || op === 'const') {
      for (let i = 1; i < node.length; i++) {
        const decl = node[i]
        if (Array.isArray(decl) && decl[0] === '=' && typeof decl[1] === 'string')
          addEdge('binding-write', plannedOf(decl[2]), targetNames.get(decl[1]) ?? ANY_BIGINT, decl)
      }
    } else if (ASSIGN_OPS.has(op)) {
      if (typeof node[1] === 'string') {
        const source = op === '=' || CONDITIONAL_ASSIGN_OPS.has(op) ? node[2] : node
        addEdge('binding-write', plannedOf(source), targetNames.get(node[1]) ?? ANY_BIGINT, node)
      } else if (Array.isArray(node[1]) && (node[1][0] === '[]' || node[1][0] === '.')) {
        const rv = valTypeOf(node[1][1])
        addEdge('storage-write', plannedOf(node[2]), rv === VAL.TYPED ? RAW_BIGINT : BOXED_BIGINT, node)
      }
    } else if (op === 'return' && node[1] != null) {
      addEdge('return', plannedOf(node[1]), bodyResultTarget, node)
    } else if (op === '()') {
      const args = commaList(node[2])
      const calleeName = calleeNameOf(node)
      if (calleeName) {
        const callee = directCallBoundary(ctx, calleeName)
        if (callee) {
          for (let i = 0; i < args.length && i < callee.params.length; i++)
            addEdge('call-arg', plannedOf(args[i]), callee.params[i].target, node)
        }
        // A name no function or builtin answers holds a closure (or a host
        // function): its arguments cross the closure ABI's tagged slots,
        // whether the call reaches the body directly or through the table.
        else if (typeof node[1] === 'string' && !ctx.funcs.map.has(node[1]) && !ctx.core.emit[node[1]])
          for (const arg of args) addEdge('closure-arg', plannedOf(arg), BOXED_BIGINT, node)
      } else {
        // Generic closure/call_indirect slots are tagged-value positions.
        for (const arg of args) addEdge('closure-arg', plannedOf(arg), BOXED_BIGINT, node)
      }
      const cm = callMember(node)
      if (cm && (cm[2] === 'set' || cm[2] === 'add' || cm[2] === 'push' || cm[2] === 'unshift')) {
        const start = cm[2] === 'set' ? 1 : 0
        for (let i = start; i < args.length; i++) addEdge('storage-write', plannedOf(args[i]), BOXED_BIGINT, node)
      }
    } else if (op === '{}') {
      // The schema selects raw or tagged field storage. Retain each value's
      // emitted carrier so that either choice can normalize computed BigInts.
      for (let i = 1; i < node.length; i++)
        if (Array.isArray(node[i]) && node[i][0] === ':') plannedOf(node[i][2])
    } else if (op === '[') {
      // An array literal's elements are tagged slots as much as a push: a
      // computed BigInt element (`-5n`, `b - 6n`, a slot read) boxes on the
      // same storage-write edge, not only the bare literal and `BigInt(x)`
      // origins activeStorageSourceRep recognizes by syntax.
      for (let i = 1; i < node.length; i++)
        if (node[i] != null && !(Array.isArray(node[i]) && node[i][0] === '...')) addEdge('storage-write', plannedOf(node[i]), BOXED_BIGINT, node)
    }
    for (let i = 1; i < node.length; i++) walkEdges(node[i])
  }
  for (const write of defaultWrites(identity?.defaults)) walkEdges(write)
  walkEdges(body, true)

  // Expression-bodied functions have no explicit return node.
  if (!Array.isArray(body) || body[0] !== '{}')
    addEdge('return', plannedOf(body), bodyResultTarget, body)
  else {
    // Force all return expressions through plannedOf even when a transformed
    // body shape kept the return outside walkEdges' ordinary statement walk.
    for (const expr of returnExprs(body)) plannedOf(expr)
  }

  // Shape #6 layers 2+3: a storage READ always crosses the storage boundary
  // already boxed — the write side boxes unconditionally via
  // taggedStoredValue, a physical fact of the wire format, not a plan
  // decision — so a BOXED→BOXED edge sourced from one is ready BY
  // CONSTRUCTION, independent of whether any OTHER producer for this name
  // has materialized. Layer 2 is the STORAGE_READ_METHODS call shape
  // (`.get/.pop/.shift/.at`, currentOf/plannedOf's `cm` branch above); layer
  // 3 is the plain `[]`/`.member` read (currentOf/plannedOf's `recv` branch)
  // — both producers, same physical guarantee, one predicate.
  //
  // Ordinary array elements are tagged slots, including read-only literals
  // and synthetic destructuring arrays. Typed arrays retain their own carrier.
  const isTrackedStorage = recv => {
    if (Array.isArray(recv) && recv[0] === '[') return true
    const vt = valTypeOf(recv)
    if (vt === VAL.ARRAY || vt === VAL.TYPED) return true
    const settled = summary?.valOfExpr(recv)
    return settled === VAL.ARRAY || settled === VAL.TYPED || typeof recv === 'string' &&
      ((localStorage && localStorage.has(recv)) || (provenance && provenance.storage.has(recv)) ||
        (provenance && provenance.bigintTyped.has(recv)))
  }
  const isStorageReadProducer = node => {
    if (!Array.isArray(node)) return false
    // (a member slot has the carrier memberStorageRep names, whatever its receiver: raw where it holds
    // BigInts alone, tagged beside any other kind)
    if (memberReceiver(node) != null) return true
    const cm = callMember(node)
    return !!cm && STORAGE_READ_METHODS.has(cm[2]) && isTrackedStorage(cm[1])
  }

  // Generic closures and named function values enter through the uniform
  // boxed-value ABI. Treat a tagged-target param as a candidate before the
  // binding fixpoint, then publish closureBoxParams only if the stable entry or
  // complete body-def set proves every write normalizable. No candidate alone
  // becomes a representation fact.
  const closureBoxParams = new Set()
  // Boundaries are uncovered only for generic closures, exports, or named
  // functions used through the first-class value ABI. At body-plan time the
  // source-name address-taken Set is no longer carried, so recover the third case
  // from the frozen boundary plus the two exclusions.
  const valueAbiIdentity = boundary.covered === false && !options.generic && !isExported(ctx, identity)
  const valueAbiParamCandidates = new Set()
  if (options.generic || valueAbiIdentity) for (const [name, k] of params)
    if (targetNames.get(name) === BOXED_BIGINT) valueAbiParamCandidates.add(k)

  const materializedNames = new Set(options.captures?.keys())
  const exportedIdentity = isExported(ctx, identity)
  for (const [name, list] of bindings) {
    if (ctx.scope.globals?.has(name)) continue
    const paramIndex = params.get(name)
    if (paramIndex != null && boundary.covered !== true && !exportedIdentity && !valueAbiParamCandidates.has(paramIndex)) continue
    const target = targetNames.get(name) ?? ANY_BIGINT
    const ready = list.every(def => {
      if (def[DEF_RHS] == null) return true
      // Shape #6 layer 4: a compound-assignment def (`n >>= 7n`) is a valid
      // ready shape too, not just plain '=' and the conditional compounds —
      // NUMERIC_VALUE_OPS already covers the full arithmetic/bitwise compound
      // family (+=, -=, ..., >>=, ++, --) and currentOf already resolves
      // their BigInt-ness correctly (the RAW-result NUMERIC_VALUE_OPS branch,
      // above); only this readiness gate lagged behind. ++/-- now consult the
      // dedicated representationUnaryUpdateAction when local valTypeOf cannot
      // see a covered param's whole-program proof.
      const ownerOp = def[DEF_OWNER] && def[DEF_OWNER][0]
      if (ownerOp !== '=' && !CONDITIONAL_ASSIGN_OPS.has(ownerOp) && !NUMERIC_VALUE_OPS.has(ownerOp)) return false
      // Readiness is about the carrier the emitter produces before this
      // binding-write edge, not the expression's eventual planned target.
      // A fresh BigInt computation can target BOXED while still emitting raw
      // i64 bits; this edge is precisely where that RAW→BOX transition lives.
      // Shape #6 layers 2+3: a storage-read producer boxes on the wire by
      // physical construction (taggedStoredValue) — sourceReady lets a
      // BOXED→BOXED KEEP through without waiting on some OTHER producer's
      // own materialization to prove the same physical fact twice.
      return edgeMaterializable(definedRep(def), target, def[DEF_RHS], isStorageReadProducer(def[DEF_RHS]))
    })
    if (ready) materializedNames.add(name)
  }

  // A boundary boxes a parameter's BigInt ingress once the body can read the
  // tagged carrier: stable, or materialized through every write. Materialized
  // names grow below, so this is a step of that fixpoint, not a prelude.
  const hostBoxParams = new Set()
  const closureAbiIdentity = options.generic || valueAbiIdentity
  const boxParams = () => {
    let grew = false
    for (const [name, k] of params) {
      const ready = boundary.params[k]?.stable === true || materializedNames.has(name)
      if (!(ready && targetNames.get(name) === BOXED_BIGINT)) continue
      // Body writes can require a tagged binding even when its incoming value
      // crosses a numeric boundary. Only the settled i64 ingress can box host
      // BigInts; a numeric lane already supplies a valid Number carrier.
      const p = sig.params[k]
      if (exportedIdentity && !p.jsstring && (p.boundaryI64 || p.ptrKind != null) && !hostBoxParams.has(k)) {
        hostBoxParams.add(k); grew = true
      }
      if (closureAbiIdentity && !closureBoxParams.has(k)) { closureBoxParams.add(k); grew = true }
    }
    return grew
  }
  boxParams()

  const materializedJoins = new WeakSet()
  const emittedCandidate = whole => {
    // Match semanticOf/currentOf: discarded operands cannot erase readiness.
    const node = valueSource(whole)
    if (typeof node === 'string') {
      if (materializedNames.has(node)) return ((targetNames.get(node) ?? ANY_BIGINT) | PRODUCER_READY)
      const carrier = globalCarrierOf(node)
      if (carrier !== undefined) return carrier | PRODUCER_READY
      const k = params.get(node)
      if (k != null) {
        // Closure-forwarding slice: a param's boundary-level readiness is
        // `covered && stable` for an ordinary (named-function) boundary, but
        // a closure's boundary is ALWAYS `uncovered` (buildBodyData's own
        // `generic ⟹ uncovered` — the ABI is call_indirect-shaped regardless
        // of how many call sites are actually enumerable) — hostBoxParams/
        // closureBoxParams ARE that boundary's own readiness signal (the
        // SAME "boundaryReady" concept representationActiveMaterializedRep
        // already reads, just not yet threaded through this join/result
        // fixpoint), so a stable param the export/closure ingress already
        // proved tag-required is exactly as trustworthy as a covered+stable
        // one — same fact, different boundary shape.
        const boundaryReady = hostBoxParams.has(k) || closureBoxParams.has(k)
        if ((boundary.covered === true && boundary.params[k]?.stable === true) || boundaryReady)
          return ((targetNames.get(node) ?? ANY_BIGINT) | PRODUCER_READY)
      }
    }
    if (Array.isArray(node)) {
      if (materializedJoins.has(node)) return ((nodeTarget.get(node) ?? ANY_BIGINT) | PRODUCER_READY)
      if (isStorageReadProducer(node)) return (currentOf(whole) | PRODUCER_READY)
      if (node[0] === '()') {
        // A direct callee's contract names the carrier its return edges
        // convert to: the call is a ready producer of that carrier.
        const calleeName = calleeNameOf(node)
        const claim = calleeName ? directCallClaim(calleeName) : null
        if (claim != null) return (claim | PRODUCER_READY)
        // A closure's contract, or the closure ABI's any slot for a callee
        // the summary cannot name: the boxed carrier, ready by construction.
        const rep = callRep(node)
        if (rep === BOXED_BIGINT) return (rep | PRODUCER_READY)
      }
    }
    return currentOf(whole)
  }
  const definedCandidate = def => isComputed(def) ? definedRep(def) : emittedCandidate(def[DEF_RHS])
  // A definite-BigInt arithmetic result is a fresh raw i64 once its operands'
  // carriers are decided: an origin, a ready producer, a materialized name,
  // or the name this def writes (`value = value | rhs()`: the write is the
  // edge under decision, and a materialized `value` reads tagged through the
  // joint dispatch, which the raw result then boxes). Without this the
  // self-referencing def kept `value` unmaterialized, its reads untagged and
  // the OR ran on a box's bits.
  const freshBigintProducer = (node, name, names = materializedNames) => {
    if (!Array.isArray(node) || !NUMERIC_VALUE_OPS.has(node[0]) || !definiteBigint(semanticOf(node))) return false
    for (let i = 1; i < node.length; i++) {
      const operand = node[i]
      if (operand == null || isBigintOrigin(operand)) continue
      if (typeof operand === 'string') { if (operand === name || names.has(operand)) continue; return false }
      if (!Array.isArray(operand)) continue
      if ((emittedCandidate(operand) & PRODUCER_READY) || freshBigintProducer(operand, name, names)) continue
      return false
    }
    return true
  }
  // Copies can form a cycle through a reassigned parameter (m = n; n = m).
  // Prove the whole tagged component together: every other incoming value
  // must already have a materializable edge. Remove an unproven writer and
  // its dependents before publishing any carrier fact.
  const copies = new Map()
  for (const [name, list] of bindings) {
    if (materializedNames.has(name) || ctx.scope.globals?.has(name) || targetNames.get(name) !== BOXED_BIGINT) continue
    const k = params.get(name)
    if (k == null || boundary.covered === true || exportedIdentity || valueAbiParamCandidates.has(k)) copies.set(name, list)
  }
  for (let changed = true; changed;) {
    changed = false
    for (const [name, list] of copies) if (!list.every(def => {
      const rhs = def[DEF_RHS]
      if (rhs == null) return true
      const op = def[DEF_OWNER]?.[0]
      if (op !== '=' && !CONDITIONAL_ASSIGN_OPS.has(op) && !NUMERIC_VALUE_OPS.has(op)) return false
      if (typeof rhs === 'string' && copies.has(rhs)) return true
      if (freshBigintProducer(rhs, name, copies)) return true
      const source = definedCandidate(def)
      return edgeMaterializable(source & PRODUCER_REP, BOXED_BIGINT, rhs, !!(source & PRODUCER_READY))
    })) { copies.delete(name); changed = true }
  }
  for (const [name] of copies) materializedNames.add(name)
  // A join's own position — direct result expression, named-local RHS, or
  // any other operand — is irrelevant to whether it materializes: the plan
  // owns the join's carrier independent of where its value flows next (the
  // return/binding-write EDGE consumes whatever this fixpoint decides, it
  // does not gate it). Admitting resultExprs here is what lets a direct
  // `export let g = (flag) => flag ? 1n : 0` materialize the same way a
  // named-local `let value = flag ? 1n : 0; return value` already does.
  // Joins, census-shaped results and binding chains materialize each other:
  // a materialized join readies the binding it initializes, a materialized
  // parameter readies the joins it feeds. One fixpoint over all three.
  const joinArmsMaterializable = (node, target) => {
    const [armA, armB] = joinArms(node)
    const left = emittedCandidate(armA), right = emittedCandidate(armB)
    return edgeMaterializable(left & PRODUCER_REP, target, armA, !!(left & PRODUCER_READY)) &&
      edgeMaterializable(right & PRODUCER_REP, target, armB, !!(right & PRODUCER_READY))
  }
  let materializing = true
  while (materializing) {
    materializing = false
    let joinChanged = true
    while (joinChanged) {
      joinChanged = false
      for (const node of plannedNodes) {
        const planned = nodeTarget.get(node)
        if (materializedJoins.has(node) || !JOIN_OPS.has(node[0]) || planned !== BOXED_BIGINT) continue
        if (joinArmsMaterializable(node, planned)) {
          materializedJoins.add(node)
          joinChanged = true
          materializing = true
        }
      }
    }

    // Unary and binary numeric results share the join materialization set.
    // Each emitter computes its BigInt arm from raw bits and boxes it when
    // the plan requests a tagged result. Nested unary producers become ready
    // through this same fixpoint, like joins and their binding copies.
    for (const node of plannedNodes) {
      const target = nodeTarget.get(node)
      if (materializedJoins.has(node) || target !== BOXED_BIGINT) continue
      // The summary result channel outranks a stale expression-local union: an
      // exact BigInt return uses the raw result lane, and the static emitter does
      // not run the dynamic computed-result boxer.
      if (bodyResultTarget === RAW_BIGINT && definiteBigint(bodyResultSemantic) && resultExprs.includes(node)) continue
      const op = node[0]
      const maybeAbsentBigint = arg => {
        const kind = summary?.kindOfExpr(arg) ?? SUMMARY_KIND.NONE
        return ((valTypeOf(arg) ?? summary?.valOfExpr(arg)) === VAL.BIGINT ||
            summaryTagOf(summaryCore(kind)) === SUMMARY_KIND.BIGINT) &&
          (censusMaybeUndefinedKind(arg) === VAL.BIGINT || summary?.mayBeNullishExpr(arg) === true)
      }
      const sentinelUnary = (op === 'u-' || op === '~') && maybeAbsentBigint(node[1])
      // A unary result can feed another unary result: after the inner join,
      // its missing arm is Number, not absence. Plan that producer before
      // asking whether its tagged carrier is ready, as for binary operands.
      let taggedUnary = false
      if (op === 'u-' || op === '~') {
        plannedOf(node[1])
        const candidate = emittedCandidate(node[1])
        taggedUnary = canBeBigint(semanticOf(node[1])) &&
          (candidate & PRODUCER_READY) !== 0 && (candidate & PRODUCER_REP) === BOXED_BIGINT
      }
      const operands = [node[1], node[2]]
      const sentinelJoint = BIGINT_JOINT_BINARY_OPS.has(op) &&
        operands.some(maybeAbsentBigint) && operands.every(arg =>
          maybeAbsentBigint(arg) || definiteBigint(semanticOf(arg)) || excludesBigint(semanticOf(arg)))
      // A covered mixed Number/BigInt parameter is normalized to a tagged
      // carrier at entry. bigIntJointDispatch can therefore discriminate both
      // operands exactly and box only its BigInt result arm. This is the same
      // producer capability as the census-shaped joint case above, generalized
      // to every operand whose carrier is ready or whose domain is definite.
      const bothExactBigint = operands.every(arg =>
        (valTypeOf(arg) ?? summary?.valOfExpr(arg)) === VAL.BIGINT && !maybeAbsentBigint(arg))
      const taggedJoint = !bothExactBigint && BIGINT_JOINT_BINARY_OPS.has(op) && operands.every(arg => {
        const candidate = emittedCandidate(arg), sem = semanticOf(arg)
        return ((candidate & PRODUCER_READY) !== 0 && (candidate & PRODUCER_REP) === BOXED_BIGINT) || definiteBigint(sem) || excludesBigint(sem)
      }) && operands.some(arg => canBeBigint(semanticOf(arg)))
      if (!sentinelUnary && !taggedUnary && !sentinelJoint && !taggedJoint) continue
      materializedJoins.add(node)
      materializing = true
    }

    // Propagate every newly-materialized producer through plain-write binding
    // chains. This is a monotone fixpoint: a checked read can materialize `x`,
    // which can make `y = x` ready, which can in turn make a later `z = y`
    // ready. Restricting this pass to join/call spellings left those equivalent
    // chains with a boxed physical value in a raw-planned local.
    let namesChanged = true
    while (namesChanged) {
      namesChanged = false
      for (const [name, list] of bindings) {
        if (materializedNames.has(name) || ctx.scope.globals?.has(name)) continue
        const paramIndex = params.get(name)
        if (paramIndex != null && boundary.covered !== true && !exportedIdentity && !valueAbiParamCandidates.has(paramIndex)) continue
        if (!list.some(def => def[DEF_RHS] != null && (definedCandidate(def) & PRODUCER_READY))) continue
        const target = targetNames.get(name) ?? ANY_BIGINT
        if (list.every(def => {
          if (def[DEF_RHS] == null) return true
          // The same def shapes the first pass admits: a compound update
          // (`v += 1n`) reads the current carrier and writes a fresh raw result.
          const ownerOp = def[DEF_OWNER]?.[0]
          if (ownerOp !== '=' && !CONDITIONAL_ASSIGN_OPS.has(ownerOp) && !NUMERIC_VALUE_OPS.has(ownerOp)) return false
          const source = freshBigintProducer(def[DEF_RHS], name) ? (RAW_BIGINT | PRODUCER_READY) : definedCandidate(def)
          return edgeMaterializable(source & PRODUCER_REP, target, def[DEF_RHS], !!(source & PRODUCER_READY) || isStorageReadProducer(def[DEF_RHS]))
        })) {
          materializedNames.add(name)
          namesChanged = true
          materializing = true
        }
      }
    }
    if (boxParams()) materializing = true
  }

  // A join written to a binding that did not materialize (a parameter
  // outside the boundary's admission, a def the fixpoint could not ready)
  // takes that binding's raw carrier: its boxed arm unboxes, its raw arm
  // stays; when an arm cannot, the join stays unmaterialized. Boxing it
  // would hand the binding's raw reads a pointer. Decided once the fixpoint
  // has settled, since the binding's own readiness followed the join's.
  for (const [name, list] of bindings) {
    if (materializedNames.has(name) || ctx.scope.globals?.has(name)) continue
    for (const def of list) {
      const join = def[DEF_RHS]
      if (def[DEF_OWNER]?.[0] !== '=' || !Array.isArray(join) || !JOIN_OPS.has(join[0]) || nodeTarget.get(join) !== BOXED_BIGINT) continue
      if (joinArmsMaterializable(join, RAW_BIGINT)) { nodeTarget.set(join, RAW_BIGINT); materializedJoins.add(join) }
      else materializedJoins.delete(join)
    }
  }

  // The result edge is per tail: every return converts its tail to the
  // contract's carrier (representationReturnAction), so no readiness verdict
  // over the tails gates it; a tail the plan left open converts by tag.

  // Compact canonical node facts into one primitive-valued Map. The three
  // temporary caches above are build-time solver state and do not remain
  // reachable from the published plan.
  const nodeFacts = new Map()
  for (const node of plannedNodes) {
    const target = nodeTarget.get(node)
    const semantic = semanticOf(node)
    if (!canBeBigint(semantic)) continue
    const current = currentOf(node)
    nodeFacts.set(node, target | (current << 3) | (semantic << 6))
  }
  const packedSemantics = new Map()
  const keptCurrent = new Map(), keptTarget = new Map()
  for (const [name, semantic] of semanticNames) {
    if (!canBeBigint(semantic) && !options.captures?.has(name)) continue
    packedSemantics.set(name, semantic)
    keptCurrent.set(name, currentNames.get(name) ?? ANY_BIGINT)
    keptTarget.set(name, targetNames.get(name) ?? ANY_BIGINT)
  }
  const trivial = packedSemantics.size === 0 && nodeFacts.size === 0 && edges.length === 0

  return trivial ? {
    kind: 'body', identity, boundary, trivial: true,
    semanticNames: null, currentNames: null, targetNames: null, nodeFacts: null,
    materializedNames: null, hostBoxParams: null, closureBoxParams: null,
    materializedJoins: null,
    resultSemantic: bodyResultSemantic, resultTarget: bodyResultTarget, edges,
  } : {
    kind: 'body', identity, boundary, trivial: false,
    semanticNames: packedSemantics,
    currentNames: keptCurrent,
    targetNames: keptTarget,
    nodeFacts,
    materializedNames,
    hostBoxParams,
    closureBoxParams,
    materializedJoins,
    resultSemantic: bodyResultSemantic,
    resultTarget: bodyResultTarget,
    edges,
  }
}

export function mintRepresentationPlan(ctx, identity, sig, body, localReps, options = {}) {
  const program = programPlanRecord(ctx)
  if (program?.bigint === false) return program.emptyHandle
  const prior = ctx.plans.representations.get(identity)
  if (prior && ctx.plans.representationData.get(prior)?.body)
    throw new Error(`RepresentationPlan already published for ${identity?.name || '<anonymous>'}`)
  // Provenance and representation solve the same immutable definition set.
  // Keep its pairs across fixpoint rounds instead of rematerializing Map entries.
  const defs = collectDefs(body, sig?.params, identity?.defaults), bindings = [...defs]
  const localProvenance = options.generic && program.provenance
    ? deriveLocalProvenance(sig, body, localReps, program.provenance, ctx.summary?.at(identity), bindings)
    : null
  const planOptions = {
    ...options,
    provenance: program.provenance,
    localProvenance,
    localReps,
    defs,
    bindings,
  }
  const handle = ensureBoundary(ctx, identity, sig, planOptions)
  const record = ctx.plans.representationData.get(handle)
  if (sig && typeof sig === 'object') {
    ctx.plans.representations.set(sig, handle)
    if (sig.params) ctx.plans.representations.set(sig.params, handle)
  }
  // Closure-forwarding slice: the ACTIVE lookup key every ctx.func.current-
  // implicit accessor uses (representationReturnAction, representation
  // ActiveMaterializedRep, …) is whatever `ctx.func.current` actually holds
  // at emission time — for an ordinary function that IS `sig` (the same
  // object passed in above, verified: `sig === ctx.func.current` here,
  // since analyzeFuncForEmit mints while its own frame is active). A
  // closure's uniform call_indirect ABI shape (`closureSig(cb)`, module/
  // function.js) is a SEPARATE object from `repSig` (this call's own `sig`,
  // built to describe the closure's REAL params for the plan) — `sig`'s own
  // registration above therefore never matches `ctx.func.current` for a
  // closure, and representationReturnAction/representationActiveMaterialized
  // Rep have silently missed on every closure's own body ever since
  // hostBoxParams/closureBoxParams existed (dormant: nothing ever made a
  // closure's OWN result or a closureBoxParams-tagged param's consumer path
  // reachable before this slice — the closure-forwarding pin is the first
  // shape that exercises it). enterPreparedFunction restores the identical
  // ctx.func frame object this mint call runs inside (function-plan.js:
  // publishPreparedFunctionPlan captures `ctx.func` itself as the working
  // frame), so `ctx.func.current` at THIS instant is the exact object
  // identity emission will see later too — the missing key, added once,
  // covers every accessor uniformly instead of patching each one.
  if (ctx.func.current && ctx.func.current !== sig) ctx.plans.representations.set(ctx.func.current, handle)
  record.body = buildBodyData(ctx, identity, sig, body, localReps, boundaryDataOf(ctx, identity), planOptions)
  if (DBG_INVARIANTS) assertRepresentationPlan(ctx, handle)
  return handle
}

/** Debug invariant: every non-reject action maps into the target's allowed set. */
function assertRepresentationPlan(ctx, plan) {
  const record = ctx.plans.representationData.get(plan)
  if (record?.programEmpty) return true
  const data = record?.body
  if (!data) throw new Error('Invalid RepresentationPlan handle')
  for (let i = 0; i < data.edges.length; i += 4) {
    const kind = EDGE_KIND_NAME[data.edges[i]] || 'unknown'
    const source = data.edges[i + 1]
    const target = data.edges[i + 2]
    const action = data.edges[i + 3]
    if (!bigintRepIsClosed(target))
      throw new Error(`RepresentationPlan edge '${kind}' has an open target`)
    if (action === REP_EDGE_REJECT) continue
    const sourceBits = bigintRepBits(source)
    let outputBits = sourceBits
    if (action === REP_EDGE_BOX || action === REP_EDGE_HOST_BOX || action === REP_EDGE_TAG_BOX)
      outputBits = sourceBits === BIGINT_REP_NONE ? BIGINT_REP_NONE : BIGINT_REP_BOXED
    else if (action === REP_EDGE_UNBOX)
      outputBits = sourceBits === BIGINT_REP_NONE ? BIGINT_REP_NONE : BIGINT_REP_RAW
    if ((outputBits & ~bigintRepBits(target)) !== 0)
      throw new Error(`RepresentationPlan edge '${kind}' action ${action} violates target representation`)
  }
  return true
}
