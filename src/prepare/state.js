/**
 * Module-level prepare state: the stacks and the facts that together form the
 * prepare-pass working set (one for a program, opened by `openPrepState` and dropped by a ctx.js
 * reset-hook, so a throw inside a prior prepare() can never leak into the next compile),
 * plus a handful of zero-dependency lookup tables and helpers (GLOBALS, NS_CTORS,
 * builtinMemberKey, freshPrepareId) hoisted here from their thematic homes — left in
 * place, they'd each create a spurious module cycle with a consumer that isn't part of
 * the real handlers.js SCC.
 *
 * @module prepare/state
 */

import { ctx, modOf, registerResetHook } from '../ctx.js'
import { TIMER_NAMES, HOST_GLOBALS, CTORS } from '../autoload.js'
import { STD_GLOBALS } from '../std/index.js'
import { ERR_CLASS_NAMES } from '../../err-codes.js'
import { TYPED_ELEM_NAMES } from '../../layout.js'
import { reservedWord } from '../grammar.js'
import { freshEmitId } from '../compile/active-function.js'
import { steadyNames } from './steady.js'



// SIMD intrinsic namespaces — pure namespaces backed by the `simd` module.
export const SIMD_NS = new Set(['f32x4', 'i32x4', 'f64x2', 'v128'])
// prep()'s ctx.features.error scan below — O(1) membership over the 7 built-in
// error classes (.work/archive/todo.md §deletion-sweep §2).
export const ERR_CLASS_SET = new Set(ERR_CLASS_NAMES)

// `instanceof` RHS allowlist (.work/archive/todo.md §deletion-sweep §4). jz has no prototype chain, so
// RHS support is closed: Array/Map/Set fold or tag-compare (PTR.ARRAY/MAP/SET); the 8
// TYPED_ELEM_NAMES ctors + ArrayBuffer tag/aux-compare (PTR.TYPED+aux / PTR.BUFFER); the
// 7 Error classes tag+sid-compare (module/schema.js's ctx.schema.errorSid — one
// distinct sid per class). Float16Array and Uint8ClampedArray carry a flag bit of
// their own beside the element code they share with Uint16Array and Uint8Array, so
// the aux-compare tells each apart. Deliberately NARROWER than
// layout.js's full TYPED_CTORS (14 names): excluded here —
//   - BigInt64Array / BigUint64Array: layout.js's encodeTypedElemAux collapses BOTH to
//     the identical aux (base code 7 | TYPED_ELEM_BIGINT_FLAG) — no bit distinguishes
//     them once the static ctor is unknown, so a runtime aux-compare can't tell them
//     apart. Same "tag-indistinguishable → reject" call this file already makes for
//     WeakMap/WeakSet below, extended here to a collision the design doc's own RHS
//     table didn't flag.
export const TYPED_INSTANCEOF = [...TYPED_ELEM_NAMES, 'Float16Array', 'Uint8ClampedArray']
export const INSTANCEOF_ALLOW = new Set(['Array', 'Map', 'Set', 'ArrayBuffer', 'DataView', 'RegExp', 'Date', ...TYPED_INSTANCEOF, ...ERR_CLASS_NAMES])

