/**
 * CompileSession record, reset per jz() call (see .work/archive/compile-session-design.md
 * for the fuller design). `ctx` IS the CompileSession: 20 named subtrees below,
 * one lifecycle phase each, writer/reader tables documented per-field. See
 * src/session.js's `beginSession()` — "the ONE owner of per-compile
 * lifecycle state" — for the fuller record's owning seam.
 *
 * Everything is f64. Scalars are regular numbers. Pointers are NaN-boxed f64.
 * Memory auto-enabled when arrays/objects/strings are used.
 *
 * Refactored into focused sub-contexts for better maintainability.
 */

import abi from './abi/index.js'
import { CLASS_T, T } from './ast.js'
import { createActiveFunction } from './compile/active-function.js'
import { DBG_INVARIANTS, resetInvariants, assertFeatureWrite, assertLinkDemandWrite } from './debug.js'
import { HOT_PASSES } from './passes.js'
import { INTRINSIC_ARITY } from './builtin-signatures.js'
import { followForwardingWat as hopWat } from '../layout.js'
import { DYNAMIC_HELPER } from './runtime-names.js'
export { HEAP, LAYOUT, PTR, TABLE, FORWARDING_MASK, ssoBitI64Hex } from '../layout.js'

// === Carrier layout ===
// Canonical bit layout lives in layout.js (compiler-free). Re-exported above for
// backward-compatible `import { LAYOUT, PTR } from './ctx.js'`.
//
// i64 carrier holds either:
//   - raw f64 number bits (any non-NaN-shape pattern), discriminated by
//     `f64.eq(f, f)` — true for real numbers, false for NaN-shape pointers.
//   - NaN-shape tagged pointer: [63:51]=NAN_PREFIX | [50:47]=tag | [46:32]=aux | [31:0]=offset.
//
// LAYOUT is the single source of truth. WAT templates reference
// `${LAYOUT.TAG_SHIFT}` etc. so a layout change propagates by re-evaluation.
// Hot dispatch (__ptr_type/__ptr_aux/__ptr_offset) keeps the inline expansion
// for codegen size; those sites are commented as LAYOUT-tied.

// === Global context with nested sub-contexts ===
// Each namespace has a single lifecycle phase and clear ownership. Violating
// these boundaries (e.g. emit writing to ctx.scope) signals a design smell.
//
// Lifecycle phases (reset() at phase start):
//   init     — once at boot (reset() on first jz() call)
//   compile  — per jz() invocation
//   function — per function being lowered
//   emit     — transient during a single AST→IR dispatch
//
// | Namespace | Phase    | Writers                         | Readers                   |
// |-----------|----------|---------------------------------|---------------------------|
// | core      | compile  | reset, modules, inc(), emit*    | emit, compile, modules    |
// | module    | compile  | prepare, index.js               | prepare, compile, emit    |
// | scope     | compile  | prepare, analyze, compile, plan, modules, assemble | compile, emit |
// | func      | function | active-function authority, analyze/compile scopes | emit, modules |
// | types     | compile  | prepare, plan                   | analyze, emit, modules    |
// | schema    | compile  | prepare, analyze, compile       | prepare, analyze, emit    |
// | closure   | init     | modules (fn plugin), plan, emit | emit, compile             |
// | runtime   | compile  | emit, modules                   | emit, compile             |
// | memory    | compile  | index.js                        | compile                   |
// | error     | compile  | prepare, compile, emit          | err()                     |
// | transform | compile  | index.js                        | prepare, compile, emit    |
// | features  | compile  | prepare, analyze                | compile, optimizer, stdlib factories |
// | linkDemand| compile  | emit, modules                   | resolveIncludes()+, assemble |
// | plans     | compile  | plan and per-function planners | analyze, emit, optimizer  |
// | abi       | process  | fixed carrier registry          | ir.js codegen, optimizer  |
// | bridge    | compile  | reset (bridge.js)               | bridge.js → emit, modules |
//
// *emit's only `core` write is ctx.core.hostGlobals (a bare host-global reference),
//  drained to env imports at compile (compile/index.js) — NOT to ctx.scope, so emit
//  never writes scope. The stdlib module factories DO write ctx.scope.globals
//  directly (core/string register __heap, __strBase, __tof_* there at compile phase).
//
// plan-phase writers (extending compile-phase): plan writes
//   ctx.scope.{globalValTypes, globalTypedElem, globals, globalTypes} via
//   inferModuleLetTypes / unboxConstTypedGlobals / inferModuleIntGlobals,
//   and ctx.types.{dynKeyVars, anyDynKey} from collectProgramFacts results.
// narrow-phase writers: narrowSignatures (under plan) installs scoped overlays
//   within the current record so per-call-site inference sees the right scope.
// assemble-phase writers: buildStartFn (wat/assemble.js) swaps one complete
//   active-function record to emit the module-init `start` fn; closure emission
//   does the same and restores by identity. The data pass also const-folds
//   ctx.scope.globals (mut→false) and
//   declares the __heap* globals. emit seeds ctx.closure.{paramTypes,paramTypedCtors}
//   at direct-call sites (read by emitClosureBody); plan sets ctx.closure.{floor,width}.
// `ctx` keeps one exported identity while reset() replaces its phase-owned
// subtrees. A reference to a subtree is invalid after reset().
//
// Apart from the fixed ABI and function records, these are pre-reset
// placeholders, replaced by reset() when the first session begins. `index.js`'s
// uncaught-exception wrapper reads `ctx.error.node` while ENRICHING an error
// thrown before beginSession() ever ran (e.g. `--host bogus` validation,
// index.js setupCtx) — a genuinely reachable pre-reset() read, not a
// hypothetical one — so every field here must stay a real (if empty) value,
// never null-shaped where a dependent read could dereference it.
/** The hop of an offset that may name a grown block: inline where speed pays
 *  for it, the walk's call (it makes the same tests) at the size tier. */
export const followForwardingWat = (off, opts) => ctx.transform.optimize?.leanRuntime
  ? `(local.set ${off} (call $__ptr_offset_fwd (local.get ${off})))` : hopWat(off, opts)

export const ctx = {
  bridge: {}, core: {}, module: {}, scope: {}, funcs: createFunctions(), names: {}, func: createActiveFunction(),
  types: {}, schema: {}, closure: {}, runtime: {}, memory: {}, error: {},
  transform: {}, inspect: null, warnings: null, abi, features: {},
  linkDemand: {}, plans: {}, facts: {}, summary: null,
}

// Compile-lifetime registry. Prepare and specialization append functions;
// ProgramIndex assigns their identities. Function entry never replaces it.
function createFunctions() {
  return {
    list: [],
    names: new Set(),
    map: new Map(),
    multiProp: new Map(), // obj.prop → lifted implementations, including reassignments
    heldProps: new Map(), // obj.prop → the one function the property holds for good, or null (compile/analyze/func-namespaces.js propFunctionOf)
    exports: Object.create(null), // export names may shadow Object.prototype
    valueExports: null, // export names of value bindings, each read through its getter (prepare defineValueExports)
    globalDevirt: null,
    builtinWrapped: null,   // a builtin's value wrapper (prepare/entry.js) → the builtin key it forwards to
    builtinMethodReaders: null, // property name → prepared native method-value reader and receiver sites
    protoMemberSites: null, // [scope, receiver] of each `call`/`apply`/`bind` read as a value (module/function.js protoMember)
    runtimeRoots: new Set(), // prepared functions called by runtime kernels
    noProto: new Set(),     // functions with no `prototype` (an arrow, a method, an async function: jzify prototypeless)
    // Fixed-rest variants precede ProgramIndex: { variant, origin, kind }.
    // ProgramIndex consumes this queue once; later variants register directly.
    pendingVariants: [],
  }
}

/** Reset-hook registry: a subsystem that keeps MODULE-scope working state
 *  outside ctx for performance (prepare/index.js's working set,
 *  module/regex.js's literal parser, optimize/vectorize/'s why-not-simd
 *  arm/disarm flags) registers its own reset callback here once at module
 *  load, instead of wiring an independent reset point of its own. reset()
 *  (used by every entry point — beginSession AND raw-reset test harnesses
 *  alike) is the single choreography that drains the list, at the end of its
 *  own work — see session.js's docstring, "the ONE owner of per-compile
 *  lifecycle state." Plain array + for-of, no Proxy/getter machinery
 *  (self-compile subset). Process configuration such as the test compile
 *  target has its own lifetime and does not register a reset hook. */
const RESET_HOOKS = []
export function registerResetHook(fn) { RESET_HOOKS.push(fn) }

/** Create a child scope via shallow flat copy with NO prototype chain. Critical:
 *  `{ ...parent }` would inherit Object.prototype in V8 (jz.js), so a name-keyed lookup
 *  like `chain['valueOf']`/`emit['toString']` returns the inherited method instead of
 *  undefined — corrupting resolution of any identifier named like an Object method. The
 *  kernel's jz objects are already prototype-less, so this was a jz.js-ONLY footgun. A
 *  prototype-less dict (Object.create(null) + assign) is correct in both engines.
 *  Mutations to the child do not affect the parent; lookups work via direct property access. */
export const derive = (parent) => Object.assign(Object.create(null), parent)

/** What a bare `name` denotes at module scope: the module's own binding (`ctx.scope.chain`),
 *  else the module that serves the builtin of that name (`ctx.scope.root`, `Math` → @math).
 *  A site that asks what the program bound `name` to reads `ctx.scope.chain` alone. */
export const scopeKey = name => ctx.scope.chain[name] ?? ctx.scope.root[name]

/** A scope table's value is a binding of the program (a name, maybe mangled), a builtin's
 *  member (`math.sqrt`) or a module. A module's key is its name behind `@`, which no
 *  identifier spells, so a binding the program names as a module (`const math = {…}`) is
 *  never taken for it: `modKey` writes one, `modOf` reads the module back (null for any
 *  other key). */
export const modKey = mod => '@' + mod
export const modOf = key => typeof key === 'string' && key.startsWith('@') ? key.slice(1) : null

/** Rewrites the statements of each module beside the entry's (`std`: one of jz's own). */
export const mapInits = (rewrite) => {
  const inits = ctx.module.moduleInits
  for (let i = 0; i < inits.length; i++) {
    const { std } = inits[i]
    inits[i] = rewrite(inits[i])
    if (std) inits[i].std = true
  }
}
/** The root scope over `globals` (builtin name → the module that serves it). */
const rootScope = globals => {
  const root = Object.create(null)
  for (const name of Object.keys(globals)) root[name] = modKey(globals[name])
  return root
}

