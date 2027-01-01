/**
 * A write of a local nothing reads after it, by any way the code goes on.
 *
 *   (local.tee $x V)  is V, and (local.set $x V) goes with a V of no effect, else drops it:
 *   (local.set $pc (i32.mul (local.get $i) (i32.const 3))) → nothing
 *   (local.set $r (call $f))                               → (drop (call $f))
 *
 * watr drops dead writes ahead of its strength reduction, which leaves an address's holder unread wherever a
 * pointer took the reads over, and the passes after watr leave such holders in the same way: an index a pointer
 * that jumps stands for (optimize/jump-pointers.js), a value the arms of a select read apart. Asked while every value has
 * a local of its own, ahead of the step that gives one local to values never held at once (watr's `coalesceLocals`):
 * there a dead write has the name of a living one. A value that goes may be all that read another: asked
 * again until nothing goes.
 *
 * A write of what the local holds already is a copy whose two locals that step made one: it goes after it
 * (`dropSelfWrites`).
 *
 * A load is a value of no effect here, and no trap: jz emits none an access of the program could reach past
 * the memory by (an index is checked, or proven, ahead of it).
 *
 * @module optimize/dead-writes
 */
import { findBodyStart } from '../ir.js'
import { liveSeq } from './liveness.js'
import { LISTS, scalarOp, traps } from './op-sets.js'

const isArr = Array.isArray
const LANES = /^(v128|[if]\d+x\d+)\./
/** Whether evaluating `n` does nothing but make its value. */
const idle = (n) => !isArr(n) || (n[0] === 'local.get' || n[0] === 'global.get' || n[0] === 'select' || (scalarOp(n[0]) || LANES.test(n[0]) && !n[0].includes('.store')) && !traps(n)) && n.every(idle)
const isWrite = (n) => n[0] === 'local.set' || n[0] === 'local.tee'

export function dropSelfWrites(node) {
  for (let i = node.length - 1; i > 0; i--) {
    const c = node[i]
    if (!isArr(c)) continue
    if (isWrite(c) && isArr(c[2]) && c[2][0] === 'local.get' && c[2][1] === c[1]) { if (c[0] === 'local.tee') node[i] = c[2]; else node.splice(i, 1) }
    else dropSelfWrites(c)
  }
}

// The writes of `dead` under `n` go, an outer one ahead of one in its value (what goes takes the writes in it along): how many.
const drop = (n, dead) => {
  let gone = 0
  for (let i = n.length - 1; i > 0; i--) {
    const c = n[i]
    if (!isArr(c)) continue
    if (!dead.has(c) || !isArr(c[2])) { gone += drop(c, dead); continue }
    gone++
    if (c[0] === 'local.set' && LISTS.has(n[0]) && idle(c[2])) { n.splice(i, 1); continue }
    drop(c, dead)
    n[i] = c[0] === 'local.tee' ? c[2] : ['drop', c[2]]
  }
  return gone
}

export function dropDeadWrites(module) {
  for (const fn of module) {
    if (!isArr(fn) || fn[0] !== 'func') continue
    const body = findBodyStart(fn)
    for (let gone = 1; gone > 0;) {
      const dead = new Set()
      liveSeq(['func', ...fn.slice(body)], new Set(), new Map(), new Map(), null, null, dead)
      gone = dead.size ? drop(fn, dead) : 0
    }
  }
}
