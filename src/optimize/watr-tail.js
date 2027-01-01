import { foldWrappedWords, narrowBoxedLocals, narrowFlagLocals } from './int-narrow.js'
/**
 * The final-optimizer tail, shared VERBATIM by the host pipeline (index.js)
 * and the self-compile kernel (scripts/self.js): watr option construction +
 * the single post-watr proof repair. One module so the two pipelines cannot
 * drift — the kernel previously duplicated a subset of the option logic and
 * omitted ifset tiering, inlineWrappers, watr LICM, the size-guard policy,
 * the large-module unroll2 rule, boundary pins, and the pointer repair,
 * so kernel O2/O3 output diverged from native on the same source.
 *
 * Cycle-free: imports only watr and src/optimize (no index.js, no ctx-heavy
 * compile modules) — safe for the kernel's minimal module graph.
 *
 * @module optimize/watr-tail
 */
import { shareSplitSlots } from './split-slots.js'
import { dropDeadWrites, dropSelfWrites } from './dead-writes.js'
import watOptimize, { vacuum, mergeBlocks, propagate, mergeLocals, coalesceLocals, localReuse, sortLocals, bool, conditions, poolConstants, deadcode, unbranch, normalize as watrPasses } from 'watr/optimize'
import { constWords, hexHalf } from '../static-data.js'
import {
  SIMD_PINNED, LANE_PINS, solveEffects,
} from './index.js'
import { mathKernel, effectsOf } from './effects.js'
import { guardToInt32 } from './to-int32.js'
import { guardTables } from './guard-tables.js'
import { poolFloatConstants } from './pool-floats.js'
import { orderGlobals } from './order-globals.js'
import { coldArms } from './cold-arms.js'
import { quietReceivers } from './quiet-receivers.js'
import { selectBits, laneExtremes } from './select-bits.js'
import { unsignedDivision } from './unsigned-div.js'
import { unrollTrips } from './unroll-trips.js'
import { unrollRounds } from './unroll-rounds.js'
import { packOperands } from './pack-operands.js'
import { hoistVectorConsts } from './vectorize/hoist-consts.js'
import { packRawLanes } from './vectorize/pack-raw.js'
import { truncChoice } from './trunc-choice.js'
import { constBases } from './const-bases.js'
import { selectArms } from './select-arms.js'
import { shareQuotients } from './share-quotients.js'
import { maskOperands } from './mask-operands.js'
import { lowBits } from './low-bits.js'
import { searchLoops } from './search-loops.js'
import { leadGathers } from './lead-gathers.js'
import { skipLatches } from './skip-latches.js'
import { guardExtremes } from './extreme-guards.js'
import { hoistStillLoads } from './still-loads.js'
import { pairTests } from './pair-tests.js'
import { shortAnds } from './short-ands.js'
import { relaxExtremes } from './relaxed-extremes.js'
import { foldTestedChoices, foldCheckedCompares } from './tested-choices.js'
import { branchChoices } from './branch-choices.js'
import { wordReads } from './word-reads.js'
import { carryStores } from './carry-stores.js'
import { pointerExits } from './pointer-exits.js'
import { jumpPointers } from './jump-pointers.js'
import { ringLaps } from './ring-laps.js'
import { branchWraps } from './wrap-branches.js'
import { leadChains } from './lead-chains.js'
import { issueOrder } from './issue-order.js'
import { splitFuncs, loopPasses } from './split-funcs.js'
import { inlineTiny } from './inline-tiny.js'
import { numberValues, CHECKED, SETTLED, SETTLED_CHECKED } from './numbering.js'
import { joinReads } from './byte-reads.js'
import { stage, on } from './pass-table.js'
import { DBG_INVARIANTS, assertTree } from '../debug.js'
import { optimizes } from './config.js'
import { T } from '../ast.js'
import { ERR, errorCodeLiteral } from '../../err-codes.js'

// A runtime helper's cold half, split off so the engine inlines the hot head
// (module/core.js `__rem`, its long division `__rem_div`; the element heads,
// layout.js numTypedWat, the length dispatchers', `__str_eq`'s and a record
// store's, module/collection/record.js): the single-caller inliner would splice it back.
// Static seed data is live through this helper. Preserve that ownership edge
// until late data stripping; inlining would leave untracked raw addresses.
// The arena rewind's cold paths (optimize/arena-rewind.js): a frame's release
// and the outermost frame's entry, which every conditional frame would carry,
// and what a loop that gives memory back does past its due and as it ends open
// (module/core/reach.js `__loop_due`, `__loop_close`), once per 64 KiB its rounds made.
// ToNumber (module/number.js `__to_num`, some 1,200 nodes): spliced into a
// sole caller it grows the module (4 bytes at size, 12 at speed, in most of
// the bench cases that link it).
// The note of a key a table takes as a new entry (module/core.js `__ink_note`):
// the insertion arm of a table's kernel calls it, and spliced there a loop that
// only counts carries its body.
// The holes of a fresh array (module/array.js `__arr_holes`): spliced into the one
// `new Array(n)` of a program it is the loop the function keeps out of its caller.
const OUT_OF_LINE = ['$__arr_holes', '$__rem_div', '$__len_tail', '$__length_tail', '$__length.value_tail', '$__typed_idx_tail',
  '$__typed_idx_tagged_tail', '$__arr_typed_set_idx_tail', '$__arr_typed_obj_set_idx_tail', '$__typed_set_idx_tagged_tail',
  '$__str_eq_tail', '$__rec_set_tail', '$__static_str', '$__frame_give', '$__frame_outer', '$__frame_late', '$__loop_open', '$__loop_give', '$__loop_next', '$__loop_due', '$__loop_close', '$__loop_unwind', '$__loop_paced', '$__loop_later', '$__to_num', '$__ink_note']

/**
 * Compute the watr optimizer options for a resolved jz `optimize` config (see
 * `resolveOptimize`) — the single source of truth for "which watr passes does THIS
 * jz tier ask for". A caller that already holds a resolved cfg (e.g.
 * scripts/audit-fixpoint.mjs, re-running watr on jz's own output to check
 * idempotence) builds the IDENTICAL options jz's own pipeline used, instead
 * of drifting to watr's bare defaults — which lean size (outline/tailmerge/rettail
 * ON) and would misreport a deliberate speed-tier trade as a missed rewrite.
 * `funcCount`/`boundaryPins` are the two refinements that need live compile ctx
 * (module function count, JS-boundary vectorized fn names) — omit them for a
 * cfg-only approximation (fine for small/synthetic corpora).
 * @returns {Object|false} watr options, or `false` when `cfg.watr` is off.
 */
