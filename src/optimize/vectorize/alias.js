import { cloneNode, nodeKey, walkAst } from '../../ast.js'
import { constNum, hasSideEffect, isI32Const, isLocalGet, laneAccess, readStep } from './addr-model.js'
import { normTee } from './idioms.js'
import { difference, index, memop } from '../address.js'
import { isArr } from './node-utils.js'
import { shut, stripLoops, strips } from './scaffold.js'

// ---- Distances between two sites ----
//
// Every index here is affine in the counters, so the distance between two sites is one form
// for the whole loop: the difference of their sums (optimize/address.js index), where a counter
// cancels. A constant distance is decided by the order a strip runs the two sites in; any other
// is tested where the strip opens (gateStrips below).

/** A reader that takes each local of `defs` (an index temporary, a copy) as the value it holds. */
const through = (defs) => {
  const look = n => n[0] === 'local.get' && defs.has(n[1]) ? { e: defs.get(n[1]), look } : undefined
  return look
}
// (the order a distance's terms are written in, as one subtree whichever tee carries it)
const formKey = n => nodeKey(normTee(n))

/** `a − b` in elements, its terms `{ key, node, coeff }` in one order, oriented so equal and
 *  opposite distances share one form. */
function distance(a, b, look) {
  const d = difference(index(a, look), index(b, look))
  const terms = [...d.terms.values()].map(t => ({ key: formKey(t.node), node: t.node, coeff: t.scale })).sort((x, y) => x.key < y.key ? -1 : x.key > y.key ? 1 : 0)
  let k = d.k
  if (terms.length && terms[0].coeff < 0) { for (const t of terms) t.coeff = -t.coeff | 0; k = -k | 0 }
  return { k, terms }
}

const distanceExpr = ({ k, terms }) => {
  let e = null
  for (const { node, coeff } of terms) {
    if (e && coeff === -1) { e = ['i32.sub', e, cloneNode(node)]; continue }
    const t = coeff === 1 ? cloneNode(node) : ['i32.mul', cloneNode(node), ['i32.const', coeff]]
    e = e ? ['i32.add', e, t] : t
  }
  return k ? ['i32.add', e, ['i32.const', k]] : e
}

// ---- Two bases that may be one array ----
//
// Different base expressions do not make different arrays: a function's two parameters can
// name one (`up(x, x)`), as a chosen binding can (`const p = flag ? x : y`), and a view can sit
// inside another. So every store answers for every other access of the scalar loop, where the
// strip's bound is set, past the preamble it reads. A failed test leaves the strip empty, and
// the scalar loop every lift keeps runs every iteration; a pair no test can decide keeps the
// loop scalar. A lift with no strip keeps the loop's order (`ordered`: `memory.copy`, which
// guards its own window, a pixel's channels as lanes) or stays scalar.
//
// `distinctParams` proves two bases apart: nothing to test. Two pointers need only one test,
// P ≠ Q: a base the pointer proof takes is where an allocation starts (an allocator's result, a
// pointer's own offset, a parameter narrowed from one), never inside one, as a view's elements
// are reached through its descriptor. So two pointers are one array or two, sites at one index
// need no test (the same element, or none of it), and any others P ≠ Q. The test runs at every
// entry of the loop, often a short one, so this is the case to reach. A site at a fixed offset
// of a pointer (`seed[1]`, its address set ahead of the loop) is in that pointer's array as a
// moving one is, and meets a site of another pointer nowhere if they differ, however the other
// moves: a store at a Number's truncation, which no window of bytes bounds, among them.
//
// Otherwise it comes to bytes. Sites moving at one step S per iteration hold a distance D, read
// at entry: a strip of L lanes is the scalar loop when D = 0 (one element, in order) or
// |D| ≥ L·S. Sites at other steps (`pcm[i] = f[i]`, 2 bytes against 8; `tw[k]` with `k += step`)
// meet nowhere only if the bytes they touch over the loop left are disjoint. An address
// monotone over the iterations touches bytes between where it starts and where it ends.

const accessWidth = op => {
  const m = /(?:load|store)(8|16|32)/.exec(op)
  return m ? +m[1] / 8 : op.startsWith('v128') ? 16 : op.startsWith('i32') || op.startsWith('f32') ? 4 : 8
}

const isAccess = n => typeof n[0] === 'string' && /\.(load|store)/.test(n[0])

