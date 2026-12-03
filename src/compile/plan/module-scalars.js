/**
 * A module's number, stepped by a function that runs nothing else, is the function's local while
 * it runs.
 *
 * A filter's state, a ring's index, a running total: `let w = 0` at module level, and a function
 * that reads it, writes it and writes it again (`buf[w] = x; w++; if (w >= N) w = 0`). Each access
 * is the module's storage, and between the two writes the binding holds what no caller ever sees
 * (N, one past the ring), so no fact of it holds at every read: the index is tested against the
 * length at each access, and a loop that steps it loads and stores it every pass.
 *
 * Where nothing else can run while the function does, and nothing in it leaves but its own
 * returns, the binding is read once into a local, the body runs over the local, and the local is
 * stored back where the function returns. The body is the same arithmetic; the module binding is
 * written once a call, with the value the function leaves it, and what its writes prove of it
 * over every flow (plan/scope.js inferModuleIntGlobals, the ends) is then what a read of it
 * holds at the next call.
 *
 * Nothing else runs: the body calls nothing but `Math`'s functions on numbers, makes no closure
 * and no object, converts no value that is not a primitive number, reads and writes elements of
 * typed arrays alone (which neither throw nor grow) and no property but a length. Nothing leaves
 * but a return: no `throw`, no `try`, no label. A body with anything else is left as written: a
 * call may read the binding, and a throw would leave it as the local had not yet stored it.
 *
 * Promoted: a binding the function writes at two sites or more, or inside a loop. One written
 * once outside a loop is already one store a call.
 *
 * @module compile/plan/module-scalars
 */
import { ctx } from '../../ctx.js'
import { T, MUTATE_OPS, isBlockBody, alwaysLeaves } from '../../ast.js'
import { freshId } from '../../ir.js'
import { K, tagsOf, bitOf } from '../../summary/kind.js'
import { runsAccessor, runsConversion } from '../../evaluation-effects.js'
import { invalidateBodies } from '../analyze.js'
import { invalidateProgramFactsCache } from '../program-facts.js'
import { paramNumericArrayLike } from '../param-numeric.js'
import { isExported } from '../func-exports.js'
import { frameRoots } from '../../function.js'

const OPERATORS = new Set(['?:', '&&', '||', '__eager&&', '__eager||', '!', '~', 'u-', 'u+', '+', '-', '*', '/', '%', '**',
  '|', '&', '^', '<<', '>>', '>>>', '<', '>', '<=', '>=', '==', '===', '!=', '!=='])
const PLAIN = [K.NUMBER, K.BOOL, K.NULLISH, K.ABSENT].reduce((m, t) => m | bitOf(t), 0)
const ARRAYS = bitOf(K.TYPED) | bitOf(K.ARRAY)

/** Whether `body` runs nothing but its own arithmetic over numbers and elements of arrays of
 *  numbers, and leaves by its returns alone. `site(parent, index, write, inLoop)` is told each
 *  place a name stands as a binding (never a property's name nor a callee's). `numbers`,
 *  `arrays`: the parameters the boundary and the callers hold to a number, to an array of them. */
