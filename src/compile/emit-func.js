import { DBG_INVARIANTS, assertCtxInvariants } from '../debug.js'
import { plannedTypedStorageInfo } from './typed-storage-plan.js'
import parseWat from 'watr/parse'
import { ctx, PTR, LAYOUT } from '../ctx.js'
import { isBlockBody, returnExprs } from '../ast.js'
import { hasAmbiguousBoolMerge } from '../kind.js'
import { VAL } from '../reps.js'
import { i64Hex, typedElemAux, TYPED_ELEM_VIEW_FLAG } from '../../layout.js'
import { STRIDE } from '../../module/typedarray/elem-tables.js'
import {
  typed, asF64, asI32, asPtrOffset, asParamType, nullableBoolBoxIR, ptrTypeEq, undefExpr,
  isUndef, isGlobal, boxedAddr, dollar, tcoTailRewrite, applyBigintRepresentationAction, numberCarrierIR, writeVar,
} from '../ir.js'
import { core, isNullable, K, tagOf } from '../summary/kind.js'
import { restoreActiveFunction, publishLoopRewinds } from './active-function.js'
import { installFunctionPlan } from './function-plan.js'
import { makeMapOverlay } from './map-overlay.js'
import { emit, emitBlockBody, emitIdentitySafe, emitVoid, toBool, bindingStore } from './emit.js'
import { dropUnreadFieldCaches } from './emit/field-caches.js'
import { emitCharDecompPrologue } from '../abi/string.js'
import { representationReturnAction } from './representation-plan.js'
import { recordParamClosureDefault, recordDirectReturnClosure } from './dyn-closure-tables.js'
import { enterFunc, emitPreboxedLocalInits, placePreboxedLocalInits } from './func-entry.js'
import { isBoundaryWrapped } from './boundary-wrap.js'
import { hoistUnionCursorUnbox } from './coercion-hoist.js'
import { isExported } from './func-exports.js'
import { planNumericShadows } from './num-shadow.js'
import { planFixedScratch } from './fixed-memory.js'

const isPresentArray = k => k != null && tagOf(core(k)) === K.ARRAY && !isNullable(k)

/** Module constants share one kind across function scopes. Select the array
 * candidates once, before emission, instead of caching every global name in
 * every function's summary view. Function-local shadowing is checked below. */
export function presentArrayGlobals() {
  const out = []
  const kinds = ctx.summary?.at('')
  if (kinds && ctx.scope.consts) for (const name of ctx.scope.consts)
    if (ctx.scope.globals.has(name) && isPresentArray(kinds.kindOfExpr(name))) out.push(name)
  return out
}

/**
 * Phase: emit one user function to WAT IR.
 *
 * Reads the published `FunctionPlan` and narrowed `func.sig`; applies scoped
 * schema param bindings during emission so they cannot leak between functions.
 */