/** Include stdlib names for emission. */
export const inc = (...names) => names.forEach(n => ctx.core.includes.add(n))

/** Declare a module global as a structured record — the single shape behind
 *  every `ctx.scope.globals` entry:
 *    { type: 'i32'|'i64'|'f64', mut: bool, init: number|string, export: string|null }
 *  `init` is a number or a watr const literal (`-1`, `nan:0x…`, hex). Replaces
 *  the old WAT-text strings: type queries are field reads, emission builds IR
 *  directly (no parse-back), and `globalTypes` is set in the same move.
 *  Final assembly may replace `init` with its constant IR when hoisting from
 *  __start, retaining schema liveness until the global is linked. */
export const declGlobal = (name, type, init = 0, opts) => {
  ctx.scope.globals.set(name, { type, mut: opts?.mut !== false, init, export: opts?.export ?? null })
  ctx.scope.globalTypes.set(name, type)
}

/** Wrap an emit handler with a declarative stdlib-dependency list. The deps
 *  become data — exposed as `.deps` (tabulatable, analyzable) — and are `inc`'d
 *  on every call, while the body `fn` stays a pure `args → IR` builder (also
 *  reachable as `.pure`). Emitters with no stdlib needs skip the wrapper and
 *  register as plain functions; behaviour is identical either way. */
export const emitter = (deps, fn) => {
  const run = (...args) => (inc(...deps), fn(...args))
  run.deps = deps
  run.pure = fn
  // Carry the body's parameter count as `.argc`: the rest-param wrapper above
  // reports `.length` 0, so a handler's logical arity must travel as plain data
  // (read back via `emitArity`, never the masked function `.length`). Two
  // consumers need it — `typeof Math.x` folding (callable builtin vs constant)
  // and the `.`-emit property/method split (arity-1 reads as a value; arity ≥2
  // is call-only).
  run.argc = fn.length
  return run
}

/** Logical arity of an emit handler: wrapped handlers (emitter/call/method/dual)
 *  carry it as `.argc`; bare ones expose it as the function's own `.length`.
 *  Fixed intrinsic signatures take precedence so kernel compilation needs no reflection. */
export const emitArity = (h, name) => (name ? INTRINSIC_ARITY[name] : undefined) ?? h?.argc ?? h?.length

/** THE guarded write for the structured stdlib-registration dialects —
 *  reg()/wat()/bind() (src/bridge.js) and registerGetter() below. Throws
 *  immediately, naming both registration sites, instead of silently
 *  overwriting (CONTRIBUTING "Stdlib registration"): a name already claimed
 *  — by an earlier reg()/wat()/registerGetter()/bind() call, OR by a raw
 *  `table[name] = …` assignment (~580 sites across module/*.js, the OTHER
 *  half of the two-dialect split) — is a mistake, not a legitimate override.
 *
 *  A genuinely raw bracket assignment can't be trapped at the moment it
 *  runs: intercepting an arbitrary property write needs a Proxy, and this
 *  file is compiled BY jz into dist/jz.wasm as part of self-compiling
 *  (scripts/self.js imports it directly) — Proxy traps aren't in the
 *  self-compilable subset, so wrapping `table` in one would break the
 *  self-build. A raw write BEFORE this call is still caught (the plain
 *  `table[name]` read below sees it — no registered value is ever
 *  `undefined`); `verifyEmitIntegrity` (called after every module's
 *  init(ctx) in src/autoload.js, ctx.core.emit only) closes the other
 *  direction — a raw write AFTER a reg()/bind() call, which is the
 *  direction CONTRIBUTING documents as dangerous (it silently drops the
 *  earlier handler, `emitter()`'s auto-inc/argc wrapper included).
 *
 *  FLAT keys only (no `:` — type-qualified keys like `.date:valueOf` are
 *  namespaced by design, one owner per type, never routed here from
 *  bind()): see bind()'s own doc for why a bare-name collision is always a
 *  mistake and never a legitimate generic→specific override, unlike what
 *  CONTRIBUTING used to claim (the `date.js`-over-`string.js` `.valueOf`
 *  "override" was this exact silent-collision class, not a specialization
 *  idiom — see .work/archive/printer-trio.md).
 *
 *  `order`/`siteDialect`/`siteModule`/`siteValue` MUST stay plain ARRAYS
 *  (insertion-ordered names, three parallel attribution arrays) — never a
 *  name-keyed dict/Map, and never string-CONCATENATED on the hot
 *  (non-throwing) path. A name-keyed dict/Map here, as a SECOND such
 *  structure alongside `ctx.core.emit`'s own large dict, corrupts
 *  self-compiled warm-instance reuse (a `_clear()`-then-recompile
 *  round-trip within one wasm instance) with a bare "memory access out of
 *  bounds", even though one large dynamic dict alone is fine every compile;
 *  string-concatenating `${module}|${dialect}` at this call volume
 *  (~150-600 registrations) corrupts the same warm-instance reuse even with
 *  zero dicts involved. Root cause lives in the self-compiled dyn-props/
 *  string runtime (see .work/evidence.md); this function sidesteps both
 *  hazards by only ever `.push()`-ing already-existing references
 *  (`dialect`, `ctx.core.currentModule`, `value` itself — a function
 *  reference, not a new allocation) into plain arrays. Every `+`/template
 *  literal below lives ONLY inside a `throw` branch (dead code on any
 *  passing compile), so it never executes during warm reuse either. */
export const registerName = (table, order, siteDialect, siteModule, siteValue, name, dialect, value) => {
  if (table[name] !== undefined) {
    const i = order.indexOf(name)
    if (i >= 0) throw new Error(`Duplicate stdlib registration: '${name}' already registered by module '${siteModule[i]}' via ${siteDialect[i]}(), registered again by module '${ctx.core.currentModule}' via ${dialect}(). Rename one or delete the redundant registration — silent overwrite drops the earlier handler with no error.`)
    throw new Error(`Duplicate stdlib registration: '${name}' already exists (a raw assignment) before module '${ctx.core.currentModule}' registered it via ${dialect}(). Rename one or delete the redundant registration — silent overwrite drops the earlier handler with no error.`)
  }
  table[name] = value
  order.push(name)
  siteDialect.push(dialect)
  siteModule.push(ctx.core.currentModule)
  siteValue.push(value)
}

/** Complements registerName's pre-write check: after a module's init(ctx)
 *  returns (src/autoload.js includeModule), verify none of the previously
 *  registered ctx.core.emit handlers (reg()/registerGetter()/bind()-on-a-
 *  flat-key, everything registerName tracks) got silently clobbered by a
 *  raw assignment inside that module — the dangerous direction registerName
 *  can't see coming (it only guards the moment of ITS OWN write, not a
 *  later raw one). Together the two calls cover both temporal orders
 *  without a Proxy.
 *
 *  Exact identity comparison (`table[name] !== siteValue[i]`), not a
 *  wrapper-tag heuristic: registration only ever runs once per name per
 *  compile (includeModule's `ctx.module.modules[modName]` guard — no
 *  module's init(ctx) re-runs within a session) and nothing legitimate
 *  reassigns `ctx.core.emit[name]` after registration (registration is the
 *  ONLY writer — emit/compile only ever READ `ctx.core.emit`), so the
 *  stored reference and the live table entry must stay `===` for the
 *  handler's whole life; any divergence IS a silent clobber, full stop —
 *  strictly more precise than checking for a surviving `.deps` tag (which
 *  a clobbering `reg()`-wrapped replacement would still carry).
 *
 *  ctx.core.emit ONLY — not ctx.core.stdlib/wat(): a WAT body is a plain
 *  string with no attached wrapper metadata to silently lose, so a raw
 *  clobber there is an outright wrong-text bug (caught by ordinary
 *  functional tests), not the invisible-guarantee-drop CONTRIBUTING singles
 *  out for `ctx.core.emit`. */
export const verifyEmitIntegrity = (table, order, siteDialect, siteModule, siteValue) => {
  for (let i = 0; i < order.length; i++) {
    const name = order[i]
    if (table[name] !== siteValue[i])
      throw new Error(`Duplicate stdlib registration: core.emit '${name}' registered by module '${siteModule[i]}' via ${siteDialect[i]}() was silently overwritten by a raw assignment (likely in module '${ctx.core.currentModule}', just registered). Rename one or delete the redundant raw assignment.`)
  }
}

/** Register `fn` as a property-GETTER emitter for `key` — it yields a value when
 *  the property is *read* (`re.source`, `m.size`, `a.byteOffset`), so the `.`-read
 *  path fires it. (Untagged `ctx.core.emit` handlers are methods: a bare read of
 *  `m.values` must NOT invoke them — that would materialize a view — they fire only
 *  from the method-call path.) Getter-ness lives in `ctx.core.getters` (a plain Set),
 *  NOT as a flag on the emitter closure: the self-compile kernel can't reliably read a
 *  dynamic property off a closure returned via a dynamic-key lookup, so a closure tag
 *  silently read `undefined` and every getter fell through to `__dyn_get`. A Set
 *  key-lookup is kernel-safe. Dispatch (module/core.js) checks `ctx.core.getters.has(key)`. */
export const registerGetter = (key, fn) => {
  registerName(ctx.core.emit, ctx.core.regEmitOrder, ctx.core.regEmitDialect, ctx.core.regEmitModule, ctx.core.regEmitValue, key, 'registerGetter', fn)
  ctx.core.getters.add(key)
}

/** Expand helper dependencies. Before runtime-table initialization, use only
 *  declared dependencies; realizing templates can intern their own constants. */
