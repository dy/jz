// A binding the statement list split off takes the slot of the one it continues.
//
// `x = +x` declares a binding of its own (prepare/split-bindings.js), so that
// each holds one value and has its kind. Where both have one wasm type the
// split bought a kind and costs a local: the binding before is dead once the
// next is written, since every later mention reads the next. Such a binding
// keeps the slot, and the function is the one the source wrote:
//
//   (local.set $x1 (f64.neg (local.get $x)))   →   (local.set $x (f64.neg (local.get $x)))
//
// A binding shares when, in the order the body evaluates,
//   • every access of the slot comes before the binding's first write, and the
//     binding is read only after it (a write's operands come before the write),
//   • no loop holds both an access of the slot and a write of the binding: a
//     later pass of the loop would read the slot after the write.
// Runs last before the generic optimizer, so the passes before it see one
// value per local.
import { T } from '../ast.js'
import { findBodyStart } from '../ir.js'
import { isArr } from './vectorize/node-utils.js'

const SPLIT = new RegExp(`^(\\$.*)${T}s(\\d+)$`)
const WRITES = new Set(['local.set', 'local.tee'])

export function shareSplitSlots(fn) {
  if (!isArr(fn) || fn[0] !== 'func') return false
  const bodyStart = findBodyStart(fn)
  if (bodyStart < 0) return false
  const types = new Map(), chains = new Map()
  for (let i = 2; i < bodyStart; i++) {
    const d = fn[i]
    if (!isArr(d) || (d[0] !== 'param' && d[0] !== 'local') || typeof d[1] !== 'string' || d.length !== 3) continue
    types.set(d[1], d[2])
    const m = d[0] === 'local' && SPLIT.exec(d[1])
    if (m) {
      // A later split can extend an earlier split's name. All descendants
      // share one lifetime census, so no rename targets a removed local.
      let root = m[1], parent
      while ((parent = SPLIT.exec(root))) root = parent[1]
      let c = chains.get(root)
      if (!c) chains.set(root, c = [])
      c.push([+m[2], d[1]])
    }
  }
  if (!chains.size) return false
  const tracked = new Set()
  for (const [root, c] of chains) { if (types.has(root)) tracked.add(root); for (const [, name] of c) tracked.add(name) }

  // the accesses of each tracked local and the span of each loop, in evaluation order
  const reads = new Map(), writes = new Map(), loops = []
  let pos = 0, flat = false
  const note = (map, name) => { let l = map.get(name); if (!l) map.set(name, l = []); l.push(pos++) }
  const scan = (n) => {
    if (!isArr(n)) return
    const op = n[0]
    if (op === 'local.get') { if (tracked.has(n[1])) note(reads, n[1]); return }
    if (WRITES.has(op)) {
      if (n.length < 3) { if (tracked.has(n[1])) flat = true; return }
      for (let i = 2; i < n.length; i++) scan(n[i])
      if (tracked.has(n[1])) note(writes, n[1])
      return
    }
    const from = pos
    for (let i = 1; i < n.length; i++) scan(n[i])
    if (op === 'loop') loops.push([from, pos])
  }
  for (let i = bodyStart; i < fn.length; i++) scan(fn[i])
  if (flat) return false

  // (a local's positions are in the order they were met: its first is its least, its last its greatest)
  const NONE = []
  const lastOf = (name) => { const r = reads.get(name) ?? NONE, w = writes.get(name) ?? NONE; return Math.max(r.length ? r[r.length - 1] : -1, w.length ? w[w.length - 1] : -1) }
  const rename = new Map()
  for (const [root, c] of chains) {
    c.sort((a, b) => a[0] - b[0])
    // the slot in progress and the position of its last access: every access of it is before a
    // binding's first write where the last is, and a loop that holds the last and that write holds
    // one of each (a chain of 10,000 bindings asked each of every access before it: 0.45 s of a
    // second's compile, 96 times the 2,500's)
    let slot = null, last = -1
    if (types.has(root)) { slot = root; last = lastOf(root) }
    for (const [, name] of c) {
      const w = writes.get(name) ?? NONE, r = reads.get(name) ?? NONE
      const first = w.length ? w[0] : -1
      const shares = slot != null && first >= 0 && types.get(name) === types.get(slot) &&
        last < first && (!r.length || r[0] > first) &&
        !loops.some(([a, b]) => a <= last && first < b)
      if (shares) rename.set(name, slot)
      else slot = name
      last = lastOf(name)
    }
  }
  if (!rename.size) return false

  // Each list is written back in one pass: a splice for each statement or declaration that goes moves
  // the rest of the list every time, the square of a chain (40,000 statements spent 2.0 of a 6.0
  // second compile here at the level off).
  const apply = (n) => {
    if (!isArr(n)) return
    const list = n === fn || n[0] === 'block' || n[0] === 'loop' || n[0] === 'then' || n[0] === 'else'
    let to = 1
    for (let i = 1; i < n.length; i++) {
      let c = n[i]
      if (isArr(c)) {
        // (a declaration of a binding that shares, among the function's own)
        if (n === fn && i < bodyStart && c[0] === 'local' && rename.has(c[1])) continue
        if ((c[0] === 'local.get' || WRITES.has(c[0])) && rename.has(c[1])) c[1] = rename.get(c[1])
        apply(c)
        // the copy a shared slot makes of itself
        if (WRITES.has(c[0]) && c.length === 3 && isArr(c[2]) && c[2][0] === 'local.get' && c[2][1] === c[1] && c[2].length === 2) {
          if (c[0] === 'local.tee') c = c[2]
          else if (list) continue
        }
      }
      n[to++] = c
    }
    n.length = to
  }
  apply(fn)
  return true
}