export function resolveWatrOpts(cfg, { funcCount = 0, boundaryPins = [] } = {}) {
  if (!cfg.watr) return false
  let watrOpts = typeof cfg.watr === 'object' ? { ...cfg.watr } : true
  if (cfg.vectorizeLaneLocal) {
    // Off at the speed tier: watr's loopify collapses the while-idiom to
    // `loop { if C { …; br } }` (an UNfused back-jump — no win) AND would mangle the
    // lane-vectorizer's loop shape. jz's own `rotateLoops` (optimize/index.js, post
    // phase) does the rotation instead, emitting the FUSED `br_if $loop C` back-edge.
    if (watrOpts === true) watrOpts = { loopify: false }
    else if (typeof watrOpts === 'object' && watrOpts.loopify === undefined) watrOpts.loopify = false
  }
  if (cfg.devirtIndirect) {
    if (watrOpts === true) watrOpts = { devirt: true }
    else if (typeof watrOpts === 'object' && watrOpts.devirt === undefined) watrOpts.devirt = true
  }
  // Multi-caller small-function inlining (size-for-speed): on at the 'speed'/level-3
  // tier only, like devirt above. Removes call overhead from hot inner loops at the
  // cost of duplicating tiny bodies; level 2 (and the size budgets measured there)
  // stay untouched.
  if (cfg.inlineFns) {
    if (watrOpts === true) watrOpts = { inline: 'simd' }
    else if (typeof watrOpts === 'object' && watrOpts.inline === undefined) watrOpts.inline = 'simd'
  }
  // Wrapper elision (speed tier): dissolve adapter frames — closure-ABI
  // trampolines for functions-as-values, thin dispatch heads like
  // __dyn_get_expr — into their target at the wrapper site. The recorded
  // "table entries native against ftN" restructure, done mechanically in the
  // optimizer instead of per-case emit surgery (one wrapper = one duplicated
  // target; treeshake collects whichever copy ends up unreferenced).
  if (cfg.inlineFns) {
    if (typeof watrOpts === 'object' && watrOpts.inlineWrappers === undefined) watrOpts.inlineWrappers = true
  }
  // watr LICM (speed tier): hoist loop-invariant pure arithmetic AFTER watr's inlining exposes it
  // (the raytrace per-iteration NaN/Inf guard pairs). Mechanical — lives in watr, jz just enables it.
  if (cfg.watrLicm) {
    if (watrOpts === true) watrOpts = { licm: true }
    else if (typeof watrOpts === 'object' && watrOpts.licm === undefined) watrOpts.licm = true
  }
  // watr loop strength reduction (speed tier): an address affine in a loop counter becomes a
  // pointer advanced with the counter. Generic Wasm; jz only enables it.
  if (cfg.watrLsr) {
    if (watrOpts === true) watrOpts = { lsr: true }
    else if (typeof watrOpts === 'object' && watrOpts.lsr === undefined) watrOpts.lsr = true
  }
  // guardRefine folds jz's NaN-box tag reads — default-off in watr (general WAT
  // never matches it), so jz always enables it explicitly.
  if (watrOpts === true) watrOpts = { guardRefine: true }
  else if (typeof watrOpts === 'object' && watrOpts.guardRefine === undefined) watrOpts.guardRefine = true
  // watr's ifset (one-armed conditional update → select) rides jz's select
  // tiering: an unconditional-update trade belongs to the speed tier exactly
  // like boolConvertToSelect. jz's DEFAULT tier also passes watrProfile:'speed'
  // (for the outline/tailmerge shape), which would enable ifset via the
  // profile — the explicit flag here overrides it in both directions.
  if (typeof watrOpts === 'object' && watrOpts.ifset === undefined)
    watrOpts.ifset = cfg.boolConvertToSelect === true || cfg.watrIfset === true
  // Deferring costly expressions duplicates their code across exclusive arms.
  // Enable that growth only where this tier explicitly waives the size guard.
  if (watrOpts.lazySelect === undefined) watrOpts.lazySelect = cfg.watrGuard === false
  // jz's promise is runtime speed, but watr's OWN profile default leans size — outline/
  // tailmerge/rettail fold repeated sequences into out-of-line calls (measured 1.433→1.316
  // on the self-compile kernel with them off, watr ≥5.2.0). Every speed-tier preset carries
  // watrProfile:'speed' (src/optimize/index.js LEVEL_PRESETS); the 'size' preset keeps
  // watr's size-leaning default. An explicit user profile always wins.
  if (watrOpts.profile === undefined && cfg.watrProfile) watrOpts.profile = cfg.watrProfile
  // Speed tier waives watr's size-revert guard (two full binary encodes per
  // optimize — its costliest fixed overhead): inlining growth is the shape this
  // tier asks for, and jz's own perf/size gates own the size budget. Level 2
  // (default) and 'size' keep the guard — watr's never-inflate contract stands
  // where the user didn't opt into speed-for-size.
  if (watrOpts.guard === undefined && cfg.watrGuard === false) watrOpts.guard = false
  // Pin jz's scalar transcendentals (the PPC_CALL2 keys the auto-vectorizer rewrites to f64x2
  // mirrors) so watr's inline passes don't dissolve the call nodes the lift needs. The protection
  // policy lives here in jz — watr just honours the `pin` list (no jz names hardcoded in watr).
  if (watrOpts === true) watrOpts = {}
  const pins = cfg.vectorizeLaneLocal ? [...SIMD_PINNED, ...LANE_PINS, ...OUT_OF_LINE] : [...SIMD_PINNED, ...OUT_OF_LINE]
  watrOpts.pin = watrOpts.pin ? [...watrOpts.pin, ...pins] : pins
  // Partial unrolling overlaps branch latency in compact codecs, but duplicates
  // too many cold compiler/parser loops in large module graphs and loses the
  // warm self-compile I-cache race. Users may still opt in explicitly.
  if (watrOpts.unroll2 == null && funcCount > 64) watrOpts.unroll2 = false
  // Keep only JS-boundary vectorized functions intact: their `$name$exp`
  // wrapper must not swallow the body/markers structural host tests inspect.
  // Internal lifted helpers remain inlineable — SIMD survives the splice,
  // while caller-level constant propagation and hot-call removal become live.
  if (boundaryPins.length) watrOpts.pin = [...watrOpts.pin, ...boundaryPins]
  if (cfg.propagateLocals === false && watrOpts.propagate === undefined) watrOpts.propagate = false
  // Two values share a local, and the locals take their order, once, behind every pass that reads
  // what a local holds: the tail's last steps (pass-table.js), not each of watr's rounds.
  if (watrOpts.coalesce === undefined) watrOpts.coalesce = false
  if (watrOpts.sortLocals === undefined) watrOpts.sortLocals = false
  if (watrOpts.conditions === undefined) watrOpts.conditions = cfg.chainConditions !== false
  if (watrOpts.bool === undefined) watrOpts.bool = cfg.fusedRewrite !== false
  if (watrOpts.poolConstants === undefined) watrOpts.poolConstants = cfg.hoistConstantPool !== false
  // Value numbering and statement scheduling are generic Wasm (watr's); watrTail
  // vouches for the math runtime they may share and move.
  if (watrOpts.valueNumber === undefined) watrOpts.valueNumber = cfg.valueNumber !== false
  if (watrOpts.schedule === undefined) watrOpts.schedule = cfg.scheduleStatements !== false
  return watrOpts
}

/** Find a `['func', …]` node by its `$name`. */
function findFuncByName(module, name) {
  return module.find(n => Array.isArray(n) && n[0] === 'func' && n[1] === name)
}

const isExport = (x, name) => Array.isArray(x) && x[0] === 'export' && (name === undefined || x[1] === name)
/** An export the program names: not the runtime's own (`__jz_*`), not the memory. */
const programExport = (x) => isExport(x) && !x[1].startsWith('"__jz_') && x[1] !== '"memory"'

/**
 * The function the program exports as a WASI entry (`"_start"`,
 * `"_initialize"`), and the thunk that takes the export off it: an inline
 * export (`export let _start = …`) or an alias's entry (`export { main as
 * _start }`). Its JS-boundary wrapper where it has one (`$name$exp`, which
 * carries the real arity). One that takes parameters, which no runtime
 * supplies, stays the export it is (`params`).
 */
