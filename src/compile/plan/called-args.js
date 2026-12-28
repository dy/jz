/**
 * A function whose parameter is only called runs, for a call that passes a
 * named function there, as a copy that calls that function by name.
 *
 * `around(t, dt, 0, step)` with `s += f(x)` in its loops: the argument is a
 * value, so every call of `f` is indirect (a table entry, a trampoline, its
 * arguments boxed) and `step` cannot inline into the loop. The copy
 * `around·step`, `f(x)` spelled `step(x)`, calls it directly, typed and
 * inlinable like any other call; `around(t, dt, 0.5, ramp)` gets its own.
 *
 * The parameter is read nowhere but as a callee and written nowhere (no
 * closure or parameter default mentions it); the argument names a function
 * declaration nothing assigns and nothing in the function shadows, so the
 * name reads the same function in the copy as the value did. The copy's
 * sites pass `undefined` in its place: reading a function's name does
 * nothing, the signature stays, and a function no site passes as a value
 * any more is no value (it keeps no table entry, and splices like any
 * other callee).
 *
 * A string the function tests its parameter against (`type === 'square'`,
 * a mode chosen per call site) gets the same treatment: for a call passing a
 * string literal, a copy reads the literal where it read the parameter, so its
 * tests decide at compile time and the arms they rule out go. The parameter
 * is never written and no closure sees it, so every read of it is the
 * literal; a function called with more than a few strings keeps its one body.
 *
 * @module compile/plan/called-args
 */
import { ctx } from '../../ctx.js'
import { T, ASSIGN_OPS, callArgs, siteArgs, setCallArgs, walkAst, refsName, REFS_IN_EXPR } from '../../ast.js'
import { frameRoots } from '../../function.js'
import { materializeVariant } from '../variant.js'
import { invalidateBodies } from '../analyze.js'
import { invalidateProgramFactsCache } from '../program-facts.js'
import { clonePlain, collectBindings, nodeSize } from './common.js'
import { K, kind, paramOf, UNKNOWN } from '../../summary/kind.js'
import { isExported } from '../func-exports.js'

/** Whether every mention of `name` in `node` is a call's callee or an argument a
 *  call of a declared function passes on as it is (`readFill(read, buf)` in a
 *  function given `read`), the calls collected. */
const onlyCalled = (node, name, calls) => {
  if (typeof node === 'string') return node !== name
  if (!Array.isArray(node) || node[0] === 'str' || node[0] == null) return true
  if (node[0] === '=>') return !refsName(node, name, REFS_IN_EXPR)
  if (node[0] === '.') return onlyCalled(node[1], name, calls)
  if (node[0] === '()' && typeof node[1] === 'string' && node[1] !== name && ctx.funcs.map.has(node[1])) {
    const args = callArgs(node)
    if (args.includes(name)) calls.push(node)
    return args.every(a => a === name || onlyCalled(a, name, calls))
  }
  let i = 1
  if (node[0] === '()' && node[1] === name) { calls.push(node); i = 2 }
  for (; i < node.length; i++) if (!onlyCalled(node[i], name, calls)) return false
  return true
}

/** Names the program assigns anywhere: module code, every function body and default. */
const assignedNames = (ast) => {
  const out = new Set()
  const scan = (root) => walkAst(root, { enter: (n) => {
    if ((ASSIGN_OPS.has(n[0]) || n[0] === '++' || n[0] === '--') && typeof n[1] === 'string') out.add(n[1])
  } })
  scan(ast)
  for (const mi of ctx.module.moduleInits || []) scan(mi)
  for (const f of ctx.funcs.list) if (f.body && !f.raw) for (const r of frameRoots(f)) scan(r)
  return out
}

const MAX_STRINGS = 6, MAX_BODY = 3000
const EQ_OPS = new Set(['===', '!==', '==', '!='])
const strOf = (n) => Array.isArray(n) && (n[0] === 'str' || n[0] == null) && n.length === 2 && typeof n[1] === 'string' ? n[1] : null

