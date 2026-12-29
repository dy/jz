/**
 * Optimization passes, partitioned by phase. The `level` presets pick which
 * passes are on by default; the user can override individual passes via an
 * object form (`{ level: 1, hoistAddrBase: true }`).
 *
 * Levels:
 *   0 — no pass but the sharing of slots among temporaries. Fastest compile, largest output.
 *       Useful for live coding: a variable of the source is the local it names.
 *       (A function has a local for every temporary its expressions took; an engine keeps a state
 *       for each local at each branch, so its memory to compile a function grows as the two
 *       multiplied: 12 GB in V8 for an `||` chain of 10,000 links, 0.35 with the slots shared.)
 *   1 — encoding/frame compactness (treeshake + local slots + fusedRewrite-inline).
 *       Cheap, no IR rewrites that perturb V8's tier-up shape.
 *       Interprocedural interval fixpoints start at level 2; callers can
 *       opt in with intervalRanges without enabling the other passes.
 *   2 — default. All stable jz passes + full watr (treeshake / dedupe / dedupTypes /
 *       coalesce / propagate / packData / fold / peephole / vacuum / mergeBlocks /
 *       brif / loopify / inlineOnce / …). `inline` stays off (watr's own default —
 *       opt-in only; can duplicate bodies).
 *   3 — level 2 + larger array/hash initial caps + `hoistConstantPool` off
 *       (inline `f64.const` over mutable globals); trades size for speed.
 *
 * String presets (the size↔speed tradeoff lives entirely in the unroll/scalar
 * knobs; watr is on for both):
 *   'size'  — loop/const unroll + lane vectorization off, tight scalar-replacement
 *             caps. Smallest wasm.
 *   'speed' — full nested unroll + lane vectorization (= level 3).
 * The default (level 2) has no string name — omit `optimize` or pass `2`.
 *
 * # Two-layer contract (this file vs watr/optimize)
 * Both layers walk the same S-expression IR; the boundary is KNOWLEDGE, not
 * representation:
 *   - THIS layer owns every pass that needs jz semantics — NaN-box layout
 *     (fusedRewrite's rebox folds, hoistPtrType), emit-side proofs stamped on
 *     func nodes (distinctParams), loop shapes as emit
 *     produces them (narrowLoopBound, hoistInvariantLoop, vectorizeLaneLocal),
 *     and ctx-derived module facts (hoistGlobalPtrOffset's typed-global set).
 *   - watr/optimize owns generic structural rewrites — const folding,
 *     copy-prop, branch/DCE/vacuum, dedupe, treeshake, and inlineOnce. One
 *     deliberate exception: guardRefine lives there despite NaN-box knowledge,
 *     because the dead tag-dispatch shapes it folds only EXIST after that
 *     layer's inlining, and its output feeds that layer's fold/branch cleanup
 *     within the same fixpoint rounds.
 * Sequencing: optimizeFunc runs ONCE, in the 'pre' phase (src/wat/assemble.js
 * optimizeModule), then watOptimize is the sole generic fixpoint optimizer. We never
 * re-run optimizeFunc after watr — doing so dropped reassigned-param tees and corrupted
 * SIMD frames. index.js may run only narrow whole-module proof repairs after watr
 * (stable pointer/cell hoists and masked pure-suffix guarding); those are idempotent,
 * fail-closed, and exist because watr can expose their final address/control shape.
 *
 * @module optimize/config
 */
// The registry lives in src/passes.js (single authority, zero imports — the
// compile context derives the hot bitmask from the same lists). Re-exported from index.js so
// existing consumers (test/passes.js, test/optimizer.js) keep their import site.
import { PASS_NAMES, TUNING_KEYS, HOT_PASSES } from '../passes.js'
export { PASS_NAMES, TUNING_KEYS }

// Registry↔bitmask coherence: every hot flag (HOT_PASSES, the bits of the
// context's OPTF) must be REGISTERED — a level-gated pass (PASS_NAMES) or a
// tuning mode (TUNING_KEYS) — so a flag added on one
// side but forgotten on the other fails at load, not as a silently-dead (or
// silently-always-off) optimization.
for (const n of HOT_PASSES) if (!PASS_NAMES.includes(n) && !TUNING_KEYS.includes(n))
  throw new Error(`OPTF flag '${n}' is not registered (PASS_NAMES / TUNING_KEYS) — register it or remove the flag`)

