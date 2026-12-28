/**
 * Complete active-function analysis/emission record.
 *
 * The record is replaced as one authority at every real function boundary;
 * nested emitters restore the previous record by identity, never by copying a
 * selected field list. Flow scopes inside one function still mutate fields on
 * the active record deliberately.
 *
 * typedElem/typedLen/lenBoundOf live here too: they are function-local
 * representation facts, not program-wide type state. A boundary therefore
 * swaps them by the same record identity as locals, reps, refinements, and
 * emission flags; no parallel ambient save/restore authority exists.
 *
 * A collection most bodies never write starts as null and is created by its
 * first writer (`??=`); every reader tolerates null. Only `locals`, `boxed`,
 * the control `stack` and the flow-value overlay, which nearly every body
 * writes, are allocated with the record: a frame is entered once per
 * function analysis, once per function emission and once per closure, and the
 * self-compile enters ten thousand of them.
 */
import { PTR } from '../../layout.js'
export function createActiveFunction({
  sig = null,
  body = null,
  directClosures = null,
  exported = false,
  moduleScope = false,
  writtenElsewhere = null,
  closure = false,
} = {}, uniq = 0) {
  return {
    current: sig,
    loopRewinds: null,    // labels of this function's loops granted a per-iteration rewind (emit/control-flow.js), published under its WAT name once emitted (publishLoopRewinds)
    loopCompacts: null,   // the labels of its loops that compact what they keep in place (optimize/loop-compact.js), published beside
    loopLogs: null,       // those of them whose walk takes the escape log as roots (emit/control-flow.js logScope)
    body,
    exported: !!exported,
    atModuleScope: !!moduleScope,
    writtenElsewhere,    // the names its code declares that other code writes: the module's, a function's or a closure's writes of them (wat/assemble/start-fn.js); null for a function
    closure: !!closure,  // a closure body's frame (closure-emit.js), entered for its analysis and again for its emission
    freshObjects: null,  // frame-census literal origins; no reset save for direct field writes

    locals: new Map(),
    localReps: null,
    typedElem: null,
    typedLen: null,
    lenBoundOf: null,
    boxed: new Map(),
    cellTypes: null,
    cellScope: null,     // what the marks of its cells name them within (ir/mem-alias.js markCell)
    flatObjects: null,
    fieldCaches: null,   // cse temp → the field read it holds (compile/cse-load.js); a push rebinds the field
    cacheGuards: null,   // `$temp` of a field cache → what its read does besides the load, kept where nothing reads the cache (emit-func.js dropUnreadFieldCaches)
    projectedCursors: null, // raw cursors present because their next statement projects them (analyze/ptr-eligibility.js)
    sliceViews: null,
    arrayViews: null,
    restView: null,
    leanHashLocals: null,
    i32HashLocals: null,
    leanHashDomains: null,
    preboxed: null,
    preboxInits: null,

    stack: [],
    uniq,                // the number of the next name it mints (enterActiveFunction)
    inTry: false,
    releaseDepth: 0,     // released loops around the code being emitted (emit/control-flow.js iterationRelease)
    logDepth: 0,         // compacting loops around it, each the escape log's scope (emit/control-flow.js logScope)
    releases: null,      // each release of its loops by the local its floor is kept in (emit/control-flow.js iterationRelease)
    logScopes: null,     // each compacting loop's scope of the log by the local its base is kept in (emit/control-flow.js logScope)
    declInit: null,      // the initializer a declarator emits next (emit/dispatch.js): a typed constructor takes the plan's marks off it, `noFill` (plan/read-buffers.js) and `own` (plan/guard-views.js)
    arrowBinding: null,  // the binding whose initializer, an arrow, is emitted next: closure.make's `self`
    finallyStack: null,
    pendingLabel: null,
    refinements: null,
    boundsMotion: false, // emission produced loop-owned load metadata; a traversal demand, never a load proof
    versioned: null,      // Set<loop body> already typed-bounds versioned under this frame
    flowValBlocked: null,

    repsFrozen: false,
    p1Predicted: null,
    localValTypesOverlay: new Map(),
    localTypedElemsOverlay: null,
    heldRegexes: null,        // a temporary that holds a regex → its literal (emit/shared.js copyReceiverFacts)
    externalFieldRefs: null,  // captured host owners of staged container reads; only a store writes them back
    stagedBindings: null,     // a staged receiver's temp → the binding it was read from; a grown store rebinds both

    closureAux: null,
    directClosures,
    zeroInitSeen: null,
    maybeNullish: null,
    numShadow: null,
    bigintLocals: null,
    boxedResult: false,
    bitsResult: false,   // whether its result is a BigInt's bits (summary/contract.js, ir/bigint.js)
    valResult: null,
    valResultMayBeUndefined: false,

    charDecomp: null,
    unitNames: null,     // the names whose units the body reads (`x.charCodeAt(i)`), once asked (abi/string.js readsUnits)
    stringDecls: null,   // a string local never written again → the places its declarations left for its decomposition (emit/dispatch.js emitDecl)
    charDecompGlobals: false,
    concatBufs: null,
    lenHoist: null,
    collCursors: null,   // a Set's or a Map's for…of cursors by id → their locals (module/collection.js `__coll_next`)
    collSlots: null,     // a statement's Set or Map slot by id → its locals (module/collection.js `__slot_open`)
    cursorKeys: null,    // a binding of a walked entry's key → its cursor's id (emit/dispatch.js emitDecl)
    slotReads: null,     // a fused read-modify-write's old-value temp → the read it stands for (compile/slot-update.js)
    hoistTempDefs: null,

    // Expression-dispatch scopes. They are fields rather than module globals so
    // recursive emission remains explicit and function-local.
    _expect: null,
    _schemaSpecSlow: false,
    _selfAccumConcat: null,
    _wrap: null,
  }
}