/** Whether `name` is never written in `node`, no closure mentions it, and some
 *  test compares it with a string literal. */
const testedString = (node, name) => {
  let tested = false, ok = true
  walkAst(node, { enter: (n) => {
    if (!ok) return false
    if (n[0] === '=>') { if (refsName(n, name, REFS_IN_EXPR)) ok = false; return false }
    if ((ASSIGN_OPS.has(n[0]) || n[0] === '++' || n[0] === '--') && n[1] === name) ok = false
    if (EQ_OPS.has(n[0]) && ((n[1] === name && strOf(n[2]) != null) || (n[2] === name && strOf(n[1]) != null))) tested = true
  } })
  return ok && tested
}

/** A copy of `node` with each read of `name` replaced by a copy of `value` (member and key names kept). */
const substituted = (node, name, value) => {
  if (node === name) return clonePlain(value)
  if (!Array.isArray(node)) return node
  if (node[0] === 'str' || node[0] == null) return node.slice()
  return node.map((c, i) => i === 0 || (node[0] === '.' && i === 2) || (node[0] === ':' && i === 1) ? c : substituted(c, name, value))
}

/** The value of a test made of boolean literals, comparisons of two string
 *  literals, `!`, `&&` and `||`; null when any part is not one. */
const decided = (n) => {
  if (!Array.isArray(n)) return null
  if (n[0] == null && typeof n[1] === 'boolean') return n[1]
  if (EQ_OPS.has(n[0])) {
    const a = strOf(n[1]), b = strOf(n[2])
    return a == null || b == null ? null : (a === b) === (n[0] === '===' || n[0] === '==')
  }
  if (n[0] === '!') { const d = decided(n[1]); return d == null ? null : !d }
  if (n[0] === '&&' || n[0] === '||') {
    const a = decided(n[1]), b = decided(n[2])
    return n[0] === '&&' ? (a === false ? false : a === true ? b : null) : (a === true ? true : a === false ? b : null)
  }
  return null
}

/** Decide in place each `if` and `?:` whose test the literals settle, the arm taken
 *  (or nothing) in its place; a comparison of two string literals elsewhere is its boolean. */
const settle = (n) => {
  if (!Array.isArray(n)) return
  for (let j = 1; j < n.length; j++) {
    const c = n[j]
    if (!Array.isArray(c)) continue
    if (c[0] === 'if' || c[0] === '?:') {
      const t = decided(c[1])
      if (t != null) {
        const arm = (t ? c[2] : c[3]) ?? null
        if (arm == null && n[0] === ';' && n.length > 2) n.splice(j, 1)
        else n[j] = arm
        j--
        continue
      }
    }
    if (EQ_OPS.has(c[0]) && decided(c) != null) { n[j] = [null, decided(c)]; continue }
    settle(c)
  }
}

/** The body with each call of the parameter spelled as a call of `fn`, and each
 *  call passing it on passing `fn`: its callee, given a named function, may then
 *  take a copy of its own. */
const spelled = (body, param, fn) => {
  const out = clonePlain(body)
  walkAst(out, { enter: (n) => {
    if (n[0] !== '()') return
    if (n[1] === param) n[1] = fn
    const args = callArgs(n)
    if (args?.includes(param)) setCallArgs(n, args.map(a => a === param ? fn : a))
  } })
  return out
}

/** The copy of `func` whose parameter `param` reads the string `text`: made in an earlier round (the copies' own calls
 *  take copies too), or a name none has. */
const stringCopy = (func, param, text) => {
  for (let n = 0; ; n++) {
    const name = `${func.name}${T}s${param}${n}`, held = ctx.funcs.map.get(name)
    if (!held || held.stringArg === text) return name
  }
}