// Module-level prepare state: the stacks and the facts that together form
// the prepare-pass working set. Lifecycle: `openPrepState()` opens it once a program,
// and a ctx.js reset-hook clears it at every reset()/beginSession(), so a throw inside a PRIOR prepare()
// can never leak into the next compile either. Kept at module scope (rather than
// ctx.prepare.*) because 78 read sites would mean a single indirection on every
// scope query; the consolidated reset documents the set.
// What is reassigned from OUTSIDE this module (handlers.js's '=>' key does depth++/depth--,
// its prepareText and prepareModule set a module's facts) stands in one exported mutable object:
// ES modules forbid assigning through an imported `let` binding. The lets below are only ever
// mutated in place via .push/.add/indexed writes there, safe as plain `export let`.
// reassignedTopLevel: Per-module set of top-level names WRITTEN beyond their declaration (bare-name
// assign/compound/++ anywhere in the module, locals-shadowed writes excluded).
// Gates defFunc: a depth-0 `let g = (…) => …` lifts into a fixed NAMED FUNCTION,
// sound only while the binding is immutable — JS lets a `let`/`var` function
// binding be reassigned (even from inside a function), and lifting such a
// binding froze callers onto the first value (reads resolved to the minted
// function; the write targeted a binding that no longer existed — "'g' is not
// in scope" / silently-stale first arrow). Mirror of fn-namespace's multiProp
// demotion: a reassigned name stays an ordinary closure-valued global
// (writable, indirect-callable); devirtGlobalCalls re-devirts the init-order-
// resolvable cases afterward. Stacked per module (recursive imports swap it).
export const prepState = {
  depth: undefined,               // arrow nesting depth (0=top-level, >0=inside function)
  ownerUniq: undefined,
  reassignedTopLevel: undefined,  // see rationale above
  functions: undefined,           // the names the module's level binds to a function for good (ident-purity.js)
  constants: undefined,           // the names the module's level declares by `const` (scope.js blockDeclNames)
  binding: undefined,             // the constants a pattern being lowered binds, by the assignments it lowers to
  localConsts: undefined,         // the constants declared in the scopes opened so far, as the program calls them (a
                                  // name so spelled is one binding's: mintLocal, module-code.js blockNames)
  steadyIn: undefined,            // module AST → the names whose lists and tables nothing changes (steady.js), or null
  steady: undefined,              // those of the module being prepared, or null
  typedCtorSites: undefined,      // one-argument typed-array constructions (`new Uint8Array(x)`), which a
                                  // program that resizes buffers views from offset 0 (prepare/entry.js)
  moduleDecls: undefined,         // module AST → every name a declaration of it binds (handlers.js moduleDeclares)
  moduleNames: undefined,         // module AST → the names it declares at its own level (scope.js moduleBinds)
}
export let scopes         // block scope stack: [{names: Set, renames: Map}]
// Per-arrow set of names already declared anywhere in the function body. Used
// to force a rename when the same identifier is declared in two sibling blocks
// (else-if arms, separate { ... } chunks): without renaming, both decls lower
// to the same WASM local, but downstream optimizations (directClosures) gate
// on per-decl `isReassigned`, not per-WASM-local — they'd read a stale binding.
export let funcLocalNames
// Per-arrow set of local names bound to a function literal (`let g = () => …`).
// Lets the `.`-handler tell a function receiver — where `.caller`/`.callee` are
// prohibited introspection — from a data object that merely has such a field.
export let funcValueNames
// Per-arrow `{ params, body, names }`: the arrow's source and, once asked for,
// every name written under it. A binding nothing writes may be a compile-time alias;
// a written one needs storage.
export let arrowWrites
// Names bound directly to jz's own Promise-runtime helper CALLS (jzify/
// async.js's ASYNC_RUNTIME + jzify/transform.js's Promise canonicalization —
// `new Promise(fn)` → __p_exec(fn), `Promise.withResolvers()` →
// __p_withResolvers()): the ONE static proof the `.`-handler's isFuncValueRecv
// check (below) needs to recognize `.then`/`.resolve`/`.reject` read off THESE
// SPECIFIC receivers as function-valued too, alongside the existing bound-name
// case. FLAT (not a per-scope stack like funcValueNames): safe because it's
// keyed by the SAME post-rename-unique spelling every OTHER name-based fact in
// this file already relies on (mintLocal never reuses a spelling across
// live scopes; a module-level name is unique by construction). Populated once,
// at decl-processing time, right where funcValueNames gets its own entries.
export let promiseRecvNames  // `.then`/`.catch`/`.finally` are function-valued
export let withResolversRecvNames  // `.resolve`/`.reject` are function-valued
export let assignSid      // name → agreed source schema across declarations and assignments
export let declInitUnknown  // Set<name> — bindings whose value source the `=`-assignment consensus
                     // never sees (explicit non-literal decl initializer, params, catch,
                     // destructure targets). BindingId totality makes this a plain
                     // per-binding fact — the old owner-scoped reachability + bar census
                     // (bindSites/assignBindOwners) existed only because bare names could
                     // collide across functions, which is now unrepresentable.
