/**
 * The operands of one statement's arithmetic that are one tree over two adjacent Numbers are read from the lanes of one
 * vector (speed tier, after the rounds: a round reads its arrays off a pointer at each copy's offset).
 *
 * A sum written out over adjacent elements, `x[i] * y[i] + x[i + 1] * y[i + 1] + …` (a dot product unrolled by hand, as
 * the BLAS loops are), keeps the order of its additions at JavaScript's floats; its products, two by two, are one multiply
 * of two wide reads, each product read from its lane. (A square, `x[i] * x[i]`, reads its element once into a local and is
 * no such operand.) rustc's build of such a loop does so, and stdlib's ddot at JavaScript's floats stood at 1.26 of its
 * time on Zen 5 for want of it; on an M4 the loop runs in 0.83 of its own time before. (Statements that store the lanes of
 * one tree side by side are vectorize/abreast.js's.)
 *
 * Where the two operands are the same operators in the same places, each pair under them packs: two reads of adjacent slots
 * are one `v128.load`, one value read twice a splat, two literals a `v128.const`, two operators of a kind the vector's, and
 * two values of no common form are set into the lanes (the first a `v128.load64_zero` where it is a read). One value of
 * `op(v, k)` beside another `u`, under an operator that computes on them (`PADS_INTO`: a sign keeps a NaN's payload, a
 * boxed value's bits), is `op(u, e)` by the operator's right identity `e` (`u + -0`, `u - 0`, `u * 1`, `u / 1`, each `u`
 * itself, -0 and the infinities included).
 *
 * Two operands are taken where
 *   - they are the operands of one operator, or an operator's right operand and the right operand of its left
 *     (`(s + a) + b`): the first is computed before the second either way;
 *   - they write nothing and call nothing and are one operator over the two lanes, SAVED operators fewer with the second
 *     lane's read counted (the first lane is the vector's low half, no instruction);
 *   - outside a loop, their slots are read as one only where no narrower store of the list stands before them: the core
 *     forwards a store to a read no wider than it, and a wide read of a slot just written waits for the store to retire;
 *     inside one, only where no store of the loop is of their slots' kind of memory. A store there may be any round's: a
 *     recurrence `y[i] = c[0] * y[i - 2] + c[1] * y[i - 1]` reads the two slots the last two rounds stored a Number each,
 *     and a wide read of them waits for both to retire.
 *
 * The same bits in each lane as the operand computed: every lane operator is its scalar (a NaN's payload apart, which
 * arithmetic leaves to the engine).
 *
 * @module optimize/pack-operands
 */
import { addressOf, marksMeet, mayAlias } from './address.js'
import { HEADER, LISTS, quietScalar } from './op-sets.js'

const isArr = Array.isArray
const SAVED = 2
const LANE = {
  'f64.add': 'f64x2.add', 'f64.sub': 'f64x2.sub', 'f64.mul': 'f64x2.mul', 'f64.div': 'f64x2.div',
  'f64.neg': 'f64x2.neg', 'f64.abs': 'f64x2.abs', 'f64.sqrt': 'f64x2.sqrt', 'f64.min': 'f64x2.min', 'f64.max': 'f64x2.max',
  'f64.ceil': 'f64x2.ceil', 'f64.floor': 'f64x2.floor', 'f64.trunc': 'f64x2.trunc', 'f64.nearest': 'f64x2.nearest',
}
const SWAPS = new Set(['f64.add', 'f64.mul', 'f64.min', 'f64.max'])
// the operators whose right operand has an identity: op(x, e) is x, -0 and the infinities included
// (x + 0 is not: -0 + 0 is +0)
const IDENTITY = { 'f64.add': '-0', 'f64.sub': 0, 'f64.mul': 1, 'f64.div': 1 }
// the operators a padded lane may be an operand of: each computes on its operands' values
const PADS_INTO = new Set(['f64.add', 'f64.sub', 'f64.mul', 'f64.div', 'f64.min', 'f64.max', 'f64.sqrt', 'f64.ceil', 'f64.floor', 'f64.trunc', 'f64.nearest'])
const same = (a, b) => isArr(a) && isArr(b) ? a.length === b.length && a.every((x, i) => same(x, b[i])) : a === b
const leaf = n => isArr(n) && (n[0] === 'local.get' || n[0] === 'global.get')
// The operators a tree runs: its nodes but for the reads of locals and globals and the literals.
const work = n => !isArr(n) ? 0 : leaf(n) || n[0] === 'f64.const' || n[0] === 'v128.const' ? 0 : n.reduce((s, c) => s + work(c), 1)
const stores = (n, out = []) => { if (!isArr(n)) return out; if (typeof n[0] === 'string' && n[0].includes('.store') && !n[0].startsWith('v128')) out.push(n); for (let i = 1; i < n.length; i++) stores(n[i], out); return out }