/** The sites of a loop, each at its byte address, memarg included, and its place in the
 *  order an iteration runs them (`order`: an access after its operands, so a load in a
 *  store's value runs before the store). */
function memorySites(loop) {
  const sites = [], open = []
  let order = 0
  walkAst(loop, { enter: n => {
    if (!isAccess(n)) return
    let i = 1, off = 0
    for (; typeof n[i] === 'string'; i++) if (n[i].startsWith('offset=')) off = +n[i].slice(7)
    const s = { node: n, store: n[0].includes('.store'), width: accessWidth(n[0]), ptr: n[i], addr: off ? ['i32.add', n[i], ['i32.const', off]] : n[i] }
    sites.push(s); open.push(s)
  }, exit: n => { if (isAccess(n)) open.pop().order = order++ } })
  return sites
}

/** What a loop's addresses stand on. `defs`: one i32 definition ahead of every read (`$cse =
 *  base + (i << 3)`) is that value, as every recognizer reads it. `copies`: a preamble local
 *  computing what an earlier one does, which a recognizer reads as a base of its own. `pre`: a
 *  local the preamble writes once, by a statement of its own, to its value there; `preWritten`:
 *  every local the preamble writes. `steps`: a local written once, by a constant or an
 *  invariant, moves by it. `written`: every local the loop writes. */
