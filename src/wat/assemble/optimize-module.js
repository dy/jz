/**
 * Whole-module + per-function optimization passes, plus the module-level
 * arena-rewind escape analysis (`applyArenaRewind`) it drives per function.
 *
 * Split out of assemble.js (pipeline-minimality slice) — pure move, no
 * behavior change. See ../assemble.js for the stage contract and
 * `.work/archive/assemble-outliers.md` §3-4: this is the one file in the split with
 * a real cross-seam call (`appendLateStdlib`, the late f64x2-vectorizer
 * stdlib top-up, lives in `./stdlib-pull.js`) — every other assemble/*.js
 * pair is fully independent.
 *
 * The stage is a walk of the pass table's 'module' entries (optimize/pass-table.js,
 * their order, flags and why); `optimizeFuncs` walks each function's. What the
 * passes read of the compile is read here, once a compile (`passFacts`): no
 * pass under src/optimize reads `ctx`.
 */

import parseWat from 'watr/parse'
import { ctx, checkpointed, eachChecked, declGlobal, warn, registerResetHook } from '../../ctx.js'
import { walkAst } from '../../ast.js'
import {
  optimizeFunc, takesFact, solveEffects, lazyEffects,
  hoistGlobalPtrOffset, hoistLoopGlobalPtrOffset, hoistStableGlobalConstLoads, guardMaskedVectorSuffix, typedGlobalByteLengths, hasIROp, stablePtrGlobalNames, viewGlobalNames,
  specializeMkptr, scalarizeStaticScratch, dropStaticRoots, foldStaticArrays, buildPureFuncMap, inlinePureFnsInFn,
} from '../../optimize/index.js'
import { stage, on } from '../../optimize/pass-table.js'
import { dataLen, dataBytes } from '../../static-data.js'
import { HEAP, LOOP_RECORD } from '../../../layout.js'
import { appendLateStdlib } from './stdlib-pull.js'
import { insertLoopRewinds } from '../../optimize/loop-rewind.js'
import { insertLoopCompacts } from '../../optimize/loop-compact.js'
import { quietOptimizedLoops } from '../../optimize/quiet-loops.js'
import { stageMemo } from '../../optimize/stage-memo.js'
import { outlineToInt32 } from '../../optimize/to-int32.js'
import { wordCalls } from '../../optimize/word-values.js'
import { hoistForwardHops } from '../../optimize/forward-hops.js'
import { disarmVectorizer } from '../../optimize/vectorize/state.js'
import { adviseSimdLoops } from '../../compile/plan/advise.js'
import { compactSlack } from '../../../module/core/stub-log.js'
const COMPACT_KERNELS = ['$__gc_begin', '$__gc_walk', '$__gc_move', '$__gc_end', '$__loop_due', '$__loop_next', '$__loop_paced', '$__loop_later']

// The vectorizer's module state starts each compile disarmed (optimize/vectorize/state.js).
registerResetHook(disarmVectorizer)

/**
 * What the optimizer's passes read of the compile: one value a compile, read
 * when the module stage starts. The facts the stage derives of the module as
 * it stands (what each call does, the pure functions, the quiet loops) join it
 * as they are made; `icSite`, `warn`, `vectorized` and `loopVerdicts` are
 * what the passes hand back.
 */