/** The two-lane value of Numbers `a` (lane 0) and `b` (lane 1). `whole(x)`: whether the two slots at access `x` may be
 *  read as one. `into`: the operator the two are operands of, or null. */
const pack = (a, b, whole, into = null, seen = { packed: new Map(), pads: new Map(), ones: new Map(), work: new Map() }) => {
  // A pair of trees is packed once (`seen`, a top call's own). An operator that commutes pairs its
  // operands both ways, and a tree beside one of another form is padded a level at a time down
  // either: each is four ways a level, a sum's chain deep, where the pairs are the two trees' nodes.
  let row = seen.packed.get(a)
  if (!row) seen.packed.set(a, row = new Map())
  let ways = row.get(b)
  if (!ways) row.set(b, ways = new Map())
  let v = ways.get(into)
  if (!v) ways.set(into, v = packed(a, b, whole, into, seen))
  return v
}
// (`work`, a tree's counted once a top call: the trees it reads stand as they are until it returns)
const cost = (n, seen) => {
  if (!isArr(n)) return 0
  let w = seen.work.get(n)
  if (w === undefined) seen.work.set(n, w = leaf(n) || n[0] === 'f64.const' || n[0] === 'v128.const' ? 0 : n.reduce((s, c) => s + cost(c, seen), 1))
  return w
}
// (a literal a value's lanes take is its own node: `seen` holds one identity an operator, read by many pairs)
const own = (n) => n[0] === 'f64.const' ? [n[0], n[1]] : n
const packed = (a, b, whole, into, seen) => {
  if (a[0] === 'f64.const' && b[0] === 'f64.const') return ['v128.const', 'f64x2', a[1], b[1]]
  if (a[0] === 'f64.load' && b[0] === 'f64.load') {
    const x = addressOf(a), y = addressOf(b)
    if (x && y && x.key != null && x.key === y.key && y.at === x.at + 8 && whole(x)) return ['v128.load', ...a.slice(1)]
  }
  if (leaf(a) && same(a, b)) return ['f64x2.splat', a]
  // two values of no common form: the first's lane, the second set beside it
  const apart = ['f64x2.replace_lane', 1, a[0] === 'f64.load' ? ['v128.load64_zero', ...a.slice(1)] : ['f64x2.splat', own(a)], own(b)]
  if (a[0] !== b[0] || !LANE[a[0]] || a.length !== b.length) {
    const p = PADS_INTO.has(into) ? padded(a, b, whole, seen) : null
    return p && cost(p, seen) < cost(apart, seen) ? p : apart
  }
  // one operator over the two lanes: its operands packed in their places, or crossed where it commutes
  let best = [LANE[a[0]], ...a.slice(1).map((x, i) => pack(x, b[i + 1], whole, a[0], seen))]
  if (SWAPS.has(a[0])) {
    const crossed = [LANE[a[0]], pack(a[1], b[2], whole, a[0], seen), pack(a[2], b[1], whole, a[0], seen)]
    if (cost(crossed, seen) < cost(best, seen)) best = crossed
  }
  return cost(best, seen) < cost(apart, seen) ? best : apart
}

/** `a` (lane 0) beside `b` (lane 1), one of them `op(v, k)`, the other a value `u` read as `op(u, e)`: one operator over
 *  the two lanes, or null. */
const padded = (a, b, whole, seen) => {
  for (const lane of [0, 1]) {
    const op = lane ? b : a, u = lane ? a : b
    if (!isArr(op) || IDENTITY[op[0]] === undefined || op.length !== 3 || !isArr(u) || u[0] === op[0]) continue
    // (one padded tree a value and an operator, one identity an operator: the pairs under them are met again)
    let pads = seen.pads.get(u)
    if (!pads) seen.pads.set(u, pads = new Map())
    let pad = pads.get(op[0])
    if (!pad) {
      let one = seen.ones.get(op[0])
      if (!one) seen.ones.set(op[0], one = ['f64.const', IDENTITY[op[0]]])
      pads.set(op[0], pad = [op[0], u, one])
    }
    const v = lane ? pack(pad, op, whole, null, seen) : pack(op, pad, whole, null, seen)
    if (v[0] === LANE[op[0]]) return v
  }
  return null
}

