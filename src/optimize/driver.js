/**
 * The pass driver: `optimizeFunc` runs every per-function IR optimization on
 * one func node, a walk of the 'func' stage of the pass table
 * (optimize/pass-table.js), which holds their order, their flags and why. Each pass
 * lives in its own family module; this file binds each step to its pass.
 *
 * @module optimize/driver
 */
import { DBG_INVARIANTS } from '../debug.js'
import { markCount } from './address.js'
import { verifyFn } from '../ir.js'
import { stage, on } from './pass-table.js'
import { spliceRecursion } from './recurse.js'
import { loopRecursion } from './recursion-loops.js'
import { joinWordPairs } from './word-pairs.js'
import { stripDeadCanons } from './nan-canon.js'
import { sinkStores } from './sink-stores.js'
import { earlyStores } from './early-stores.js'
import { vectorizeLaneLocal } from './vectorize/index.js'
import { numberValues, narrowByteLoads, TAG, OFFSET, SUBSCRIPT, LOAD_AT, CONSTANT, STORED, SETTLED } from './numbering.js'
import {
  boolConvertToSelect, foldV128Memargs, inlinePtrOffsetFastPass, fusedRewrite, lowerToInt32Tails, refoldMemargs, foldLoadCasts, holdWordNumbers,
} from './peephole.js'
import { hoistInvariantPtrOffset, splitLoopPrivateScratch, hoistInvariantLoop, narrowLoopBound } from './licm.js'
import { promoteGlobals, settledGlobal } from './globals.js'
import { promoteCells } from './cells.js'
import { keepLocations } from './keep-locations.js'
import { unswitchTypedParamLoop, unswitchStringRepLoop } from './unswitch.js'
import { foldGuardedUpdates } from './guarded-update.js'
import { hoistTypedDecode } from './typed-decode.js'
import { foldShiftRemainder } from './shift-remainder.js'
import { narrowFloat32 } from './float32.js'
import { splitMissingWords } from './missing-words.js'
import { narrowInts, narrowWrappedWords } from './int-narrow.js'
import { specializeLoops } from './specialize.js'
import { mergeAliases } from './alias-locals.js'
import { combineGuards } from './guards.js'
import { wideAccumulator } from './wide-accumulator.js'
import { devirtSchemaReads, devirtConstFnArrayCalls } from './devirt.js'

// Each step's pass, `(fn, cfg, facts, st)`: `st` is what a step hands the steps after it in this function.
// (a list of pairs, as every stage's: pass-table.js `stage`)
// The lanes of a function's loops, or those of the copies alone. Whether a loop took any.
const lift = (fn, cfg, facts, copies) => {
  const lifted = vectorizeLaneLocal(fn, {
    copies,
    multiAcc: cfg.reduceUnroll === true,
    relaxedFloat: cfg.relaxedFloat === true,
    relaxedSimd: cfg.relaxedSimd === true,
    whyNot: cfg.whyNotSimd === true && !copies,
    pureFuncMap: facts.pureFuncMap || null,
    slp: cfg.slp !== false,  // SLP default-on
    crPow: cfg.crPow === true,
    pairIterations: cfg.pairIterations === true,
    unrollTrips: cfg.unrollTrips === true,
    // (a copy is no loop the emitter built: it is read off its own code)
    links: copies ? null : facts.loweringLinks, typedView: !!facts.typedView, shared: !!facts.shared, warn: facts.warn, verdicts: facts.loopVerdicts,
    // (or one this function sets nowhere, nor what it calls: a copy of it equals it throughout too)
    settled: (g) => settledGlobal(g, facts) || typeof fn[1] === 'string' && facts.effects?.sets(fn[1], g) === false, fresh: facts.freshTypedGlobals ?? null,
  })
  if (lifted && typeof fn[1] === 'string') facts.vectorized?.add(fn[1])
  return lifted
}

