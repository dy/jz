/**
 * Two stores of Numbers into adjacent slots, their values one tree over the two lanes, are one
 * vector store (speed tier, after watr).
 *
 * A record's fields stand side by side, and a program steps them a statement each:
 * `p.x = p.x + p.vx * dt; p.y = p.y + p.vy * dt`, a vector's `x` and `y`, a complex number's
 * parts, two taps of a state. The statements are one computation on two lanes. Where the two
 * values are the same operators in the same places, each pair of operands packs: two reads of
 * adjacent slots are one `v128.load`, one value read twice a splat, two literals a `v128.const`,
 * two operators of a kind the vector's, and two values of no common form are set into the lanes
 * (the first a `v128.load64_zero` where it is a read). LLVM's superword pass does the same, and
 * the bench's entity stood at 1.64 of clang's time for want of it.
 *
 * Two operands of no common form where one is `op(v, k)` for an operator with a right identity
 * `e` and the other a value `u` are one operator too: `u` is `op(u, e)` (`u + -0`, `u - 0`,
 * `u * 1`, `u / 1`, each `u` itself, -0 and the infinities included), and the two lanes pack as
 * one `op` over the pairs (u, v) and (e, k): `p.vy + g` beside `p.vx` is one add of the record's
 * two slots and of (-0, g). The operator lane may be a local the list set earlier from such a
 * tree (`const nvy = p.vy + g`): the vector is then made where the local was set, the local
 * reading its lane (`f64x2.extract_lane`, the same bits as the scalar it replaces), and the pair
 * reads the vector. That is taken where the tree writes nothing and calls nothing, the local is
 * set by that statement of the list alone and written nowhere before the pair, and `u` reads
 * nothing the statements between them write (it is read where the local is set).
 * The padded lane `op(u, e)` is new arithmetic on `u`: it stands only as an operand of an
 * operator that computes on its operands' values (`PADS_INTO`: add, subtract, multiply, divide,
 * least, most, root, rounding), never stored, never handed out of the vector, never under a
 * sign operator (`f64.neg`, `f64.abs` keep a NaN's payload, a boxed value's bits). Where `u` is
 * a NaN, such an operator's result is a NaN whose payload the engine chooses with or without the
 * padding (wasm's arithmetic leaves it to the engine); where it is not, `op(u, e)` is `u`.
 *
 * The pair is taken where
 *   - the two statements stand one after the other in a list, `f64.store`s whose addresses are
 *     one sum (optimize/address.js) eight bytes apart, either slot first;
 *   - their values and addresses write nothing and call nothing (reads, arithmetic, locals);
 *   - no read of the second's value may touch the slot the first stores (the vector reads both
 *     values before it stores either);
 *   - two slots are read as one only where no narrower store of the list stands before them: the
 *     core forwards a store to a read no wider than it, and a wide read of a slot just written
 *     waits for the store to retire;
 *   - the vector form is at least SAVED operators fewer, a local's vector counted at its cost
 *     less the scalar tree it replaces.
 *
 * The operands of one statement's arithmetic pack the same way where nothing is stored
 * (`packOperands`, after the rounds: a round reads its arrays off a pointer at each copy's offset).
 * A sum written out over adjacent elements, `x[i] * y[i] + x[i + 1] * y[i + 1] + …` (a dot
 * product unrolled by hand, as the BLAS loops are), keeps the order of its additions at
 * JavaScript's floats; its products, two by two, are one multiply of two wide reads, each product
 * read from its lane. (A square, `x[i] * x[i]`, reads its element once into a local and is no such
 * operand.) rustc's build of such a loop does so, and stdlib's ddot at JavaScript's
 * floats stood at 1.26 of its time on Zen 5 for want of it; on an M4 the loop runs in 0.83 of
 * its own time before. Two operands are taken where
 *   - they are the operands of one operator, or an operator's right operand and the right operand
 *     of its left (`(s + a) + b`): the first is computed before the second either way;
 *   - they write nothing and call nothing and are one operator over the two lanes, SAVED
 *     operators fewer with the second lane's read counted (the first lane is the vector's low
 *     half, no instruction);
 *   - outside a loop, their slots are read as one by the rule of the stores above; inside one,
 *     only where no store of the loop is of their slots' kind of memory. A store there may be any
 *     round's: a recurrence `y[i] = c[0] * y[i - 2] + c[1] * y[i - 1]` reads the two slots the
 *     last two rounds stored a Number each, and a wide read of them waits for both to retire.
 *
 * The same bits in each lane as the two statements computed: every lane operator is its scalar
 * (a NaN's payload apart, which arithmetic leaves to the engine). Where the second value's read
 * traps the first store has not happened either (memory after a trap, optimize/rules.js
 * AFTER_TRAP); a read jz emits stays inside its object.
 *
 * @module optimize/pack-pairs
 */