export function resolveIncludes(realize = true) {
  const graph = ctx.core.stdlibDeps
  const stdlib = ctx.core.stdlib
  // Auto-derived deps: a stdlib template that calls `$__foo` (a registered stdlib
  // func) depends on it, whether or not the hand-maintained `deps()` list says so.
  // Scanning the *realized* template keeps the graph honest, so a missing manual
  // entry can't silently drop a transitively-needed helper (the bug class the old
  // blanket `inc('__mkptr','__alloc')` masked). Factory templates are realized
  // (called) so feature-gated branches — `${hasExt ? '(call $__ext_get …)' : ''}`
  // — resolve before scanning; reading raw source would over-pull the dead branch.
  // Some templates intern constants, so realize only after runtime-table setup.
  // A `$__foo` naming a global (not a stdlib func)
  // is skipped. Realization can fail if called before its inputs are ready — then
  // we return nothing *without caching*, so a later pass retries. Memoized per compile.
  const autoCache = ctx.core._autoDeps ??= new Map()
  const autoDepsOf = (name) => {
    let found = autoCache.get(name)
    if (found !== undefined) return found
    const v = stdlib[name]
    let text
    if (typeof v === 'string') text = v
    else if (typeof v === 'function') { try { text = v() } catch { return [] } }
    if (typeof text !== 'string') return (autoCache.set(name, []), [])
    found = []
    const seen = new Set()
    for (const ref of text.match(/\$__[A-Za-z0-9_\uE000-\uE0FF]+/g) || []) {   // (a program's function a template calls ends in a mark of its own)
      const d = ref.slice(1)
      if (d !== name && stdlib[d] && !seen.has(d)) { seen.add(d); found.push(d) }
    }
    autoCache.set(name, found)
    return found
  }
  let changed = true
  while (changed) {
    changed = false
    for (const name of [...ctx.core.includes]) {
      const entry = graph[name]
      const deps = typeof entry === 'function' ? entry() : entry
      const add = (dep) => { if (!ctx.core.includes.has(dep)) { ctx.core.includes.add(dep); changed = true } }
      if (deps) for (const dep of deps) add(dep)
      if (realize) for (const dep of autoDepsOf(name)) add(dep)
    }
  }
  // Self-compile divergence diagnostics (scripts/self.js compileDiag): snapshot
  // what THIS side resolved, so a host-vs-kernel JSON diff names the first
  // differing fact instead of leaving byte-drift archaeology. Near-zero cost
  // when the sink is absent (one truthiness test per call).
  if (ctx.core.diagSink) {
    if (!ctx.core.diagSink.resolve) ctx.core.diagSink.resolve = []
    ctx.core.diagSink.resolve.push({
      includes: [...ctx.core.includes].sort().join(' '),
      autoAlloc: autoDepsOf('__alloc').join(' '),
      memShared: !!ctx.memory.shared,
      memSharedRaw: String(ctx.memory.shared),
      allocOwned: typeof stdlib['__alloc'] === 'string' && stdlib['__alloc'].indexOf('global.get $__heap') >= 0,
    })
  }
}

/**
 * Fact-store storage — see src/session.js's DEPS table for the full
 * per-slice contract (what each slice caches, what invalidates it).
 * Analysis readers share this ctx-owned store without depending on session
 * setup. reset() replaces it alongside the other per-compilation state.
 */
function createFactStore() {
  return {
    externalIngress: null,
    hostValueIngress: null,
    // The program revision: every body rewrite or semantic input change advances it through
    // a mutation seam (compile/analyze/body-facts.js, program-facts/cache.js), so a fact
    // derived from the whole program is fresh while the revision it was built at is current.
    revision: 0,
    programFacts: { gen: 0, walkCache: new WeakMap(), slotWalks: new WeakMap(), hazard: null },
    bodyFacts: new Map(),
    bindingUses: new WeakMap(),
    mutationNames: new WeakMap(),
    // The 6 fields below are single-slot `_xBody === body ? cached :
    // recompute` caches, each keyed on the CURRENT function body's identity
    // and persisting ACROSS
    // enterFunc by design (self-invalidating purely by body identity, not
    // reset per-function). Same WeakMap-on-identity idiom, same session-
    // ownership reasoning: kernel WeakMap→strong-Map lowering means a bare
    // module-global would leak entries across compiles, so resetFactStore()
    // must swap in a fresh WeakMap every beginSession. See each consuming
    // site for the field it replaces.
    ccInBounds: new WeakMap(),        // src/type.js inBoundsCharCodeAt
    aiInBounds: new WeakMap(),        // src/type.js inBoundsArrIdx
    aiLitBounds: new WeakMap(),       // src/type.js inBoundsArrIdx/litBoundArrIdx
    ipProven: new WeakMap(),          // src/type.js intervalProvenIdx
    ipRanges: new WeakMap(),          // src/type.js intervalProvenIdx/intervalIdxRanges/stampClonedIdxProof
    ipPlaces: new WeakMap(),          // type/interval-proof.js bodyPlaces
    heldTags: new WeakMap(),  // src/compile/flow-types.js heldTags
    boolEager: new WeakMap(),         // src/compile/emit.js boolEagerBody
    typedBundleGuards: new WeakMap(), // module/typedarray.js typedBundleGuard
    // A loop versioned in the source (compile/twin-locals.js): the typed
    // accesses its extent test proves, and both copies' bodies, which the
    // emitter versions no further.
    guardProven: new WeakSet(),
    sourceVersioned: new WeakSet(),
  }
}
/** The current session's fact store — `ctx.facts`, built fresh by `reset()`
 *  below on every `beginSession()` call. Prefer importing this from
 *  session.js (the documented public seam) — exported here too since that's
 *  where the storage actually lives (see the comment above). */
export function getFactStore() { return ctx.facts }

