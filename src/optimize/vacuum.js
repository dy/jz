/**
 * watr's vacuum where a call answers with several results.
 *
 * Such a call leaves its results on the stack, each popped by a statement of its own, and one nobody reads is a
 * bare `(drop)`. The pass takes a value and the drop after it out together, and takes a bare drop for that value
 * where another follows: two results stay on the stack, the ones popped after them are each other's, or the module
 * does not validate. A drop in its flat form (`drop`, no node) is not taken so; watr's own rounds make the other form,
 * so they run without the pass where a module pops results (`popsResults`), and it runs here after them.
 *
 * watr has the fix (`vacuum-flat-drop`, 9c5c65d) unpublished: this file goes with the release that holds it.
 *
 * @module optimize/vacuum
 */
import { vacuum as pass } from 'watr/optimize'
import { walkAst } from '../ast.js'

// a statement whose value comes from the stack, by its length as a node
const POPS = { 'local.set': 2, 'local.tee': 2, 'global.set': 2, drop: 1 }

/** Whether a statement of `n` pops a result a call left on the stack. */
export const popsResults = (n) => Array.isArray(n) && (POPS[n[0]] === n.length || n.some(popsResults))

export const vacuum = (m) => {
  walkAst(m, { enter: n => { for (let i = 1; i < n.length; i++) if (Array.isArray(n[i]) && n[i][0] === 'drop' && n[i].length === 1) n[i] = 'drop' } })
  return pass(m)
}