function addressFacts(node, loop, fnLocals) {
  const defs = new Map(), body = loop.slice(2), count = new Map(), held = new Map(), steps = new Map()
  const isWrite = n => (n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string' && n.length === 3
  walkAst(loop, { enter: n => { if (isWrite(n)) count.set(n[1], (count.get(n[1]) || 0) + 1) } })
  walkAst(loop, { enter: n => {
    if (!isWrite(n) || count.get(n[1]) !== 1 || fnLocals.get(n[1]) !== 'i32') return
    const st = readStep(['local.set', n[1], n[2]])
    if (st && st.type === 'i32' && (st.by != null ? true : st.op === 'i32.add' && !count.has(st.amount[1]))) steps.set(n[1], st.by != null ? ['i32.const', st.by] : st.amount)
    else if (laneAccess(body, n[1]) === 'write') defs.set(n[1], n[2])
  } })
  const copies = new Map(defs), pre = new Map(), preCount = new Map()
  for (const c of node) {
    if (c === loop) break
    if (!isArr(c)) continue
    walkAst(c, { enter: n => { if (isWrite(n)) preCount.set(n[1], (preCount.get(n[1]) || 0) + 1) } })
    if (c[0] !== 'local.set' || fnLocals.get(c[1]) !== 'i32') continue
    pre.set(c[1], c[2])
    const key = nodeKey(normTee(c[2])), first = held.get(key)
    if (first) copies.set(c[1], ['local.get', first])
    else held.set(key, c[1])
  }
  for (const [name, k] of preCount) if (k !== 1) pre.delete(name)
  return { defs, copies, pre, preWritten: new Set(preCount.keys()), steps, written: new Set(count.keys()) }
}

/** The test `D = 0 or |D| ≥ span`. */
const apart = (d, span) => {
  const D = distanceExpr(d)
  return ['i32.or', ['i32.eqz', D],
    ['i32.ge_u', ['i32.add', cloneNode(D), ['i32.const', span - 1]], ['i32.const', 2 * span - 1]]]
}

/** Close the strips of the lift `r` of `node` behind the test its stores need: the lift, or
 *  null when some pair cannot be tested and the loop stays scalar. `distinct`: the parameters
 *  proven separate allocations. `globals`: the copies of settled globals (optimize/address.js roots). */
export function gateStrips(r, node, fnLocals, distinct, pointerOf, globals) {
  const { wrapper } = r
  const loop = node.find(c => isArr(c) && c[0] === 'loop')
  const sites = loop ? memorySites(loop) : []
  if (!sites.some(s => s.store)) return r
  const { defs, copies, pre, preWritten, steps, written } = addressFacts(node, loop, fnLocals)
  for (const [local, g] of globals ?? []) if (!copies.has(local) && !written.has(local)) copies.set(local, g)
  const byDefs = through(defs), byCopies = through(copies)
  // The statements a lift runs lane by lane, in the loop's order (an outer strip's epilogue):
  // two of their sites on one base meet as the loop meets them.
  const inOrder = new Set()
  for (const s of r.inOrder ?? []) walkAst(s, { enter: n => { if (isAccess(n)) inOrder.add(n) } })
  const expand = n => !isArr(n) ? n : isLocalGet(n) && defs.has(n[1]) ? expand(defs.get(n[1])) : n[0] === 'local.tee' ? expand(n[2]) : n.map(expand)
  const invariant = n => {
    let ok = !hasSideEffect(n)
    walkAst(n, { enter: c => { if (c[0] === 'local.tee' || (c[0] === 'local.get' && written.has(c[1]))) ok = false } })
    return ok
  }
  const SCALED = new Set(['i32.shl', 'i32.mul', 'f64.mul'])
  const SUM = new Set(['i32.add', 'i32.sub', 'f64.add', 'f64.sub'])
  // How `n` moves with the iterations: 0 not at all, 1 linearly in the counters, 2 as one
  // truncated linear float; null when no bound on it follows from its ends.
  const motion = n => {
    if (invariant(n)) return 0
    if (!isArr(n)) return null
    if (isLocalGet(n)) return steps.has(n[1]) ? 1 : null
    if (SUM.has(n[0])) {
      const a = motion(n[1]), b = motion(n[2])
      return a == null || b == null || (a && b && a + b > 2) ? null : a || b
    }
    if (SCALED.has(n[0])) return motion(n[2]) === 0 ? motion(n[1]) : n[0] !== 'i32.shl' && motion(n[1]) === 0 ? motion(n[2]) : null
    if (n[0] === 'f64.convert_i32_s' || n[0] === 'i32.wrap_i64') return motion(n[1])
    return n[0] === 'i64.trunc_sat_f64_s' ? motion(n[1]) && 2 : null
  }
  // A site's base as the recognizers read one: of its address `B + offset`, the operand that
  // does not move while the other does (matchStrideAddr), here with temporaries resolved by
  // `by`. A local or a global; null where neither operand is one.
  const leaf = n => (isLocalGet(n) && !written.has(n[1])) || (isArr(n) && n[0] === 'global.get')
  const baseOf = (addr, by) => {
    let n = addr
    for (;;) {
      if (isArr(n) && n[0] === 'local.tee' && n.length === 3) n = n[2]
      else if (isLocalGet(n) && by.has(n[1])) n = by.get(n[1])
      else break
    }
    if (!isArr(n) || n[0] !== 'i32.add' || n.length !== 3) return null
    const resolve = x => isLocalGet(x) && by.has(x[1]) ? resolve(by.get(x[1])) : x
    const a = resolve(n[1]), b = resolve(n[2])
    return leaf(a) && !invariant(b) ? a : leaf(b) && !invariant(a) ? b : null
  }
  // The pointer an address is an offset of, where no operand of it moves (`t[0]`, an element
  // address set ahead of the loop): the address itself, or the one operand of its sum that is
  // a pointer neither the loop nor its preamble writes, past the definitions of its
  // temporaries there; the other operand reads no pointer. Its site is in that array as a
  // moving one is: an access the program runs is within the bounds of its own.
  const pointer = x => isLocalGet(x) && !written.has(x[1]) && !preWritten.has(x[1]) && pointerOf(x[1])
  const defOf = n => isArr(n) && n[0] === 'local.tee' && n.length === 3 ? n[2]
    : isLocalGet(n) ? defs.get(n[1]) ?? (!written.has(n[1]) ? pre.get(n[1]) : undefined) : undefined
  const readsPointer = (n, depth = 0) => {
    let hit = false
    walkAst(n, { enter: c => {
      if (hit || !isLocalGet(c)) return
      const d = defOf(c)
      if (d === undefined ? pointerOf(c[1]) : depth >= 8 || readsPointer(d, depth + 1)) hit = true
    } })
    return hit
  }
  const pointerAt = (addr, depth = 0) => {
    let n = addr, k = depth
    for (let d; k < 8 && !pointer(n) && (d = defOf(n)) !== undefined; k++) n = d
    if (pointer(n)) return n[1]
    if (k >= 8 || !isArr(n) || n[0] !== 'i32.add' || n.length !== 3) return null
    const a = pointerAt(n[1], k + 1), b = pointerAt(n[2], k + 1)
    return a && !b && !readsPointer(n[2]) ? a : b && !a && !readsPointer(n[1]) ? b : null
  }
  const key = n => n && nodeKey(n)
  for (const s of sites) {
    s.at = expand(s.addr)
    s.motion = motion(s.at)
    s.raw = key(baseOf(s.ptr, defs))
    const base = baseOf(s.ptr, copies)
    s.same = key(base)
    // (a pointer: two are one array or two)
    s.base = isLocalGet(base) && pointerOf(base[1]) ? base[1] : base == null && s.motion === 0 ? pointerAt(s.ptr) : null
    // bytes an iteration, where they are one number
    s.step = s.motion === 0 ? 0 : null
    if (s.motion === 1) {
      let step = 0
      for (const t of index(s.addr, byDefs).terms.values()) {
        const by = isLocalGet(t.node) ? steps.get(t.node[1]) : null
        if (by && isI32Const(by)) step += t.scale * constNum(by)
        else if (by || !invariant(t.node)) { step = null; break }
      }
      s.step = step
    }
  }
  const separate = d => {
    const bases = d.terms.filter(t => isLocalGet(t.node) && distinct?.has(t.node[1]))
    return bases.some(t => t.coeff === 1) && bases.some(t => t.coeff === -1)
  }
  const pairs = new Map(), unequal = new Map(), meets = []
  for (const st of sites) {
    if (!st.store) continue
    for (const s of sites) {
      if (s === st) continue
      const d = distance(s.addr, st.addr, byCopies)
      // One base as the recognizers read bases. A constant distance is the strip's order to
      // keep (`meets`, decided where the strip's lanes are known); any other distance is the
      // test below.
      if (s.raw && s.raw === st.raw) {
        if (inOrder.has(s.node) && inOrder.has(st.node)) continue
        if (!d.terms.length) {
          if (!s.store || s.order < st.order) meets.push(s.order < st.order ? { a: s, b: st, D: -d.k | 0 } : { a: st, b: s, D: d.k })
          continue
        }
      }
      if (!d.terms.length && !d.k) continue
      if (separate(d)) continue
      if (s.same !== st.same && s.base && st.base && s.base !== st.base) {
        if (d.terms.length === 2 && !d.k) continue
        unequal.set([s.base, st.base].sort().join(), [s.base, st.base])
        continue
      }
      const key = nodeKey([d.k, d.terms.map(t => [t.key, t.coeff]), s.at, st.at])
      if (!pairs.has(key)) pairs.set(key, { d, s, st })
    }
  }
  if (!pairs.size && !unequal.size && !meets.length) return r
  // A site's address with each counter stepped `tail` times: the iterations left, so the far
  // end holds whether the counters step before the access or after it.
  const last = (n, tail) => !isArr(n) ? n : isLocalGet(n) && steps.has(n[1])
    ? ['i32.add', n, ['i32.mul', cloneNode(tail), cloneNode(steps.get(n[1]))]] : n.map(c => last(c, tail))
  // `a` wholly below `b`: every address of `a` that can be its highest under every one of `b`
  // that can be its lowest.
  const below = (a, b, tail) => {
    const ends = (s, up) => s.step == null ? [s.at, last(s.at, tail)] : [s.step && (s.step > 0) === up ? last(s.at, tail) : s.at]
    let all = null
    for (const hi of ends(a, true)) for (const lo of ends(b, false)) {
      const t = ['i32.le_u', ['i32.add', cloneNode(hi), ['i32.const', a.width]], cloneNode(lo)]
      all = all ? ['i32.and', all, t] : t
    }
    return all
  }
  // The test a strip of `lanes` from `iv` to `bound` needs, `true` for none, null for none that
  // holds.
  const open = ({ iv, lanes, bound, dir = 1 }) => {
    // A strip runs each site for all its iterations before the next site, `a` before `b`:
    // `b` of iteration j − k touching what `a` of j touches, for 0 < k < lanes, is the
    // order the scalar loop runs them reversed (a later step's load before an earlier
    // step's store, `a[2i + 2] = a[2i] + 1`). At k ≤ 0, or k past the strip, it is kept.
    for (const { a, b, D } of meets) {
      if (a.step == null || a.step !== b.step) return null
      for (let k = 1; k < lanes; k++) { const x = D - a.step * k; if (x > -b.width && x < a.width) return null }
    }
    // (two sites of one array: their distance is the program's, which may fail the test as it
    // runs, `own`; any other pair's test, `test`)
    // (a test two pairs share, as the pairs of one distance do, is made once)
    let test = null, own = null
    const made = new Set(), once = t => !made.has(nodeKey(t)) && made.add(nodeKey(t))
    const and = t => { if (once(t)) test = test ? ['i32.and', test, t] : t }
    for (const [p, q] of unequal.values()) and(['i32.ne', ['local.get', p], ['local.get', q]])
    for (const { d, s, st } of pairs.values()) {
      if (s.motion == null || st.motion == null) return null
      const one = s.raw && s.raw === st.raw
      if (s.step === st.step && s.width === st.width && s.width <= Math.abs(s.step)) {
        const S = Math.abs(s.step)
        if (d.terms.length) { const t = apart(d, S * lanes); if (!one) and(t); else if (once(t)) own = own ? ['i32.and', own, t] : t; continue }
        // a fixed distance: the elements of other iterations, interleaved or not
        const r = ((d.k % S) + S) % S
        if (r ? r < s.width || S - r < s.width : Math.abs(d.k) < S * lanes) return null
        continue
      }
      if (!bound) return null
      // (a strip counting down runs from iv to its low end, `bound` inclusive)
      const tail = dir < 0 ? ['i32.add', ['i32.sub', ['local.get', iv], cloneNode(bound)], ['i32.const', 1]] : ['i32.sub', cloneNode(bound), ['local.get', iv]]
      and(['i32.or', below(s, st, tail), below(st, s, tail)])
    }
    return test || own ? { test, own } : true
  }
  // A test of two sites of one array, a distance the program sets and may fail as it runs (the
  // first stage of a butterfly, its pairs one element apart), skips the strip whole where it
  // fails: the strip loop of the limit's local (scaffold.js simdLoop), and the limit's setting
  // where it stands just ahead of it. A test of two arrays, which fails only where a caller
  // hands the same one twice, is the limit's condition, no branch taken where it holds.
  const both = (a, b) => a && b ? ['i32.and', a, b] : a || b
  const limits = []
  const gate = (parent) => {
    for (let i = 1; i < parent.length; i++) {
      const c = parent[i]
      if (!isArr(c)) continue
      const at = strips.get(c)
      if (!at) { if (!gate(c)) return false; continue }
      const o = open(at)
      if (!o) return false
      found = true
      if (o === true) continue
      if (at.block) parent[i] = ['if', both(o.own, o.test), ['then', c]]
      else if (o.own && parent[0] === 'local.set' && i === 2 && typeof parent[1] === 'string') limits.push([parent, i, o, at])
      else parent[i] = ['select', c, shut(at), both(o.own, o.test)]
    }
    return true
  }
  let found = false
  if (!gate(wrapper)) return null
  for (const [set, i, { own, test }, at] of limits) {
    let loop = null
    walkAst(wrapper, { enter: (n, p, k) => { if (!loop && stripLoops.get(n) === set[1] && p) loop = [p, k] } })
    if (!loop) { set[i] = ['select', set[i], shut(at), both(own, test)]; continue }
    if (test) set[i] = ['select', set[i], shut(at), test]
    const [list, k] = loop
    const from = list[k - 1] === set ? k - 1 : k
    list.splice(from, k - from + 1, ['if', own, ['then', ...list.slice(from, k + 1)]])
  }
  return found || r.ordered ? r : null
}

// ---- Strips that wait for the stores about them ----
//
// A processor hands a load the bytes of a store on its way to the cache only where one store
// holds them all. A lane load over elements stored one at a time just before waits until those
// stores have retired, and what reads the lanes waits with it, while the loop as written reads
// each element forwarded and runs beside the rounds that stored. A ring's running sum taken
// again once a lap (bench/movavg, a ring of 16) took 1.55 times its time in lanes on an EPYC
// 9V74 and 1.12 on a Xeon 8573C, and its own time on an Apple M4. The wait is one for an entry of the
// strips, whatever their trips, and what lanes save grows with the trips: such strips run at
// WAIT_TRIPS trips or more, the loop as written below (bench/_loops/resum.mjs, by ring length).
//
// Held to strips in an arm of the round, entered some rounds and not others. Strips every
// round enters are the loop's main work, and theirs is a trade between processors: a filter's
// 16 taps over its ring run as written in 0.52 times the lanes' time on an EPYC 9V45, 1.23 on a
// Xeon 6975P-C, 1.49 on an M4. And held to stores that stand ahead of the strips in their
// round, a few instructions before the lane load (GCC counts the same distance in instructions,
// `x86-stlf-window-ninsns`). A store that follows the strips is a round away when they next
// read it: a predictor's eight weights stepped in an arm from a history the round then
// rewrites (bench/decode-tta) took 1.03 times its time without the lanes on the 9V74 and 1.02
// on the 8573C.
const WAIT_TRIPS = 32

/** Whether `v` steps the local `name` by a constant. */
const stepsBy = (v, name) => isArr(v) && (v[0] === 'i32.add' || v[0] === 'i32.sub') && v.length === 3 && isLocalGet(v[1], name) && isI32Const(v[2])

/** The bytes a lane load reads. */
const laneBytes = (op) => op === 'v128.load' ? 16 : op.includes('x') || op.includes('load64') ? 8 : op.includes('load32') ? 4 : op.includes('load16') ? 2 : 1

/** The writes of each local under `n`, name → values, into `into`; the subtree `but` left out. */
export const writesUnder = (n, into, but = null) => {
  walkAst(n, { enter: c => {
    if (c === but) return false
    if ((c[0] === 'local.set' || c[0] === 'local.tee') && typeof c[1] === 'string' && c.length === 3) (into.get(c[1]) ?? into.set(c[1], []).get(c[1])).push(c[2])
  } })
  return into
}

/**
 * The lift `r` of the block `over`, which stands in an arm of a round of the loop `about`: its
 * strips behind WAIT_TRIPS trips where a lane load of theirs stands on a base the round stores
 * to in narrower pieces ahead of it. What the lift runs ahead of the loop as
 * written runs under the test, in place; null where the loop never runs that many (`trips`, its
 * most where the emitter knows). The stores are a round's own statements: one inside another
 * loop is that loop's, lanes itself where it lifts. A base is what an address adds its index
 * to, read through the locals written once and through a pointer's steps (`writes`: the
 * function's).
 */
export function gateWaits(r, over, about, writes, trips) {
  const own = writesUnder(r.wrapper, new Map(), over)
  const look = (n) => {
    if (n[0] !== 'local.get') return undefined
    let seed = null
    for (const v of writes.get(n[1]) ?? own.get(n[1]) ?? []) {
      if (stepsBy(v, n[1])) continue
      if (seed) return undefined
      seed = v
    }
    return seed ? { e: seed, look } : undefined
  }
  const bases = (addr) => {
    const sum = index(addr, look), out = []
    if (sum) for (const [key, t] of sum.terms) if (t.scale === 1) out.push(key)
    return out
  }
  const stored = new Map()
  let ahead = true
  const round = (n) => {
    if (!ahead || !isArr(n) || (n[0] === 'loop' && n !== about)) return
    if (n === over) { ahead = false; return }
    if (typeof n[0] === 'string' && n[0].includes('.store') && !n[0].startsWith('v128')) {
      const m = memop(n)
      for (const b of bases(m.addr)) stored.set(b, Math.min(stored.get(b) ?? 16, m.bytes))
    }
    for (let i = 1; i < n.length; i++) round(n[i])
  }
  round(about)
  if (!stored.size) return r
  let waits = false, at = null, home = null
  walkAst(r.wrapper, { enter: n => {
    if (n === over) return false
    if (n[0] === 'block' && n[n.length - 1] === over) home = n
    const strip = strips.get(n)
    if (strip?.bound) at ??= strip
    if (!waits && typeof n[0] === 'string' && n[0].startsWith('v128.load'))
      for (const b of bases(memop(n).addr)) if (stored.get(b) < laneBytes(n[0])) waits = true
  } })
  if (!waits) return r
  if (trips != null && trips < WAIT_TRIPS) return null
  if (!at || !home) return r
  const from = typeof home[1] === 'string' ? 2 : 1, left = at.dir < 0
    ? ['i32.sub', ['local.get', at.iv], cloneNode(at.bound)] : ['i32.sub', cloneNode(at.bound), ['local.get', at.iv]]
  home.splice(from, home.length - 1 - from, ['if', ['i32.ge_s', left, ['i32.const', at.dir < 0 ? WAIT_TRIPS - 1 : WAIT_TRIPS]], ['then', ...home.slice(from, -1)]])
  return r
}