export function emitFunc(func, functionPlan, programFacts, arrayGlobals) {
  // Raw WAT functions (e.g., _alloc, _clear from memory module)
  if (func.raw) return parseWat(func.raw, { loc: false })

  const { name, body, exported, sig } = func
  const multi = sig.results.length > 1
  const _reps = programFacts.programIndex.parameterAbiOf(func)

  const previousFrame = enterFunc(sig, body, { exported: isExported(func), loc: func.loc })
  const prevEmitting = ctx.closure.emitting
  ctx.closure.emitting = name   // the owner of closures minted in this body (wasm name section only)
  try {
  // Escape-boxing gate for return-position BOOL literals/expressions (emit.js
  // 'return'): a func with >= 2 syntactic return statements whose overall
  // valResult ISN'T proven uniformly BOOL may still have individual return
  // tails that ARE statically BOOL (a mixed BOOL|NUMBER — or BOOL|anything —
  // return join). Those callers see this func's result as "dynamic/unknown", and the
  // rest of the compiler already assumes an unknown f64 value carries a
  // boolean as its TRUE_NAN/FALSE_NAN atom (emitStrictEq's BOOL-vs-unknown
  // identity compare, '+'​'s numSide atom ladder, __to_num's atom arms) — so
  // the atom-typed return tail must box to honor that invariant.
  //
  // The >=2-return-statement guard is load-bearing, not cosmetic: a SINGLE
  // return statement whose valType narrowValResults couldn't prove early is
  // NOT evidence of mixing — it's just an early-unprovable UNIFORM result
  // (e.g. Set.has/Map.get's VAL.BOOL kind resolves only once ctx.schema.vars
  // is populated, later than narrowValResults' own pass). An earlier version
  // of this fix gated only on `valResult !== VAL.BOOL` and boxed these too —
  // it broke every single-return Set/Map/array-element boolean read in the
  // test suite: those funcs have no boundary-wrapper code path to UN-box
  // (isBoundaryWrapped's resultDynamic arm just reinterprets bits), so a lone
  // boxed return either surfaced as a decoded JS `true`/`false` where a raw
  // `1`/`0` was the established, separately-pinned contract (test/data.js
  // Set/Map alias tests, test/booleans.js's documented "bare boolean read
  // from a container" gap), or handed NaN straight to an un-wrapped caller.
  // Requiring a SECOND return statement restricts boxing to genuine syntactic
  // joins (≥2 `return` sites in one body) — exactly the boolconst repro's
  // shape — and leaves every real single-return function, provable or not,
  // untouched. ADDITIVE single-return admission (.work/archive/todo.md
  // §deletion-sweep): a single-expression arrow body whose lone return IS itself an
  // ambiguous BOOL-merge (`s => cond ? 1 : false`) is STRUCTURAL evidence of
  // genuine mixing, not "unproven" — categorically unlike the ≥2-return gate's
  // own concern (an early-unprovable UNIFORM result), so it's safe to admit
  // without reopening the reverted broad fix's timing hazard. This was
  // previously out of scope here (returnExprs on a non-block body is always
  // length 1) — see test/kernel-oracle.js's now-flipped s?1:false row.
  //
  // A proven-uniform-BOOL func (valResult === VAL.BOOL) also needs no
  // per-return boxing: its own escape sites (the boundary wrapper's
  // resultBool arm / the closure trampoline's boolResult arm) box the WHOLE
  // result once from valResult. carrierF64 itself is a no-op (byte-identical
  // to the prior asParamType/asF64) for any return whose OWN static valType
  // isn't BOOL, so a genuinely mixed func's NUMBER (or other) arms — and
  // every non-bool-mixed function, period — are untouched either way.
  ctx.func.valResult = func.valResult
  ctx.func.valResultMayBeUndefined = !!func.valResultMayBeUndefined
  // A class dispatcher returns into a tagged f64 slot for readers that cannot
  // type the access: its class arms box a BOOL result as its atom, like the
  // fallback arm's generic call already does.
  if (func.sig.dispatcher) ctx.func.boxedResult = true
  {
    const returns = isBlockBody(body) ? returnExprs(body) : [body]
    ctx.func.mixedAtomReturn = func.valResult !== VAL.BOOL &&
      (returns.length > 1 || (returns.length === 1 && hasAmbiguousBoolMerge(returns[0])))
  }
  // Only this path drains charDecomp prologues (collectParamInits below) —
  // the shape-1b global-receiver decomposition may mint only here.
  ctx.func.charDecompGlobals = true
  // FunctionPlan is an opaque identity; install returns one detached mutable
  // working copy and seeds the complete active record from it. Canonical plan
  // collections never leave function-plan.js.
  const installedPlan = installFunctionPlan(ctx, functionPlan)
  ctx.func.freshObjects = func.frame?.freshObjects ?? null
  planFixedScratch(func)
  const block = installedPlan.block
  // Derive WAT-node metadata before call-site seeding mutates the active rep
  // map. This preserves the published analysis snapshot's exact semantics.
  const plannedCseLoadBases = installedPlan.cseLoadBases?.size
    ? new Set([...installedPlan.cseLoadBases].map(n => `$${n}`)) : null
  const plannedDistinctParams = installedPlan.distinctParams?.size
    ? new Set([...installedPlan.distinctParams].map(n => `$${n}`)) : null
  let plannedStableHeaderNames = null
  if (installedPlan.localReps?.size) {
    const names = new Set()
    for (const [nm, r] of installedPlan.localReps)
      if (r && (r.val === VAL.TYPED || r.neverGrown === true)) names.add(`$${nm}`)
    if (names.size) plannedStableHeaderNames = names
  }
  // The array bindings that are present wherever the function reads them (a
  // local or parameter the summary never lets be missing, a module `const`):
  // their header words may be read ahead of a loop that writes no header
  // (optimize/licm.js), where a receiver that might be missing could not be.
  const presentArrays = new Set()
  const kinds = ctx.summary?.at(body)
  const presentArray = nm => isPresentArray(kinds?.kindOfExpr(nm))
  // The typed array bindings that are present likewise: one assigned more than
  // once stays a box, whose header is read through its low word.
  const presentTyped = new Set()
  const typedPresent = (nm) => { const k = kinds?.kindOfExpr(nm); return k != null && tagOf(core(k)) === K.TYPED && !isNullable(k) }
  if (kinds) {
    for (const p of sig.params) if (presentArray(p.name)) presentArrays.add(`$${p.name}`)
    if (installedPlan.localReps) for (const nm of installedPlan.localReps.keys()) if (presentArray(nm)) presentArrays.add(`$${nm}`)
    for (let i = 0; i < arrayGlobals.length; i++) {
      const nm = arrayGlobals[i]
      if (isGlobal(nm) && presentArray(nm)) presentArrays.add(`$${nm}`)
    }
    for (const p of sig.params) if (typedPresent(p.name)) presentTyped.add(`$${p.name}`)
    if (installedPlan.localReps) for (const nm of installedPlan.localReps.keys()) if (typedPresent(nm)) presentTyped.add(`$${nm}`)
  }
  // The interval each numeric parameter receives over the function's calls
  // (summary `paramRangesOf`): the flow ranges start from it, so a ToInt32 of
  // `floor(y) + gy` inside knows the sum finite (optimize/flow-range.js).
  const paramRanges = new Map()
  if (!isExported(func)) {
    const ranges = ctx.summary?.paramRangesOf?.(name)
    if (ranges) sig.params.forEach((p, i) => { const r = ranges[i]; if (r && p.type === 'f64' && !p.rest) paramRanges.set(`$${p.name}`, { lo: r[0], hi: r[1] }) })
  }
  // Global-table fallback for a plan published before global typed lengths
  // settled. The active record owns the resulting overlay.
  if (!ctx.func.typedLen && ctx.scope.globalTypedLen) ctx.func.typedLen = makeMapOverlay(ctx.scope.globalTypedLen)

  if (_reps) {
    for (const [k, r] of _reps) {
      if (k >= sig.params.length) continue
      const pname = sig.params[k].name
      // A missing argument carries the undefined atom; numeric uses must
      // produce numeric NaN rather than retaining that atom's payload bits.
      if (r.mayBeUndefined || r.missArg) (ctx.func.maybeNullish ??= new Set()).add(pname)
    }
  }

  planNumericShadows(body, sig.params)

  const fn = ['func', `$${name}`]
  // Stamp the emit-side CSE, alias, and stable-header facts captured from the
  // detached install snapshot above. Watr ignores these non-index expandos.
  if (plannedCseLoadBases) fn.cseLoadBases = plannedCseLoadBases
  if (plannedDistinctParams) fn.distinctParams = plannedDistinctParams
  // (a parameter that holds a typed array's pointer: the vectorizer's reading of its bases)
  fn.arrayParams = new Set(sig.params.filter(p => p.ptrKind === VAL.TYPED).map(p => dollar(p.name)))
  // (the entry write of a static parameter keeps its allocation: the vectorizer's distinctness)
  const fixedParams = ctx.memory.staticParams.get(ctx.func.current)
  if (fixedParams) fn.staticParams = new Set([...fixedParams.keys()].map(dollar))
  if (plannedStableHeaderNames) fn.stableHeaderNames = plannedStableHeaderNames
  if (presentArrays.size) fn.presentArrays = presentArrays
  if (presentTyped.size) fn.presentTyped = presentTyped
  // A fixed, present owned parameter has an addressable byte extent on every
  // call. LICM needs that extent separately from its no-alias proof: being
  // unchanged does not make an out-of-bounds load safe before a zero-trip loop.
  for (const p of sig.params) {
    if (p.type !== 'i32' || p.ptrKind !== VAL.TYPED || !presentTyped.has(`$${p.name}`)) continue
    const len = installedPlan.typedLen?.get(p.name), aux = typedElemAux(installedPlan.typedElem?.get(p.name))
    if (aux == null || aux & TYPED_ELEM_VIEW_FLAG || !Number.isInteger(len) || len <= 0) continue
    const bytes = len * STRIDE[aux & 7]
    if (bytes <= 0x100000000) (fn.fixedTypedBytes ??= new Map()).set(`$${p.name}`, bytes)
  }
  if (paramRanges.size) fn.paramRanges = paramRanges
  // Inline `(export ...)` attribute only for the syntactic inline-export
  // form (`export function foo`, snapshot in `func.exported` at defFunc
  // time). Re-exports (`function foo; export { foo }`) and aliases (`export
  // { foo as bar }`) flow through sec.customs below — emitting an inline
  // attribute under the internal symbol would collide with the customs
  // entry on the same name, or leak the internal symbol publicly.
  // Boundary-wrapped exports also defer the attribute to the synthesized
  // wrapper ($${name}$exp) that reboxes the narrowed result back to f64.
  if (exported && !isBoundaryWrapped(func)) fn.push(['export', `"${name}"`])
  fn.push(...sig.params.map(p => ['param', dollar(p.name), p.type]))
  fn.push(...sig.results.map(t => ['result', t]))

  // A default closure captures the parameter cell too. Allocate and seed all
  // parameter cells before defaults run; default writes update that same cell.
  const boxedParamInits = []
  const paramNames = new Set(sig.params.map(p => p.name))
  for (const p of sig.params) {
    if (ctx.func.boxed.has(p.name)) {
      const cell = ctx.func.boxed.get(p.name)
      ctx.func.locals.set(cell, 'i32')
      ;(ctx.func.preboxed ??= new Set()).add(p.name)
      const lget = typed(['local.get', `$${p.name}`], p.type)
      if (p.ptrKind != null) lget.ptrKind = p.ptrKind
      boxedParamInits.push(
        ['local.set', `$${cell}`, ['call', '$__alloc', ['i32.const', 8]]],
        ['f64.store', ['local.get', `$${cell}`], asF64(lget)])
    }
  }

  // Default params: ES spec says default applies only when arg is `undefined`
  // (or missing). `null`, `0`, `false`, etc. all skip the default.
  // Emitted here (registers any `charCodeAt` decomposition the default's
  // initializer triggers) but keyed by param name — final ordering vs the
  // charDecomp prologue is resolved in `collectParamInits` below.
  const defaults = func.defaults || {}
  const defaultInits = new Map()
  // the summary's view of the function's calls: its own where the summary walked
  // it (a plan's copy, `check·s…` for one string a call passes, its sites retargeted
  // before the program was summarized), else the nearest origin's it walked, whose
  // calls its sites were (a copy made after)
  const pi = programFacts.programIndex
  let viewed = func
  for (let id = pi.variantIdOf(viewed); id >= 0 && !ctx.summary?.reaches(viewed.name) && pi.variantOriginOf(id); id = pi.variantIdOf(viewed))
    viewed = pi.variantOriginOf(id)
  const view = ctx.summary?.at(viewed.name)
  for (const [pname, defVal] of Object.entries(defaults)) {
    const p = sig.params.find(p => p.name === pname)
    // a default no call lets run (every caller passes the argument) is dead
    if (view && !view.defaultMayRun(pname)) continue
    // jsstring-carrier params with string-literal defaults skip wasm-side
    // substitution — the interop wrapper applies the default JS-side (the
    // value rides through `jz:extparam`). The wasm side never sees a null
    // externref so no `ref.is_null` branch is needed.
    if (p?.jsstring && p.jsstringDefault != null) continue
    const t = p?.type || 'f64'
    // emit(defVal) ONCE, before branching on t — same self-compile miscompile class as
    // emit.js's 'return' handler. See .work/archive/todo.md (groundtruth archive).
    // A parameter the callers give a number beside a Boolean default takes its atom.
    // A BigInt default lands in the parameter's planned BigInt carrier.
    const emittedDefVal = bindingStore(pname, defVal)
    // dyn-closure-tables.js: a default value that's provably a closure literal
    // (e.g. subscript's `dispatch(ops, tail, fn = (a, …) => {…})`) is the fact
    // proveClosureFactory needs to see through `dispatch`'s forwarded return.
    recordParamClosureDefault(name, pname, emittedDefVal)
    const boxed = ctx.func.boxed.has(pname)
    const current = boxed ? ['f64.load', boxedAddr(pname)] : typed(['local.get', `$${pname}`], 'f64')
    const store = boxed ? ['f64.store', boxedAddr(pname), asF64(emittedDefVal)]
      : ['local.set', `$${pname}`, t === 'f64' ? asF64(emittedDefVal) : asI32(emittedDefVal)]
    defaultInits.set(pname, ['if', isUndef(current), ['then', store]])
  }

  // Remaining boxed locals (non-params) get a fresh null-init cell, before the
  // first statement that mentions one (placePreboxedLocalInits) or at entry.
  const preboxedLocalInits = placePreboxedLocalInits(emitPreboxedLocalInits(name => paramNames.has(name)), block ? body : null)

  // Drain `ctx.func.charDecomp` after body emit: any param `charCodeAt` use
  // registered a decomposition request that needs a function-entry prologue
  // initialising its four i32 locals (base / len / sso / loadbase). Locals
  // themselves were already added to `ctx.func.locals` during emit so they
  // appear in the local-decl block below.
  //
  // Interleave with the per-param default inits in `sig.params` order so each
  // param's prologue runs *after* that param's own default init (the prologue
  // reads the param's final value) and *before* any later param's default
  // init — a default like `c = op.charCodeAt(0)` must see `op`'s prologue
  // locals already populated, else its bounds check reads len=0 and the
  // in-bounds char wrongly decodes as the OOB NaN.
  const collectParamInits = () => {
    const inits = []
    // A string local's decomposition goes where the local is declared (emit/dispatch.js emitDecl).
    if (ctx.func.charDecomp) for (const dec of ctx.func.charDecomp.values()) if (dec.local)
      for (const place of ctx.func.stringDecls.get(dec.param)) { place[0] = 'block'; place.push(...emitCharDecompPrologue(dec)) }
    // Global-receiver decompositions (shape 1b) come first: a param default
    // like `(c = cur.charCodeAt(0))` must see the global's prologue locals
    // populated. Globals are readable at entry, so nothing precedes them.
    if (ctx.func.charDecomp) for (const dec of ctx.func.charDecomp.values())
      if (dec.global) inits.push(...emitCharDecompPrologue(dec))
    // Hoisted method-override probes (emit.js tryGenericEmitter): the probe's
    // answer is loop-invariant for a stable-global receiver — resolve it once.
    // Mirrors sidecarOverride's arm: primitives (real numbers, strings) can
    // never carry an own override, so only NaN-boxed non-STRING receivers probe.
    if (ctx.func.probeHoist) for (const ph of ctx.func.probeHoist.values()) {
      const g = () => ['i64.reinterpret_f64', ph.recvIR()]
      inits.push(
        ['local.set', `$${ph.ovr}`, ['if', ['result', 'f64'],
          ['i32.and',
            ['f64.ne', ph.recvIR(), ph.recvIR()],
            ['i64.ne',
              ['i64.and', g(), ['i64.const', i64Hex(BigInt(LAYOUT.TAG_MASK) << BigInt(LAYOUT.TAG_SHIFT))]],
              ['i64.const', i64Hex(BigInt(PTR.STRING) << BigInt(LAYOUT.TAG_SHIFT))]]],
          ['then', ['f64.reinterpret_i64', ['call', '$__dyn_get_expr', g(), ph.keyIR()]]],
          ['else', undefExpr()]]],
        ['local.set', `$${ph.is}`, ptrTypeEq(['local.get', `$${ph.ovr}`], PTR.CLOSURE)])
    }
    // A parameter every call passes one placed array (compile/fixed-memory.js
    // planStaticLocals) takes its static address at entry: the engine reads
    // the constant, the passes that reason about parameters the parameter.
    if (fixedParams) for (const [p, slot] of fixedParams) inits.push(writeVar(p, ctx.core.emit['#fixedTypedPtr'](slot), true))
    for (const p of sig.params) {
      const di = defaultInits.get(p.name)
      if (di) inits.push(di)
      // A cached typed length reads the initialized parameter, and later
      // defaults may already use that cache for their own checked reads.
      if (ctx.func.lenHoist) for (const h of ctx.func.lenHoist.values())
        if (h.arr === p.name) inits.push(['local.set', `$${h.t}`, h.init])
      const dec = ctx.func.charDecomp?.get(p.name)
      if (dec) inits.push(...emitCharDecompPrologue(dec))
    }
    return inits
  }

  ctx.func.repsFrozen = true   // FunctionPlan freeze: body emission begins — durable reps read-only
  if (DBG_INVARIANTS) assertCtxInvariants(ctx, 'pre-emit')
  if (block) {
    const stmts = emitBlockBody(body)
    dropUnreadFieldCaches(stmts)
    const cursorUnboxInits = hoistUnionCursorUnbox(stmts, func)
    const paramInits = collectParamInits()
    for (const [l, t] of ctx.func.locals) fn.push(['local', dollar(l), t])
    // I: Skip trailing fallback when last statement is return (unreachable code)
    const lastStmt = stmts.at(-1)
    const endsWithReturn = lastStmt && (lastStmt[0] === 'return' || lastStmt[0] === 'return_call')
    // Implicit fall-through return is `undefined` per JS spec, not 0 — same as
    // the closure path below. A reachable fall-through forces an f64 result
    // (it must carry undefined); concretely-typed results keep the `.const 0`
    // form since they can only be reached via explicit typed returns.
    const fallthrough = endsWithReturn ? []
      : sig.results.length === 1 && sig.results[0] === 'f64' ? [undefExpr()]
      : sig.results.map(t => [`${t}.const`, 0])
    fn.push(...boxedParamInits, ...paramInits, ...preboxedLocalInits, ...cursorUnboxInits, ...stmts, ...fallthrough)
  } else if (multi) {
    const values = emitVoid(['return', body])
    const paramInits = collectParamInits()
    for (const [l, t] of ctx.func.locals) fn.push(['local', dollar(l), t])
    fn.push(...boxedParamInits, ...paramInits, ...preboxedLocalInits, ...values, ['unreachable'])
  } else {
    // Top-level twin of emitFunc's 'return'-statement mixedAtomReturn admission
    // and emitClosureBody's expression-body site: a non-block arrow body
    // (`g = (s) => s ? 1 : false`) is this function's ENTIRE result, emitted
    // here directly rather than through the 'return' handler. An ambiguous
    // BOOL-merge body needs emitIdentitySafe in place of plain `emit` for the
    // same reason as those two sites — the merge's own valTypeOf already
    // collapsed to NUMBER, so a post-hoc box (there is none on this path
    // today) would be powerless; the box has to happen while the merge's own
    // arms are still separately known (.work/archive/todo.md §deletion-sweep).
    // Guarded on sig.results[0] === 'f64': a proven-uniform-BOOL (or numeric)
    // result already narrows to i32 and needs no boxing here (the boundary
    // wrapper's own resultBool arm handles that crossing).
    const resultBool = func.valResult === VAL.BOOL && sig.ptrKind == null && sig.results[0] === 'i32'
    const ambiguous = sig.ptrKind == null && sig.results[0] === 'f64' && hasAmbiguousBoolMerge(body)
    // A uniformly boolean expression body crosses an i32 ABI as truthiness,
    // not ToInt32 of its temporary f64 carrier. Choose toBool before emission
    // so effects still execute once and short-circuit order stays intact.
    let ir = resultBool ? toBool(body) : ambiguous ? emitIdentitySafe(body) : emit(body)
    if (!resultBool) {
      ir = applyBigintRepresentationAction(ir, body, representationReturnAction(ctx, body))
      if (func.valResult === VAL.BOOL && func.valResultMayBeUndefined && sig.results[0] === 'f64')
        ir = nullableBoolBoxIR(ir)
    }
    // dyn-closure-tables.js: an expression-bodied function whose return value
    // is unconditionally a closure literal (e.g. `mk = (n) => (x) => x + n`) —
    // a direct-return closure factory, no defaulted-param indirection needed.
    recordDirectReturnClosure(name, ir)
    // Final carrier conversion can allocate a temp (for example ToInt32's
    // evaluate-once Infinity guard). Build it before freezing the local
    // declarations, just like default and parameter prologues above.
    if (!resultBool && sig.ptrKind == null && sig.results[0] === 'f64' &&
        (func.valResult !== VAL.NUMBER || func.valResultMayBeUndefined)) ir = numberCarrierIR(body, ir)
    const finalIR = resultBool ? ir
      : sig.ptrKind != null ? asPtrOffset(ir, sig.ptrKind) : asParamType(ir, sig.results[0])
    const paramInits = collectParamInits()
    for (const [l, t] of ctx.func.locals) fn.push(['local', dollar(l), t])
    fn.push(...boxedParamInits, ...paramInits, ...preboxedLocalInits, tcoTailRewrite(finalIR, sig.results[0]))
  }

  // The locals that hold a view of a buffer: its descriptor is written once,
  // when the view is made, so its words are what they were (optimize/licm.js).
  // Where the program resizes buffers a view's length is its buffer's to bound, not a word.
  const views = new Set()
  if (!ctx.features.resizable) for (const l of [...ctx.func.locals.keys(), ...sig.params.map(p => p.name)])
    if (plannedTypedStorageInfo(ctx, l)?.isView) views.add(dollar(l))
  if (views.size) fn.viewNames = views
  if (ctx.func.boundsMotion) fn.hasBoundsOwners = true
  publishLoopRewinds(ctx, name)
  return fn
  } finally {
    ctx.closure.emitting = prevEmitting
    restoreActiveFunction(ctx, previousFrame)
  }
}