export let ownerStack     // arrow-nesting ids: [0] = module scope; '=>' pushes a fresh id. A
                   // binding's owner is the arrow that declares it; an assignment can reach
                   // any binding whose owner id is on the assignment's stack (shadows are
                   // renamed by prep, so reachable-same-name ⇒ same binding).
export let renameSerial   // per-arrow mint counters for BindingId names (parallel to ownerStack)

// What one module's text is prepared in: the scopes open, what is known of the names in them, the numbers its locals are
// minted by.
const openStacks = (serial) => {
  scopes = []
  funcLocalNames = [new Set()]
  funcValueNames = [new Set()]
  arrowWrites = []
  ownerStack = [0]
  renameSerial = [serial]
  prepState.depth = 0
  prepState.binding = null
  prepState.localConsts = new Set()
  prepState.steady = null
}
const resetPrepState = () => {
  openStacks(0)
  promiseRecvNames = new Set()
  withResolversRecvNames = new Set()
  prepState.reassignedTopLevel = new Set()
  prepState.functions = new Set()
  prepState.constants = null
  prepState.steadyIn = null
  assignSid = new Map()
  declInitUnknown = new Set()
  prepState.ownerUniq = 0
  prepState.typedCtorSites = []
  prepState.moduleDecls = new Map()
  prepState.moduleNames = new Map()
}
let opened = false
registerResetHook(() => { resetPrepState(); opened = false })
/** Opens the working set of a program, by the first of its modules to be prepared: those it imports go ahead of it
 *  (prepareImports). A local's name is spelled by the number of its function (mintLocal) and stands for that function's
 *  alone wherever a fact is kept by name (ctx.schema.vars), so the numbers go on from one module to the next.
 *  (The hook alone does not do: the compiler compiled by itself failed on its first program without the call here.) */
export const openPrepState = () => { if (!opened) { resetPrepState(); opened = true } }
/** Opens it with what the program's modules, as parsed, its own first, say of their lists and tables together. */
export const openProgram = (asts) => {
  openPrepState()
  prepState.steadyIn = steadyNames(asts)
  prepState.steady = prepState.steadyIn.get(asts[0])
}

/** Opens what the text of a module met in the middle of another's is prepared in, and answers what puts the other back. An
 *  import stands anywhere, and jz's own modules come in where a construct they serve does, inside a function: neither text
 *  reads the other's scopes. (A name minted at a module's level is numbered through the program.) */
export const openText = () => {
  const outer = [scopes, funcLocalNames, funcValueNames, arrowWrites, ownerStack], serials = renameSerial
  const { depth, binding, reassignedTopLevel, functions, constants, localConsts, steady } = prepState
  openStacks(serials[0])
  return () => {
    serials[0] = renameSerial[0]
    renameSerial = serials
    scopes = outer[0]
    funcLocalNames = outer[1]
    funcValueNames = outer[2]
    arrowWrites = outer[3]
    ownerStack = outer[4]
    prepState.depth = depth
    prepState.binding = binding
    prepState.reassignedTopLevel = reassignedTopLevel
    prepState.functions = functions
    prepState.constants = constants
    prepState.localConsts = localConsts
    prepState.steady = steady
  }
}

export const freshPrepareId = () => freshEmitId(ctx)

// Named constants → literal values. Null and undefined keep their JS values.
// Prototype-less (Object.create(null)): a plain `{}` inherits Object.prototype in V8, so
// `'valueOf' in CONSTANTS` / `CONSTANTS['toString']` would hit an inherited method and
// mis-resolve a user identifier named like an Object method (jz.js-only — kernel objects
// are already prototype-less). Same reason on F64_CONSTANTS / GLOBALS / REJECT_IDENTS.
export const CONSTANTS = Object.assign(Object.create(null), { 'true': true, 'false': false, 'null': null, 'undefined': undefined })
// NaN/Infinity stay as special f64 values in emit()
export const F64_CONSTANTS = Object.assign(Object.create(null), { 'NaN': NaN, 'Infinity': Infinity })

