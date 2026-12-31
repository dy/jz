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
// guards its own window) or stays scalar.
//
// `distinctParams` proves two bases apart: nothing to test. Two pointers need only one test,
// P ≠ Q: a base the pointer proof takes is where an allocation starts (an allocator's result, a
// pointer's own offset, a parameter narrowed from one), never inside one, as a view's elements
// are reached through its descriptor. So two pointers are one array or two, sites at one index
// need no test (the same element, or none of it). At two indices a constant apart they are, of one
// array, a row shifted in place: where a strip keeps the order of that distance (`a[i] = a[i + 1]`
// counting up, `a[i] = a[i - 1]` counting down) it needs none either, and any others P ≠ Q. The test runs at every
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

/** The bytes an access reads or writes. */
export const accessWidth = op => {
  const m = /(?:load|store)(8|16|32|64)(x\d)?/.exec(op)
  return m ? m[2] ? 8 : +m[1] / 8 : op.startsWith('v128') ? 16 : op.startsWith('i32') || op.startsWith('f32') ? 4 : 8
}

const isAccess = n => typeof n[0] === 'string' && /\.(load|store)/.test(n[0])

/** The sites of a loop, each at its byte address, memarg included, and its place in the
 *  order an iteration runs them (`order`: an access after its operands, so a load in a
 *  store's value runs before the store). `at`: the address of a site as its pass reads it, where the
 *  lift says (`sites`: a neighbour that wraps at an end of the row, whose pass there no strip runs).
 *  `wrote`: how many accesses of a pass run ahead of a local's write. */
function memorySites(loop, at = null, wrote = new Map()) {
  const sites = [], open = []
  let order = 0
  walkAst(loop, { enter: n => {
    if (!isAccess(n)) return
    let i = 1, off = 0
    for (; typeof n[i] === 'string'; i++) if (n[i].startsWith('offset=')) off = +n[i].slice(7)
    const s = { node: n, store: n[0].includes('.store'), width: accessWidth(n[0]), ptr: at?.get(n) ?? n[i], addr: null }
    s.addr = off ? ['i32.add', s.ptr, ['i32.const', off]] : s.ptr
    sites.push(s); open.push(s)
  }, exit: n => {
    if (isAccess(n)) open.pop().order = order++
    else if (n[0] === 'local.set' || n[0] === 'local.tee') wrote.set(n[1], order)
  } })
  return sites
}

/** What a loop's addresses stand on. `defs`: one i32 definition ahead of every read (`$cse =
 *  base + (i << 3)`) is that value, as every recognizer reads it. `copies`: a preamble local
 *  computing what an earlier one does, which a recognizer reads as a base of its own. `pre`: a
 *  local the preamble writes once, by a statement of its own, to its value there; `preWritten`:
 *  every local the preamble writes. `steps`: a local every pass writes once, by a constant or an
 *  invariant, moves by it (not one an arm steps, the place `n` of `if (c) a[n++] = x`). `written`: every local the loop
 *  writes. `ways`: a local it sets at several places ahead of every read, to each of its values. */
