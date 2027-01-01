/**
 * The optimizer's order: every pass, one entry each, in the order they run. The
 * four sequences are walks of this table: the module stage
 * (wat/assemble/optimize-module.js, around the function walk), each function's
 * passes (driver.js optimizeFunc), link's passes on the tape (link/index.js) and
 * the tail around watr (watr-tail.js). Each binds a runner to every entry of its
 * stage (`stage`) and walks them as listed; none holds an order of its own.
 *
 * A stage's runners are a list of `[id, runner]` in the table's order, written
 * where the stage is, and its walk is a loop of its own over that list:
 *   for (let i = 0; i < STEPS.length; i++) if (on(STEPS[i], cfg)) RUN[i][1](x, cfg, facts, st)
 * The form is the one jz compiles well, the compiler being compiled by jz too.
 * Measured on the hosted compiler, against the sequences written out by hand:
 * - The runners a record keyed by step name, called by a walk the stages
 *   share: 9.5% more bytes, 9% slower. A step is named after its flag, and a
 *   field of that name in any record gave every read of the flag off the config,
 *   the compiler over, an inline cache (4,123 sites more).
 * - Lists of pairs, collected into a Map and called off a list `stage` made:
 *   3.8% and 3%. The runners were closures of unknown use, and 1,542 closures
 *   more were with them (the comparators and predicates the passes hand
 *   `sort`, `some`, `filter`).
 * - This form, each runner read off its own list where it is called: 2.1% and
 *   1.3%, the cost of 123 calls through a list.
 * So: no record keyed by a step's name (an entry's `after` is a list of pairs
 * as well), no list of runners made from another, no walk shared by stages.
 *
 * An entry:
 *   id     the step, the runner's key (`pass.role` where one pass runs twice)
 *   at     its stage: 'module', 'func' (each function, the module's `optimizeFuncs`
 *          step), 'globalPtr' and 'globalLoads' (each function, their module
 *          steps), 'link', 'bodies' (each function on the tape, link's `bodies`),
 *          'tail'; a stage's entries follow the step that walks them
 *   on     the flags it runs under, all of them: `x` unless cfg.x is false, `+x`
 *          where it is true, `?x` where truthy, `!x` where falsy; `a|b` either
 *   after  the steps it follows where both run, each with why (`[step, why]`, a Map
 *          once loaded); `first` and `last`,
 *          before or after every other step of its stage but those it follows
 *   takes  what it reads beyond its IR: the compile's facts (optimize-module.js
 *          passFacts, link's and the tail's facts) and what an earlier step made
 *   makes  what it adds to them, or hands the steps after it in its function
 *   reads  the marks the emitter leaves on IR nodes (a property of the node's
 *          array, or a side table keyed by the node) that it reads
 *          Of a 'tail' step also `lives`, which every local keeps until a step drops it: it holds the values
 *          of its own name alone. A step reads it that asks what a local's writes leave in it: its interval,
 *          the number of its value, the counter it steps, whether nothing else writes it. Joining two
 *          locals whose values are never held at once drops it, so it comes behind all of them.
 *          And `exact`: a conversion to a word stands as the one form that says what it computes of every
 *          number, until the lowering (optimize/to-int32.js) writes it as the target runs it fastest.
 *   drops  the marks it loses, rebuilding a node that carried one without it
 *          (measured, 2026-11-12: every bench case at three levels, the examples
 *          and the phase-4 review's features; other code may lose more)
 *   lost   the marks it reads that a step before it drops: it acts on those left
 *   own    of a 'tail' step: it reads and writes one function at a time, and of the rest of the
 *          module what each call does and the globals' declarations alone, so a stretch of such
 *          steps takes the functions in any order, over threads in a large program (src/threads)
 *
 * `checkOrder` holds the table to it (test/pass-table.js): a step after the
 * steps it follows, after the step that makes what it takes, each walked stage's
 * entries together behind the step that walks them, and no step that drops a
 * mark between the emitter and a reader of it unless the reader lists the mark
 * as `lost`. What a step takes and makes is held as it runs: under
 * JZ_DEBUG_INVARIANTS the suite fails a step that reads a fact of the compile
 * its entry does not take, or writes one it does not make (test/_facts-guard.js,
 * which wraps the runners in the stages' lists).
 * The marks a step drops are a measurement, held by nothing.
 *
 * @module optimize/pass-table
 */

const P = (id, at, on, more) => ({ id, at, on: on || '', after: [], first: false, last: false, takes: '', makes: '', reads: '', drops: '', lost: '', why: '', own: false, ...more })

