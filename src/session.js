/**
 * CompileSession begin — the ONE owner of per-compile lifecycle state: ctx
 * reset, every explicit-lifecycle cache clear, watr name-uid
 * reset, error-source binding, warnings sink, and options normalization
 * (resolveOptimize → optFlags). Host (index.js setupCtx) and self-compile kernel
 * (scripts/self.js setupSelf) both call THIS for the shared core, so the two
 * setups cannot drift again (they had: the kernel cleared DOLLAR
 * natively left to GC, native reset name-uids the kernel initially missed —
 * both directions of drift are documented in each file's history).
 *
 * Host-specific configuration (imports marshaling, transform injection,
 * feature flags) stays with each caller — it is per-host POLICY,
 * not session lifecycle. The fuller CompileSession object (counters,
 * diagnostics, TargetProfile) grows here; this is the seam.
 *
 * @module src/session
 */
import { DBG_INVARIANTS, assertCtxInvariants } from './debug.js'
import { ctx, reset, initWarnings, optFlagsOf, refusalOf, warn } from './ctx.js'
import { clearDollar } from './ir.js'
import { resolveOptimize } from './optimize/index.js'
import { resetNameUids } from 'watr/optimize'
import { checkpointWalks } from './optimize/int-range.js'

/**
 * TargetProfile: the output target's compile-policy, named and frozen
 * per target, replacing scattered `ctx.transform.host === 'wasi'` string checks
 * (23 read sites across compile/emit/module before this — one string comparison,
 * 23 places that could drift). Fields are named for the POLICY they gate, not the
 * host they happen to come from today, so a third target (the 'gc' backend index.js
 * already reserves the error message for) adds a profile entry, not a new axis
 * threaded through every call site.
 *
 * @typedef {Object} TargetProfile
 * @property {boolean} envImports     `env.*` host-JS bridge is available as a
 *   dynamic-dispatch fallback (__ext_get/__ext_set/__ext_invoke, host globals via
 *   env import, fetch, navigator.hardwareConcurrency, the interop's env glue). false
 *   under wasi — wasmtime/wasmer/deno have no JS runtime to satisfy `env.__ext_*`,
 *   so those paths must degrade (fold to undefined/1) or error at compile time
 *   instead of emitting an import nothing will service.
 * @property {boolean} jsStringInterop  the `wasm:js-string` builtin-import string
 *   carrier (externref zero-copy reads) is usable. Needs a JS host to intercept the
 *   `wasm:js-string` namespace (or polyfill it) — off under wasi, which must stay
 *   portable across non-JS runtimes.
 * @property {boolean} wasiShims      link the WASI-syscall module shims (module/
 *   timer.js, console.js, fs.js setupWasi; module/math.js, crypto.js
 *   wasi_snapshot_preview1 random_get) instead of the JS-host shims (setupJsHost;
 *   env.rngSeed/env.random).
 * @property {boolean} commandEntry   the module is a WASI command: `_start` runs
 *   module init, the program's own `_start` where it exports one, then its timers
 *   (`() -> ()`: wasmtime/wasmer reject f64-returning entries), init alone being
 *   `__jz_init` for a JS host — not the wasm `start` section (WASI forbids WASI
 *   calls inside `start`: no memory is wired yet for a top-level console.log).
 * @property {'host'|'blocking'} timerModel  'host': a JS event loop drives
 *   timers/rAF — jz emits no scheduler. 'blocking': no host scheduler exists, so
 *   `__timer_init` runs in `__start` and the command `_start` runs `__timer_loop`
 *   until no timer is pending.
 * @property {boolean} preserveClosureTable  keep the closure funcref table (and
 *   the `$ftN` call_indirect type) live even when this compile's own scan finds no
 *   `call_indirect` — a wasi build's embedder may supply table-calling host
 *   functions the in-module scan can't see.
 * @property {boolean} exportClosureTable  export the closure table as
 *   `__jz_table` so an embedder can call closures from outside. Off for 'native':
 *   a wasm2c embedding calls exports only, and a table nothing outside can reach
 *   is closed, which lets the final-Wasm inspection resolve every `call_indirect`
 *   to the table's own entries instead of reporting unknown.
 * @property {boolean} noTailCall     emit ordinary `call` in tail position instead
 *   of `return_call` (src/ir.js tcoTailRewrite) — off for js/wasi (every JS engine
 *   and wasmtime/wasmer/deno already ship the tail-call proposal); on for 'native':
 *   wasm2c has codegen bugs lowering `return_call` combined with
 *   multi-value results (scripts/native/README.md's pipeline — wasm2c → clang —
 *   is the only consumer that hits this). `opts.noTailCall` (index.js) stays a
 *   separate, ADDITIVE explicit override on top of this — a caller targeting a
 *   plain js/wasi host that still wants ordinary call frames (e.g. an engine
 *   without the tail-call proposal, unrelated to wasm2c) doesn't need to adopt
 *   the whole 'native' profile just to flip this one field.
 */
