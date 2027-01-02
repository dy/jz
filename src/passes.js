/**
 * THE pass/tuning registry — the single authority for optimization policy names,
 * so optimize/index.js and ctx.js can't hold divergent hand-maintained lists.
 * Pure metadata, ZERO imports — both
 * src/ctx.js (hot bitmask) and src/optimize/index.js (presets, validation)
 * consume it, so no cycle can form. Presets, unknown-key validation, ALL_ON/OFF
 * generation, and the OPTF bitmask are all DERIVED from these lists.
 *
 * @module src/passes
 */
export const PASS_NAMES = [
  'watr',                     // third-party WAT-level CSE/DCE/inlining (heaviest)
  'devirtIndirect',           // call_indirect w/ known closure consts → guarded direct calls (WAT-level, grows bytes)
  // These emit-time transformations must be gated on individual pass flags, not on
  // BARE `ctx.transform.optimize` truthiness — resolveOptimize(0)'s all-false OBJECT
  // is still truthy, so a bare-truthiness gate would silently run them at O0 and
  // weaken it as the representation-free oracle. Named here so ALL_OFF genuinely
  // disables them; L1 keeps them (pre-existing tier behavior — they ran at every
  // truthy cfg).
  'inlineToNum',              // inline NaN-check ToNumber fast path (O0: compact __to_num call)
  'hashRmwFusion',            // lean-dict layout + dictionary/Map single-probe updates
  'inplaceStore',             // in-place replace store on the inline-cell layout
  'devirtClosureTables',      // dyn fn-table candidates: scan + call-site tags + resolve
  'devirtClosureCalls',       // a call of a field or binding the summary types as one closure: a direct call of its body (wat/assemble/closure-table.js)
  'callClosureFamilies',      // a call of one the summary types as a few closures: tests of the callee's index down to a direct call of each body (the same phase), speed-for-size
  'inlineDynCalls',           // what a value of no known kind is asked, called or read by stands at the site; off, in functions of the module (compile/emit/apart.js)
  'devirtDynProps',           // megamorphic prop-read devirt markers (dvProp/dvObject)
  'speculateSchemaBranches',  // one schema guard around multi-field tagged-union branch bodies (speed-for-size)
  'hoistPtrType',
  'hoistInvariantLoop',       // unified LICM (subsumes the former ToInt32/PtrOffsetLoop/CellLoads hoists)
  'narrowLoopBound',          // f64 loop bound → hoisted i32 (unblocks the lane-vectorizer)
  'wideAccumulator',          // f64 integer accumulator carried as i64 under a runtime magnitude guard (versioned loop)
  'intNarrow',                // integer-valued f64 locals and arithmetic in i32/i64 where the interval proves them exact (optimize/int-narrow.js)
  'wrappedWords',             // an i64 local read only for its low word: an i32 local, its addresses refolded (int-narrow.js narrowWrappedWords)
  'specializeLoops',          // a copy of a loop for reads that hit and integers that are integers, beside the loop as written (optimize/specialize.js)
  'combineGuards',            // the guards of a specialized loop: one test ahead of the loop or of a run of reads decides many (optimize/guards.js)
  'splitCharScan',            // charCodeAt scan loops: split at min(N, s.length) → i32 char carrier (plan-level)
  'splitArrayScan',           // counted loops indexing arrays: split at min(N, a.length) → in-bounds reads, in-place stores (plan-level)
  'countedLoops',             // cursors, computed starts and unrolled bodies → one counter from 0, unit stride versioned (plan/counted-loops.js)
  // Pre-analyze loop-shape transforms — applied in compile/index.js (NOT this pass pipeline), but
  // gated by these flags. Listing them here is load-bearing: ALL_OFF sets them false so level 0/1
  // (the self-compile fast path) actually skip them, instead of `undefined !== false` running them
  // unconditionally at every level. ALL_ON keeps them on at level 2+ where they belong.
  // REPRESENTATION passes (optimize false/0/1 is the representation-free
  // REFERENCE tier — plain layouts, an independent oracle for three-way
  // differentials; `{ level: 0, unionInline: true }` re-enables):
  'structInline',             // Array<S> packed inline cells (whole-program SRoA)
  'unionInline',              // closed heterogeneous-record union carrier + cursor clones
  'loopIVDivMod',             // strength-reduce per-iter `i%w` / `(i/w)|0` → incremental i32 counters
  'loopSquare',               // bounded `i*i < CONST` → Math.imul (i32 product chain)
  'unrollRecurrence',         // unit-stride DP/scan: scalar-replace arr[j-1]/arr[j] recurrence + ×2 unroll
  'clampPeel',                // edge-clamp stencil: split into clamp-free interior (vectorizes) + edges
  'wrapRuns',                 // a loop of at most w passes reading `E % w`: two runs, one each side of the wrap (compile/loop-divmod.js)
  'hoistGlobalPtrOffset',     // stable typed GLOBALS: __ptr_offset resolve → once per function (post-watr, module-level)
  'hoistGlobalConstLoads',    // immutable fixed global typed cells → function-entry locals
  'maskedSuffixGuard',        // all-false SIMD masks skip large pure producer suffixes
  'guardedToInt32',           // ToInt32 tests its range first: the add (its sum's exponent the test) or the narrow truncation, the exact form past it (post-watr)
  'hoistLoopGlobalPtrOffset', // per-loop complement: narrower write/call scan lets a clean loop hoist inside an otherwise-poisoned function
  'fusedRewrite',             // peephole + ptr-helper inline + memarg fold
  'chainConditions',          // `&&`/`||` diamonds in a condition position → jump-if-false/true branch chains
  'inlinePtrOffsetFast',      // speed-tier only: inline __ptr_offset's loop-free body (mask+tag
                              // test+forwarding bounds/sentinel check) at each surviving call site
                              // — the cold relocation-chase call ($__ptr_offset_fwd) stays out-of-
                              // line. Its own late pass (inlinePtrOffsetFastPass, optimize/index.js),
                              // run AFTER unswitchTypedParamLoop/vectorizeLaneLocal so their raw-call
                              // pattern match still gets first pick. Trades bytes/site for
                              // __ptr_offset, self-compile's dominant helper call by invocation count;
                              // opt-in like boolConvertToSelect (off at 'size'/level 2,
                              // on at 'speed'/level 3).
  'hoistAddrBase',
  'boolConvertToSelect',      // f64 ± (cond?1:0) → branchless select (kills i32↔f64 domain cross on recurrences)
  'reuseLoads',               // a load an earlier one read with no store between: its local (optimize/numbering.js)
  'propagateConstants',       // a read of a local where it holds a constant: the constant (optimize/numbering.js)
  'settledTests',             // an `if` a dominating `if` of the same test settled (optimize/settled-tests.js)
  'forwardStores',            // a load of bytes a store wrote: the value; a store overwritten unread goes (optimize/numbering.js)
  'staticScratch',            // a static typed array only constant indices reach: stores forward to loads of any width, unread stores go (optimize/static-scratch.js)
  'staticArrays',             // a binding of a static array of Numbers whose every read is a load's address: the address (optimize/static-scratch.js foldStaticArrays)
  'moduleScratch',            // a module array of numbers only constant indices reach is locals of each function that uses it (plan/scratch.js)
  'aliases',                  // a binding that only ever holds another binding's value is that binding; a local nothing reads is not declared (plan/alias.js)
  'constants',                // a binding read where it holds a literal is the literal, a test of literals its answer (plan/constants.js)
  'valueNumber',              // value numbering over straight-line regions: one computation per value, through locals (watr's valueNumber)
  'scheduleStatements',       // straight-line statements in order of the work depending on them: independent kernel calls start together (watr's schedule)
  'unswitchTypedParamLoop',   // Float64Array param loop-unswitch → base-hoisted f64.load/store fast path (vectorizes)
  'unswitchStringRepLoop',    // leaf char scans: hoist invariant SSO/heap selection out of the byte loop
  'propagateLocals',          // watr local propagation after link, including the fast cleanup profile
  'coalesceLocals',           // watr shares non-overlapping local slots, including level 1
  'promoteGlobals',          // read-only global.get → local for multi-read globals
  'promoteCells',             // a closure cell whose address only addresses its own loads and stores: the value in a local (optimize/cells.js)
  'sortLocalsByUse',
  'specializeMkptr',
  'internStrings',            // slice/substring results probe the static-literal pool: equal-content → canonical bits (bit-eq fast paths)
  'hoistConstantPool',
  'sourceInline',
  'valKindClones',            // a function whose parameter's call sites disagree on its kind is cloned per kind (narrow/specialize.js)
  'presenceClones',           // a copy of a function for the sites a loop reaches that pass a present Number where the join may be undefined (narrow/specialize.js)
  'laneRecords',              // record parameters read field by field become scalar lanes (plan/lanes.js)
  'sourceInlineDup',          // allow source-body duplication across calls or beside an export (speed-for-size)
  'smallConstForUnroll',
  'nestedSmallConstForUnroll',
  'splitScratch',             // SSA-split scalar scratch from unrolled loop copies, then LICM
  'vectorizeLaneLocal',       // SIMD-128 lift for lane-pure typed-array loops
  'recursionLoops',           // a function's last self-call, under an associative operator or none, is the next round of a loop (optimize/recursion-loops.js)
  'recursionUnroll',          // splice a small function into its own calls, within one size budget (optimize/recurse.js)
  'arenaRewind',              // per-call heap rewind for functions whose allocations stay in the frame
  'rewindGuard',              // a rewound frame compares the heap with its mark before it asks anything at a return: a call that allocated nothing skips the release (speed-for-size)
  'rawExports',               // the exports the host hands out as the module's own functions are named in jz:release (link/sections.js rawExports), speed-for-size: off at level 0 with every other switch
  'arenaReach',               // a call that ran an escape keeps what the escape reaches, not all it allocated (links the walk, ~2 KB)
  'iterationRelease',         // a loop whose escapes the frame flags gives back each iteration's memory by the flag and the walk (needs arenaReach)
  'compact',                  // the host compacts what the module keeps as the outermost call returns (module/core/compact.js, ~3 KB)
  'loopCompact',              // a loop whose iteration keeps some of what it allocates compacts it in place (optimize/loop-compact.js; needs compact)
  'placeLargeBlocks',         // a block of 4 KiB or more starts a quarter page past the last such block, mod 4096: streams of consecutive arrays share no low address bits (module/core.js __alloc)
  'versionArrayPatterns',     // an array pattern over a value that may be an array reads by position behind Array.isArray, the protocol beside it (plan/index-array-patterns.js)
  'treeshake',
  'refreshGrown',             // after a call that may grow an array, the caller's binding of it takes the new block (compile/emit/call.js), off at the size tier
  'copySmallStates',          // a small state of a generator's or an async function's machine several jumps reach runs where each stands, a copy per jump (jzify/generators.js), speed-only
  'hoistForwardHops',         // a receiver asks whether its block moved once between calls that may move one (optimize/forward-hops.js)
  'holdForwardHops',          // one a loop never rebinds asks before it and again after each of the runtime's calls in it that may move a block, off at the size tier
  'truncChoice',              // a choice of a float's ceiling below zero and its floor above is its truncation (optimize/trunc-choice.js)
  'constBases',               // a local written once with an address ahead of its reads: its accesses take the address as their memarg offset (optimize/const-bases.js)
  'selectArms',               // a choice whose arms compute one tree: the tree over a select of the leaves they differ in (optimize/select-arms.js)
  'shareQuotients',           // a choice between two quotients by one divisor (of one dividend): one quotient of a choice (optimize/share-quotients.js)
  'unsignedDivision',         // a signed division or remainder of a non-negative value by a positive one is the unsigned one (optimize/unsigned-div.js)
  'splitFuncs',               // a large function's conditional arms become functions of their own: V8 compiles what runs (optimize/split-funcs.js), speed-only
  'loopPasses',               // in a function that runs once, each pass of a loop that runs a loop is a call: V8 replaces code between calls only (optimize/split-funcs.js), speed-only
  'jsstring',                 // boundary opt-in: flip exported string params to externref
  // Registry completion (architecture plan Stage 0): every flag a call site
  // reads MUST be listed here — an unlisted name is `undefined !== false` and
  // silently runs at O0, breaking the representation-free reference tier.
  // test/passes.js greps every gate read against this list + TUNING_KEYS.
  'declareUnseenKeys',        // a key stored on objects nothing asks for their keys: a slot of their literals (plan/declare-unseen-keys.js)
  'promoteLoopFields',        // a field a loop reads and writes through one receiver: a local for the loop (plan/loop-fields.js)
  'numericArrays',            // an array the program proves holds only Numbers keeps them raw: no canonicalization, no hole test (compile/numeric-arrays.js)
  'reserveBuilds',            // an array its function builds takes its room whole at its literal: its counted pushes and its fill store in it (reps.js builderCapacity)
  'closedLayouts',            // a read or a store through an object of a few layouts the summary lists whole tests all but the last, with no dynamic arm (module/schema.js closedGuardsFor)
  'callChosenFunctions',      // a local holding one of several functions and only called: the choice of direct calls (plan/chosen-calls.js)
  'specializeCalledArgs',     // a parameter only called, given a named function: a copy calling it by name (plan/called-args.js)
  'copyMakers',               // a class whose instances are used for different things: a copy for each use (plan/maker-copies.js), speed-for-size
  'splitByClosureArgs',       // a parameter called or read through, given different closures by different calls: a copy per set (plan/called-args.js)
  'splitArrayKinds',          // a function its callers hand arrays of different kinds, typed of one constructor, of another, plain: a copy for each (narrow/param-abi.js), speed-for-size
  'splitHostWorld',           // a function an export calls with the host's values, and the module calls too: a copy for each world (narrow/param-abi.js), speed-for-size
  'hoistObjectReads',         // a key a loop reads of an object the function made and only reads: one read where it is made (plan/object-reads.js)
  'elementRuns',              // a run of accesses of one array at indexes no range holds: under one test of them, in place (plan/element-runs.js), speed-for-size
  'versionIntegralLoops',     // a loop indexing by numbers of unknown integrality: a copy over their int32s where they are ones (plan/integral-loops.js), speed-for-size
  'enterLoops',               // a do-while whose test holds where the loop is entered: a copy under the test, its rounds each under it (plan/entered-loops.js), speed-for-size
  'unswitchLoops',            // a loop testing a name it never writes: a copy for each answer (plan/unswitch-loops.js), speed-for-size
  'loopInvariants',           // a declaration in a loop of a Number the loop never changes moves before the loop (plan/loop-invariants.js)
  'reciprocalDivisors',       // a loop dividing by a name it never writes: a copy multiplying by the reciprocal where the divisor is a power of two (plan/reciprocal-loops.js), speed-for-size
  'splitLoopKinds',           // a loop reading a name of several kinds, a typed array among them: a copy where it holds that array (plan/kind-split.js), speed-for-size
  'loadCSE',                  // straight-line typed element-load CSE (compile-level, pre-analyze)
  'intDivLower',              // i32/i32 constant-divisor strength lowering
  'forInUnroll',              // for-in over a static schema → key-literal-substituted body copies
  'versionTypedBounds',       // typed-bounds loop versioning (guarded fast arm + checked twin)
  'sentinelGuards',           // one range test versions a sentinel-bounded cursor's reads (compile/sentinel-guard.js)
  'twinLocals',               // a versioned counted loop's checked twin writes locals of its own (compile/twin-locals.js)
  'carryElements',            // an element a loop stores for its next pass stays in a local (compile/carry-elements.js)
  'loopCells',                // the typed elements a loop reads and writes at fixed indexes stay in locals, its arrays tested apart (compile/loop-cells.js)
  'unitCodes',                // a unit of a string read to be compared (`s[i] === ' '`, `c >= '0'`) is read as its code (plan/unit-codes.js)
  'stringLocals',             // a string local never written again decodes once, where it is declared: its form, its data and its length (abi/string.js charCodeAt)
  'arrayViews',               // a slice read only as a spread source keeps its array and a range (compile/array-view.js)
  'wordLocals',               // a local every read of which re-applies ToInt32 holds its word (compile/analyze-scans.js narrowWordLocals)
  'intervalRanges',           // interprocedural interval fixpoints (argument and store hulls); omitted by the compile-budget tiers
  'guardViews',               // a typed array a guard proves is read through a view of its constructor (compile/plan/guard-views.js)
  'staticLocals',             // a typed array a function makes at a literal length and keeps to itself: static storage, its address a constant (compile/fixed-memory.js)
  'hoistConstLit',            // loop-invariant const array/object literal hoist (allocate once)
  'selectArmUpdates',         // disjoint-arm update chain → select accumulation — speed-only
  'guardedUpdate',            // a data-dependent last conjunct folds into the update it guards (optimize/guarded-update.js) — speed-only
  'typedDecode',              // a typed receiver of open kind decodes once per loop (optimize/typed-decode.js)
  'inlinePush',               // a push into an array stores in place where its block has room, the growth a call (module/array.js), speed-only
  'shiftRemainder',           // a remainder rebuilt from its shifted quotient is a mask (optimize/shift-remainder.js)
  'narrowFloat32',            // `fround` of an operator over `fround`s runs in single precision (optimize/float32.js)
  // WAT-pipeline passes previously gated only by `undefined !== false` inside
  // optimizeFunc (found by the registry-coverage gate on its first run):
  'nanCanon',                 // a Number's canonical-NaN step only arithmetic reads is its value (optimize/nan-canon.js)
  'pairIterations',           // two items' inner float recurrences run side by side (optimize/vectorize/pair-iterations.js), speed-for-size
  'forwardChecked',           // a load under a guard takes the value a store or load under that guard left (optimize/numbering.js CHECKED)
  'slp',                      // superword-level parallelism (adjacent-scalar packing)
  'devirtFnArrays',           // const fn-array call_indirect → guarded direct calls
  'devirtSchemaReads',        // megamorphic dyn-get probe → br_table over registered schemas
  'inlineDevirtArms',         // inline the devirt guard's direct-call arms
]