/** Reset all compilation state. Called once per jz() invocation. */
export function reset(proto, globals, bridge) {
  if (DBG_INVARIANTS) resetInvariants(bridge)
  // CompileSession record: each field below is mutated directly onto the
  // shared `ctx` binding in place (`ctx.X = {...}`) — see `export const
  // ctx`'s own doc above for why identity must never be reassigned. No
  // reader ever observes a mid-construction PARTIAL reset within a single
  // synchronous reset() call (JS has no preemption inside it).
  ctx.bridge = bridge
  ctx.core = {
    emit: derive(proto),
    stdlib: Object.create(null),   // prototype-less: registerName's `name in table` collision
                                    // check must not false-positive on inherited Object.prototype
                                    // names ('toString', 'constructor', …) — emit is already
                                    // prototype-less via derive(), this matches it.
    stdlibDeps: {},   // populated per-module at init time
    throwHelper: null, // (className, message) → the name of the shared thrower of that
                       // constant error (module/core/error-object.js); sentinels' throwErrorIR
    throwCode: null,   // (code) → the name of the shared thrower of runtime error `code`
                       // (err-codes.js, module/core/error-object.js throwCodeName); sentinels' throwCodeIR
    includes: new Set(),
    extImports: new Set(),  // __ext_* helpers actually emitted as env imports —
                            // pullStdlib() removes them from `includes` after wiring,
                            // so post-compile auditors (host: 'wasi') read this instead.
    jsstring: new Set(),    // `wasm:js-string` builtin names referenced by emitted code.
                            // Drained at module-assembly time into `(import "wasm:js-string" "name" …)`
                            // nodes; host wires JS-side polyfills via interop's
                            // env builder for engines without builtin support.
    hostGlobals: new Set(), // host globals (globalThis/process/WebAssembly/…) referenced as
                            // values. Recorded by emit on first use; drained into
                            // `(import "env" "name" (global $name i64))` at assembly. Same
                            // usage-gated pattern as jsstring — emit records, assembly owns
                            // the ctx.module.imports write.
    hostFree: new Set(),    // the host's globals a program names without declaring them
                            // (module/web.js `__host_global`): drained into
                            // `(import "global" "name" (global $__hg_name i64))` at assembly.
    getters: new Set(), // keys of emit entries that are property getters — the
                        // kernel-safe authority for getter dispatch (a closure-attached
                        // flag was unreadable in the self-compile kernel after a dynamic-key
                        // lookup, so every getter silently fell through to __dyn_get).
                        // Populated by registerGetter(); checked by module/core.js dispatch.
    currentModule: null,   // module name currently running its init(ctx) (set by
                            // includeModule(), src/autoload.js) — attributes a
                            // registerName()/verifyEmitIntegrity() collision to a module
                            // without threading a param through every call site.
    regEmitOrder: [],       // names registered on ctx.core.emit via reg()/registerGetter()/
                            // bind()-on-a-flat-key this compile, in registration order —
                            // registerName's collision ledger (see registerName's doc
                            // comment: plain arrays, deliberately NOT a name-keyed dict/Map,
                            // and never string-concatenated on the hot path — both broke
                            // self-compile warm-instance reuse; see registerName's own doc
                            // for why).
    regEmitDialect: [],     // parallel to regEmitOrder: dialect string ('reg'/'registerGetter'/'bind').
    regEmitModule: [],      // parallel to regEmitOrder: registering module's name.
    regEmitValue: [],       // parallel to regEmitOrder: the exact registered value/function
                            // reference — verifyEmitIntegrity's identity check (`table[name]
                            // !== regEmitValue[i]`) reads this to detect a later raw clobber,
                            // flat-key bind() included, not just reg()'s `.deps` wrapper tag.
    regStdlibOrder: [],     // same trio, for ctx.core.stdlib names registered via wat().
    regStdlibDialect: [],
    regStdlibModule: [],
    regStdlibValue: [],     // parallel to regStdlibOrder, for signature symmetry with
                            // registerName's shared 8-arg form — NOT read by any post-hoc
                            // check today (verifyEmitIntegrity stays ctx.core.emit-only,
                            // per its own doc comment); wat()'s pre-write check alone uses
                            // regStdlibOrder/Dialect/Module.
    stdlibGeneral: {},      // twin → its general forms, nearest first (bridge.js general()):
                            // a template specialized by a call-site fact and the body that
                            // is correct at every site. The size tier's link collapses a twin
                            // whose general form the program links anyway (stdlib-pull.js).
                        // MUST remain last: adding fields before stdlib/stdlibDeps/… shifts
                        // their slot indices and breaks the self-compile compiled kernel's reads.
  }


  ctx.module = {
    imports: [],
    modules: {},
    hostFree: new Set(),   // the host's globals the program names undeclared (prepare: hostGlobalNode)
    hostNamed: new Set(),  // those of them the target imports (`globalThis`, `WebAssembly`), which emission adds to core.hostGlobals
    // Names ever passed to a REAL, AST-content-driven includeModule() call
    // (every includeForXxx site in autoload.js, prepare()'s own unconditional
    // includeModule('core')) — as opposed to `modules`, which also goes true
    // when eager preload (front.js's includeAllMods(), region-arena/
    // opts._eagerStdlib) runs a module's init(ctx) early with NO content
    // trigger at all. A dispatch decision that means "did the SOURCE actually
    // need this capability" (src/compile/emit.js's tryDynamicPropCall/
    // tryGenericEmitter shadow probe — both used to read ctx.closure.call/
    // ctx.core.emit.str truthiness as that proxy, which eager preload makes
    // permanently true regardless of source content) must consult THIS, not
    // `modules`. Population: includeModule() adds unconditionally, even on
    // its own already-loaded early return; includeAllMods()'s bulk preload
    // deliberately does NOT (see src/autoload.js loadModule/includeModule).
    demanded: new Set(),
    // The demanded modules and every module they depend on (autoload.js
    // MOD_DEPS): exactly what a compile without eager preload loads. A gate on
    // a module's presence in emitted code reads THIS, not `modules`, which
    // preload makes true for every module whatever the source asks for.
    required: new Set(),
    importSources: null,  // user compile's bundled source graph; reset() clears it every session
    importAsts: null,   // self-compile: pre-parsed [specifier, ast] pairs (the kernel can't parse).
    rootExports: null,  // the program's export table while a nested module prepares (std host-boundary re-exports)
                        // Consulted by prepareModule before falling back to ctx.transform.parse(source).
    hostImports: null,
    hostFns: new Map(),    // the host's functions the program imports, by its name for each: { mod, name, spec } (prepare/host-functions.js)
    hostImportValTypes: new Map(),
    keepsNothing: new Set(),   // `$name`s of imports that keep nothing they are handed and call no export (bridge.js hostImport, prepare/host-functions.js)
    callsNothing: new Set(),   // `$name`s of the runtime's own imports, which call no export (bridge.js hostImport)
    ast: null,          // the module being prepared (root or bundled)
    resolvedModules: new Map(),
    importEdges: null,  // [importer spec (null: the entry), imported spec, lazy] (prepare/module-eval.js)
    nsValues: null,     // modules whose namespace a program reads as a value
    moduleStack: [],
    moduleInits: [],
    entryInit: null,    // the entry module's prepared statements (compile/index.js), beside moduleInits
    initFacts: null,
    currentPrefix: null,
  }

  ctx.scope = {
    // the module being prepared: the key each of its top-level names is bound to (an import,
    // an alias, a mangled declaration), never a builtin's seed
    chain: Object.create(null),
    // each builtin's name seeded with the key of the module that serves it (`parseFloat` →
    // @number), the same for every module and written by none (ES module scopes do not nest)
    root: rootScope(globals),
    globals: new Map(), // name → { type, mut, init, export } records (see declGlobal)
    userGlobals: new Set(),
    // the names a body read before the module declared them (prepare: a hoisted function's
    // body is prepared ahead of the statements it stands above)
    early: new Set(),
    globalTypes: new Map(),
    globalValTypes: null,
    globalTypedElem: null,
    globalReps: null, // Map<name, ValueRep> — module-level pointer reps (TYPED const globals stored as raw i32 offset, etc.)
    consts: null,
    freshTypedGlobals: null, // Set<$name> — module bindings that only hold typed arrays of their own, pairwise distinct buffers (plan/literals.js), for optimize/licm.js
    presentTypedGlobals: null, // Set<$name> — those of them made before any function of the program can run (the same scan)
    constInts: null,      // Map<name, int> — module const folded to an integer literal (prepare/plan seed; static/ir read)
    // what the program's constants hold, by the binding's name in the program (prepare/literals.js bindConstants)
    constStrs: null,      // Map<name, string>: a text
    constLists: null,     // Map<name, string[]>: the texts of a list nothing changes
    constFields: null,    // Map<name, Map<key, string | number | boolean>>: the scalar fields of a table nothing changes
  }

  ctx.funcs = createFunctions()

  ctx.names = {}   // held: Map<private name, the source text it copies> (`holds`)

  // Complete active-function analysis/emission authority. Every real function
  // boundary replaces this record by identity through enterActiveFunction();
  // nested emitters restore the displaced record rather than copying a selected
  // field list. ProgramFunctions fields live exclusively on ctx.funcs above.
  ctx.func = createActiveFunction()

  ctx.types = {
    dynKeyVars: null,
    dynWriteVars: null,
    anyDynKey: false,
    anyDelete: false,
    literalWriteKeys: null, // Map<var, Set<key>> — literal-key prop writes per bare-var receiver (plan/index.js)
    literalObjectVars: null, // Set<var> — every value def is a direct object literal (program-facts.js)
  }

  ctx.schema = {
    list: [],
    // Emission-time PTR.OBJECT schema-liveness facts, replacing the former
    // post-treeshake WAT-text scan (src/compile/index.js's jz:schema comment
    // has the full account). Two complementary forms, both populated the
    // instant a schema id is still a plain JS number, never a string a later
    // pass could reformat:
    //  - mkPtrIR/boxPtrIR (src/ir.js) stamp a `.schemaSid` property directly
    //    onto the IR node they return — additive metadata in the same family
    //    as `.type`/`.ptrKind`/`.ptrAux`. src/compile/index.js collects these
    //    by walking the ALREADY-treeshaken sec.stdlib/funcs/start/globals/elem,
    //    so a construction whose sole containing function got treeshaken
    //    away entirely is never visited — no separate reachability check
    //    needed for the overwhelming majority of PTR.OBJECT constructions.
    //  - namedUses: {sid, funcName}[] for the few hand-written WAT-text
    //    templates that build a `$__mkptr` call as a raw string instead of
    //    through mkPtrIR (module/core.js's __throw_property_nullish,
    //    module/json.js's per-shape __jp_shape_N parser) — there is no IR
    //    node to tag before that text is parsed, so these instead name the
    //    ONE stdlib function their construction lives inside; live iff that
    //    function survives treeshake (checked by name post-treeshake,
    //    src/compile/index.js — a plain equality check, not a re-parse).
    namedUses: [],
    views: null,           // code the program lowers builds an object literal with an accessor (module/schema.js viewsOn); null until the plan is done
    hidden: new Map(),     // a registered name list → the slots its layout owns but does not enumerate (module/schema.js enumView)
    inherited: new Map(),  // a registered name list → the slots its layout holds that are no own property: a prototype's members, a promise's state (module/schema.js ownKeys)
    unread: new Set(),     // the name lists of the layouts whose private names no reader of a view table meets (module/schema.js rowView)
    hiddenViews: false,    // enumeration may meet such a layout: the code constructs or catches an Error (module/schema.js enumViewsOn)
    promiseSid: null,      // the promise layout's id, once registered (module/schema.js hidePromise)
    enumerates: false,     // code the program lowers lists an object's keys (module/schema.js settleViews)
    register: null,
    find: null,
    regexSids: new Map(),   // schema id → [pattern, flags] for boxed RegExp instances
    dateSid: null,
    ensureDateSid: null,
    targetStack: [],
    slotIntLevels: new Map(),   // schemaId → Array<0|1|2|3 | undefined> — the int
                                //   census's WORKING state (1 integral, 2 a word
                                //   of either sign, 3 strict-int32). Consumers read
                                //   the three projections below, published when
                                //   `analyzeSchemaSlotIntCertain`'s rounds settle.
    slotIntCertain: new Map(),  // schemaId → Array<boolean | undefined>
                                //   undefined: no write observed, true: all observed
                                //   writes are integer-shaped, false: poisoned by at
                                //   least one non-int write. Populated by
                                //   `analyzeSchemaSlotIntCertain` (whole-program
                                //   walk over `{}` literals + `obj.prop = expr`
                                //   writes). Read by `ctx.schema.slotIntCertainAt`
                                //   so Math.floor/toNumF64/intIndexIR consumers fire
                                //   on `.prop` reads of provably-integer slots.
    slotEitherWord: new Map(),  // schemaId → Array<boolean> — (≥2): every write an
                                //   integer from -2^31 to 2^32 - 1, never -0, so
                                //   the slot's ToInt32 is its low word untested and
                                //   a sum of such under ToInt32 adds words. Read by
                                //   `ctx.schema.slotEitherWordAt` (module/core.js:
                                //   the load's `numHull`).
    slotI32Certain: new Map(),  // schemaId → Array<boolean> — the strict (=3)
                                //   projection: every write is exactly-int32 and
                                //   never -0, so `i32.trunc_sat_f64_s` of the slot's
                                //   f64 is an exact round-trip. Read by
                                //   `ctx.schema.slotI32CertainAt` → raw i32 slot
                                //   loads (module/core.js) + i32 local typing
                                //   (type.js exprType '.').
    externSlotSids: new Set(),  // schemaId set — sids whose slot VALUES can be
                                //   written by machinery the write censuses never
                                //   see: the JSON const emitter / shaped runtime
                                //   parser (arbitrary runtime JSON into a sid
                                //   shared with source literals) and spread /
                                //   Object.assign slot copies across schemas.
                                //   Populated by plan's markExternSlotSids sweep
                                //   (+ belts at the emit registration sites); the
                                //   slot censuses pre-poison these sids and every
                                //   census reader (slotVT / slotTypedCtor* /
                                //   slotIntCertainAt / guardedNumSlot stamp)
                                //   answers null/false for them.
    inlineArray: new Set(),     // schemaId set — schemas whose `Array<S>` instances
                                //   use the `structInline` SRoA carrier (K f64
                                //   fields inlined per element, no per-row object).
                                //   Populated whole-program by `structInlinePass`
                                //   (default-disqualify); read by the array
                                //   push/index/length codegen.
    inlineCellI32: new Set(),   // inlineArray subset — every slot strict-int32
                                //   (slotI32Certain) and K ≥ 2, so the element
                                //   packs K raw i32 cells (⌈K/2⌉ physical 8-byte
                                //   cells, C's exact record layout): raw i32
                                //   loads/stores, no trunc_sat/convert per field.
                                //   Standalone `{S}` objects of the same sid keep
                                //   f64 slots — the packed decision rides the
                                //   CURSOR (inlineCellCursors → node.cellI32),
                                //   never the bare sid.
    inlineUnion: new Map(),     // canonical 'a,b,…' key → { sids, stride } —
                                //   CLOSED heterogeneous unions whose Array
                                //   instances store max-K-stride packed i32
                                //   cells (unionInlinePass; fail-closed)
    inlineUnionArrays: new Map(), // sig → Map<name, key>: union-array locals
    inlineUnionCursors: new Map(), // sig → Map<name, key>: `const o = a[i]`
                                //   cursors of union arrays (reads resolve
                                //   via refinement/agreeing slots to cells)
    inlineCellCursors: new Map(), // sig → Set<name>: `const p = a[i]` cursor
                                //   locals of packed (inlineCellI32) arrays in
                                //   that function — readVar tags their reads
                                //   with `.cellI32` so slot access picks the
                                //   packed i32 ops instead of f64 cells.
  }

  ctx.closure = {
    types: null,
    table: null,
    lengths: null,        // source arity per table slot, independent of body deduplication
    noProto: null,        // Set<table slot>: closures of functions with no `prototype` (jzify prototypeless)
    instanceofArms: null, // __closure_instanceof's answers per table slot, realized once at link (class-dispatch.js)
    bodies: null,
    make: null,
    call: null,
    paramTypes: null,     // Map<closureBodyName, bool[]> — per-param "every direct call site
                          // passed a number" lattice; emitClosureBody marks such params
                          // VAL.NUMBER so their body uses skip __to_num (tryDirectClosureCall seeds).
    minArgc: null,        // Map<closureBodyName, number> — fewest args any direct call passed.
                          // A slot at index ≥ minArgc is omitted by some call (→ may be undefined),
                          // so it must NOT be typed NUMBER, else `x === undefined` mis-folds to false.
    floor: null,          // min closure-table arity (modules: fn/timer/typedarray/array; read in plan). null ⇒ 0.
    width: null,          // closure call/make signature width (plan/scope sets; emit/assemble read). null ⇒ MAX_CLOSURE_ARITY.
    receiver: false,      // methods observe their call receiver through the trailing closure-ABI slot.
    spread: null,         // the program holds a spread call, so a closure's argc may exceed the width
                          // (plan/scope sets; a rest slot view reads the spill past the inline slots). null ⇒ true.
    rest: false,          // a function the program holds as a value takes a rest parameter (plan/scope sets).
    owner: null,          // Map<closureBodyName, enclosing function name> — the wasm name section only.
    summaryId: null,      // Map<closureBodyName, summary closure id | undefined>: link's targets of a resolved call.
    merged: null,         // Map<closureBodyName, the body of the same text it was merged into> (wat/assemble/closure-table.js dedupClosureBodies)
    emitting: null,       // the closure body being emitted (closure-emit.js): the owner of closures minted inside it
  }

  ctx.runtime = {
    atom: null,
    regex: null,
    records: null,         // the record layouts of arrays' named properties (compile/array-records.js)
    numericCells: null,    // the array cells whose elements are raw Numbers (compile/numeric-arrays.js)
    wordCells: null,       // the array cells that keep whole Numbers as words (compile/word-elements.js)
    // Static data segment — parts-array accumulator (src/static-data.js owns
    // the representation; all access goes through its helpers).
    dataParts: [],
    dataLen: 0,
    dataColor: 0,          // the quarter-page colour the next large static block starts at (module/typedarray.js staticStoragePtr)
    dataDedup: new Map(),  // str → offset (dedup literal bytes in active data segment)
    dataRecords: [],       // [start, end, leaf] per literal laid out in the data segment (static-data.js dataRecord)
    strPoolParts: [],      // shared-memory: byte records with unit-length-prefixed UTF-16LE literals
    strPoolLen: 0,
    strPoolInit: false,    // __strBase declared once on first pooled literal
    strPoolDedup: new Map(),  // str → offset in strPool
    throws: false,
    views: 0,           // what the program's views ask of `$__ta_view` (module/typedarray.js): 1 an element wider than a byte, 2 a length
    userThrows: false,  // user wrote `throw`/`try`/`catch`/`finally` — keep runtime declared
    thrown: false,      // a reachable `throw` of the program was emitted: its value may reach the host
                        // even when all throws are dead-code-eliminated (JS-side ABI contract).
    hostThrows: false,  // reachable host imports can enter the source exception transport
    staticPtrSlots: null,  // [byteOffset] data-segment slots holding NaN-boxed ptrs (host relocates); lazy-init in ir.js
    staticDataLen: 0,      // byte length of the address-0 static string block (seeded by module/number staticStr)
    typeofStrs: null,      // [str] interned typeof result strings; lazy-init in module/core `typeof`
    typeofHost: false,     // a dynamic typeof may see a host value: $__typeof asks the host (`__ext_callable`)
    // Trailing-reclaim spans — {start,end,fn?,global?} per byte range a COARSE
    // pre-treeshake step interned speculatively (buildStartFn's whole-schema-list
    // table, a stdlib thunk's own strBits calls). src/wat/assemble.js's
    // stripDeadInternedSpans reads this at the SAME pipeline point as
    // stripDeadLazyTables (after optimizeModule, before the data segment freezes)
    // and truncates a dead run off the TRUE TAIL only — see that function's own
    // doc for why trailing-only (never repositioning a kept span) is what makes
    // this safe for content addressed by literal NaN-boxed bit patterns baked
    // directly into a function body, not just global-indirected tables.
    reclaimSpans: [],
    // The lazy runtime throws (module/core/error-object.js throwErrorWat), by
    // WAT name: they only leave, so the final optimizer keeps them calls.
    throwHelpers: new Set(),
  }

  ctx.memory = {
    shared: false,
    pages: 0,
    max: 0,         // 0 = unbounded; >0 emits a maximum on the memory type (cap growth)
    fixed: null,    // selected exports whose final code must use fixed storage
    fixedFuncs: null, // their named callees, from the settled frame census
    scratch: new Map(), // function signature → constructor node → fixed-storage slot
    staticParams: new Map(), // function signature → parameter → the slot every call passes there
  }

  ctx.error = {
    src: '',
    lead: 0,        // the length of a prelude the compiler put before the program (opts.define)
    loc: null,
    node: null,
    refusal: null,  // the last error `err` threw: what refuses the source, apart from a check of the compiler's own that failed
  }

  ctx.transform = {
    jzify: null,
    noTailCall: false,  // when true, emit `return call` instead of `return_call` (wasm2c compat)
    noSimd: false,      // when true, no v128 jz emits: the runtime's own scans too (opts.noSimd, `optimize: { simd: false }`)
    sourceMap: false,   // retain source origins on emitted IR for debug builds
    strict: false,      // when true, dynamic features (obj[k], for-in) error at compile time
                        // instead of pulling in dynamic-dispatch stdlib. See ProgramFacts walk.
    alloc: true,        // when false, omit raw allocator exports like _alloc/_clear from wasm output.
    whyNotRewind: null, // opts.whyNotRewind: (name, reason) => void, why an arena-rewind candidate was declined (optimize/arena-rewind.js)
    phaseCheckpoint: null, // run => result: the kernel's phase checkpoint (scripts/self.js), a phase's result alone kept past its arena growth
    threads: null,     // the threads a large compile's functions go to (src/threads/pool.js), null where the host gives none
    phaseEach: null,    // (list, each) => void: the kernel's loop over items between which their garbage can go (scripts/self.js), a plain loop where none
    optimize: null,     // resolved {watr, hoistPtrType, ...} config — set in index.js via resolveOptimize().
                        // Read by optimizeModule() (compile.js) and the post-watr pass (index.js).
                        // null is treated as level 2 (all on) for back-compat with internal callers.
    optFlags: 0,        // hot per-node pass flags flattened to an i32 bitmask (optimize/index.js
                        // OPTF/optFlagsOf) — set beside `optimize` at compile setup; emit paths
                        // mask-test this fixed slot instead of property-probing the cfg per node.
    importMetaUrl: null, // compile-time URL for import.meta.url / import.meta.resolve static lowering.
    host: 'js',         // 'js' (default): allow `env.__ext_*` imports to be wired by the JS host at
                        // instantiation time. 'wasi': error at compile time if any `__ext_*` import
                        // would be emitted, since wasmtime/wasmer hosts have no JS runtime to satisfy
                        // them and silent fallback would corrupt output.
    targetProfile: null, // TargetProfile: the named, frozen output-target policy object
                        // derived from `host` — set right after `host` in session.js beginSession
                        // (targetProfileFor). Consumers gate on ITS named fields (envImports,
                        // jsStringInterop, wasiShims, commandEntry, timerModel,
                        // preserveClosureTable), not on `host === 'wasi'` directly, so a third
                        // target adds a profile, not a new string comparison at every call site.
    inspect: false,     // when true, compile() additionally populates ctx.inspect with the inferred
                        // per-function signatures, locals, and JSON shapes — readable by editor
                        // hosts for inlay hints / hover types without re-running the analyzer.
    helperCounters: false, // internal profiling mode: export mutable i64 counters for selected
                           // runtime helpers and instrument their entry blocks. Build-time opt-in
                           // only; normal output is byte-identical and pays no counter cost.
    helperCallsites: false, // profiling-only: export mutable i64 counters for selected runtime
                            // helper callsites after optimization, so hot helpers can be traced
                            // back to the compiled function that calls them.
    classes: null,      // Map brand → class entry (jzify/classes.js lowerStruct): the classes lowered to schemas
    memberUses: null,   // the member names the program calls, reads and stores (src/member-uses.js memberUses)
    hostClasses: null,  // the classes the entry exports and those deriving from them, with their members' exports (compile/emit/class-dispatch.js synthesizeClassExports)
    userConversions: null, // whether the source defines a `toString`/`valueOf` (src/member-uses.js definesToPrimitive): assemble's
                         // census ahead of the first summary, before any conversion helper is synthesized; null until then
    accessorNames: null, // Set of property names some class or object literal defines an accessor
                         // for (jzify/classes.js records `get x`/`set x` as it lowers them to the
                         // `x__get`/`x__set` slots; every module is lowered before emit). The `.`
                         // reader and the property store dispatch these names on OBJECT/unknown
                         // receivers (module/core.js, src/compile/emit-assign.js).
    dynamicAccessorNames: null, // the subset a derived class installs dynamically (jzify/classes.js recordAccessor)
    heldNames: null,     // Set of the names `Object.defineProperty` gives an accessor, a value in its property's place (src/std/objects.js),
    open: false,         // the program is compiled in the open model: its prototypes are values (jzify/open-model.js, src/std/open.js),
    describes: null,     // `{ at }`, where the program first asks for a property's descriptor: a class's or a literal's accessor then needs the open model (jzify/index.js settle)
    constructs: 0,       // what the program constructs and what it tests, a mask (jzify/transform.js HELD, MAKER, ASKED, UNTOLD)
    heldAt: null, askedAt: null,   // where its first `new` of a value and its first `instanceof` a value stand: the refusal's place (jzify/index.js settle)
    openMembers: null,   // and the Set of names it stores one under
    borrows: false,      // a builtin's method is called on a receiver handed it (src/member-uses.js settleBorrowed)
    openBuiltins: null,  // the builtin constructors its modules hold as values, and the members they read off any (jzify/open-builtins.js)
    hostNames: true,     // `typeof process` is asked of the host (src/prepare/handlers.js hostNamed); false, settled as of a host without one
    heldAny: false,      // and whether it may give one to a name only the run knows (evaluation-effects.js heldAccessor)
    literalAccessorNames: null, // the subset an object literal defines (jzify/classes.js lowerObjectLiteralAccessors):
                         // own enumerable properties, which enumeration lists by name (module/schema.js enumView)
    classMembers: null,  // a class kept as closures: its instance brand → the member slots enumeration hides (jzify/classes.js)
    emptiedAccessors: null, // the names whose accessor a class deriving such a one replaces on the instance: its layout's slot may hold none
    superReads: null,    // the members such classes read off the instance for their `super.m(…)`, before its constructors run
    compactCollections: false, // self-compile artifact build profile only: omit the redundant
                               // Set/Map/HASH i32 probe lane and probe the entry-resident hash.
                               // Ordinary user outputs keep the faster lane layout.
    loopXformId: 0,     // monotonic id for the per-function loop transforms' generated locals
    cellScopeId: 0,     // monotonic id of the functions whose cells are marked (ir/mem-alias.js markCell)
    cseId: 0,           // monotonic id for CSE temps (freshCseName) — per-compile, so warm-process WAT text is deterministic
                        // (loop-model freshLoopId). Per-compile (reset here), not a module-global —
                        // so compile(P) is deterministic regardless of prior compiles in the process.
  }

  // Inspection sink. Populated by compile() only when transform.inspect is true.
  // Shape: { abi, functions: { [name]: { exported, params, results, ptrKind?, locals, callerReps } }, schemas,
  // asked: [{ fn, helper, arm, own, told }] (compile/plan/advise.js adviseDynamicLoops, where a warnings sink is wired) }.
  ctx.inspect = null

  // Advisory sink. Populated when compile() receives opts.warnings.
  ctx.warnings = null

  // Features are seeded here and settled by prepare. Emission only reads them;
  // facts discovered during emission belong to linkDemand below.
  ctx.features = {
    // SESSION
    sso: true,        // Short ASCII string packing. Default on; flip off to A/B the heap-only path.

    // PROGRAM
    wideBigint: false, // the source computes past 64 bits: its BigInts take any size (prepare/handlers.js needsWide)
    error: false,     // A jz Error/TypeError/…/EvalError value ever gets constructed
                      // (`new X(...)` or bare `X(...)`, any of the 7 built-in classes)
                      // anywhere in the program — prep()'s universal per-node scan sets
                      // it, so that it holds whatever the order of the text (a template
                      // literal stringifying a caught Error can textually precede the
                      // `new Error(...)` site that proves an Error schema exists at all).
                      // Gates src/ir.js toStrI64's Error-schema arm: false everywhere in
                      // an Error-free program, so it costs nothing there.
    errorClasses: null, // Set<className> — WHICH of the 7 built-in classes are actually
                      // constructed somewhere in the program (same prep() scan as `error`
                      // above, populated alongside it). Lets `instanceof`'s base-'Error'
                      // OR-chain (src/compile/emit.js) and toStrI64's Error-schema arm
                      // (src/ir.js) iterate only classes that can ever exist at runtime —
                      // a never-constructed class's `instanceof` folds to compile-time
                      // `false` and never mints/bakes a schema id for it.
    timers: false,          // Set by prepare.js when timer module is included
    symbols: false,         // A Symbol is made anywhere (a `Symbol(…)` or `Symbol.for(…)` call, prep()'s
                            // scan): the readers that tell one apart fork (module/symbol.js symbolFork)
    ctorValues: false,      // An `x instanceof R` asks a value at run time (prepare's `__ctor_value`): a
                            // generator's objects carry its mark then (jzify/generators.js genMark)
    resizable: false,       // A `new ArrayBuffer(n, options)` whose options may name maxByteLength
                            // (prepare's 'new' handler): views then bound themselves by their
                            // buffer (module/typedarray.js `$__view_bytes`).
    regexGroups: 0,         // The most groups a pattern captures (prepare's '//' handler): a `split` over one that
                            // captures may answer an array with undefined among its strings, and a `replace`
                            // hands its function each group.
    viewClass: false,       // A class over a typed array (jzify/classes.js): each view's descriptor
                            // names its class, or none (layout.js VIEW_CLASS_SHIFT).

    // ANALYSIS — currently no members, see the stratum doc above ctx.abi.
  }

  // linkDemand: the DEMAND stratum of the frozen FeaturePlan (.work/evidence.md
  // §FeaturePlan freeze) — reachability facts
  // EMISSION discovers ("this program's output will need EXTERNAL dispatch /
  // a typed-array kind / Set / Map / closures / f16 / clamped stores"), as
  // opposed to ctx.features' facts, which are all settled before/at analyze.
  // Monotone false→true, written across emission (src/compile/emit.js,
  // emit-assign.js, module/{typedarray,function,core,collection}.js — the
  // `new Set()`/`new Map()`/typed-array-ctor/EXTERNAL-dispatch/closure-table
  // sites). Read ONLY at resolveIncludes()+ (module template factories +
  // deps-graph lambdas, e.g. module/collection.js's `ifExt`) and assemble —
  // never at emit time, so a DEMAND flag flipping mid-emission is safe by
  // construction: nothing has consulted it yet. Every key MUST be seeded
  // (the same absent-key hazard as ctx.features — the self-compiled kernel's
  // absent-dyn-key read misfires truthy). `external` is the one flag actually
  // wired into an emission decision beyond template gating (it also gates the
  // `host: 'wasi'` legalization check in index.js); the typed-kind ones
  // (typedarray/set/map/closure/f16/clamped) are today usage-gated organically
  // by inc()/stdlibDeps and mostly save bytes by eliding dead branches in the
  // stdlib templates that read them (module/collection.js's EXTERNAL-arm
  // elision is the canonical example).
  //
  // `typedView` (reclassified from ctx.features' ANALYSIS stratum, .work/evidence.md §FeaturePlan freeze): written by analyze.js's static `.view`-
  // ctor tracker (mid-analyze, ANALYSIS-shaped) AND by module/typedarray.js's
  // view-constructing EMIT handlers (`new.*`'s buffer-reinterpret/unknown-arg
  // branches, `.typed:subarray` — genuinely DEMAND-shaped, only known once
  // emission walks those call sites, past post-analyze). Its one reader,
  // optimize/vectorize/'s SLP store-pairing bail, runs inside optimizeModule
  // — PHASE ORDERING VERIFIED: compile/index.js emits every function AND
  // closure body (emitFuncs/emitClosures/buildStartFn, the only writers) all
  // complete before assertCtxInvariants('pre-assemble'), which itself precedes
  // both pullStdlib(resolveIncludes) and optimizeModule. So the SLP read is
  // not just within resolveIncludes()+, it is later than resolveIncludes()
  // itself — safe by the same "nothing has consulted it yet" construction as
  // every other DEMAND key.
  ctx.linkDemand = {
    external: false,  // PTR.EXTERNAL possible — opts.imports, HOST_GLOBALS, or an __ext_* site.
    typedarray: false,// Float64Array/Int32Array/etc. Set on typed-array construction; gates PTR.TYPED dispatch.
    typedProperties: false, // computed keys may address typed elements or named properties
    typedRuntime: false, // an open-ctor indexed read/write uses the polymorphic typed helpers; pins them against hot-loop inlining.
    set: false,       // Set. Set on Set construction; gates PTR.SET dispatch.
    keyStrings: false, keyBigints: false, keyRefs: false, keyUnknown: false, // the kinds a Set's or a Map's keys take (module/collection/identity.js noteProbeKey)
    map: false,       // Map. Set on Map construction; gates PTR.MAP dispatch.
    closure: false,   // First-class functions. Set when ctx.closure.table is populated.
    hiddenMembers: false, // closure-lowered derived methods stored in property hashes
    inheritedDeletes: false, // a `delete` may name a slot its object holds for its class (ctx.schema.inherited)
    staticBase: false, // a derived class reads its statics through its base (jzify/classes.js STATIC_BASE)
    f16: false,       // Float16Array construction anywhere.
    clamped: false,   // Uint8ClampedArray construction anywhere.
    typedView: false, // A typed-array VIEW (subarray / buffer-reinterpret / unknown-arg ctor
                      // that may zero-copy) exists somewhere in the program — set by
                      // analyze.js's typed tracker (`c.endsWith('.view')`) and by
                      // module/typedarray.js's view-constructing emit handlers. Read by
                      // the SLP vectorizer (optimize/vectorize/) to bail on cross-base
                      // pairing when any view could alias. See the phase-ordering note
                      // above this object.
  }

  // ctx.plans — session-owned plan store: the pre-emission frozen-fact
  // WeakMaps (the functions' plans, their typed storage, and the lowering links
  // that carry each emitted loop's facts, src/ir/control.js)
  // must be rebuilt directly by reset() every session, as ONE ctx subtree —
  // the SAME idiom ctx.features/ctx.linkDemand already use just above (a
  // plain object assigned fresh every reset(), no hook-array indirection).
  // Self-compiling lowers WeakMap to a strong Map (no native GC), so a
  // module-global map here would let entries from a PRIOR compile() survive
  // into the next one; owning the maps on ctx and rebuilding them in reset()
  // closes that leak without each module keeping private reset plumbing.
  // Consumers (the optimizer's lowering-link reads)
  // read ctx.plans.* — no import-time WeakMap binding to go stale.
  ctx.plans = {
    programIndex: null,           // frozen source/graph facts plus the variant-ID registrar, closed before emit
    functions: new WeakMap(),     // prepared function record → opaque FunctionPlan handle
    functionData: new WeakMap(),  // handle → linearly-owned ordinary-function facts
    functionWorking: new WeakMap(), // handle → linearly-owned closure/start ActiveFunction frame
    bigint: false,                // whether the program may hold a BigInt (program-facts/bigints.js)
    ownBigint: false,             // whether it makes one itself
    typedStorage: new WeakMap(), // function/start/closure identity → opaque TypedStoragePlan handle
    typedStorageData: new WeakMap(), // handle → frozen typed receiver/result facts (typed-storage-plan.js only)
    typedStorageProgram: { initialized: false, calls: new Map(), info: new Map(), summary: null, hasTypedFields: false },
    start: null,                  // synthetic __start identity, planned before body emission
    loweringLinks: new WeakMap(), // src/ir/control.js, keyed on the WAT loop-block node: { plan, lowering }
    inPlace: new WeakSet(),       // the arrows a walk of a callback run in place calls: in place as well (compile/in-place.js)
    keptKernels: new Set(),       // the loops a full caller took no splice of (plan/inline.js): functions of their own through the generic optimizer too
    paramGrowth: new WeakMap(),   // a function record → per parameter, whether the function may grow the array it holds (emit/call.js paramGrows)
  }

  // Fact-store slices (see createFactStore's own doc above) are built here,
  // as part of the SAME construction as every other ctx subtree — not as a
  // second module-scope singleton swapped independently. getFactStore()
  // below reads `ctx.facts`, so every call site of it stays subtree-owned.
  ctx.facts = createFactStore()
  ctx.summary = null  // the program summary (src/summary), built at compile() entry

  // Single reset choreography (see RESET_HOOKS' doc above): every subsystem that
  // keeps module-scope working state outside ctx for perf clears it HERE, driven
  // by the one seam every entry point already calls.
  for (const hook of RESET_HOOKS) hook()
}

