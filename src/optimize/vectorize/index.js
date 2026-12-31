
/**
 * The SIMD-128 vectorizer: loops over typed arrays taken several passes at a time.
 *
 * A loop is described once (scaffold.js), and every lowering is asked of it: the map, any loop whose
 * passes are independent but for the folds they feed (superword.js, folds.js), the loops inside a pass
 * among them (nest.js), and a bulk copy or fill (memcpy.js). A lift each makes passes one legality (legality.js, alias.js) and one cost (cost-model.js), and the
 * cheapest is emitted. A lowering that is not sure of a loop answers null, and the loop stays as written.
 *
 * A lift stands ahead of the loop as written, which runs the passes the strips leave:
 *     (local.set $__simd_bound{N} …)      the counter past the last whole strip
 *     (block $__simd_brk{N}
 *       (loop $__simd_loop{N}
 *         (br_if $__simd_brk{N} (i32.eqz (i32.lt_s $i (local.get $__simd_bound{N}))))
 *         …                               the passes i, i + 1, … of a strip at once
 *         (local.set $i (i32.add (local.get $i) (i32.const LANES)))
 *         (br $__simd_loop{N})))
 *     (block $brk (loop $L …))
 */
import { DBG_INVARIANTS } from '../../debug.js'
import { findBodyStart, writtenLocals } from '../../ir.js'
import { walkAst } from '../../ast.js'
import { liveSeq } from '../liveness.js'
import { canonicalizeCounters } from './counter-run.js'
import { gatherStanding } from '../standing-terms.js'
import { packLines } from './abreast.js'
import { hoistStripSplats } from './hoist-splats.js'
import { tryMemCopyFill } from './memcpy.js'
import { forEachLocalDef, isArr } from './node-utils.js'
import { itemsOf, tryPairIterations } from './pair-iterations.js'
import { roots } from '../address.js'
import { countsSigned, legal, localsHold } from './legality.js'
import { constNum, isI32Const } from './addr-model.js'
import { gateShifts, gateWaits, widenWaits, writesUnder } from './alias.js'
import { canonicalizeIfBr, describeLoop, foldVecIdentities, matchBlockLoop, normalizeTransparentBlocks, stripScaffold, strips, writeOut } from './scaffold.js'
import { REORDER, beatsInner, counts, passCost, takes } from './cost-model.js'
import { STORE_OPS } from './lane-tables.js'
import { armVectorizer, disarmVectorizer, vecState } from './state.js'
import { tryIdle, tryMap } from './superword.js'
import { constValue } from './values.js'
import { singleLocals } from '../float32.js'
import { irSize } from '../../growth.js'
import { tryStrengthReduceIV } from './strength-reduce.js'

// ---- A loop's verdict, for its advisories ------------------------------------

// A loop some copy of which lifted.
const LIFTED = { lifted: true }
// Why no lowering lifted a loop: a float reduction its lanes would combine in another order (it
// lifts with relaxed floats); a lift a lowering built that the legality refused, for what the
// loop leaves in a local ('local'), an unsigned exit ('count') or two accesses no test tells
// apart ('alias'), or that runs past the loop's passes ('trips'); one a cost gate refused; a
// record wider than a lane gather reads ('stride'); the first lift's refusal of an operation
// ('shape'); a local carried from one pass to the next, beside stores that do not read it
// ('mixed': a reduction's lowerings read no loop that stores, a map's none that carries a local)
// or not; else none of these. `said`: the lifts' refusals (vecState.reasons), those of the
// reductions asked again with relaxed floats among them; `iv`: the loop's counter.
function verdictOf(said, refused, reorder, node, iv) {
  if (reorder) return { lifted: false, cause: 'order' }
  if (refused) return { lifted: false, cause: refused }
  let shape = null, carried = false, cost = false, stride = false
  if (said) for (const e of said) {
    if (e[0] === 'cost') cost = true
    else if (e[0] === 'carried') carried = true
    else if (e[0] === 'stride') stride = true
    else if (shape == null) shape = e[1]
  }
  if (cost) return { lifted: false, cause: 'cost' }
  if (stride) return { lifted: false, cause: 'stride' }
  if (shape != null) return { lifted: false, cause: 'shape', detail: shape }
  if (!carried) return { lifted: false, cause: 'none' }
  return { lifted: false, cause: storesApart(node, iv) ? 'mixed' : 'carried' }
}