export const specializeCalledArgs = (programFacts, ast) => {
  if (ctx.transform.optimize?.specializeCalledArgs === false || !ctx.funcs.names?.size) return false
  // the parameters of each function that are only called: index → name
  const calledParams = new Map()
  const calledOf = (func) => {
    if (calledParams.has(func)) return calledParams.get(func)
    let out = null
    if (func.body && !func.raw && func.sig?.params) {
      const locals = new Set()
      collectBindings(func.body, locals)
      const small = nodeSize(func.body) <= MAX_BODY
      const defaults = Object.values(func.defaults || {})
      func.sig.params.forEach((p, k) => {
        if (p.name === func.rest || func.defaults?.[p.name] != null || locals.has(p.name)) return
        // Defaults run before the copied body and keep their original expressions.
        if (defaults.some(d => refsName(d, p.name, REFS_IN_EXPR))) return
        const calls = []
        if (onlyCalled(func.body, p.name, calls) && calls.length) (out ??= new Map()).set(k, { param: p.name, fn: true })
        else if (small && testedString(func.body, p.name)) (out ??= new Map()).set(k, { param: p.name, fn: false })
      })
      if (out) out.locals = locals
    }
    calledParams.set(func, out)
    return out
  }
  let assigned = null
  const groups = new Map()   // func → param → function name → sites
  for (const site of programFacts.callSites) {
    if (site.synthetic || site.argList.some(a => Array.isArray(a) && a[0] === '...')) continue
    const func = ctx.funcs.map.get(site.callee)
    const called = func && calledOf(func)
    if (!called) continue
    for (const [k, { param, fn: isFn }] of called) {
      const arg = site.argList[k]
      let fn
      if (isFn) {
        fn = arg
        if (typeof fn !== 'string' || fn === func.name || !ctx.funcs.names.has(fn) || called.locals.has(fn) ||
            func.sig.params.some(p => p.name === fn)) continue
        assigned ??= assignedNames(ast)
        if (assigned.has(fn)) continue
      } else if ((fn = strOf(arg)) == null) continue
      else fn = '"' + fn
      let byParam = groups.get(func)
      if (!byParam) groups.set(func, byParam = new Map())
      let byFn = byParam.get(param)
      if (!byFn) byParam.set(param, byFn = new Map())
      const list = byFn.get(fn)
      if (list) list.push(site); else byFn.set(fn, [site])
      break   // one parameter a copy: the copy's own sites take the next
    }
  }
  if (!groups.size) return false
  const called = (func, param) => func.sig.params.findIndex(p => p.name === param)
  const settled = (body) => { settle(body); return body }
  const touched = new Set()
  for (const [func, byParam] of groups) for (const [param, byFn] of byParam) {
    // a string copy each for a few strings only: past them, the one body
    const strings = [...byFn.keys()].filter(fn => fn[0] === '"')
    for (const [fn, sites] of byFn) {
      const str = fn[0] === '"'
      if (str && strings.length > MAX_STRINGS) continue
      const name = str ? stringCopy(func, param, fn) : `${func.name}${T}c${param}${T}${fn}`
      const copy = materializeVariant({
        origin: func, key: name, name, kind: str ? 'string-arg' : 'called-arg',
        body: str ? settled(substituted(func.body, param, sites[0].argList[called(func, param)])) : spelled(func.body, param, fn), eligibleSites: sites, fallback: func,
      })
      if (str) copy.stringArg = fn
      for (const site of sites) {
        if (!str) {
          const args = siteArgs(site.node), k = called(func, param)
          args[k] = [null, undefined]; setCallArgs(site.node, args); site.argList[k] = args[k]
        }
        touched.add(site.callerFunc?.body ?? ast)
      }
    }
  }
  for (const body of touched) invalidateProgramFactsCache(body)
  invalidateBodies([...touched])
  return touched.size > 0
}

// The closures a call passes at argument `k`, sorted and joined: the members of
// the one closure set the summary names there, or null (an unknown or nullable
// callable, a value of another kind, a caller the summary has no scope for).
const closuresAt = (site, k) => {
  const q = ctx.summary?.at(site.callerFunc?.sig), arg = site.argList[k]
  const kd = q && arg !== undefined ? q.kindOfExpr(arg) : null
  if (kd == null || paramOf(kd) === UNKNOWN || kd !== kind(K.CLOSURE, paramOf(kd))) return null
  return [...ctx.summary.closureMembers(paramOf(kd))].map(String).sort().join(',')
}
const MAX_CLOSURE_SETS = 4

