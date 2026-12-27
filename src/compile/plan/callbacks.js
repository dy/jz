/**
 * The callback of a walk, written so that the walk runs it in place.
 *
 * An arrow handed to a method whose walk the emitter builds (`xs.map(x => …)`)
 * is emitted in that walk where its value is plain and it writes none of its
 * parameters (compile/in-place.js). Neither is a rule of the source: a callback
 * that returns early has one return once its returns are lowered as a spliced
 * function's are (plan/inline.js lowerReturns), one that is nothing but tests
 * and returns is a conditional expression (`{ if (a < b) return -1; return 1 }`
 * is `a < b ? -1 : 1`), and a parameter it writes or gives a default is a local
 * of its own that starts at the parameter (`(s, x) => { s += x; return s }`).
 *
 * A function handed over by its name (`xs.map(square)`) is an arrow that calls
 * it with what it takes of the walk's arguments (`(x) => square(x)`): a direct
 * call, which the inliners splice as any other, no table entry, no boxed argument.
 *
 * The array a walk hands its callback last is the one it walks: a parameter for it
 * (`(x, i, all) => all[i + 1]`) is another name of the receiver, where that is a name no
 * statement changes.
 *
 * Only of a receiver the summary holds to an array or a typed array, or of
 * `Array.from`'s own: any other calls the arrow as a closure, as it is written.
 *
 * @module compile/plan/callbacks
 */
import { ctx } from '../../ctx.js'
import { frameRoots } from '../../function.js'
import { blockStmts, callArgs, callNode, collectAssignedNames, extractParams, isBlockBody, isReassigned, setCallArgs, some, stmtList, walkAst, T } from '../../ast.js'
import { freshId } from '../../ir.js'
import { runsInPlace, walkOf } from '../in-place.js'
import { invalidateBodies } from '../analyze.js'
import { invalidateProgramFactsCache } from '../program-facts.js'
import { aliasesIn, substitute } from './alias.js'
import { lowerReturns } from './inline.js'

const block = (stmts) => ['{}', [';', ...stmts]]
// `fn` with the parameters `params`, `own` declared before its body.
const retake = (fn, params, own) => {
  fn[1] = ['()', params.length > 1 ? [',', ...params] : params[0] ?? null]
  fn[2] = block([...own, ...(isBlockBody(fn[2]) ? blockStmts(fn[2]) : [['return', fn[2]]])])
}
const UNDEF = [null, undefined]

// A list that is nothing but tests and returns, as the expression of its value; null where it does more.
const choice = (stmts) => {
  const [s, ...rest] = stmts
  if (s == null) return UNDEF
  if (!Array.isArray(s)) return null
  if (s[0] === 'return') return s[1] ?? UNDEF
  if (s[0] === '{}' && !rest.length) return choice(stmtList(s))
  if (s[0] !== 'if' || !returns(s[2])) return null
  const then = choice(stmtList(s[2])), els = then && (s.length > 3 ? returns(s[3]) ? choice(stmtList(s[3])) : null : choice(rest))
  return els && ['?:', s[1], then, els]
}
// (an arm whose every path returns)
const returns = (s) => {
  const list = stmtList(s), last = list[list.length - 1]
  return Array.isArray(last) && (last[0] === 'return' || last[0] === 'if' && last.length > 3 && returns(last[2]) && returns(last[3]))
}

const strays = (body) => {
  let n = 0
  some(body, x => { if (x[0] === 'return') n++; return false })
  const stmts = blockStmts(body), last = stmts[stmts.length - 1]
  return Array.isArray(last) && last[0] === 'return' ? n - 1 : n
}

/** The arrow `fn`, called with the array `recv` (a name nothing writes, or null) for its argument `last`,
 *  rewritten to run in place where it can be; whether it was. */
const settle = (fn, recv, last) => {
  const params = extractParams(fn[1]), was = [fn[1], fn[2]]
  if (!params.every(p => typeof p === 'string' || p[0] === '=' && typeof p[1] === 'string')) return false
  const all = recv != null && params.length > last ? params[last] : null
  if (typeof all === 'string' && !isReassigned(fn[2], all)) fn[2] = substitute(fn[2], new Map([[all, recv]]))
  if (!runsInPlace(fn) && !(lower(fn, params) && runsInPlace(fn))) { [fn[1], fn[2]] = was; return false }
  // (what a spliced call left: its parameters, names for what it was passed)
  if (ctx.transform.optimize.aliases === true) fn[2] = aliasesIn({ body: fn[2], sig: { params: extractParams(fn[1]).map(name => ({ name })) } })
  return fn[2] !== was[1]
}