// Hot per-node pass flags flattened to ONE i32 bitmask (ctx.transform.optFlags,
// set beside `optimize` at compile setup). Emit-path sites test a fixed-schema
// integer slot instead of a property read on the ~84-key resolved cfg — on the
// self-compile kernel the cfg is a spread-built dictionary, so each per-node
// `cfg?.flag` read was a HASH probe; the same read is slot-cheap on V8, and
// that asymmetry alone moved the warm self-compile ratio. Lives here (not
// optimize/index.js) so ir.js/module consumers stay cycle-free.
// Hot per-node pass flags come from THE registry (src/passes.js — zero imports,
// so this direction is cycle-free too): one list generates both the bitmask
// constants and the cfg→mask mapping, and the registry-membership assert in
// optimize/index.js covers the same source of truth.
export const OPTF = Object.freeze(Object.fromEntries(HOT_PASSES.map((n, i) => [n, 1 << i])))
export const optFlagsOf = (cfg) => {
  if (!cfg) return 0
  let m = 0
  for (const n of HOT_PASSES) if (cfg[n]) m |= OPTF[n]
  return m
}


/** Features settle before emission; link demand settles before assembly. */
export function setFeature(key, value) {
  if (DBG_INVARIANTS) assertFeatureWrite(key)
  ctx.features[key] = value
}