function addressFacts(node, loop, fnLocals) {
  const defs = new Map(), body = loop.slice(2), count = new Map(), held = new Map(), steps = new Map(), ways = new Map()
  const sure = new Set()
  for (const s of body) if (isArr(s)) walkAst(s, { enter: n => { if (n[0] === 'then' || n[0] === 'else' || n[0] === 'loop') return false; sure.add(n) } })
  const isWrite = n => (n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string' && n.length === 3
  walkAst(loop, { enter: n => { if (isWrite(n)) count.set(n[1], (count.get(n[1]) || 0) + 1) } })
  walkAst(loop, { enter: n => {
    if (!isWrite(n) || fnLocals.get(n[1]) !== 'i32') return
    if (count.get(n[1]) !== 1) {
      if (!ways.has(n[1])) ways.set(n[1], laneAccess(body, n[1]) === 'write' ? [] : null)
      ways.get(n[1])?.push(n[2])
      return
    }
    const st = readStep(['local.set', n[1], n[2]])
    if (st && sure.has(n) && st.type === 'i32' && (st.by != null ? true : st.op === 'i32.add' && !count.has(st.amount[1]))) steps.set(n[1], st.by != null ? ['i32.const', st.by] : st.amount)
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
  return { defs, copies, pre, preWritten: new Set(preCount.keys()), steps, ways, written: new Set(count.keys()) }
}

// The passes from which a strip reads the ends of the ranges it needs apart: their test is a dozen
// instructions an entry, what lanes save over as many passes of a small body. An array of 9 turned
// end for end in place, 2 to 9 of its elements at a time (bench/_loops/ends.mjs), took 1.4 to 1.6
// times its time as written with the test at every entry, 0.96 to 1.2 with it past these.
const RANGE_TRIPS = 8

/** The passes a strip's loop has left (one counting down runs from `iv` to its low end, `bound` inclusive). */
const passes = ({ iv, bound, dir = 1 }) => dir < 0 ? ['i32.add', ['i32.sub', ['local.get', iv], cloneNode(bound)], ['i32.const', 1]]
  : ['i32.sub', cloneNode(bound), ['local.get', iv]]

/** The test `D = 0 or |D| ≥ span`. */
const apart = (d, span) => {
  const D = distanceExpr(d)
  return ['i32.or', ['i32.eqz', D],
    ['i32.ge_u', ['i32.add', cloneNode(D), ['i32.const', span - 1]], ['i32.const', 2 * span - 1]]]
}

/** Close the strips of the lift `r` of `node` behind the test its stores need: the lift, or
 *  null when some pair cannot be tested and the loop stays scalar. `distinct`: the parameters
 *  proven separate allocations. `globals`: the copies of settled globals (optimize/address.js roots);
 *  `fresh`: the globals each of which holds a typed array of its own. The sites of `r.late` run pass by pass past every
 *  strip's lanes, in the loop's order among themselves. */
export function gateStrips(r, node, fnLocals, distinct, pointerOf, globals, fresh = null) {
  const { wrapper } = r
  const loop = node.find(c => isArr(c) && c[0] === 'loop')
  const wrote = new Map(), sites = loop ? memorySites(loop, r.sites, wrote) : []
  if (!sites.some(s => s.store)) return r
  const { defs, copies, pre, preWritten, steps, ways, written } = addressFacts(node, loop, fnLocals)
  // (what a loop inside the pass sets, by a name of its own at each: superword.js placesOf)
  for (const name of r.moving ?? []) written.add(name)
  for (const [local, g] of globals ?? []) if (!copies.has(local) && !written.has(local)) copies.set(local, g)
  const byDefs = through(defs), byCopies = through(copies)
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
  // does not move while the other does, here with temporaries resolved by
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
  // address set ahead of the loop) or by no one step (`t[k]`, k each pass's own): the address itself, or the one
  // operand of its sum that is a pointer the loop leaves alone, past the definitions of its
  // temporaries, all of them where one is set at several places; the other operand reads no pointer. Its site is in that array as a
  // moving one is: an access the program runs is within the bounds of its own. (`set`: read by an address the preamble
  // makes, where a pointer the preamble writes may be another by the time the loop runs; read by the loop itself, a
  // plain array's base there, it is the one the test reads.)
  const pointer = (x, set) => isLocalGet(x) && !written.has(x[1]) && !(set && preWritten.has(x[1])) && pointerOf(x[1])
  const defOf = n => isArr(n) && n[0] === 'local.tee' && n.length === 3 ? n[2]
    : isLocalGet(n) ? defs.get(n[1]) ?? (!written.has(n[1]) ? pre.get(n[1]) : undefined) : undefined
  const waysOf = n => isLocalGet(n) ? ways.get(n[1]) : null
  const readsPointer = (n, seen = new Set()) => {
    let hit = false
    walkAst(n, { enter: c => {
      if (hit || !isLocalGet(c) || seen.has(c[1])) return
      seen.add(c[1])
      const d = defOf(c), all = d === undefined ? waysOf(c) : [d]
      if (all ? all.some(d => readsPointer(d, seen)) : pointerOf(c[1])) hit = true
    } })
    return hit
  }
  const pointerAt = (addr, depth = 0, set = false) => {
    let n = addr, k = depth
    for (let d; k < 8 && !pointer(n, set) && (d = defOf(n)) !== undefined; k++) { set ||= isLocalGet(n) && !defs.has(n[1]); n = d }
    if (pointer(n, set)) return n[1]
    const all = k < 8 ? waysOf(n) : null
    if (all) { const p = pointerAt(all[0], k + 1, set); return p && all.every(d => pointerAt(d, k + 1, set) === p) ? p : null }
    if (k >= 8 || !isArr(n) || n[0] !== 'i32.add' || n.length !== 3) return null
    const a = pointerAt(n[1], k + 1, set), b = pointerAt(n[2], k + 1, set)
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
    s.base = isLocalGet(base) && pointerOf(base[1]) ? base[1] : base == null && (s.motion === 0 || s.motion == null) ? pointerAt(s.ptr) : null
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
      // whether a pass reads every counter of the address ahead of its step
      s.ahead = true
      walkAst(s.at, { enter: n => { if (isLocalGet(n) && steps.has(n[1]) && s.order >= wrote.get(n[1])) s.ahead = false } })
    }
  }
  const separate = d => {
    const bases = d.terms.filter(t => isLocalGet(t.node) ? distinct?.has(t.node[1]) : isArr(t.node) && t.node[0] === 'global.get' && fresh?.has(t.node[1]))
    return bases.some(t => t.coeff === 1) && bases.some(t => t.coeff === -1)
  }
  const pairs = new Map(), unequal = new Map(), meets = [], late = (s) => !!r.late?.has(s.node), held = (s) => !!r.held?.has(s.node)
  // Two sites of one array `k` bytes apart, in the order a pass runs them.
  const meeting = (s, st, k) => s.order < st.order ? { a: s, b: st, D: -k | 0 } : { a: st, b: s, D: k }
  // Two sites of two pointers, each pair of pointers once: `met`, how the sites meet where the two are one array; null, by no
  // constant distance.
  const differ = (s, st, met) => {
    const at = [s.base, st.base].sort().join()
    if (!unequal.has(at)) unequal.set(at, { p: s.base, q: st.base, met: [] })
    unequal.get(at).met.push(met)
  }
  for (const st of sites) {
    if (!st.store) continue
    for (const s of sites) {
      if (s === st || late(s) && late(st)) continue
      const d = distance(s.addr, st.addr, byCopies)
      // (an element held through the strips: read ahead of them all, stored past them all)
      if (!d.terms.length && !d.k && held(s) && held(st)) continue
      // (a site of the lanes behind one past them in the pass goes ahead of it in a strip: no array of theirs is one)
      if (late(s) ? s.order < st.order : late(st) && st.order < s.order) {
        if (separate(d)) continue
        if (!s.base || !st.base || s.base === st.base) return null
        differ(s, st, null)
        continue
      }
      // One base as the recognizers read bases. A constant distance is the strip's order to
      // keep (`meets`, decided where the strip's lanes are known); any other distance is the
      // test below.
      if (s.raw && s.raw === st.raw) {
        if (!d.terms.length) {
          if (!s.store || s.order < st.order) meets.push(meeting(s, st, d.k))
          continue
        }
      }
      // (one address: one element a pass, in its order, where it steps past it; one that stays, or moves by no one step, is
      // the element of several passes)
      const passing = Math.abs(s.step) >= Math.max(s.width, st.width)
      if (!d.terms.length && !d.k) { if (!passing) return null; continue }
      if (separate(d)) continue
      if (s.same !== st.same && s.base && st.base && s.base !== st.base) {
        const constant = d.terms.length === 2 && d.terms.every(t => isLocalGet(t.node) && t.coeff === (t.node[1] === s.base ? 1 : t.node[1] === st.base ? -1 : 0))
        if (d.terms.length === 2 && !d.k && passing) continue
        differ(s, st, constant ? meeting(s, st, d.k) : null)
        continue
      }
      const key = nodeKey([d.k, d.terms.map(t => [t.key, t.coeff]), s.at, st.at])
      if (!pairs.has(key)) pairs.set(key, { d, s, st })
    }
  }
  if (!pairs.size && !unequal.size && !meets.length) return r
  // (a load of what another pass stores: elements of one array moved along it, optimize/vectorize gateShifts)
  r.shifts = [...meets, ...[...unequal.values()].flatMap(u => u.met)].some(m => m && m.D && !(m.a.store && m.b.store))
  // A site's address with each counter stepped `tail` times, the iterations left: where the last
  // of them reads it if the counters step before the access, one step past that if after (`ahead`).
  const last = (n, tail) => !isArr(n) ? n : isLocalGet(n) && steps.has(n[1])
    ? ['i32.add', n, ['i32.mul', cloneNode(tail), cloneNode(steps.get(n[1]))]] : n.map(c => last(c, tail))
  // `a` wholly below `b`: every address of `a` that can be its highest under every one of `b`
  // that can be its lowest. Two ends of one array that meet in its middle (`a[i]`, `a[n - 1 - i]`
  // over half of it) touch at no byte, and a step too many of either would say they do.
  const below = (a, b, tail) => {
    const ends = (s, up) => s.step == null ? [[s.at, 0], [last(s.at, tail), 0]] : [s.step && (s.step > 0) === up ? [last(s.at, tail), s.ahead ? -s.step : 0] : [s.at, 0]]
    const plus = (n, k) => k ? ['i32.add', cloneNode(n), ['i32.const', k]] : cloneNode(n)
    let all = null
    for (const [hi, h] of ends(a, true)) for (const [lo, l] of ends(b, false)) {
      const t = ['i32.le_u', plus(hi, h + a.width), plus(lo, l)]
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
    const kept = (m) => {
      if (!m || m.a.step == null || m.a.step !== m.b.step) return false
      for (let k = 1; k < lanes; k++) { const x = m.D - m.a.step * k; if (x > -m.b.width && x < m.a.width) return false }
      return true
    }
    if (!meets.every(kept)) return null
    // (two sites of one array: their distance is the program's, which may fail the test as it
    // runs, `own`; any other pair's test, `test`)
    // (a test two pairs share, as the pairs of one distance do, is made once)
    let test = null, own = null, ranged = false
    const made = new Set(), once = t => !made.has(nodeKey(t)) && made.add(nodeKey(t))
    const and = t => { if (once(t)) test = test ? ['i32.and', test, t] : t }
    for (const { p, q, met } of unequal.values()) if (!met.every(kept)) and(['i32.ne', ['local.get', p], ['local.get', q]])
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
      const tail = passes({ iv, bound, dir })
      // (either way round one test: a swap's two loads each meet the other's store)
      const p = below(s, st, tail), q = below(st, s, tail)
      and(nodeKey(p) < nodeKey(q) ? ['i32.or', p, q] : ['i32.or', q, p])
      ranged = true
    }
    return test || own ? { test, own, ranged } : true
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
      else if ((o.own || o.ranged) && parent[0] === 'local.set' && i === 2 && typeof parent[1] === 'string') limits.push([parent, i, o, at])
      else parent[i] = ['select', c, shut(at), both(o.own, o.test)]
    }
    return true
  }
  let found = false
  if (!gate(wrapper)) return null
  for (const [set, i, { own, test }, at] of limits) {
    if (!own) {
      set[i] = ['select', set[i], shut(at), test]
      const from = wrapper[wrapper.length - 1] === node ? wrapper.indexOf(set) : -1
      if (from > 0) wrapper.splice(from, wrapper.length - 1 - from, ['if', ['i32.ge_s', passes(at), ['i32.const', Math.max(at.lanes, RANGE_TRIPS)]], ['then', ...wrapper.slice(from, -1)]])
      continue
    }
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
  let waits = false
  walkAst(r.wrapper, { enter: n => {
    if (n === over) return false
    if (!waits && typeof n[0] === 'string' && n[0].startsWith('v128.load'))
      for (const b of bases(memop(n).addr)) if (stored.get(b) < laneBytes(n[0])) waits = true
  } })
  return waits ? behindTrips(r, over, trips) : r
}

/** The lift `r` of the block `over`, its strips behind `least` trips; null where the loop never runs that many. */
function behindTrips(r, over, trips, least = WAIT_TRIPS) {
  if (trips != null && trips < least) return null
  let at = null, home = null
  walkAst(r.wrapper, { enter: n => {
    if (n === over) return false
    if (n[0] === 'block' && n[n.length - 1] === over) home = n
    const strip = strips.get(n)
    if (strip?.bound) at ??= strip
  } })
  if (!at || !home) return r
  const from = typeof home[1] === 'string' ? 2 : 1, left = at.dir < 0
    ? ['i32.sub', ['local.get', at.iv], cloneNode(at.bound)] : ['i32.sub', cloneNode(at.bound), ['local.get', at.iv]]
  home.splice(from, home.length - 1 - from, ['if', ['i32.ge_s', left, ['i32.const', at.dir < 0 ? least - 1 : least]], ['then', ...home.slice(from, -1)]])
  return r
}

// ---- A row shifted in place ----
//
// Strips that move a row's elements by one, round after round, load vectors that lie across two the round before
// stored: a core hands on no store that holds half of a load, and each waits for the cache. The loop as written, whose
// every load is one store's element, is ahead on a short row. A row of doubles shifted down, of memory.copy's time
// (bench/_loops/moves.mjs), by the loop on an EPYC 7763 and 9V74 and a Xeon 6973P-C, then by lanes on a Xeon 8370C and
// 6975P-C: 8 elements 0.40 to 0.48 and 0.89 to 0.97, 16 0.52 to 0.61 and 0.85 to 0.87, 32 0.72 to 0.93 and 0.72 to
// 0.73; words, 16 0.58 to 0.71 and 0.91 to 0.94, 32 0.87 to 0.96 and 0.84 to 0.89. Elements copied from another array
// wait for one store at most: 8 doubles 0.41 to 0.50 and 0.38 to 0.47, 16 0.65 to 0.73 and 0.51 to 0.56.
const SHIFT_TRIPS = 16, SHIFT_PAIRS = 24
// What moves lanes and computes nothing, by whole vectors and by halves of one, which wait as whole ones do; and what
// makes an element that is missing `undefined`.
const MOVES = /^(v128\.(load|store)(\d+_(zero|lane))?|\w+\.shuffle|i64x2\.extract_lane|i32x4\.extract_lane|v128\.bitselect|i64x2\.eq|\w+\.splat)$/
/** The lift `r` of the block `over`: where its strips only move elements that another pass of theirs stores or loads at (`shifts`,
 *  gateStrips), behind the trips that pay the wait. */
export function gateShifts(r, over, trips) {
  if (!r.shifts) return r
  let only = true
  walkAst(r.wrapper, { enter: n => {
    if (n === over || !only) return false
    if (typeof n[0] === 'string' && /^(v128|[if]\d+x\d+)\./.test(n[0]) && !MOVES.test(n[0])) only = false
  } })
  return only ? behindTrips(r, over, trips, r.lanes === 2 ? SHIFT_PAIRS : SHIFT_TRIPS) : r
}

// ---- Stores widened to the vector the strips read ----
//
// Strips every round enters cannot be put off: they are the round's work. There the store is
// changed and not the load. A store of a whole vector hands its bytes to a lane load of the
// same vector, so an element stored ahead of the strips is stored as the vector it stands in:
// the vector read, the element put in its lane, the vector stored. A filter's 16 taps of
// doubles over a ring it writes a sample a round (bench/_loops/resum.mjs) take 0.36 times
// their time so on an EPYC 9V45, 0.38 to 0.41 on a Xeon 8370C and 0.61 on a Xeon 8573C, and
// 16 taps of words 0.44 to 0.50; 64 taps 0.64 to 0.98. An Apple M4 forwards the narrow store
// as it stands, and pays the wider one: 1.08 to 1.15 at 16 taps of doubles and 1.31 of words,
// 1.03 and 1.13 at 64.
//
// Lanes of fewer bytes are held the same way: two floats made doubles and four shorts made
// words load 8 bytes, four bytes made words 4, and the element is stored as those 8 or 4, one
// integer with the element's bits put in their place.
//
// What must hold, each read off the code. The strips' lane loads on the base are of one size
// (a vector, 8 bytes or 4), at `b + (iv << s)` and constants of that size past it, and the
// counter starts the loop at a constant that is whole loads from the base: the lanes stand at
// multiples of a load. The store is at `b + (I << s)` of the same element width, ahead of the
// loop with nothing between that leaves the round or writes the base or the limit. And the
// load's bytes lie below the loop's limit while the loop takes a trip, so the loop as written
// reads, this round and with no test, a byte at or past each of them: memory, read and written
// back as it was. Past the limit, for an index below zero and where the loop takes no trip the
// element is stored as written.

/** A store's vector: its lanes, the integer lanes of their width, the element's shift and type. */
const WIDE = {
  'f64.store': ['f64x2', 'i64x2', 3, 'f64'], 'i64.store': ['i64x2', 'i64x2', 3, 'i64'],
  'f32.store': ['f32x4', 'i32x4', 2, 'f32'], 'i32.store': ['i32x4', 'i32x4', 2, 'i32'],
  'i32.store16': ['i16x8', 'i16x8', 1, 'i32'], 'i32.store8': ['i8x16', 'i8x16', 0, 'i32'],
}
/** A lane load's bytes: a whole vector, or the 8 or 4 a lane form widens (two floats made doubles, four shorts made words). */
const UNIT = {
  'v128.load': 16, 'v128.load64_zero': 8, 'v128.load32_zero': 4,
  'v128.load8x8_s': 8, 'v128.load8x8_u': 8, 'v128.load16x4_s': 8, 'v128.load16x4_u': 8, 'v128.load32x2_s': 8, 'v128.load32x2_u': 8,
}
/** The bits of 8 bytes or 4 above their first element's, by the element's shift. */
const OTHERS = { i64: ['0xffffffffffffff00', '0xffffffffffff0000', '0xffffffff00000000'], i32: ['0xffffff00', '0xffff0000'] }
const LEAVES = new Set(['loop', 'br', 'br_if', 'br_table', 'return', 'unreachable', 'throw', 'rethrow', 'call', 'call_indirect', 'call_ref', 'return_call'])
/** `addr` as an element of the base local `b`, `b + (I << s)` or `b + I`: { at: I, shift }, or null. */
const elementOf = (addr, b) => {
  if (!isArr(addr) || addr[0] !== 'i32.add' || addr.length !== 3) return null
  const k = isLocalGet(addr[1], b) ? 2 : isLocalGet(addr[2], b) ? 1 : 0
  if (!k) return null
  const x = addr[k]
  return isArr(x) && x[0] === 'i32.shl' && x.length === 3 && isI32Const(x[2]) ? { at: x[1], shift: constNum(x[2]) } : { at: x, shift: 0 }
}
// (the stores already given a vector: a store ahead of two loops is the nearer one's)
const widened = new WeakSet()

/**
 * The stores the strips of the lift `r` of `node` would wait for, `node` child `idx` of
 * `parent`: each store of an element ahead of the loop, on a base the strips load in whole
 * vectors, as an edit that stores the element's vector (above). → the edits, to run where the
 * lift is applied, their locals in `r.newLocalDecls`.
 */
export function widenWaits(r, node, parent, idx, fnLocals, freshIdRef) {
  // the strips: one counter, upward, a limit read off a local or a constant
  let iv = null, bound = null, lanes = 0, plain = true
  const loads = []
  walkAst(r.wrapper, { enter: n => {
    if (n === node) return false
    const strip = strips.get(n)
    if (strip) {
      if (!strip.bound || strip.dir < 0 || (iv && strip.iv !== iv)) plain = false
      else { iv = strip.iv; bound = strip.bound; lanes = lanes ? Math.min(lanes, strip.lanes) : strip.lanes }
    }
    if (typeof n[0] === 'string' && n[0].startsWith('v128.load')) loads.push(n)
  } })
  if (!plain || !iv || !loads.length || !isArr(bound) || !(bound[0] === 'local.get' || isI32Const(bound))) return []
  // the counter's start: the last write of it ahead of the loop, a constant
  let start = null
  for (let j = idx - 1; j >= 1 && start == null; j--) {
    const c = parent[j]
    let writes = false
    walkAst(c, { enter: n => { if ((n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === iv) writes = true } })
    if (!writes) continue
    if (!(isArr(c) && c[0] === 'local.set' && c.length === 3 && isI32Const(c[2]))) return []
    start = constNum(c[2])
  }
  if (start == null || start < 0) return []
  // the bases the strips load in whole vectors standing at multiples of one, each with its element's shift
  const grid = new Map(), other = new Set()
  for (const n of loads) {
    const m = memop(n)
    let a = m.addr, k = m.off
    if (isArr(a) && a[0] === 'i32.add' && a.length === 3 && isI32Const(a[2])) { k += constNum(a[2]); a = a[1] }
    const b = isArr(a) && a[0] === 'i32.add' && a.length === 3 ? isLocalGet(a[1]) && !isLocalGet(a[1], iv) ? a[1][1] : isLocalGet(a[2]) && !isLocalGet(a[2], iv) ? a[2][1] : null : null
    const U = UNIT[n[0]], e = b && U && k % U === 0 ? elementOf(a, b) : null, was = grid.get(b)
    const per = e ? U >> e.shift : 0
    if (per && isLocalGet(e.at, iv) && start % per === 0 && lanes % per === 0 && (!was || (was.shift === e.shift && was.unit === U))) grid.set(b, { shift: e.shift, unit: U })
    else walkAst(n, { enter: c => { if (c[0] === 'local.get') other.add(c[1]) } })
  }
  for (const b of other) grid.delete(b)
  if (!grid.size) return []
  // the stores ahead of the loop, back to the first statement that may leave the round or write what they read
  const held = new Set(grid.keys())
  if (bound[0] === 'local.get') held.add(bound[1])
  const edits = []
  for (let j = idx - 1; j >= 1; j--) {
    let leaves = false
    const found = []
    const scan = (n) => {
      if (!isArr(n) || leaves) return
      if (LEAVES.has(n[0]) || ((n[0] === 'local.set' || n[0] === 'local.tee') && held.has(n[1]))) { leaves = true; return }
      if (WIDE[n[0]] && !widened.has(n)) found.push(n)
      for (let i = 1; i < n.length; i++) scan(n[i])
    }
    scan(parent[j])
    if (leaves) break
    for (const st of found) {
      const [vec, ints, shift, type] = WIDE[st[0]], m = memop(st)
      if (m.off !== 0 || !isArr(m.addr) || m.addr[0] !== 'i32.add' || m.addr.length !== 3) continue
      const b = isLocalGet(m.addr[1]) && grid.has(m.addr[1][1]) ? m.addr[1][1] : isLocalGet(m.addr[2]) && grid.has(m.addr[2][1]) ? m.addr[2][1] : null
      const e = b ? elementOf(m.addr, b) : null
      const U = b ? grid.get(b).unit : 0, L = U >> shift
      if (!e || e.shift !== shift || grid.get(b).shift !== shift || L < 2) continue
      const id = freshIdRef.next++
      const at = `$__wi${id}`, val = `$__wv${id}`, to = `$__wp${id}`
      const get = (x) => ['local.get', x], scaled = (x) => shift ? ['i32.shl', x, ['i32.const', shift]] : x
      const lane = () => ['i32.and', get(at), ['i32.const', L - 1]]
      // (8 bytes or 4: one integer, the element's bits put in their place by a shift)
      const word = (T) => {
        const wide = (x) => T === 'i64' ? ['i64.extend_i32_u', x] : x
        const raw = type === 'f32' ? ['i32.reinterpret_f32', get(val)] : shift === 2 ? get(val) : ['i32.and', get(val), ['i32.const', shift ? 0xffff : 0xff]]
        const by = () => wide(['i32.shl', lane(), ['i32.const', 3 + shift]])
        // (`rotl` of the ones above the first element's bits: the mask of every other element's)
        return [`${T}.store`, get(to), [`${T}.or`,
          [`${T}.and`, [`${T}.load`, get(to)], [`${T}.rotl`, [`${T}.const`, OTHERS[T][shift]], by()]],
          [`${T}.shl`, wide(raw), by()]]]
      }
      // (a vector of two: the element's lane by a branch, which a ring's step takes in turn; of more, by a mask of the lane)
      const put = (k) => ['v128.store', get(to), [`${vec}.replace_lane`, k, ['v128.load', get(to)], get(val)]]
      const whole = U < 16 ? word(U === 8 ? 'i64' : 'i32')
        : L === 2 ? ['if', lane(), ['then', put(1)], ['else', put(0)]]
        : ['v128.store', get(to), ['v128.bitselect', [`${vec}.splat`, get(val)], ['v128.load', get(to)],
          [`${ints}.eq`, [`${ints}.splat`, lane()], ['v128.const', ints, ...Array.from({ length: L }, (_, i) => String(i))]]]]
      const narrow = [st[0], ['i32.add', get(b), scaled(get(at))], get(val)]
      const both = ['block',
        ['local.set', at, e.at], ['local.set', val, m.val],
        ['if', ['i32.and', ['i32.lt_u', ['i32.or', get(at), ['i32.const', L - 1]], cloneNode(bound)], ['i32.gt_s', cloneNode(bound), ['i32.const', start]]],
          ['then', ['local.set', to, ['i32.add', get(b), scaled(['i32.and', get(at), ['i32.const', -L]])]], whole],
          ['else', narrow]]]
      widened.add(st); widened.add(narrow)
      r.newLocalDecls = [...r.newLocalDecls, ['local', at, 'i32'], ['local', val, type], ['local', to, 'i32']]
      fnLocals.set(at, 'i32'); fnLocals.set(val, type); fnLocals.set(to, 'i32')
      edits.push(() => { st.splice(0, st.length, ...both) })
    }
  }
  return edits
}