/**
 * A parameter the body calls or reads a member of, given different closures by
 * different calls, holds their join in the shared body: `samples(raw,
 * Uint16Array, n)` beside `samples(raw, bitDepth === 64 ? Float64Array :
 * Float32Array, n)` makes `new T(…)` an array of any of the three kinds (a
 * typed constructor is a `jz:typed` function value) and every read of it
 * decides the element kind at run time. A copy for each set of closures the
 * calls pass (interprocedural constant propagation by cloning) holds that set
 * alone: a call through the parameter reaches the set's functions, its result
 * their kinds, and the copy splices into its caller like any function a call
 * names. A call the summary names no closures for keeps calling the original;
 * a parameter the body assigns holds more than its calls pass and stays.
 */
export const splitByClosureArgs = (programFacts) => {
  if (ctx.transform.optimize?.splitByClosureArgs === false || !ctx.summary?.closureMembers) return false
  const sitesOf = new Map()
  for (const site of programFacts.callSites) {
    if (site.synthetic || site.argList.some(a => Array.isArray(a) && a[0] === '...')) continue
    const list = sitesOf.get(site.callee)
    if (list) list.push(site); else sitesOf.set(site.callee, [site])
  }
  const addressTaken = programFacts.addressTakenNames
  const touched = new Set()
  for (const [callee, all] of sitesOf) {
    const func = ctx.funcs.map.get(callee)
    if (!func?.body) continue
    // the calls a function makes of itself (`walk(child, fn)`) are no set's: each copy makes them of itself
    const selfCalls = new Set()
    walkAst(func.body, { enter: n => { if (n[0] === '()' && n[1] === func.name) selfCalls.add(n) } })
    const sites = all.filter(site => !selfCalls.has(site.node))
    if (func.raw || func.rest || sites.length < 2 || isExported(func) || addressTaken.has(func.name) || nodeSize(func.body) > MAX_BODY) continue
    const ks = [], sets = []
    func.sig.params.forEach((p, k) => {
      if (func.defaults?.[p.name] != null) return
      const keys = sites.map(site => closuresAt(site, k))
      if (new Set(keys.filter(Boolean)).size < 2) return
      let read = false, written = false
      walkAst(func.body, { enter: (n) => {
        if ((ASSIGN_OPS.has(n[0]) || n[0] === '++' || n[0] === '--') && n[1] === p.name) written = true
        if ((n[0] === '()' && n[1] === p.name) || (n[0] === '.' && n[1] === p.name)) read = true
      } })
      if (read && !written) { ks.push(k); sets.push(keys) }
    })
    if (!ks.length) continue
    // one that passes itself anything but the parameter there reaches another set: it keeps its one body
    if ([...selfCalls].some(n => ks.some(k => callArgs(n)[k] !== func.sig.params[k].name))) continue
    const combos = sites.map((_, i) => sets.every(keys => keys[i]) ? sets.map(keys => keys[i]).join('|') : null)
    const kinds = [...new Set(combos.filter(Boolean))]
    if (kinds.length < 2 || kinds.length > MAX_CLOSURE_SETS) continue
    kinds.forEach((key, n) => {
      const name = `${func.name}${T}k${n}`
      const eligible = sites.filter((_, i) => combos[i] === key)
      const copy = materializeVariant({ origin: func, name, kind: 'closure-arg', eligibleSites: eligible, fallback: func })
      if (selfCalls.size) walkAst(copy.body, { enter: n => { if (n[0] === '()' && n[1] === func.name) n[1] = copy.name } })
      for (const site of eligible) touched.add(site.callerFunc?.body ?? null)
    })
  }
  touched.delete(null)
  if (!touched.size) return false
  for (const body of touched) invalidateProgramFactsCache(body)
  invalidateBodies([...touched])
  return true
}
