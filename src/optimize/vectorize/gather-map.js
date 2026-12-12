// A map whose stored value is computed in lanes from reads no lane can load: any loop of
// independent iterations ending in one contiguous store, whose body splits by dataflow into
//   S  address arithmetic, gathers (a read at a computed index, checked or not), recurrences;
//   V  the float and word arithmetic of what S reads, and the store,
// runs two iterations a pass: S lane by lane in the loop's order (the counter read as
// `iv + lane`), each value V takes from S packed into its lane where V's statement stands, then
// V once in lanes.
//
// V holds the top-level assignments of f64 and i32 locals, those of `if (a CMP b) L = A
// [else L = B]` beside them, and the store, whose values lift: lane-pure arithmetic of their
// lane type over V locals, constants and invariants (an invariant subexpression, a load at an
// address the loop does not move among them, is one value for both lanes, splatted); a load one
// element along a pass, its two elements read where its site stands; a float's word (each
// ToInt32 form peelNarrowConv knows) into the low lanes of an i32x4, held to the scalar's answer
// by laneWords' test; an i32's conversion to f64 back. Any other operand of V is a leaf: S
// computes it where its statement stands and packs it. A V local S reads or writes, the loop
// carries, or the continuation reads, moves to S, to a fixpoint: S never reads a V value. An
// arm of a conditional runs on every lane, so it holds no load and writes nothing. The other
// two lanes of an i32x4 are never tested nor stored.
//
// So lane 1's S runs before lane 0's store, and nothing else moves. S holds only what cannot
// trap and writes nothing but locals, which it leaves as the loop does (`landed`); every load of
// it reads `base + offset`, its base a local the loop does not write, directly or through an
// address an unconditional tee set, and stands ahead of the store, so the one legality
// (legality.js: the strips run each site for all their lanes before the next, in the body's
// order) orders its loads against the store as it orders every lift's.
import { cloneNode, walkAst } from '../../ast.js'
import { collectWrites, isI32Const, isLocalGet, laneAccess } from './addr-model.js'
import { byCounter } from '../address.js'
import { isProfitable, liftWeight } from './cost-model.js'
import { CONVERT_LANES, LANE_COMPARE, LANE_INFO, LANE_PURE, LOAD_OPS, STORE_OPS } from './lane-tables.js'
import { intPairLanes, laneWords, liftCtx, liftExprV, liftStmt, peelNarrowConv, refusedFor } from './lift.js'
import { isArr } from './node-utils.js'
import { PURE } from './hoist-splats.js'
import { simdLoop, simdBound } from './scaffold.js'

// the store of a pass: the lane type of the value it lifts, the bytes of its element
const STORE = { 'f64.store': ['f64', 8], 'f32.store': ['f64', 4], 'i32.store': ['i32', 4] }
const PLAIN = new Set(['block', 'result', 'if', 'then', 'else', 'select', 'drop', 'global.get'])
const PACK = { f64: ['f64x2.splat', 'f64x2.replace_lane'], i32: ['i32x4.splat', 'i32x4.replace_lane'] }
// what a word's way between the general and the vector registers weighs, in the cost model's operations
const CROSS = 3
// the bytes of an element a load reads
const BYTES = { 'i32.load8_s': 1, 'i32.load8_u': 1, 'i32.load16_s': 2, 'i32.load16_u': 2, 'i32.load': 4, 'f32.load': 4, 'f64.load': 8 }