/** Install a complete active record and return the displaced record. It numbers its names on from the
 *  displaced one's, and the session's numbers prepare's and the plan's: a name the tree brings in later (a
 *  callback's own, spliced into the walk that calls it) is never one the emitter has minted for its own use.
 *  A frame no code of the program stands in, a runtime helper's, counts from 0. */
export function enterActiveFunction(ctx, options, uniq = ctx.func.uniq) {
  const previous = ctx.func
  ctx.func = createActiveFunction(options, uniq)
  return previous
}

/** Restore a record previously returned by enterActiveFunction(). */
export function restoreActiveFunction(ctx, previous) {
  ctx.func = previous
}

/** The number of a new name of the current frame. */
export function freshEmitId(ctx) {
  return ctx.func.uniq++
}

/** Register one local on the current EmitFrame. */
export function declareLocal(ctx, name, type) {
  ctx.func.locals.set(name, type)
  return name
}

/** Debug/test predicate for the post-compile inactive session record.
 *
 *  Asserts every constructor field except `uniq` by name: overlays
 *  (localValTypesOverlay/localTypedElemsOverlay — flow-state.js's scoped
 *  fields), refinements, prediction state (p1Predicted), try/finally state
 *  (inTry/finallyStack), emission flags (repsFrozen/boxedResult
 *  plus the expression-dispatch scopes _expect/
 *  _selfAccumConcat/_schemaSpecSlow/_wrap), and the typedElem/typedLen/lenBoundOf
 *  facts owned directly by the record. Adding state to ActiveFunction
 *  requires deciding and pinning its inactive value here rather than
 *  silently widening the gap between this predicate and a true "record
 *  fully restored" claim.
 *
 *  `uniq` is deliberately NOT checked against 0: it's a shared synthetic-name
 *  counter, and some post-analysis passes (boundary-wrapper synthesis) mint
 *  names off the session frame's own counter after every real function has
 *  restored it — a real, intentional session-frame write, not a leak (unlike
 *  the fields checked below, which have no legitimate post-compile use at
 *  all). */