export function setLinkDemand(key) {
  if (DBG_INVARIANTS) assertLinkDemandWrite(key)
  ctx.linkDemand[key] = true
}

/** Enable compile-time advisories. Pass `opts.warnings` (mirrors `opts.profile`). */
export function initWarnings(sink) {
  if (sink == null) {
    ctx.warnings = null
    return
  }
  sink.entries ||= []
  ctx.warnings = { sink, seen: new Set(), pending: [], deopts: new Set(), placed: new WeakSet() }
}

/** Deliver the advisories recorded since the sink was wired to its callback,
 *  after the compilation that recorded them: a callback that compiles would
 *  otherwise reset the compilation still running. */
export function flushWarnings() {
  const w = ctx.warnings
  if (!w?.pending.length) return
  const entries = w.pending
  w.pending = []
  if (typeof w.sink.onWarning === 'function') for (const entry of entries) w.sink.onWarning(entry)
}

/** Forgets the advisories not yet delivered: those of a compilation given up for another (src/compiler.js reopens). */
export function dropWarnings() {
  const w = ctx.warnings
  if (!w) return
  w.sink.entries.length -= w.pending.length
  w.pending = []
}

/** Whether an advisory's function name (`$name`, or `name#N` for a loop in it)
 *  is a kind variant of an export. */