const inert = (body, view, site, numbers, arrays) => {
  const kind = (e) => { try { return view?.kindOfExpr(e) } catch { return null } }
  const within = (e, bits) => { const k = kind(e); return k != null && tagsOf(k) !== 0 && (tagsOf(k) & ~bits) === 0 }
  // an array of numbers that is there: its elements read and stored without a throw (a BigInt
  // array's refuse a number), its length a number
  const array = (e) => typeof e === 'string' && (arrays.has(e) || within(e, ARRAYS) && within(['[]', e, [null, 0]], PLAIN))
  // a number, a boolean or nothing, as the operators leave one: no text to join, no BigInt to refuse
  const plain = (e) => {
    if (typeof e === 'string') return numbers.has(e) || within(e, PLAIN)
    if (!Array.isArray(e)) return false
    const op = e[0]
    if (op == null) return true
    if (op === '()') return e.length === 2 ? plain(e[1]) : true
    // (an element of such an array, a length, a step: `expr` holds each to its form)
    if (op === '[]' || op === '.' || op === 'postfix' || op === '++' || op === '--') return true
    if (op === '?:') return plain(e[2]) && plain(e[3])
    if (op === '&&' || op === '||' || op === '__eager&&' || op === '__eager||') return plain(e[1]) && plain(e[2])
    if (MUTATE_OPS.has(op)) return plain(e[2])
    return OPERATORS.has(op)
  }
  const name = (p, i, write, loop) => { site(p, i, write, loop); return true }
  const element = (t, loop) => Array.isArray(t) && t[0] === '[]' && t.length === 3 && array(t[1]) && name(t, 1, false, loop) && plain(t[2]) && expr(t, 2, loop)
  const expr = (p, i, loop) => {
    const n = p[i]
    if (typeof n === 'string') return name(p, i, false, loop)
    if (!Array.isArray(n)) return false
    const op = n[0]
    if (op == null) return typeof n[1] === 'number' || typeof n[1] === 'boolean' || n[1] === undefined
    if (runsAccessor(view, n, true) || runsConversion(view, n, true)) return false
    if (op === '()') {
      if (n.length === 2) return expr(n, 1, loop)
      if (typeof n[1] !== 'string' || !n[1].startsWith('math.') || n.length !== 3) return false
      const args = Array.isArray(n[2]) && n[2][0] === ',' ? n[2] : null
      if (args) { for (let k = 1; k < args.length; k++) if (!plain(args[k]) || !expr(args, k, loop)) return false; return true }
      return n[2] == null || plain(n[2]) && expr(n, 2, loop)
    }
    if (op === '.') return n.length === 3 && n[2] === 'length' && array(n[1]) && name(n, 1, false, loop)
    if (op === '[]') return element(n, loop)
    if (op === 'postfix') return n.length === 2 && Array.isArray(n[1]) && (n[1][0] === '++' || n[1][0] === '--') && expr(n, 1, loop)
    if (op === '++' || op === '--') return n.length === 2 && typeof n[1] === 'string' && plain(n[1]) && name(n, 1, true, loop)
    if (MUTATE_OPS.has(op)) {
      if (n.length !== 3 || !expr(n, 2, loop)) return false
      const t = n[1]
      // (a compound assignment reads its target, an operand as any other; an element takes a number)
      if (typeof t === 'string') return (op === '=' || plain(t) && plain(n[2])) && name(n, 1, true, loop)
      return plain(n[2]) && element(t, loop)
    }
    if (!OPERATORS.has(op)) return false
    const logical = op === '?:' || op === '&&' || op === '||' || op === '__eager&&' || op === '__eager||' || op === '!'
    for (let k = 1; k < n.length; k++) if (!logical && !plain(n[k]) || !expr(n, k, loop)) return false
    return true
  }
  const decl = (n, loop) => {
    for (let k = 1; k < n.length; k++) {
      const d = n[k]
      if (typeof d === 'string') continue
      if (!Array.isArray(d) || d[0] !== '=' || typeof d[1] !== 'string' || !expr(d, 2, loop)) return false
    }
    return true
  }
  const stmt = (p, i, loop) => {
    const n = p[i]
    if (n == null) return true
    if (!Array.isArray(n)) return expr(p, i, loop)
    const op = n[0]
    if (op === ';' || op === '{}') { for (let k = 1; k < n.length; k++) if (!stmt(n, k, loop)) return false; return true }
    if (op === 'let' || op === 'const') return decl(n, loop)
    if (op === 'if') return (n.length === 3 || n.length === 4) && expr(n, 1, loop) && stmt(n, 2, loop) && (n.length === 3 || stmt(n, 3, loop))
    if (op === 'while') return n.length === 3 && expr(n, 1, true) && stmt(n, 2, true)
    if (op === 'for') {
      if (n.length !== 5) return false
      const init = n[1]
      if (init != null && !(Array.isArray(init) && (init[0] === 'let' || init[0] === 'const') ? decl(init, loop) : expr(n, 1, loop))) return false
      return (n[2] == null || expr(n, 2, true)) && (n[3] == null || stmt(n, 3, true)) && stmt(n, 4, true)
    }
    if (op === 'break' || op === 'continue') return n.length === 1
    if (op === 'return') return n.length === 1 || n[1] == null || expr(n, 1, loop)
    return expr(p, i, loop)
  }
  return stmt([body], 0, false)
}