const TARGET_PROFILES = Object.freeze({
  js: Object.freeze({
    envImports: true, jsStringInterop: true, wasiShims: false,
    commandEntry: false, timerModel: 'host', preserveClosureTable: false,
    exportClosureTable: true, noTailCall: false,
  }),
  wasi: Object.freeze({
    envImports: false, jsStringInterop: false, wasiShims: true,
    commandEntry: true, timerModel: 'blocking', preserveClosureTable: true,
    exportClosureTable: true, noTailCall: false,
  }),
  // wasm2c/native-lowering lane (scripts/native/): same module shape as 'js'
  // (env imports present, even if the native host's env-stubs.c services them
  // as empty no-ops — the compiled wasm doesn't know or care who's behind the
  // import) — the ONE policy difference from 'js' is noTailCall, forced on
  // because wasm2c's `return_call` + multi-value lowering is broken (verified
  // live, not assumed: scripts/native/gen-watr-wasm.mjs's own comment before
  // this migration). NOT modeled on 'wasi': the native pipeline links no WASI
  // shims (env-stubs.c stubs only `__ext_*`, no wasi_snapshot_preview1) and
  // needs no command-mode module legalization (fed straight to wasm2c, never
  // run under an actual WASI runtime).
  native: Object.freeze({
    envImports: true, jsStringInterop: true, wasiShims: false,
    commandEntry: false, timerModel: 'host', preserveClosureTable: false,
    exportClosureTable: false, noTailCall: true,
  }),
})

/** Resolve a TargetProfile for a `ctx.transform.host` value. Unknown/undefined
 *  hosts fall back to 'js' (beginSession's own default), so a caller can pass the
 *  raw (possibly-undefined) opts.host through without a null-check. */
export function targetProfileFor(host) {
  return host === 'wasi' ? TARGET_PROFILES.wasi : host === 'native' ? TARGET_PROFILES.native : TARGET_PROFILES.js
}

/**
 * Fact-store slices: program-facts.js / analyze.js /
 * analyze-scans.js used to keep their walk/body/binding-use memos in private
 * module-level Maps/WeakMaps, each cleared by its own resetXCache() export
 * called individually from beginSession. Session-owned now — ONE object,
 * (re)created fresh every beginSession — so a slice's lifetime is exactly
 * "this compile" without a separate reset call per module to remember. The
 * cache modules keep their existing resetXCache()/invalidateXCache() API;
 * internally those now read/write the slice below via getFactStore() instead
 * of a private module-level store.
 *
 * DEPS (what invalidates each slice; full
 * dependency-tracking machinery, e.g. auto-derived invalidation from a
 * declared read-set, is a later increment):
 *
 *   programFacts.walkCache      per-AST-root whole-program walk memo
 *                                (program-facts.js walkFactsRoot). Invalidated by:
 *                                (a) a fresh session (wholesale, new store);
 *                                (b) invalidateProgramFactsCache(root) for an
 *                                    in-place AST rewrite of one root (plan's
 *                                    flattenFuncNamespaces and friends).
 *   programFacts.slotWalks       what each flow's stores of fields store, by its
 *                                body, with the rungs its walk read
 *                                (program-facts/cell-census.js, the one taken with
 *                                the program's facts). Same DEPS as walkCache, PLUS:
 *                                an entry answers only while every rung it read stands.
 *   programFacts.hazard          slotWriteHazards memo, keyed by (gen, late)
 *                                (collectSlotWriteHazards). Same DEPS as
 *                                walkCache; the `late` flag is compared on
 *                                read, not a separate invalidation path.
 *   revision                     the program revision: advanced by every
 *                                rewriting seam (setFuncBody, invalidateRewrittenBody,
 *                                invalidateBodies,
 *                                invalidateProgramFactsCache). The summary is rebuilt
 *                                only when it moved (compile/index.js summarizeProgram);
 *                                JZ_DEBUG_INVARIANTS checks each reuse against its inputs.
 *   bodyFacts                    analyzeBody's per-function-body memo (locals,
 *                                valTypes, arrElemSchemas, …). Invalidated by:
 *                                (a) a fresh session (wholesale); (b) the
 *                                solver-owned mutation seam (src/compile/
 *                                analyze.js, past
 *                                invalidateLocalsCache) — reanalyzeBody(body,
 *                                read?) fuses "mutate ambient state, read
 *                                this body fresh" into one call;
 *                                setFuncBody(func, node) fuses "rewrite this
 *                                body's AST" with dropping its cache entry;
 *                                clearBodyFacts(bodies?) evicts derived facts
 *                                without advancing the semantic revision;
 *                                invalidateBodies(bodies) also invalidates
 *                                the summary for changed semantic inputs. The raw
 *                                invalidateLocalsCache(body) primitive still
 *                                exists (the four seam functions are built on
 *                                it) but has NO direct pass-author call site:
 *                                every caller goes through one of the four
 *                                seam functions above, since setFuncBody
 *                                already invalidates the node it assigns on
 *                                every path either function takes, making a
 *                                standalone invalidate-then-read pairing
 *                                unnecessary.
 *                                A NEW pass reaches
 *                                for one of the four seam functions instead
 *                                of re-deriving its own invalidate-then-read
 *                                pairing, so the "forgot the second half"
 *                                failure mode is structural, not a matter of
 *                                discipline. A signature-retyping miss that
 *                                still slips through (raw `func.sig...=`
 *                                without going through the seam) is caught
 *                                LIVE on the next bodyFacts cache-hit read
 *                                (sigFingerprint's fingerprint gate,
 *                                analyze.js, analyzeBody's cache-hit path —
 *                                walk-count design B1, promoted from a
 *                                JZ_DEBUG_INVARIANTS-only assert-and-crash to
 *                                an always-on self-healing recompute) —
 *                                scoped to param/result WASM-type fields
 *                                only; a broader recompute-and-compare check
 *                                (JZ_DEBUG_CACHE) was tried and abandoned —
 *                                see analyzeBody's own module comment for why.
 *                                Ambient-overlay staleness (ctx.func.localReps
 *                                / ctx.func.typedElem / ctx.schema.slotRungs
 *                                changing without a signature retype) remains
 *                                under the explicit phase/overlay invalidation
 *                                contract in analyze/body-facts.js's header. A global flush
 *                                clears the whole store, including anonymous bodies.
 *   bindingUses                  scanBindingUses's per-body free/mutated-name
 *                                summary. Invalidated by: a fresh session only
 *                                (wholesale) — no surgical invalidation exists,
 *                                and this is fine, not a gap: every pass that
 *                                restructures a body's AST now does so through
 *                                setFuncBody (above), which always assigns a
 *                                NEW func.body reference, so a caller reading
 *                                scanBindingUses(func.body) after a rewrite is
 *                                structurally reading a fresh WeakMap key, never
 *                                a stale hit for the old shape (see the doc at
 *                                resetBindingUsesCache, analyze-scans.js).

 */

