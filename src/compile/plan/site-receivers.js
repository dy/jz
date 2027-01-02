/**
 * A store into a receiver the census cannot read again (`map.get(k).push(v)`,
 * `list.slice().sort(cmp)`) keeps the receiver as the site evaluates it, and
 * lowers the flag to it after the store (compile/analyze/frame-effects.js
 * `kept`, emit/dispatch.js). Where the receiver is the first thing the
 * statement evaluates, it is read once into a local of its own, before the
 * statement, and the site writes into a binding: a named receiver, which the
 * emitter's named paths take (a push rebinds it in place) and the flag reads
 * before the store. The statement's order is kept: the receiver was
 * evaluated first already.
 *
 * @module compile/plan/site-receivers
 */
import { ctx } from '../../ctx.js'
import { T, ASSIGN_OPS, BUILTIN_MEMBER, isBlockBody } from '../../ast.js'
import { freshId } from '../../ir.js'

// The receiver methods the census counts as stores (frame-effects.js
// GROW_METHODS and WRITE_METHODS, the array and collection ones).
const STORE_METHODS = new Set(['push', 'unshift', 'splice', 'pop', 'shift', 'add', 'delete', 'clear', 'set', 'fill', 'copyWithin', 'reverse', 'sort'])
const isName = (e) => typeof e === 'string'
/** A receiver the census reads again for the flag: a name, or a path of names and literal indexes (frame-effects.js `readable`). */
const readable = (e) => isName(e) || (Array.isArray(e) && (
  (e[0] === '.' && readable(e[1]) && isName(e[2])) ||
  (e[0] === '[]' && e.length === 3 && readable(e[1]) && (isName(e[2]) || (Array.isArray(e[2]) && e[2][0] == null)))))
/** A typed array's view, sorted or filled through and never read: the emitter writes the range in place with no
 *  view made (compile/array-view.js, test/typed-sort.js), a shape a local holding the view would hide. */
const isView = (e) => Array.isArray(e) && e[0] === '()' && Array.isArray(e[1]) && e[1][0] === '.' && e[1][2] === 'subarray'
/** The member node (`.`) of a method store `expr` runs through, where the receiver is evaluated first. An
 *  assignment through a member reference (`a().b[k()] = v`) stays whole: the emitter stages the reference
 *  itself, a host's included (emit/assignment.js stagedReference). */
const storeMember = (expr) => {
  if (!Array.isArray(expr)) return null
  if (expr[0] === '()' && Array.isArray(expr[1]) && expr[1][0] === '.' && STORE_METHODS.has(expr[1][2]) && !isView(expr[1][1])) return expr[1]
  return null
}
// Operators that evaluate their first operand first, before anything else of
// theirs runs (ast.js IN_ORDER, the literals, the calls, the tests, the sequences).
const IN_ORDER = new Set(['+', '-', '*', '/', '%', '**', '&', '|', '^', '<<', '>>', '>>>', '<', '<=', '>', '>=',
  '==', '!=', '===', '!==', 'u-', 'u+', '!', '~', 'typeof', 'void', '.', '[]', '[', '{}', ',', '(', '?:', '&&', '||', '??', '()', '...', ':'])
/** The store a statement runs first, with nothing of its own evaluated
 *  before the store's receiver: the statement itself, or the leftmost
 *  operand the statement's operators and literals reach down to. */
const firstStore = (e) => {
  if (!Array.isArray(e) || e[0] == null || e[0] === 'str' || e[0] === 'bool') return null
  const op = e[0]
  if (op === 'return') return e[1] == null ? null : firstStore(e[1])
  if (op === 'const' || op === 'let') return e.length === 2 && Array.isArray(e[1]) && e[1][0] === '=' && isName(e[1][1]) ? firstStore(e[1][2]) : null
  if (ASSIGN_OPS.has(op) && isName(e[1])) return firstStore(e[2])
  const member = storeMember(e)
  if (member !== null) return member
  if (!IN_ORDER.has(op)) return null
  if (op === '()' && Array.isArray(e[1]) && (e[1][0] === '.' || e[1][0] === '[]')) return firstStore(e[1][1])   // a method's receiver runs first
  if (op === '()') return isName(e[1]) ? firstStore(e[2]) : firstStore(e[1])
  if (op === '{}') return e.length > 1 && Array.isArray(e[1]) && e[1][0] === ':' ? firstStore(e[1][2]) : null
  if (op === ':') return firstStore(e[2])
  return e.length > 1 ? firstStore(e[1]) : null
}

/** The node whose operand is the receiver of the store a statement runs first, where that is read into a local, or
 *  null: the member, or the mark that has the builtin's own method called (ast.js BUILTIN_MEMBER). */
const hoistable = (st) => {
  const member = firstStore(st)
  if (member === null || !Array.isArray(member[1])) return null
  const at = member[1][0] === '()' && member[1][1] === BUILTIN_MEMBER ? member[1] : member
  return Array.isArray(receiver(at)) && !readable(receiver(at)) ? at : null
}
const receiver = (at) => at[0] === '.' ? at[1] : at[2]
/** `at`'s receiver, a local in its place. */
const hoisted = (at, local) => { const r = receiver(at); at[at[0] === '.' ? 1 : 2] = local; return r }
/** Read every unreadable receiver of a store at a statement's head into a local before it; whether any was. */
export function hoistSiteReceivers(ast) {
  let changed = false
  const lists = (node) => {
    if (!Array.isArray(node) || node[0] === 'str' || node[0] == null) return
    if (node[0] === ';') {
      for (let i = 1; i < node.length; i++) {
        const at = hoistable(node[i])
        if (at === null) continue
        const local = `${T}site${freshId(ctx)}`
        node.splice(i, 0, ['const', ['=', local, hoisted(at, local)]])
        i++
        changed = true
      }
    }
    // an arrow's expression body is its one statement: it takes a block
    if (node[0] === '=>' && !isBlockBody(node[2])) {
      const at = hoistable(node[2])
      if (at !== null) {
        const local = `${T}site${freshId(ctx)}`
        node[2] = ['{}', [';', ['const', ['=', local, hoisted(at, local)]], ['return', node[2]]]]
        changed = true
      }
    }
    for (let i = 1; i < node.length; i++) lists(node[i])
  }
  lists(ast)
  for (const f of ctx.funcs.list) if (!f.raw && f.body != null) { lists(f.body); if (f.defaults) for (const d of Object.values(f.defaults)) lists(d) }
  return changed
}
