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
 * The pair is taken where
 *   - the two statements stand one after the other in a list, `f64.store`s whose addresses are
 *     one sum (optimize/address.js) eight bytes apart, either slot first;
 *   - their values and addresses write nothing and call nothing (reads, arithmetic, locals);
 *   - no read of the second's value may touch the slot the first stores (the vector reads both
 *     values before it stores either);
 *   - two slots are read as one only where no narrower store of the list stands before them: the
 *     core forwards a store to a read no wider than it, and a wide read of a slot just written
 *     waits for the store to retire;
 *   - the vector form is at least SAVED operators fewer.
 *
 * The same bits in each lane as the two statements computed: every lane operator is its scalar
 * (a NaN's payload apart, which arithmetic leaves to the engine). Where the second value's read
 * traps the first store has not happened either (memory after a trap, optimize/rules.js
 * AFTER_TRAP); a read jz emits stays inside its object.
 *
 * @module optimize/pack-pairs
 */
import { addressOf, mayAlias } from './address.js'

const isArr = Array.isArray
export const SAVED = 2
const LISTS = new Set(['func', 'block', 'loop', 'then', 'else'])
const LANE = {
  'f64.add': 'f64x2.add', 'f64.sub': 'f64x2.sub', 'f64.mul': 'f64x2.mul', 'f64.div': 'f64x2.div',
  'f64.neg': 'f64x2.neg', 'f64.abs': 'f64x2.abs', 'f64.sqrt': 'f64x2.sqrt', 'f64.min': 'f64x2.min', 'f64.max': 'f64x2.max',
  'f64.ceil': 'f64x2.ceil', 'f64.floor': 'f64x2.floor', 'f64.trunc': 'f64x2.trunc', 'f64.nearest': 'f64x2.nearest',
}
const SWAPS = new Set(['f64.add', 'f64.mul', 'f64.min', 'f64.max'])
// A value that writes nothing and calls nothing: reads, arithmetic, locals and globals.
const QUIET_RE = /^(?:local\.get|global\.get|select|(?:i32|i64|f32|f64)\.(?!store)[a-z0-9_]+)$/
const quiet = n => isArr(n)
  ? QUIET_RE.test(n[0]) && n.every((x, i) => i === 0 || typeof x === 'number' || typeof x === 'string' || quiet(x))
  : typeof n === 'number' || typeof n === 'string'
const same = (a, b) => isArr(a) && isArr(b) ? a.length === b.length && a.every((x, i) => same(x, b[i])) : a === b
const leaf = n => isArr(n) && (n[0] === 'local.get' || n[0] === 'global.get')
// The operators a tree runs: its nodes but for the reads of locals and globals and the literals.
const work = n => !isArr(n) || leaf(n) || n[0] === 'f64.const' || n[0] === 'v128.const' ? 0 : n.reduce((s, c) => s + work(c), 1)
const stores = (n, out = []) => { if (!isArr(n)) return out; if (typeof n[0] === 'string' && n[0].includes('.store') && !n[0].startsWith('v128')) out.push(n); for (let i = 1; i < n.length; i++) stores(n[i], out); return out }
const loads = (n, out = []) => { if (!isArr(n)) return out; if (typeof n[0] === 'string' && n[0].includes('.load')) out.push(n); for (let i = 1; i < n.length; i++) loads(n[i], out); return out }

/** The two-lane value of Numbers `a` (lane 0) and `b` (lane 1). `whole(x)`: whether the two
 *  slots at access `x` may be read as one (no narrower store of the list stands before them). */
const pack = (a, b, whole) => {
  if (a[0] === 'f64.const' && b[0] === 'f64.const') return ['v128.const', 'f64x2', a[1], b[1]]
  if (a[0] === 'f64.load' && b[0] === 'f64.load') {
    const x = addressOf(a), y = addressOf(b)
    if (x && y && x.key != null && x.key === y.key && y.at === x.at + 8 && whole(x)) return ['v128.load', ...a.slice(1)]
  }
  if (leaf(a) && same(a, b)) return ['f64x2.splat', a]
  // two values of no common form: the first's lane, the second set beside it
  const apart = ['f64x2.replace_lane', 1, a[0] === 'f64.load' ? ['v128.load64_zero', ...a.slice(1)] : ['f64x2.splat', a], b]
  if (a[0] !== b[0] || !LANE[a[0]] || a.length !== b.length) return apart
  // one operator over the two lanes: its operands packed in their places, or crossed where it commutes
  let best = [LANE[a[0]], ...a.slice(1).map((x, i) => pack(x, b[i + 1], whole))]
  if (SWAPS.has(a[0])) {
    const crossed = [LANE[a[0]], pack(a[1], b[2], whole), pack(a[2], b[1], whole)]
    if (work(crossed) < work(best)) best = crossed
  }
  return work(best) < work(apart) ? best : apart
}

/** The store that replaces statements `s1` and `s2`, or null. `before`: the narrow stores of the
 *  list ahead of them (a read of two slots one of them just wrote waits for the store to retire:
 *  the core forwards a store to a read no wider than it). */
const pair = (s1, s2, before) => {
  if (!isArr(s1) || !isArr(s2) || s1[0] !== 'f64.store' || s2[0] !== 'f64.store') return null
  const a1 = addressOf(s1), a2 = addressOf(s2)
  if (!a1 || !a2 || a1.key == null || a1.key !== a2.key || Math.abs(a1.at - a2.at) !== 8) return null
  if (!quiet(a1.addr) || !quiet(a2.addr) || !quiet(a1.val) || !quiet(a2.val)) return null
  // (the second value is read before the first slot is stored)
  for (const l of loads(a2.val)) { const x = addressOf(l); if (!x || mayAlias(x, a1)) return null }
  const whole = (x) => !before.some(st => mayAlias({ ...x, bytes: 16 }, st))
  const first = a1.at < a2.at
  const value = first ? pack(a1.val, a2.val, whole) : pack(a2.val, a1.val, whole)
  if (work(value) + 1 + SAVED > work(a1.val) + work(a2.val) + 2) return null
  const low = first ? s1 : s2
  return ['v128.store', ...low.slice(1, low.length - 1), value]
}

/** Pack the pairs of every statement list of every function of `module`. */
export function packPairs(module) {
  if (!isArr(module)) return module
  const walk = (n) => {
    if (!isArr(n)) return
    for (let i = 1; i < n.length; i++) walk(n[i])
    if (!LISTS.has(n[0])) return
    // the list's stores narrower than a vector, as they are met
    const before = []
    for (let i = 1; i < n.length; i++) {
      const one = i + 1 < n.length ? pair(n[i], n[i + 1], before) : null
      if (one) { n.splice(i, 2, one); continue }
      for (const st of stores(n[i])) { const x = addressOf(st); if (x) before.push(x) }
    }
  }
  for (const fn of module) if (isArr(fn) && fn[0] === 'func') walk(fn)
  return module
}