export const passFacts = (cfg) => ({
  // the program
  hasBigint: ctx.plans.bigint,
  funcCount: ctx.funcs.list.length, fewFuncs: ctx.funcs.list.length <= 64,
  exports: ctx.funcs.exports,
  imports: ctx.module.imports, callsNothing: ctx.module.callsNothing, keepsNothing: ctx.module.keepsNothing,
  f16: ctx.linkDemand.f16, typedView: ctx.linkDemand.typedView,
  resizable: ctx.features.resizable,
  // the memory and the module's bindings
  shared: ctx.memory.shared, memoryMax: ctx.memory.max,
  staticData: dataBytes,
  globals: ctx.scope.globals, globalTypes: ctx.scope.globalTypes, globalValTypes: ctx.scope.globalValTypes,
  typedGlobalBytes: typedGlobalByteLengths(ctx.scope.globalTypedLen, ctx.scope.globalTypedElem),
  // (where the program resizes buffers a view's length is its buffer's to bound, not a word: compile/emit-func.js)
  viewGlobals: ctx.features.resizable ? null : viewGlobalNames(ctx.scope.globalTypedElem),
  freshTypedGlobals: ctx.scope.freshTypedGlobals, presentTypedGlobals: ctx.scope.presentTypedGlobals, consts: ctx.scope.consts, userGlobals: ctx.scope.userGlobals,
  // promoteGlobals' types, by `$name`, of the bindings as the stage starts
  globalRefTypes: cfg?.promoteGlobals !== false && ctx.scope.globalTypes
    ? new Map([...ctx.scope.globalTypes].map(([k, v]) => [`$${k}`, v])) : null,
  // what the emitter proved and marked
  loweringLinks: ctx.plans.loweringLinks,
  staticArrs: ctx.scope.staticArrs, constFnArrays: ctx.scope.constFnArrays, hasFnArrays: (ctx.scope.constFnArrays?.size ?? 0) > 0,
  arrResized: ctx.types.arrResized, nameEscapes: ctx.types.nameEscapes,
  schemas: ctx.schema.list, schemasByProp: ctx.schema._byProp, hasSchemas: (ctx.schema.list?.length ?? 0) > 0,
  fieldKind: ctx.summary ? (sid, prop) => ctx.summary.fieldKind(sid, prop) : null,
  slotBits: ctx.summary ? (sid, prop) => ctx.schema.slotBits(sid, prop) : null,
  // the runtime
  includes: ctx.core.includes, stdlib: ctx.core.stdlib,
  compactLoopLabels: ctx.plans.compactLoopLabels, rewindLoopLabels: ctx.plans.rewindLoopLabels,
  compactSlack: compactSlack(),
  // made by the stage
  missingParams: null, effects: null, stableGlobals: null, pureFuncMap: null, dvArmFns: null,
  quietLoops: null, masked: null, wordCalls: null,
  // handed back
  vectorized: new Set(),
  // (each source loop's verdict, where a warnings sink asks: optimize/vectorize/index.js)
  loopVerdicts: ctx.warnings ? new Map() : null,
  warn,
  icSite: () => {
    // A site's inline cache: two globals of its own (optimize/devirt.js devirtSchemaReads).
    const site = ctx.runtime.icSites = (ctx.runtime.icSites ?? 0) + 1
    declGlobal(`__ic_hi${site}`, 'i64', -1); declGlobal(`__ic_slot${site}`, 'i32')
    return site
  },
})

// The per-function steps two module steps walk (`hoistGlobalPtr`, `hoistGlobalConstLoads`).
export const GLOBAL_PTR = [
  ['hoistGlobalPtrOffset', (fn, cfg, facts, st) => { st.snapshots = hoistGlobalPtrOffset(fn, facts.stableGlobals, facts.effects, facts.viewGlobals) }],
  ['hoistLoopGlobalPtrOffset', (fn, cfg, facts, st) => hoistLoopGlobalPtrOffset(fn, facts.stableGlobals, facts.effects, st.snapshots ?? null, facts.viewGlobals)],
]
export const GLOBAL_LOADS = [
  ['hoistStableGlobalConstLoads', (fn, cfg, facts) => { if (facts.typedGlobalBytes.size) hoistStableGlobalConstLoads(fn, facts.effects, facts) }],
  ['guardMaskedVectorSuffix', (fn, cfg, facts) => { if (facts.masked.has(fn)) guardMaskedVectorSuffix(fn, facts.effects, facts) }],
]
const GLOBAL_PTR_STEPS = stage('globalPtr', GLOBAL_PTR), GLOBAL_LOADS_STEPS = stage('globalLoads', GLOBAL_LOADS)