export function tryGatherMap(bl, fnLocals, freshIdRef) {
  if (!bl || bl.hasGlobalSet) return null
  const { incVar, bound, boundLocal, writes, outsideReads } = bl
  if (bl.exitInfo && bl.exit.op !== 'i32.lt_s') return null
  if (!boundLocal && !isI32Const(bound) || boundLocal && writes.has(boundLocal)) return null
  const body = bl.body.map(cloneNode)
  // the one store, a statement of its own, one element along a pass
  let at = -1
  for (let k = 0; k < body.length; k++) {
    let stores = false
    walkAst(body[k], { enter: n => { if (STORE_OPS[n[0]]) stores = true } })
    if (!stores) continue
    if (at >= 0) return null
    at = k
  }
  const store = at < 0 ? null : body[at], kind = store && STORE[store[0]]
  if (!kind || store.length !== 3) return null
  const place = byCounter(store[1], incVar, writes)
  let teed = false
  walkAst(store[1], { enter: n => { if (n[0] === 'local.tee') teed = true } })
  if (!place || place.c !== kind[1] || teed) return null
  const value = store[0] === 'f32.store' ? isArr(store[2]) && store[2][0] === 'f32.demote_f64' ? store[2][1] : null : store[2]
  if (!value) return null

  const variant = name => name === incVar || writes.has(name)
  const reads = (n, name) => { let k = 0; walkAst(n, { enter: c => { if (c[0] === 'local.get' && c[1] === name) k++ } }); return k }
  const opsIn = (n, ok) => { let all = true; walkAst(n, { enter: c => { if (all && !ok(c)) all = false; return all } }); return all }
  const pureOp = c => !!LOAD_OPS[c[0]] || PLAIN.has(c[0]) || PURE.test(c[0])
  const invariant = n => opsIn(n, c => c[0] === 'local.get' ? !variant(c[1]) : c[0] !== 'local.tee' && pureOp(c))
  // (a load one element along a pass, its address no tee: the pass's two elements)
  const along = n => {
    const a = n[n.length - 1], form = isArr(a) && byCounter(a, incVar, writes)
    return !!form && form.c === BYTES[n[0]] && opsIn(a, c => c[0] !== 'local.tee')
  }

  // V: the locals whose every write lifts, shrinking to a fixpoint
  const V = new Set()
  for (const name of writes) {
    const ty = fnLocals.get(name)
    if ((ty === 'f64' || ty === 'i32') && name !== incVar && laneAccess(body, name, outsideReads) === 'write') V.add(name)
  }
  // S code: what cannot trap and writes nothing but locals, never the counter (a V local it
  // reads or writes moves to S below)
  const scalar = n => opsIn(n, c => c[0] === 'local.set' || c[0] === 'local.tee' ? c[1] !== incVar : c[0] === 'local.get' || pureOp(c))

  // How the value `n` of lane type `ty` lifts, into plan `p`: its leaves in the order they
  // evaluate, the lanes of its splats and loads, its conversions between lane types after their
  // operands. False where it does not. In a conditional's arm (`p.arm`) it reads no memory and
  // writes nothing: the lanes run both arms.
  const lane = (n, ty, p) => {
    if (!isArr(n) || p.arm && !opsIn(n, c => !LOAD_OPS[c[0]])) return false
    const op = n[0]
    if (invariant(n)) { p.held.push([n, [LANE_INFO[ty].splat, cloneNode(n)]]); return true }
    if (ty === 'i32' && LOAD_OPS[op] && op !== 'f32.load' && op !== 'f64.load' && along(n)) { p.held.push([n, intPairLanes(cloneNode(n))]); return true }
    if (ty === 'f64' && op === 'f64.load' && along(n)) { p.held.push([n, ['v128.load', ...cloneNode(n).slice(1)]]); return true }
    if (ty === 'f64' && op === 'f64.promote_f32' && isArr(n[1]) && n[1][0] === 'f32.load' && along(n[1])) {
      p.held.push([n, ['f64x2.promote_low_f32x4', ['v128.load64_zero', ...cloneNode(n[1]).slice(1)]]])
      return true
    }
    if (op === 'local.get') return V.has(n[1]) ? fnLocals.get(n[1]) === ty : leaf(n, ty, p)
    if (op === 'local.tee' && n.length === 3 && V.has(n[1])) return !p.arm && fnLocals.get(n[1]) === ty && lane(n[2], ty, p)
    const pure = LANE_PURE[ty].get(op)
    if (pure && pure.shamtScalar)
      return n.length === 3 && (isI32Const(n[2]) || isLocalGet(n[2]) && !variant(n[2][1])) && lane(n[1], ty, p)
    if (pure) {
      for (let i = 1; i < n.length; i++) if (!lane(n[i], ty, p)) return false
      return true
    }
    if (ty === 'f64' && CONVERT_LANES.f64[op] && n.length === 2) {
      if (!lane(n[1], 'i32', p)) return false
      p.bridges.push([n, CONVERT_LANES.f64[op]])
      return true
    }
    const inner = ty === 'i32' ? peelNarrowConv(n, 'i32') : null
    if (inner) {
      // (the tee a conversion reads its operand through is the conversion's own, its write dropped)
      let tee = null
      walkAst(n, { enter: c => { if (c[0] === 'local.tee' && c[2] === inner) tee = c[1] } })
      if (!tee || V.has(tee) && !p.arm && body.reduce((k, s) => k + reads(s, tee), 0) === reads(n, tee)) {
        if (!lane(inner, 'f64', p)) return false
        p.bridges.push([n, op === 'if' ? 'call' : op, inner])
        return true
      }
    }
    return leaf(n, ty, p)
  }
  const leaf = (n, ty, p) => {
    if (!scalar(n) || n[0] === 'local.get' && fnLocals.get(n[1]) !== ty) return false
    if (p.arm && !opsIn(n, c => c[0] !== 'local.set' && c[0] !== 'local.tee')) return false
    p.leaves.push([n, ty])
    return true
  }
  // The plan of statement `s`, or null where it is S's.
  const plan = (s) => {
    const p = { ty: null, leaves: [], held: [], bridges: [], arm: false }
    if (s === store) return lane(value, p.ty = kind[0], p) ? p : null
    if (!isArr(s)) return null
    if (s[0] === 'local.set' && s.length === 3 && V.has(s[1])) return lane(s[2], p.ty = fnLocals.get(s[1]), p) ? p : null
    // if (a CMP b) L = A [else L = B]: one lane-local's select (lift.js tryLiftLaneIf)
    if (s[0] !== 'if' || s.length > 4 || !isArr(s[2]) || s[2][0] !== 'then') return null
    const arm = a => isArr(a) && a.length === 2 && isArr(a[1]) && a[1][0] === 'local.set' && a[1].length === 3 ? a[1] : null
    const then = arm(s[2]), other = s.length === 4 ? isArr(s[3]) && s[3][0] === 'else' ? arm(s[3]) : null : undefined
    if (!then || other === null || other && other[1] !== then[1] || !V.has(then[1])) return null
    let c = s[1]
    if (isArr(c) && c[0] === 'i32.ne' && isI32Const(c[2]) && Number(c[2][1]) === 0) c = c[1]
    const ty = p.ty = fnLocals.get(then[1])
    if (!isArr(c) || c.length !== 3 || !LANE_COMPARE[ty]?.[c[0]] || !c[0].startsWith(ty + '.')) return null
    if (!lane(c[1], ty, p) || !lane(c[2], ty, p)) return null
    p.arm = true
    return lane(then[2], ty, p) && (!other || lane(other[2], ty, p)) ? p : null
  }

  let plans
  for (;;) {
    plans = body.map(plan)
    if (!plans[at]) return null
    // what S reads and writes, the leaves of V included, leaves V
    const touched = new Set()
    const touch = n => walkAst(n, { enter: c => { if ((c[0] === 'local.get' || c[0] === 'local.set' || c[0] === 'local.tee') && V.has(c[1])) touched.add(c[1]) } })
    body.forEach((s, k) => { if (plans[k]) for (const [l] of plans[k].leaves) touch(l); else touch(s) })
    if (!touched.size) break
    for (const name of touched) V.delete(name)
  }

  // S, in the body's order: what may run ahead of the store. A load names its array (above);
  // none stands past the store.
  const addresses = new Map()
  let loads = 0, astray = false
  const based = a => {
    if (isArr(a) && a[0] === 'local.tee') a = a[2]
    if (isLocalGet(a) && addresses.has(a[1])) a = addresses.get(a[1])
    return isArr(a) && a[0] === 'i32.add' && isLocalGet(a[1]) && !variant(a[1][1])
  }
  for (let k = 0; k < body.length; k++) {
    const s = body[k], code = plans[k] ? plans[k].leaves.map(l => l[0]) : [s]
    if (!plans[k] && !scalar(s)) return null
    const changed = new Set()
    collectWrites(s, changed)
    for (const name of changed) addresses.delete(name)
    for (const n of code) walkAst(n, { enter: c => {
      if (!LOAD_OPS[c[0]]) return
      if (k > at || !based(c[c.length - 1])) astray = true
      loads++
    } })
    const v = s[0] === 'local.set' ? s[2] : null, a = isArr(v) && LOAD_OPS[v[0]] ? v[v.length - 1] : null
    if (isArr(a) && a[0] === 'local.tee' && isArr(a[2]) && a[2][0] === 'i32.add' && isLocalGet(a[2][1]) && !variant(a[2][1][1]))
      addresses.set(a[1], a[2])
  }
  if (astray || !loads) return null

  // V's lanes: the leaves' packs, the splats, the conversions, held for liftExprV
  const held = new Map(), localKind = new Map(), laned = new Map(), extra = []
  // (what liftExprV reads itself: V's locals and an invariant shift count; S's are held)
  for (const name of fnLocals.keys()) localKind.set(name, V.has(name) ? 'lane' : variant(name) ? 'addr' : 'invariant')
  const ctx = { f64: liftCtx('f64', incVar, localKind, freshIdRef, fnLocals, laned, extra), i32: liftCtx('i32', incVar, localKind, freshIdRef, fnLocals, laned, extra) }
  ctx.f64.held = ctx.i32.held = held
  const packs = [], tests = new Set(), lifted = []
  for (let k = 0; k < body.length; k++) {
    const p = plans[k], s = body[k]
    if (!p) continue
    for (const [n, ty] of p.leaves) {
      const pk = `$__gather${freshIdRef.next++}`
      extra.push(['local', pk, 'v128'])
      held.set(n, ['local.get', pk])
      packs.push([n, ty, pk])
    }
    for (const [n, v] of p.held) held.set(n, v)
    // (a conversion that is the whole value sets its lanes by a statement of its own, which
    // hoist-splats.js reads as code every pass runs)
    const whole = s === store ? value : s[0] === 'local.set' ? s[2] : null
    for (const [n, conv, inner] of p.bridges) {
      const v = liftExprV(inner ?? n[1], inner ? ctx.f64 : ctx.i32)
      if (!v) return null
      if (!inner) { held.set(n, [conv, v]); continue }
      if (conv.startsWith('i32.trunc_sat')) { held.set(n, [`i32x4.trunc_sat_f64x2_${conv.slice(-1)}_zero`, v]); continue }
      const vt = `$__gw${freshIdRef.next++}`
      extra.push(['local', vt, 'v128'])
      const words = laneWords(vt, 'f64', conv)
      tests.add(words)
      if (n === whole) { lifted.push(['local.set', vt, v]); held.set(n, words) }
      else held.set(n, ['block', ['result', 'v128'], ['local.set', vt, v], words])
    }
    if (k !== at || store[0] !== 'i32.store') {
      const l = liftStmt(s, ctx[p.ty])
      if (!l || l[0] === '__seq__') return null
      lifted.push(l)
      continue
    }
    // (the two words in the low lanes, one 8-byte store)
    const v = liftExprV(value, ctx.i32)
    if (!v) return null
    lifted.push(['i64.store', store[1], ['i64x2.extract_lane', 0, v]])
  }
  if (ctx.f64.fail || ctx.i32.fail) return null

  const packed = []
  for (let lane = 0; lane < 2; lane++) {
    // (the exit counter advances only at the end of the pair, so the store keeps its first
    // address; every other recurrence runs unchanged, each rounding in its place)
    const of = n => !Array.isArray(n) ? n : lane && isLocalGet(n, incVar)
      ? ['i32.add', cloneNode(n), ['i32.const', lane]] : n.map(of)
    let next = 0
    for (let k = 0; k < body.length; k++) {
      if (!plans[k]) { packed.push(of(body[k])); continue }
      for (const [n] of plans[k].leaves) {
        const [, ty, pk] = packs[next++]
        packed.push(['local.set', pk, lane ? [PACK[ty][1], 1, ['local.get', pk], of(n)] : [PACK[ty][0], of(n)]])
      }
    }
  }
  packed.push(...lifted)
  // (a pass is weighed where every lane lies in the word: the exact conversion lane by lane is
  // the path of a value past it, NaN or infinite)
  const common = n => !isArr(n) ? n : tests.has(n) ? n[3][1] : n.map(common)
  // The lanes must do more than their packing costs. A value packed is two operations; a word
  // crosses from the general registers to the vector ones on its way in, and stored, back out
  // (CROSS each). examples/dithering's threshold loop (one word packed, two shifts and three ors
  // in lanes, the words stored) ran 1.23 times its scalar time lifted (an M4 Max, a frame).
  const packing = packs.reduce((w, p) => w + 2 + (p[1] === 'i32' ? 2 * CROSS : 0), 1) + (store[0] === 'i32.store' ? 1 + CROSS : 0)
  if (liftWeight(lifted.map(common)) <= packing) return refusedFor('cost')
  if (!isProfitable(bl.body, packed.map(common), 2)) return refusedFor('cost')
  const id = freshIdRef.next++, limit = `$__simd_bound${id}`
  const boundSetup = ['local.set', limit, simdBound(incVar, bound, 2)]
  const strip = simdLoop(id, incVar, limit, [...packed,
    ['local.set', incVar, ['i32.add', ['local.get', incVar], ['i32.const', 2]]]])
  // (S runs each iteration in order: what it writes, it leaves as the loop does)
  const landed = new Set()
  body.forEach((s, k) => { if (plans[k]) for (const [l] of plans[k].leaves) collectWrites(l, landed); else collectWrites(s, landed) })
  return {
    wrapper: ['block', ...bl.preamble.map(cloneNode), boundSetup, strip, bl.blockNode],
    newLocalDecls: [['local', limit, 'i32'], ...[...laned.values()].map(n => ['local', n, 'v128']), ...extra],
    landed,
  }
}