const variantOf = (fn) => !!ctx.funcs.map?.get(advised(fn))?.boundaryOrigin
/** The function an advisory's name is of. */
const advised = (fn) => {
  const name = fn[0] === '$' ? fn.slice(1) : fn, hash = name.lastIndexOf('#')
  return hash > 0 && /^[0-9]+$/.test(name.slice(hash + 1)) ? name.slice(0, hash) : name
}

/** Record one advisory; `loc` is a source byte offset used only to derive
 *  line/column — it is never persisted on the entry. No-op unless
 *  `initWarnings` wired a sink. The entry speaks the program's names (the
 *  message's, and `fn` where the function has one); an advisory in a function
 *  with no position of its own stands at the function's. One in a function the
 *  compiler brought is of code no program can change. */
export function warn(code, message, meta = {}, loc = null) {
  if (!ctx.warnings) return
  // A kind variant of an export (narrow/param-abi.js) is its origin's body
  // again: the origin's advisories speak for it.
  if (meta.fn != null && variantOf(String(meta.fn))) return
  // The compiler's own modules (`jz:buffer`) are not the program's to change.
  if (meta.fn != null) { const name = advised(String(meta.fn)); if ((ctx.funcs.map?.get(name) ?? ctx.funcs.map?.get(origin(name)))?.sig?.std) return }
  // One advisory per site and text: the source offset when the node kept one
  // (the copies inlining, a typed clone or a devirtualized helper make of it are
  // one), else the function and the message (a prepared node's rewrite drops `loc`).
  const fn = meta.fn != null ? String(meta.fn) : null, name = fn != null ? userName(fn) : null
  const site = loc ?? (fn != null ? firstLoc(bodyOf(fn)) : null), text = userText(message)
  if (site === null && fn != null && brought(fn)) return
  const key = site != null ? `${code}:${site}:${text}` : `${code}:${name ?? fn ?? ''}:${meta.line ?? ''}:${text}`
  if (ctx.warnings.seen.has(key)) return
  ctx.warnings.seen.add(key)
  if (loc != null && code.startsWith('deopt-')) ctx.warnings.deopts.add(loc)
  const entry = { code, message: text, ...meta }
  if (name) entry.fn = name
  const at = locate(site)
  if (at) { entry.line = at.line; entry.column = at.col; if (at.file) entry.file = at.file }
  ctx.warnings.sink.entries.push(entry)
  ctx.warnings.pending.push(entry)
}

/** Every call of a helper that asks what a value is, every test and every loop stands at the position of
 *  the innermost written node it was emitted for (`sourceLoc`, which the tape and a pass that keeps the
 *  node keep): what an advisory over the finished module names it by. `ir` is what the node at `loc`
 *  emitted; a part an inner written node emitted was walked with it. Asked only where a sink is wired.
 *  A loop no written node stands for (`machine`: an async function's or a generator's steps, jzify/generators.js) says so, NOWHERE. */
export const NOWHERE = -1
export const placeCalls = (ir, loc, machine = false) => {
  if (!Array.isArray(ir) || ctx.warnings.placed.has(ir)) return
  if (ir.sourceLoc == null && (ir[0] === 'if' || ir[0] === 'loop' || ir[0] === 'call' && typeof ir[1] === 'string' && DYNAMIC_HELPER.test(ir[1]))) ir.sourceLoc = machine && ir[0] === 'loop' ? NOWHERE : loc
  for (let i = 0; i < ir.length; i++) placeCalls(ir[i], loc, machine)   // (a statement may be a list of them)
}

/** The body of a function an advisory names (`f`, `$f`, a loop's `f#2`, a clone's `f$spec`, a closure). */
const bodyOf = (fn) => {
  let name = fn[0] === '$' ? fn.slice(1) : fn
  const hash = name.lastIndexOf('#')
  if (hash > 0) name = name.slice(0, hash)
  return (ctx.funcs.map?.get(name) ?? ctx.funcs.map?.get(origin(name)) ?? ctx.closure.bodies?.find(cb => cb.name === name))?.body
}
/** Whether a function is none of the program's: a body the compiler brought (its own modules,
 *  a dispatcher) has no source position anywhere in it. */
export const brought = (fn) => { const body = bodyOf(fn); return body != null && firstLoc(body) === null && !!ctx.error.src }
/** A position in a tree: its root's, else its first written part's (a lowered method's body
 *  is a node the compiler wrote). */
export const firstLoc = (n) => {
  if (!Array.isArray(n)) return null
  if (n.loc != null) return n.loc
  for (let i = 1; i < n.length; i++) { const at = firstLoc(n[i]); if (at != null) return at }
  return null
}

/** Advise that an emit site fell back to generic runtime dispatch (the slow,
 *  un-inferred path). Called from the actual emission point so it fires only when
 *  inference/optimization truly couldn't fold it — never a false positive on a
 *  case that vectorized/unrolled/slot-folded. The site is the node being
 *  emitted (`here()`), giving line/column. */
export function warnDeopt(code, message, meta = {}) {
  if (!ctx.warnings) return
  // the active frame names the function by its signature record
  const cur = ctx.func.current
  // (a function every site of an operation calls says it at each of them: compile/emit/apart.js, compile/plan/keyed-members.js)
  if (cur?.apart) { cur.apart.said.push([code, message, meta]); return }
  if (cur?.sites) { for (const [fn, loc, recv] of cur.sites.at) warn(code, message.replaceAll(cur.sites.recv, recv ?? '<expr>'), { fn, ...meta }, loc); return }
  const fn = typeof cur === 'string' ? cur : cur?.name ?? ctx.funcs.list.find(f => f.sig === cur)?.name ?? ctx.closure.emitting
  warn(code, message, { fn, ...meta }, here())
}

// Source positions. A node's `loc` indexes the text of every source of the
// compile laid end to end: the program's from 0, then each bundled module's
// past the one before (addSource). The compiler's own `jz:` modules and the
// code it synthesizes carry none. The parser names the place of its own faults;
// the walks that can fault (jzify, prepare, emit) make a located node's
// position current while they are inside it and restore the enclosing one
// after: a fault at a synthesized node names the nearest written one around
// it, and between walks the active function's body stands in.

/** Register a bundled module's source: the base its positions start from;
 *  null when there is no program source to place it after. */
export function addSource(file, src) {
  if (!ctx.error.src) return null
  const parts = ctx.error.parts ??= []
  const base = (parts.length ? parts[parts.length - 1].end : ctx.error.src.length) + 1
  parts.push({ file, base, end: base + src.length, src })
  return base
}

/** The position a fault reports: the node the walk stands in, else the active function's body. */
export const here = () => ctx.error.loc ?? ctx.func.body?.loc ?? null

/** The source a position falls in: the program's, or a bundled module's; null
 *  without a source or past every one. */