// One return, at the end, no parameter written and none with a default; false where the returns cannot be one.
const lower = (fn, params) => {
  if (isBlockBody(fn[2]) && strays(fn[2]) > 0) {
    const value = choice(blockStmts(fn[2]))
    if (value) fn[2] = value
    else {
      const f = { body: fn[2] }
      if (!lowerReturns(f)) return false
      fn[2] = f.body
    }
  }
  const assigned = collectAssignedNames(fn[2], new Set()), plain = p => typeof p === 'string' && !assigned.has(p)
  if (params.every(plain)) return true
  const taken = params.map(p => plain(p) ? p : `${T}arg${freshId(ctx)}`)
  const own = params.flatMap((p, i) => plain(p) ? [] : [['let', typeof p === 'string' ? ['=', p, taken[i]]
    : ['=', p[1], ['?:', ['===', taken[i], UNDEF], p[2], taken[i]]]]])
  retake(fn, taken, own)
  return true
}

// Over every walk of the program, a closure's own under the closure's view: `each(call, walk, held, written)`,
// `held` the arrows the function around binds to a constant, `written()` the names the program assigns
// past their declaration. Whether one changed something.
const overWalks = (ast, each) => {
  let changed = false, names = null
  const written = () => {
    if (names) return names
    names = new Set()
    for (const func of ctx.funcs.list) for (const root of frameRoots(func)) collectAssignedNames(root, names)
    for (const root of [ast, ...(ctx.module.moduleInits ?? [])]) if (root) collectAssignedNames(root, names)
    return names
  }
  const visit = (root, view, held) => {
    let any = false
    walkAst(root, { enter: n => {
      if (n[0] === '=>') { if (visit(n[2], ctx.summary?.at(n[1]) ?? null, held)) any = true; return false }
    }, exit: n => {
      const walk = walkOf(n, view)
      if (walk && each(n, walk, held, written)) any = true
    } })
    return any
  }
  const constArrows = (root) => {
    const out = new Map()
    walkAst(root, { enter: n => {
      if (n[0] === 'const') for (const d of n.slice(1)) if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string' && Array.isArray(d[2]) && d[2][0] === '=>') out.set(d[1], d[2])
    } })
    return out
  }
  for (const func of ctx.funcs.list) {
    if (func.raw || !func.body || !visit(func.body, ctx.summary?.at(func.sig) ?? null, constArrows(func.body))) continue
    invalidateProgramFactsCache(func.body); invalidateBodies([func.body])
    changed = true
  }
  if (ast && visit(ast, ctx.summary?.at(null) ?? null, new Map())) { invalidateProgramFactsCache(ast); changed = true }
  return changed
}

/** Plan sweep: the callbacks of the program's walks, each written to run in place where it can. */
export const plainCallbacks = (ast) => overWalks(ast, (n, { at, takes }, _held, written) => {
  const fn = callArgs(n)[at], recv = takes > 2 && typeof n[1][1] === 'string' && !written().has(n[1][1]) ? n[1][1] : null
  return Array.isArray(fn) && fn[0] === '=>' && settle(fn, recv, takes - 1)
})

/** Plan sweep: a walk handed a function by its name is handed an arrow that calls it. */
export const callNamedCallbacks = (ast) => overWalks(ast, (n, { at, takes }, held) => {
  const args = callArgs(n), name = args[at]
  if (typeof name !== 'string') return false
  const func = held.has(name) ? null : ctx.funcs.map.get(name), arrow = held.get(name)
  if (!arrow && (!func?.body || func.raw || func.rest || ctx.scope.globals.has(name))) return false
  const params = arrow ? extractParams(arrow[1]) : func.sig.params.map(p => p.name)
  if (!params.every(p => typeof p === 'string') || some(arrow ? arrow[2] : func.body, x => x[0] === 'this')) return false
  const taken = params.slice(0, takes).map(() => `${T}arg${freshId(ctx)}`)
  args[at] = ['=>', ['()', taken.length > 1 ? [',', ...taken] : taken[0] ?? null], callNode(name, ...taken)]
  setCallArgs(n, args)
  return true
})