const ALL_ON = Object.freeze(Object.fromEntries(PASS_NAMES.map(n => [n, true])))
const ALL_OFF = Object.freeze(Object.fromEntries(PASS_NAMES.map(n => [n, false])))
// Default (level 2) preset body — shared with 'fast' below, which derives from it.
const L3_PRESET = Object.freeze({ ...ALL_ON, packRawLanes: true, hoistConstantPool: false, poolFloats: true, selectBits: true, maskOperands: true, searchLoops: true, carryStores: true, sinkStores: true, keepLocations: true, skipLatches: true, guardExtremes: true, relaxExtremes: true, joinExitTests: true, stillLoads: true, pairTests: true, shortAnds: true, testedChoices: true, unrollTrips: true, unrollRounds: true, packPairs: true, hoistVectorConsts: true, leadGathers: true, pointerExits: true, jumpPointers: true, ringLaps: true, earlyStores: true, leadChains: true, issueOrder: true, jamItems: true, arrayMinCap: 4, tableLoad: 2, reduceUnroll: true, relaxedFloat: true, relaxedSimd: true, inlineFns: true, inlineTiny: true, rotateLoops: true, watrLicm: true, watrLsr: true, watrProfile: 'speed', watrGuard: false, carryKeys: true, selectArmUpdates: true, wordTruncation: 'add' })
const L2_PRESET = Object.freeze({ ...ALL_ON, packRawLanes: true, nestedSmallConstForUnroll: 'auto', splitScratch: false, boolConvertToSelect: false, watrIfset: true, speculateSchemaBranches: false, recursionLoops: false, recursionUnroll: false, unswitchStringRepLoop: false, selectArmUpdates: false, guardedUpdate: false, typedDecode: false, inlinePush: false, watrProfile: 'speed', inlinePtrOffsetFast: false, guardedToInt32: false, splitFuncs: false, loopPasses: false, pairIterations: false, copySmallStates: false })

// The level off: no pass but the sharing of slots among the compiler's own temporaries, which
// rewrites no instruction (watr's coalesceLocals and localReuse rename a local to a slot another
// no longer holds; watr-tail.js shareTemps keeps the source's variables out of it).
const OFF = Object.freeze({ ...ALL_OFF, coalesceLocals: true })
/** Whether a config asks a pass beside the level off's own: what the plan's sweeps ask
 *  (compile/plan/common.js `optimizing`). */
export const optimizes = (cfg) => !!cfg && PASS_NAMES.some(n => cfg[n] && n !== 'coalesceLocals')

