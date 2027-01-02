// Runtime helper templates may emit string literals. Shared string-pool setup runs after their
// realization, before reachability; otherwise the pool's copy length can omit constants that the
// linked helpers read.

import { DBG_INVARIANTS, assertCtxInvariants, assertEmptied, assertLayoutIds, phaseCheckpointEmulation } from '../debug.js'
import { jsonShapeStrings } from '../kind/shape.js'
import { alwaysHasMethod } from '../kind/methods.js'
import { warn, OPTF } from '../ctx.js'
import { dataLen, dataBytes, strPoolLen, strPoolBytes } from '../static-data.js'
/**
 * Compile prepared AST to WASM module (S-expression arrays for watr).
 *
 * # Stage contract
 *   IN:  prepared AST (from prepare) + `ctx.funcs.list` with raw bodies.
 *   OUT: WAT IR `['module', ...sections]` ready for watrCompile/watrPrint.
 *   FLOW: orchestrator only. Summarizes and plans the program, analyzes each function,
 *         emits its body via src/compile/emit.js's dispatch, then assembles module sections
 *         in canonical order (src/wat/assemble.js, which runs optimizeFunc per function) and
 *         hands them to link.
 *
 * # Core abstraction
 * Emitter table (ctx.core.emit) maps AST ops → WASM IR generators. Base operators defined
 * in `emitter` export (src/compile/emit.js); on reset, ctx.core.emit starts as a flat copy of emitter
 * and modules add/override entries directly. No prototype chain.
 * emit(node) dispatches: numbers → i32/f64.const, strings → local.get, arrays → ctx.core.emit[op].
 *
 * # Type system
 * Every emitted node carries .type ('i32' | 'f64').
 * Operators preserve i32 when both operands are i32.
 * Division/power always produce f64. Bitwise/comparisons always produce i32.
 * Variables are typed by pre-analysis: if any assignment is f64, local is f64.
 *
 * Per-function state on ctx: locals (Map name→type), stack (loop labels), uniq (counter), sig.
 *
 * @module compile
 */

import { collectMemberUses, definesToPrimitive, settleBorrowed } from '../member-uses.js'
import { buildsOn, sealBuilds } from './string-builder.js'
import { ctx, checkpointed, err, PTR, HEAP, getFactStore, declGlobal, inc, NOWHERE } from '../ctx.js'
import { createFunction, frameNode, frameRoots } from '../function.js'
import { functionPlanOf, publishFunctionPlan, retireFunctionPlan } from './function-plan.js'
import { FIELD, symbolSlotBits } from '../../layout.js'
import { beginAssignedMemo, endAssignedMemo, some, nodeKey } from '../ast.js'
import {
  structInlinePass, unionInlinePass, clearBodyFacts,
} from './analyze.js'
import { invalidateBindingUsesCache, resetBindingUsesCache, resetMutationNamesCache, scanBindingUses } from './analyze-scans.js'
import { normalizeProgram } from '../normalize.js'
import { settleTypedClassSites, viewClassRows, writeTypedClassSites } from './typed-classes.js'
import { VAL } from '../reps.js'
import { hostBoxesParam, takesBigint } from './bigint-params.js'
import { unboxAdmittedCursors } from './analyze/ptr-eligibility.js'
import { specializeUnionCursorParams } from './narrow.js'
import {
  scanDynClosureTableCandidates, resolveDynFnTables,
  scanClosureTableLatticeCandidates, scanImperativeClosureTableLatticeCandidates,
} from './dyn-closure-tables.js'


import { resolveClosureTableParamLattice } from './emit.js'
import { JSS_IMPORT_SIGS } from '../abi/string.js'
import {
  MAX_CLOSURE_ARITY,
} from '../ir.js'
import plan from './plan/index.js'
import { foldModuleConstants, settleDictGlobals } from './plan/scope.js'
import { foldStaticConstAggregates } from './plan/literals.js'
import {
  buildStartFn, devirtClosureCalls, closureCallSlots, dedupClosureBodies, finalizeClosureTable, closureTableExport,
  pullStdlib, syncImports, optimizeModule, stripStaticDataPrefix, hoistConstGlobalInits, stripDeadLazyTables, stripDeadInternedSpans,
} from '../wat/assemble.js'
import { link } from '../link/index.js'
import { summarize, K, hasTag, tagOf, tagsOf, paramOf, UNKNOWN } from '../summary/index.js'
import { bitOf, holdsNoHeap, ANY } from '../summary/kind.js'
import { unboundedPresent } from '../summary/contract.js'
import { synthesizeClassDispatchers, synthesizeClassExports, hostClassTable } from './emit/class-dispatch.js'
import { synthesizeToPrimitive } from './emit/to-primitive.js'
import { synthesizeAccessorCall } from './emit/accessor-call.js'
import { synthesizeToJSON } from './emit/to-json.js'
import { settleViews, rowView } from '../../module/schema.js'
import { instrumentHelperCallsites } from '../helper-counters.js'
import { isExported, isProgramExport, exportNamesOf, hostReadsObjects } from './func-exports.js'
import { paramValueOnly } from './param-numeric.js'
import { ensureThrowRuntime } from './throw-runtime.js'
import { buildInternTable } from './intern-table.js'
import { planArrayRecords } from './array-records.js'
import { planNumericArrays } from './numeric-arrays.js'
import { captureFuncInspect } from './func-inspect.js'
import { fixedMemoryFacts, planStaticLocals } from './fixed-memory.js'
import { isBoundaryWrapped, synthesizeBoundaryWrappers } from './boundary-wrap.js'
import { analyzeFuncForEmit } from './analyze-for-emit.js'
import { emitFunc, presentArrayGlobals } from './emit-func.js'
import { transitiveFrameEffects, SITE } from './analyze/frame-effects.js'
import { reachOn } from '../../module/core/reach.js'
import { compactOn } from '../../module/core/compact.js'
import { analyzeClosureBodyForEmit, emitClosureBody } from './closure-emit.js'
import { WORD } from '../summary/num-range.js'

// Optional profiling; pass behavior is identical without a profiler.
const timePhase = (profiler, name, fn) => profiler?.time ? profiler.time(name, fn) : fn()
// An assemble phase: timed, and run through the kernel's phase checkpoint
// (ctx.js checkpointed), which keeps its result alone where the phase wrote
// into nothing older than itself. Link runs after the kernel's first
// checkpoint, where `ctx` is stale: its phase stays on `timePhase`.
const phase = (profiler, name, fn) => timePhase(profiler, name, () => checkpointed(fn))

/** Compile a prepared AST into the assembled WAT IR consumed by watr: assemble, then link. */
export default function compile(ast, profiler) {
  return linkAssembled(assemble(ast, profiler), profiler)
}

/**
 * The whole-module passes on the tape (src/link) over an assembled module,
 * with the inputs `assemble` handed over: nothing here reads `ctx`, so the
 * kernel may checkpoint the assembled module and rewind its arena between
 * the two (scripts/self.js).
 */
export function linkAssembled({ module, link: options }, profiler) {
  return timePhase(profiler, 'link', () => link(module, options))
}

/**
 * The final optimizer's inputs (src/optimize/watr-tail.js watrTail), read
 * from the compile context once: plain data the kernel checkpoints beside
 * the assembled module.
 */
export function tailFacts() {
  return {
    funcCount: ctx.funcs.list.length,
    boundaryPins: programPins(),
    targetProfile: ctx.transform.targetProfile,
    lazyDataSpans: ctx.runtime.lazySpans,
    staticDataSpan: ctx.runtime.staticPrefixSpan,
    dataRecords: ctx.memory.shared ? null : ctx.runtime.dataRecords,
    callsNothing: ctx.module.callsNothing,
    fixedMemory: fixedMemoryFacts(),
    noSimd: !!ctx.transform.noSimd,
    // the program's own functions, by name: the tail tells them from the runtime's
    userFuncs: new Set(ctx.funcs.map.keys()),
  }
}

/**
 * The functions watr's single-caller inliner must leave intact, from the live
 * compile: JS-boundary vectorized functions (their `$name$exp` wrapper must
 * not swallow the body the host tests inspect) and the typed runtime the
 * typed-index proofs name. One list for both callers (compiler.js, scripts/self.js).
 */
function programPins() {
  return [
    // The dynamic `+`'s cold path (ToPrimitive, concat or add) stays a call: spliced
    // into the hot arithmetic loops that reach it, it costs size for a path a
    // numeric program never takes.
    ...(ctx.core.includes.has('__add_slow') ? ['$__add_slow'] : []),
    // A loop its caller had no room for stays a function (plan/inline.js): the
    // single-caller inliner has no bound of its own.
    ...[...ctx.plans.keptKernels ?? []].map(name => `$${name}`),
    // A runtime throw only leaves: spliced into its one caller, a hot loop's
    // cold arm would carry the error's allocation and stores.
    ...[...ctx.runtime.throwHelpers].filter(name => ctx.core.includes.has(name.slice(1))),
    ...(ctx.plans.vectorizedFns?.size
      ? [...ctx.plans.vectorizedFns].filter(name => ctx.funcs.map.get(name.slice(1))?.exported)
      : []),
    ...(ctx.linkDemand.typedRuntime
      ? ['$__typed_idx', '$__typed_set_idx', '$__typed_idx_tagged', '$__typed_set_idx_tagged', '$__arr_typed_set_idx', '$__arr_typed_obj_set_idx']
        .filter(name => ctx.core.includes.has(name.slice(1))) : []),
  ]
}

/** What the program's calls by name tell of its functions, its `roots` each a function's name (null for the module's own
 *  code) and its body. A name that is also a property's, a key's or a binding's counts as named: a value of the function may be held.
 *  `sole`: those called at one place and named nowhere else, no export. watr's single-caller inliner splices such a body at
 *  its call, and the emitter keeps that call the one it is: a loop it writes twice would hold two (emit/control-flow.js).
 *  `seldom`: the signatures of those a call of the host's enters no more often than the text says: an export the program
 *  neither calls nor names, and a function called outside every loop and closure alone, by such or by the module's code. */