/**
 * CompileSession (see .work/archive/compile-session-design.md §1 — documentation
 * only, no shape change). `ctx` (src/ctx.js) already IS this record: a single
 * object whose 20 named top-level subtrees this typedef enumerates,
 * constructed fresh by `reset()` above on every `beginSession()` call.
 * Naming it here — instead of only in ctx.js's own header — matters
 * because beginSession is the record's OWNING seam (this module's own
 * header docstring: "the ONE owner of per-compile lifecycle state"); a
 * future slice extending the record does so by adding a field to this
 * typedef and to `reset()`'s construction, nothing else.
 *
 * @typedef {Object} CompileSession
 * @property {object} core       emitter table + stdlib registry
 * @property {object} module     module graph: imports, resolved sources, module-init blocks
 * @property {object} scope      bindings: globals, consts, typed-elem ctors per global
 * @property {object} funcs      compile-lifetime ProgramFunctions registry: list + indexes + exports
 * @property {object} names      the source text behind the private names of the tree (src/ctx.js holds)
 * @property {object} func       active function analysis/emission frame: locals, signature, uniq counter
 * @property {object} types      per-function type analysis: typedElem map, dyn-key vars
 * @property {object} schema     object shape inference: var→schema, schema list
 * @property {object} closure    first-class fn infrastructure
 * @property {object} runtime    runtime state: data segments, string pool, atom table, throws flag
 * @property {object} memory     module memory config (pages, shared)
 * @property {object} error      source location carried through emit for err() messages
 * @property {object} transform  compile-time options + derived cfg + injected services
 * @property {object} abi        shared carrier registry (src/abi/index.js)
 * @property {object} bridge     emit/bool/idx/spread hooks bound at reset()
 * @property {object} features   frozen FeaturePlan (SESSION+PROGRAM+ANALYSIS strata)
 * @property {object} linkDemand DEMAND stratum (emission-produced reachability facts)
 * @property {object} plans      pre-emission frozen-fact WeakMaps: functions, closures, loweringLinks
 * @property {?object} inspect   inspection sink, populated when transform.inspect is true
 * @property {?object} warnings  advisory sink, populated when opts.warnings is set
 */