export const RUN = [
  ['holdWordNumbers', (fn) => holdWordNumbers(fn)],
  ['promoteCells', (fn) => promoteCells(fn)],
  ['nanCanon', (fn) => stripDeadCanons(fn)],
  ['hoistPtrType', (fn) => numberValues(fn, TAG)],
  ['hoistInvariantPtrOffset', (fn, cfg, facts) => hoistInvariantPtrOffset(fn, facts.effects)],
  ['hoistPtrOffset', (fn, cfg, facts) => numberValues(fn, OFFSET, facts.effects)],
  ['narrowLoopBound', (fn) => narrowLoopBound(fn)],
  // Unified LICM (replaces hoistInvariantToInt32 / PtrOffsetLoop / CellLoads), at both maturity points (idempotent).
  ['hoistInvariantLoop', (fn, cfg, facts) => hoistInvariantLoop(fn, facts)],
  ['fusedRewrite', (fn, cfg, facts) => fusedRewrite(fn, !!facts.hasBigint, !cfg?.leanRuntime, facts.loweringLinks, cfg?.intNarrow === false)],
  ['unswitchStringRepLoop', (fn, cfg, facts) => {
    if ((facts.fewFuncs ?? true) && fn.some(n => Array.isArray(n) && n[0] === 'local' && typeof n[1] === 'string' && n[1].endsWith('$ccsso'))) unswitchStringRepLoop(fn)
  }],
  ['shiftRemainder', (fn) => foldShiftRemainder(fn)],
  ['boolConvertToSelect', (fn) => boolConvertToSelect(fn)],
  ['hoistAddrBase', (fn) => numberValues(fn, SUBSCRIPT)],
  ['hoistInvariantLoop.late', (fn, cfg, facts) => hoistInvariantLoop(fn, facts)],
  // a chained kernel's out-parameter results stay in the locals that staged them, and the stores the chain overwrites go
  ['forwardStores', (fn, cfg, facts) => numberValues(fn, STORED, facts.effects)],
  // (a loop's every-round stores to a slot it never reads, stored as it leaves)
  ['sinkStores', (fn, cfg, facts) => sinkStores(fn, facts.effects)],
  // (one ready before a computation it does not read goes first)
  ['earlyStores', (fn, cfg, facts) => earlyStores(fn, facts.effects)],
  ['promoteGlobals', (fn, cfg, facts) => promoteGlobals(fn, facts.globalRefTypes, facts.effects)],
  ['unswitchTypedParamLoop', (fn, cfg, facts) => unswitchTypedParamLoop(fn, facts.f16)],
  // Vectorization is jz LOWERING — it always runs pre-watr (never in a post-watr
  // re-optimize). watr is the sole optimizer that runs after, and it preserves the
  // v128 the lift produces.
  // foldStrDispatchF64(fn) must not run directly on `fn` here: `fn` is the real,
  // standalone-callable function, and foldStrDispatchF64's "proven rawF64 param"
  // claim is unsound for a bare declared param (see buildPureFuncMap's note above —
  // under NaN-boxing an f64 param can carry a string/undefined/atom just as validly
  // as a real number). Folding `fn` directly would strip its own live runtime
  // string/atom dispatch, not just a copy used for proven-numeric inline
  // substitution — the `g(m.get(missingKey))` "+"-miscompile class. The
  // pureFuncMap-driven inline path (buildPureFuncMap, above in assemble.js) instead
  // folds a private CLONE for the one context where the substituted argument is
  // independently proven numeric (a per-lane typed-array read) — that's the only
  // place this fold is sound.
  ['vectorizeLaneLocal', (fn, cfg, facts) => { lift(fn, cfg, facts, false) }],
  // The vectorizer emits `v128.load/store (i32.add base K)` for the unrolled
  // multi-accumulator reduction (a[i],a[i+2],a[i+4]…) and stencil/strided reads:
  // one fewer i32.add per accumulator per iteration in hot dot/sum-style reduction loops.
  ['foldV128Memargs', (fn) => foldV128Memargs(fn)],
  ['guardedUpdate', (fn) => foldGuardedUpdates(fn)],
  // A view's length is fixed only where no buffer of the program resizes.
  ['typedDecode', (fn, cfg, facts) => { if (!facts.resizable) hoistTypedDecode(fn) }],
  // Const-fn-array dispatch devirt: emit tagged the call_indirect of
  // `constOps[idx](args)` — rewrite to a br_table of direct calls with
  // the original call_indirect as the always-sound default arm.
  ['devirtFnArrays', (fn, cfg, facts) => devirtConstFnArrayCalls(fn, facts, cfg)],
  ['devirtSchemaReads', (fn, cfg, facts) => devirtSchemaReads(fn, facts, cfg)],
  // (the inline tail is the per-site fast path of a conversion: where those
  // share their helper for size, `inlineToNum: false`, this one calls its own)
  ['splitMissingWords', (fn, cfg, facts) => splitMissingWords(fn, false, facts?.missingParams)],
  ['lowerToInt32Tails', (fn) => lowerToInt32Tails(fn)],
  // (the specializer hands on the plan it read last where it changed nothing after)
  ['specializeLoops', (fn, cfg, facts, st) => { const left = { plan: null }; st.copies = specializeLoops(fn, left); st.plan = left.plan }],
  ['splitMissingWords.late', (fn, cfg, facts, st) => { if (splitMissingWords(fn, true, facts?.missingParams)) st.plan = null }],
  ['narrowInts', (fn, cfg, facts, st) => narrowInts(fn, st.copies ?? null, cfg?.inlineToNum !== false, cfg?.wordTruncation ?? 'wide', st.plan ?? null)],
  // (a copy reads no missing value: a local and the number kept beside it are one there)
  ['mergeAliases', (fn, cfg, facts, st) => { if (st.copies) mergeAliases(fn, st.copies) }],
  // Over the integers: the guards of the copies, where one test decides many.
  ['combineGuards', (fn, cfg, facts, st) => { if (st.copies) combineGuards(fn) }],
  // A wide integer read only for its low word (an element offset) is that word;
  // the addresses it indexes take their constant parts into the memarg again.
  ['narrowWrappedWords', (fn, cfg, facts, st) => { st.wrapped = narrowWrappedWords(fn) }],
  ['refoldMemargs', (fn, cfg, facts, st) => { if (st.wrapped) refoldMemargs(fn) }],
  // The loops specializeLoops copied for the values their reads found, no test left in them: their lanes.
  ['liftCopies', (fn, cfg, facts, st) => { if (st.copies && lift(fn, cfg, facts, true)) foldV128Memargs(fn) }],
  // Wide fallback copies otherwise hide both the vector loop scaffold and checked-access i32 certificates.
  ['wideAccumulator', (fn) => wideAccumulator(fn)],
  ['narrowFloat32', (fn) => narrowFloat32(fn)],
  // A function's last call of itself: the next round of a loop around its body.
  ['recursionLoops', (fn, cfg) => loopRecursion(fn, cfg)],
  // A small function's calls of itself, each a copy of its body (as the passes above leave it,
  // the self-calls still plain `call` nodes: watr's inliner runs after this driver).
  ['recursionUnroll', (fn, cfg, facts) => spliceRecursion(fn, facts)],
  // A load only its bits are read of is the load of the integer type.
  ['foldLoadCasts', (fn) => foldLoadCasts(fn)],
  // A load an earlier one read, nothing stored between; then a part of a word read alone, the narrow load of it.
  ['reuseLoads', (fn, cfg, facts) => numberValues(fn, LOAD_AT, facts.effects)],
  ['narrowByteLoads', (fn) => narrowByteLoads(fn)],
  // A read of a local that holds a constant there: the constant, for the folds and the engine.
  ['propagateConstants', (fn) => numberValues(fn, CONSTANT)],
  // One a dominating test settled goes.
  ['settledTests', (fn, cfg, facts) => numberValues(fn, SETTLED, facts.effects)],
  // Two words that are the halves of one 64-bit value: that value, where it takes fewer operations.
  ['joinWordPairs', (fn, cfg, facts) => joinWordPairs(fn, facts.effects, facts.wordCalls)],
  // (a location a loop stores at an address it does not change, overlapped by no other access: a local across the loop)
  // (an element of an array held in a local through a loop is made the one NaN once, past it)
  ['keepLocations', (fn, cfg, facts) => { const passed = keepLocations(fn, facts); if (passed && cfg.nanCanon !== false) stripDeadCanons(fn, null, passed) }],
  // Preserve source-unrolled SSA scratch before propagation sinks its single
  // definition into a local.tee. The transform is gated while it matures.
  ['splitLoopPrivateScratch', (fn, cfg, facts) => splitLoopPrivateScratch(fn, facts)],
  // Plain arithmetic out of every loop with no vector code, the loop passes done (optimize/licm.js).
  ['hoistInvariantLoop.post', (fn, cfg, facts) => hoistInvariantLoop(fn, facts, true)],
  ['inlinePtrOffsetFast', (fn) => inlinePtrOffsetFastPass(fn)],
]
const STEPS = stage('func', RUN)
/** Whether a step that is on takes `fact` of the module. */
export const takesFact = (cfg, fact) => STEPS.some(s => s.takes.includes(fact) && on(s, cfg))
const DROPS_MEM = STEPS.map(e => e.drops.includes('mem'))

