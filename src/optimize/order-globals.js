/**
 * A module's globals stand in the order of their use (every level).
 *
 * A global's index is a LEB128 in each `global.get` and `global.set`: one byte
 * below 128, two from there. A module of more than 128 globals pays the second
 * byte at every use of the ones past it, and which those were was the order the
 * passes made them in: the program's first, the float pool's (pool-floats.js)
 * after, by first appearance. A literal one kernel reads once stood ahead of a
 * constant every loop reads.
 *
 * The defined globals are put in the order of their uses, most first, ties as
 * they stood; one whose initializer reads another stays behind it. Imported
 * globals keep their places: their indexes come first whatever is done here.
 * A module of 128 globals or fewer is left as written (every index is a byte),
 * and so is one that names a global by number.
 *
 * Measured, 2026-12-14, bench/threegeom at the speed tier (198 globals): 697
 * uses past index 127 before, 89 after.
 *
 * @module optimize/order-globals
 */

const ONE_BYTE = 128
const USES = new Set(['global.get', 'global.set'])

/** Order the defined globals of `ast` (a module) by use count, where an index can cost two bytes. */
export function orderGlobals(ast) {
  if (!Array.isArray(ast) || ast[0] !== 'module') return ast
  const defs = [], slots = []   // the defined globals, and where each stands in the module
  let count = 0
  for (let i = 1; i < ast.length; i++) {
    const n = ast[i]
    if (!Array.isArray(n)) continue
    if (n[0] === 'import') { const g = n[n.length - 1]; if (Array.isArray(g) && g[0] === 'global') count++ }
    else if (n[0] === 'global') {
      // (an unnamed global, or one imported where it is declared, is placed by the module's own order)
      if (typeof n[1] !== 'string' || n[1][0] !== '$') return ast
      for (let k = 2; k < n.length; k++) if (Array.isArray(n[k]) && n[k][0] === 'import') return ast
      defs.push(n); slots.push(i); count++
    }
  }
  if (count <= ONE_BYTE || defs.length < 2) return ast
  const at = new Map(), uses = [], deps = []
  for (let i = 0; i < defs.length; i++) { at.set(defs[i][1], i); uses.push(0); deps.push([]) }
  // every use in the module, and the globals each initializer reads
  let named = true
  const walk = (n, own) => {
    if (USES.has(n[0])) {
      if (typeof n[1] !== 'string' || n[1][0] !== '$') named = false
      else if (at.has(n[1])) { const i = at.get(n[1]); uses[i]++; if (own >= 0) deps[own].push(i) }
    }
    for (let k = 1; k < n.length; k++) if (Array.isArray(n[k])) walk(n[k], own)
  }
  for (let i = 1; i < ast.length; i++) {
    const n = ast[i]
    if (Array.isArray(n)) walk(n, n[0] === 'global' && at.has(n[1]) ? at.get(n[1]) : -1)
  }
  if (!named) return ast
  const order = defs.map((g, i) => i).sort((a, b) => uses[b] - uses[a] || a - b)
  // a global after the ones its initializer reads (the order as written had it so: no cycle)
  const placed = [], out = []
  for (let i = 0; i < defs.length; i++) placed.push(false)
  const place = (i) => {
    if (placed[i]) return
    placed[i] = true
    for (let k = 0; k < deps[i].length; k++) place(deps[i][k])
    out.push(defs[i])
  }
  for (let k = 0; k < order.length; k++) place(order[k])
  for (let k = 0; k < slots.length; k++) ast[slots[k]] = out[k]
  return ast
}