export function locate(loc) {
  const e = ctx.error
  if (loc == null || !e.src) return null
  const part = e.parts?.find(p => loc >= p.base && loc <= p.end)
  // the program's text starts past a prelude the compiler wrote: a position in it names no source
  if (!part && (loc < e.lead || loc > e.src.length)) return null
  const src = part ? part.src : e.lead ? e.src.slice(e.lead) : e.src, at = part ? loc - part.base : loc - e.lead
  const before = src.slice(0, at)
  const line = before.split('\n').length
  const col = at - before.lastIndexOf('\n')
  return { file: part?.file ?? null, line, col, text: src.split('\n')[line - 1] }
}

/** Strict mode governs the program's own code, not the compiler's runtime
 *  (`jz:` modules, their signatures marked in prepare): a kind the summary
 *  sharpens may route a runtime function through a path strict mode rejects. */
export const strictCode = () => ctx.transform.strict && !ctx.func.current?.std
/** A phase run through the kernel's phase checkpoint where one is installed (scripts/self.js
 *  checkpointPhase): its result alone is kept where the phase wrote into nothing older than
 *  itself. Natively the phase runs as it is. */
export const checkpointed = (fn) => ctx.transform.phaseCheckpoint ? ctx.transform.phaseCheckpoint(fn) : fn()
/** `each` over every item of `list`, in order, where an item's work leaves nothing of its
 *  own but what it stores into the program (the plan's steps, the module optimizer's passes
 *  over each function). Hosted (ctx.transform.phaseEach), what the items made and nothing
 *  reaches goes between two of them as memory runs short; natively a plain loop. */
export const eachChecked = (list, each) => {
  if (ctx.transform.phaseEach) return ctx.transform.phaseEach(list, each)
  for (let i = 0; i < list.length; i++) each(list[i])
}

// A minted name reads as written: a local's (`rf64` + T + `f61_9`,
// prepare/ident-purity.js), a class's private name (`#x` + CLASS_T, private-names.js; its `#`
// in a function's name, function.js keyName), a bundled module's binding (`m0_util$clamp`,
// prepare/handlers.js prepareModule).
const shown = (msg) => {
  const parts = msg.split(T)
  for (let i = 1; i < parts.length; i++) parts[i] = /^f[0-9]+_[0-9]+/.test(parts[i]) ? parts[i].replace(/^f[0-9]+_[0-9]+/, '') : parts[i].startsWith('23') ? '#' + parts[i].slice(2) : T + parts[i]
  msg = parts.join('')
  const marks = msg.split(CLASS_T)
  for (let i = 1; i < marks.length; i++) marks[i] = /#[^\s#.'"`]+$/.test(marks[i - 1]) ? marks[i].replace(/^[0-9]+/, '') : CLASS_T + marks[i]
  msg = marks.join('')
  if (ctx.module.prefixes) for (const p of ctx.module.prefixes) msg = msg.split(p + '$').join('')
  return msg
}

/** The text of a name or a member chain of names (`o`, `this.m`, `a.b?.c`) as an
 *  advisory spells it; null for any other expression. */
export const exprText = (n) => {
  if (typeof n === 'string') return n
  if (!Array.isArray(n) || n[0] !== '.' || typeof n[2] !== 'string') return null
  const base = exprText(n[1])
  return base == null ? null : base + n[0] + n[2]
}

/** A temporary the compiler minted to copy a name or member chain of the program
 *  (an object pattern's source, a receiver held across its guard): prose reads it as that. */
export const holds = (temp, value) => {
  const text = ctx.warnings ? exprText(value) : null
  if (text != null && text !== temp) (ctx.names.held ??= new Map()).set(temp, text)
}

// A name in prose as the program spells it. One the compiler minted, led by a
// private-use character (src/ast.js T, jzify/names.js), reads as the name it
// copies (`holds`), a class's receiver as `this`, any other as `<expr>`; a suffix
// minted onto a source name goes, a class's member (`P` + CLASS_T + `get`) reads
// `P.get`; a function the module names `$f` reads as the program names it.
const minted = (c) => c >= 0xE000 && c <= 0xF8FF
const wordChar = (c) => c >= 48 && c <= 57 || c >= 65 && c <= 90 || c >= 97 && c <= 122 || c === 95 || c === 36 || c >= 0x80 && !minted(c)
export const userText = (msg, depth = 0) => {
  msg = shown(msg)
  let out = ''
  for (let i = 0; i < msg.length; i++) {
    const c = msg.charCodeAt(i)
    const inWord = i > 0 && wordChar(msg.charCodeAt(i - 1))
    if (c === 36 && !inWord) {
      let j = i + 1
      while (j < msg.length && (wordChar(msg.charCodeAt(j)) || minted(msg.charCodeAt(j)))) j++
      const fn = msg.slice(i + 1, j)
      if (ctx.funcs.map?.has(fn) || ctx.funcs.map?.has(origin(fn))) { out += userName(fn) ?? '<expr>'; i = j - 1; continue }
    }
    if (!minted(c)) { out += msg[i]; continue }
    if (inWord && c === 0xE003) { out += '.'; continue }
    let j = i + 1
    if (inWord) { while (j < msg.length && wordChar(msg.charCodeAt(j))) j++; i = j - 1; continue }
    // a minted name, whole (an inlined copy's `inl6_` + the name it renames)
    while (j < msg.length && (wordChar(msg.charCodeAt(j)) || minted(msg.charCodeAt(j)))) j++
    const held = depth < 8 ? ctx.names.held?.get(msg.slice(i, j)) : null
    out += held != null ? userText(held, depth + 1) : c === 0xE003 && /^(self|obj)[0-9]+$/.test(msg.slice(i + 1, j)) ? 'this' : '<expr>'
    i = j - 1
  }
  return out
}

// The function another is made of: a typed clone's (narrow/specialize.js `f$spec`), an export
// entry's (`f$exp`), a part's the tail moved out of one (optimize/split-funcs.js `f$s1`, `f$s0$s2`)
const origin = (fn) => {
  const i = fn.lastIndexOf('$'), tail = fn.slice(i + 1)
  if (i <= 0) return fn
  if (tail === 'spec' || tail === 'exp') return fn.slice(0, i)
  return /^s[0-9]+$/.test(tail) && !ctx.funcs.map?.has(fn) ? origin(fn.slice(0, i)) : fn
}

/** A function's name as the program spells it (`P.get`, a module's `h`, a class's
 *  static `C.m`, `f` of `$f`, of a loop's `f#2` or of a clone's `f$spec`); null for
 *  a function the compiler wrote. */
export const userName = (fn) => {
  let n = origin(advised(fn))
  // a property lifted to a function of its own (`f.prop = …`, a class's static method): `f.prop`
  for (let k = n.indexOf('$'); k > 0; k = n.indexOf('$', k + 1))
    if (ctx.funcs.names?.has(n.slice(0, k)) && !ctx.module.prefixes?.has(n.slice(0, k))) { n = n.slice(0, k) + '.' + n.slice(k + 1); break }
  n = userText(n)
  return n && !n.includes('<expr>') && !n.includes(' ') ? n : null
}

/** A position as the lines a message ends with: source, line and column, the
 *  line, a caret under the column (a tab above stays a tab below). */
export function where(loc) {
  const at = locate(loc)
  if (!at) return ''
  // a line of generated code can be the whole program: the stretch around the column
  let text = at.text, col = at.col
  if (text.length > WIDE_LINE) {
    const from = Math.max(0, col - 1 - AROUND), to = Math.min(text.length, col - 1 + AROUND)
    text = (from > 0 ? '...' : '') + text.slice(from, to) + (to < at.text.length ? '...' : '')
    col = col - from + (from > 0 ? 3 : 0)
  }
  return `\n  at ${at.file ? at.file + ':' : 'line '}${at.line}:${at.col}\n  ${text}\n  ${text.slice(0, col - 1).replace(/[^\t]/g, ' ')}^`
}
const WIDE_LINE = 160, AROUND = 80

/** What a message `err` composed says, and where its lines (`where`) put it: `{ said, at: { file, line, column } }`. */
export const refusalOf = (message) => {
  const from = message.indexOf('\n  at ')
  if (from < 0) return { said: message, at: {} }
  const rest = message.slice(from + 6), end = rest.indexOf('\n'), place = end < 0 ? rest : rest.slice(0, end)
  const col = place.lastIndexOf(':'), upTo = place.slice(0, col), row = Math.max(upTo.lastIndexOf(':'), upTo.lastIndexOf(' '))
  const at = { line: Number(upTo.slice(row + 1)), column: Number(place.slice(col + 1)) }
  if (upTo[row] === ':') at.file = upTo.slice(0, row)
  return { said: message.slice(0, from), at }
}

/** Throw with source location context: the source line, and the function it
 *  stands in as the program names it. `syntax`: an early error of the language,
 *  a SyntaxError as JS throws it. */
export function err(msg, cause, syntax = false) {
  let detail = shown(msg) + where(here())
  const fn = ctx.func.current?.name ? userName(ctx.func.current.name) : null
  if (fn) detail += `\n  in function: ${fn}`

  // Preserve the triggering error (if any) as the cause: when an internal jz bug
  // is wrapped, the original stack — pointing at the actual codegen site — survives
  // in the chain (`Error: …  [cause]: …`) instead of being replaced by this frame.
  const e = syntax ? new SyntaxError(detail) : cause !== undefined ? new Error(detail, { cause }) : new Error(detail)
  const stackLines = e.stack?.split('\n') ?? []
  const firstFrame = stackLines.findIndex(line => line.trimStart().startsWith('at '))
  const frames = firstFrame >= 0 ? stackLines.slice(firstFrame) : stackLines.slice(1)
  e.stack = `${e.name}: ${detail}\n${frames.join('\n')}`
  ctx.error.refusal = e
  throw e
}

/** The node a fault stood at: a jz bug's report names it (compiler.js compileInProcess). */
export const errorNode = () => ctx.error.node == null ? null : shown(formatErrorNode(ctx.error.node))

// Recursive walk, NOT a stringify replacer — the kernel drops replacers, so
// in-kernel error nodes would print with bigints/cycles unhandled. Cold path.
function formatErrorNode(node) {
  const seen = new Set()
  const fmt = (v) => {
    if (typeof v === 'bigint') return `"${v}n"`
    if (typeof v === 'string') return JSON.stringify(v)
    if (Array.isArray(v)) {
      if (seen.has(v)) return '"[Circular]"'
      seen.add(v)
      let s = '['
      for (let i = 0; i < v.length; i++) s += (i ? ',' : '') + fmt(v[i])
      return s + ']'
    }
    return v === undefined ? 'null' : String(v)
  }
  const json = fmt(node)
  return json.length > 2000 ? `${json.slice(0, 2000)}...` : json
}