const own = true
export const PASSES = [
  // -- module, before the function walk ---------------------------------------------------------------
  P('dropStaticRoots', 'module', '', { takes: 'staticData exports globals' }),
  P('staticArrays', 'module', 'staticArrays', { takes: 'staticData exports globals', why: 'reads the reads of a binding as emitted, before a pass stages them in locals' }),
  P('staticScratch', 'module', 'staticScratch', {
    after: [['dropStaticRoots', 'a binding whose root line went is written once, at its declaration']],
    takes: 'staticData shared exports globals globalTypes consts userGlobals callsNothing', why: 'reads the accesses as emitted, before a pass stages their bases in locals' }),
  P('specializeMkptr', 'module', 'specializeMkptr', { reads: 'schemaSid' }),
  P('hoistGlobalPtr', 'module', 'hoistGlobalPtrOffset|hoistLoopGlobalPtrOffset', { takes: 'globalValTypes', makes: 'stableGlobals effects' }),
  P('hoistGlobalPtrOffset', 'globalPtr', 'hoistGlobalPtrOffset', { takes: 'stableGlobals viewGlobals effects', makes: 'snapshots', why: 'before promoteGlobals hides global.get' }),
  P('hoistLoopGlobalPtrOffset', 'globalPtr', 'hoistLoopGlobalPtrOffset', {
    after: [['hoistGlobalPtrOffset', 'shares its function-entry snapshots']], takes: 'stableGlobals viewGlobals effects snapshots' }),
  P('pureFuncMap', 'module', '+vectorizeLaneLocal', { makes: 'pureFuncMap', why: 'the pure functions the lane lift may inline, as clean scalar bodies' }),
  P('inlinePureFns', 'module', '+vectorizeLaneLocal +inlinePureFns', { takes: 'pureFuncMap', why: 'the vectorizer sees the callee arithmetic' }),
  P('dvArmFns', 'module', '', { takes: 'constFnArrays', makes: 'dvArmFns', why: 'a function pass cannot see its siblings' }),
  P('optimizeFuncs', 'module', '', { makes: 'effects vectorized loopVerdicts', why: 'each function by the func entries below, what each call does known; a kept function\'s lift handed back with it' }),
  // -- each function --------------------------------------------------------------------------------------
  P('holdWordNumbers', 'func', 'fusedRewrite', { first: true, reads: 'wordOf', why: 'a word local only float code reads holds its number', drops: 'irange' }),
  P('promoteCells', 'func', 'promoteCells', {
    first: true, after: [['holdWordNumbers', 'by the marks, first']], why: 'before every pass that reads locals: a cell no closure took is one of them' }),
  P('nanCanon', 'func', 'nanCanon', { why: 'before the lifts read the sums: a canon only arithmetic reads is its value' }),
  P('hoistPtrType', 'func', 'hoistPtrType', { why: 'its locals the fused walk sees in their final form' }),
  P('hoistInvariantPtrOffset', 'func', 'hoistInvariantPtrOffset', { takes: 'effects' }),
  P('hoistPtrOffset', 'func', 'hoistInvariantPtrOffset', { after: [['hoistInvariantPtrOffset', 'the loop-invariant offsets first']], takes: 'effects' }),
  P('narrowLoopBound', 'func', 'narrowLoopBound', { why: 'the snapped i32 bound is a hoistable subtree for the LICM after it', drops: 'irange' }),
  P('hoistInvariantLoop', 'func', 'hoistInvariantLoop', {
    after: [['narrowLoopBound', 'the snapped bound is a hard-op subtree an outer loop lifts']],
    takes: 'freshTypedGlobals presentTypedGlobals typedGlobalBytes viewGlobals effects', reads: 'boundsOwner mem', why: 'the raw ToInt32, offset and arithmetic shapes, before the fused walk', drops: 'schemaSid irange provenWord' }),
  P('fusedRewrite', 'func', 'fusedRewrite', {
    after: [['hoistPtrType', 'its locals in their final form'], ['hoistInvariantLoop', 'the raw shapes it folds are hoisted first']],
    takes: 'hasBigint loweringLinks', reads: 'loweringLinks rest0', drops: 'schemaSid irange unsigned' }),
  P('unswitchStringRepLoop', 'func', '+unswitchStringRepLoop', { takes: 'fewFuncs', drops: 'irange' }),
  P('shiftRemainder', 'func', 'shiftRemainder', { after: [['fusedRewrite', 'the quotient and its scaling are in their i32 form']], drops: 'irange' }),
  P('boolConvertToSelect', 'func', '+boolConvertToSelect'),
  P('hoistAddrBase', 'func', 'hoistAddrBase', { drops: 'irange' }),
  P('hoistInvariantLoop.late', 'func', 'hoistInvariantLoop', {
    after: [['hoistAddrBase', 'the cell loads it stages'], ['fusedRewrite', 'idempotent, at the second maturity point']],
    takes: 'freshTypedGlobals presentTypedGlobals typedGlobalBytes viewGlobals effects', reads: 'boundsOwner mem' }),
  P('forwardStores', 'func', 'forwardStores', {
    after: [['hoistAddrBase', 'after the address hoists: a chained kernel\'s out-parameter results stay in the locals that staged them'], ['hoistPtrOffset', 'the same']],
    takes: 'effects', reads: 'mem', drops: 'irange presentNumRead' }),
  P('sinkStores', 'func', '+sinkStores', { after: [['forwardStores', 'on what forwarding left']], takes: 'effects', reads: 'mem' }),
  P('earlyStores', 'func', '+earlyStores', { after: [['forwardStores', 'on the stores forwarding kept']], takes: 'effects' }),
  P('promoteGlobals', 'func', 'promoteGlobals', {
    after: [['hoistGlobalPtrOffset', 'the global pointer hoists read global.get, which this hides'], ['hoistLoopGlobalPtrOffset', 'the same']],
    takes: 'globalRefTypes effects' }),
  P('unswitchTypedParamLoop', 'func', '+vectorizeLaneLocal unswitchTypedParamLoop', { takes: 'f16' }),
  P('vectorizeLaneLocal', 'func', '+vectorizeLaneLocal', {
    after: [['nanCanon', 'the lifts read the sums, a canon only arithmetic reads gone'], ['pureFuncMap', 'its inline candidates']],
    takes: 'pureFuncMap loweringLinks typedView shared warn effects globals exports freshTypedGlobals', reads: 'loweringLinks cold', makes: 'vectorized loopVerdicts', drops: 'loweringLinks irange mem' }),
  P('foldV128Memargs', 'func', '+vectorizeLaneLocal', { after: [['vectorizeLaneLocal', 'the v128 memargs it made'], ['fusedRewrite', 'whose memarg fold ran before the lift']] }),
  P('guardedUpdate', 'func', '+guardedUpdate', { after: [['vectorizeLaneLocal', 'the vectorizer reads a conditional update in its branch form']], drops: 'irange' }),
  P('typedDecode', 'func', '+typedDecode', { after: [['unswitchTypedParamLoop', 'the accesses it left to the helpers'], ['vectorizeLaneLocal', 'the same']], takes: 'resizable', drops: 'irange' }),
  P('devirtFnArrays', 'func', 'devirtFnArrays', {
    takes: 'hasFnArrays constFnArrays dvArmFns staticArrs arrResized nameEscapes', reads: 'dvArr dvOpen dvKey dvKeyed',
    why: 'the table\'s candidates fill only when module init emits, after the bodies', drops: 'dvArr' }),
  P('devirtSchemaReads', 'func', 'devirtSchemaReads', { takes: 'hasSchemas schemas schemasByProp fieldKind slotBits includes icSite', reads: 'dvProp dvObject', lost: 'dvProp dvObject', drops: 'dvProp dvObject' }),
  P('lowerToInt32Tails', 'func', 'fusedRewrite inlineToNum', {
    after: [['vectorizeLaneLocal', 'the lift reads the exact conversion as the kernel call'], ['devirtFnArrays', 'the devirtualizations read emit\'s marks'], ['devirtSchemaReads', 'the same']] }),
  P('specializeLoops', 'func', 'intNarrow +specializeLoops', {
    after: [['lowerToInt32Tails', 'the loops specialized on reads that hit, after the conversion\'s tail']],
    reads: 'checkedNumRead holeNumRead presentHit slowElse checkedTwin boundsSnapshot irange presentNumRead', makes: 'copies plan', lost: 'checkedNumRead checkedTwin boundsSnapshot irange presentNumRead' }),
  P('narrowInts', 'func', 'intNarrow', { after: [['specializeLoops', 'integer registers over its copies']], takes: 'copies plan', reads: 'provenWord wordOf numHull irange presentNumRead cold', drops: 'loweringLinks irange unsigned presentNumRead cold checkedTwin checkedNumRead provenWord', lost: 'provenWord irange presentNumRead cold' }),
  P('mergeAliases', 'func', 'intNarrow +specializeLoops', { after: [['narrowInts', 'a copy\'s numbers as the integer pass left them: what was a conversion of a present value is the value']], takes: 'copies' }),
  P('combineGuards', 'func', 'intNarrow combineGuards', { after: [['narrowInts', 'over the integers: the guards of the copies']], takes: 'copies', reads: 'irange presentNumRead', lost: 'irange presentNumRead' }),
  P('narrowWrappedWords', 'func', 'intNarrow wrappedWords', { after: [['narrowInts', 'a wide integer read only for its low word'], ['combineGuards', 'whose tests of a wide index leave its low word alone read']], makes: 'wrapped', drops: 'loweringLinks cold' }),
  P('refoldMemargs', 'func', 'intNarrow wrappedWords', { after: [['narrowWrappedWords', 'the addresses it narrowed']], takes: 'wrapped', reads: 'rest0' }),
  P('liftCopies', 'func', '+vectorizeLaneLocal specializeLoops', { after: [['narrowWrappedWords', 'the copies as the guards and the words leave them']], takes: 'copies pureFuncMap typedView shared warn effects globals exports freshTypedGlobals', reads: 'cold', makes: 'vectorized loopVerdicts', drops: 'irange mem', lost: 'cold' }),
  P('wideAccumulator', 'func', '+wideAccumulator', { after: [['narrowInts', 'stronger signed-word proofs run first']], drops: 'irange loopState' }),
  P('narrowFloat32', 'func', 'narrowFloat32', { after: [['vectorizeLaneLocal', 'after the lane lift'], ['devirtFnArrays', 'and the devirtualizations, whose marks its copied nodes keep'], ['devirtSchemaReads', 'the same'], ['narrowInts', 'single-precision locals after the integer registers']], reads: 'irange presentNumRead', drops: 'loweringLinks presentNumRead', lost: 'irange presentNumRead' }),
  P('recursionLoops', 'func', '+recursionLoops', { after: [['narrowInts', 'a sum of words is an i32.add only as narrowed']] }),
  P('recursionUnroll', 'func', '+recursionUnroll', {
    after: [['narrowInts', 'its budget reads the body as it will be emitted'], ['recursionLoops', 'a tail call that stayed one would leave the function whole']], takes: 'effects compactLoopLabels' }),
  P('foldLoadCasts', 'func', 'fusedRewrite', { after: [['specializeLoops', 'the copies read hit elements bare']], drops: 'schemaSid' }),
  P('reuseLoads', 'func', '+reuseLoads', { after: [['forwardStores', 'after every pass that places loads'], ['specializeLoops', 'the same']], takes: 'effects', reads: 'mem', lost: 'mem', drops: 'unsigned presentNumRead wrapSafe cellI32' }),
  P('narrowByteLoads', 'func', '+reuseLoads', { after: [['reuseLoads', 'a part of a word read alone, the narrow load of it']] }),
  P('propagateConstants', 'func', 'propagateConstants', {
    after: [['forwardStores', 'the temporaries its forwarded loads read'], ['specializeLoops', 'each copy\'s own'], ['narrowInts', 'the constants of the integer registers']] }),
  P('settledTests', 'func', 'settledTests', { after: [['combineGuards', 'over the guards every pass above left'], ['specializeLoops', 'the same']], takes: 'effects' }),
  P('keepLocations', 'func', '+keepLocations', {
    after: [['vectorizeLaneLocal', 'the lifts read a loop\'s accesses as written'], ['specializeLoops', 'each copy keeps its own'], ['reuseLoads', 'a load an earlier one read is gone first']],
    takes: 'freshTypedGlobals shared', reads: 'mem', lost: 'mem', why: 'the loops as the loop passes leave them, the allocations they read still told apart' }),
  // The loop passes above read a loop as the emitter wrote it: the lane lifts its arithmetic in
  // place, specializeLoops the values it reads (a copy that assumes `channels` an integer has
  // nothing to assume once the tests of `channels` left the loop: decode-qoa ran 1.17x slower),
  // the integer pass its locals. Plain arithmetic moves out of the loops after them.
  P('splitLoopPrivateScratch', 'func', '+splitScratch hoistInvariantLoop', {
    after: [['specializeLoops', 'its copies read the loop as written'], ['narrowInts', 'the versions take the narrowed types']],
    takes: 'freshTypedGlobals effects', reads: 'mem', lost: 'mem', drops: 'schemaSid loweringLinks irange unsigned presentNumRead wrapSafe loopState elemKey dvProp wordOf checkedTwin cold checkedNumRead provenWord boundsSnapshot dvObject boundsOwner' }),
  P('hoistInvariantLoop.post', 'func', 'hoistInvariantLoop', {
    after: [['vectorizeLaneLocal', 'plain arithmetic out of every loop, once the lifts have read it in place'], ['specializeLoops', 'its copies speculate on the values a loop reads'],
      ['wideAccumulator', 'its accumulator reads the loop as written'], ['splitLoopPrivateScratch', 'its moved invariants ride the LICM once more']],
    takes: 'freshTypedGlobals presentTypedGlobals typedGlobalBytes viewGlobals effects', reads: 'boundsOwner mem', lost: 'boundsOwner mem', drops: 'schemaSid irange provenWord' }),
  P('inlinePtrOffsetFast', 'func', '+inlinePtrOffsetFast', {
    last: true, why: 'the helper call is the form every pass above reasons about (LICM hoists it, unswitch and devirt recognize it); its inline fast path is lowering' }),
  // -- module, after the function walk ----------------------------------------------------------------
  P('vectorizedFns', 'module', '', { takes: 'vectorized', why: 'the functions the lane lift took, for the pins of watr\'s inliner' }),
  P('simdAdvice', 'module', '+vectorizeLaneLocal', { takes: 'loopVerdicts', why: 'the advisories of the loops no copy of which lifted, with the cause the lift gave' }),
  P('clearIcSites', 'module', '', { after: [['devirtSchemaReads', 'the sites it made']], takes: 'icSite' }),
  P('quietCopies', 'module', '', {
    after: [['specializeLoops', 'a copy that allocates nothing as optimized']],
    takes: 'compactLoopLabels rewindLoopLabels includes imports stdlib callsNothing keepsNothing', reads: 'loopState', makes: 'quietLoops', drops: 'loopState', lost: 'loopState' }),
  P('loopRewinds', 'module', '', {
    after: [['vectorizeLaneLocal', 'a loop it lifted is a node the rewinds never see'], ['quietCopies', 'no rewind around a quiet copy']],
    takes: 'rewindLoopLabels shared globals quietLoops' }),
  P('loopCompacts', 'module', '', {
    after: [['quietCopies', 'no compaction around a quiet copy']],
    takes: 'compactLoopLabels shared memoryMax globals quietLoops compactSlack', why: 'the write closure counts its kernels as written before it goes in' }),
  P('forwardHops', 'module', 'hoistForwardHops', { after: [['loopCompacts', 'a compacted loop is re-entered past the set before it']], takes: 'globalTypes', makes: 'effects' }),
  P('hoistGlobalConstLoads', 'module', 'hoistGlobalConstLoads|maskedSuffixGuard', { takes: 'typedGlobalBytes', makes: 'effects masked' }),
  P('hoistStableGlobalConstLoads', 'globalLoads', 'hoistGlobalConstLoads', { takes: 'effects typedGlobalBytes freshTypedGlobals' }),
  P('guardMaskedVectorSuffix', 'globalLoads', 'maskedSuffixGuard', { takes: 'masked effects typedGlobalBytes' }),
  P('outlineToInt32', 'module', '?leanRuntime'),
  P('appendLateStdlib', 'module', '+vectorizeLaneLocal', { after: [['vectorizeLaneLocal', 'the f64x2 mirrors the lift named']] }),
  // -- link, on the tape -----------------------------------------------------------------------------------
  P('bodies', 'link', ''),
  P('fold', 'bodies', 'fusedRewrite'),
  P('rotateLoops', 'bodies', '+rotateLoops', { after: [['fold', 'fold before rotation']] }),
  P('reduceThrowHelpers', 'link', '', { takes: 'throws userThrows noEhAbort rawAbi throwHelpers' }),
  P('arenaRewind', 'link', '', {
    after: [['reduceThrowHelpers', 'a throw nothing observes allocates nothing']],
    takes: 'rewindable numberResult asked heapAddr unsafe keeps entry exported exportInner report scalarGlobals closureTargets closureNames conditional censused userGlobals keepsNothing adviseLoop optimize phase', makes: 'arena', why: 'its proof at every level, the rewrite where the rewind is on' }),
  P('dropCompaction', 'link', '', { after: [['arenaRewind', 'what each export keeps']], takes: 'compact exportInner compactLoops arena' }),
  P('adviseKept', 'link', 'arenaRewind', { takes: 'adviseKept arena' }),
  P('treeshake', 'link', '', { after: [['reduceThrowHelpers', 'reads their calls']], takes: 'userFuncs userGlobals', makes: 'callCount' }),
  P('pruneCatchArms', 'link', '', { after: [['treeshake', 'the codes the surviving functions raise']], takes: 'errorSids namedUses', makes: 'namedUses' }),
  P('schemaSections', 'link', '', { after: [['treeshake', 'the custom sections describe what survived'], ['pruneCatchArms', 'the classes the decoder still makes']], takes: 'schemas fieldContracts namedUses errorSids brandSids regexSids viewSids viewClasses hostObjects' }),
  P('releaseSection', 'link', '', { after: [['treeshake', 'the same']], takes: 'exportInner arena copiedArgs asked numberResult marshalled userGlobals heapAddr' }),
  P('pruneThrowRuntime', 'link', '', { takes: 'throws userThrows noEhAbort rawAbi' }),
  P('orderFuncs', 'link', '', { takes: 'callCount' }),
  P('renameLocals', 'link', ''),
  // -- the tail, around watr ----------------------------------------------------------------------------
  P('legalize', 'tail', '', { takes: 'targetProfile' }),
  P('shareSplitSlots', 'tail', 'splitBindings', { why: 'before watr: the generic optimizer then reads the function the source wrote' }),
  P('watrOptions', 'tail', '', { takes: 'funcCount boundaryPins kept keptCheck', makes: 'watrOpts' }),
  P('foldWrappedWords', 'tail', '', { own, why: 'before watr: a wrapped word operation over extended words is the word operation' }),
  P('narrowBoxedLocals', 'tail', '', { own, reads: 'lives' }),
  P('stillLoads', 'tail', '+stillLoads', { own, reads: 'lives', takes: 'callsNothing' }),
  P('laneExtremes', 'tail', '+selectBits', { own, takes: 'noSimd' }),
  P('watOptimize', 'tail', '?watr', { reads: 'lives exact', after: [['shareSplitSlots', 'the function the source wrote'], ['foldWrappedWords', 'the words'], ['narrowBoxedLocals', 'the pointers'], ['stillLoads', 'the loads ahead of the loop'], ['laneExtremes', 'a lane choice as written: past it a local holds two values and an arm reads what the other writes']], takes: 'watrOpts' }),
  P('deadWrites', 'tail', '', { own, reads: 'lives', after: [['watOptimize', 'what its strength reduction leaves unread']] }),
  P('guardTables', 'tail', '?watr', { own, reads: 'lives', after: [['watOptimize', 'the runs watr leaves, each read through the local its narrowing left']], takes: 'watrOpts' }),
  // (without watr's fixpoint: its cleanup passes, once)
  P('conditions', 'tail', '!watr chainConditions'),
  P('propagate', 'tail', '!watr propagateLocals'),
  P('bool', 'tail', '!watr fusedRewrite'),
  P('poolConstants', 'tail', '!watr hoistConstantPool'),
  P('guardToInt32', 'tail', '+guardedToInt32', { own, reads: 'lives', after: [['watOptimize', 'on what the optimizer left']], drops: 'exact',
    why: 'the steps behind it read words, not conversions: with it behind the last interval solve the bench corpus executed 0.09% more operators (polytri 7.5%) in 0.06% more bytes' }),
  P('foldWrappedWords.late', 'tail', '', { own, after: [['guardToInt32', 'over what the propagation and the truncation\'s lowering brought together']] }),
  P('lowBits', 'tail', 'fusedRewrite', { own, after: [['foldWrappedWords.late', 'the products and masks its folds leave as words']] }),
  P('narrowFlagLocals', 'tail', '', { own, reads: 'lives', after: [['watOptimize', 'a flag of literals, read as the optimizer leaves it']] }),
  P('joinReads', 'tail', 'fusedRewrite', { own, reads: 'lives', after: [['watOptimize', 'the bytes its propagation brought to one expression'], ['propagate', 'the same, without the fixpoint']] }),
  P('forwardChecked', 'tail', 'forwardChecked|settledTests', { own, reads: 'lives', after: [['watOptimize', 'the checked reads and stores watr left']], takes: 'callsNothing' }),
  P('stripDeadLateData', 'tail', '', { after: [['watOptimize', 'its inlining and folding expose the last dead call']], takes: 'lazyDataSpans staticDataSpan dataRecords' }),
  P('unrollTrips', 'tail', '+unrollTrips', { own, reads: 'lives', after: [['watOptimize', 'on the loops the optimizer leaves']] }),
  P('ringLaps', 'tail', '+ringLaps', { own, reads: 'lives', after: [['unrollTrips', 'before the passes after it read a counted loop\'s counter']] }),
  P('pointerExits', 'tail', '+pointerExits', { own, reads: 'lives', after: [['ringLaps', 'before the counters become pointer tests'], ['watOptimize', 'the pointers its strength reduction left']] }),
  P('jumpPointers', 'tail', '+jumpPointers', { own, reads: 'lives', after: [['watOptimize', 'the variables its strength reduction leaves for their jumps']] }),
  P('unrollRounds', 'tail', '+unrollRounds', { own, reads: 'lives', after: [['unrollTrips', 'the loops a literal count did not write out'], ['ringLaps', 'a lap is a loop of its own'], ['pointerExits', 'a loop that tests a pointer counts by it'], ['jumpPointers', 'the same']] }),
  P('packOperands', 'tail', '+packOperands', { own, after: [['unrollRounds', 'a round reads its arrays off a pointer at each copy\'s offset'], ['watOptimize', 'the statements as the optimizer leaves them, their addresses a pointer and a memarg'], ['joinReads', 'the same']], takes: 'noSimd' }),
  P('branchWraps', 'tail', 'branchWraps', { own, reads: 'lives', after: [['watOptimize', 'the selects its one-armed tests became'], ['ringLaps', 'a ring the laps took runs no wrap a pass'], ['unrollRounds', 'a round is written of passes that are statements']] }),
  P('leadChains', 'tail', '+leadChains', { own, reads: 'lives', after: [['watOptimize', 'its own passes would merge the split values back']] }),
  P('issueOrder', 'tail', '+issueOrder', { own, after: [['leadChains', 'a run they leave as written']] }),
  P('maskOperands', 'tail', '+maskOperands', { own }),
  P('truncChoice', 'tail', 'truncChoice', { own }),
  P('selectArms', 'tail', 'selectArms', { own, reads: 'lives', after: [['truncChoice', 'the arms the truncations brought together']] }),
  P('shareQuotients', 'tail', 'shareQuotients', { own, after: [['selectArms', 'the selects the arms became']] }),
  P('testedChoices', 'tail', '+testedChoices', { own }),
  P('branchChoices', 'tail', '+branchChoices', { own, after: [['watOptimize', 'the comparator inlined where its word is read'], ['selectArms', 'the selects the arms became'], ['testedChoices', 'a choice of two answers is its condition']] }),
  P('selectBits', 'tail', '+selectBits', { own,
    after: [['truncChoice', 'the passes that read a float select as one'], ['selectArms', 'the same'], ['testedChoices', 'the same']], takes: 'noSimd' }),
  P('searchLoops', 'tail', '+searchLoops', { own, after: [['watOptimize', 'its own passes would fold the scan\'s blocks back']] }),
  P('leadGathers', 'tail', '+leadGathers', { own, reads: 'lives', after: [['watOptimize', 'its value numbering would read the gather back']] }),
  P('carryStores', 'tail', '+carryStores', { own, reads: 'lives', takes: 'callsNothing', why: 'while each loop has one latch' }),
  P('skipLatches', 'tail', '+skipLatches', { own, after: [['carryStores', 'the latch it reads is the loop\'s one'], ['searchLoops', 'on the scans the passes above leave']] }),
  P('guardExtremes', 'tail', '+guardExtremes', { own, reads: 'lives' }),
  P('pairTests', 'tail', '+pairTests', { own, takes: 'noSimd' }),
  P('shortAnds', 'tail', '+shortAnds', { own, after: [['pairTests', 'the tests it runs two to a vector are joined ones']], takes: 'userFuncs' }),
  P('inlineTiny', 'tail', '+inlineTiny', { reads: 'lives', after: [['searchLoops', 'after the passes that read the runtime\'s calls by name']], takes: 'watrOpts userFuncs' }),
  P('unsignedDivision', 'tail', 'unsignedDivision', { own, reads: 'lives', after: [['inlineTiny', 'every division, the inlined helpers\' among them']],
    makes: 'ranges', why: 'the intervals it solves a function to, which its renames keep: valid until a step after it rewrites a value' }),
  P('constBases', 'tail', 'constBases', { own, reads: 'lives', after: [['inlineTiny', 'the inliner\'s constant arguments'], ['unsignedDivision', 'the passes that read an address as written, and its solves']], takes: 'ranges' }),
  P('wordReads', 'tail', '+wordReads', { own,
    after: [['forwardChecked', 'a cell\'s second read, which a guard of the first settles, as the choice it is written as'], ['selectBits', 'the passes that read a float choice as one'], ['inlineTiny', 'the locals of what it splices']] }),
  P('poolFloats', 'tail', '+poolFloats', {
    after: [['forwardChecked', 'the float literals the passes before it read as constants'], ['wordReads', 'the same'], ['guardExtremes', 'a running extreme\'s canonicalization reads its NaN as a literal'], ['pairTests', 'the same'], ['constBases', 'the same']] }),
  P('loopPasses', 'tail', '+loopPasses', { reads: 'lives', after: [['inlineTiny', 'an inliner would splice a pass back into the function that runs once']], takes: 'userFuncs' }),
  P('splitFuncs', 'tail', '+splitFuncs', { reads: 'lives', after: [['inlineTiny', 'which would splice a single-caller arm back']] }),
  P('packRawLanes', 'tail', '+packRawLanes', { after: [['splitFuncs', 'each copy of a vector loop where it will run'], ['loopPasses', 'the same']], takes: 'noSimd' }),
  P('relaxExtremes', 'tail', '+relaxExtremes', { after: [['splitFuncs', 'each vector loop where it will run'], ['loopPasses', 'the same']], takes: 'noSimd' }),
  P('quietReceivers', 'tail', '+quietReceivers', { after: [['inlineTiny', 'every write of the log\'s bounds, those of the helpers it splices among them'], ['splitFuncs', 'a copy\'s stores are stores']] }),
  P('orderGlobals', 'tail', '', { after: [['quietReceivers', 'the word it keeps, read at every store'], ['poolFloats', 'the globals it makes, the most a float program has'], ['splitFuncs', 'a copy\'s uses are uses'], ['watOptimize', 'the size tier\'s pool of repeated literals']] }),
  P('hoistVectorConsts', 'tail', '+hoistVectorConsts', { after: [['splitFuncs', 'each vector loop where it will run'], ['loopPasses', 'the same'], ['packRawLanes', 'the vector constants it leaves'], ['relaxExtremes', 'the same']] }),
  P('deadWrites.late', 'tail', '', { own, reads: 'lives', after: [['hoistVectorConsts', 'the last reads to move']], why: 'a dead write in a local shared with a living value is no longer told from a living one' }),
  P('coalesceLocals', 'tail', 'coalesceLocals', { own, after: [['hoistVectorConsts', 'the locals it makes']], drops: 'lives', why: 'a large recursive function needs a compact frame at every level' }),
  P('selfWrites', 'tail', 'coalesceLocals', { own, after: [['coalesceLocals', 'a copy whose two locals it made one']] }),
  P('localReuse', 'tail', 'coalesceLocals|propagateLocals', { own, after: [['coalesceLocals', 'the names it left']] }),
  P('sortLocals', 'tail', 'sortLocalsByUse', { own, after: [['localReuse', 'the declarations that stay']] }),
  P('coldArms', 'tail', '+coldArms', { last: true, takes: 'hints', why: 'the spelling of a condition, after all that read them and watr, which folds it back to the shorter one the engine turns round' }),
]