function programEntry(module, name) {
  let target = null, unexport = null
  for (const n of module) {
    if (!Array.isArray(n) || n[0] !== 'func') continue
    const at = n.findIndex(x => isExport(x, name))
    if (at === -1) continue
    target = n[1]; unexport = () => n.splice(at, 1)
    break
  }
  if (target === null) {
    const at = module.findIndex(n => isExport(n, name) && Array.isArray(n[2]) && n[2][0] === 'func')
    if (at === -1) return null
    const node = module[at]
    target = node[2][1]; unexport = () => module.splice(module.indexOf(node), 1)
  }
  const func = findFuncByName(module, `${target}$exp`) || findFuncByName(module, target)
  if (!func) return null
  return { func, unexport, params: func.some(x => Array.isArray(x) && x[0] === 'param') }
}

/**
 * The statement that runs the program's jobs (std/async.js `__mt_drain`, the
 * export `__jz_mt_drain`) as a thunk, or null where it queues none.
 */
function drainCall(module) {
  let target = null
  for (const n of module) {
    if (!Array.isArray(n)) continue
    if (n[0] === 'export' && n[1] === '"__jz_mt_drain"' && Array.isArray(n[2]) && n[2][0] === 'func') { target = n[2][1]; break }
    if (n[0] === 'func' && n.some(x => isExport(x, '"__jz_mt_drain"'))) { target = n[1]; break }
  }
  const fn = target && findFuncByName(module, target)
  if (!fn) return null
  return fn.some(x => Array.isArray(x) && x[0] === 'result') ? () => ['drop', ['call', target]] : () => ['call', target]
}

/** A function calling `fn` with its own parameters, then `tail()`, its results kept across the tail. */
function callThen(fn, name, tail) {
  const f = ['func', name], args = [], results = []
  for (const x of fn) {
    if (!Array.isArray(x)) continue
    if (x[0] === 'param') for (const t of typeof x[1] === 'string' && x[1][0] === '$' ? [x[2]] : x.slice(1)) {
      const p = `$p${args.length}`
      f.push(['param', p, t])
      args.push(['local.get', p])
    }
    else if (x[0] === 'result') results.push(...x.slice(1))
  }
  if (results.length) f.push(['result', ...results], ...results.map((t, k) => ['local', `$r${k}`, t]))
  let call = ['call', fn[1], ...args]
  for (let k = results.length - 1; k >= 0; k--) call = ['local.set', `$r${k}`, call]
  f.push(call, tail(), ...results.map((_, k) => ['local.get', `$r${k}`]))
  return f
}

/** Each `(drop (call $name …))` statement under `node`, followed by `tail()`. */
function afterCalls(node, name, tail) {
  for (let i = 0; i < node.length; i++) {
    const x = node[i]
    if (!Array.isArray(x)) continue
    if (x[0] === 'drop' && Array.isArray(x[1]) && x[1][0] === 'call' && x[1][1] === name) node.splice(++i, 0, tail())
    else afterCalls(x, name, tail)
  }
}

/**
 * A WASI build runs its jobs as a JS host does, at the end of each turn: the
 * call a host makes into the module (init, `_start`, `_initialize`, any program
 * export) and each timer callback (module/timer.js `__timer_dispatch`). A
 * program export keeps its function, which the module's own calls reach, and
 * is exported as `$name$turn`, that call and then the drain; the host's
 * entries drain after the program's body (`entries`), and init drains where it
 * ends, so a command's `_start` runs the top-level code and its jobs, then the
 * program's own `_start` and its jobs, then each timer and its jobs.
 */
function wasiTurns(module, sFn, entries, turnEnd) {
  if (sFn) sFn.push(turnEnd())
  const dispatch = findFuncByName(module, '$__timer_dispatch')
  if (dispatch) afterCalls(dispatch, '$__invoke_closure', turnEnd)
  const turns = new Map()
  const turnOf = (fn) => {
    let f = turns.get(fn)
    if (!f) { f = callThen(fn, `${fn[1]}$turn`, turnEnd); turns.set(fn, f); module.splice(module.indexOf(fn) + 1, 0, f) }
    return f
  }
  for (const n of [...module]) {
    if (!Array.isArray(n) || n === sFn || entries.includes(n) || turns.has(n)) continue
    if (n[0] === 'func' && n.some(programExport)) {
      const f = turnOf(n)
      for (let i = n.length - 1; i >= 2; i--) if (programExport(n[i])) f.splice(2, 0, ...n.splice(i, 1))
    }
    else if (programExport(n) && Array.isArray(n[2]) && n[2][0] === 'func') {
      const fn = findFuncByName(module, n[2][1])
      if (fn) n[2] = ['func', turnOf(fn)[1]]
    }
  }
}

/**
 * Module init as an export, not the wasm `start` section, which runs before
 * any host can wire the memory (the WASI p1 ABI forbids WASI calls there; a JS
 * host reads values through the memory). The program's own WASI entry is
 * honored: its `_initialize` or `_start` runs after init, under that one name
 * (`$_initialize$wasi`, `$_start$wasi`, each `() -> ()`).
 *
 * Under WASI the module is a command: `_start`, which wasmtime runs, is the
 * top-level code, then the program's own `_start` where it exports one, then
 * the timers they armed until none is pending (`__timer_loop`); the init alone
 * is `__jz_init`, for a JS host, which drives the timers from its own loop
 * (wasi.js attachTimers). A program that exports an `_initialize` and no
 * `_start` is a reactor instead: its `_initialize`, init then its body, is the
 * entry. Elsewhere init is the reactor's `_initialize`, which the interop calls
 * once the memory is wired. Every other exported function runs init first
 * where nothing has (`$__init_done`): an embedder that calls an export without
 * the entry (`wasmtime --invoke`, a bare `new WebAssembly.Instance`) still
 * sees seeded state. Under WASI each of these calls, and each timer callback,
 * ends by running the promise jobs it queued (`wasiTurns`).
 */
function legalizeInit(module, wasi) {
  const sFn = findFuncByName(module, '$__start')
  const ownInit = programEntry(module, '"_initialize"'), ownStart = wasi ? programEntry(module, '"_start"') : null
  const turnEnd = wasi ? drainCall(module) : null
  const entries = []
  // An entry: init, the program's body of that name (its results dropped) and its jobs, then `tail`
  const entry = (name, own, tail) => {
    const f = ['func', `$${name}$wasi`, ['export', `"${name}"`]]
    if (sFn) f.push(['call', '$__start'])
    if (own) {
      own.unexport()
      // a result goes: nested `local.set` folds consume a tuple's values one by one
      const results = own.func.flatMap(x => Array.isArray(x) && x[0] === 'result' ? x.slice(1) : [])
      let call = ['call', own.func[1]]
      for (let k = results.length - 1; k >= 0; k--) call = ['local.set', `$r${k}`, call]
      f.splice(3, 0, ...results.map((t, k) => ['local', `$r${k}`, t]))
      f.push(call)
      if (turnEnd) f.push(turnEnd())
    }
    f.push(...tail)
    module.splice(module.indexOf(sFn ?? own.func) + 1, 0, f)
    entries.push(f)
  }
  if (ownInit && !ownInit.params) entry('_initialize', ownInit, [])
  if (wasi && (ownStart ? !ownStart.params : sFn && !ownInit)) {
    // The timer loop stays exported through link (module/timer.js), that
    // treeshake keeps it; the command calls it now.
    const loop = findFuncByName(module, '$__timer_loop')
    if (loop) { const e = loop.findIndex(x => isExport(x)); if (e !== -1) loop.splice(e, 1) }
    entry('_start', ownStart, loop ? [['call', '$__timer_loop']] : [])
  }
  if (turnEnd) wasiTurns(module, sFn, entries, turnEnd)
  if (!sFn) return

  let at = 2
  while (at < sFn.length && Array.isArray(sFn[at]) && sFn[at][0] === 'local') at++
  sFn.splice(at, 0,
    ['if', ['global.get', '$__init_done'], ['then', ['return']]],
    ['global.set', '$__init_done', ['i32.const', 1]])
  // the init alone, where the program's `_initialize` does not hold it
  if (!ownInit || ownInit.params) sFn.splice(2, 0, ['export', wasi ? '"__jz_init"' : '"_initialize"'])

  const startDirIdx = module.findIndex(n => Array.isArray(n) && n[0] === 'start')
  if (startDirIdx !== -1) module.splice(startDirIdx, 1)

  // a program export is an export of its function's own, or an entry of the module's (`export { run as main }`)
  const named = new Set()
  for (const n of module) if (programExport(n) && Array.isArray(n[2]) && n[2][0] === 'func') named.add(n[2][1])
  for (const f of module) {
    if (!Array.isArray(f) || f[0] !== 'func' || f === sFn || entries.includes(f)) continue
    if (!named.has(f[1]) && !f.some(x => isExport(x))) continue
    let g = 2
    while (g < f.length && Array.isArray(f[g]) &&
      (f[g][0] === 'export' || f[g][0] === 'param' || f[g][0] === 'result' || f[g][0] === 'local')) g++
    f.splice(g, 0, ['if', ['i32.eqz', ['global.get', '$__init_done']], ['then', ['call', '$__start']]])
  }

  // `$__init_done` goes right before the func region (globals immediately precede funcs).
  const firstFunc = module.findIndex(n => Array.isArray(n) && n[0] === 'func')
  module.splice(firstFunc, 0, ['global', '$__init_done', ['mut', 'i32'], ['i32.const', 0]])
}

