/** Developer-only lifecycle checks. Callers gate these with DBG_INVARIANTS;
 * release builds remove the calls and this module. No compiler policy lives here. */
import { isInactiveFunction } from './compile/active-function.js'
import { frameRoots } from './function.js'
import { isWordOp } from '../layout.js'
import { BIND, BUILTIN_MEMBER, T, collectParamNames, extractParams, nodeKey, placedArgs, siteArgs, trapValue } from './ast.js'

export const DBG_INVARIANTS = typeof process === 'undefined' ? false : process.env?.JZ_DEBUG_INVARIANTS === '1'

const PHASE_ORDER = ['post-reset', 'post-prepare', 'post-compile']
const FEATURE_KEYS = ['sso', 'error', 'errorClasses', 'timers']
let sessionPhase = null, _featureSnapshot = null, _postAnalyze = false, _preAssemble = false
const snapFeatureVal = v => v instanceof Set ? [...v].sort() : v
const snapFeatureEq = (a, b) => Array.isArray(a)
  ? Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i])
  : a === b
const snapshotFeatures = (ctx, keys, into) => { for (const k of keys) into[k] = snapFeatureVal(ctx.features[k]); return into }

/** A module's code past its last pass: a node stands at one place of it, a constant aside. The passes rewrite nodes
 *  in place, so one at two places is rewritten at both. */
export function assertTree(module) {
  const met = new Set()
  const walk = (n, fn) => {
    if (met.has(n) && !(typeof n[0] === 'string' && n[0].endsWith('.const'))) throw new Error(`[ir verify] a node stands at two places of ${fn}: ${nodeKey(n).slice(0, 160)}`)
    met.add(n)
    for (let i = 1; i < n.length; i++) {
      if (Array.isArray(n[i])) walk(n[i], fn)
      else if (n[i] == null) throw new Error(`[ir verify] an operand is missing in ${fn}: ${nodeKey(n).slice(0, 160)}`)
    }
  }
  for (const n of module) if (Array.isArray(n) && n[0] === 'func') walk(n, n[1])
}

/** What a program is lowered to ahead of prepare is a tree: a node of it, a value aside, stands at one place. A call and a
 *  declaration are written where they stand (prepare/lift-called.js), so one at two places is written twice. */
export function assertPlaces(ast) {
  const met = new Set()
  const walk = (n) => {
    if (!Array.isArray(n) || n[0] == null || n[0] === 'str' || n[0] === 'bool' || n[0] === 'nan' || n[0] === 'bigint' || n[0] === '//') return
    if (met.has(n)) throw new Error(`[jzify verify] a node stands at two places: ${nodeKey(n).slice(0, 200)}`)
    met.add(n)
    for (let i = 1; i < n.length; i++) walk(n[i])
  }
  walk(ast)
}

/** A closure is known by its body: a node, and no other closure's. */
export function assertOwnBody(arrow, byBody) {
  if (!Array.isArray(arrow[2])) throw new Error(`[summary verify] a closure's body is no node: ${nodeKey(arrow).slice(0, 200)}`)
  if (byBody.has(arrow[2])) throw new Error(`[summary verify] two closures share one body: ${nodeKey(arrow).slice(0, 200)}`)
}

/** What the plan emptied as reached by nothing (compile/plan/unreached.js) no later `summary` of the program reaches: a pass
 *  that writes a call of it wrote one the summary before had not followed. (A call on an object of several shapes joins
 *  what a read of the member answers: that walks a method's binder, which nothing calls, and not the closure it makes.) */
export function assertEmptied(summary, funcs, inits) {
  const closures = (n, name) => {
    if (n[0] === 'str') return
    if (n[0] === '=>' && trapValue(n[2]) !== undefined && summary.reaches(summary.closureIdOfBody(n[2]))) throw new Error(`[plan verify] a closure of ${name} was emptied, and runs`)
    for (let i = 1; i < n.length; i++) if (Array.isArray(n[i])) closures(n[i], name)
  }
  for (const f of funcs) {
    if (!Array.isArray(f.body) || f.raw) continue
    if (trapValue(f.body) !== undefined && !f.name.endsWith(BIND) && summary.reaches(f.name)) throw new Error(`[plan verify] ${f.name} was emptied, and runs`)
    closures(f.body, f.name)
  }
  for (const n of inits) if (Array.isArray(n)) closures(n, "a module's own statements")
}

/** The first id JSON.parse gives a layout it meets is past every layout the module names. */
export function assertLayoutIds(ctx) {
  const next = ctx.scope.globals.get('__schema_next')
  if (next && next.init < ctx.schema.list.length) throw new Error(`[layout verify] a parsed layout takes the id of ${ctx.schema.list[next.init]}`)
}