// The step that walks the function stage keeps a runtime function's result from compile to compile and asks
// the facts again that the function's steps asked (optimize/stage-memo.js): it takes what they take.
{
  const walk = PASSES.find(e => e.id === 'optimizeFuncs'), names = walk.takes ? walk.takes.split(' ') : []
  // (but what one of them makes for the next, a function's own)
  const own = PASSES.filter(e => e.at === 'func').flatMap(e => e.makes.split(' '))
  for (const e of PASSES) if (e.at === 'func') for (const k of e.takes.split(' ')) if (k && !own.includes(k) && !names.includes(k)) names.push(k)
  walk.takes = names.join(' ')
}

// The stages a step walks, each function in turn: their entries stand behind it.
export const WALKS = { hoistGlobalPtr: 'globalPtr', optimizeFuncs: 'func', hoistGlobalConstLoads: 'globalLoads', bodies: 'bodies' }

const words = (s) => s ? s.split(' ') : []
// An entry's flag tests, read once: each test a list of alternatives, each { name, how }.
for (const e of PASSES) {
  e.tests = words(e.on).map(t => t.split('|').map(a => a[0] === '+' || a[0] === '?' || a[0] === '!' ? { name: a.slice(1), how: a[0] } : { name: a, how: '' }))
  e.takes = words(e.takes); e.makes = words(e.makes); e.reads = words(e.reads); e.drops = words(e.drops); e.lost = words(e.lost)
  e.after = new Map(e.after)
}

