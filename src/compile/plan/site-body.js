/**
 * What is left of a straight-line body at a call that passes literals.
 *
 * A helper written for any count (a rotate that masks its count, builds two masks from it and
 * shifts by it and by 32 less it) computes most of itself from the count. At a site that writes
 * the count, those operators have their answers here, and what is left is the few that read the
 * other arguments. The inliner weighs that (`foldedAt`, inline.js), where the whole body is what
 * every site would pay for it.
 *
 * The walk goes through the body once in the order it runs, with what each name of it holds:
 *   - a read of a name that holds one literal on every path there is that literal, and an
 *     operator over literals its answer (constants.js `fold`);
 *   - the arm a decided test rules out is no code;
 *   - a store no read is left for is its value: `(m = 31 & k, a << m)` at 7 is `a << 7`.
 *     Which stores those are depends on what folded, and what folds on the stores in its way,
 *     so the walk starts from no store read, notes the stores each read left may see, and runs
 *     again until those are the ones it kept.
 *
 * Only what is listed here is followed: scalar operators, tests, stores to names and memory,
 * reads of memory and exact calls of `Math`. A body with anything else has no answer (null): a
 * loop, a closure, a `try`, a call.
 *
 * @module compile/plan/site-body
 */
import { ctx } from '../../ctx.js'
import { MUTATE_OPS, isBlockBody, refsName, REFS_IN_EXPR } from '../../ast.js'
import { pureMath } from '../../evaluation-effects.js'
import { K, core, tagOf } from '../../summary/index.js'
import { ARITH, COMPARE, isLit, valueOf, fold, foldCall } from './constants.js'

const isArr = Array.isArray
const SCALAR = new Set([...ARITH, ...COMPARE, '**', '~', 'u-', 'u+'])
// a node that is no operator of its own: a list, a declaration, a move
const MOVES = new Set([';', '{}', ',', '(', 'let', 'const', '=', 'return', 'str', 'bool'])

/** The operators `n` runs, moves and the `| 0` that names a word aside. */
export const operators = (n) => {
  if (!isArr(n) || n[0] == null || n[0] === 'str' || n[0] === 'bool') return 0
  let k = MOVES.has(n[0]) || n[0] === '|' && isLit(n[2]) && valueOf(n[2]) === 0 ? 0 : 1
  for (let i = 1; i < n.length; i++) k += operators(n[i])
  return k
}

/** `{ body, done }` of `f` at a site whose arguments hold the literals `known` (parameter →
 *  literal): the body left, and how many operators of its path the literals answered. */
export const bodyAt = (f, known) => {
  const kept = new Set()
  for (;;) {
    const before = kept.size, at = walkBody(f, known, kept)
    if (at === null || kept.size === before) return at
  }
}

