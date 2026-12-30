/**
 * A store asks once whether the receiver has anything to tell: a compare with one word the
 * module keeps, in place of the runtime's call.
 *
 * Where a running call may have made the value a store puts into a receiver older than it, the
 * store tells the escape log (module/core.js `__esc_put`). The answer is nearly always that
 * there is nothing to tell: the flag stands at the receiver or below (it was told before), and
 * the receiver is younger than every frame that reads the log (`__base`) and than every loop
 * that releases its iterations (`__ibase`). Three globals, a tag and a call for that answer
 * took a seventh of the time of a program that moves disks between piles.
 *
 * So the module keeps `__quiet`: a receiver at that address or above has nothing to tell. It
 * is never under the greatest of the three, and all of memory's top where nobody knows:
 *
 * - whatever may raise one of them (a frame opened, a flag cleared, a floor raised, the host's
 *   own mark) sets it to the top, the next store calls, and the call reads the three again;
 * - what lowers one of them leaves it: too high it only costs a call.
 *
 * With no frame open (`__base` all ones) no store tells anything, and every receiver is quiet.
 *
 * One receiver older than the frames is quiet too: the one the log took last (`__rootl`), while
 * the flag stands at it or below. A scheduler made before the loop that runs it stores the task
 * it runs a hundred thousand times a pass; its address is kept beside (`__told`), and asked past
 * the first question. A write that may raise the flag, or of the log's last, leaves all ones there, the address of
 * nothing. Zero is the address of every function that holds nothing of a frame: one of them told says nothing of
 * another, so it is never kept.
 *
 * `checked` (JZ_DEBUG_INVARIANTS): a store that does not call asks the bounds themselves, and
 * traps where the word was wrong.
 *
 * The pass runs over the whole module once nothing will write the three any more, so no writer
 * is left out: it reads the writes themselves, not a list of who makes them.
 *
 * @module optimize/quiet-receivers
 */
import { cloneNode } from '../ast.js'

const isArr = Array.isArray
const QUIET = '$__quiet', TOLD = '$__told', ESC = '$__esc', BASE = '$__base', ROOT = '$__rootl', PUTS = new Set(['$__esc_put', '$__esc_put_elem'])
const get = (g) => ['global.get', g], zero = () => ['i32.const', 0], top = () => ['i32.const', -1]
const same = (a, b) => a === b || isArr(a) && isArr(b) && a.length === b.length && a.every((x, i) => same(x, b[i]))
const some = (n, f) => isArr(n) && (f(n) || n.some((c, i) => i > 0 && some(c, f)))
const writes = (n) => n[0] === 'local.tee' || n[0] === 'call'

/** The address of the receiver the store's question `n` is of: `(if (value past it) (then (call $__esc_put …)))`,
 *  alone or under tests of the value; null where `n` is no such question, or keeps a value read after it. */
const receiver = (n) => {
  if (!isArr(n) || n[0] !== 'if' || n.length !== 3 || n[2][0] !== 'then' || n[2].length !== 2 || some(n[1], writes)) return null
  const asks = n[1], then = n[2][1]
  if (!isArr(then) || then[0] !== 'call' || !PUTS.has(then[1])) return receiver(then)
  return asks[0] === 'i32.gt_u' ? asks[2] : asks[0] === 'i32.lt_u' ? asks[1] : null
}

/** Whether the write `n` of a bound, in the arm of the condition `test`, only lowers it: to zero, or `if (v < g) g = v`.
 *  The outermost frame's mark never does: all ones, it says that no frame is open, and everything was quiet. */
const lowers = (n, test) => n[1] !== BASE && (isArr(n[2]) && n[2][0] === 'i32.const' && +n[2][1] === 0 ||
  isArr(test) && test[0] === 'i32.lt_u' && same(test[1], n[2]) && same(test[2], get(n[1])))

/** The call of the question `n`. */
const callOf = (n) => n[0] === 'if' ? callOf(n[2][1]) : n

