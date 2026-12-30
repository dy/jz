// The products of a sum that a loop never changes, added up once ahead of it.
//
//   s = 0; s += a0 * b0; s += a1 * b1; s += a2 * b2; s += a3 * b3        (a0, b0 the loop sets; the others stand)
//
//   t = 0 + a1 * b1 + a2 * b2 + a3 * b3                                  ahead of the loop
//   s = t; s += a0 * b0                                                  in it
//
// The products alone leave a loop by the motion of what stands in it (licm.js); what joins them is another sum, its
// terms in another order, which differs from the source's in the last places: README's "Float results at 'speed'",
// and what LLVM does with a sum of a loop under -fassociative-math. Products alone: a number a source adds and takes
// off again, to round or to keep what an addition lost, stays where it stands.
import { walkAst } from '../ast.js'
import { arithmetic, LISTS } from './op-sets.js'

const isArr = Array.isArray, BRANCH = new Set(['br', 'br_if', 'br_table', 'br_on_null', 'br_on_non_null'])
const get = (name) => ['local.get', name], isGet = (n, name) => isArr(n) && n[0] === 'local.get' && n[1] === name
const zero = (n) => isArr(n) && n[0] === 'f64.const' && Number(n[1]) === 0

/** Gather the standing products of the sums in the loops of `fn`. `fresh(tag, type)`: the name of a new local. */
export function gatherStanding(fn, fresh) {
  /** The sums of what stands in `loop`, taken out of it: the statements ahead of it that make them. */
  const gather = (loop) => {
    const moved = new Set(), ahead = []
    walkAst(loop, { enter: n => { if (n[0] === 'local.set' || n[0] === 'local.tee') moved.add(n[1]) } })
    const still = (n) => !isArr(n) || (n[0] !== 'local.get' || !moved.has(n[1])) && n.every(still)
    const stands = (n) => isArr(n) && n[0] === 'f64.mul' && arithmetic(n) && still(n)
    const lead = (terms) => { const name = fresh('stand', 'f64'); ahead.push(['local.set', name, terms.reduce((a, b) => ['f64.add', a, b])]); return get(name) }
    // A sum written as one expression
    const tree = (n) => {
      if (!isArr(n) || n[0] === 'loop') return n
      if (n[0] !== 'f64.add') { for (let i = 1; i < n.length; i++) n[i] = tree(n[i]); return n }
      const terms = []
      const rest = (n) => {
        if (stands(n)) { terms.push(n); return null }
        if (!isArr(n) || n[0] !== 'f64.add') return tree(n)
        const a = rest(n[1]), b = rest(n[2])
        return a && b ? ['f64.add', a, b] : a ?? b
      }
      const others = rest(n)
      return terms.length < 2 ? n : others ? ['f64.add', others, lead(terms)] : lead(terms)
    }
    // A sum a statement a term: the local set, then set to itself and one more, nothing between them reading it
    const steps = (list) => {
      const open = new Map(), gone = new Set()
      const close = (name) => {
        const sum = open.get(name)
        if (!sum || !open.delete(name) || sum.at.length + (zero(sum.first[2]) ? 1 : 0) < 2) return
        const { first, at } = sum, terms = at.map(j => stepOf(list[j]))
        first[2] = zero(first[2]) ? lead([first[2], ...terms]) : ['f64.add', first[2], lead(terms)]
        for (const j of at) gone.add(j)
      }
      const stepOf = (s) => s[0] !== 'local.set' || !isArr(s[2]) || s[2][0] !== 'f64.add' ? null : isGet(s[2][1], s[1]) ? s[2][2] : isGet(s[2][2], s[1]) ? s[2][1] : null
      // (a way out of the list may read any of them where it leads)
      const closeAll = (n) => walkAst(n, { enter: n => { if (BRANCH.has(n[0])) for (const name of [...open.keys()]) close(name); else if (n[0] === 'local.get' || n[0] === 'local.set' || n[0] === 'local.tee') close(n[1]) } })
      for (let j = 1; j < list.length; j++) {
        const s = list[j]
        if (!isArr(s)) continue
        const term = open.size ? stepOf(s) : null, sum = term && open.get(s[1])
        if (!sum) { if (open.size) closeAll(s) } else { closeAll(term); if (open.get(s[1]) === sum && stands(term)) sum.at.push(j) }
        if (s[0] === 'local.set' && !open.has(s[1]) && isArr(s[2])) { let own = false; walkAst(s[2], { enter: n => { if (isGet(n, s[1])) own = true } }); if (!own) open.set(s[1], { first: s, at: [] }) }
      }
      for (const name of [...open.keys()]) close(name)
      if (gone.size) list.splice(0, list.length, ...list.filter((_, j) => !gone.has(j)))
    }
    walkAst(loop, { enter: n => { if (n[0] === 'loop' && n !== loop) return false; if (LISTS.has(n[0])) steps(n) } })
    for (let i = 1; i < loop.length; i++) loop[i] = tree(loop[i])
    return ahead
  }
  // (the loops within first: what they leave ahead of them is a sum of the loop about them)
  const walk = (list) => {
    for (let i = 1; i < list.length; i++) {
      const n = list[i]
      if (!isArr(n)) continue
      walk(n)
      if (n[0] !== 'loop') continue
      const ahead = gather(n)
      list.splice(i, 0, ...ahead)
      i += ahead.length
    }
  }
  // (what a throw leaves in the locals its handler may read)
  let caught = false
  walkAst(fn, { enter: n => { if (caught) return false; if (n[0] === 'try_table' || n[0] === 'try') caught = true } })
  if (!caught) walk(fn)
}
