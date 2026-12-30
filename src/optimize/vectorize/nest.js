// The loops inside a pass: what N passes of the loop around them share there, and where they part.
//
// N passes of an outer loop run its inner loops side by side. A local every pass of a strip sets to one value (an
// inner counter, a row's index, a weight read by them) stays a register of its own, one for the strip; the rest
// take lanes. An inner loop is left alike where its test reads only such values: one branch. Where a pass has a test
// of its own (`if (x * x + y * y > 4) break`) the passes leave apart: the loop runs on while one of them is in it,
// under a mask of those that are, and what a pass takes out of it is kept as it stood when that pass left. A loop in an
// arm some passes do not take opens under the mask of those that do, and does not where none does. An `if` that
// holds a loop, or an element's place, a call or a long arm, is a branch of the strip's, where its test is one value for every pass.
//
//   Outer-loop vectorization: Nuzman and Zaks, "Outer-loop vectorization: revisited for short SIMD architectures",
//   PACT 2008. What passes share and where they part: Karrenberg and Hack, "Whole-function vectorization", CGO 2011.
import { walkAst } from '../../ast.js'
import { isLong } from './cost-model.js'
import { laneAccess, readTest } from './addr-model.js'
import { LOAD_OPS, STORE_OPS } from './lane-tables.js'
import { isArr } from './node-utils.js'

const isLoop = (s) => isArr(s) && s[0] === 'loop'
/** The arms of a flat `if`. */
const armsOf = (s) => s.slice(2)
/** Whether a flat list (flat.js) holds a loop. */
export const hasLoop = (list) => list.some(s => isLoop(s) || isArr(s) && s[0] === 'if' && armsOf(s).some(hasLoop))
const some = (n, f) => { let hit = false; walkAst(n, { enter: c => { if (hit) return false; if (f(c)) hit = true } }); return hit }
const reads = (n, name) => some(n, c => c[0] === 'local.get' && c[1] === name)
const sets = (n, name) => some(n, c => c[0] === 'local.set' && c[1] === name)
const held = (n) => n[0] === 'loop' || n[0] === 'call' || !!LOAD_OPS[n[0]] || !!STORE_OPS[n[0]]
const isHeavy = (s) => armsOf(s).some(a => some(a, held) || isLong(a.slice(1)))
/** Whether a strip of the flat list may branch: it holds a loop, or an `if` worth one. */
export const branches = (list) => list.some(s => isLoop(s) || isArr(s) && s[0] === 'if' && (isHeavy(s) || armsOf(s).some(branches)))
/** The locals `n` sets. */
export const setsIn = (n) => { const out = new Set(); walkAst(n, { enter: c => { if (c[0] === 'local.set') out.add(c[1]) } }); return out }

/**
 * The nest of the flat pass `list` of a loop whose counters `moves` tells, or null where it holds a loop lanes
 * do not run: one that stores. `{ shared, stale, loops, forks }`: `shared`, the locals one
 * register holds for the strip, `stale` those of them the passes leave a loop apart with, whose register is past it no pass's own; `loops`, each loop of the list → `{ parts, carried, after, most }`, whether the passes leave it
 * apart, the locals in lanes a later trip reads, those read past it, and the most trips it runs, or Infinity; `forks`, each `if` of one test for the strip → the locals
 * in lanes read past it. A shared local read past a loop the passes leave apart has a
 * local of its own there, set ahead of each way out (in place; `types` and `fresh` take it).
 */