import { addressOf, marksMeet, mayAlias } from './address.js'
import { HEADER, LISTS, quietScalar } from './op-sets.js'

const isArr = Array.isArray
export const SAVED = 2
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
// The operators a tree runs: its nodes but for the reads of locals and globals and the literals;
// a local's vector made where the local was set counts what it adds there.
const work = n => !isArr(n) ? 0 : n.made ? n.made.extra : leaf(n) || n[0] === 'f64.const' || n[0] === 'v128.const' ? 0 : n.reduce((s, c) => s + work(c), 1)
const stores = (n, out = []) => { if (!isArr(n)) return out; if (typeof n[0] === 'string' && n[0].includes('.store') && !n[0].startsWith('v128')) out.push(n); for (let i = 1; i < n.length; i++) stores(n[i], out); return out }
const loads = (n, out = []) => { if (!isArr(n)) return out; if (typeof n[0] === 'string' && n[0].includes('.load')) out.push(n); for (let i = 1; i < n.length; i++) loads(n[i], out); return out }
const madeIn = (n, out = []) => { if (!isArr(n)) return out; if (n.made) out.push(n); for (let i = 1; i < n.length; i++) madeIn(n[i], out); return out }
const reads = (n, out = []) => { if (!isArr(n)) return out; if (n[0] === 'local.get') out.push(n[1]); for (let i = 1; i < n.length; i++) reads(n[i], out); return out }

/** The two-lane value of Numbers `a` (lane 0) and `b` (lane 1). `whole(x)`: whether the two
 *  slots at access `x` may be read as one (no narrower store of the list stands before them).
 *  `at`: the list's locals (`at.set(name)`: the tree a statement before the pair set it to, and
 *  where), or null. `into`: the operator the two are operands of, or null for the stored values. */
const pack = (a, b, whole, at = null, into = null, seen = { packed: new Map(), pads: new Map(), ones: new Map(), work: new Map() }) => {
  // A pair of trees is packed once (`seen`, a top call's own). An operator that commutes pairs its
  // operands both ways, and a tree beside one of another form is padded a level at a time down
  // either: each is four ways a level, a sum's chain deep, where the pairs are the two trees' nodes.
  let row = seen.packed.get(a)
  if (!row) seen.packed.set(a, row = new Map())
  let ways = row.get(b)
  if (!ways) row.set(b, ways = new Map())
  const way = (into || '') + (at ? '+' : '-')
  let v = ways.get(way)
  if (!v) ways.set(way, v = packed(a, b, whole, at, into, seen))
  return v
}
// (`work`, a tree's counted once a top call: the trees it reads stand as they are until it returns)
const cost = (n, seen) => {
  if (!isArr(n)) return 0
  let w = seen.work.get(n)
  if (w === undefined) seen.work.set(n, w = n.made ? n.made.extra : leaf(n) || n[0] === 'f64.const' || n[0] === 'v128.const' ? 0 : n.reduce((s, c) => s + cost(c, seen), 1))
  return w
}
// (a literal a value's lanes take is its own node: `seen` holds one identity an operator, read by many pairs)
const own = (n) => n[0] === 'f64.const' ? [n[0], n[1]] : n
const packed = (a, b, whole, at, into, seen) => {
  if (a[0] === 'f64.const' && b[0] === 'f64.const') return ['v128.const', 'f64x2', a[1], b[1]]
  if (a[0] === 'f64.load' && b[0] === 'f64.load') {
    const x = addressOf(a), y = addressOf(b)
    if (x && y && x.key != null && x.key === y.key && y.at === x.at + 8 && whole(x)) return ['v128.load', ...a.slice(1)]
  }
  if (leaf(a) && same(a, b)) return ['f64x2.splat', a]
  // two values of no common form: the first's lane, the second set beside it
  const apart = ['f64x2.replace_lane', 1, a[0] === 'f64.load' ? ['v128.load64_zero', ...a.slice(1)] : ['f64x2.splat', own(a)], own(b)]
  if (a[0] !== b[0] || !LANE[a[0]] || a.length !== b.length) {
    const p = PADS_INTO.has(into) ? padded(a, b, whole, at, seen) : null
    return p && cost(p, seen) < cost(apart, seen) ? p : apart
  }
  // one operator over the two lanes: its operands packed in their places, or crossed where it commutes
  let best = [LANE[a[0]], ...a.slice(1).map((x, i) => pack(x, b[i + 1], whole, at, a[0], seen))]
  if (SWAPS.has(a[0])) {
    const crossed = [LANE[a[0]], pack(a[1], b[2], whole, at, a[0], seen), pack(a[2], b[1], whole, at, a[0], seen)]
    if (cost(crossed, seen) < cost(best, seen)) best = crossed
  }
  return cost(best, seen) < cost(apart, seen) ? best : apart
}