// Each module step, `(sec, cfg, facts, ms)`: `ms` holds the stage's timer `t`, the module's
// functions once the helpers specializeMkptr adds are in (`funcs()`), and what each call does
// (`effects()`, optimize/effects.js), solved where a step first asks.
export const MODULE = [
  // The program's parameters that hold an integer or undefined and are read by the word (compile/narrow/words.js),
  // named for the pass that holds them so in a function (optimize/missing-words.js).
  ['missingParams', (sec, cfg, facts) => {
    const nodes = new Map(sec.funcs.map(fn => [fn[1], fn]))
    facts.missingParams = new Map()
    for (const { name, sig } of ctx.funcs.list) {
      const fn = nodes.get('$' + name), held = new Set(sig?.params.filter(p => p.mayMiss).map(p => '$' + p.name))
      if (fn && held.size) facts.missingParams.set(fn[1], fn.filter(c => c[0] === 'param').map(c => c[2] === 'f64' && held.has(c[1]) ? c[1] : null))
    }
  }],
  // (a binding of static typed storage the compaction never moves is no root of it)
  ['dropStaticRoots', (sec, cfg, facts, ms) => ms.t('dropStaticRoots', () => dropStaticRoots([...sec.funcs, ...sec.stdlib, ...sec.start], facts))],
  // (a binding of a static array of Numbers the program only indexes is the array's address)
  ['staticArrays', (sec, cfg, facts, ms) => ms.t('staticArrays', () => foldStaticArrays([...sec.funcs, ...sec.stdlib, ...sec.start], facts))],
  ['staticScratch', (sec, cfg, facts, ms) => ms.t('staticScratch', () => scalarizeStaticScratch([...sec.funcs, ...sec.stdlib, ...sec.start], facts))],
  // (specializePtrBase and sortStrPoolByFreq deleted: byte-identical output with
  // both disabled across the bench + examples corpora AND the self-compile kernel at
  // every watr tier — watr's own inlining/offset folding subsumed them. ~350ms/corpus.)
  ['specializeMkptr', (sec, cfg, facts, ms) => ms.t('specializeMkptr', () =>
    specializeMkptr([...sec.funcs, ...sec.stdlib, ...sec.start], wat => sec.stdlib.push(parseWat(wat, { loc: false }))))],
  // Share function-entry snapshots with the loop-scoped complement. Both use the same write proof.
  ['hoistGlobalPtr', (sec, cfg, facts, ms) => ms.t('hoistGlobalPtr', () => {
    const stable = stablePtrGlobalNames(facts.globalValTypes)
    if (!stable.size) return
    facts.stableGlobals = stable
    facts.effects = ms.effects()
    for (const s of ms.funcs()) { const st = {}; for (let i = 0; i < GLOBAL_PTR_STEPS.length; i++) if (on(GLOBAL_PTR_STEPS[i], cfg)) GLOBAL_PTR[i][1](s, cfg, facts, st) }
  })],
  // The pure-function map for the calls the lanes read through (vectorize/flat.js), before the
  // per-function vectorizer runs — the vectorizer is jz lowering (pre-watr), so it needs
  // its inline candidates now, not after watr. Bodies are still clean scalar here.
  ['pureFuncMap', (sec, cfg, facts, ms) => { const map = buildPureFuncMap(ms.funcs()); if (map.size) facts.pureFuncMap = map }],
  // jz semantic inlining (LOWERING) — inline pure user functions into their call sites BEFORE the
  // vectorizer, so it sees the callee arithmetic (the pow/decode a colour helper hides). jz owns
  // this because the decision is purity+type-driven; watr keeps only mechanical residual inlining.
  // Gated to SINGLE-CALLER pure functions: inlining the sole call site is a guaranteed win (removes
  // the call AND the now-dead function, zero size cost). Multi-caller small helpers stay watr's
  // size-gated mechanical job at the speed tier — jz doesn't duplicate that.
  // SMALL single-caller only: inlining a small pure helper (a `spow`/`decode` colour term) into its
  // sole caller exposes its arithmetic to the vectorizer at zero size cost. Inlining a LARGE function
  // (a whole conversion loop) is neutral-to-harmful (worse layout/regalloc, measured on colorpq), and
  // watr's own inlineOnce already handles the mechanical single-caller case — so jz stays out of it.
  // OPT-IN (default off): correct + fuzz-clean, but inlining across the corpus changes a lot of
  // pinned output-shape assertions for no measured bench win (the current regressions are outer-strip/
  // widening recognition + watr wasm-opt-class, not inlining). Kept as the architectural home for
  // semantic inlining, enabled per-compile via `optimize.inlinePureFns: true`, until a real case pays.
  ['inlinePureFns', (sec, cfg, facts, ms) => {
    const pureFuncMap = facts.pureFuncMap
    if (pureFuncMap) ms.t('inlinePureFns', () => {
      const callCount = new Map()
      for (const s of ms.funcs()) walkAst(s, { enter: n => {
        if ((n[0] === 'call' || n[0] === 'return_call') && typeof n[1] === 'string') callCount.set(n[1], (callCount.get(n[1]) || 0) + 1)
      } })
      const nodeCount = (n) => { let c = 0; walkAst(n, { enter: () => { c++ } }); return c }
      const INLINE_MAX = 48
      const canInline = new Set([...pureFuncMap.keys()].filter(name =>
        callCount.get(name) === 1 && nodeCount(pureFuncMap.get(name)) <= INLINE_MAX))
      if (canInline.size) { const idRef = { next: 0 }; for (const s of ms.funcs()) inlinePureFnsInFn(s, pureFuncMap, idRef, canInline) }
    })
  }],
  // Candidate bodies for devirt arm inlining and block-narrowing
  // (devirtConstFnArrayCalls): the UNFILTERED name→fn map of const-fn-array
  // element bodies. No purity filter: the inliner enforces
  // straight-line shape itself, and an arm executes exactly when the original
  // call did, so side-effecting bodies substitute safely.
  ['dvArmFns', (sec, cfg, facts, ms) => {
    if (!facts.constFnArrays?.size) return
    const candNames = new Set()
    for (const list of facts.constFnArrays.values()) for (const c of list) candNames.add(`$${c.name}`)
    facts.dvArmFns = new Map(ms.funcs().filter(f => Array.isArray(f) && candNames.has(f[1])).map(f => [f[1], f]))
  }],
  ['optimizeFuncs', (sec, cfg, facts, ms) => ms.t('optimizeFuncs', () => {
    facts.effects = ms.effects()
    // (what a call of register operations alone computes: optimize/word-pairs.js reads it as those words)
    facts.wordCalls = cfg?.intNarrow === false ? null : wordCalls(ms.funcs())
    // a runtime function's result is kept from compile to compile (optimize/stage-memo.js), but where a
    // compile's garbage dies with its phases
    const kept = stageMemo(cfg, !!(ctx.transform.phaseEach || ctx.transform.phaseCheckpoint)), lib = new Set(sec.stdlib)
    const run = (func, read, flags) => optimizeFunc(func, flags, read)
    const one = (func, read) => { if (!(kept && lib.has(func) && kept(func, read, run))) optimizeFunc(func, cfg, read) }
    // (what each call does is solved here, ahead of the first function, where a step takes it: a large program's go to
    // threads, src/threads, and read the same answers as the functions of one that goes through them one by one)
    if (takesFact(cfg, 'effects')) facts.effects.tables()
    if (ctx.transform.threads?.funcs(ms.funcs(), cfg, facts, func => lib.has(func), one)) return
    // (each function's passes keep nothing of their own past it: a hosted compile's phases)
    eachChecked(ms.funcs(), func => { one(func, facts) })
  })],
  // The functions the lane vectorizer lifted, for the pins of watr's inliner (compile/index.js programPins).
  ['vectorizedFns', (sec, cfg, facts) => { ctx.plans.vectorizedFns = facts.vectorized }],
  // The SIMD advisories of the loops no copy of which lifted, with the lift's cause (compile/plan/advise.js).
  ['simdAdvice', (sec, cfg, facts) => { if (facts.loopVerdicts) adviseSimdLoops(facts.loopVerdicts) }],
  // A site's inline cache (optimize/devirt.js) may hold a layout JSON.parse
  // registered, whose id `__clear` reissues: the reset empties every site.
  ['clearIcSites', (sec) => {
    if (!ctx.runtime.icSites) return
    const clear = sec.stdlib.find(f => Array.isArray(f) && f[0] === 'func' && f[1] === '$__clear')
    if (clear) for (let s = 1; s <= ctx.runtime.icSites; s++) clear.push(['global.set', `$__ic_hi${s}`, ['i64.const', -1]])
  }],
  // A specialized copy that allocates nothing as optimized: no release test, rewind or compaction (optimize/quiet-loops.js).
  ['quietCopies', (sec, cfg, facts, ms) => ms.t('quietCopies', () => { facts.quietLoops = quietOptimizedLoops(sec, facts) })],
  // Per-iteration arena rewinds (optimize/loop-rewind.js).
  ['loopRewinds', (sec, cfg, facts, ms) => {
    if (ctx.plans.rewindLoopLabels) ms.t('loopRewinds', () => { insertLoopRewinds(sec.funcs, ctx.plans.rewindLoopLabels, facts); ctx.plans.rewindLoopLabels = null })
  }],
  ['loopCompacts', (sec, cfg, facts, ms) => {
    if (ctx.plans.compactLoopLabels) ms.t('loopCompacts', () => {
      // each site's window, the slack to begin with (optimize/loop-compact.js)
      const windows = insertLoopCompacts(sec.funcs, ctx.plans.compactLoopLabels, facts)
      for (const name of windows) declGlobal(name, 'i32', facts.compactSlack)
      if (windows.length) ctx.plans.hasCompactLoops = true
      ctx.plans.compactLoopLabels = null
    })
  }],
  // A receiver a loop never rebinds: its forward hop once before the loop and
  // after each call that may move a block (optimize/forward-hops.js).
  ['forwardHops', (sec, cfg, facts, ms) => ms.t('forwardHops', () => {
    const fx = facts.effects = ms.effects()
    for (const fn of [...sec.funcs, ...sec.stdlib, ...sec.start]) hoistForwardHops(fn, fx, facts.globalTypes)
  })],
  ['hoistGlobalConstLoads', (sec, cfg, facts, ms) => ms.t('hoistGlobalConstLoads', () => {
    const wantLoads = cfg.hoistGlobalConstLoads !== false && facts.typedGlobalBytes.size > 0
    // The guarded form necessarily writes a declared v128 local. Keep scalar
    // programs on the old allocation-free path; only SIMD functions pay for
    // the DAG-safe deep opcode probe.
    const simd = cfg.maskedSuffixGuard !== false ? ms.funcs().filter(fn =>
      fn.some(n => Array.isArray(n) && n[0] === 'local' && n[2] === 'v128')) : []
    const masked = new Set(simd.filter(fn => hasIROp(fn, 'v128.bitselect')))
    if (!wantLoads && !masked.size) return
    facts.effects = ms.effects()
    facts.masked = masked
    for (const s of ms.funcs()) for (let i = 0; i < GLOBAL_LOADS_STEPS.length; i++) if (on(GLOBAL_LOADS_STEPS[i], cfg)) GLOBAL_LOADS[i][1](s, cfg, facts, null)
  })],
  ['outlineToInt32', (sec, cfg, facts, ms) => ms.t('outlineToInt32', () => outlineToInt32([...sec.funcs, ...sec.stdlib, ...sec.start], wat => sec.stdlib.push(parseWat(wat, { loc: false }))))],
  // The lane vectorizer can inject f64x2 stdlib mirrors ($math.log_v, $math.cos2, …)
  // absent from the already-pulled+treeshaken module. Append any now-referenced mirror
  // body to sec.stdlib — the pre-watr analogue of index.js's post-watr appendLateStdlib.
  ['appendLateStdlib', (sec, cfg, facts, ms) => ms.t('appendLateStdlib', () => appendLateStdlib(ms.funcs(), sec.stdlib))],
]
const MODULE_STEPS = stage('module', MODULE)