/** Numeric/string tuning knobs the presets may set — legal config keys that are
 *  NOT on/off passes. The registry-coverage test accepts these; anything else
 *  read off the optimize object is an unregistered flag and fails the gate. */
export const TUNING_KEYS = [
  'level', 'arrayMinCap', 'arrayLiteralMinCap', 'hashSmallInitCap', 'collectionInitCap', 'watrProfile', 'watrGuard', 'watrLicm',
  'tableLoad',                // eighths of a Set's or a Map's buckets that hold entries: 2 at the speed tier, else 4 (module/collection/ordered.js)
  'watrLsr',                  // watr's loop strength reduction: addresses affine in a counter become pointers (speed tier)
  'compactStubs',             // entries of the stub log a loop's compaction reads (module/core/stub-log.js); default 65536
  'compactSlack',             // bytes a loop's kept memory grows past twice the last walk before it compacts (module/core/stub-log.js)
  'splitFn', 'splitTo', 'splitArm', // the instruction nodes past which a function splits, it is brought down to, and an arm must reach to move (optimize/split-funcs.js)
  'wordTruncation',           // how a truncation keeps its word: 'wide' | 'narrow' | 'add' (optimize/int-narrow.js)
  'coldTrap',                 // diagnostic: a versioned loop's arm as written throws its version's number (plan/integral-loops.js)
  'checkedTrap',              // diagnostic: a typed loop's checked arm traps, so a run shows its guard held (compile/emit/control-flow.js)
  'reduceUnroll',
  'relaxedFloat',             // public: every rewrite whose float answer may differ from JavaScript's (optimize/config.js, 'speed')
  'relaxedSimd', 'inlineFns', 'rotateLoops', 'leanCheckedIdx', 'watrIfset', 'poolFloats', 'selectBits',
  'maskOperands',             // a byte or halfword mask over `^`/`|` moves onto the operand it narrows (optimize/mask-operands.js, speed tier)
  'carryKeys',                // a loop whose scalar reads a table at a key of itself and the next input carries the key, the input mixed off the chain (compile/loop-recurrence.js, speed tier)
  'inlineTiny', 'tinyNodes',  // a function of at most tinyNodes instructions joins every caller (optimize/inline-tiny.js; none by default: the engine's to inline)
  'loopNodes',                // one of at most loopNodes, loop-free, joins the calls a loop makes (the same pass, speed tier)
  'kernelNodes',              // and a math kernel of at most kernelNodes each call a kernel loop makes, through a copy of its own (the same pass)
  'searchLoops',              // a loop whose body is a guarded loop scans for its guard in an innermost loop (optimize/search-loops.js, speed tier)
  'leadGathers',              // a loop over items that searches from a slot it gathers reads the next item's slot a round ahead (optimize/lead-gathers.js, speed tier)
  'carryStores',              // a round's last store to an address its next round reads first passes the value through a local (optimize/carry-stores.js, speed tier)
  'sinkStores',               // a loop's every-round store to a slot nothing in it reads is a local, stored as the loop leaves (optimize/sink-stores.js, speed tier)
  'keepLocations',            // a location a loop stores at an address it does not change, overlapped by no other access, is a local across the loop (optimize/keep-locations.js; the default level and speed)
  'skipLatches',              // a test that skips a loop's inner scan runs the rest of the round in a copy of its own (optimize/skip-latches.js, speed tier)
  'guardExtremes',            // a loop's running minimum or maximum is taken after the loop where the round's test says it changes (optimize/extreme-guards.js, speed tier)
  'relaxExtremes',            // a round's lane minima and maxima take the relaxed operators, tested once where the engine's are not IEEE's; without relaxed SIMD the pseudo-operators on a processor whose own are long (optimize/relaxed-extremes.js, speed tier)
  'joinExitTests',            // a loop of a few passes leaving at its first hit is written out, its tests joined (compile/plan/exit-tests.js, speed tier)
  'stillLoads',               // a loop that writes no memory and calls only what computes runs once before it what every round repeats: its invariant reads and calls, its inner loops (optimize/still-loads.js, optimize/still-runs.js)
  'pairTests',                // tests of one shape joined by | or & run two to a vector (optimize/pair-tests.js, speed tier)
  'shortAnds',                // an `and` of two tests whose second grew float tests in the forwarding runs it where the first holds (optimize/short-ands.js, speed tier)
  'testedChoices',            // a test of a choice between literals against a literal is the choice between its answers (optimize/tested-choices.js, speed tier)
  'branchChoices',            // a choice among literals only tests read, a comparator's word, branches where each answer leads (optimize/branch-choices.js, speed tier)
  'wordReads',                // a boxed value whose word is asked chosen as a word, a hole told with the nullish values it is thrown for (optimize/word-reads.js, speed tier)
  'unrollTrips',              // an innermost loop of 4 to 16 iterations known at compile time is its body written out (optimize/unroll-trips.js, speed tier)
  'unrollRounds',             // an innermost loop that counts to a bound its entry knows runs in rounds of four under one test (optimize/unroll-rounds.js, speed tier)
  'packOperands',             // the operands of a sum written out over adjacent Numbers are the lanes of one vector (optimize/pack-operands.js, speed tier)
  'packRawLanes',             // two lanes packed from the same conversion of two scalars pack the scalars and convert the lanes (optimize/vectorize/pack-raw.js)
  'hoistVectorConsts',        // a vector constant in a loop is read from a local set before it (optimize/vectorize/hoist-consts.js, speed tier)
  'wordParams',               // a function that calls itself and indexes by a Number nothing bounds has a copy that takes it as a word (compile/plan/word-params.js, speed tier)
  'wordElements',             // an array of Numbers whose elements reach an index keeps its whole ones as words (compile/word-elements.js, speed tier)
  'quietReceivers',           // a store asks the escape log's word whether its receiver has anything to tell, and calls where it has (optimize/quiet-receivers.js, speed tier)
  'coldArms',                 // a condition that guards a throw is one the engine does not turn round, so the throw stands past the code that runs (optimize/cold-arms.js, speed tier)
  'pointerExits',             // a loop keeping a counter only to stop stops by the pointer strength reduction steps beside it (optimize/pointer-exits.js, speed tier)
  'jumpPointers',             // a loop variable that jumps carries the address of the record it indexes beside it (optimize/jump-pointers.js, speed tier)
  'ringLaps',                 // a counted loop stepping a cursor around a ring runs a lap at a time (optimize/ring-laps.js, speed tier)
  'branchWraps',              // a test a loop's own steps decide is a branch: the select a conditional or watr's ifset made of it stands on the carried path (optimize/wrap-branches.js)
  'earlyStores',              // a store ready before a long computation it does not read goes ahead of it (optimize/early-stores.js, speed tier)
  'leadChains',               // a loop body of arithmetic computes its chain a few links ahead of the work hanging off it (optimize/lead-chains.js, speed tier)
  'issueOrder',               // a loop body of floating-point arithmetic is written in the order that issues its chain soonest (optimize/issue-order.js, speed tier)
  'jamItems',                 // two items of a loop over independent items run their inner loops side by side (compile/loop-jam.js, speed tier)
  'leanRuntime',              // size tier: runtime walks link their simplest correct body (no hot/cold
                              // split, no chunked scan, no per-site hash fast arms) — the -Os profile
                              // of the string equality/hash family
  'scalarTypedLoopUnroll', 'scalarTypedNestedUnroll', 'scalarTypedArrayLen',
  'snapshotInit',
  'rationalConst',            // SEMANTIC precision lowering (rational constant carry, prepare/pre-eval.js):
                              // unset, it follows relaxedFloat; set, it holds at any level. Not a
                              // level-gated pass, so not in PASS_NAMES/ALL_OFF
  'splitBindings',            // an assignment of a function's own statement list declares its value as a
                              // binding of its own (prepare/split-bindings.js). A normal form of the
                              // source, at EVERY tier: what a parameter is used as (README, "Numeric
                              // export parameters") is read off it, and may not differ by level.
                              // Opt-out only, for a test of what a second write does to a binding.
  'stageMemo',                // a runtime function's result of the function stage is kept from compile to compile
                              // (optimize/stage-memo.js): opt-out, for a test of what the stage makes without it
  'whyNotSimd',               // diagnostic: print vectorizer rejection reasons
  'crPow',                    // opt-in experimental pow vectorization
  'approxPow',                // opt-in low-precision pow fifthroot gate (module/math.js emitPow)
  'noSimd',                   // suppress every jz-emitted v128 (lane vectorizer + SLP) — true scalar baseline
]

// Hot per-node pass flags: ONE list generates both the bitmask constants and the
// cfg→mask mapping (src/ctx.js OPTF/optFlagsOf), so a flag cannot exist in one
// and be missed in the other. Order = bit position — append-only. Every name
// must also be registered above; optimize/index.js asserts that at module load.
export const HOT_PASSES = ['inlineToNum', 'hashRmwFusion', 'inplaceStore',
  'devirtClosureTables', 'devirtDynProps', 'leanCheckedIdx']