const LEVEL_PRESETS = Object.freeze({
  0: OFF,
  1: Object.freeze({ ...ALL_OFF, treeshake: true, sortLocalsByUse: true, coalesceLocals: true, fusedRewrite: true, promoteCells: true,
    // The formerly-implicit emit-time transforms ran at every truthy cfg — L1 keeps them.
    inlineToNum: true, hashRmwFusion: true, inplaceStore: true,
    devirtClosureTables: true, devirtDynProps: true, devirtSchemaReads: true, inlineDynCalls: true }),
  // Default (level 2 / 'balanced'): every stable pass + full watr. Pre-4.6.9 had to
  // force 'light' mode here (inline / inlineOnce / coalesce all off) to dodge the
  // W1a/W1b miscompiles; watr 4.6.9 fixes both, and the L2 default now runs the full
  // watr pipeline. `inline` stays off by watr's own default — opt-in only.
  // boolConvertToSelect off at the default level: it's a latency-for-size trade (adds a
  // const + op per site) that only pays off on serial recurrences — speed-tier only.
  2: L2_PRESET,
  // 'fast': COMPILE-BUDGET preset — level-2 shapes with watr (the final WAT
  // fixpoint) and the scan splits off. ~2-3× faster compiles on large inputs at
  // ~+30% output size (measured). This is the EXPLICIT form of the retired
  // hidden auto-tuner that used to flip watr:false past AST-size thresholds
  // (dead code changed retained code's bytes — the default must name ONE
  // stable pipeline). For REPL/bundler feedback loops, not shipping builds.
  fast: Object.freeze({ ...L2_PRESET, watr: false, splitCharScan: false, splitArrayScan: false }),
  // Empty builders reserve four elements. A sixteen-element floor retains
  // unused storage in short-lived lists; larger builders grow geometrically
  // or use their proven capacity. Named-property sidecars keep the common two-slot policy:
  // reserving eight slots for a single property retained 18 MB in jessie
  // without a repeatable runtime gain. Ordinary collection capacity is separate.
  // L3/'speed' turns watr's size pool (hoistConstantPool) OFF: it pools every
  // repeated literal by bytes saved, integers too, and a pooled integer is a
  // load where x64 had an immediate. poolFloats instead takes each nonzero float
  // literal from an immutable global, after every other pass
  // (optimize/pool-floats.js): V8 rematerializes a float constant through an
  // integer register at each use, where a global is one folded load. selectBits
  // makes a float select whose condition the data decides an integer select of
  // the operands' bits (optimize/select-bits.js): x64 V8 branches around a float
  // select, a conditional move needs no prediction; one between the two operands
  // of its own test (a running minimum) their SIMD pseudo-minimum, no transfer
  // between register files on the chain it carries. maskOperands moves a byte or
  // halfword mask over `^`/`|` onto the operand it narrows (optimize/mask-operands.js):
  // x64 V8 zero-extends a value still live into a register of its own, a move the core
  // renames away, where over the combination it extends a register into itself.
  // carryKeys gives a loop whose scalar reads a table at a key of itself and the
  // iteration's input (a byte-wise CRC) the next key as a scalar of its own, the
  // next input mixed into what the scalar keeps while the read is in flight
  // (compile/loop-recurrence.js): one xor leaves the chain of every iteration.
  // searchLoops gives a loop whose body is a guarded loop an innermost loop that
  // scans for the guard (optimize/search-loops.js): V8 unrolls an innermost loop
  // under one stack check, where each round of the scan paid a header and two
  // taken branches. leadGathers reads the next item's gather (a hash slot at a
  // key read from memory) while a loop over items searches from this one's
  // (optimize/lead-gathers.js): the mispredicted end of each search no longer
  // waits for the next slot's read. carryStores passes a round's last store to an
  // address its next round reads first through a local (optimize/carry-stores.js):
  // V8 forwards nothing across a back edge. skipLatches gives a test that skips a loop's
  // inner scan, a test of the scan's data, a copy of the rest of the round
  // (optimize/skip-latches.js): V8 lays code out as written, and the round that
  // skips the scan jumped past it to the latch.
  3: L3_PRESET,
  // 'size' tightens scalar/unroll caps; 'speed' = level 3. There is no 'balanced'
  // preset — it was a pure synonym for the default level 2 (omit `optimize` or pass 2).
  size: Object.freeze({
    ...ALL_ON,
    watrProfile: null,        // keep watr's OWN size-leaning default (outline/tailmerge/rettail on) — the one tier where those size-for-speed folds belong
    smallConstForUnroll: false, nestedSmallConstForUnroll: false, splitScratch: false, vectorizeLaneLocal: false, splitCharScan: false, splitArrayScan: false,
    countedLoops: false,      // a versioned loop keeps its original as the other arm — speed-for-size
    hoistGlobalConstLoads: false, maskedSuffixGuard: false,
    recursionLoops: false,    // a loop around a function for its last call: speed-only
    recursionUnroll: false,   // a function's body again for each of its calls of itself: speed-for-size
    unrollRecurrence: false,  // ×2 body duplication is a size regression — speed-only
    selectArmUpdates: false,  // latency-for-predictability trade — speed-only
    guardedUpdate: false,     // latency-for-predictability trade — speed-only
    typedDecode: false,       // an inline load or store beside each helper call: speed-for-size
    inlinePush: false,        // a push stores in place beside its growth call: speed-for-size
    forInUnroll: false,       // one body copy per schema key — speed-only
    clampPeel: false,         // edge-clamp peel triples a stencil loop (clamp-free interior + 2 edges) to vectorize — speed-only
    wrapRuns: false,          // a ring read by a remainder of the counter becomes two loops, one each side of the wrap: speed-for-size
    sentinelGuards: false,    // a sentinel guard copies its loop or block suffix — speed-only
    carryElements: false,     // a carried element adds a read before its loop and a local — speed-only
    loopCells: false,         // held cells keep the loop as written beside the copy that holds them: speed-only
    arrayViews: false,        // an array slice view keeps the ordinary slice beside its range copy — speed-for-size
    versionTypedBounds: false,// typed-bounds loop versioning duplicates every proven nest (guarded fast arm + checked twin, ×1.5-3 on small kernels) — the branchless checked reads alone are the size-tier lowering; speed-only trade
    wideAccumulator: false,   // i64-carried accumulator versions the loop (guarded fast clone + the f64 original) — speed-only
    specializeLoops: false,   // a specialized copy keeps the loop as written beside it: speed-only
    presenceClones: false,    // a copy of a function beside the original for its present-Number sites: speed-only
    sourceInlineDup: false,   // shared/exported source bodies stay outlined; single-use internal bodies still inline
    rawExports: false,        // the names of the exports the host hands out as they are, 24 bytes of a 220-byte kernel: the size tier's host calls each through its own function — speed-for-size
    rewindGuard: false,       // a comparison at each return of a rewound frame, sparing a call that allocated nothing the release: speed-for-size
    compact: false,           // the compaction of kept memory is ~4 KB of runtime where a call may keep memory: the size tier keeps what it stored — memory-for-size
    placeLargeBlocks: false,  // the allocator's placement branch and the gap before each large block: speed-for-size
    versionArrayPatterns: false, // a positional read beside each pull of the protocol: speed-for-size
    staticLocals: false,      // a static block's header segment and wide address constants outweigh the allocator call it saves (29 of the bench corpus larger, none smaller) — speed-for-size
    versionIntegralLoops: false, // an integral copy of a loop beside it: speed-for-size
    elementRuns: false,       // a run of element accesses written twice, under its guard and as written: speed-for-size
    unswitchLoops: false,     // a copy of a loop for each answer of a test it reads: speed-for-size
    reciprocalDivisors: false, // a copy of a loop for a power-of-two divisor: speed-for-size
    pairIterations: false,    // a second copy of a pixel loop's body, its inner loop beside the first's: speed-for-size
    splitLoopKinds: false,    // a copy of a loop where a name of several kinds holds a typed array, and of an export where a parameter does (narrow/param-abi.js): speed-for-size
    specializeCalledArgs: false, // a copy of a function for each named function a call passes to a parameter it calls: speed-for-size
    copyMakers: false,        // a copy of a class for each use its instances are made for (plan/maker-copies.js): speed-for-size
    splitByClosureArgs: false, // a copy of a function for each set of closures its calls pass a parameter it calls or reads through: speed-for-size
    callClosureFamilies: false, // a direct call for each closure a callee may be, under tests of its index, where one indirect call stood: speed-for-size
    splitArrayKinds: false,   // a copy of a function for each kind of array its callers hand it (narrow/param-abi.js): speed-for-size
    splitHostWorld: false,    // a copy of each function the host's world and the module's both call (narrow/param-abi.js): speed-for-size
    leanCheckedIdx: true,     // unproven typed reads emit the if-form (guard → direct load, else undefined) — ~6 ops/site smaller than the select-clamp form, which exists only so SPEED-tier kernel bodies stay branch-free for the SIMD lift (off here)
    guardedToInt32: false,    // a range test and a second truncation beside each ToInt32 — speed-only
    splitFuncs: false,        // a call and its moves per moved arm: the size tier keeps its functions whole
    loopPasses: false,        // a call and its moves per pass of a loop nest: the size tier keeps its functions whole
    refreshGrown: false,      // a forwarding test after each call that may grow an array: the size tier follows the forward on each read
    hoistForwardHops: false,  // a hop local per loop and a re-resolve after each call that may move a block: the size tier asks at each read
    copySmallStates: false,   // a copy of a machine's small state per jump to it: speed-for-size
    leanRuntime: true,        // `__str_eq`/`__str_hash` link their plain byte walks (the hot/cold split, the 4-byte chunking and the per-probe hash fast arms are speed-for-size)

    inlineToNum: false,      // unknown conversions share __to_num; the per-site number fast path trades bytes for speed
    boolConvertToSelect: false,  // adds a const + op per site — speed-only latency trade
    branchWraps: false,       // a branch where a select stood, three bytes a site in place of a value: speed-for-size
    inlinePtrOffsetFast: false,  // ~15 ops/site vs. one call — speed-only trade
    unswitchStringRepLoop: false, // duplicates the scan loop for SSO/heap — speed-only
    speculateSchemaBranches: false, // duplicates the dynamic fallback body — speed-only tagged-union PIC
    devirtIndirect: false,    // guards + duplicated args grow bytes — speed-only trade
    devirtFnArrays: false,    // speculative table arms retain the indirect fallback and duplicate bodies
    internStrings: false,     // the intern index costs ~16 B per eligible literal — speed-only trade
    promoteGlobals: false,    // snapshots a multi-read global into an entry local — pure speed (V8 can't CSE a mutable global); the snapshot is dead size weight at -Os
    hoistInvariantLoop: false,// LICM: hoists loop-invariants to entry temps — a speed/latency trade whose entry cost outweighs the per-iter saving in bytes
    scalarTypedLoopUnroll: 4, scalarTypedNestedUnroll: 8, scalarTypedArrayLen: 8,
    watrIfset: true,          // one-armed if→select IS a size win (~2 B/site — the block framing); wasm-opt -Oz does it too. Speed keeps it via boolConvertToSelect.
  }),
  // 'speed' === level 3: full watr (inlining on) + L3 cap/hash tuning, pool off.
  // reduceUnroll: a fold in lanes with up to eight independent accumulators (ILP/latency
  // hiding, ~3x on dot/FIR sums) — a size↔speed trade like the pool-off above, so
  // speed-only; level 2 / balanced / size keep the single-accumulator reduce.
  // relaxedFloat (public, `optimize: { relaxedFloat }`): every rewrite whose float answer
  // may differ from JavaScript's in its last bits: a sum or product reduced in lanes
  // (vectorize/folds.js, and with reduceUnroll in several accumulators), f32 lanes for f64
  // math over f32 data, pmax/pmin's sign of a zero, hoisted invariant terms of a dot, a
  // fused multiply-add, and constant chains carried as rationals (prepare/pre-eval.js:
  // `rationalConst` defaults to it). On at 'speed' only; off, a level keeps JavaScript's
  // float results (the bench lane `jz-exact` is 'speed' with it off).
  // relaxedSimd: the engine runs relaxed SIMD (Safari only behind a flag). With
  // relaxedFloat, f64x2 dot-pairs fold to f64x2.relaxed_madd (single fused VFMADD, one
  // rounding); a lane truncation a word test holds takes i32x4.relaxed_trunc, the
  // saturating one's answer there. Off (`optimize: { relaxedSimd: false }`), each takes
  // its standard form: mul then add, trunc_sat. speed-only.
  // (The outer-strip vectorizer is not level-gated here: exact as the base lane vectorizer is, it
  // runs whenever that does, at level 2 and up, `cfg.outerStrip !== false` at the call site.)
  speed: L3_PRESET,
})