export function nestOf(list, moves, types, fresh) {
  const varying = new Set(), loops = new Map(), forks = new Map()
  const varies = (n) => some(n, c => c[0] === 'local.get' ? moves(c[1]) || varying.has(c[1]) : c[0] === 'rows')
  let ok = true, grew = true
  const add = (name) => { if (!varying.has(name)) { varying.add(name); grew = true } }
  // (whether what the arm `arm` sets `name` to is read in it alone, and past that: one value for the passes that take it)
  const kept = new Map(), own = (arm, name) => {
    let of = kept.get(arm)
    if (!of) kept.set(arm, of = new Map())
    if (!of.has(name)) of.set(name, laneAccess(arm.slice(1), name, null) !== 'read' && !outside(list, arm, name))
    return of.get(name)
  }
  // (`arm`: the innermost some passes take and others do not. What it sets is each pass's own where another reads it)
  const spread = (list, arm, about) => {
    for (const s of list) {
      if (!isArr(s)) continue
      if (s[0] === 'local.set') { if (varies(s[2]) || arm && !own(arm, s[1])) add(s[1]) }
      else if (s[0] === 'if') {
        const fork = !arm && !varies(s[1])
        if (fork) forks.set(s, new Set()); else forks.delete(s)
        for (const a of armsOf(s)) spread(a, fork ? null : a, about)
      }
      else if (isLoop(s)) {
        loops.set(s, { parts: s.some(e => isArr(e) && e[0] === 'exit' && varies(e[1])), carried: new Set(), after: new Set() })
        spread(s, arm, s)
      } else if (about && STORE_OPS[s[0]]) ok = false
    }
  }
  const settle = () => { for (grew = true; grew && ok;) { grew = false; spread(list, null, null) } return ok }
  if (!settle()) return null
  // (`about`: the loop whose trip `list` is; `fork`: the `if` whose arm it is)
  const partings = (own, about, fork) => {
    for (let i = 0; i < own.length; i++) {
      const s = own[i]
      if (isArr(s) && s[0] === 'if' && (forks.has(s) || armsOf(s).some(hasLoop))) for (const a of armsOf(s)) partings(a, about, s)
      if (!isLoop(s)) continue
      partings(s, s, null)
      if (!loops.get(s).parts) continue
      for (const name of setsIn(s)) {
        if (varying.has(name)) continue
        // the reads its value reaches: those of the statements after, up to the one that sets it next
        let to = i + 1, plain = true
        for (; to < own.length && plain; to++) { if (isArr(own[to]) && own[to][0] === 'local.set' && own[to][1] === name) break; plain = !sets(own[to], name) }
        // (one a loop sets, or that the loop about reads as the trip before left it, or that leaves its arm, is each pass's own)
        if (!plain || to >= own.length && (fork ? outside(list, fork, name) : about && !setFirst(about, name, s))) { add(name); continue }
        const past = own.slice(i + 1, to + 1)
        if (!past.some(t => reads(t, name))) continue
        const left = `$__out${fresh.next++}`
        types.set(left, types.get(name))
        varying.add(left)
        for (let k = 1; k < s.length; k++) if (isArr(s[k]) && s[k][0] === 'exit') s.splice(k++, 0, ['local.set', left, ['local.get', name]])
        for (const t of past) walkAst(t, { enter: n => { for (let k = 1; k < n.length; k++) if (isArr(n[k]) && n[k][0] === 'local.get' && n[k][1] === name) n[k] = ['local.get', left] } })
      }
    }
  }
  for (let more = true; more;) { grew = false; partings(list, null, null); more = grew; if (!settle()) return null }
  // (past a loop or a fork a local is read by what stands outside it, or by the next trip of a loop about it)
  const past = (n, name) => outside(list, n, name) || [...loops].some(([loop, at]) => loop !== n && at.carried.has(name) && some(loop, c => c === n))
  for (const [loop, at] of loops) for (const name of setsIn(loop)) if (varying.has(name)) {
    const after = past(loop, name)
    if (after) at.after.add(name)
    if (readsFirst(loop, name, after)) at.carried.add(name)
  }
  const count = (own) => own.forEach((s, i) => { if (isLoop(s)) { loops.get(s).most = most(own, i); count(s) } else if (isArr(s) && s[0] === 'if') armsOf(s).forEach(count) })
  count(list)
  for (const [fork, after] of forks) for (const name of setsIn(fork)) if (varying.has(name) && past(fork, name)) after.add(name)
  const shared = new Set(), stale = new Set()
  for (const s of list) for (const name of setsIn(s)) if (!varying.has(name)) shared.add(name)
  for (const [loop, { parts }] of loops) if (parts) for (const name of setsIn(loop)) if (shared.has(name)) stale.add(name)
  return { shared, stale, loops, forks }
}