/** The host's global `name`, which emission imports, is one `named`, prepare's census, holds. */
export function assertNamed(name, named) {
  if (!named.has(name)) throw new Error(`[host verify] ${name} is read of the host, and no census of the program names it`)
}

/** `site`, a store of a loop that frees what its iterations made, was told to the escape flag as it was emitted. */
export function assertTold(site) {
  throw new Error(`[escape verify] a store of a released loop told the flag nothing: ${nodeKey(site).slice(0, 200)}`)
}

/** The emitted value `ir`, which says nothing of a BigInt's bits (ir/bigint.js), hands on none: no value it passes on as
 *  it comes is marked, or a 64-bit operator's word (a box is put together by `i64.or`). */
export function assertUnmarked(ir) {
  const fail = (n) => { throw new Error(`[ir verify] a BigInt's bits come without their mark: ${nodeKey(n).slice(0, 200)}`) }
  const met = (n) => {
    if (!Array.isArray(n)) return
    if (n !== ir && n.bigintRaw === true) fail(n)
    const [op] = n
    if (op === 'block' || op === 'then' || op === 'else') met(n[n.length - 1])
    else if (op === 'if') for (const arm of n) { if (Array.isArray(arm) && (arm[0] === 'then' || arm[0] === 'else')) met(arm) }
    else if (op === 'local.tee') met(n[2])
    else if (op === 'select') { met(n[1]); met(n[2]) }
    else if (op === 'f64.reinterpret_i64' && Array.isArray(n[1])) {
      if (n[1][0] === 'i64.reinterpret_f64') met(n[1][1])
      else if (isWordOp(n[1][0])) fail(n)
    }
  }
  met(ir)
}

export function resetInvariants(bridge) {
  sessionPhase = null
  _featureSnapshot = null
  _postAnalyze = false
  _preAssemble = false
  for (const h of ['emit', 'emitReference', 'emitVoid', 'bool', 'idx', 'spread', 'emitIdentitySafe'])
    if (typeof bridge?.[h] !== 'function') throw new Error(`reset: bridge hook '${h}' missing`)
}

export function assertFeatureWrite(key) {
  if (_postAnalyze) throw new Error(`[ctx invariant] ctx.features.${key} written after post-analyze`)
}

export function assertLinkDemandWrite(key) {
  if (_preAssemble) throw new Error(`[ctx invariant] ctx.linkDemand.${key} written after pre-assemble`)
}

// What a prepared tree is made of: the operators the emission table answers, and the few a reader takes
// apart itself (an object literal's braces and members, a label, three literals, the right side of an
// `instanceof`, a `do`, which normalize makes a loop of another, the receiver of a `super` call of a class
// over a typed array, compile/typed-classes.js). An optional link, a logical assignment,
// a class or a pattern is none of them: prepare lowers each, and no pass past it reads one.
// A name prepare spelled (ident-purity.js mintLocal) is declared in one function of the program: a fact kept by the name,
// a layout or a source unseen, is that function's.
const TAKEN_APART = new Set(['{}', ':', 'bool', 'nan', 'bigint', '__ctor_value', 'do', BUILTIN_MEMBER])
const assertPrepared = (ctx, ast, fail) => {
  const owner = new Map()
  const own = (name, scope) => {
    if (typeof name !== 'string' || !name.includes(T + 'f')) return
    if ((owner.get(name) ?? scope) !== scope) fail(`two functions declare '${name}'`)
    owner.set(name, scope)
  }
  const walk = (n, scope) => {
    if (!Array.isArray(n) || n[0] === 'str') return
    if (n[0] === '=>') { scope = n; for (const name of collectParamNames(extractParams(n[1]))) own(name, scope) }
    else if (n[0] === 'let' || n[0] === 'const') for (let i = 1; i < n.length; i++) own(Array.isArray(n[i]) ? n[i][1] : n[i], scope)
    else if (n[0] === 'catch') own(n[2], scope)
    if (typeof n[0] === 'string' && !ctx.core.emit[n[0]] && !TAKEN_APART.has(n[0])) fail(`the prepared tree holds '${n[0]}', which nothing past prepare reads`)
    if (n[0] === '()' && !(typeof n[1] === 'string' && ctx.core.emit[n[1]] && !ctx.funcs.names.has(n[1]))) {
      const args = siteArgs(n)
      if (placedArgs(args) !== args) fail(`the prepared tree holds an argument after a spread, in a call of ${typeof n[1] === 'string' ? `'${n[1]}'` : 'a value'}`)
    }
    if (n[0] != null) for (let i = 1; i < n.length; i++) walk(n[i], scope)
  }
  walk(ast, ast)
  for (const m of ctx.module.moduleInits ?? []) walk(m, m)
  for (const f of ctx.funcs.list) {
    for (const p of f.sig?.params ?? []) own(p.name, f)
    for (const r of frameRoots(f)) walk(r, f)
  }
}