/** The store of each local back into its binding, then the return: at every `return` of
 *  `list`'s statements, and in the arms and bodies under them. A value that writes a local is
 *  taken first (`return w++`). */
const storeAtReturns = (p, i, stores, written) => {
  const n = p[i]
  if (!Array.isArray(n)) return
  const op = n[0]
  if (op === 'return') {
    const e = n[1]
    const writes = (x) => Array.isArray(x) && (MUTATE_OPS.has(x[0]) && written.has(x[1]) || x.some(writes))
    if (e != null && writes(e)) {
      const held = `${T}ret${freshId(ctx)}`
      p[i] = ['{}', [';', ['const', ['=', held, e]], ...stores(), ['return', held]]]
    } else p[i] = ['{}', [';', ...stores(), n]]
    return
  }
  if (op === ';' || op === '{}') { for (let k = 1; k < n.length; k++) storeAtReturns(n, k, stores, written); return }
  if (op === 'if') { storeAtReturns(n, 2, stores, written); if (n.length === 4) storeAtReturns(n, 3, stores, written); return }
  // (a `do` is a `while` by now: prepare)
  if (op === 'while') storeAtReturns(n, 2, stores, written)
  else if (op === 'for') storeAtReturns(n, 4, stores, written)
}

/** `candidates`: the module's numbers a local may stand for (plan/scope.js `moduleNumbers`). */
export function promoteModuleScalars(candidates, ast) {
  if (!candidates.size) return false
  let changed = false
  // the functions the program itself names, to call or to hand on: the others are the host's alone to call
  let named = null
  const hostOnly = (func) => {
    if (!isExported(func)) return false
    if (!named) {
      named = new Set()
      const note = (n) => { if (typeof n === 'string') { if (ctx.funcs.names.has(n)) named.add(n) } else if (Array.isArray(n)) for (let i = 1; i < n.length; i++) note(n[i]) }
      note(ast)
      for (const f of ctx.funcs.list) for (const root of frameRoots(f)) note(root)
    }
    return !named.has(func.name)
  }
  for (const func of ctx.funcs.list) {
    const body = func.body
    if (func.raw || !isBlockBody(body) || func.defaults || !Array.isArray(body[1])) continue
    // each candidate's places in the body, its writes, and whether one is in a loop
    // (a local or a parameter is never one: prepare names each with a mark no source writes)
    const places = new Map()
    const site = (p, i, write, loop) => {
      const g = p[i]
      if (!candidates.has(g)) return
      let s = places.get(g)
      if (!s) places.set(g, s = { at: [], writes: 0, looped: false })
      s.at.push(p, i)
      if (write) { s.writes++; if (loop) s.looped = true }
    }
    // What the boundary holds a parameter of an export the host alone calls to: a number where
    // every use of it is a number's (the host's value is converted before the call), an array of
    // numbers where it is used as one (anything else is refused there). A function the program
    // calls takes what its callers hand it, which the summary says.
    const view = ctx.summary?.at(func.sig), names = func.sig.params.map(p => p.name), numbers = new Set(), arrays = new Set()
    if (hostOnly(func)) for (const p of names) {
      if (view?.numericDemand(p)) numbers.add(p)
      else if (paramNumericArrayLike(body, p, new Set(), names) != null) arrays.add(p)
    }
    if (!inert(body, view, site, numbers, arrays)) continue
    const taken = [...places].filter(([, s]) => s.writes > 1 || s.looped)
    if (!taken.length) continue
    const written = new Set(), loads = [], pairs = []
    for (const [g, s] of taken) {
      const local = `${g}${T}m${freshId(ctx)}`
      for (let k = 0; k < s.at.length; k += 2) s.at[k][s.at[k + 1]] = local
      written.add(local); loads.push(['=', local, g]); pairs.push([g, local])
    }
    const stores = () => pairs.map(([g, local]) => ['=', g, local])
    const list = body[1]
    for (let k = 1; k < list.length; k++) storeAtReturns(list, k, stores, written)
    if (!alwaysLeaves(list)) list.push(...stores())
    list.splice(1, 0, ['let', ...loads])
    invalidateProgramFactsCache(body); invalidateBodies([body])
    changed = true
  }
  return changed
}