/** The name of `names` a typo of `word` most likely meant, or null: within three
 *  edits, where a dropped, added or changed letter costs one (a dropped letter
 *  compared position by position shifted every later one). */
export const nearest = (word, names) => {
  const dist = (a, b) => {
    let prev = []
    for (let j = 0; j <= b.length; j++) prev.push(j)
    for (let i = 1; i <= a.length; i++) {
      const cur = [i]
      for (let j = 1; j <= b.length; j++)
        cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)))
      prev = cur
    }
    return prev[b.length]
  }
  let best = null, bestDist = 4
  for (const n of names) { const d = dist(word, n); if (d < bestDist) { best = n; bestDist = d } }
  return best
}

/**
 * Normalize the user's `opts.optimize` value into a flat config object.
 *
 *   resolveOptimize(undefined | true)         → the default: the speed tier's code with JavaScript's float results and no relaxed SIMD
 *   resolveOptimize(false | 0)                → all off
 *   resolveOptimize(1 | 2 | 3)                → preset for that level
 *   resolveOptimize('size' | 'speed')         → named preset ('speed' = level 3)
 *   resolveOptimize({ level: 1, watr: true }) → level 1 base, with watr forced on
 *   resolveOptimize({ level: 'size', vectorizeLaneLocal: true }) → 'size' base, override
 *   resolveOptimize({ hoistAddrBase: false }) → the default's base, hoistAddrBase off
 */