// Identifier prohibitions: op-policy.js REJECT_IDENTS (prep string nodes).

// Predefined globals: the root scope (`ctx.scope.root`, set at ctx.reset()), each name
// seeded with the module that serves it. Dotted lookups (Math.sin) go through the '.'
// handler, which resolves via scopeKey → module 'math' → registers 'math.sin' emitter.
// Not actually "implicit imports" — these are ambient globals that exist in every jz/JS
// program (they do not live in any module). jzify auto-injecting imports would still
// need a list of these names to know what to emit, so the table lives here either way.
export const GLOBALS = Object.assign(Object.create(null), {
  Math: 'math',
  console: 'console',
  performance: 'performance',
  fs: 'fs',
  fetch: 'web',
  Number: 'Number',
  Array: 'Array',
  Object: 'Object',
  Map: 'Map',
  Symbol: 'Symbol',
  JSON: 'JSON',
  Date: 'Date',
  isNaN: 'number',
  isFinite: 'number',
  parseInt: 'number',
  parseFloat: 'number',
  encodeURIComponent: 'encodeURIComponent',
  decodeURIComponent: 'decodeURIComponent',
  encodeURI: 'encodeURI',
  decodeURI: 'decodeURI',
  atob: 'atob',
  btoa: 'btoa',
  crypto: 'crypto',
  navigator: 'navigator',
  Error: 'Error',
  // Error subclasses: distinct names in JS, but jz doesn't carry typed error
  // info — `throw` accepts any value and stringification goes through the
  // host. Treat them all as Error-shaped passthrough constructors so user
  // code that throws specific subclasses (`throw new SyntaxError(msg)`) compiles
  // identically. If we ever model `instanceof SyntaxError`, this is where to
  // distinguish them; until then the surfaced message is what matters.
  TypeError: 'Error',
  SyntaxError: 'Error',
  RangeError: 'Error',
  ReferenceError: 'Error',
  URIError: 'Error',
  EvalError: 'Error',
  BigInt: 'BigInt',
  TextEncoder: 'TextEncoder',
  TextDecoder: 'TextDecoder',
})
// Builtin-namespace constructors expose `prototype`/`length`/`name` as own
// properties; plain namespaces (Math, JSON, Reflect, Atomics) do not.
export const NS_CTORS = new Set(['Number', 'String', 'Boolean', 'BigInt', 'Object',
  'Array', 'Symbol', 'Error', 'Date', 'RegExp', 'Function', 'Map', 'Set',
  'Promise', 'ArrayBuffer', 'DataView', 'WeakMap', 'WeakSet'])
export const NS_OBJECTS = new Set(['math', 'JSON', 'Atomics', 'crypto', 'navigator', 'fs', 'console', 'performance'])

// The builtin functions jz calls in place. A function's GLOBALS entry names the
// module that implements it (`parseInt` → number), never its value.
export const BUILTIN_FNS = new Set(['isNaN', 'isFinite', 'parseInt', 'parseFloat', 'encodeURIComponent',
  'decodeURIComponent', 'encodeURI', 'decodeURI', 'atob', 'btoa', 'fetch', 'structuredClone', ...TIMER_NAMES])
// What `typeof` answers for a builtin global jz resolves at compile time and
// holds no value for: a namespace is an object, a constructor or function a
// function. A global jz lacks (Reflect, Intl) answers 'undefined', as feature
// detection expects; one it holds as a value (Float64Array, Event) answers at
// run time.
export const GLOBAL_TYPEOF = Object.create(null)
for (const n of [...Object.keys(GLOBALS), ...NS_CTORS, ...BUILTIN_FNS, 'SharedArrayBuffer', 'URLSearchParams', 'Iterator'])
  GLOBAL_TYPEOF[n] = 'function'