/**
 * Reset all per-compile state and normalize options. Returns the resolved
 * optimize cfg (also installed on ctx.transform).
 * @param {object} p
 * @param {object} p.emitter    emitter table (reset() contract)
 * @param {object} p.globals    GLOBALS (reset() contract)
 * @param {object} p.hooks      emit hooks (reset() contract third arg)
 * @param {string} [p.source]   source text for error excerpts
 * @param {*}      [p.optimize] raw opts.optimize (level/alias/object/false)
 * @param {object} [p.warnings] advisory sink (opts.warnings) or null
 * @param {boolean}[p.strict]   enforce the pure canonical subset
 * @param {string} [p.host]     output host ('js' | 'wasi' | 'native'), undefined = js
 */
export function beginSession({ emitter, globals, hooks, source, optimize, warnings, strict, host, alloc }) {
  reset(emitter, globals, hooks)
  // DOLLAR's backing table is arena-owned in the kernel; replace it before
  // another compile can read entries invalidated by _clear.
  // Fact-store slices (programFacts/bodyFacts/bindingUses — see the factStore
  // doc above): a fresh store IS the reset — `ctx.facts`, built as part of
  // `reset()`'s own construction (Slice B, .work/archive/compile-session-design.md
  // §3) — no separate resetFactStore() call needed here any more.
  clearDollar()
  // watr's generated-name counters (inline/outline/…): per-compile, else warm
  // recompiles emit history-dependent WAT text (__inl5 → __inl15).
  resetNameUids()
  // the interval solve's phase checkpoint, the kernel's alone, installed after this (scripts/self.js)
  checkpointWalks(null)
  if (source !== undefined) { ctx.error.src = source; ctx.error.parts = null }
  initWarnings(warnings ?? null)
  if (alloc === false) ctx.transform.alloc = false
  if (strict) ctx.transform.strict = true
  if (host) ctx.transform.host = host
  ctx.transform.targetProfile = targetProfileFor(ctx.transform.host)
  ctx.transform.optimize = resolveOptimize(optimize)
  ctx.transform.optFlags = optFlagsOf(ctx.transform.optimize)
  if (DBG_INVARIANTS) assertCtxInvariants(ctx, 'post-reset')
  return ctx.transform.optimize
}

/** The classes of this compilation are of the open model (jzify/open-model.js). `why`: the message of the refusal
 *  that sent the program there (src/compiler.js reopens), which an advisory tells: it is the slower way by far. */
export function openClasses(why) {
  ctx.transform.open = ctx.transform.heldAny = true
  if (!ctx.warnings || typeof why !== 'string') return
  const { said, at } = refusalOf(why)
  warn('open-model', `compiled with prototypes as objects, looked up as the program runs, which is slower and several times larger: ${said.startsWith('jzify: ') ? said.slice(7) : said}`, at)
}

/** Reject invalid wasm32 limits before an ABI can round or erase them. The
 *  messages name the public spelling: `memory.initial` (or a bare page count)
 *  is the `memory` flag, `memory.maximum` the `maxMemory` flag. */
export function validateMemory({ memory, maxMemory }) {
  if (memory != null && typeof memory !== 'object' &&
      (!Number.isInteger(memory) || memory < 0 || memory > 65536))
    throw new RangeError(`memory.initial takes a non-negative integer page count no greater than 65536 (each page is 64 KiB); got ${memory}`)
  if (maxMemory == null) return
  if (!Number.isInteger(maxMemory) || maxMemory < 1 || maxMemory > 65536)
    throw new RangeError(`memory.maximum takes a positive integer page count no greater than 65536 (each page is 64 KiB); got ${maxMemory}`)
  const initialPages = typeof memory === 'number' ? memory || 1 : 1
  if (maxMemory < initialPages)
    throw new RangeError(`memory.maximum (${maxMemory}) is below the initial memory size (${initialPages} pages)`)
}

/** Normalized memory options have the same meaning in both compiler hosts. */
export function configureMemory(options) {
  validateMemory(options)
  const { memory, importMemory, sharedMemory, maxMemory } = options
  if (typeof memory === 'number') ctx.memory.pages = memory
  else if (memory) ctx.memory.shared = true
  if (importMemory) ctx.memory.shared = true
  // Importing an ordinary Memory does not imply atomic cross-thread storage.
  if (sharedMemory) { ctx.memory.shared = true; ctx.memory.atomic = true }
  if (maxMemory != null) ctx.memory.max = maxMemory
}

/** Shared diagnostic policy for the native and Wasm compiler entry points. */
export function configureDiagnostics({ whyNotSimd, whyNotRewind }) {
  if (whyNotSimd && ctx.transform.optimize) ctx.transform.optimize.whyNotSimd = true
  if (typeof whyNotRewind === 'function') ctx.transform.whyNotRewind = whyNotRewind
  else if (whyNotRewind) ctx.transform.whyNotRewind = (name, reason) =>
    warn('rewind-why-not', `${name.slice(1)}: ${reason}`, { fn: name.slice(1), reason })
}