/**
 * Target legalization (TargetProfile stage): module-level, target-conditional
 * rewrites of the fully assembled `['module', …]` tree, right before watr's
 * fixpoint, keyed off a TargetProfile (src/session.js targetProfileFor). A WASI
 * build is a command or, with the program's own `_initialize`, a reactor
 * (`commandEntry`); a JS-host module whose init reaches the host (a host global
 * it names, a member read or call on a host value, `__ext_*`, a host function's
 * throw, a value it throws) ships its init as `_initialize`, the program's own
 * `_initialize` after it; a pure module keeps its `start` section and
 * instantiates bare.
 */
const HOST_ENV_GLOBALS = new Set(['WebAssembly', 'globalThis', 'self', 'window', 'global', 'process'])
const initTouchesHost = (module) => module.some(n => Array.isArray(n) && n[0] === 'import' && n[1] === '"env"' &&
  typeof n[2] === 'string' && (HOST_ENV_GLOBALS.has(n[2].slice(1, -1)) || n[2].startsWith('"__ext_'))) ||
  !!findFuncByName(module, '$__jz_throw_host') || initThrows(module)

/**
 * Whether the init can throw a value the host reads: a function it reaches
 * through calls (any the table or a `ref.func` holds, past an indirect one)
 * throws, or stores the thrown value's bits a trap follows where nothing
 * catches (link/throw-runtime.js), in a module that exports those bits. The
 * host reads the value through them and the memory, both the instance's: a
 * start section's throw leaves the instance unmade (`new WebAssembly.Instance`
 * throws), and the host with a bare `WebAssembly.Exception` or trap; thrown
 * from `_initialize`, it is decoded as an export's throw is (interop.js
 * decodeThrown). The heap's exhaustion (module/core.js HEAP_EXHAUSTED_THROW),
 * which every allocation can raise, is a limit of the machine as a stack
 * overflow is, and no reason: at start it stays the engine's throw.
 */
const EXHAUSTED = errorCodeLiteral(ERR.HEAP_EXHAUSTED)
const exhausted = (n) => Array.isArray(n) && (n[0] === 'f64.const' ? n[1] === EXHAUSTED : n[0] === 'i64.reinterpret_f64' && exhausted(n[1]))
function initThrows(module) {
  const start = findFuncByName(module, '$__start')
  if (!start || !module.some(n => Array.isArray(n) && n[0] === 'export' && n[1] === '"__jz_last_err_bits"')) return false
  const funcs = new Map(), held = []
  const heldIn = (n) => {
    if (!Array.isArray(n)) return
    if (n[0] === 'ref.func') held.push(n[1])
    else if (n[0] === 'elem') for (const x of n) if (typeof x === 'string' && x[0] === '$') held.push(x)
    for (const x of n) heldIn(x)
  }
  for (const n of module) if (Array.isArray(n) && n[0] === 'func') funcs.set(n[1], n); else heldIn(n)
  for (const f of funcs.values()) heldIn(f)
  const seen = new Set([start]), todo = [start]
  let indirect = false
  const reach = (name) => { const f = funcs.get(name); if (f && !seen.has(f)) { seen.add(f); todo.push(f) } }
  const throws = (n) => {
    if (!Array.isArray(n)) return false
    const op = n[0]
    if (op === 'throw' && !exhausted(n[2]) || op === 'rethrow' || op === 'throw_ref') return true
    if (op === 'global.set' && n[1] === '$__jz_last_err_bits' && !exhausted(n[2]) && !(Array.isArray(n[2]) && n[2][0] === 'i64.const' && Number(n[2][1]) === 0)) return true
    if (op === 'call' || op === 'return_call') reach(n[1])
    else if (op === 'call_indirect' || op === 'return_call_indirect' || op === 'call_ref' || op === 'return_call_ref') indirect = true
    for (let i = 1; i < n.length; i++) if (throws(n[i])) return true
    return false
  }
  while (todo.length) {
    if (throws(todo.pop())) return true
    if (indirect) { indirect = false; for (const name of held) reach(name) }
  }
  return false
}

export function legalizeForTarget(module, targetProfile) {
  if (targetProfile?.commandEntry) legalizeInit(module, true)
  else if (initTouchesHost(module)) legalizeInit(module, false)
  return module
}

const hexNibble = (c) => c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1

// A data segment's string, read in place (`"…"`, a byte a character or a `\xx`
// escape): the hosted compiler frees nothing within a compile, so the bytes
// are decoded once into a typed array and the kept pieces are slices of the
// string, never re-encoded a byte at a time.
/** The characters the escape at `i` of `t` takes. */
const escapeWidth = (t, i) => hexNibble(t.charCodeAt(i + 1)) >= 0 && hexNibble(t.charCodeAt(i + 2)) >= 0 ? 3 : 2
/** The bytes of a data string, or null for no string. */
function dataBytesOf(t) {
  if (typeof t !== 'string' || t.length < 2 || t.charCodeAt(0) !== 34) return null
  let n = 0
  for (let i = 1; i < t.length - 1; i += t.charCodeAt(i) === 92 ? escapeWidth(t, i) : 1) n++
  const out = new Uint8Array(n)
  n = 0
  for (let i = 1; i < t.length - 1;) {
    const c = t.charCodeAt(i)
    if (c !== 92) { out[n++] = c; i++; continue }
    const w = escapeWidth(t, i)
    if (w === 3) out[n++] = hexNibble(t.charCodeAt(i + 1)) * 16 + hexNibble(t.charCodeAt(i + 2))
    else { const e = t.charCodeAt(i + 1); out[n++] = e === 110 ? 10 : e === 114 ? 13 : e === 116 ? 9 : e }
    i += w
  }
  return out
}

const slebSize = (n) => { let size = 1; while (n >= 64 || n < -64) { n = Math.floor(n / 128); size++ } return size }