/**
 * Run all per-function IR optimizations on a single function node, as the
 * 'func' stage of optimize/pass-table.js lists them.
 *
 * @param fn  func IR node
 * @param cfg optional resolved config from resolveOptimize() — when omitted, all on.
 * @param facts what the passes read of the compile (wat/assemble/optimize-module.js
 *   passFacts): when omitted, none, and a pass that needs one keeps its hand.
 * (The former 'post' phase and its csePureExprLoop arm are deleted, and the
 * straight-line csePureExpr followed in the 2026-07 ablation sweeps — watr's
 * write-clock CSE reaches a smaller fixpoint on its own; jz's optimizer runs
 * exactly once, before watr. splitLoopPrivateScratch remains as the flag-gated
 * migration seed.)
 */
export function optimizeFunc(fn, cfg, facts = {}) {
  // Entry verify attributes an invalid-IR failure to EMIT (already bad here)
  // vs an optimizer pass (bad only at the exit check) — the jzify free-name
  // `local.get $__it_drain` class was pinned this way. Debug-only cost.
  if (DBG_INVARIANTS) { const bad = verifyFn(fn); if (bad) throw new Error(`[ir verify] fn ${fn[1]} invalid at optimizeFunc ENTRY (emit-produced): ${bad}`) }
  if (cfg && cfg.hoistPtrType === false &&
      cfg.hoistInvariantPtrOffset === false &&
      cfg.hoistInvariantLoop === false &&
      cfg.narrowLoopBound === false &&
      cfg.fusedRewrite === false &&
      cfg.hoistAddrBase === false &&
      cfg.unswitchStringRepLoop === false &&
      cfg.propagateLocals === false &&
      cfg.promoteGlobals === false &&
      cfg.sortLocalsByUse === false &&
      cfg.vectorizeLaneLocal === false &&
      cfg.inlinePtrOffsetFast === false) return
  const st = {}
  for (let i = 0; i < STEPS.length; i++) if (on(STEPS[i], cfg)) {
    const was = DBG_INVARIANTS && !DROPS_MEM[i] && markCount(fn)
    RUN[i][1](fn, cfg, facts, st)
    // (an access that had a region keeps it: a step that rebuilt one without its mark fails here,
    // unless its entry in the table says it drops the mark)
    if (was) { const now = markCount(fn); if (was.marked - now.marked > Math.max(0, was.accesses - now.accesses)) throw new Error(`[ir verify] ${RUN[i][0]} dropped the memory marks of ${was.marked - now.marked} accesses in ${fn[1]}`) }
  }
  // An optimizer pass that emits a malformed local — the class that otherwise dies
  // as an opaque watr "Duplicate/Unknown local $x" several phases on — is caught
  // here, pinned to the function and the bad name.
  if (DBG_INVARIANTS) { const bad = verifyFn(fn); if (bad) throw new Error(`[ir verify] optimize produced invalid IR in ${fn[1]}: ${bad}`) }
}