/** `a` (lane 0) beside `b` (lane 1), one of them `op(v, k)` (or a local set to it), the other a
 *  value `u` read as `op(u, e)`: one operator over the two lanes, or null. A local's vector is a
 *  read of a vector local made where the local was set (`made`: what `commit` writes there). */
const padded = (a, b, whole, at, seen) => {
  for (const lane of [0, 1]) {
    const x = lane ? b : a, u = lane ? a : b
    const set = x[0] === 'local.get' && at ? at.set(x[1]) : null
    const op = set ? set.tree : x
    if (!isArr(op) || IDENTITY[op[0]] === undefined || op.length !== 3 || !isArr(u) || u[0] === op[0]) continue
    if (set && !at.still(u, set.j, x[1])) continue
    // (one padded tree a value and an operator, one identity an operator: the pairs under them are met again)
    let pads = seen.pads.get(u)
    if (!pads) seen.pads.set(u, pads = new Map())
    let pad = pads.get(op[0])
    if (!pad) {
      let one = seen.ones.get(op[0])
      if (!one) seen.ones.set(op[0], one = ['f64.const', IDENTITY[op[0]]])
      pads.set(op[0], pad = [op[0], u, one])
    }
    // (a local's tree is read where the local was set: a local it reads holds what it held there, the
    // local itself among them, `t = t + k`, so no statement of the list is looked up for it)
    const inner = set ? null : at
    const v = lane ? pack(pad, op, whole, inner, null, seen) : pack(op, pad, whole, inner, null, seen)
    if (v[0] !== LANE[op[0]]) continue
    if (!set) return v
    // (a vector made where a local was set reads no other such vector: it would be made there too)
    if (madeIn(v).length) continue
    const read = ['local.get', null]
    read.made = { j: set.j, name: x[1], lane, vector: v, extra: cost(v, seen) + 1 - cost(op, seen) }
    return read
  }
  return null
}

/** The store that replaces statements `s1` and `s2`, or null. `before`: the narrow stores of the
 *  list ahead of them (a read of two slots one of them just wrote waits for the store to retire:
 *  the core forwards a store to a read no wider than it). `at`: the list's locals, as for `pack`. */