function calledFrom(roots) {
  const names = ctx.funcs.names, callers = new Map(), often = new Set(), named = new Set()
  const walk = (n, from, again) => {
    if (typeof n === 'string') { if (names.has(n)) named.add(n); return }
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str') return
    let i = 1
    if (n[0] === '()' && typeof n[1] === 'string' && names.has(n[1])) {
      const known = callers.get(n[1])
      if (known) known.push(from); else callers.set(n[1], [from])
      if (again) often.add(n[1])
      i = 2
    }
    again ||= n[0] === 'for' || n[0] === 'while' || n[0] === '=>'
    for (; i < n.length; i++) walk(n[i], from, again)
  }
  for (const [from, body] of roots) walk(body, from, false)
  const sole = new Set(), rare = new Set(), seldom = new Set()
  for (const f of ctx.funcs.list) if (callers.get(f.name)?.length === 1 && !named.has(f.name) && !isExported(f)) sole.add(f.name)
  for (let grew = true; grew;) {
    grew = false
    for (const f of ctx.funcs.list) {
      const by = callers.get(f.name)
      if (rare.has(f.name) || named.has(f.name) || often.has(f.name) || (isExported(f) ? by : !by?.every(c => c === null || rare.has(c)))) continue
      rare.add(f.name); seldom.add(f.sig); grew = true
    }
  }
  return { sole, seldom }
}

/** Every pass before link: the module's sections in order, and link's inputs. */
// JZ_DEBUG_INVARIANTS: every input the summary reads (the module globals by name, all it asks
// of them), its AST nodes by identity as well as content (the summary keys its facts by node),
// for checking a reuse under an unchanged key.
function summaryInputs(ast, ids) {
  const node = (n) => {
    if (!Array.isArray(n)) return nodeKey(n)
    let id = ids.of.get(n)
    if (id == null) ids.of.set(n, id = ++ids.next)
    return `[${id}:${n.map(node).join(',')}]`
  }
  const data = (v, d = 0) => d > 6 ? '…'
    : v instanceof Map || v instanceof Set ? `<${[...v].map(x => data(x, d + 1)).join(',')}>`
    : Array.isArray(v) ? `[${v.map(x => data(x, d + 1)).join(',')}]`
    : typeof v === 'function' ? 'fn'
    : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${k}=${data(v[k], d + 1)}`).join(',')}}`
    : nodeKey(v)
  const funcs = ctx.funcs.list.map(f => [f.name, node(f.body), f.closure, f.rest, isExported(f),
    data({ params: f.sig?.params?.map(p => [p.name, p.rest, p.boundaryTyped]), dispatcher: f.sig?.dispatcher }),
    Object.entries(f.defaults ?? {}).map(([k, v]) => `${k}=${node(v)}`).join('&')].join('|'))
  return [node(ast), node(ctx.module.moduleInits), ...funcs,
    data(ctx.schema.list), data(ctx.schema.list.map((_, sid) => ctx.schema.brandOf(sid))), data(ctx.schema.hidden),
    data(ctx.transform.classes), data(ctx.transform.literalAccessorNames),
    data(ctx.module.imports.filter(imp => imp[3]?.[0] === 'func').map(imp => imp[3][1])), data(ctx.module.hostImportValTypes),
    data(ctx.funcs.exports), data(ctx.funcs.names), data(ctx.funcs.multiProp), data([...ctx.scope.globals.keys()]),
    data(ctx.scope.constStrs), data(ctx.scope.constLists), data(ctx.scope.constFields)].join('\n')
}