/** Flat [start, end) pairs sorted by start, overlapping and touching ones merged. */
function mergeRanges(pairs) {
  const idx = []
  for (let i = 0; i < pairs.length; i += 2) idx.push(i)
  idx.sort((a, b) => pairs[a] - pairs[b])
  const out = []
  for (let k = 0; k < idx.length; k++) {
    const lo = pairs[idx[k]], hi = pairs[idx[k] + 1]
    if (out.length && lo <= out[out.length - 1]) { if (hi > out[out.length - 1]) out[out.length - 1] = hi }
    else out.push(lo, hi)
  }
  return out
}

/** Merged `ranges` less merged `minus`, both sorted flat pairs. */
function subtractRanges(ranges, minus) {
  const out = []
  for (let i = 0; i < ranges.length; i += 2) {
    let lo = ranges[i]
    const hi = ranges[i + 1]
    for (let j = 0; j < minus.length && lo < hi; j += 2) {
      if (minus[j + 1] <= lo || minus[j] >= hi) continue
      if (minus[j] > lo) out.push(lo, minus[j])
      lo = Math.max(lo, minus[j + 1])
    }
    if (lo < hi) out.push(lo, hi)
  }
  return out
}

/** Whether `a` lies in one of the sorted, merged ranges. */
function inRanges(rs, a) {
  let lo = 0, hi = rs.length >> 1
  while (lo < hi) { const mid = (lo + hi) >> 1; if (rs[mid * 2 + 1] <= a) lo = mid + 1; else hi = mid }
  return lo < rs.length >> 1 && rs[lo * 2] <= a
}

/**
 * Watr can erase a numeric conversion-table or the static number-string seed
 * only after inlining and folding expose its last dead call. Remove those exact
 * ranges when neither their owner nor an inlined address survives.
 *
 * The same holds for every literal the program laid out in the data segment
 * (`records`, static-data.js dataRecord: a string, a static array or object, a
 * table): the code that named it may be gone, a helper the link or watr
 * treeshake dropped, a function watr inlined and folded away. A literal
 * survives where a constant of the final code, or a word of the data that
 * survives, names a byte of it (an interior address too: watr folds a header
 * read into a constant of its own); the bytes of every other go where that
 * shrinks the module: the run they leave, zeros beside it included, at a
 * segment's edge, or inside one where it outweighs a segment's header.
 * Ranges stay at their original addresses, so no pointer rebasing is needed.
 * One pass over the code marks a byte map; nothing is made per node.
 */
function stripDeadLateData(module, lazySpans, staticSpan, records) {
  const spans = []
  if (lazySpans) for (let i = 0; i < lazySpans.length; i++) spans.push(lazySpans[i])
  if (staticSpan) spans.push(staticSpan)
  const recs = records || []
  if (!spans.length && !recs.length) return module
  const live = new Set()
  // Pow's two tables are addressed at folded interior offsets after inlining;
  // the base-global test below is exact only for EL/Ryū conversion tables.
  for (let i = 0; i < spans.length; i++)
    if (!spans[i].static && spans[i].global !== '__el_tbl' && spans[i].global !== '__ryu_tbl') live.add(spans[i])
  // the bytes below the literals' end a constant of the code names
  let limit = 0
  for (let i = 0; i < recs.length; i += 3) if (recs[i + 1] > limit) limit = recs[i + 1]
  const seen = new Uint8Array(limit)
  const add = (w) => { if (w >= 0 && w < limit) seen[w] = 1 }
  const scan = (node, parent, at) => {
    if (!Array.isArray(node) || node[0] === 'data') return
    const op = node[0]
    if (limit) constWords(node, parent, at, add)
    if (op === 'global' || op === 'global.get' || op === 'global.set') {
      for (let i = 0; i < spans.length; i++) if (node[1] === '$' + spans[i].global) live.add(spans[i])
    } else if (op === 'func') {
      for (let i = 0; i < spans.length; i++) if (node[1] === spans[i].fn) live.add(spans[i])
    } else if (op === 'i32.const') {
      if (spans.length) {
        const n = Number(node[1])
        for (let i = 0; i < spans.length; i++) {
          const s = spans[i], base = s.base == null ? s.start : s.base
          if (!s.static && (n === s.start || n === base)) live.add(s)
        }
      }
    } else if (op === 'f64.const' || op === 'i64.const') {
      const t = node[1]
      const from = !staticSpan || typeof t !== 'string' ? -1 : op === 'f64.const' ? (t.startsWith('nan:0x') ? 6 : -1) : (t.startsWith('0x') ? 2 : -1)
      if (from >= 0) {
        const hi = hexHalf(t, from, true), off = hexHalf(t, from, false)
        const tag = (hi >>> 15) & 15
        if (hi >= 0 && off >= 0 && ((hi >>> 16) & 0xFFF8) === 0x7FF8 && tag === 4 && !(hi & 0x4000) &&
            off >= staticSpan.start && off < staticSpan.end) live.add(staticSpan)
      }
    }
    for (let i = 0; i < node.length; i++) scan(node[i], op, i)
  }
  scan(module, null, 0)
  // the dead tables and seed: dropped whole
  const hard = []
  for (let i = 0; i < spans.length; i++) if (!live.has(spans[i])) hard.push(spans[i].start,
    spans[i].static ? spans[i].end : (spans[i].base == null ? spans[i].start : spans[i].base) + spans[i].bytes.length)
  // the active segments, each decoded once (one undecodable hides what its words name)
  const segs = []
  let opaque = false
  for (let ni = 0; ni < module.length; ni++) {
    const node = module[ni]
    if (!Array.isArray(node) || node[0] !== 'data') continue
    if (!Array.isArray(node[1]) || node[1][0] !== 'i32.const') {
      if (!(typeof node[1] === 'string' && node[1][0] === '$')) opaque = true
      continue
    }
    const base = Number(node[1][1]), bytes = node.length === 3 ? dataBytesOf(node[2]) : null
    if (!Number.isFinite(base) || !bytes) { opaque = true; continue }
    segs.push({ node, base, bytes })
  }
  const hardR = mergeRanges(hard)
  // the literals nothing that survives names, less the bytes of those it does
  let softR = []
  if (recs.length && !opaque) {
    const cover = []
    for (let i = 0; i < recs.length; i += 3) cover.push(recs[i], recs[i + 1])
    const covered = mergeRanges(cover)
    // The 4-aligned words of [lo, hi), read off the memory the segments lay out:
    // a segment starts and ends at a byte that is not zero (compile/index.js
    // leaves a run of zeros out), which may be inside a pointer's word. Data is
    // never folded: a word names a literal by its exact pointer, past a header of
    // 4, 8 or 16 bytes (a string's length, an interned string's hash too, an array's),
    // or of none (an object that is its slots alone, module/core/bare.js).
    let top = 0
    for (let si = 0; si < segs.length; si++) top = Math.max(top, segs[si].base + segs[si].bytes.length)
    const laid = new Uint8Array(top + 3)
    for (let si = 0; si < segs.length; si++) laid.set(segs[si].bytes, segs[si].base)
    const held = new Uint8Array(limit + 1)
    let fresh = 0
    const words = (lo, hi, unowned) => {
      const end = Math.min(hi, top)
      for (let a = lo + (4 - lo % 4) % 4; a < end; a += 4) {
        const w = laid[a] + laid[a + 1] * 256 + laid[a + 2] * 65536 + laid[a + 3] * 16777216
        if (w === 0 || w > limit || held[w]) continue
        if (unowned && (inRanges(covered, a) || inRanges(hardR, a))) continue
        held[w] = 1
        fresh++
      }
    }
    const heldIn = (lo, hi, leaf) => (!leaf && held[lo]) || (lo + 4 <= hi && held[lo + 4]) || (lo + 8 <= hi && held[lo + 8]) || (lo + 16 <= hi && held[lo + 16])
    const named = (lo, hi) => { for (let a = lo; a < hi; a++) if (seen[a]) return true; return false }
    // data no literal owns survives: the words it holds name literals
    words(0, Infinity, true)
    const alive = new Uint8Array(recs.length / 3)
    for (let r = 0; r < alive.length; r++) if (named(recs[r * 3], recs[r * 3 + 1])) {
      alive[r] = 1
      if (!recs[r * 3 + 2]) words(recs[r * 3], recs[r * 3 + 1], false)
    }
    let grew = true
    while (grew) {
      fresh = 0
      for (let r = 0; r < alive.length; r++) {
        if (alive[r] || !heldIn(recs[r * 3], recs[r * 3 + 1], recs[r * 3 + 2])) continue
        alive[r] = 1
        if (!recs[r * 3 + 2]) words(recs[r * 3], recs[r * 3 + 1], false)
      }
      grew = fresh > 0
    }
    const dead = [], kept = []
    for (let r = 0; r < alive.length; r++) {
      if (alive[r]) kept.push(recs[r * 3], recs[r * 3 + 1])
      else dead.push(recs[r * 3], recs[r * 3 + 1])
    }
    softR = subtractRanges(mergeRanges(dead), mergeRanges(kept))
  }
  if (!hardR.length && !softR.length) return module
  const out = []
  let si = 0
  for (let ni = 0; ni < module.length; ni++) {
    const node = module[ni]
    if (si >= segs.length || segs[si].node !== node) { out.push(node); continue }
    const base = segs[si].base, bytes = segs[si].bytes, len = bytes.length
    si++
    // 1: a dead table's byte, 2: a dead literal's, 0: any other (in increasing order of `i`)
    let hp = 0, sp = 0
    const cls = (i) => {
      const a = base + i
      while (hp < hardR.length && hardR[hp + 1] <= a) hp += 2
      if (hp < hardR.length && hardR[hp] <= a) return 1
      while (sp < softR.length && softR[sp + 1] <= a) sp += 2
      return sp < softR.length && softR[sp] <= a ? 2 : 0
    }
    // a run of dead bytes and zeros: a table's goes, a literal's where it pays
    const cuts = []
    for (let i = 0; i < len;) {
      let c = cls(i)
      if (!c && bytes[i] !== 0) { i++; continue }
      let j = i, table = false, literal = false
      while (j < len && (c || bytes[j] === 0)) {
        if (c === 1) table = true
        else if (c === 2) literal = true
        j++
        if (j < len) c = cls(j)
      }
      const n = j - i
      if (table || literal && (j === len || (i === 0 ? n > slebSize(base + j) - slebSize(base) : n > 5 + slebSize(base + j)))) cuts.push(i, j)
      i = j
    }
    if (!cuts.length) { out.push(node); continue }
    // the kept pieces, sliced out of the segment's string at their bytes' characters
    const t = node[2], bounds = []   // the kept [start, end) pairs
    let from = 0
    for (let k = 0; k < cuts.length; k += 2) { if (cuts[k] > from) bounds.push(from, cuts[k]); from = cuts[k + 1] }
    if (from < len) bounds.push(from, len)
    const chars = []
    for (let i = 1, n = 0, k = 0; k < bounds.length;) {
      while (k < bounds.length && bounds[k] === n) { chars.push(i); k++ }
      if (i >= t.length - 1) break
      i += t.charCodeAt(i) === 92 ? escapeWidth(t, i) : 1
      n++
    }
    for (let k = 0; k + 1 < bounds.length; k += 2)
      out.push(['data', ['i32.const', String(base + bounds[k])], '"' + t.slice(chars[k], chars[k + 1]) + '"'])
  }
  module.length = 0
  for (let i = 0; i < out.length; i++) module.push(out[i])
  return module
}