export function isInactiveFunction(ctx) {
  const frame = ctx.func
  const emptyMap = value => value instanceof Map && value.size === 0
  // A lazily created collection is inactive while unallocated; once its
  // first writer created it, the record is no longer the session frame.
  const unallocated = value => value === null
  return frame.current === null && frame.body === null && frame.exported === false &&
    frame.atModuleScope === false && frame.writtenElsewhere === null && frame.closure === false && frame.freshObjects === null && emptyMap(frame.locals) && frame.localReps === null &&
    frame.typedElem === null && frame.typedLen === null &&
    frame.lenBoundOf === null &&
    emptyMap(frame.boxed) &&
    unallocated(frame.cellTypes) && unallocated(frame.flatObjects) &&
    unallocated(frame.sliceViews) && unallocated(frame.arrayViews) && frame.restView === null && unallocated(frame.leanHashLocals) && unallocated(frame.i32HashLocals) &&
    unallocated(frame.leanHashDomains) && unallocated(frame.preboxed) && frame.preboxInits === null &&
    Array.isArray(frame.stack) && frame.stack.length === 0 && frame.inTry === false &&
    frame.finallyStack === null && frame.pendingLabel === null && unallocated(frame.refinements) && !frame.boundsMotion &&
    frame.flowValBlocked === null && frame.repsFrozen === false && unallocated(frame.p1Predicted) &&
    emptyMap(frame.localValTypesOverlay) && frame.localTypedElemsOverlay === null && unallocated(frame.heldRegexes) && frame.externalFieldRefs === null && frame.stagedBindings === null &&
    unallocated(frame.closureAux) && frame.directClosures === null && unallocated(frame.zeroInitSeen) &&
    unallocated(frame.maybeNullish) && unallocated(frame.numShadow) && unallocated(frame.bigintLocals) &&
    frame.boxedResult === false && frame.bitsResult === false && frame.valResult === null &&
    frame.charDecomp === null && frame.unitNames === null && frame.stringDecls === null && frame.charDecompGlobals === false && frame.concatBufs === null &&
    frame.lenHoist === null && frame.hoistTempDefs === null &&
    frame._expect === null &&
    frame._schemaSpecSlow === false && frame._selfAccumConcat === null && frame._wrap === null
}

/** Hand the frame's rewound loop labels to the module pass (optimize/loop-rewind.js)
 *  under the function's WAT name, once the body is emitted: loop labels count
 *  from zero in every function, so the name is the other half of a loop's identity. */
// The pointer tag of a raw local's kind (reps.js VAL → layout.js PTR, as
// ir/pointers.js valKindToPtr maps them; named here, not imported, since that
// module reaches ctx.js, which reaches this one).
const RAW_TAG = { array: PTR.ARRAY, object: PTR.OBJECT, set: PTR.SET, map: PTR.MAP, closure: PTR.CLOSURE, typed: PTR.TYPED, buffer: PTR.BUFFER, date: PTR.OBJECT, regex: PTR.OBJECT }

export function publishLoopRewinds(ctx, name, inBits) {
  const labels = ctx.func.loopRewinds
  if (labels?.size) (ctx.plans.rewindLoopLabels ??= new Map()).set(`$${name}`, labels)
  // A compacting loop's roots beside the function's f64 locals (which the pass
  // reads off the header): the locals holding a raw address, each by its
  // kind and layout (reps.js ptrKind/ptrAux; a closure's by the table index emission minted for the local, which
  // ir/vars.js boxes it by). One whose
  // layout is unknown (an object of no settled schema, a closure of no one function) declines the function's loops.
  // And the locals holding the cell of a binding closures share (ir/vars.js boxedAddr: the
  // function's own, or one it captured), each with whether its cell holds a value or an i32
  // (`cellTypes`): the binding's value lies in the cell, which no other root of the loop may name.
  // Last, what holds a BigInt's bits (`inBits`, ir/bigint.js localsInBits), which may spell any block's box: no root.
  const compacts = ctx.func.loopCompacts
  if (!compacts?.size) return
  const raw = []
  for (const [nm, rep] of ctx.func.localReps ?? []) {
    if (rep?.ptrKind == null || ctx.func.boxed?.has(nm)) continue
    const tag = RAW_TAG[rep.ptrKind]
    const aux = rep.ptrAux ?? (rep.ptrKind === 'object' ? rep.schemaId : rep.ptrKind === 'closure' ? ctx.func.closureAux?.get(nm) ?? null : rep.ptrKind === 'typed' ? null : 0)
    if (tag == null || aux == null) return
    // a local of a schema an array carries inline may name an element of one (analyze/struct-inline.js),
    // its cells inside the array's, no header before them to read: a loop it is live at does not compact
    raw.push([`$${nm}`, tag, aux, rep.ptrKind === 'object' && !!ctx.schema.inlineArray?.has(aux)])
  }
  const cells = [], bits = inBits()
  for (const [nm, cell] of ctx.func.boxed ?? []) cells.push([`$${cell}`, ctx.func.cellTypes?.has(nm) || bits?.has(`$${nm}`) ? 0 : 1])
  ;(ctx.plans.compactLoopLabels ??= new Map()).set(`$${name}`, { labels: new Set(compacts), raw, cells, bits, logs: new Set(ctx.func.loopLogs ?? []) })
}
