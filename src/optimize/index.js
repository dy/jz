/**
 * WASM IR post-emission optimizations.
 *
 * # Stage contract
 *   IN:  WAT-as-array IR (function body or module-level).
 *   OUT: equivalent WAT-as-array IR (same semantics, smaller encoding).
 *   INVARIANTS: semantics-preserving IR→IR rewrites. A pass is a function of the IR it
 *        is given and of the facts handed to it: no file here reads the compile context
 *        (what the passes read of the compile is read once, wat/assemble/optimize-module.js
 *        passFacts; what one hands back, a global an inline cache declares, goes through
 *        a fact's callback).
 *
 * Apply order matters, and it is one table (pass-table.js): every stage walks it,
 * each step with its flags, the steps it follows and why, the facts it takes and
 * makes, the emitter's marks it reads and drops; test/pass-table.js holds it.
 *
 * Passes:
 *   hoistPtrType      — repeated `(call $__ptr_type X)` on same X → single local.tee + local.get reuse
 *   fusedRewrite      — peephole rebox folds + inline ptr/is_* helpers + memarg-offset fold (one walk)
 *   sortLocalsByUse   — reorder local decls so hot ones get 1-byte LEB128 indices; a tape pass, run by src/link
 *   specializeMkptr   — `(call $__mkptr (i32.const T) (i32.const A) X)` → per-combo specialized helper (~4 B/site)
 *
 * Per-function passes run over sec.funcs + sec.stdlib + sec.start.
 * Whole-module passes see the full function list + globals map.
 *
 * Every pass lives in its own family module under src/optimize/; this entry
 * re-exports what the rest of the compiler consumes. The pass driver
 * (`optimizeFunc`, the fixed per-function apply order) lives in driver.js; the
 * generic peephole/rewrite walker lives in peephole.js.
 *
 * @module optimize
 */

export { SIMD_PINNED, LANE_PINS } from './vectorize/lane-tables.js'
export { inlinePureFnsInFn } from './vectorize/inline-pure.js'
export { hasIROp } from './ir-scan.js'

// Level/string presets + resolveOptimize(): level semantics, the jz-vs-watr contract.
export { PASS_NAMES, TUNING_KEYS, resolveOptimize, optimizes } from './config.js'

// What a call does, and the global/memory hoists that ask it.
export { solveEffects, lazyEffects } from './effects.js'
export {
  stablePtrGlobalNames, viewGlobalNames,
  hoistGlobalPtrOffset, hoistLoopGlobalPtrOffset, hoistStableGlobalConstLoads, guardMaskedVectorSuffix, typedGlobalByteLengths,
} from './globals.js'

export { specializeMkptr } from './specialize-mkptr.js'
export { scalarizeStaticScratch, dropStaticRoots, foldStaticArrays } from './static-scratch.js'
export { buildPureFuncMap } from './pure-funcs.js'

// The pass driver: the fixed per-function apply order.
export { optimizeFunc, takesFact } from './driver.js'