// The level off's sharing of slots: among the compiler's own temporaries, the names under T that
// no source writes. A variable of the source keeps the local it names, as it wrote it. watr's pass
// shares what a function declares, so the other declarations stand aside over its run (it renames
// reads and writes and leaves the declarations where they are; they go back ahead of the body).
const HEAD = new Set(['export', 'import', 'type', 'param', 'result', 'local'])
const shareTemps = (m) => {
  const aside = []
  for (const fn of m) {
    if (!Array.isArray(fn) || fn[0] !== 'func') continue
    // (each list moved in one pass: a splice a local is the square of a function's locals)
    const own = []
    let kept = 1
    for (let i = 1; i < fn.length; i++) {
      const n = fn[i]
      if (Array.isArray(n) && n[0] === 'local' && typeof n[1] === 'string' && !n[1].startsWith('$' + T)) own.push(n)
      else fn[kept++] = n
    }
    if (own.length) { fn.length = kept; aside.push([fn, own]) }
  }
  const out = coalesceLocals(m)
  for (const [fn, own] of aside) {
    let at = 1
    while (at < fn.length && (typeof fn[at] === 'string' || Array.isArray(fn[at]) && HEAD.has(fn[at][0]))) at++
    const rest = fn.slice(at)
    fn.length = at
    for (const n of own) fn.push(n)
    for (const n of rest) fn.push(n)
  }
  return out
}

/** The functions `fns` cleaned as watr cleans a module, each in place: nothing after a jump, no jump to where control
 *  stands, no block nothing leaves, no local nothing reads. (Twice: a block that goes brings what follows it out.) */
const tidy = (fns) => {
  let m = ['module', ...fns]
  for (let i = 0; i < 2; i++) m = unbranch(deadcode(mergeBlocks(vacuum(m))))
  m = localReuse(mergeBlocks(vacuum(m)))
  for (let i = 0; i < fns.length; i++) if (m[i + 1] !== fns[i]) { const fn = fns[i], to = m[i + 1]; fn.length = 0; for (const c of to) fn.push(c) }
}