const pair = (s1, s2, before, at) => {
  if (!isArr(s1) || !isArr(s2) || s1[0] !== 'f64.store' || s2[0] !== 'f64.store') return null
  const a1 = addressOf(s1), a2 = addressOf(s2)
  if (!a1 || !a2 || a1.key == null || a1.key !== a2.key || Math.abs(a1.at - a2.at) !== 8) return null
  if (!quietScalar(a1.addr) || !quietScalar(a2.addr) || !quietScalar(a1.val) || !quietScalar(a2.val)) return null
  // (the second value is read before the first slot is stored)
  for (const l of loads(a2.val)) { const x = addressOf(l); if (!x || mayAlias(x, a1)) return null }
  const whole = (x) => !before.some(st => mayAlias({ ...x, bytes: 16 }, st))
  const first = a1.at < a2.at
  const value = first ? pack(a1.val, a2.val, whole, at) : pack(a2.val, a1.val, whole, at)
  if (work(value) + 1 + SAVED > work(a1.val) + work(a2.val) + 2) return null
  // (one statement setting a local makes one vector)
  const made = madeIn(value)
  if (new Set(made.map(n => n.made.j)).size !== made.length) return null
  const low = first ? s1 : s2
  return ['v128.store', ...low.slice(1, low.length - 1), value]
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

/** What statements `list[from..to)` write: the locals they set, the slots they store (null where
 *  one is no known slot, or they call or set a global). */
const writes = (list, from, to) => {
  const locals = new Set(), slots = []
  const walk = (n) => {
    if (!isArr(n)) return true
    if (n[0] === 'local.set' || n[0] === 'local.tee') locals.add(n[1])
    else if (n[0] === 'global.set' || (typeof n[0] === 'string' && (n[0].startsWith('call') || n[0].startsWith('return_call')))) return false
    else if (typeof n[0] === 'string' && (n[0].includes('.store') || n[0].startsWith('memory.') || n[0].includes('.atomic.'))) {
      const x = n[0].includes('.store') && !n[0].includes('.atomic.') ? addressOf(n) : null
      if (!x) return false
      slots.push(x)
    }
    for (let i = 1; i < n.length; i++) if (!walk(n[i])) return false
    return true
  }
  for (let i = from; i < to; i++) if (!walk(list[i])) return null
  return { locals, slots }
}

/** The locals of `list` ahead of statement `i`: `set(name)`, the tree its last setting statement
 *  of the list gave it (one that writes and calls nothing, the local written nowhere after it
 *  before `i`), and `still(u, j, name)`, whether `u` reads the same at statement `j` (which sets
 *  `name`) as at `i`. */
const localsOf = (list, i) => ({
  set(name) {
    for (let j = i - 1; j > 0; j--) {
      const s = list[j]
      if (isArr(s) && s[0] === 'local.set' && s[1] === name) {
        const w = writes(list, j + 1, i)
        return isArr(s[2]) && quietScalar(s[2]) && w && !w.locals.has(name) ? { j, tree: s[2] } : null
      }
    }
    return null
  },
  still(u, j, name) {
    const w = writes(list, j + 1, i)
    if (!w || !quietScalar(u) || reads(u).some(n => n === name || w.locals.has(n))) return false
    return loads(u).every(l => { const x = addressOf(l); return x && !w.slots.some(st => mayAlias(x, st)) })
  },
})

/** The vectors the pair's value reads from locals: each is made where its local was set, the
 *  local reading its lane, in a vector local `local()` names (declared once the function's lists
 *  are walked). Returns how many statements went in ahead of the pair. */
const commit = (value, list, local) => {
  const made = madeIn(value).sort((x, y) => y.made.j - x.made.j)
  for (const read of made) {
    const { j, name, lane, vector } = read.made
    const v = local()
    list.splice(j, 1, ['local.set', v, vector], ['local.set', name, ['f64x2.extract_lane', lane, ['local.get', v]]])
    read[1] = v
    read.made = null
  }
  return made.length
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

/** Pack the pairs of every statement list of every function of `module`. */
export function packPairs(module) {
  if (!isArr(module)) return module
  const walk = (n, locals) => {
    if (!isArr(n)) return
    for (let i = 1; i < n.length; i++) walk(n[i], locals)
    if (!LISTS.has(n[0])) return
    // the list's stores narrower than a vector, as they are met
    const before = []
    for (let i = 1; i < n.length; i++) {
      const one = i + 1 < n.length ? pair(n[i], n[i + 1], before, localsOf(n, i)) : null
      if (one) { i += commit(one, n, locals.local); n.splice(i, 2, one); continue }
      for (const st of stores(n[i])) { const x = addressOf(st); if (x) before.push(x) }
    }
  }
  for (const fn of module) if (isArr(fn) && fn[0] === 'func') { const locals = vectorLocals(fn); walk(fn, locals); locals.declare() }
  return module
}

/** Pack the operand pairs of every statement of every function of `module`. */
export function packOperands(module) {
  if (!isArr(module)) return module
  const walk = (n, local, round) => {
    if (!isArr(n)) return
    // what a loop's rounds store, read before a statement of it is packed
    if (n[0] === 'loop') round = { stored: writes(n, 1, n.length) }
    for (let i = 1; i < n.length; i++) walk(n[i], local, round)
    if (!LISTS.has(n[0])) return
    // the list's stores narrower than a vector, as they are met
    const before = []
    const wide = round
      ? (x) => !!round.stored && !round.stored.slots.some(st => marksMeet(x.mem, st.mem))
      : (x) => !before.some(st => mayAlias({ ...x, bytes: 16 }, st))
    for (let i = 1; i < n.length; i++) {
      lanes(n[i], wide, local)
      for (const st of stores(n[i])) { const x = addressOf(st); if (x) before.push(x) }
    }
  }
  for (const fn of module) if (isArr(fn) && fn[0] === 'func') { const locals = vectorLocals(fn); walk(fn, locals.local, null); locals.declare() }
  return module
}