/** What `jz(src)` gives with no `optimize` (the owner's ruling of 2026-12-05: the default is the
 *  speed tier's code): every pass of 'speed' whose answer is JavaScript's on every engine with
 *  SIMD. 'speed' adds the two that are not: `relaxedFloat` (a float answer may differ in its last
 *  bits) and `relaxedSimd` (opcodes Safari runs only behind a flag). Level 2, the default until
 *  then, ran a loop that makes a number a word each pass 4.8 times as long as 'speed' on x64
 *  (bench/_loops/toint.mjs), and no lane of the bench timed it. */
const DEFAULT_PRESET = Object.freeze({ ...LEVEL_PRESETS.speed, relaxedFloat: false, relaxedSimd: false })

export function resolveOptimize(opt) {
  if (opt === false || opt === 0) return { ...OFF }
  if (opt === true || opt == null) return { ...DEFAULT_PRESET }
  // String() the level key: LEVEL_PRESETS has integer-literal keys (0..3), and the
  // self-compile kernel's computed member access `obj[numVar]` misreads a numeric VARIABLE
  // index against an object (returns undefined — literal `obj[2]` is fine), so a bare
  // `LEVEL_PRESETS[opt]`/`[baseLevel]` would drop the level-2 default to ALL_ON and
  // (worse, via the partial result) leave `watr` unset — disabling watOptimize.
  if (typeof opt === 'number' || typeof opt === 'string') {
    const p = LEVEL_PRESETS[String(opt)]
    // Unknown preset used to silently mean level 2 — a typo ('sped') then shipped
    // the wrong pipeline with no signal. (The levels 0-3 and 'fast' are the internal
    // flags' presets; the public option names the four values below.)
    if (!p) throw new Error(`optimize takes true, false, 'size' or 'speed'; got '${opt}'`)
    return { ...p }
  }
  if (typeof opt === 'object') {
    const named = typeof opt.level === 'number' || typeof opt.level === 'string'
    const base = named ? LEVEL_PRESETS[String(opt.level)] : DEFAULT_PRESET
    if (!base) throw new Error(`optimize.level takes true, false, 'size' or 'speed'; got '${opt.level}'`)
    const out = { ...base }
    for (const n of PASS_NAMES) {
      if (!(n in opt)) continue
      const v = opt[n]
      // Preserve sentinel value `nestedSmallConstForUnroll: 'auto'`
      // (resolved by a heuristic at emit time).
      if (n === 'nestedSmallConstForUnroll' && v === 'auto') out[n] = 'auto'
      else if (n === 'watr' && typeof v === 'object') out[n] = v
      else out[n] = !!v
    }
    // Tuning keys carry through — but ONLY registered ones. Every read site is
    // enumerated in TUNING_KEYS; an unregistered key would otherwise pass through
    // silently as a no-op, masking typos, so an unknown key must fail loudly with
    // the nearest registered name instead.
    for (const k of Object.keys(opt)) {
      if (PASS_NAMES.includes(k)) continue
      if (!TUNING_KEYS.includes(k)) {
        const near = nearest(k, [...PASS_NAMES, ...TUNING_KEYS])
        throw new Error(`Unknown optimize key '${k}'${near ? ` — did you mean '${near}'?` : ''} (registered passes: PASS_NAMES, tuning: TUNING_KEYS in src/passes.js)`)
      }
      out[k] = opt[k]
    }
    // noSimd: suppress EVERY jz-emitted v128 — both the lane vectorizer AND the SLP
    // store-pair packer. First-class here so `{ level:'speed', noSimd:true }` is a TRUE
    // scalar baseline whether passed nested or via the top-level opts.noSimd flag; the
    // SIMD-vs-scalar correctness oracles depend on it actually disabling SLP.
    if (out.noSimd) { out.vectorizeLaneLocal = false; out.slp = false }
    return out
  }
  return { ...ALL_ON }
}