/**
 * Phase: whole-module + per-function optimization passes.
 */
export function optimizeModule(sec, profiler) {
  const t = profiler?.time ? (name, fn) => profiler.time(`optMod:${name}`, () => checkpointed(fn)) : (_, fn) => checkpointed(fn)
  const cfg = ctx.transform.optimize
  const facts = passFacts(cfg)
  // What each call does, solved where a step first asks. A loop's compaction goes in
  // after the steps that read it (loopCompacts): its kernels count as called already.
  const later = facts.compactLoopLabels?.size ? new Map([...facts.compactLoopLabels.keys()].map(name => [name, COMPACT_KERNELS])) : null
  const { imports, callsNothing } = facts
  let allFuncs = null, effects = null
  const ms = {
    t,
    funcs: () => allFuncs ??= [...sec.funcs, ...sec.stdlib, ...sec.start],
    effects: () => effects ??= lazyEffects(() => t('effects', () => solveEffects(ms.funcs(), { imports, callsNothing, later }))),
  }
  for (let i = 0; i < MODULE_STEPS.length; i++) if (on(MODULE_STEPS[i], cfg)) MODULE[i][1](sec, cfg, facts, ms)
  // (the outermost loop's record stands between the data and the heap: module/core/reach.js `__loop_open`)
  const dataEnd = dataLen(), outer = ctx.core.includes.has('__loop_open') ? LOOP_RECORD.OUTER : 0
  // Past HEAP.PTR_ADDR the static data covers the cell the host's allocator keeps its
  // pointer in when the module exports no heap of its own (interop.js), and a host
  // allocation overwrites the data's last word: 1024 bytes of it, the exponentials'
  // table alone, lost its last entry's tail to the first memory.Float64Array.
  if (dataEnd > (outer ? HEAP.START - outer : HEAP.PTR_ADDR) && !ctx.memory.shared) {
    // 64-byte heap-base alignment: the compiler's own vectorizer emits v128
    // stream loads/stores, and a heap base that isn't 64-byte aligned makes
    // every such access straddle cache lines on memory-bound kernels — a real,
    // measurable slowdown that a single unrelated prelude-size change can
    // trigger by shifting the base's alignment. Cache-line alignment makes
    // perf immune to prelude size changes — without it every stdlib edit
    // re-rolls the layout lottery.
    // Past the data's end, never at it: an empty array of the data's own may end there, and its
    // pointer would be the first mark (module/core.js __alloc_hdr).
    // Cost: ≤64 bytes of memory per module, zero code bytes.
    const heapBase = (dataEnd + outer + 64) & ~63
    // Non-shared memory always carries a $__heap global — start it past the
    // static data so the bump allocator never overwrites a literal. `__heap_reset`
    // seeds to the same data end (its runtime value is overwritten by `__start`'s
    // tail capture for modules that init-allocate; this seed serves modules with no
    // `__start`, where the data end IS the correct rewind point). `__clear` reads
    // `$__heap_reset` directly, so no per-function constant patch is needed.
    declGlobal('__heap', 'i32', heapBase, { export: '__jz_heap' })
    if (ctx.scope.globals.has('__heap_reset')) declGlobal('__heap_reset', 'i32', heapBase)
    if (ctx.scope.globals.has('__heap_start')) declGlobal('__heap_start', 'i32', heapBase)
  }
}