// (a loop counted past this many trips is one of any number)
const COUNTED = 4096
const PASSES = { '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b, '==': (a, b) => a === b, '!=': (a, b) => a !== b }
const constant = (n) => isArr(n) && (n[0] === 'i32.const' || n[0] === 'f64.const') ? Number(n[1]) : NaN
/** The most trips of the loop `own[at]`: where its first way out tests a counter stepped by a constant from a constant
 *  against another, those it runs, and one more where a trip begins ahead of the test; else Infinity. */
const most = (own, at) => {
  const loop = own[at], out = loop.findIndex(s => isArr(s) && s[0] === 'exit'), t = out < 0 ? null : readTest(loop[out][1])
  if (!t || t.tee || !t.signed && t.type !== 'f64') return Infinity
  const name = t.counter, by = loop.findIndex(s => isArr(s) && s[0] === 'local.set' && s[1] === name), step = by < 0 ? null : loop[by][2]
  if (!step || !/\.(add|sub)$/.test(step[0]) || !reads(step[1], name) || loop.some((s, i) => i !== by && isArr(s) && sets(s, name))) return Infinity
  let from = at - 1
  while (from >= 0 && !(isArr(own[from]) && sets(own[from], name))) from--
  const k = constant(step[2]) * (step[0].endsWith('sub') ? -1 : 1), bound = constant(t.bound), holds = PASSES[t.rel]
  let v = from >= 0 && own[from][0] === 'local.set' ? constant(own[from][2]) : NaN, n = 0
  if (!Number.isInteger(k) || !Number.isInteger(v) || Number.isNaN(bound) || !holds || !(step[1][0] === 'local.get')) return Infinity
  if (by < out) v += k
  for (; n < COUNTED; n++, v += k) {
    const yes = t.side === 'left' ? holds(v + t.shift, bound) : holds(bound, v + t.shift)
    if (yes === (t.flips % 2 === 0)) return n + (out > 1 ? 1 : 0)
  }
  return Infinity
}

/** Whether a trip of `loop` sets `name` ahead of its statement `at`, whatever it reads of it. */
const setFirst = (loop, name, at) => {
  for (const s of loop) { if (s === at || reads(s, name)) return false; if (isArr(s) && s[0] === 'local.set' && s[1] === name) return true }
  return false
}
/** Whether anything of `list` outside `loop` reads `name`. */
const outside = (list, loop, name) => {
  const visit = (n) => isArr(n) && n !== loop && (n[0] === 'local.get' && n[1] === name || n.some(visit))
  return list.some(visit)
}
/** Whether a trip of `loop` may read `name` as the trip before left it, or as it stood ahead of the loop, a way out among
 *  its reads where it is read `after`. */
const readsFirst = (loop, name, after) => {
  let hit = false
  // (`def`: set on every way here in this trip)
  const seq = (list, def) => { for (const s of list) def = walk(s, def); return def }
  const walk = (n, def) => {
    if (!isArr(n) || hit) return def
    if (n[0] === 'local.get') { if (n[1] === name && !def) hit = true; return def }
    if (n[0] === 'local.set') { walk(n[2], def); return def || n[1] === name }
    if (n[0] === 'if') { const c = isArr(n[1]) && n[1][0] === 'result' ? 2 : 1, own = walk(n[c], def), ends = [c + 1, c + 2].map(k => isArr(n[k]) ? seq(n[k], own) : own); return ends[0] && ends[1] }
    // (past an inner loop it is set where it is at every way out)
    if (n[0] === 'loop') { let d = def, end = true; for (const s of n) { d = walk(s, d); if (isArr(s) && s[0] === 'exit') end &&= d } return end }
    if (n[0] === 'exit' && after && !def) hit = true
    return seq(n, def)
  }
  seq(loop, false)
  return hit
}
/** Whether a loop the passes leave apart reads elements side by side, one of which a pass that has left has no more.
 *  (One at a place of its own a pass that has left reads at the first bytes of memory.) */
export const strays = (nest, places) => {
  for (const [loop, { parts }] of nest.loops) if (parts && some(loop, n => { const p = LOAD_OPS[n[0]] ? places.get(n) : null; return p && p.kind !== 'still' && !(p.kind === 'each' && p.off <= FAR) })) return true
  return false
}
// (an offset past which the first bytes of memory may not reach)
export const FAR = 0xff00