/** Whether `e` runs under `cfg` (an absent cfg runs every step but the opt-in ones). */
export function on(e, cfg) {
  for (const alts of e.tests) {
    let any = false
    for (const { name, how } of alts) {
      const v = cfg?.[name]
      if (how === '+' ? v === true : how === '?' ? !!v : how === '!' ? !v : v !== false) { any = true; break }
    }
    if (!any) return false
  }
  return true
}

/** The entries of stage `at`, in order, for the stage's runners `run` (`[id, runner]` each,
 *  called `runner(x, cfg, facts, st)`: `x` the stage's IR (a function, the module's
 *  sections, the tape's root), `st` what a step hands the steps after it): the runners
 *  are the stage's steps, one each, in the table's order, or the stage fails where it loads. */
export function stage(at, run) {
  const steps = PASSES.filter(e => e.at === at)
  for (let i = 0; i < steps.length || i < run.length; i++) {
    const id = steps[i]?.id, got = run[i]?.[0]
    if (id !== got) throw new Error(`optimize/pass-table.js: ${at} step ${i} is '${id ?? 'none'}' in the table and '${got ?? 'none'}' among the runners`)
  }
  return steps
}

/** What is wrong with the order of `table` (PASSES unless given), one line a fault; none, []. */
export function checkOrder(table = PASSES) {
  const out = [], at = new Map()
  table.forEach((e, i) => { if (at.has(e.id)) out.push(`'${e.id}' twice`); at.set(e.id, i) })
  const maker = new Map()
  table.forEach((e, i) => { for (const f of e.makes) if (!maker.has(f)) maker.set(f, i) })
  table.forEach((e, i) => {
    for (const [id, why] of e.after) {
      if (!at.has(id)) out.push(`'${e.id}' runs after '${id}', which is no step`)
      else if (at.get(id) > i) out.push(`'${e.id}' runs before '${id}', which it follows: ${why}`)
    }
    for (const f of e.takes) if (maker.has(f) && maker.get(f) > i) out.push(`'${e.id}' takes '${f}' before '${table[maker.get(f)].id}' makes it`)
    for (let j = 0; j < table.length; j++) if (table[j].at === e.at && j !== i && !e.after.has(table[j].id) &&
      (e.first && j < i || e.last && j > i)) out.push(`'${e.id}' runs ${e.first && j < i ? `first of its stage, but after '${table[j].id}'` : `last of its stage, but before '${table[j].id}'`}`)
    for (const m of e.reads) for (let j = 0; j < i; j++)
      if (table[j].drops.includes(m) && !e.lost.includes(m)) out.push(`'${table[j].id}' drops the mark '${m}' before '${e.id}' reads it`)
  })
  // A walked stage runs where its step does: its entries stand together, right behind it,
  // so an order between a step of one stage and a step of another is the table's.
  for (const id in WALKS) {
    const i = at.get(id), mine = table.map((e, j) => e.at === WALKS[id] ? j : -1).filter(j => j >= 0)
    if (i === undefined || !mine.length) { out.push(`'${id}' walks the stage '${WALKS[id]}': the step or its stage is missing`); continue }
    if (mine[0] !== i + 1 || mine[mine.length - 1] !== i + mine.length) out.push(`the '${WALKS[id]}' steps stand right behind '${id}', which walks them`)
  }
  return out
}