/** Ask each store of `ast` (a module) by the one word, where a store asks at all. */
export function quietReceivers(ast, checked = false) {
  const kept = (g) => ast.some((n) => isArr(n) && n[0] === 'global' && n[1] === g && isArr(n[2]) && n[2][0] === 'mut')
  // (where no frame marks itself nothing is told: the bounds are constants, or gone)
  if (!kept(ESC) || !kept(BASE)) return ast
  const funcs = ast.filter((n) => isArr(n) && n[0] === 'func'), bounds = [ESC, BASE, '$__ibase'].filter(kept), log = kept(ROOT)
  let asked = false
  const ask = (n) => {
    for (let i = 1; i < n.length; i++) {
      const at = receiver(n[i])
      if (at !== null) {
        const other = checked ? () => [['else', ['call', '$__quiet_check', cloneNode(callOf(n[i])[3])]]] : () => []
        const past = log ? ['if', ['i32.ne', cloneNode(at), get(TOLD)], ['then', n[i]], ...other()] : n[i]
        n[i] = ['if', ['i32.lt_u', cloneNode(at), get(QUIET)], ['then', past], ...other()]
        asked = true
      }
      else if (isArr(n[i])) ask(n[i])
    }
  }
  for (const f of funcs) ask(f)
  if (!asked) return ast
  // Every write that may raise a bound leaves the word at the top, and one that may raise the flag or names another receiver no receiver told.
  const raise = (n, test) => {
    for (let i = n.length - 1; i > 0; i--) {
      const c = n[i]
      if (!isArr(c)) continue
      if (c[0] === 'global.set' && (bounds.includes(c[1]) && !lowers(c, test) || log && c[1] === ROOT)) n.splice(i + 1, 0,
        ...c[1] === ROOT ? [] : [['global.set', QUIET, top()]], ...log && (c[1] === ROOT || c[1] === ESC) ? [['global.set', TOLD, top()]] : [])
      raise(c, c[0] === 'then' ? n[i - 1] : null)
    }
  }
  // The call reads the bounds again: nothing told while no frame is open, else the greatest of them.
  const q = '$__q', box = () => ['i64.reinterpret_f64', ['local.get', '$r']], at32 = () => ['i32.wrap_i64', box()]
  const told = () => ['if', ['i32.and', ['i32.ne', at32(), zero()], ['i32.and', ['i64.eq', box(), get(ROOT)], ['i32.ge_u', at32(), get(ESC)]]], ['then', ['global.set', TOLD, at32()]]]
  const greatest = () => bounds.slice(1).map((g) => ['local.set', q, ['select', get(g), ['local.get', q], ['i32.gt_u', get(g), ['local.get', q]]]])
  for (const f of funcs) {
    raise(f, null)
    if (!PUTS.has(f[1])) continue
    const body = f.findIndex((c, i) => i > 1 && isArr(c) && c[0] !== 'export' && c[0] !== 'type' && c[0] !== 'param' && c[0] !== 'result' && c[0] !== 'local')
    f.splice(body, 0, ['local', q, 'i32'],
      ['if', ['i32.eq', get(BASE), top()], ['then', ['global.set', QUIET, zero()], ['return']]],
      ['local.set', q, get(ESC)], ...greatest(), ['global.set', QUIET, ['local.get', q]], ...log ? [told()] : [])
  }
  // (nothing told while no frame is open; else the flag at the receiver or below, and it the log's last or above both marks)
  if (checked) {
    const under = bounds.slice(1).map((g) => ['i32.ge_u', at32(), get(g)]).reduce((a, b) => ['i32.and', a, b])
    ast.push(['func', '$__quiet_check', ['param', '$r', 'f64'], ['if', ['i32.eqz', ['i32.or', ['i32.eq', get(BASE), top()],
      ['i32.and', ['i32.ge_u', at32(), get(ESC)], log ? ['i32.or', ['i64.eq', box(), get(ROOT)], under] : under]]], ['then', ['unreachable']]]])
  }
  const at = ast.findIndex((n) => isArr(n) && n[0] === 'global')
  ast.splice(at, 0, ['global', QUIET, ['mut', 'i32'], top()], ...log ? [['global', TOLD, ['mut', 'i32'], top()]] : [])
  return ast
}