const walkBody = (f, known, kept) => {
  const view = ctx.summary?.at(f.sig) ?? null
  // A state: what each name of the body holds, `{ lit, from }`: its literal or null, and the
  // stores it may hold the value of. `dead` past a statement that leaves.
  let done = 0, unknown = false, dead = false, env = new Map()
  for (const p of f.sig.params) env.set(p.name, { lit: known.get(p.name) ?? null, from: [] })
  const idle = new Set()

  const number = (n) => isLit(n) ? typeof valueOf(n) === 'number' : tagOf(core(view?.kindOfExpr(n) ?? K.NONE)) === K.NUMBER
  // a value nothing takes runs nothing: a name, a literal, an operator over numbers
  const inert = (n) => typeof n === 'string' || isLit(n) || isArr(n) && (SCALAR.has(n[0]) && n.slice(1).every(c => inert(c) && number(c)) || n[0] === '(' && inert(n[1]))
  const read = (name) => {
    const held = env.get(name)
    if (held === undefined) return name
    if (held.lit !== null) return held.lit.slice()
    for (const s of held.from) kept.add(s)
    return name
  }
  const store = (name, v, node) => { env.set(name, { lit: isLit(v) ? v : null, from: [node] }) }
  const undeclared = (name) => { for (const s of kept) if (s[1] === name) return false; return true }
  const answered = (n) => { if (isLit(n)) done++; return n }
  // both arms of a test the literals left open, from one state
  const arms = (a, b) => {
    const start = env
    env = new Map(start); dead = false
    const x = a(), left = env, leaves = dead
    env = new Map(start); dead = false
    const y = b()
    if (dead) env = left
    else if (!leaves) for (const [name, w] of left) {
      const v = env.get(name)
      if (v === undefined) env.set(name, w)
      else if (v !== w) env.set(name, { lit: v.lit !== null && w.lit !== null && Object.is(valueOf(v.lit), valueOf(w.lit)) && v.lit[0] === w.lit[0] ? v.lit : null, from: [...new Set([...v.from, ...w.from])] })
    }
    dead = dead && leaves
    return [x, y]
  }

  // A list of statements: a sequence's operands are statements of it, one that runs nothing is
  // none, and past one that leaves there is none. A declaration whose value nothing reads is
  // made by the first store after it, where that is a statement of the list.
  const list = (nodes) => {
    const out = [';']
    const put = (c) => {
      if (inert(c)) return
      if (isArr(c) && c[0] === '(') return put(c[1])
      if (isArr(c) && (c[0] === ',' || c[0] === ';' || c[0] === '{}' && !(isArr(c[1]) && (declares(c[1]) || c[1][0] === ';' && c[1].some(declares))))) { for (let i = 1; i < c.length; i++) put(c[i]); return }
      if (isArr(c) && c[0] === '=' && typeof c[1] === 'string') {
        const at = out.findIndex(d => idle.has(d) && d[1][1] === c[1])
        if (at > 0 && !refsName(c[2], c[1], REFS_IN_EXPR) && !out.some((d, i) => i > at && refsName(d, c[1], REFS_IN_EXPR))) { out.splice(at, 1); c = ['let', c] }
      }
      out.push(c)
    }
    for (const n of nodes) { if (dead || unknown) break; put(statement(n)) }
    return out
  }
  const declares = (n) => isArr(n) && (n[0] === 'let' || n[0] === 'const')

  const declare = (op, d, n) => {
    if (!isArr(d) || d[0] !== '=' || typeof d[1] !== 'string') { unknown = true; return n }
    const v = value(d[2])
    store(d[1], v, d)
    if (!kept.has(d) && undeclared(d[1])) return v
    const out = [op, ['=', d[1], v]]
    if (!kept.has(d) && inert(v)) idle.add(out)
    return out
  }

  const statement = (n) => {
    if (!isArr(n)) return n
    const op = n[0]
    if (op === ';') return list(n.slice(1))
    if (op === '{}') return ['{}', list(n.slice(1))]
    if (op === 'let' || op === 'const') return n.length === 2 ? declare(op, n[1], n) : [';', ...n.slice(1).map(d => declare(op, d, n))]
    if (op === 'if') {
      const test = value(n[1], true)
      if (isLit(test)) { done++; const arm = valueOf(test) ? n[2] : n[3]; return arm == null ? [';'] : statement(arm) }
      const [a, b] = arms(() => statement(n[2]), () => n[3] == null ? null : statement(n[3]))
      return b === null ? [op, test, a] : [op, test, a, b]
    }
    if (op === 'return') { const out = n.length > 1 ? [op, value(n[1])] : n; dead = true; return out }
    return value(n)
  }

  const value = (n, test = false) => {
    if (typeof n === 'string') return read(n)
    if (!isArr(n) || n[0] == null || n[0] === 'str' || n[0] === 'bool') return n
    const op = n[0]
    if (SCALAR.has(op)) return answered(fold([op, ...n.slice(1).map(c => value(c))], test))
    if (op === '!') return answered(fold([op, value(n[1], true)], test))
    if (op === '(') { const v = value(n[1], test); return isLit(v) || typeof v === 'string' ? v : [op, v] }
    if (op === ',') {
      const out = n.slice(1).map(c => value(c)), last = out.pop(), rest = out.filter(c => !inert(c))
      return rest.length ? [op, ...rest, last] : last
    }
    if (op === '=' && typeof n[1] === 'string') {
      const v = value(n[2])
      if (!env.has(n[1])) return [op, n[1], v]
      store(n[1], v, n)
      return kept.has(n) ? [op, n[1], v] : v
    }
    if (op === '?:') {
      const c = value(n[1], true)
      if (isLit(c)) { done++; return value(valueOf(c) ? n[2] : n[3], test) }
      const [a, b] = arms(() => value(n[2], test), () => value(n[3], test))
      return [op, c, a, b]
    }
    if (op === '&&' || op === '||') {
      const a = value(n[1], test)
      if (isLit(a)) { done++; return !!valueOf(a) === (op === '||') ? a : value(n[2], test) }
      const [b] = arms(() => value(n[2], test), () => null)
      return fold([op, a, b], test)
    }
    if (op === '.') return [op, member(n[1]), n[2]]
    if (op === '[]' && n.length === 3) return [op, member(n[1]), value(n[2])]
    if (MUTATE_OPS.has(op) && n.length === 3 && isArr(n[1]) && (n[1][0] === '[]' || n[1][0] === '.')) { const at = value(n[1]); return [op, at, value(n[2])] }
    if (op === '()' && pureMath(n[1])) {
      const args = n.length === 3 && isArr(n[2]) && n[2][0] === ',' ? [',', ...n[2].slice(1).map(c => value(c))] : null
      return answered(foldCall([op, n[1], ...(args ? [args] : n.slice(2).map(c => value(c)))]))
    }
    unknown = true
    return n
  }
  // a receiver stays a name: a literal has no members
  const member = (n) => {
    if (typeof n !== 'string') return value(n)
    if (env.has(n)) { const held = env.get(n); if (held.lit !== null) unknown = true; else read(n) }
    return n
  }

  const body = isBlockBody(f.body) ? statement(f.body) : value(f.body)
  return unknown ? null : { body, done }
}
