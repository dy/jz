/**
 * watr's rounds where a call answers with several results.
 *
 * Such a call leaves its results on the stack, each popped by a statement of its own. A result nobody reads is a bare
 * `(drop)`, which watr's rounds write too, and its vacuum takes a value and the drop after it out together, a bare drop
 * for that value where another follows: two results stay on the stack, the ones popped after them are each other's, or
 * the module does not validate. So the rounds' module is looked over where a function of the program pops a result
 * (`popsMeet`; the runtime's helpers read every result they pop), and one that leaves a result and its pop apart goes
 * through them again without the pass, which runs after them: a drop in its flat form (`drop`, no node) is not taken so.
 *
 * watr has the fix (`vacuum-flat-drop`, 9c5c65d) unpublished: this file goes with the release that holds it.
 *
 * @module optimize/vacuum
 */
import optimize, { mergeBlocks, vacuum as pass } from 'watr/optimize'
import { T, walkAst } from '../ast.js'

const isArr = Array.isArray
// a statement whose value comes from the stack, by its length as a node
const POPS = { 'local.set': 2, 'local.tee': 2, 'global.set': 2, drop: 1 }
const isPop = (n) => isArr(n) ? POPS[n[0]] === n.length : n === 'drop'
const pops = (n) => isArr(n) && (isPop(n) || n.some(c => pops(c)))
const own = (n) => isArr(n) && n[0] === 'func' && !String(n[1]).startsWith('$__')
const resultsOf = (n) => { let k = 0; for (let i = 1; i < n.length; i++) if (isArr(n[i]) && n[i][0] === 'result') k += n[i].length - 1; return k }

/** Whether each pop in the program's functions of `m` finds a value, and a call of several results as many pops. */
const popsMeet = (m) => {
  const results = new Map()
  for (const fn of m) if (isArr(fn) && fn[0] === 'func') results.set(fn[1], resultsOf(fn))
  const meet = (n) => {
    let left = n[0] === 'catch' ? Infinity : 0   // the values the statement before left (a handler starts with what was thrown)
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (isPop(c)) { if (left-- < 1) return false; continue }
      if (!isArr(c)) continue
      if (left > 1 || !meet(c)) return false
      left = c[0] === 'call' ? results.get(c[1]) ?? 1 : resultsOf(c)
    }
    return true
  }
  return m.every(fn => !own(fn) || meet(fn))
}

// watr's dedupe reads a name by its text: a function's `$n` that is the module's (`global.get $n`) as the local `$n`
// the function has too, and two functions alike but for the global each reads as one. A local whose name the module
// has takes another. (The fix is ae7f34c, on the same branch.)
const LOCAL = new Set(['param', 'local', 'local.get', 'local.set', 'local.tee'])
const namesApart = (m) => {
  const names = new Set()
  for (const n of m) {
    const name = !isArr(n) ? null : n[0] === 'import' && isArr(n[3]) ? n[3][1] : n[1]
    if (typeof name === 'string' && name.startsWith('$')) names.add(name)
  }
  for (const fn of m) {
    if (!isArr(fn) || fn[0] !== 'func' || !fn.some(c => isArr(c) && (c[0] === 'param' || c[0] === 'local') && names.has(c[1]))) continue
    walkAst(fn, { enter: n => { if (LOCAL.has(n[0]) && names.has(n[1])) n[1] += T + 'own' } })
  }
  return m
}

/** watr's `optimize`, its rounds right by every result a call leaves and by a name of two kinds. */
export const watOptimize = (m, opts) => {
  const out = optimize(namesApart(m), opts)
  if (!opts || !m.some(fn => own(fn) && pops(fn)) || popsMeet(out)) return out
  return mergeBlocks(vacuum(optimize(m, { ...opts, vacuum: false })))
}

export const vacuum = (m) => {
  walkAst(m, { enter: n => { for (let i = 1; i < n.length; i++) if (isArr(n[i]) && n[i][0] === 'drop' && n[i].length === 1) n[i] = 'drop' } })
  return pass(m)
}