// Whether the loop stores, and no value it stores reads a local carried across its passes, the
// counter `iv` aside, or one computed from such a local: a reduction beside a map, which split
// apart lift each (`b[i] = a[i] * 2; s += a[i]`), not a recurrence a store needs (`s ^= s << 13;
// out[i] = s & 255`).
function storesApart(node, iv) {
  const written = (n) => (n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string' && n.length === 3 && n[1] !== iv
  const reads = (n, names) => { let hit = false; walkAst(n, { enter: x => { if (x[0] === 'local.get' && names.has(x[1])) hit = true } }); return hit }
  const carried = new Set()
  walkAst(node, { enter: n => { if (written(n) && reads(n[2], new Set([n[1]]))) carried.add(n[1]) } })
  for (let grew = true; grew;) {
    grew = false
    walkAst(node, { enter: n => { if (written(n) && !carried.has(n[1]) && reads(n[2], carried)) { carried.add(n[1]); grew = true } } })
  }
  let stores = false, apart = true
  walkAst(node, { enter: n => { if (STORE_OPS[n[0]]) { stores = true; if (reads(n[n.length - 1], carried)) apart = false } } })
  return stores && apart
}

// The statements ahead of the loop in the block of a specialized copy, none of which leaves by the block's own
// label (the tests of its guards leave by another's, optimize/guards.js), moved ahead of the block: the scaffold
// reads sets alone ahead of a loop.
const COPY = /\.f\d+$/
const names = (n, label) => isArr(n) && ((n[0] === 'br' || n[0] === 'br_if' || n[0] === 'br_table') && n.includes(label) || n.some(c => names(c, label)))
function openPreambles(n, list, at) {
  if (!isArr(n)) return
  for (let i = 1; i < n.length; i++) openPreambles(n[i], n, i)
  if (n[0] !== 'block' || typeof n[1] !== 'string' || !COPY.test(n[1]) || !LISTS.has(list[0])) return
  const loop = n.length - 1, ahead = n.slice(2, loop)
  if (!ahead.length || n[loop]?.[0] !== 'loop' || !ahead.every(s => isArr(s) && (s[0] === 'local.set' || s[0] === 'br_if')) || names(['block', ...ahead], n[1])) return
  n.splice(2, ahead.length)
  list[at] = ['block', ...ahead, n]
}
const LISTS = new Set(['func', 'block', 'loop', 'then', 'else'])

// ---- Pass entry ------------------------------------------------------------

/**
 * Walk a function looking for vectorizable (block (loop)) pairs, in-place.
 * Adds new locals to the function header.
 */
// opts gates the recognizer set + lift variants (all default-safe so a bare
// `vectorizeLaneLocal(fn)` is the conservative scalar-preserving pass):
//   multiAcc, relaxedFloat, relaxedSimd, whyNot, pureFuncMap;
// and the facts of the compile it reads: `links` (each emitted loop's block → what the
// emitter proved of it, src/ir/control.js), `typedView` (a typed view of another's
// buffer exists, which the store pairing does not model), `shared` (another thread may write the
// memory: a store some passes make is made by those alone), `settled` (whether no code
// writes a global after start, optimize/globals.js settledGlobal), `fresh` (the globals each of
// which holds a typed array of its own, compile/plan/literals.js), `warn` (the advisory sink)
// and `verdicts`, where a warnings sink asks: each source loop's verdict by its body's position
// (the link's `loc`), lifted where some copy of it lifted, else why the first copy asked was not
// (compile/plan/advise.js adviseSimdLoops says it).
// `copies`: the loops specializeLoops copied (their labels end in `.f1`, …) and no lift took before, once
// the copies' tests stand ahead of them (guards.js): a read of a plain array, or at an index only the
// run knows whole, holds a test the first walk finds in the loop.
export function vectorizeLaneLocal(fn, opts = {}) {
  const { multiAcc = false, relaxedFloat = false, relaxedSimd = false, whyNot = false,
    pureFuncMap = null, slp = false, crPow = false,
    pairIterations = false, unrollTrips = false, links = null, typedView = false, shared = false, warn = null, settled = null, fresh = null, verdicts = null, copies = false } = opts
  if (!isArr(fn) || fn[0] !== 'func') return
  const bodyStart = findBodyStart(fn)
  if (bodyStart < 0) return
  const fnName = typeof fn[1] === 'string' ? fn[1] : '(anon)'
  let whyNotN = 0

  // Normalize jz's per-statement `block` grouping into flat statement lists ONCE, up front —
  // the lowerings below read watr's flattened shape. Pre-watr, jz wraps each source
  // statement group in a transparent block; without this every loop body would arrive as a
  // single opaque `block` node and no lift would fire. Walking `fn` itself also flattens a
  // top-level body block (decls never match — they aren't blocks).
  normalizeTransparentBlocks(fn)
  // Canonicalize the raw arithmetic identities watr would fold (chiefly `i<<0` byte addresses),
  // so the address/value matchers read dataflow, not jz's un-folded emission.
  for (let i = bodyStart; i < fn.length; i++) fn[i] = foldVecIdentities(fn[i])
  // Canonicalize the `if COND (then (br L))` break idiom to `br_if L COND` (watr's brif shape),
  // so the loop-scan recognizers see the branch form they were tuned against.
  canonicalizeIfBr(fn)

  // (what a copy computes and tests ahead of its loop stands ahead of the loop's block)
  if (copies) for (let i = bodyStart; i < fn.length; i++) openPreambles(fn[i], fn, i)

  // A distinct parameter retains its allocation identity only while unwritten
  // (a static one's entry write is the address every call passes, compile/emit-func.js).
  const distinctParams = fn.distinctParams ? new Set(fn.distinctParams) : null
  if (distinctParams) for (const n of writtenLocals(fn)) distinctParams.delete(n)
  let pointerOf = null, globals = null, writes = null, singles = null

  // Build local-name → wasm-type map.
  const fnLocals = new Map()
  for (let i = 2; i < bodyStart; i++) {
    const d = fn[i]
    if (isArr(d) && d[0] === 'local' && typeof d[1] === 'string' && typeof d[2] === 'string') {
      fnLocals.set(d[1], d[2])
    } else if (isArr(d) && d[0] === 'param' && typeof d[1] === 'string' && typeof d[2] === 'string') {
      fnLocals.set(d[1], d[2])
    }
  }
  const env = { fnLocals, distinct: distinctParams, fresh, pointerOf: () => pointerOf ??= roots(fn).pointer, globals: () => globals ??= roots(fn, null, settled).copies, writes: () => writes ??= writesUnder(fn, new Map()) }

  // Loop-invariant constant locals — hoistConstantPool's `$…_pg` pool (`set $L (f64.const C)`,
  // written exactly once). name → numeric value, used to resolve a constant `pow` exponent that
  // reached the loop as a pooled local rather than a literal.
  const constLocals = new Map()
  {
    const setCount = new Map()
    forEachLocalDef(fn.slice(bodyStart), (name, rhs, node) => {
      if (node.length !== 3) return
      setCount.set(name, (setCount.get(name) || 0) + 1)
      if (isArr(rhs) && rhs[0] === 'f64.const') constLocals.set(name, +rhs[1])
    })
    for (const [k, c] of setCount) if (c !== 1) constLocals.delete(k)   // multiply-written → not invariant
  }

  // (past the names the walk before this one gave)
  const freshIdRef = { next: copies ? [...fnLocals.keys()].reduce((m, n) => Math.max(m, 1 + Number(/^\$__.*?(\d+)(\.f\d+)*$/.exec(n)?.[1] ?? -1)), 0) : 0 }
  const newLocalDeclsAll = []
  // Whether a REAL SIMD lift happened (as opposed to the scalar tryStrengthReduceIV
  // fallback below, which also populates newLocalDeclsAll with plain i32 locals) —
  // the caller pins the function's $name/$name$exp boundary wrapper on this, so a
  // false positive here would needlessly block watr's inlineOnce on a non-SIMD fn.
  let simdFired = false

  // The products of a sum that stand in its loop, added up once ahead of it
  if (relaxedFloat) gatherStanding(fn, (tag, type) => { const name = `$__${tag}${freshIdRef.next++}`; fnLocals.set(name, type); newLocalDeclsAll.push(['local', name, type]); return name })

  // The locals live past each node of `asked`, by every way out of it (liveness.js), in the function as it stands.
  const liveAt = (asked) => {
    const past = new Map(asked.map(n => [n, null]))
    liveSeq(['func', ...fn.slice(bodyStart)], new Set(), new Map(), new Map(), past)
    return past
  }
  // Past the block of a loop: read once for them all, no lift in the function before the walk is done.
  let past = null
  const livePast = (node) => {
    if (!past) {
      const blocks = []
      for (let i = bodyStart; i < fn.length; i++) walkAst(fn[i], { enter: n => { if (n[0] === 'block' && n.some(c => isArr(c) && c[0] === 'loop')) blocks.push(n) } })
      past = liveAt(blocks)
    }
    return past.get(node)
  }

  // What `name` holds where the last node of `chain` is entered, read off the statements ahead of
  // it: the constant the nearest of them sets, a local's zero where none does; null for anything else.
  const entryOf = (name, chain) => {
    const sets = (n) => isArr(n) && (((n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === name) || n.some(sets))
    for (let d = chain.length - 1; d >= 0; d--) {
      const [parent, idx] = chain[d]
      for (let i = idx - 1; i > 0; i--) if (sets(parent[i])) return parent[i][0] === 'local.set' && isI32Const(parent[i][2]) ? constNum(parent[i][2]) : null
      if (parent[0] === 'loop') return null
    }
    return fn.some(d => isArr(d) && d[0] === 'local' && d[1] === name) ? 0 : null
  }
  // The counter of the loop `desc` in a pass, { name, lo, hi }: as the emitter proved it, or from a
  // constant start up to a signed bound; null where neither holds.
  const countOf = (desc, bl, chain) => {
    const h = desc.facts?.hull, name = desc.counter, x = desc.exit
    if (h) return { name, lo: h.lo, hi: h.hi }
    if (bl?.incVar !== name || bl.dir === -1 || x?.type !== 'i32' || !x.signed || x.rel !== '<' || x.shift) return null
    const lo = entryOf(name, [...chain, [desc.blockNode, desc.blockNode.indexOf(desc.loopNode)]])
    return lo == null ? null : { name, lo, hi: Math.max(lo, isI32Const(x.bound) ? constNum(x.bound) - 1 : 0x7ffffffe) }
  }

  // The branches that leave the loop `desc`.
  const waysOut = ({ loopNode, blockLabel }) => {
    let ways = 0
    walkAst(loopNode, { enter: n => { if ((n[0] === 'br' || n[0] === 'br_if') && n[1] === blockLabel || n[0] === 'br_table' || n[0] === 'return') ways++ } })
    return ways
  }

  // Walk body recursively, inner loops first (post-order). A loop's lift waits until every
  // loop around it has been asked: a lift of an enclosing loop (over pixels, each an escape
  // loop) takes its inner loop as written into its own lanes, so it is taken over the lifts
  // inside it; where none lifts, they are. Returns the lifts of the subtree, applied once the walk is done.
  // (the nearest loop about a node that stands in an arm of its round, from the walk's chain of parents; null for none)
  const armOf = (chain) => {
    let arm = false
    for (let d = chain.length - 1; d >= 0; d--) {
      const op = chain[d][0][0]
      if (op === 'loop') return arm ? chain[d][0] : null
      if (op === 'then' || op === 'else') arm = true
    }
    return null
  }
  function walk(parent, idx, chain = []) {
    const node = parent[idx]
    if (!isArr(node)) return NONE
    const here = [...chain, [parent, idx]]
    let inner = NONE
    for (let i = 0; i < node.length; i++) {
      if (!isArr(node[i])) continue
      const p = walk(node, i, here)
      if (p.length) inner = inner.length ? inner.concat(p) : p
    }
    // (a cold loop runs for the values a guard rejected, compile/emit/control-flow.js: no lift)
    if (node[0] === 'block' && (!copies || COPY.test(node[1]) && node.lifted !== true) && !node.some(c => isArr(c) && c[0] === 'loop' && c.cold === true)) {
      if (vecState.whyNotActive) vecState.whyNotReason = null
      // Recognition layer: match the canonical (block (loop)) scaffold ONCE; the
      // inner-scaffold lifters (memcpy/map/reduce) consume the descriptor instead of
      // each re-matching.
      // allowInlinedLi: accept an inlined LICM preamble (`$__inl*___li*`) too — jz's
      // LICM hoists ToInt32/casts of loop-invariant params just before the loop (e.g.
      // `a[i] & m` with a runtime `m`), and after inlining the snap is renamed off the
      // bare `$__li*` form. The preamble is pure & loop-invariant by construction
      // (hasSideEffect-guarded) and cloned ahead of the SIMD block, so this only widens
      // which loops the recognizers see, never changes a lifted result.
      // The loop's one description (scaffold.js describeLoop): its counter, step and exit
      // test, from the emitter's lowering link where it has one (ir/control.js), checked
      // against the WAT under JZ_DEBUG_INVARIANTS. Every scaffold below is a view of it: the
      // canonical one (`i < bound`, a step of one up), its envelope variants, and where that
      // refuses the loop, the strips' own (stripScaffold: a test `<=` or shifted, a loop
      // counting down), whose end a `setup` sets ahead of the lift.
      const link = links?.get(node), desc = describeLoop(node, link)
      // (the source loop's verdict, where a sink asks: the first refusal of a lift a lowering
      // built, and each lift's own refusals in vecState.reasons)
      const site = verdicts && !copies && link?.loc != null ? link.loc : null
      if (site != null) node.site = site
      let refused = null
      if (site != null) vecState.reasons = []
      const canonical = matchBlockLoop(node, { allowPreamble: true, allowInlinedLi: true }, desc)
      // (a canonical loop's test reads the emitter's own counter: checked across the battery)
      if (DBG_INVARIANTS && canonical && desc.own != null && desc.own !== canonical.incVar)
        throw new Error(`loop ${node[1]} counter diverges from WAT: link ${desc.own}, WAT ${canonical.incVar}`)
      const bl = canonical ?? stripScaffold(desc, { allowPreamble: true, allowInlinedLi: true }, freshIdRef)
      // A lane-local the function reads outside this loop (`last = a[i]`
      // returned after it) is live out: the lift's v128 shadow never lands in
      // the scalar local, and the scalar tail runs only past the lanes. Every
      // recognizer classifies through laneAccess with this set, and the legality.
      // Read on the first query: most blocks never reach a recognizer that asks.
      const outsideReads = { has: (name) => livePast(node).has(name) }
      if (bl) bl.outsideReads = outsideReads
      // The counter-run variant (secondary counters `k += step` beside the exit one), for
      // the general map, which gathers through them; the plain scaffold when it declines.
      const getBlRun = () => {
        const run = matchBlockLoop(node, { allowPreamble: true, allowInlinedLi: true, ivRun: true }, desc)
        if (run) run.outsideReads = outsideReads
        return run ?? bl
      }
      // A lift made of the strips' own scaffold takes its setup with it (below).
      const of = (x) => { if (x && bl && !canonical) x.scaffold = bl; return x }
      // The one chooser. Every lowering is asked of the loop; each lift it makes passes the one
      // legality (legality.js: what it leaves in the locals the loop writes, the order of the
      // bytes its strips touch; bases nothing proves apart may be one array, and the strip
      // opens past a test of it) and is costed by one measure read off its own code
      // (cost-model.js passCost: the weighted ops of a pass of the loop). The cheapest is
      // emitted; of two that cost the same, the one with less to do in it, then the smaller, and
      // of two the same size the first asked: such lifts are one code under two names. An output cursor beside the counter
      // (`op += 2`) reads as a recurrence to every lowering; rewritten over the exit counter
      // (counter-run.js) the loop is offered to them again, its rewrite kept with a lift of it.
      // A strip wider than every entry's trips (the emitter's `trips`, loop-model.js) never
      // runs: such a lift is bytes for nothing (a remainder loop of at most four passes).
      // (known of the loop the emitter built, and by it of the copies made of it)
      if (desc?.facts?.trips != null) node.trips = { most: desc.facts.trips, all: desc.facts.boundConst != null }
      const lifts = [], trips = desc && node.trips?.most
      // (its one way out the test of a bound that is a constant: that many, no fewer)
      if (trips != null) counts(desc.loopNode, trips, node.trips.all && waysOut(desc) === 1)
      const runs = (x) => { let ok = true; if (trips != null) walkAst(x.wrapper, { enter: n => { const at = strips.get(n); if (at && at.lanes > trips) ok = false } }); return ok }
      const take = (name, x, over = node) => {
        if (!x) return
        if (!runs(x)) { if (site != null) refused ??= 'trips'; return }
        const y = legal(x, over, outsideReads, env)
        if (!y) { if (site != null) refused ??= !localsHold(x, over, outsideReads) ? 'local' : !countsSigned(x, over) ? 'count' : 'alias'; return }
        y.lowering = name
        y.over = over
        const { cost, work, lanes, rest } = passCost(y, over.find(c => isArr(c) && c[0] === 'loop')), worth = x.reordered ? REORDER : 1
        y.cost = cost * worth
        y.lanes = lanes
        y.rest = rest && { cost: rest.cost * worth, lanes: rest.lanes }
        y.work = work
        y.size = irSize(y.wrapper)
        lifts.push(y)
      }
      // The constant a local holds as the loop is entered, or null: the last set of it on the way there, or the zero
      // a local of the function starts at.
      const starts = (name) => {
        for (let d = here.length - 1; d >= 0; d--) {
          const [list, at] = here[d]
          for (let i = at - 1; i > 0; i--) {
            const s = list[i]
            if (!isArr(s)) continue
            if (s[1] === name && (s[0] === 'local.set' || s[0] === 'local')) return s[0] === 'local' ? 0 : constValue(s[2])
            if (writtenLocals(s).has(name)) return null
          }
          if (list[0] === 'loop') return null
        }
        return null
      }
      const map = (over) => tryMap(over, fnLocals, freshIdRef, { pure: pureFuncMap, consts: constLocals, singles: () => singles ??= singleLocals(fn), count: () => countOf(desc, bl, here), wide: multiAcc, trips, starts, shared })
      take('tryMap', of(map(getBlRun())))
      // One bulk move of the loop's elements: of every run, or of one long enough for it, a shorter one the lanes' just
      // taken (the speed tier's, `beside`) or the loop's. (`n`: how many it moves, where its start and its end are constants.)
      const bulk = (name, b, over, made) => {
        const move = tryMemCopyFill(b, fnLocals, freshIdRef)
        if (!move) return
        const from = isI32Const(b.bound) ? starts(b.incVar) : null, n = from == null ? null : (constNum(b.bound) - from) * (b.dir ?? 1) + (b.dir === -1 ? 1 : 0)
        const lanes = multiAcc && over === node && lifts.length > 0, least = move.took(n, lanes)
        if (least == null || trips != null && trips < least) return
        const had = lifts.length
        take(name, made(move.emit(least)), over)
        if (least && lanes && lifts.length > had) lifts[had].beside = (rest) => move.emit(least, rest)
      }
      bulk('tryMemCopyFill', bl, node, of)
      const canon = canonicalizeCounters(node, fnLocals, freshIdRef, desc)
      const cbl = canon && matchBlockLoop(canon.node, { allowPreamble: true, allowInlinedLi: true })
      if (cbl) {
        for (const d of canon.decls) fnLocals.set(d[1], d[2])
        cbl.outsideReads = outsideReads
        const rewritten = (x) => x && { ...x, wrapper: ['block', ...canon.setup, x.wrapper, ...canon.landing], newLocalDecls: [...canon.decls, ...x.newLocalDecls] }
        bulk('retry:tryMemCopyFill', cbl, canon.node, rewritten)
        take('retry:tryMap', rewritten(map(cbl)), canon.node)
      }
      let r = null
      for (const y of lifts) if (!r || y.cost < r.cost || y.cost === r.cost && (y.work < r.work || y.work === r.work && y.size < r.size)) r = y
      // Strips that ask which passes act, the loop as written beside them (idle.js): they lift no pass's work, so they
      // are asked where no lowering lifts the loop. They keep the order of every access.
      const op = r && !r.nest ? null : itemsOf(desc)
      let paired = !op || inner.length ? null : tryPairIterations(node, fnLocals, freshIdRef, op, outsideReads, pairIterations)
      if (paired && r && r.cost <= paired.cost) paired = null
      paired &&= legal(paired, node, outsideReads, env)
      if (paired) r = null
      else if (!r) {
        r = of(tryIdle(getBlRun(), fnLocals, freshIdRef, { pure: pureFuncMap, consts: constLocals, singles: () => singles ??= singleLocals(fn), count: () => countOf(desc, bl, here), trips, outside: outsideReads }))
        if (r && !(localsHold(r, node, outsideReads) && countsSigned(r, node))) r = null
      }
      const idle = !!r?.idle
      const finished = (r) => {
        // Strips in an arm of a round, which would wait for what the rounds store, run at the trips that pay the wait.
        const round = idle ? null : armOf(here)
        if (round) r = gateWaits(r, r.over, round, env.writes(), trips)
        // Strips every round enters have what they would wait for stored as their own vectors.
        else if (r.over === node && here.some(c => c[0][0] === 'loop')) r.widen = widenWaits(r, node, parent, idx, fnLocals, freshIdRef)
        if (r && !idle) r = gateShifts(r, r.over, trips)
        if (!r) return null
        // Past those tests, a splat no pass of a strip changes is computed where the strip opens.
        r.newLocalDecls = [...r.newLocalDecls, ...hoistStripSplats(r.wrapper, freshIdRef, outsideReads)]
        if (unrollTrips && !idle) r.newLocalDecls = [...r.newLocalDecls, ...writeOut(r.wrapper, r.over, starts, freshIdRef)]
        return r
      }
      if (r?.beside) {
        const lanes = finished(lifts[0])
        if (lanes) { const { wrapper, newLocalDecls } = r.beside(lanes.wrapper); r = { ...r, wrapper, newLocalDecls: [...newLocalDecls, ...lanes.newLocalDecls], widen: lanes.widen } }
      } else if (r) r = finished(r)
      // The strips' end, where their scaffold set one (stripScaffold), ahead of them: of a block
      // with a preamble, its last statement, cloned with it.
      if (r?.scaffold?.decls.length) r = { ...r, wrapper: r.scaffold.setup.length ? ['block', ...r.scaffold.setup, r.wrapper] : r.wrapper, newLocalDecls: [...r.scaffold.decls, ...r.newLocalDecls] }
      // --why-not-simd: a counted loop that no SIMD pass took, of the scaffold or as the
      // emitter tells it (a recurrence written out two passes a round).
      // Reported BEFORE the scalar strength-reduce fallback (which fires on most
      // affine loops and would otherwise mask "didn't vectorize"). Diagnostic only.
      if (!r && vecState.whyNotActive && (canonical || op || desc?.facts)) {
        whyNotN++
        warn?.('simd-why-not',
          `${fnName.replace(/^\$/, '')}: loop #${whyNotN} not vectorized — ${vecState.whyNotReason || 'no SIMD-liftable shape (loop-carried dependency, non-affine address, or unsupported control flow)'}`,
          { fn: `${fnName}#${whyNotN}` })
      }
      if (r && copies && verdicts && node.site != null) verdicts.set(node.site, LIFTED)
      if (site != null) {
        if (r) liftedIn(node)
        else if (!verdicts.has(site)) {
          const reorder = !relaxedFloat && !!bl && reorders(() => of(map(getBlRun())), node, outsideReads, runs)
          verdicts.set(site, verdictOf(vecState.reasons, refused, reorder, node, bl?.incVar))
        }
        vecState.reasons = null
      }
      // Strips of a loop that holds loops, against the lifts of those.
      if (r?.nest && inner.length && !beatsInner(node.find(c => isArr(c) && c[0] === 'loop'), r.cost)) return inner
      if (r && !idle) takes(node.find(c => isArr(c) && c[0] === 'loop'), r)
      if (r) simdFired = true   // one of the real SIMD recognizers above matched
      if (paired) r = paired
      // (the acts of idle passes keep the lifts of their own loops)
      if (r) return idle ? [...inner, [parent, idx, node, r]] : [[parent, idx, node, r]]
      if (canonical && !copies) {
        // Scalar IV strength-reduction is a non-SIMD fallback — DEFERRED to after the
        // whole walk. Applied eagerly here (post-order = innermost first) it rewrites an
        // inner reduction loop into its wrapper before the enclosing loop is asked, whose
        // strips read it as written (metaballs' pixels over the loop of its blobs).
        deferredSR.push([node, parent, idx, canonical])
      }
    }
    return inner
  }
  // (a lift takes the work of the loops inside its loop: each is lifted with it)
  const liftedIn = (node) => walkAst(node, { enter: n => { if (n[0] === 'block') { const at = links.get(n)?.loc; if (at != null) verdicts.set(at, LIFTED) } } })
  // Whether a reduction refused only for the order its lanes would combine in lifts with relaxed
  // floats: asked again so, the ids it takes given back, so the output is the same.
  const reorders = (lift, node, outsideReads, runs) => {
    const ids = freshIdRef.next, { reasons } = vecState
    vecState.reasons = null
    vecState.relaxF32 = true
    const x = lift(), yes = !!x && runs(x) && !!legal(x, node, outsideReads, env)
    vecState.relaxF32 = false
    vecState.reasons = reasons
    freshIdRef.next = ids
    return yes
  }
  const NONE = [], deferredSR = [], srConsumed = new Set()
  armVectorizer(fn, whyNot, relaxedFloat, relaxedSimd, crPow)
  const taken = []
  for (let i = bodyStart; i < fn.length; i++) for (const t of walk(fn, i)) taken.push(t)
  for (const [parent, idx, node, r] of taken) {
    // Mark the consumed subtree: the wrapper REUSES these nodes (scalar tail, and the
    // lane splats alias the original load nodes), so a deferred strength-reduce must
    // never rewrite inside them — it would mutate the lifted lanes through the alias.
    walkAst(node, { enter: n => { srConsumed.add(n); if (n[0] === 'block') n.lifted = true } })
    parent[idx] = r.wrapper
    if (r.widen) for (const edit of r.widen) edit()
    newLocalDeclsAll.push(...r.newLocalDecls)
  }
  // Apply the deferred scalar fallback innermost-first (push order), skipping candidates
  // inside any SIMD-consumed subtree (see the mark above), plus a same-slot check for
  // wrappers that replaced the candidate node itself.
  for (const [node, parent, idx, bl] of deferredSR) {
    if (srConsumed.has(node) || parent[idx] !== node) continue
    const r = tryStrengthReduceIV(bl, fnLocals, freshIdRef)
    if (r) { parent[idx] = r.wrapper; newLocalDeclsAll.push(...r.newLocalDecls) }
  }

  // What the loops leave of straight lines that do one thing to several elements side by side.
  if (slp && !copies) {
    const lines = []
    for (const [, name, type] of newLocalDeclsAll) fnLocals.set(name, type)
    packLines(fn, bodyStart, { types: fnLocals, fresh: freshIdRef, decls: lines, consts: constLocals, singles: () => singles ??= singleLocals(fn), live: (s) => liveAt([s]).get(s), pointer: (name) => env.pointerOf()(name), views: typedView, skip: srConsumed })
    if (lines.length) simdFired = true
    newLocalDeclsAll.push(...lines)
  }
  disarmVectorizer()

  if (newLocalDeclsAll.length) {
    // Sibling loops (and the straight-line dot pass) can each lift the SAME source
    // local to an identically-named `$name__v` v128 scratch. A loop's lift is taken over
    // the lifts inside it, never beside them (the walk above),
    // so no two NESTED loops ever share a lift — every collision is between
    // SEQUENTIAL loops, where one shared scratch is correct (each writes its lanes
    // before reading). Declaring a local twice is invalid wasm ("duplicate local"),
    // so keep one decl per name (all dups are the identical `['local', name, 'v128']`).
    // (a copy's lanes may name one the lift of the loop as written made)
    const decls = new Map(newLocalDeclsAll.map(d => [d[1], d]))
    if (copies) for (let i = 2; i < bodyStart; i++) if (fn[i][0] === 'local') decls.delete(fn[i][1])
    fn.splice(bodyStart, 0, ...decls.values())
  }
  return simdFired
}