// Each step of the tail, `(t, cfg, x)`: `t.m` the module as it stands (watr's fixpoint
// hands back a module of its own), `t.watrOpts` watr's options, `t.user` whether a name is
// the program's, `t.time` the host's timer; `x` the tail's facts (compile/index.js tailFacts).
export const TAIL = [
  ['legalize', (t, cfg, x) => { t.m = legalizeForTarget(t.m, x.targetProfile) }],
  // A split binding of its predecessor's type takes that slot: the generic optimizer
  // then reads the function the source wrote.
  ['shareSplitSlots', (t) => { t.time('shareSplitSlots', () => { for (const n of t.m) shareSplitSlots(n) }) }],
  // The math runtime depends only on its operands and cannot trap (optimize/effects.js
  // HELPERS: its loads read constant tables, its truncations are guarded): value numbering
  // and scheduling treat its calls like arithmetic.
  ['watrOptions', (t, cfg, x) => {
    t.watrOpts = resolveWatrOpts(cfg, x)
    if (t.watrOpts) t.watrOpts.pure = t.m.filter(n => Array.isArray(n) && n[0] === 'func' && mathKernel(n[1])).map(n => n[1])
    // The runtime's functions (`$__…`) are the same text in every program that links them: watr keeps what
    // its per-function passes make of each from compile to compile (`x.kept`, optimize/stage-memo.js
    // watrKept), and where the host is armed (`x.keptCheck`) makes every kept tree again to compare.
    if (t.watrOpts && x.kept) {
      t.watrOpts.kept = x.kept
      t.watrOpts.keep = (name) => name.startsWith('$__') && !t.user(name)
      if (x.keptCheck) t.watrOpts.keptCheck = true
    }
    if (t.watrOpts && x.threads) t.watrOpts.apart = x.threads.watr
  }],
  // (a wrapped word operation over extended words is the word operation: `avail & -avail` negates in the word)
  ['foldWrappedWords', (t) => { foldWrappedWords(t.m) }],
  // (a boxed pointer in a local the function only unboxes: the local holds the pointer)
  ['narrowBoxedLocals', (t) => { for (const n of t.m) narrowBoxedLocals(n) }],
  // (a loop that writes nothing the program reads: the reads, the calls and the inner loops every round repeats, ahead of it)
  ['stillLoads', (t, cfg, x) => { t.time('stillLoads', () => hoistStillLoads(t.m, () => t.effects(x))) }],
  // Generic local rewrites run only here, after link consumed JZ annotations.
  // Fast mode uses the same passes without the full module fixpoint.
  ['laneExtremes', (t, cfg, x) => { if (!x.noSimd) laneExtremes(t.m) }],
  ['watOptimize', (t) => { t.m = t.time('watOptimize', () => watOptimize(t.m, t.watrOpts)) }],
  // (an address held for accesses its strength reduction gave a pointer: a write nothing reads)
  ['deadWrites', (t) => { t.time('deadWrites', () => dropDeadWrites(t.m)) }],
  // (the dispatch watr's chainTable takes as an else-if chain, written as a run of guarded exits)
  ['guardTables', (t) => { if (watrPasses(t.watrOpts).chainTable) t.time('guardTables', () => guardTables(t.m)) }],
  ['conditions', (t) => { t.time('watCleanup', () => conditions(t.m)) }],
  ['propagate', (t) => { t.m = t.time('watCleanup', () => mergeLocals(propagate(t.m))) }],
  ['bool', (t) => { t.m = t.time('watCleanup', () => mergeBlocks(vacuum(bool(t.m)))) }],
  ['poolConstants', (t) => { t.m = t.time('watCleanup', () => poolConstants(t.m)) }],
  ['guardToInt32', (t, cfg) => { t.time('guardToInt32', () => guardToInt32(t.m, cfg.wordTruncation === 'add')) }],
  // (again, over what the optimizer's propagation and the truncation's lowering brought together:
  // a word converted to a Number and rounded back is the word; a flag of literals, read as the
  // optimizer leaves it, against literals, is a word)
  ['foldWrappedWords.late', (t) => { foldWrappedWords(t.m, true) }],
  // (a constant a mask, a shift or a narrow store reads the low bits of: those bits)
  ['lowBits', (t) => { lowBits(t.m) }],
  ['narrowFlagLocals', (t) => { for (const n of t.m) narrowFlagLocals(n) }],
  // (again, over what the optimizer's propagation brought together: a byte bound to a name beside the bytes after it)
  ['joinReads', (t) => { for (const n of t.m) joinReads(n) }],
  // (an element load under a guard takes the word a store or a load under that guard left: the walk's guard facts; a
  // test one of them settled goes; then a checked word's test against an integral literal compares words)
  ['forwardChecked', (t, cfg, x) => { t.time('forwardChecked', () => {
    const fx = t.effects(x), kind = cfg.forwardChecked === false ? SETTLED : cfg.settledTests === false ? CHECKED : SETTLED_CHECKED
    const did = t.m.filter(fn => numberValues(fn, kind, fx))
    // (what a settled test leaves: an arm's statements in a block, a branch to the end it stands at, dead code after one)
    if (kind.settles && did.length) tidy(did)
    if (cfg.forwardChecked !== false) foldCheckedCompares(t.m)
  }) }],
  ['stripDeadLateData', (t, cfg, x) => { stripDeadLateData(t.m, x.lazyDataSpans, x.staticDataSpan, x.dataRecords) }],
  ['unrollTrips', (t) => { t.time('unrollTrips', () => unrollTrips(t.m)) }],
  ['ringLaps', (t) => { t.time('ringLaps', () => ringLaps(t.m)) }],
  ['pointerExits', (t) => { t.time('pointerExits', () => pointerExits(t.m)) }],
  ['jumpPointers', (t) => { t.time('jumpPointers', () => jumpPointers(t.m)) }],
  ['unrollRounds', (t) => { t.time('unrollRounds', () => unrollRounds(t.m)) }],
  // (the operands of a sum written out over adjacent Numbers, a round's among them: the lanes of one vector)
  ['packOperands', (t, cfg, x) => { if (!x.noSimd) t.time('packOperands', () => packOperands(t.m)) }],
  // (what the laps left: a wrap they declined, a step of more than one, the loop as written beside them; after the
  // rounds, which take a pass that is statements and no test)
  ['branchWraps', (t) => { t.time('branchWraps', () => branchWraps(t.m)) }],
  ['leadChains', (t) => { t.time('leadChains', () => leadChains(t.m)) }],
  // (a run they leave as written, an integrator's stages, the order the core issues soonest)
  ['issueOrder', (t) => { t.time('issueOrder', () => issueOrder(t.m)) }],
  ['maskOperands', (t) => { t.time('maskOperands', () => maskOperands(t.m)) }],
  ['truncChoice', (t) => { t.time('truncChoice', () => truncChoice(t.m)) }],
  // (a select of their leaves)
  ['selectArms', (t) => { t.time('selectArms', () => selectArms(t.m)) }],
  // (on the lanes the vectorizer converted and the selects the arms became: each arm's quotient one of a choice)
  ['shareQuotients', (t) => { t.time('shareQuotients', () => shareQuotients(t.m)) }],
  // (a test of a float select of literals is a test of its condition)
  ['testedChoices', (t) => { t.time('testedChoices', () => foldTestedChoices(t.m)) }],
  // (a word of three answers and more, its tests by how one pair stands)
  ['branchChoices', (t) => { t.time('branchChoices', () => branchChoices(t.m)) }],
  ['selectBits', (t, cfg, x) => { t.time('selectBits', () => selectBits(t.m, { simd: !x.noSimd })) }],
  ['searchLoops', (t) => { t.time('searchLoops', () => searchLoops(t.m)) }],
  // (where the round uses it)
  ['leadGathers', (t) => { t.time('leadGathers', () => leadGathers(t.m)) }],
  // (a round's last store, read back first by the next round, through a local)
  ['carryStores', (t, cfg, x) => { t.time('carryStores', () => carryStores(t.m, t.effects(x))) }],
  // (a round that skips one takes the latch without a jump past it)
  ['skipLatches', (t) => { t.time('skipLatches', () => skipLatches(t.m)) }],
  ['guardExtremes', (t) => { t.time('guardExtremes', () => guardExtremes(t.m)) }],
  ['pairTests', (t, cfg, x) => { t.time('pairTests', () => pairTests(t.m, { simd: !x.noSimd })) }],
  // (an `and` the forwarding filled with float tests: its second half where the first holds)
  ['shortAnds', (t) => { t.time('shortAnds', () => shortAnds(t.m, { user: t.user })) }],
  // (a loop-free helper joins the kernel loops that call it, a math kernel its loop; one of a few
  // instructions is the engine's to inline everywhere else, by how often its call runs: `tinyNodes` 0)
  ['inlineTiny', (t, cfg) => {
    if (t.watrOpts) t.time('inlineTiny', () => inlineTiny(t.m, { pin: t.watrOpts.pin, max: cfg.tinyNodes ?? 0, loop: cfg.loopNodes ?? 90, kernel: cfg.kernelNodes ?? 300, user: t.user }))
  }],
  // (the intervals it solves hold for the step after it: a renamed division keeps its value)
  ['unsignedDivision', (t, cfg, x) => { x.ranges = new Map(); t.time('unsignedDivision', () => unsignedDivision(t.m, x.ranges)) }],
  ['constBases', (t, cfg, x) => { t.time('constBases', () => constBases(t.m, x.ranges)) }],
  ['wordReads', (t) => { t.time('wordReads', () => wordReads(t.m)) }],
  ['poolFloats', (t) => { t.time('poolFloatConstants', () => poolFloatConstants(t.m)) }],
  ['loopPasses', (t) => { t.time('loopPasses', () => loopPasses(t.m, { user: t.user })) }],
  ['splitFuncs', (t, cfg) => { t.time('splitFuncs', () => splitFuncs(t.m, { fnMin: cfg.splitFn, fnTo: cfg.splitTo, armMin: cfg.splitArm })) }],
  ['packRawLanes', (t, cfg, x) => { if (!x.noSimd) t.time('packRawLanes', () => packRawLanes(t.m)) }],
  // (a round's lane extremes relaxed, tested once, the engine asked once a call; without relaxed SIMD by the
  // pseudo-operators, the processor asked)
  ['relaxExtremes', (t, cfg, x) => { if (!x.noSimd) t.time('relaxExtremes', () => relaxExtremes(t.m, cfg.relaxedSimd === true)) }],
  ['quietReceivers', (t) => { t.time('quietReceivers', () => quietReceivers(t.m, DBG_INVARIANTS)) }],
  ['orderGlobals', (t) => { t.time('orderGlobals', () => orderGlobals(t.m)) }],
  ['hoistVectorConsts', (t) => { t.time('hoistVectorConsts', () => hoistVectorConsts(t.m)) }],
  // (and what every step since has left unread)
  ['deadWrites.late', (t) => { t.time('deadWrites', () => dropDeadWrites(t.m)) }],
  // (values that are never held at once in one local; the hottest locals under the one-byte indices. A config
  // that optimizes shares every local; the level off, its temporaries alone)
  ['coalesceLocals', (t, cfg) => { t.time('coalesceLocals', () => optimizes(cfg) ? coalesceLocals(t.m) : shareTemps(t.m)) }],
  // (a level that optimizes: with it off no instruction is rewritten for the sharing)
  ['selfWrites', (t, cfg) => { if (optimizes(cfg)) t.time('selfWrites', () => dropSelfWrites(t.m)) }],
  ['localReuse', (t) => { t.time('localReuse', () => localReuse(t.m)) }],
  ['sortLocals', (t) => { t.time('sortLocals', () => sortLocals(t.m)) }],
  // (each spelling of a condition the engine places by: what reads conditions has read them)
  ['coldArms', (t, cfg, x) => { t.time('coldArms', () => coldArms(t.m, { hints: x.hints })) }],
]
const TAIL_STEPS = stage('tail', TAIL)