/** The operands of statement `n`'s arithmetic that are one tree over two lanes, read from the
 *  lanes of one vector `local()` names. `wide(x)`: whether the two slots at access `x` may be
 *  read as one. */
const lanes = (n, wide, local) => {
  if (!isArr(n) || LISTS.has(n[0])) return
  for (let i = 1; i < n.length; i++) lanes(n[i], wide, local)
  if (!LANE[n[0]] || n.length !== 3) return
  const b = n[2], left = n[1], holders = [[n, 1]]
  if (isArr(left) && LANE[left[0]] && left.length === 3) holders.push([left, 2])
  for (const [h, k] of holders) {
    const a = h[k]
    if (!isArr(a) || !isArr(b) || a[0] !== b[0] || !LANE[a[0]] || !quietScalar(a) || !quietScalar(b)) continue
    const v = pack(a, b, wide)
    if (v[0] !== LANE[a[0]] || work(v) + 1 + SAVED > work(a) + work(b)) continue
    const name = local()
    h[k] = ['f64x2.extract_lane', 0, ['local.tee', name, v]]
    n[2] = ['f64x2.extract_lane', 1, ['local.get', name]]
    return
  }
}

/** The slots the statements of the loop `list` store, or null where one is no known slot, or they call or set a global. */
const stored = (list) => {
  const slots = []
  const walk = (n) => {
    if (!isArr(n)) return true
    if (n[0] === 'global.set' || (typeof n[0] === 'string' && (n[0].startsWith('call') || n[0].startsWith('return_call')))) return false
    else if (typeof n[0] === 'string' && (n[0].includes('.store') || n[0].startsWith('memory.') || n[0].includes('.atomic.'))) {
      const x = n[0].includes('.store') && !n[0].includes('.atomic.') ? addressOf(n) : null
      if (!x) return false
      slots.push(x)
    }
    for (let i = 1; i < n.length; i++) if (!walk(n[i])) return false
    return true
  }
  for (let i = 1; i < list.length; i++) if (!walk(list[i])) return null
  return slots
}

/** Function `fn`'s fresh vector locals: `local()` names one, `declare()` declares those named after the head. */
const vectorLocals = (fn) => {
  const names = new Set(), made = []
  let at = 1
  for (let i = 1; i < fn.length; i++) {
    const n = fn[i]
    if (typeof n === 'string') { at = i + 1; continue }
    if (!isArr(n) || !HEADER.has(n[0])) break
    at = i + 1
    for (const x of n) if (typeof x === 'string' && x[0] === '$') names.add(x)
  }
  let k = 0
  return {
    local() { while (names.has(`$pairv${k}`)) k++; const name = `$pairv${k++}`; made.push(['local', name, 'v128']); return name },
    declare() { if (made.length) fn.splice(at, 0, ...made) },
  }
}

/** Pack the operand pairs of every statement of every function of `module`. */
export function packOperands(module) {
  if (!isArr(module)) return module
  const walk = (n, local, round) => {
    if (!isArr(n)) return
    // what a loop's rounds store, read before a statement of it is packed
    if (n[0] === 'loop') round = { slots: stored(n) }
    for (let i = 1; i < n.length; i++) walk(n[i], local, round)
    if (!LISTS.has(n[0])) return
    // the list's stores narrower than a vector, as they are met
    const before = []
    const wide = round
      ? (x) => !!round.slots && !round.slots.some(st => marksMeet(x.mem, st.mem))
      : (x) => !before.some(st => mayAlias({ ...x, bytes: 16 }, st))
    for (let i = 1; i < n.length; i++) {
      lanes(n[i], wide, local)
      for (const st of stores(n[i])) { const x = addressOf(st); if (x) before.push(x) }
    }
  }
  for (const fn of module) if (isArr(fn) && fn[0] === 'func') { const locals = vectorLocals(fn); walk(fn, locals.local, null); locals.declare() }
  return module
}