export function assemble(ast, profiler) {
  // Contract: callers (jzCompileInner / scripts/self.js compileSelf) must set
  // ctx.transform.optimize before reaching here — every optimize-gated pass below
  // reads `cfg && cfg.x === false`, so a null cfg silently runs every pass.
  // Populate known function names + lookup map on ctx.func for direct call detection
  ctx.module.entryInit = ast   // the entry module's own statements, beside `moduleInits`
  settleBorrowed()
  const typedSites = writeTypedClassSites(ast)   // whether a receiver is an instance of a class over a typed array, where its members are named
  synthesizeClassExports()       // an exported class's members as exports of their own, before the census the dispatchers take
  synthesizeToPrimitive()        // OrdinaryToPrimitive for user toString/valueOf, called by the coercion kernels
  synthesizeAccessorCall()       // a literal's getter or setter, called by the enumeration and property kernels
  synthesizeToJSON()             // a value's toJSON, called by JSON.stringify's walker
  synthesizeClassDispatchers()   // the class dispatchers, functions like any other from here on
  ctx.funcs.names.clear()
  ctx.funcs.map.clear()
  for (const f of ctx.funcs.list) { ctx.funcs.names.add(f.name); ctx.funcs.map.set(f.name, f) }
  // The summary owns semantic facts; ctx also carries mutable lowering state.
  // Rebuild from explicit inputs after source rewrites, never from old facts, and
  // only when they changed. It is keyed by what it reads: the program by its
  // revision (every body rewrite or semantic input change advances it through a mutation
  // seam: compile/analyze/body-facts.js, plan's sweeps), the registries beside it
  // by content, which is cheap. A summary built under the current key is still the
  // program's; JZ_DEBUG_INVARIANTS checks each reuse against its full inputs.
  const registerLayouts = layouts => {
    const named = ctx.schema.list.length
    for (const names of layouts) ctx.schema.register(names)
    return ctx.schema.list.length !== named
  }
  // The kernel keeps a solve's data alone and releases the solver's arena
  // (ctx.transform.phaseCheckpoint, scripts/self.js); the debug build copies the
  // data the same way natively, so a reader that kept the solver's objects fails
  // here. Warnings keep the solve in place: their sinks write outside it.
  const phaseCheckpoint = () => ctx.warnings ? null : ctx.transform.phaseCheckpoint ?? (DBG_INVARIANTS ? phaseCheckpointEmulation([ast, ctx]) : null)
  let numericEntries = []
  const summaryOf = (discover = true, losses = ctx.warnings ? [] : null) => {
    const opens = ctx.warnings && (ctx.transform.whyNotRewind || ctx.transform.optimize?.whyNotSimd) ? [] : null
    const summary = summarize(ast, {
      checkpoint: phaseCheckpoint(),
      inits: ctx.module.moduleInits, funcs: ctx.funcs.list, schemas: ctx.schema.list, brandOf: ctx.schema.brandOf, classes: ctx.transform.classes, accessorNames: ctx.transform.accessorNames, accessors: ctx.transform.literalAccessorNames, openMembers: ctx.transform.openMembers, superReads: ctx.transform.superReads, runtimeRoots: ctx.funcs.runtimeRoots, hidden: ctx.schema.hidden, exported: isExported,
      answers: isProgramExport,   // the exports whose results the host takes; it reads a promise's value, by the runtime's own, where it holds the promise
      registerLayouts: discover ? registerLayouts : null,
      numericEntries,
      imports: new Map(ctx.module.imports.filter(imp => imp[3]?.[0] === 'func').map(imp => imp[3][1].replace(/^\$/, '')).map(name => [name, ctx.module.hostImportValTypes.get(name) ?? null])),
      hostGlobals: Object.entries(ctx.funcs.exports).map(([name, v]) => v === true ? name : v).filter(v => typeof v === 'string'),
      // a function's property prepare lifted to a function of its own (`f.prop = arrow` at top level), unless the property is reassigned
      liftedProp: (fn, prop) => { const lifted = `${fn}$${prop}`; return ctx.funcs.names.has(lifted) && !ctx.funcs.multiProp.has(`${fn}.${prop}`) ? lifted : null },
      // a function's typed-guard clone, which its direct calls reach at run time (narrow/specialize.js)
      guardedClone: (fn) => ctx.types.specFns?.get(fn) ?? null,
      isConst: (name) => ctx.scope.consts?.has(name) === true,   // a module's name nothing assigns again
      hasMethod: alwaysHasMethod,
      // whether the source may define a `valueOf`/`toString` an operator can run (the census above)
      conversions: ctx.transform.userConversions !== false,
      patternGroups: ctx.features.regexGroups > 0,   // whether a pattern of the program captures
      makerAsked: ctx.features.ctorValues === true,   // whether the program asks a value for its maker: a generator's object bears its mark
      resizable: ctx.features.resizable === true,   // a buffer the program makes may shrink under its views
      // `losses`: the first cause the summary loses each object shape by (its reads and stores are dynamic from then on)
      onLose: losses && ((...loss) => losses.push(loss)),
      // `why` only (a sink alone reports the shape and read advisories): the first cause an array built at a fixed count keeps its guards by
      onOpen: opens && ((...open) => opens.push(open)),
      moduleGlobals: ctx.scope.globals,
      constStrings: jsonShapeStrings,
      constString: (name) => ctx.scope.constStrs?.get(name) ?? null,   // the text a constant holds
    })
    if (summary) numericEntries = summary.numericEntries
    if (DBG_INVARIANTS && summary) assertEmptied(summary, ctx.funcs.list, [ast, ...(ctx.module.moduleInits ?? [])])
    return summary && Object.assign(summary, { losses, opens })
  }
  let built = null
  const nodeIds = DBG_INVARIANTS ? { of: new WeakMap(), next: 0 } : null
  const summaryKey = () => `${getFactStore().revision}|${ctx.schema.list.length}|${ctx.funcs.list.length}|${ctx.funcs.names.size}|${ctx.scope.globals.size}` +
    `|${ctx.schema.hidden.size}|${ctx.transform.classes?.size ?? 0}|${ctx.module.imports.length}`
  // (null: the solve met more layouts than it had room for, and runs again with them registered)
  const summarizeProgram = () => {
    const key = summaryKey()
    if (built?.key !== key) {
      let summary = null
      for (let round = 0; summary === null; round++) summary = phase(profiler, 'summary', () => summaryOf(round < 64))
      built = { key: summaryKey(), summary, inputs: nodeIds && summaryInputs(ast, nodeIds) }
    }
    else if (nodeIds) {
      const now = summaryInputs(ast, nodeIds).split('\n'), was = built.inputs.split('\n')
      const at = now.findIndex((line, i) => line !== was[i])
      if (at >= 0 || now.length !== was.length) throw new Error(`[summary] its inputs changed under an unchanged key, a rewrite that bypassed the mutation seams (compile/analyze/body-facts.js): ${(now[at] ?? '').slice(0, 160)}`)
    }
    return built.summary
  }
  // Whether an operator over a value of unknown kind may run user code (a
  // `valueOf`): the source defines one, or none does. Taken before the first
  // summary, which reads it, and before any pass rewrites a body; no pass defines a method.
  ctx.transform.userConversions = definesToPrimitive(collectMemberUses())
  ctx.summary = summarizeProgram()
  if (typedSites && settleTypedClassSites(typedSites, ctx.summary)) getFactStore().revision++
  // A loop's counter the summary holds a Number reaches every reader in the one
  // form, whatever it was declared from (src/normalize.js, its second caller).
  // The summary stands until the plan's first look: a name holds what it held or
  // less (a countdown starts one lower), and a node written anew has no fact, which
  // permits nothing to the sweeps ahead of that look. The one rewrite that turns a
  // test over (`if (c) break` first in a `while (true)`) needs no kinds: the first
  // caller has made it.
  if (phase(profiler, 'normalize', () => normalizeProgram(ast, ctx.summary).changed)) {
    getFactStore().revision++
    resetBindingUsesCache()
    resetMutationNamesCache()
  }
  // A syntactic method name alone does not make its native value reachable.
  // Root the prepared reader only when a receiver's settled kind admits it.
  const methodReaders = ctx.funcs.builtinMethodReaders
  const computedReader = methodReaders?.get(null)
  const hasCollectionSite = reader => reader.sites.some(([scope, recv, key]) => {
    if (key !== undefined && tagOf(ctx.summary.at(scope).kindOfExpr(key)) === K.NUMBER) return false
    const kind = ctx.summary.at(scope).kindOfExpr(recv)
    return hasTag(kind, K.MAP) || hasTag(kind, K.SET)
  })
  if (computedReader) computedReader.active = hasCollectionSite(computedReader)
  for (const reader of methodReaders?.values() ?? []) {
    reader.active = computedReader?.active || hasCollectionSite(reader)
    if (reader.active) {
      ctx.funcs.runtimeRoots.add(reader.name)
      ctx.closure.receiver = true
    }
    reader.sites = null
  }
  // A function's call, apply or bind read as a value calls its target as the
  // receiver it is given (module/function.js protoMember), where the summary
  // names a closure the receiver may be (module/core.js dotRead).
  const protoMemberOf = (k) => hasTag(k, K.CLOSURE) && !unboundedPresent(k)
  if (ctx.funcs.protoMemberSites?.some(([scope, recv]) => protoMemberOf(ctx.summary.at(scope).kindOfExpr(recv)))) ctx.closure.receiver = true
  ctx.funcs.protoMemberSites = null
  // Include imported functions for call resolution (e.g. template interpolations).
  // Also register a synthesized sig in func.map so emit's arity-aware branches see
  // the import's declared param count — needed for arg pad/truncate to match it.
  for (const imp of ctx.module.imports) {
    if (imp[3]?.[0] !== 'func') continue
    const fname = imp[3][1].replace(/^\$/, '')
    ctx.funcs.names.add(fname)
    if (!ctx.funcs.map.has(fname)) {
      const params = []
      let result = 'f64'
      for (let k = 2; k < imp[3].length; k++) {
        const part = imp[3][k]
        if (Array.isArray(part) && part[0] === 'param') params.push({ type: part[1] || 'f64' })
        else if (Array.isArray(part) && part[0] === 'result') result = part[1] || 'f64'
      }
      ctx.funcs.map.set(fname, createFunction(fname, null, { params, results: [result] }))
    }
  }

  // Check user globals don't conflict with runtime globals (modules loaded after user decls)
  for (const name of ctx.scope.userGlobals)
    if (!(ctx.scope.globals.get(name)?.mut && ctx.scope.globals.get(name)?.type === 'f64'))
      err(`'${name}' conflicts with a compiler internal — choose a different name`)

  foldModuleConstants(ast)

  // Whole-program constant fold of module-scope aggregate literals — `var x=[1,2,3];
  // y=x[0]` → `y=1`, dropping the array (no data segment, no __arr_idx_known) when
  // every reference is a static read. The scalar analog of the constInts fold above.
  phase(profiler, 'foldAggregates', () => foldStaticConstAggregates(ast))

  const programFacts = phase(profiler, 'plan', () => plan(ast, profiler, summarizeProgram))
  // The plan rewrote the program (inlined calls, scalar-replaced literals,
  // specialized variants with their own scopes): summarize what emission sees.
  ctx.summary = summarizeProgram()
  settleDictGlobals(ctx.summary)
  const { sole, seldom } = calledFrom([[null, ast], ...(ctx.module.moduleInits ?? []).map(m => [null, m]), ...ctx.funcs.list.map(f => [f.name, f.body])])
  ctx.plans.soleCalls = sole
  ctx.plans.seldomEntered = seldom
  // The record layouts of arrays' named properties, fixed before any site emits.
  planArrayRecords()
  // The arrays that keep their elements as raw Numbers (numeric-arrays.js), fixed before any site emits.
  planNumericArrays([ast, ...(ctx.module.moduleInits ?? [])],
    ctx.funcs.list.filter(f => !f.raw && f.body && programFacts.programIndex.reachableForLowering(f)))
  // The advisory reports what this summary loses: an earlier one, taken before
  // the plan dropped an arm a test never takes, may lose a shape the program keeps,
  // and open an array whose length the program as emitted never changes.
  for (const [count, why, fn, site] of ctx.summary.opens ?? [])
    warn('array-open', `an array of ${count} elements keeps its length checks: ${why}`, { fn: typeof fn === 'string' ? fn : fn == null ? undefined : `closure ${fn}`, why, site: site == null ? undefined : JSON.stringify(site).slice(0, 120) }, site?.loc)
  // (a site of no function and no position is in the initializer of one of the compiler's own modules)
  for (const [sid, why, fn, site] of ctx.summary.losses ?? []) if (fn != null || site?.loc != null || !ctx.error.src)
    warn('shape-lost', `schema ${sid} {${ctx.schema.list[sid]?.slice(0, 6).join(', ')}${ctx.schema.list[sid]?.length > 6 ? ', …' : ''}} is lost: ${why}`, { fn: typeof fn === 'string' ? fn : fn == null ? undefined : `closure ${fn}`, sid, why, site: site == null ? undefined : JSON.stringify(site).slice(0, 160) }, site?.loc)
  // A layout's view runs only where the code the program lowers builds an
  // object literal with an accessor (module/schema.js viewsOn).
  settleViews([ast, ...(ctx.module.moduleInits ?? []),
    ...ctx.funcs.list.filter(f => !f.raw && programFacts.programIndex.reachableForLowering(f)).flatMap(frameRoots)])

  // Frame effects (analyze/frame-effects.js): which functions write storage
  // that exists before the call, and which let an allocation escape their
  // frame. Load CSE reads the first across calls (analyze-for-emit.js); the
  // arena rewind records below read the second, recomputed once variants exist.
  const censusFrames = (iterations = true) => {
    const loops = ctx.plans.rewindLoops = new WeakSet()
    ctx.plans.rewindLoopLabels = null
    const compacts = ctx.plans.compactLoops = new WeakSet()
    // Those of them whose walk needs the escape log (frame-effects.js logLoops, emit/control-flow.js loopState).
    const logged = ctx.plans.logLoops = new WeakSet()
    ctx.plans.compactLoopLabels = null
    ctx.plans.logSites = false
    ctx.plans.loopKinds = new Set()   // what the program's loops do at their due (emit/control-flow.js loopState)
    // Loops whose iterations are released by the escape flag and the walk
    // from its log (emit/control-flow.js loopState): where the walk runs.
    const releases = ctx.plans.releaseLoops = reachOn() && !ctx.memory.shared && ctx.transform.optimize?.iterationRelease !== false ? new WeakSet() : null
    // Those of them whose release stands after the loop's test: a binding carries the last iteration's value out.
    const afterTest = ctx.plans.releaseAfterTest = new WeakSet()
    // Whether a handler may catch what a loop's round throws: one reads the lowest flag the frames it left
    // handed over (emit/statements.js flagCaught), which an open loop keeps for its own rounds
    // (module/core/reach.js `__loop_open`).
    ctx.plans.catches = !!releases && [ast, ...(ctx.module.moduleInits ?? []), ...ctx.funcs.list.map(f => f.body)]
      .some(r => r != null && some(r, n => n[0] === 'catch' || n[0] === 'finally', { skipArrow: false }))
    let released = false, compacting = false
    ctx.plans.hasCompactLoops = false
    const facts = transitiveFrameEffects(ctx.funcs.list, [ast, ...(ctx.module.moduleInits ?? [])], iterations)
    ctx.plans.closureCalls = facts.closureCalls
    ctx.plans.closureFrames = facts.closureFrames
    ctx.plans.closureSites = facts.closureSites
    ctx.plans.closureUnsited = facts.closureUnsited
    // The escape sites the emitter flags (emit/dispatch.js), every function's
    // and every closure's own, each with what it writes into (`siteKinds`;
    // for a loop the receivers its stores may grow, `siteNames`) and whether
    // it escapes only where its store allocates (`siteGrown`).
    const sites = ctx.plans.escapeSites = new WeakSet(), kinds = ctx.plans.siteKinds = new WeakMap()
    const grown = ctx.plans.siteGrown = new WeakSet(), names = ctx.plans.siteNames = new WeakMap(), whys = ctx.plans.siteWhys = new WeakMap()
    const grows = ctx.plans.siteGrows = new WeakSet(), asked = ctx.plans.siteAsked = new WeakSet(), kept = ctx.plans.siteKept = new WeakSet()
    const keyed = ctx.plans.siteKeyed = new WeakSet()
    let any = false, anyKeyed = false
    // A site two censuses name (a named arrow's body, also a closure's): read
    // differently it has no one address and lowers the flag to zero; it waits
    // for an allocation, or asks its value, only where both do; it keeps its
    // receiver as it is evaluated where either does, as a receiver read again may be.
    const join = (o) => {
      for (const n of o.sites ?? []) {
        const seen = sites.has(n), k = o.siteKinds.get(n), prev = kinds.get(n)
        if (o.siteGrown.has(n) ? !seen : true) { if (o.siteGrown.has(n)) grown.add(n); else grown.delete(n) }
        if (o.siteGrows.has(n)) grows.add(n)
        if (o.siteKept.has(n)) kept.add(n)
        if (o.siteKeyed?.has(n)) { keyed.add(n); anyKeyed = true }
        if (!o.siteGrown.has(n)) { if (o.siteAsked.has(n) && (!seen || asked.has(n) || grown.has(n))) asked.add(n); else asked.delete(n) }
        if (k !== undefined) kinds.set(n, prev === undefined || prev === k ? k : SITE.ZERO)
        if (!whys.has(n)) whys.set(n, o.siteWhys.get(n))
        const held = o.siteNames.get(n)
        if (held) { const all = names.get(n) ?? names.set(n, new Map()).get(n); for (const [r, rk] of held) all.set(r, all.has(r) && all.get(r) !== rk ? SITE.RECV : rk) }
        sites.add(n); any = true
      }
    }
    for (const [name, frame] of facts) {
      const f = ctx.funcs.map.get(name)
      if (!f) continue
      f.frame = frame
      join(frame)
      // (a function no walk of the summary reached never runs: one whose typed variants took its calls stands in
      // the list until link drops it. No value of its body is known, so its loops read as ones that may allocate,
      // and would bring the runtime of releases into the module)
      if (ctx.summary?.at(null)?.unreached(name)) continue
      for (const body of frame.loops) loops.add(body)
      for (const body of frame.allocLoops ?? []) { compacts.add(body); compacting = true }
      for (const body of frame.logLoops ?? []) logged.add(body)
      if (releases) for (const body of frame.releaseLoops ?? []) { releases.add(body); released = true; if (frame.releaseAfterTest?.has(body)) afterTest.add(body) }
    }
    for (const o of facts.closureSiteFacts.values()) join(o)
    for (const body of facts.closureLoops ?? []) loops.add(body)
    for (const body of facts.closureAllocLoops ?? []) { compacts.add(body); compacting = true }
    for (const body of facts.closureLogLoops ?? []) logged.add(body)
    // The escape flag, the lowest address an escape wrote into (all ones while
    // none ran): census sites lower it, and link lowers it where its own vetoes
    // run (optimize/arena-rewind.js), so it is declared for every program;
    // link drops the writes no conditional frame reads, and with them the
    // global.
    declGlobal('__esc', 'i32', -1)
    // The heap mark of the outermost frame that reads the flag (all ones
    // while none runs): a value below it was made before every such frame,
    // and a store of it is no escape (module/core.js `__esc_new`).
    declGlobal('__base', 'i32', -1)
    // The lowest the flag stood at since the outermost such frame was
    // entered, as each frame that clears the flag hands it over: what a
    // handler takes for the flag, since the frames an exception left did not
    // hand theirs back (emit/statements.js, optimize/arena-rewind.js).
    declGlobal('__esc_low', 'i32', -1)
    // The log of what the escapes of one outermost frame wrote into, its
    // buffer and its count, and the state of the walk that reads it as the
    // frame returns (module/core/reach.js): the frame's mark and the heap's
    // top, the bits of the blocks met, the stack's pointer and the memory's
    // end, the highest end reached.
    for (const g of ['__roots', '__rootn', '__root_hi', '__r_mark', '__r_top', '__r_bits', '__r_sp', '__r_lim', '__r_end', '__r_cost']) declGlobal(g, 'i32', 0)
    declGlobal('__rootl', 'i64', 0)
    // the lowest receiver the log could not take since the innermost loop
    // opened, all ones while it lost none (module/core/reach.js `__root`)
    declGlobal('__root_lost', 'i32', -1)
    // the entries a full log holds, which it takes more of while they are fewer than its count
    declGlobal('__root_held', 'i32', 0)
    // What the loops that give memory back as they run keep (module/core/reach.js `__loop_due`): the
    // innermost open one's record; the floor below which a receiver is logged too, the walk from a loop's
    // mark needing every way into what its rounds made; the lowest flag its releases took over (all ones
    // while none took anything), which its end puts back; the count of compactions, which move what a mark
    // names.
    if (released || compacting && reachOn() && compactOn()) { for (const g of ['__lrec', '__ibase', '__gc_epoch']) declGlobal(g, 'i32', 0); declGlobal('__esc_held', 'i32', -1) }
    // The highest address among the keys the tables took as new entries (module/core.js `__ink_note`)
    // since a site last asked: a store whose key may be a string a running call made reads it against
    // `__base` and clears it (emit/dispatch.js keyNoted).
    if (anyKeyed) declGlobal('__ink', 'i32', 0)
    ctx.plans.escapeFlag = true
    ctx.plans.hasSites = any
    ctx.plans.instrumented = new WeakSet()
  }
  // Load CSE and canonical bounds read function effects. Rewind proofs need
  // the rewritten loops and are computed by the final census below.
  phase(profiler, 'frameEffects', () => censusFrames(false))

  // Closure-table planning is post-plan so every scan sees the final AST.
  // Same-body indirect devirt (dyn-closure-tables.js): which module globals are
  // structurally safe candidate closure tables (never alias/escape) — the
  // write-family + call-site facts gathered during emission below only fire
  // for names in this set. Post-plan so the scan sees the AST shapes that will
  // actually emit.
  if ((ctx.transform.optFlags & OPTF.devirtClosureTables)) ctx.scope.dynFnTableCandidates = scanDynClosureTableCandidates(ast)

  // Closure-TABLE call-site PARAM lattice (dispatch-through-array-of-closures
  // class — dyn-closure-tables.js's scanClosureTableLatticeCandidates docs the
  // exact safety notion, stricter than the devirt scan above): which const
  // arrays of closures are provably invoked ONLY via `name[idx](args)`. Always
  // on (fail-open by construction — no gate needed, mirrors the ungated direct-
  // closure paramTypes lattice in emit.js/tryDirectClosureCall). emit.js
  // consults this set at every `name[idx](args)` call site to decide whether
  // to accumulate arg-kind evidence for the table's elements. NOTE: "always
  // on" describes the FACT computation; whether emit consumes the proof is
  // tier-dependent (O0 keeps the generic call path — values identical, no
  // proof-shaped codegen; the structural pins in test/closures.js are
  // belowOpt(2)-guarded accordingly).
  ctx.scope.closureTableLatticeCandidates = scanClosureTableLatticeCandidates(ast)

  // Same lattice, IMPERATIVE-construction class (dispatch tables built via
  // scattered `name[key] = arrowLiteral` writes rather than one array
  // literal — jessie's subscript `lookup` shape; the named follow-on to the
  // const-literal scan above). Also always on, fail-open by construction —
  // see dyn-closure-tables.js's own doc for the safety notion and the
  // module-init-order reasoning behind its "early-mergeable" subset.
  ctx.scope.imperativeClosureTableLatticeCandidates = scanImperativeClosureTableLatticeCandidates(ast)

  // Inspect sink: editor hosts opt in via { inspect: true } to read inferred shapes.
  // Initialized here (post-plan) so paramReps and schema.list are stable, populated
  // per-function below as FunctionPlans settle. Bytes themselves are unchanged.
  if (ctx.transform.inspect) ctx.inspect = { functions: {}, schemas: ctx.schema.list.map(s => s.slice()) }

  const publishPlan = (func, facts) => publishFunctionPlan(ctx, func, facts)
  // Whole-program SRoA passes as compact summaries: each pass collects its
  // per-function facts inside the analyze loop, while that function's plan
  // and body are hot, and decides at its original phase position from the
  // collected summaries alone. `optimize: { structInline/unionInline: false }`
  // disable a representation wholesale — the REFERENCE MODES for three-way
  // differentials (off / on / plain JS); with an empty registry every
  // consumer takes the plain path.
  const structInline = ctx.transform.optimize?.structInline !== false ? structInlinePass(programFacts) : null
  const unionInline = ctx.transform.optimize?.unionInline !== false ? unionInlinePass(programFacts) : null
  // Reachability precedes body analysis (M4): a function the frozen graph
  // does not reach is neither analyzed nor emitted. Unsupported syntax in
  // such a body still rejects, at prepare, before any of this runs.
  const { reachableForLowering } = programFacts.programIndex
  phase(profiler, 'analyzeFuncs', () => {
    for (const func of ctx.funcs.list) {
      if (func.raw || !reachableForLowering(func)) continue
      const facts = analyzeFuncForEmit(func, programFacts)
      publishPlan(func, facts)
      captureFuncInspect(func, facts, programFacts)
      if (structInline) structInline.collect(func)
      if (unionInline) unionInline.collect(func)
    }
  })
  // Runs once the per-function reps have settled (they are codegen truth) and
  // before any function is emitted.
  if (structInline)
    phase(profiler, 'structInline', () => structInline.finish())
  if (ctx.transform.optimize?.unionInline !== false) {
    if (unionInline) phase(profiler, 'unionInline', () => unionInline.finish())
    // Carrier-specialized clones (after the registry settles): verified
    // cursor-param functions get a raw-i32 `$union` sibling; sanctioned
    // callsites rewrite to it — no NaN-box crosses the call.
    // The clone's facts must derive under ITS sig (the pointer-ABI param
    // registration + reps seeding live in analyzeFuncForEmit) — re-run it
    // per clone rather than sharing the original's f64-sig facts.
    phase(profiler, 'unionClones', () => {
      for (const clone of specializeUnionCursorParams(programFacts)) {
        if (!reachableForLowering(clone)) continue
        const facts = analyzeFuncForEmit(clone, programFacts)
        publishPlan(clone, facts)
        captureFuncInspect(clone, facts, programFacts)
      }
    })
  }
  // Admission, for homogeneous and union cells alike, settles after analysis.
  // Both carriers need raw cursor storage to retain their packed layout.
  if (ctx.schema.inlineCellCursors.size || ctx.schema.inlineUnionCursors.size)
    for (const func of ctx.funcs.list) {
      if (func.raw || !reachableForLowering(func)) continue
      for (const registry of [ctx.schema.inlineCellCursors, ctx.schema.inlineUnionCursors]) {
        const cursors = registry.get(func.sig)
        if (cursors) unboxAdmittedCursors(ctx, functionPlanOf(ctx, func), func, cursors)
      }
    }
  // Every specialization producer has now run, including union-cursor clones.
  // Close the disjoint variant ID space before emission and prove each variant's
  // signature, parameter facts, and FunctionPlan were derived rather than shared.
  phase(profiler, 'finalizeVariantIdentities', () =>
    programFacts.programIndex.finalizeVariantIdentities(
      programFacts.paramReps, func => ctx.plans.functions.get(func)))
  // Concrete Wasm function IDs: one assignment of the final emission order,
  // freezing the registry list so no later writer reorders or grows it.
  // Emission and assembly ordering below read this order, not the registry.
  // Specialization added variants with their own records: refresh the census
  // while every body is still present (emission may release them).
  phase(profiler, 'frameEffectsRefresh', censusFrames)
  phase(profiler, 'finalizeConcreteFunctionIds', () =>
    programFacts.programIndex.finalizeConcreteFunctionIds())
  // Parameter-ABI ownership transfer: the lattice's settled rows move to
  // concrete-ID slots and the name-keyed key dies here, so no later reader
  // can consult the analysis index.
  phase(profiler, 'publishParameterAbi', () => {
    programFacts.programIndex.publishParameterAbi(programFacts.paramReps)
    const retiredParamRepsKey = 'paramReps'
    delete programFacts[retiredParamRepsKey]
    const retiredArrayRepsKey = 'arrayReps'
    delete programFacts[retiredArrayRepsKey]
  })
  // FeaturePlan freeze (.work/evidence.md §FeaturePlan freeze): every per-function
  // analyze pass has now run (analyzeFuncs + structInline/unionInline/unionClones
  // above) — this is the freeze point after which NO ctx.features key may change
  // (uniform, no exceptions; typedView — the one key that used to keep flipping
  // past this point — was reclassified onto ctx.linkDemand). Extends the
  // post-prepare SESSION+PROGRAM snapshot with ANALYSIS (currently empty);
  // compared at 'pre-assemble' below.
  if (DBG_INVARIANTS) assertCtxInvariants(ctx, 'post-analyze')
  // FunctionPlans now own every named-function fact needed by emission. Drop
  // the duplicate bodyFacts cache; any genuinely late consumer recomputes.
  clearBodyFacts()
  resetBindingUsesCache()
  // isReassigned memo window: emission is a pure projection of the frozen
  // post-analyze AST, so per-subtree assigned-name sets stay valid for the
  // whole stage (see the memo doc in ast.js).
  // Static locals (compile/fixed-memory.js): every owner's placements and the
  // parameters that hold them, settled before any function is emitted.
  planStaticLocals()
  const funcs = phase(profiler, 'emitFuncs', () => {
    const out = []
    const arrayGlobals = presentArrayGlobals()
    beginAssignedMemo()
    try {
      for (const func of programFacts.programIndex.concreteFunctionOrder()) {
        if (func.raw) out.push(emitFunc(func, null, programFacts, arrayGlobals))
        else if (!reachableForLowering(func)) continue
        else {
          const functionPlan = functionPlanOf(ctx, func)
          out.push(emitFunc(func, functionPlan, programFacts, arrayGlobals))
          retireFunctionPlan(ctx, func, functionPlan)
          invalidateBindingUsesCache(func.body)
        }
      }
    } finally { endAssignedMemo() }
    return out
  })
  funcs.push(...synthesizeBoundaryWrappers())

  const closureFuncs = []
  let compiledBodyCount = 0
  const compilePendingClosures = () => phase(profiler, 'emitClosures', () => {
    // Emitting a body may discover nested closures. Process stable batches:
    // every body known at batch entry is fully planned before any body in that
    // batch emits; newly discovered bodies become the next batch.
    // analyzeClosureBodyForEmit runs outside the isReassigned memo window;
    // only the pure emit half is bracketed.
    while (compiledBodyCount < (ctx.closure.bodies?.length || 0)) {
      const batchEnd = ctx.closure.bodies.length
      phase(profiler, 'analyzeClosures', () => {
        for (let i = compiledBodyCount; i < batchEnd; i++) analyzeClosureBodyForEmit(ctx.closure.bodies[i])
      })
      beginAssignedMemo()
      try {
        for (let i = compiledBodyCount; i < batchEnd; i++) {
          const cb = ctx.closure.bodies[i]
          const functionPlan = functionPlanOf(ctx, cb)
          closureFuncs.push(emitClosureBody(cb, functionPlan))
          retireFunctionPlan(ctx, cb, functionPlan)
          invalidateBindingUsesCache(cb.body)
        }
      } finally { endAssignedMemo() }
      compiledBodyCount = batchEnd
    }
  })

  // Imperative closure-TABLE PARAM lattice — early merge (dyn-closure-
  // tables.js scanImperativeClosureTableLatticeCandidates). Every named
  // function has now emitted (the map() just above), so every write
  // (register()-style `lookup[c] = fn`) and every read (`lookup[cc](...)`)
  // this candidate class permits has already recorded its evidence — but
  // NONE of the closure bodies those writes created have COMPILED yet
  // (compilePendingClosures' first flush is the very next line). This is the
  // one window where merging is both sound (every occurrence the safety scan
  // allows is confined to functions that already emitted) and useful (still
  // before the bodies it targets compile). Module-scope-touching candidates
  // are excluded from imperativeClosureTableEarlyMergeable up front — see
  // that scan's own doc.
  if (ctx.scope.imperativeClosureTableEarlyMergeable?.size)
    for (const name of ctx.scope.imperativeClosureTableEarlyMergeable) {
      const members = ctx.scope.imperativeClosureTableMembers?.get(name)
      if (members?.length) resolveClosureTableParamLattice(name, members)
    }

  compilePendingClosures()

  // `wasm:js-string` imports — drained from `ctx.core.jsstring`, one
  // `(import …)` per builtin referenced by emitted code. Engines with
  // js-string-builtins support intercept the namespace; engines without
  // fall back to JS-side polyfills wired in interop.js. The import nodes
  // precede user imports so the host providing them sees them first.
  const jssImports = []
  if (ctx.core.jsstring?.size) {
    for (const name of ctx.core.jsstring) {
      const sig = JSS_IMPORT_SIGS[name]
      if (!sig) continue  // unknown builtin — silently skip (defensive)
      const funcNode = ['func', `$__jss_${name}`,
        ...sig.params.map(t => ['param', t]),
        ['result', sig.result],
      ]
      jssImports.push(['import', '"wasm:js-string"', `"${name}"`, funcNode])
      ctx.module.callsNothing.add(funcNode[1])   // the engine's own: no export is called from it
    }
  }

  // Build module sections — named slots, assembled at the end (no index bookkeeping)
  const sec = {
    extStdlib: [],  // external stdlib (imports that must precede all other imports)
    imports: [...jssImports, ...ctx.module.imports],
    types: [],      // function types for call_indirect
    memory: [],     // memory declaration
    data: [],       // data segment (filled after emit)
    tags: [],       // error tags + related exports
    table: [],      // function table (at most one)
    globals: [],    // globals (filled after __start)
    funcs: [],      // closure funcs + regular funcs
    elem: [],       // element section (table init)
    start: [],      // __start func + start directive
    stdlib: [],     // stdlib functions
    customs: [],    // custom sections + exports
  }
  // Uniform closure convention: (env f64, argc i32, a0..a{W-1} f64) → f64.
  // argc = actual arg count passed; missing slots padded with UNDEF_NAN at caller.
  // Rest-param bodies pack slots a[fixedParams..argc-1] into their rest array.
  // W is the program's need (plan/scope.js resolveClosureWidth): at most
  // MAX_CLOSURE_ARITY unless a closure has more slots to fill.
  // Bare truthy, not `.size`: `ctx.closure.types` existing means `fn` loaded
  // for SOME real reason — not only literal closure minting, but any use of
  // ctx.closure.call (generic dynamic dispatch that COULD invoke a
  // closure-shaped value at runtime, even one this specific program never
  // literally constructs) also needs `$ftN` for its call_indirect. A `.size`
  // gate here (this session's first attempt) undercounted that second case —
  // regressed 71 native tests with "'ftN' is not in scope" (any compile whose
  // ONLY closure-shaped code is a generic-dispatch call_indirect, never a
  // literal `=>` reaching ctx.closure.mint). The REAL fix for eager-load's
  // "fn loaded but never actually needed" divergence lives downstream, in
  // finalizeClosureTable (src/wat/assemble.js): its own `indirectUsed` scan
  // is the authoritative, later check (real call_indirect usage in the
  // ACTUALLY-COMPILED, reachability-resolved output) — its `else` branch
  // already strips this exact `$ftN` type back out (`sec.types = sec.types.
  // filter(...)`) whenever indirectUsed is false, regardless of whether it
  // was pushed here. That authoritative scan is what needed fixing (see its
  // own doc — it used to scan EVERY ever-registered stdlib template instead
  // of only reachable ones); this push staying unconditional-on-module-load
  // was never the bug.
  if (ctx.closure.types) {
    const params = [['param', 'f64'], ['param', 'i32']] // env + argc
    for (let i = 0; i < (ctx.closure.width ?? MAX_CLOSURE_ARITY); i++) params.push(['param', 'f64'])
    if (ctx.closure.receiver) params.push(['param', 'f64'])
    sec.types.push(['type', `$ftN`, ['func', ...params, ['result', 'f64']]])
  }

  // Memory section deferred — emitted after resolveIncludes() when __alloc is needed

  if (ctx.closure.table?.length)
    sec.table.push(['table', ...closureTableExport(), ctx.closure.table.length, 'funcref'])

  sec.funcs.push(...closureFuncs, ...funcs)

  // The WASI command (`_start`: init, the program's own `_start`, its timers) and the
  // reactor `_initialize` are target legalization (src/optimize/watr-tail.js
  // legalizeForTarget), on the fully assembled `['module', …]` tree: the "Named export
  // aliases" loop below emits an aliased `_start`'s natural entry, which it rewrites.

  if (ctx.closure.table?.length)
    sec.elem.push(['elem', ['i32.const', 0], 'func', ...ctx.closure.table.map(n => `$${n}`)])

  phase(profiler, 'buildStart', () => buildStartFn(ast, sec, closureFuncs, compilePendingClosures))
  // Every function has emitted: a string a binding builds is read sealed wherever the read could keep it.
  if (buildsOn()) sealBuilds([...sec.funcs, ...sec.start], inc)
  // Only emitted closures can reach the host. Prepared but inactive readers
  // may have escaped summary IDs without materializing any callable value.
  // Module initialization can mint the first closure, so decide after it emits.
  // (a table entry the summary never saw counts as escaped)
  const escapes = (name) => { const id = ctx.closure.summaryId?.get(name); return id === undefined || ctx.summary.escaped.has(id) }
  if (ctx.summary?.escaped?.size && ctx.core.stdlib.__call_closure && ctx.closure.table?.some(escapes)) inc('__call_closure')

  // dyn-closure-tables.js: every function AND module init has now emitted, so
  // callSites/paramClosureDefaults/directReturnClosures are complete — resolve
  // each candidate table's write family and (if monomorphic) hand it to
  // devirtConstFnArrayCalls via ctx.scope.constFnArrays, same as a const array.
  if ((ctx.transform.optFlags & OPTF.devirtClosureTables)) phase(profiler, 'resolveDynFnTables', () => resolveDynFnTables(programFacts))

  // Host globals (globalThis/process/WebAssembly/…) referenced as values are
  // recorded in ctx.core.hostGlobals during emit; register them as env imports
  // now (assembly owns ctx.module.imports). Drained after buildStartFn so a
  // host global first used in a top-level statement (emitted into __start) is
  // captured; syncImports below merges them into sec.imports.
  for (const name of ctx.core.hostGlobals) {
    ctx.module.imports.push(['import', '"env"', `"${name}"`, ['global', `$${name}`, 'i64']])
    // Host references cross the JS↔wasm boundary as raw i64 NaN-box carriers.
    // Register that REPRESENTATION type alongside the import: optimizeModule's
    // promoteGlobals consumes globalTypes, and treating this slot as the
    // source-level f64 value would emit `(local f64) (local.set … global.get i64)`.
    ctx.scope.globalTypes.set(name, 'i64')
  }
  // A global the program names without declaring it: the host's of that name,
  // or the absent marker where it has none (interop.js, module/web.js).
  for (const name of ctx.core.hostFree) {
    ctx.module.imports.push(['import', '"global"', `"${name}"`, ['global', `$__hg_${name}`, 'i64']])
    ctx.scope.globalTypes.set(`__hg_${name}`, 'i64')
  }

  syncImports(sec)

  if (ctx.transform.optimize?.devirtClosureCalls) devirtClosureCalls(sec, !!ctx.transform.optimize.callClosureFamilies)
  if (ctx.memory.fixed) closureCallSlots(sec)
  dedupClosureBodies(closureFuncs, sec)

  finalizeClosureTable(sec)

  buildInternTable()

  // FeaturePlan freeze (.work/evidence.md §FeaturePlan freeze): emission is done —
  // asserts ctx.features' SESSION+PROGRAM+ANALYSIS strata are present and unchanged
  // since their post-prepare/post-analyze snapshots, right before pullStdlib's
  // resolveIncludes() starts reading the DEMAND stratum (module template factories
  // + deps lambdas).
  if (DBG_INVARIANTS) assertCtxInvariants(ctx, 'pre-assemble')

  // Snapshot export metadata before stdlib realization mutates module sections.
  const lateRest = []
  const lateExt = []
  const lateI64 = []
  const lateHostAbi = []
  const lateNamedExports = []
  for (const f of programFacts.programIndex.concreteFunctionOrder()) {
    if (isExported(f) && f.rest) {
      const fixed = f.sig.params.length - 1
      for (const exportName of exportNamesOf(f.name)) lateRest.push({ name: exportName, fixed })
    }
    if (isExported(f) && isBoundaryWrapped(f) && f._exportExtParams) {
      const p = []
      const d = {}
      f._exportExtParams.forEach((b, i) => {
        if (!b) return
        p.push(i)
        if (typeof b === 'object' && b.def != null) d[String(i)] = b.def
      })
      if (p.length) {
        const hasDefaults = Object.keys(d).length > 0
        for (const exportName of exportNamesOf(f.name))
          lateExt.push(hasDefaults ? { name: exportName, p, d } : { name: exportName, p })
      }
    }
    if (isExported(f) && isBoundaryWrapped(f) && f._exportI64) {
      const { p, r, m, t, k, s, g } = f._exportI64
      // `v`: the hidden exports of the same body with other slot kinds
      // (narrow/param-abi.js mintKindVariants), for the host to choose from.
      const v = f.boundaryVariants?.length ? f.boundaryVariants.map(x => x.exportName) : null
      for (const exportName of exportNamesOf(f.name))
        lateI64.push({ name: exportName, p, ...(m ? { m } : r ? { r } : {}), ...(t ? { t } : {}), ...(k ? { k } : {}), ...(s ? { s } : {}), ...(g ? { g } : {}), ...(v ? { v } : {}) })
    }
    if (isExported(f)) {
      const tag = []
      const val = []
      const skip = []
      // The shared census follows default expressions and captured uses too.
      // A write also keeps the slot conservative; only absent uses are ignored.
      const uses = scanBindingUses([';', frameNode(f)], new Set(f.sig.params.map(p => p.name)))
      for (let i = 0; i < f.sig.params.length; i++) {
        if (!uses.has(f.sig.params[i].name)) skip.push(i)
        if (!hostBoxesParam(f, i)) continue
        tag.push(i)
        const p = f.sig.params[i]
        if (!p.rest && takesBigint(f, p.name) && paramValueOnly(frameNode(f), p.name)) val.push(i)
      }
      if (tag.length || skip.length) for (const exportName of exportNamesOf(f.name))
        lateHostAbi.push({ name: exportName, ...(tag.length ? { tag } : {}), ...(val.length ? { val } : {}), ...(skip.length ? { skip } : {}) })
    }
  }
  for (const [name, val] of Object.entries(ctx.funcs.exports)) {
    if (val === true) {
      if (ctx.scope.userGlobals?.has(name)) lateNamedExports.push(['export', `"${name}"`, ['global', `$${name}`]])
      continue
    }
    if (typeof val !== 'string') continue
    const func = programFacts.programIndex.concreteFunctionOrder().find(f => f.name === val)
    if (func) lateNamedExports.push(['export', `"${name}"`, ['func', `$${isBoundaryWrapped(func) ? val + '$exp' : val}`]])
    else if (ctx.scope.globals.has(val)) lateNamedExports.push(['export', `"${name}"`, ['global', `$${val}`]])
  }
  // Every export can return allocated storage. Arguments copied by the host
  // additionally need release even when the function itself allocates nothing.
  const exportInner = new Map(), copiedArgs = new Set()
  for (const f of programFacts.programIndex.concreteFunctionOrder())
    if (isExported(f)) for (const exportName of exportNamesOf(f.name)) {
      exportInner.set(exportName, `$${f.name}`)
      if (f._exportI64?.p?.length || f.rest) copiedArgs.add(exportName)
    }
  const lateFacts = {
    exportInner, copiedArgs,
    rest: lateRest,
    ext: lateExt,
    i64: lateI64,
    hostAbi: lateHostAbi,
    namedExports: lateNamedExports,
    // the program's functions, not the compiler's `jz:` modules' (sig.std): at O0, which keeps the
    // program's unreached functions for debugging, a module function nothing reaches goes as the
    // runtime's do
    userFuncs: new Set(programFacts.programIndex.concreteFunctionOrder().filter(f => !f.sig?.std).map(f => `$${f.name}`)),
    errorSidEntries: [...ctx.schema.errorSidEntries()],
  }

  phase(profiler, 'pullStdlib', () => pullStdlib(sec))
  // The host last-error channel follows the source: a `throw` in a function
  // that reachability never lowered still declares and exports it.
  if (programFacts.hasThrow) ctx.runtime.throws = ctx.runtime.userThrows = true
  ensureThrowRuntime(sec)
  lateFacts.errorSidEntries = [...ctx.schema.errorSidEntries()]
  if (DBG_INVARIANTS) assertLayoutIds(ctx)

  stripStaticDataPrefix(sec)

  phase(profiler, 'optimizeModule', () => optimizeModule(sec, profiler))
  if (ctx.transform.helperCallsites) instrumentHelperCallsites([...sec.funcs, ...sec.stdlib, ...sec.start])

  // Fold constant `__start` global inits into immutable inline decls (drops the
  // store, and `__start` with it when that empties it). Runs HERE — after
  // stripStaticDataPrefix and optimizeModule — so any data-segment offset a hoisted
  // pointer carries is already in its final, shifted form (hoisting earlier would
  // freeze a pre-strip offset the shift pass never revisits in the global decl).
  hoistConstGlobalInits(sec)

  // Standalone alloc:false has no JS allocator to synchronize, so its internal
  // bump pointer is not part of the host ABI. A module that asks the host for
  // values (a property, a method's result) is handed strings and arrays by it,
  // which the host writes at the heap's top: there the top stays the host's to
  // read, or it would write them where the module allocates.
  if (ctx.transform.alloc === false && !ctx.core.extImports?.size) {
    const heap = ctx.scope.globals.get('__heap')
    if (heap) heap.export = null
  }

  // Populate globals (after __start — const folding may update declarations).
  // Records build IR directly — no WAT-text parse-back.
  // The wasm type comes from globalTypes (the canonical name→type map declGlobal
  // maintains alongside the entry), falling back to the entry's own `.type`. They
  // are normally identical, but a global whose entry object is later rebuilt (e.g.
  // hoistConstGlobalInits' `{...g, …}` spread) must not depend on that rebuild
  // preserving `.type` — globalTypes is the stable source, so an entry that lost
  // its `.type` still emits a well-typed `(global …)` rather than `(undefined.const)`.
  sec.globals.push(...[...ctx.scope.globals].filter(([, g]) => g).map(([n, g]) => {
    const ty = ctx.scope.globalTypes.get(n) ?? g.type
    return ['global', `$${n}`,
      ...(g.export ? [['export', `"${g.export}"`]] : []),
      g.mut ? ['mut', ty] : ty,
      Array.isArray(g.init) ? g.init : [`${ty}.const`, g.init]]
  }))

  // Drop the lazy conversion tables (EL decimal→f64, Ryū float→decimal) whose owner
  // functions no live code calls — must run after sec.globals/funcs are final (exact
  // reachability) and before the data segment below serializes ctx.runtime.data.
  stripDeadLazyTables(sec, lateFacts.namedExports)

  // Reclaim the trailing run of any OTHER coarsely-interned data (buildStartFn's
  // whole-schema-list table, a stdlib thunk's own string constants — see
  // stripDeadInternedSpans' own doc) that the same exact, final reachability
  // proves dead. Runs after stripDeadLazyTables so a dead lazy table doesn't
  // masquerade as the "true tail" this pass's contiguity check relies on.
  stripDeadInternedSpans(sec, lateFacts.namedExports)

  // Data segments (after emit — string literals append to ctx.runtime.data / strPool during emit)
  // Active segment at address 0 — skipped for shared memory (would collide across modules)
  const escBytes = (s) => {
    let esc = ''
    for (let i = 0; i < s.length; i++) {
      const c = s[i]
      if (c >= 32 && c < 127 && c !== 34 && c !== 92) esc += String.fromCharCode(c)
      else esc += '\\' + c.toString(16).padStart(2, '0')
    }
    return esc
  }
  // Module-defined memory is zero-initialized, so a long zero run inside the
  // segment (static typed storage's payload) ships as a gap between segments
  // at every optimize level, not only where watr's packer runs.
  if (dataLen() && !ctx.memory.shared) {
    const data = dataBytes()
    const GAP = 32
    let at = 0
    while (at < data.length) {
      let end = at, zeros = 0
      for (let i = at; i < data.length; i++) {
        if (data[i] === 0) { if (++zeros === GAP) { end = i + 1 - GAP; break } }
        else zeros = 0
        end = i + 1
      }
      if (end > at) sec.data.push(['data', ['i32.const', at], '"' + escBytes(data.slice(at, end)) + '"'])
      at = end
      while (at < data.length && data[at] === 0) at++
    }
  }
  // Shared memory: no active segment at 0 (instances would collide) — ship the
  // static region (static strings + lazy conversion tables) as a PASSIVE segment,
  // memory.init it into __alloc'd space at start, and rebase its consumers:
  // $__staticBase for __static_str, plus each surviving table global (their
  // declared inits hold offsets WITHIN the region — see injectTable/strip).
  else if (dataLen() && ctx.memory.shared && ctx.scope.globals.has('__staticBase')) {
    const len = dataLen()
    sec.data.push(['data', '$__staticData', '"' + escBytes(dataBytes()) + '"'])
    const inits = [
      ['global.set', '$__staticBase', ['call', '$__alloc', ['i32.const', len]]],
      ['memory.init', '$__staticData', ['global.get', '$__staticBase'], ['i32.const', 0], ['i32.const', len]],
      ['data.drop', '$__staticData'],
      ...(ctx.runtime.lazySpans || []).map(t => ['global.set', `$${t.global}`,
        ['i32.add', ['global.get', '$__staticBase'], ['i32.const', ctx.scope.globals.get(t.global)?.init || 0]]]),
    ]
    let startFn = sec.start.find(n => Array.isArray(n) && n[0] === 'func' && n[1] === '$__start')
    if (!startFn) sec.start.push(startFn = ['func', '$__start'], ['start', '$__start'])
    // insert after the local decls, before any init code (module init may stringify)
    let at = 2
    while (at < startFn.length && Array.isArray(startFn[at]) && startFn[at][0] === 'local') at++
    startFn.splice(at, 0, ...inits)
  }
  // Passive segment for shared-memory string literals (copied via memory.init at runtime)
  if (strPoolLen())
    sec.data.push(['data', '$__strPool', '"' + escBytes(strPoolBytes()) + '"'])

  // Interned Symbol identities name the same host registry entry on every instance.
  // Fresh identities share the exported counter with host argument marshaling.
  if (ctx.runtime.atom?.table.size)
    sec.customs.push(['@custom', '"jz:symbols"', `"${JSON.stringify([...ctx.runtime.atom.table]).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`])
  // A fresh identity's description slots: their bit count, then each slot's literal (module/symbol.js)
  if (ctx.scope.globals.has('__symbol_id')) {
    const slots = [symbolSlotBits(ctx.runtime.atom.slots.size), null]
    for (const [text, slot] of ctx.runtime.atom.slots) slots[slot] = text
    sec.customs.push(['@custom', '"jz:symbol-slots"', `"${JSON.stringify(slots).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`])
  }

  // Custom section: rest params for exported functions (JS-side wrapping).
  // Entry per JS-visible export name (not per internal func name) — host's
  // interop.js wrap() keys by export name. Aliased re-export
  // (`function foo (...rest); export { foo as bar }`) needs `bar` in the
  // list; otherwise JS pads the missing args with UNDEF_NAN and the
  // VAL.ARRAY narrow path reads i32 at `__ptr_offset(UNDEF_NAN) - 8`, hitting
  // OOB instead of the polymorphic length-check fallback's tag-aware return-0.
  const restParamFuncs = lateFacts.rest
  if (restParamFuncs.length)
    sec.customs.push(['@custom', '"jz:rest"', `"${JSON.stringify(restParamFuncs).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`])

  // Custom section: per-export externref param positions. interop.js reads
  // this to pass JS arguments straight through at those positions (no
  // `mem.wrapVal`, no SSO encoding). Format: { name, p, d? } where p lists
  // 0-based externref param indices and d (optional) is a map idx→default
  // string for jsstring-carrier params whose default-substitution happens
  // JS-side. Empty list emits nothing.
  const extExports = lateFacts.ext
  if (extExports.length)
    sec.customs.push(['@custom', '"jz:extparam"', `"${JSON.stringify(extExports).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`])

  // jz:i64exp — per-export i64 carrier map (NaN-canonicalization dodging).
  // `{name, p:[i64 param indices], r:1? | m:N?}`: `p` lists params interop
  // passes as BigInt; `r` marks a single result for generic tagged decode;
  // `m` marks an N-lane multi-value result. Pure-numeric single-result
  // exports emit no entry. A proven raw BigInt result is i64 but unmarked.
  // Written under every JS-visible alias, like jz:extparam. Each shape is built as a direct
  // literal (no spread) — the self-compile kernel's fixed schemas don't enumerate post-hoc keys.
  const i64Exports = lateFacts.i64
  if (i64Exports.length)
    sec.customs.push(['@custom', '"jz:i64exp"', `"${JSON.stringify(i64Exports).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`])

  // jz:hostabi, what an export's slots take of the host's BigInts, by position (compile/bigint-params.js
  // hostBoxesParam). `tag`: the slots that take one, in a box interop.js makes: any that takes a value of any kind, in a
  // program that holds BigInts; a rest parameter's stands for the elements. A BigInt at any other slot is refused. `val`:
  // the `tag` slots whose function uses the parameter as one that may be a BigInt (takesBigint) and reads it only as a
  // scalar value (paramValueOnly: typeof, arithmetic, comparison, unary, a value constructor's argument, a template's
  // piece, a condition, and let/const copies used the same way; never a receiver, a callee, another call's argument, a
  // container's element, a stored or returned value; a capturing closure is held to the same rule). The i64 lane has one
  // BigInt type for a handle the module minted and a plain value, and interop.js takes for a handle what names a place
  // of the module's (isHandle there): at a `val` slot every BigInt is a value, whatever its bits spell.
  // `skip`: the slots the complete frame never reads, which cross unconverted, undefined kept for a default.
  const hostAbiExports = lateFacts.hostAbi
  if (hostAbiExports.length)
    sec.customs.push(['@custom', '"jz:hostabi"', `"${JSON.stringify(hostAbiExports).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`])

  // jz:bigint: BigInts take any size (module/number/wide.js), so the host reads a payload that is no value of its own
  if (ctx.features.wideBigint) sec.customs.push(['@custom', '"jz:bigint"', '"any"'])

  // jz:class: each class the host holds, which interop builds a constructor (or
  // a prototype) of handles from: its export, name, tag, layout, base, and its
  // members' and statics' keys (class-dispatch.js synthesizeClassExports).
  const hostClasses = hostClassTable()
  if (hostClasses)
    sec.customs.push(['@custom', '"jz:class"', `"${JSON.stringify(hostClasses).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`])

  // jz:values: the exports of value bindings, each a function returning the
  // binding's current value (prepare defineValueExports): interop reads it as
  // an accessor of the exports object, a live binding the host cannot write.
  if (ctx.funcs.valueExports?.size)
    sec.customs.push(['@custom', '"jz:values"', `"${JSON.stringify([...ctx.funcs.valueExports]).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`])

  // Named export aliases: export { name } or export { source as alias }. A `_start`
  // alias under host:'wasi' emits its natural entry here too — legalizeForTarget (TargetProfile
  // stage, src/optimize/watr-tail.js) calls it from the command afterward, keyed off this
  // same customs entry shape.
  sec.customs.push(...lateFacts.namedExports)

  // The module assembles here in section order with the functions in
  // emission order (runtime, user, start); link (src/link) runs the
  // whole-module passes on the tape: treeshake, the schema and error-class
  // sections, the throw-runtime prune, the call-count function order, the
  // local-name suffix strip and the constant pool.
  const startFn = sec.start.find(n => n[0] === 'func')
  const startDir = sec.start.find(n => n[0] === 'start')
  const module = ['module',
    ...sec.extStdlib, ...sec.imports, ...sec.types, ...sec.memory, ...sec.data,
    ...sec.tags, ...sec.table, ...sec.globals, ...sec.stdlib, ...sec.funcs, ...(startFn ? [startFn] : []),
    ...sec.elem, ...(startDir ? [startDir] : []), ...sec.customs,
  ]
  // A function's record allows an arena rewind when it returns one scalar
  // that is not a pointer (a boxed f64 result must be a number) and lets no
  // allocation escape its frame (analyze/frame-effects.js: no heap value
  // stored into outer storage, no growth of an outer container, no unknown
  // or host callee); link decides the rest from the body. Parameters are
  // fine: they exist before the call, and a store through one is an escape
  // the census counts. `unsafe` names every function whose frame lets an
  // allocation escape, so a caller cannot rewind over a call to it.
  // Threads sharing one heap pointer (sharedMemory) cannot rewind: one thread's
  // restore would discard every other thread's allocations.
  // `unsafe`: the frames no call of which restores, nor a caller's that calls
  // them on every call; `keeps`: those whose own frame never restores, a
  // caller's may; `conditional`: those that run code lowering the escape flag,
  // and the first reason; `entry`: those with an escape the emitter flagged at
  // no node (a site it never emitted through its dispatch, a body the census
  // never walked), where link lowers the flag as the frame is entered.
  const rewindable = new Map(), numberResult = new Set(), asked = new Set(), unsafe = new Set(), keeps = new Map(), conditional = new Map(), entry = new Set()
  // A heap result permits restoring only when it predates the frame. Tuple
  // lanes are boxed element carriers and each must pass that same check.
  // This address test needs no reachability walk: flagged stores still decide
  // whether anything besides the result keeps the frame.
  const rewindBy = (name, frame, results, plain, number, kind, exported) => {
    const ty = results[0], one = results.length === 1
    // (an export keeps its frame: the host, which copies the result, releases by it)
    if (frame.madeResult && one && !exported) return ctx.transform.whyNotRewind?.(name, 'result: made in the frame on every return')
    if (one && plain && (ty === 'i32' || ty === 'f64' && (number || holdsNoHeap(kind)))) rewindable.set(name, ty)
    // (a result the function found: what the question would answer the flag already holds)
    else if (frame.foundResult && one && (ty === 'i32' || ty === 'f64')) rewindable.set(name, ty)
    else if (ctx.transform.optimize?.arenaRewind !== false && results.length && (one ? ty === 'i32' || ty === 'f64' : results.every(t => t === 'f64'))) {
      rewindable.set(name, one ? ty : results)
      asked.add(name)
    }
    else if (one && plain && ty === 'f64' && (tagsOf(kind ?? 0) & bitOf(K.NUMBER)) !== 0) { rewindable.set(name, ty); numberResult.add(name) }
    else ctx.transform.whyNotRewind?.(name, 'result: may hold a heap value')
  }
  const unflagged = (sites) => sites != null && [...sites].some(n => !ctx.plans.instrumented?.has(n))
  // Closures of one text are one body by now: what the census says of any of them it says of the body.
  const closureBody = (name) => `$${ctx.closure.merged?.get(name) ?? name}`
  for (const [name, id] of ctx.closure.summaryId ?? [])
    if (id === undefined || !ctx.plans.closureSites?.has(id) || ctx.plans.closureUnsited?.has(id) || unflagged(ctx.plans.closureSites.get(id))) {
      unsafe.add(closureBody(name)); entry.add(closureBody(name))
      ctx.transform.whyNotRewind?.(`$${name}`, 'escape at entry: ' + (id === undefined ? 'no summary id' : !ctx.plans.closureSites?.has(id) ? 'no census' : ctx.plans.closureUnsited?.has(id) ? 'an escape at no node' : 'a site left unflagged: ' + JSON.stringify([...ctx.plans.closureSites.get(id)].find(n => !ctx.plans.instrumented?.has(n)) ?? null).slice(0, 160)))
    }
  // A function the frozen graph does not reach is neither analyzed nor
  // emitted (one spliced into its every caller): no frame, and no report.
  for (const f of ctx.funcs.list) {
    if (f.raw || ctx.memory.atomic || !reachableForLowering(f)) continue
    const frame = f.frame
    if (frame == null || frame.unsited || unflagged(frame.sites)) {
      unsafe.add(`$${f.name}`); entry.add(`$${f.name}`)
      ctx.transform.whyNotRewind?.(`$${f.name}`, 'escape: ' + (frame == null ? 'no census' : frame.unsited ? frame.why : 'a site left unflagged: ' + JSON.stringify([...frame.sites].find(n => !ctx.plans.instrumented?.has(n)) ?? null).slice(0, 160)))
      continue
    }
    if (frame.arenaUnsafe) { unsafe.add(`$${f.name}`); ctx.transform.whyNotRewind?.(`$${f.name}`, 'escape: ' + frame.why); continue }
    // A frame every call of which writes what it made into older storage
    // restores nothing by itself; the one a host calls is the outermost, and
    // keeps what its escapes reach (module/core/reach.js): it reads the flag.
    if (frame.keeps && !(reachOn() && isExported(f))) { keeps.set(`$${f.name}`, frame.keepsWhy); ctx.transform.whyNotRewind?.(`$${f.name}`, 'escape: ' + frame.keepsWhy); continue }
    if (frame.keeps) conditional.set(`$${f.name}`, frame.keepsWhy)
    else if (frame.flagged) conditional.set(`$${f.name}`, frame.siteWhy ?? 'an escape')
    rewindBy(`$${f.name}`, frame, f.sig.results, f.sig.ptrKind == null, f.valResult === VAL.NUMBER, ctx.summary?.resultOf(f.name), isExported(f))
  }
  // A closure's frame, by its own facts: every escape of it a site flagged where it runs. It takes one where
  // its result is no storage of its own for certain: the question a function's frame asks of any other result
  // costs a program of closures more (a parser's 3%) than the garbage its callers' frames and loops would free.
  // A body several closures share takes one where each of them would: `(...a) => f.apply(null, a)` over a function
  // that counts, and over one that makes an array.
  const frameless = new Set(), framed = new Map()
  for (const [name, id] of ctx.closure.summaryId ?? []) {
    const body = closureBody(name), frame = id === undefined ? undefined : ctx.plans.closureFrames?.get(id)
    const keeps = frame === undefined || ctx.memory.atomic || frame.lent || entry.has(body) || frame.arenaUnsafe || frame.keeps
    if (keeps || !frame.foundResult && !holdsNoHeap(ctx.summary?.closureResultOf(id))) {
      frameless.add(body)
      if (!keeps) ctx.transform.whyNotRewind?.(`$${name}`, 'result: may be storage the closure made')
    } else if (frame.flagged || !framed.has(body)) framed.set(body, frame)
  }
  for (const [body, frame] of framed) if (!frameless.has(body)) {
    if (frame.flagged) conditional.set(body, frame.siteWhy ?? 'an escape')
    rewindable.set(body, 'f64')
  }
  // An export that keeps memory on every call, read off the rewind's verdict
  // (optimize/arena-rewind.js): it allocates and is not rewound, or the host's
  // copies of its array arguments (`boxed`) cannot be released. A heap result
  // has its own advisory (plan/advise.js heap-return).
  function adviseKept(rewindable, boxed) {
    return ({ releasable, rewound, allocates, why }) => {
      for (const f of programFacts.programIndex.concreteFunctionOrder()) {
        if (!isExported(f) || f.raw || f.boundaryOrigin) continue
        const inner = `$${f.name}`
        const escapes = f.frame?.arenaUnsafe || f.frame?.keeps
        if (!rewindable.has(inner) && !escapes) continue   // a heap result
        // a frame that walks from what it stored (module/core/reach.js) keeps that much on every call
        const walked = !!f.frame?.keeps && rewound.has(inner)
        // a releasable frame that is not rewound gives its call back through the host's wrapper
        const held = allocates(inner) && (!rewound.has(inner) && !releasable.has(inner) || walked), copies = boxed.has(exportNamesOf(f.name)[0]) && !releasable.has(inner)
        if (!held && !copies) continue
        const reason = f.frame?.arenaUnsafe ? f.frame.why : f.frame?.keeps ? f.frame.keepsWhy : why(inner) ?? 'its result may hold a heap value'
        const kept = walked ? 'what it stores' : 'what it allocates'
        const what = held && copies ? `${kept} and the copies the host makes of its arguments` : held ? kept : 'the copies the host makes of its arguments'
        for (const name of exportNamesOf(f.name))
          warn('heap-per-call', `export '${name}' keeps ${what} on every call (${reason}): memory grows with each call; call memory.reset() between batches from the host`, { fn: f.name, reason }, f.body?.loc)
      }
    }
  }
  // A loop whose rounds leave what they make, read off the same verdict: the census gave it no release,
  // or the emitted code could not keep the one it gave. (A loop an async function's steps run in is no code of the program's.)
  const adviseLoop = (inner, loc) => {
    const fn = inner.slice(1)
    if (loc !== NOWHERE) warn('heap-loop', `'${fn}' makes values in a loop that gives none of them back: memory grows with its rounds; call memory.reset() between batches from the host`, { fn }, loc)
  }
  // The closures a resolved call may run, by emitted name: link reads them as
  // the targets of the indirect calls such calls compile to. A closure whose
  // body the summary never saw (one cloned after it ran) may be any of them.
  const closureNames = new Set(), closuresById = new Map(), unseenClosures = []
  for (const [name, id] of ctx.closure.summaryId ?? []) {
    closureNames.add(`$${name}`)
    if (id === undefined) unseenClosures.push(`$${name}`)
    else (closuresById.get(id) ?? closuresById.set(id, []).get(id)).push(`$${name}`)
  }
  const closuresOf = (ids) => { const out = new Set(unseenClosures); for (const id of ids) for (const n of closuresById.get(id) ?? []) out.add(n); return out }
  const closureTargets = new Map()
  for (const f of ctx.funcs.list) if (f.frame?.closures?.size) closureTargets.set(`$${f.name}`, closuresOf(f.frame.closures))
  for (const [name, id] of ctx.closure.summaryId ?? []) {
    const calls = id === undefined ? null : ctx.plans.closureCalls?.get(id)
    if (calls?.size) closureTargets.set(`$${name}`, closuresOf(calls))
  }
  // Snapshot the settled field contract before handing plain data to link.
  // Numeric refinements are part of this boundary too, not just value kinds.
  const fieldTags = [0, FIELD.NUMBER, 1 << PTR.STRING, FIELD.BOOL, 1 << PTR.BIGINT,
    FIELD.NULLISH, 1 << PTR.TYPED, 1 << PTR.ARRAY, 1 << PTR.OBJECT,
    1 << PTR.CLOSURE, 1 << PTR.MAP, 1 << PTR.SET, 0, 0, 1 << PTR.HASH,
    1 << PTR.BUFFER, FIELD.NULLISH]
  const fieldContracts = ctx.schema.list.map((props, sid) => props.map((prop, i) => {
    const k = ctx.summary?.fieldKind(sid, prop) ?? 0
    let mask = 0
    for (let tag = 1; tag < fieldTags.length; tag++) if (hasTag(k, tag)) mask |= fieldTags[tag]
    const tag = tagOf(k), param = paramOf(k)
    const detail = (tag === K.TYPED || tag === K.OBJECT) && param !== UNKNOWN ? param : -1
    // (4: a BigInt in its bits, which the host reads and writes as they are)
    const rung = ctx.schema.slotRungs.get(sid)?.[i] ?? 0
    const integer = ctx.schema.slotBits(sid, prop) ? 4 : rung === WORD ? 2 : rung ? 1 : 0
    return [k && k !== ANY ? mask : FIELD.ANY, detail, integer]
  }))
  return { module, link: {
    optimize: ctx.transform.optimize,
    userFuncs: lateFacts.userFuncs, userGlobals: ctx.scope.userGlobals,
    rewindable, numberResult, asked, unsafe, heapAddr: ctx.memory.shared ? HEAP.PTR_ADDR : null, exportInner: lateFacts.exportInner, copiedArgs: lateFacts.copiedArgs,
    // The exports a boundary section names: the host converts a lane of theirs, decodes their
    // result or leaves a slot unasked, and hands none of them out as it is (link/sections.js rawExports).
    marshalled: new Set([...lateFacts.rest, ...lateFacts.ext, ...lateFacts.i64, ...lateFacts.hostAbi].map(e => e.name)),
    // Module bindings that never hold a heap value, a function namespace's
    // flattened property among them (plan/scope.js): a write to one strands nothing.
    scalarGlobals: new Set([...ctx.scope.globals.keys()].filter(g => holdsNoHeap(ctx.summary?.kindOfExpr(g))).map(g => `$${g}`)),
    adviseKept: ctx.warnings && ctx.transform.alloc !== false ? adviseKept(rewindable, lateFacts.copiedArgs) : null,
    adviseLoop: ctx.warnings && ctx.transform.alloc !== false ? adviseLoop : null,
    closureTargets, closureNames, conditional, keeps, entry, keepsNothing: ctx.module.keepsNothing,
    exported: new Set(ctx.funcs.list.filter(f => isExported(f)).map(f => `$${f.name}`)),
    censused: new Set([...ctx.funcs.list.filter(f => f.frame).map(f => `$${f.name}`),
      ...[...ctx.closure.summaryId ?? []].filter(([, id]) => id !== undefined && ctx.plans.closureSites?.has(id)).map(([name]) => `$${name}`)]),
    report: ctx.transform.whyNotRewind ?? null,
    // Compaction of kept memory (module/core/compact.js): link drops it where no export keeps memory,
    // with the host's pin where no loop compacts either.
    compact: compactOn(), compactLoops: !!ctx.plans.hasCompactLoops,
    schemas: ctx.schema.list, fieldContracts, namedUses: ctx.schema.namedUses, errorSids: lateFacts.errorSidEntries, brandSids: ctx.schema.brandEntries(), regexSids: [...ctx.schema.regexSids],
    viewSids: ctx.schema.list.flatMap((names, sid) => rowView(names) ? [sid] : []), viewClasses: ctx.features.viewClass ? viewClassRows() : null,
    hostObjects: hostReadsObjects(), bareSids: ctx.schema.bareSids(),
    throws: ctx.runtime.throws, userThrows: ctx.runtime.userThrows, noEhAbort: ctx.transform.noEhAbort,
    rawAbi: ctx.transform.alloc === false, throwHelpers: ctx.runtime.throwHelpers,
  } }
}