const isFunc = (n) => Array.isArray(n) && n[0] === 'func'
/** The last step of the stretch from step `i` whose steps each take one function at a time (pass-table.js `own`). */
const stretchEnd = (i, cfg) => {
  while (i + 1 < TAIL_STEPS.length && (TAIL_STEPS[i + 1].own || !on(TAIL_STEPS[i + 1], cfg))) i++
  return i
}
/** Whether a step of it asks what a call does. */
const asksEffects = (from, to, cfg) => {
  for (let i = from; i <= to; i++) if (TAIL_STEPS[i].takes.includes('callsNothing') && on(TAIL_STEPS[i], cfg)) return true
  return false
}
/** What a stretch reads beside its functions, as data another thread takes (src/threads). */
const stretchFacts = (t, cfg, x, fx, from, to) => ({
  from, to, cfg, effects: fx && fx.tables(), noSimd: x.noSimd, chainTable: !!watrPasses(t.watrOpts).chainTable,
  // (the globals' declarations, which three steps read; the segments are as large as the program's texts)
  rest: t.m.filter(n => !isFunc(n) && !(Array.isArray(n) && (n[0] === 'data' || n[0] === 'elem'))),
  user: t.m.filter(n => isFunc(n) && t.user(n[1])).map(n => n[1]),
})
/** The stretch over functions of the module, `(fns) => fns`, from those facts. */
export const tailStretch = ({ from, to, cfg, effects, noSimd, chainTable, rest, user }) => {
  const names = new Set(user), fx = effects && effectsOf(effects), x = { noSimd, ranges: null }
  const t = { m: null, watrOpts: { chainTable }, user: (name) => names.has(name), time: (name, fn) => fn(), effects: () => fx }
  return (fns) => {
    t.m = [...rest, ...fns]
    for (let i = from; i <= to; i++) if (on(TAIL_STEPS[i], cfg)) TAIL[i][1](t, cfg, x, null)
    return t.m.slice(rest.length)
  }
}

/**
 * Run the whole final-optimizer tail on an assembled `['module', …]` tree:
 * target legalization, then watr (the sole generic fixpoint, exactly once),
 * then the narrow passes on what it leaves: a walk of the 'tail' steps of the
 * pass table (optimize/pass-table.js). See index.js's call-site comments
 * for why the global pointer repair exists (watr's inliner can merge stable-pointee decodes
 * into one caller past the multi-site hoist threshold) and why there is NO
 * post-watr generic optimizer. `time` is the host profiler hook. `each` runs
 * the steps in order: between two of them the walk holds the module and what
 * its facts name, so the kernel lets the rest of its memory go there
 * (scripts/self.js phaseEach). `targetProfile` (src/session.js
 * targetProfileFor) is threaded through from both callers so a real
 * legalization can consult it once landed.
 */
export function watrTail(module, cfg, {
  funcCount = 0, boundaryPins = [], time = (n, f) => f(), targetProfile,
  lazyDataSpans = [], staticDataSpan = null, dataRecords = null, callsNothing = null, noSimd = false, userFuncs = null, kept = null, keptCheck = false, hints = false, threads = null,
  each = (list, step) => list.forEach(step),
} = {}) {
  const x = { funcCount, boundaryPins, targetProfile, lazyDataSpans, staticDataSpan, dataRecords, callsNothing, noSimd, kept, keptCheck, hints, threads, ranges: null }
  // (an export's boundary wrapper, `$name$exp` (compile/boundary-wrap.js), is the program's own:
  // the body it calls once is inlined there)
  const user = name => !!userFuncs?.has(name.slice(1)) || name.endsWith('$exp') && !!userFuncs?.has(name.slice(1, -4))
  // What each call does, solved again over the module watr hands back (its functions are
  // new arrays, and link added the arena's kernels): the first step that asks solves it.
  let solved = null
  const effects = (facts) => {
    if (solved?.m !== t.m) {
      const funcs = [], imports = []
      for (const n of t.m) if (Array.isArray(n)) (n[0] === 'func' ? funcs : n[0] === 'import' ? imports : []).push(n)
      solved = { m: t.m, fx: time('effects', () => solveEffects(funcs, { imports, callsNothing: facts.callsNothing })) }
    }
    return solved.fx
  }
  const t = { m: module, watrOpts: null, user, time, effects }
  // `to`: the last step of the stretch the walk stands in; `done`: the last step taken elsewhere
  let to = -1, done = -1
  each(TAIL_STEPS.map((_, i) => i), (i) => {
    if (i <= done || !on(TAIL_STEPS[i], cfg)) return
    if (TAIL_STEPS[i].own && i > to) {
      to = stretchEnd(i, cfg)
      // (what each call does is solved ahead of a stretch that asks it: its functions read the same answers in any order)
      const fx = asksEffects(i, to, cfg) ? effects(x) : null
      if (threads?.tail(t.m.filter(isFunc), () => stretchFacts(t, cfg, x, fx, i, to))) { done = to; return }
    }
    TAIL[i][1](t, cfg, x, null)
  })
  if (DBG_INVARIANTS) assertTree(t.m)
  return t.m
}
