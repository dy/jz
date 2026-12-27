/**
 * A copy of a local nothing reads: `(local.tee $x (local.get $p))` with `$x` dead past it is
 * `(local.get $p)`. watr's strength reduction runs after the pass of its that drops dead tees, and
 * leaves one wherever an address held for the accesses after it became a pointer they all read.
 *
 * @module optimize/dead-copies
 */
import { findBodyStart } from '../ir.js'
import { liveSeq } from './liveness.js'

const isArr = Array.isArray

export function dropDeadCopies(module) {
  for (const fn of module) {
    if (!isArr(fn) || fn[0] !== 'func') continue
    const found = [], past = new Map(), body = findBodyStart(fn)
    const visit = (n) => {
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (!isArr(c)) continue
        if (c[0] === 'local.tee' && isArr(c[2]) && c[2][0] === 'local.get') { found.push([n, i, c]); past.set(c, null) } else visit(c)
      }
    }
    visit(fn)
    if (!found.length) continue
    liveSeq(['func', ...fn.slice(body)], new Set(), new Map(), new Map(), past)
    for (const [parent, i, tee] of found) if (past.get(tee) && !past.get(tee).has(tee[1])) parent[i] = tee[2]
  }
}