for (const n of ['Math', 'JSON', 'Atomics', 'console', 'crypto', 'navigator', 'performance', 'fs']) GLOBAL_TYPEOF[n] = 'object'
// The global object's properties ECMA-262 defines that jz does not provide: a
// program naming one still meets an unresolvable name (typeof 'undefined'), not
// the host's, whose operations would act on copies of the program's values.
const LANGUAGE_GLOBALS = new Set(['Reflect', 'Proxy', 'Intl', 'Temporal', 'FinalizationRegistry', 'AggregateError',
  'DisposableStack', 'AsyncDisposableStack', 'escape', 'unescape', 'Function', 'eval'])
// A name under the JS host that no binding of the program and no builtin of the
// target resolves: the host's global of that name (module/web.js `__host_global`),
// which a scope check (jzify's, prepare's) confirms no declaration takes.
// The compiler's own names (`__x`, a module's `prefix$name`) never are, nor a
// reserved word, which no IdentifierReference is.
export const hostGlobalName = (name) => typeof name === 'string' && !!ctx.transform.targetProfile?.envImports && !ctx.transform.strict &&
  (/^[A-Za-z_][\w]*$/.test(name) || /^\$[A-Za-z0-9]*$/.test(name)) && !name.startsWith('__') && !reservedWord(name) && !isGlobalName(name)

/** Whether the language, jz or its host gives a value of that name where no declaration takes it. */
export const isGlobalName = (name) => !!GLOBAL_TYPEOF[name] || name in CONSTANTS || name in F64_CONSTANTS ||
  !!STD_GLOBALS[name] || HOST_GLOBALS.has(name) || TIMER_NAMES.has(name) || LANGUAGE_GLOBALS.has(name) || CTORS.includes(name) || name === 'URL'

/** The builtin global a resolved bare name denotes, or null: the name itself,
 *  or the namespace whose module it names (`math` is Math). */
export const builtinGlobalOf = key => GLOBAL_TYPEOF[key] ? key
  : Object.keys(GLOBALS).find(n => GLOBALS[n] === key && GLOBAL_TYPEOF[n] === 'object') ?? null

/** The name a scope key holds: a module's key (ctx.js modKey) the builtin its module serves
 *  (`@math` → Math; null for a module no builtin names), any other key itself. */
export const heldName = key => { const mod = modOf(key); return mod == null ? key : builtinGlobalOf(mod) }

/** Why a builtin jz resolves at compile time is no value. */
export const builtinValueMessage = (name, namespace = GLOBAL_TYPEOF[name] === 'object') => namespace
  ? `'${name}' as a value is not supported: jz resolves a builtin namespace at compile time and holds no object for it; call or read its members in place`
  : `'${name}' as a value is not supported: jz resolves a builtin function or constructor where it is called and holds no function object for it; wrap the call in an arrow`

// --- Builtin-namespace member aliasing --------------------------------------
// `let/const name = NS.member` (`let sin = Math.sin`) and destructuring
// (`let { sin, PI } = Math`, incl. rename `{ pow: myPow }`) bind straight to
// the resolved emit key (`math.sin`) instead of materializing a real global —
// there's no first-class "Math.sin" runtime value, only the compiler's own
// dispatch table, so the alias makes every later reference to `name` behave
// exactly as if the source had written `Math.sin` there directly:
//   - `name(x)` — the bare-identifier branch in `prep()` (and `resolveCallee`)
//     already returns a dotted `scope.chain`/block-scope entry bare, so the
//     call lowers straight to `$math.sin`, no boxing, no arity ceiling (the
//     general shape behind the `const alias = fn` fast path above).
//   - a bare non-call reference falls through to the SAME first-class-value /
//     constant-fold path a literal `Math.sin` reference hits at emit time
//     (ordinary function lowering / arity-0 constant fold) — succeeds or fails
//     identically to the dotted form; never silently wrong.
// Exports and reassignment are rejected with a clear error (see `registerBuiltinAlias`
// and the reassignment guard in the main `prep()` dispatch) rather than
// silently targeting no storage.

/** `node` is the flat dotted emit key prep's own `.` handler would produce for
 *  `NS.member` (e.g. `'math.sin'`) — i.e. a real, already-resolved builtin
 *  reference, not an ordinary value/expression. */
export function builtinMemberKey(node) {
  return typeof node === 'string' && node.includes('.') && ctx.core.emit[node] != null ? node : null
}