export function assertCtxInvariants(ctx, phase, ast) {
  const fail = msg => { throw new Error(`[ctx invariant] ${phase}: ${msg}`) }
  const must = (cond, msg) => { if (!cond) fail(msg) }
  const po = PHASE_ORDER.indexOf(phase)
  if (po >= 0) {
    if (po > 0) must(sessionPhase === PHASE_ORDER[po - 1],
      `phase out of order (previous: '${sessionPhase}', expected '${PHASE_ORDER[po - 1]}')`)
    sessionPhase = phase
  }

  must(ctx.core && ctx.module && ctx.scope && ctx.funcs && ctx.func && ctx.transform && ctx.features && ctx.linkDemand && ctx.plans,
       'sub-contexts present')
  if (phase !== 'pre-reset') {
    must(ctx.core.includes instanceof Set, 'core.includes is Set')
    must(ctx.core.emit && typeof ctx.core.emit === 'object', 'core.emit table')
    must(Array.isArray(ctx.funcs.list), 'funcs.list array')
    must(ctx.funcs.names instanceof Set, 'funcs.names Set')
    must(ctx.funcs.map instanceof Map, 'funcs.map Map')
    must(ctx.funcs.multiProp instanceof Map, 'funcs.multiProp Map')
    must(ctx.func.locals instanceof Map, 'func.locals Map')
    must(ctx.func.refinements === null || ctx.func.refinements instanceof Map, 'func.refinements Map or unallocated')
  }
  if (phase === 'pre-emit') {
    must(ctx.func.current, 'func.current set before emit')
    must(ctx.func.locals.size != null, 'locals open for writes')
  }
  if (phase === 'post-compile')
    must(isInactiveFunction(ctx), 'active function record restored after analysis/emission')

  if (phase === 'post-reset') { _featureSnapshot = null; _postAnalyze = false; _preAssemble = false }
  if (phase === 'post-prepare') {
    _featureSnapshot = snapshotFeatures(ctx, FEATURE_KEYS, {})
    assertPrepared(ctx, ast, fail)
  }
  if (phase === 'post-analyze') { _featureSnapshot ??= snapshotFeatures(ctx, FEATURE_KEYS, {}); _postAnalyze = true }
  if (phase === 'pre-assemble') {
    _preAssemble = true
    const present = new Set(Object.keys(ctx.features))
    for (const k of FEATURE_KEYS) {
      must(present.has(k), `ctx.features.${k} missing — every FeaturePlan key must be seeded, not an absent key`)
      if (_featureSnapshot && k in _featureSnapshot)
        must(snapFeatureEq(_featureSnapshot[k], snapFeatureVal(ctx.features[k])),
          `ctx.features.${k} drifted after its settling phase — frozen FeaturePlan facts must not change during emission`)
    }
  }
}

/** The kernel's phase checkpoint, natively (scripts/self.js checkpointPhase): the
 *  phase's result as the park lane carries it. A value reachable from `inputs`
 *  predates the phase and is kept by reference; every other array, record, Map or
 *  Set is copied, and any other object (a function, a typed array, a class
 *  instance) or a cycle is a result the kernel cannot park. A reader that kept the
 *  solver's objects or closures fails under the copy, natively. */
export const phaseCheckpointEmulation = (inputs) => (run) => {
  const old = new Set(), pending = [inputs]
  while (pending.length) {
    const v = pending.pop()
    if (v === null || typeof v !== 'object' || old.has(v)) continue
    old.add(v)
    if (v instanceof Map) { for (const [k, x] of v) { pending.push(k); pending.push(x) } }
    else if (v instanceof Set || Array.isArray(v)) { for (const x of v) pending.push(x) }
    else if (!ArrayBuffer.isView(v)) for (const k of Object.keys(v)) pending.push(v[k])
  }
  const copying = new Set()
  const copy = v => {
    if (typeof v === 'function') throw new Error('[phase checkpoint] the result holds a function')
    if (v === null || typeof v !== 'object' || old.has(v)) return v
    if (copying.has(v)) throw new Error('[phase checkpoint] the result holds a cycle')
    copying.add(v)
    let out
    if (Array.isArray(v)) { out = new Array(v.length); for (let i = 0; i < v.length; i++) out[i] = copy(v[i]) }
    else if (v instanceof Map) { out = new Map(); for (const [k, x] of v) out.set(copy(k), copy(x)) }
    else if (v instanceof Set) { out = new Set(); for (const x of v) out.add(copy(x)) }
    else if (typeof v.constructor !== 'function' || v.constructor.name === 'Object') { out = {}; for (const k of Object.keys(v)) out[k] = copy(v[k]) }
    else throw new Error(`[phase checkpoint] the result holds a ${v.constructor.name} object`)
    copying.delete(v)
    return out
  }
  return copy(run())
}
