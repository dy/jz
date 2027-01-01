// Value intervals of the numeric locals, read off the control flow: the one
// interval walk of the optimizer, whose readers ask it rather than walk again.
//
// A number that holds an integer computes in f64 wherever its local was typed
// before its range was known: `base = f * 3` over an element `f` may pass 2^31,
// so `base` is an f64, and every index and comparison it reaches converts.
// This walk gives each value the closed interval it lies in and whether it is
// an integer, so that a later pass can carry it in an integer register
// (optimize/int-narrow.js); a word that is one address folds into a memarg
// (optimize/const-bases.js), a counter bounds its loop's passes (`loopTrips`,
// optimize/wide-accumulator.js), a float a clamp bounds converts without its
// guard (`flowTags`, optimize/peephole.js).
//
// A value is { lo, hi, int, nz, nan }: a number, never a boxed value, within
// [lo, hi] unless it is NaN (`nan`: it may be), an integer when `int`, maybe
// -0 when `nz`. An infinite bound leaves the magnitude open; an integer with
// finite bounds is a finite integer. Null is any value at all: a box, which
// arithmetic can hand on as the NaN it is. An i64 that holds the bits of a
// number (`i64.reinterpret_f64`) is any word with `of`, the number's value:
// a test of its bits for a box fails, and it is no operand of integer
// arithmetic (`mask`: the bits an `i64.and` kept).
//
// The walk follows the statements in evaluation order and keeps the interval
// of every i32, i64 and f64 local at each point. A comparison refines the
// interval in the arm it guards; arms hull at their join. A loop is walked to
// a fixpoint: its head is the hull of its entry and its back edges, bounds
// that still move after two walks widen to infinity (those of the locals the
// loop itself writes: one it leaves alone moves only with the loop that
// writes it, and widens there). For the readers of words (`words`), a word's
// bound widens one past the nearest literal its loop tests a word against,
// else where a test of its stepped value holds a counter, else one past the
// nearest end of an interval a test of that loop bounds a word by, else of any
// test of the function, twice a word at each loop, then to the word's own bounds: a word wraps, and a
// counter `i + 1` from [0, ∞) is any word, which no later walk takes back. Two more walks
// without widening take back what the loop's own tests bound (a counter
// `e >= 0; e--` from E lies in [-1, E]). The function is walked whole each
// time, every loop from the head it had: the walks are as many as the heads
// take to settle, whatever the nesting. Only the last walk records.

import { isPureIR, writesLocal } from '../ir/classify.js'
import { nodeEqual, cloneNode } from '../ast.js'
import { guardDefinitions } from './guard-defs.js'
import { nrBinary, nrPoint, nrValue, int32 } from '../summary/num-range.js'
import { wordOf, constBits } from './address.js'
import { stepOf } from './vectorize/addr-model.js'
import { ATOM, atomNanHex, TOMB_NAN } from '../../layout.js'

const isArr = Array.isArray
// (whether an expression reads a local)
const readsAnyLocal = n => isArr(n) && (n[0] === 'local.get' || n.some((c, i) => i > 0 && readsAnyLocal(c)))
// (whether an expression makes a word of a wider value: a wrap or a truncation)
const WORDING = new Set(['i32.wrap_i64', 'i32.trunc_sat_f64_s', 'i32.trunc_sat_f64_u', 'i32.trunc_f64_s', 'i32.trunc_f64_u'])
const wordOfNumber = n => isArr(n) && (WORDING.has(n[0]) || n.some((c, i) => i > 0 && wordOfNumber(c)))

export const LIMIT = 2 ** 52
// (the widenings of a word at a loop's head that take it to a literal: past them, to the word's bounds)
const STOPS = 2
const NO_STEPS = new Set([0]), NO_RESTS = new Map()
const I32 = Object.freeze({ lo: -(2 ** 31), hi: 2 ** 31 - 1, int: true, nz: false, nan: false })
const BOOL = Object.freeze({ lo: 0, hi: 1, int: true, nz: false, nan: false })
/** Any number: what a float element holds. */
const NUMBER = Object.freeze({ lo: -Infinity, hi: Infinity, int: false, nz: true, nan: true })
const NAN = Object.freeze({ lo: Infinity, hi: -Infinity, int: true, nz: false, nan: true })
const val = (lo, hi, int = true, nz = false, nan = false) => lo <= hi ? { lo, hi, int, nz, nan } : nan ? NAN : null
/** Any integer an i64 holds. */
const INTEGER = Object.freeze({ lo: -Infinity, hi: Infinity, int: true, nz: false, nan: false })
// The table's value of an interval here (summary/num-range.js), and back: an
// integer here of an open end may be an infinity a sum ran to, the table's is
// finite; its `nz` is a value that is never -0, here one that may be; an
// integer register's (`word`) is finite whatever its ends, never -0 nor NaN;
// the table's least magnitude has no place here.
const numOf = (v, word = false) => !v || v.of ? null : word ? nrValue(v.lo, v.hi, true, true, false)
  : nrValue(v.lo, v.hi, v.int && Number.isFinite(v.lo) && Number.isFinite(v.hi), !v.nz, v.nan)
const ofNum = (r, word = false) => r && val(r.lo, r.hi, r.int, !r.nz && !word, r.nan)
const exact = v => val(v, v, Number.isInteger(v), Object.is(v, -0))
const none = v => v.lo > v.hi   // NaN alone
// What a test says of a word in `v`: it holds of every word but 0, a negative one too.
const always = v => !!v && (v.lo > 0 || v.hi < 0), never = v => !!v && v.lo === 0 && v.hi === 0

export const hull = (a, b) => !a || !b ? null : a.of || b.of ? (a.of && b.of && a.mask === b.mask ? bitsOf(hull(a.of, b.of), a.mask) : null)
  : { lo: Math.min(a.lo, b.lo), hi: Math.max(a.hi, b.hi), int: a.int && b.int, nz: a.nz || b.nz, nan: a.nan || b.nan }
const within = (a, b) => !b || (!!a && (b.of ? !!a.of && a.mask === b.mask && within(a.of, b.of) : !a.of &&
  (none(a) || (a.lo >= b.lo && a.hi <= b.hi)) && (a.int || !b.int) && (!a.nz || b.nz) && (!a.nan || b.nan)))
/** The bits of a number that holds `v`, as the word they are. */
const bitsOf = (v, mask = undefined) => v && { lo: -Infinity, hi: Infinity, int: false, nz: true, nan: true, of: v, mask }
const EXPONENT = 0x7FF0000000000000n
/** Whether `a` is an integer within the magnitude i64 and f64 agree on. */
export const isInt = a => !!a && a.int && !a.nan && a.lo >= -LIMIT && a.hi <= LIMIT
export const fitsI32 = a => isInt(a) && a.lo >= I32.lo && a.hi <= I32.hi
/** Whether the value is a number that is never NaN. */
const real = a => !!a && !a.nan
const unbounded = a => a.lo === -Infinity || a.hi === Infinity
// (a magnitude a sum with any integer cannot round to an infinity: summary/num-range.js `small`)
const modest = a => a.lo > -(2 ** 969) && a.hi < 2 ** 969
/** An i32 word as an unsigned comparison reads it: a negative word lies 2^32
 *  higher, and a word whose sign is not known is any word. */
const UWORD = Object.freeze({ lo: 0, hi: 2 ** 32 - 1, int: true, nz: false, nan: false })
/** The bits a non-negative word up to `hi` may set: [0, 2^k - 1]. */
const setBits = hi => hi <= 0 ? 0 : 2 ** (32 - Math.clz32(hi)) - 1
const unsignedWord = v => !v || v.of || v.nan || !v.int ? UWORD
  : v.lo >= 0 && v.hi <= I32.hi ? v
  : v.lo >= I32.lo && v.hi < 0 ? val(v.lo + 2 ** 32, v.hi + 2 ** 32)
  : UWORD

// The intervals of the locals at one point: a slot a local (`index`, one for
// every point of a function's walks), null where nothing bounds it, the slots
// in runs of 32. A stretch of code that starts from a point (an arm, a branch
// taken, a loop body) shares the runs until either writes: the writer takes
// its copy of the list of runs first (`own`), then of the run it writes
// (`mine`). A join shares the runs its two sides share, so a branch costs
// the runs it wrote, whatever the function's size.
const RUN = 32
const emptyRun = () => { const r = []; for (let k = 0; k < RUN; k++) r.push(null); return r }
const envOf = index => ({ index, runs: [], own: true, mine: [] })
const slot = (env, name) => {
  let i = env.index.get(name)
  if (i === undefined) { i = env.index.size; env.index.set(name, i) }
  return i
}
/** The interval of a local at this point, or null where nothing bounds it. */
export const boundOf = (env, name) => {
  const i = env.index.get(name)
  if (i === undefined) return null
  const run = env.runs[i >> 5]
  return run === undefined ? null : run[i & 31]
}
const bind = (env, name, v) => {
  const i = slot(env, name), c = i >> 5
  if (!env.own) { env.runs = env.runs.slice(); env.mine = env.runs.map(() => false); env.own = true }
  while (env.runs.length <= c) { env.runs.push(emptyRun()); env.mine.push(true) }
  if (!env.mine[c]) { env.runs[c] = env.runs[c].slice(); env.mine[c] = true }
  env.runs[c][i & 31] = v ?? null
}
/** A stretch that starts here. */
const fork = env => { env.own = false; return { index: env.index, runs: env.runs, own: false, mine: null } }
const joinEnv = (a, b) => {
  if (!a) return b
  if (!b) return a
  if (a === b) return a
  const x = a.runs, y = b.runs
  // (what the join shares, neither side writes in place from here on)
  a.own = b.own = false
  if (x === y) return fork(a)
  const runs = [], mine = []
  for (let c = 0, n = Math.min(x.length, y.length); c < n; c++) {
    const p = x[c], q = y[c]
    if (p === q) { runs.push(p); mine.push(false); continue }
    const r = []
    for (let k = 0; k < RUN; k++) { const u = p[k], v = q[k]; r.push(u === v ? u : u && v ? hull(u, v) : null) }
    runs.push(r)
    mine.push(true)
  }
  return { index: a.index, runs, own: true, mine }
}
const envWithin = (a, b) => {
  const x = a.runs, y = b.runs
  for (let c = 0; c < y.length; c++) {
    const p = x[c], q = y[c]
    for (let k = 0; k < RUN; k++) { const v = q[k]; if (v && !within(p === undefined ? null : p[k], v)) return false }
  }
  return true
}
// Where a word's bound below `x` rests: one under the nearest literal of `stops` whose one
// under is at or below `x`, the loop's own first, then the function's; with none, no bound.
// (One past the literal: a counter tested against it before its step, `i >= 256` at the top,
// holds it, and the head that rests a step short moves again.) And above, one over.
const stopBelow = (s, x) => {
  let b = -Infinity
  for (const t of s.own) if (t - 1 <= x && t - 1 > b) b = t - 1
  if (b === -Infinity) for (const t of s.rests.values()) if (t <= x && t > b) b = t
  if (b === -Infinity) for (const t of s.steps) if (t - 1 <= x && t - 1 > b) b = t - 1
  if (b === -Infinity) for (const t of s.all) if (t - 1 <= x && t - 1 > b) b = t - 1
  return b
}
const stopAbove = (s, x) => {
  let b = Infinity
  for (const t of s.own) if (t + 1 >= x && t + 1 < b) b = t + 1
  if (b === Infinity) for (const t of s.rests.values()) if (t >= x && t < b) b = t
  if (b === Infinity) for (const t of s.steps) if (t + 1 >= x && t + 1 < b) b = t + 1
  if (b === Infinity) for (const t of s.all) if (t + 1 >= x && t + 1 < b) b = t + 1
  return b
}
// (`open`: the slots of the locals whose bounds may move without end, the ones on
// a cycle of writes; every other bound is a hull of theirs and settles once they do.
// `stops`: { own, rests, steps, all, words }, where a word's bound comes to rest first,
// STOPS times a word (`counts`, slot to the times it widened at this head); past them,
// the word's own bounds)
const widen = (old, next, open, stops, counts) => {
  const x = old.runs, y = next.runs, runs = [], mine = []
  for (let c = 0; c < x.length; c++) {
    const p = x[c], q = y[c], r = []
    for (let k = 0; k < RUN; k++) {
      const u = p[k], v = u && q !== undefined ? q[k] : null
      if (!v) r.push(null)
      else if (u.of || v.of || !open.has(c * RUN + k)) r.push(hull(u, v))
      else {
        const slot = c * RUN + k, word = stops !== null && stops.words.has(slot)
        let literal = false
        if (word && (v.lo < u.lo || v.hi > u.hi)) { const w = counts.get(slot) ?? 0; counts.set(slot, w + 1); literal = w < STOPS }
        r.push({ lo: v.lo >= u.lo ? u.lo : !word ? -Infinity : Math.max(I32.lo, literal ? stopBelow(stops, v.lo) : -Infinity),
          hi: v.hi <= u.hi ? u.hi : !word ? Infinity : Math.min(I32.hi, literal ? stopAbove(stops, v.hi) : Infinity),
          int: u.int && v.int, nz: u.nz || v.nz, nan: u.nan || v.nan })
      }
    }
    runs.push(r)
    mine.push(true)
  }
  return { index: old.index, runs, own: true, mine }
}

const LEAVES = new Set(['return', 'unreachable', 'throw', 'throw_ref', 'rethrow', 'return_call', 'return_call_indirect', 'return_call_ref'])
// (control the walk does not follow: a handler's ways, a branch on a reference)
const UNNAMED = Object.freeze({ name: null, loop: false, exits: Object.freeze([]), values: Object.freeze([]) })
const OPAQUE = new Set(['try', 'try_table', 'catch', 'catch_all', 'delegate', 'br_on_null', 'br_on_non_null', 'br_on_cast', 'br_on_cast_fail'])
// (the operators of f64 operands that make an f64: of Numbers, a Number or NaN)
const FLOAT_OPS = new Set(['f64.add', 'f64.sub', 'f64.mul', 'f64.div', 'f64.min', 'f64.max', 'f64.copysign', 'f64.neg', 'f64.abs', 'f64.sqrt', 'f64.floor', 'f64.ceil', 'f64.trunc', 'f64.nearest'])
const F64_CMP = { 'f64.eq': 'eq', 'f64.ne': 'ne', 'f64.lt': 'lt', 'f64.le': 'le', 'f64.gt': 'gt', 'f64.ge': 'ge' }
const INT_CMP = {
  'i32.eq': 'eq', 'i32.ne': 'ne', 'i32.lt_s': 'lt', 'i32.le_s': 'le', 'i32.gt_s': 'gt', 'i32.ge_s': 'ge',
  'i64.eq': 'eq', 'i64.ne': 'ne', 'i64.lt_s': 'lt', 'i64.le_s': 'le', 'i64.gt_s': 'gt', 'i64.ge_s': 'ge',
}
const UNSIGNED_CMP = { 'i32.lt_u': 'lt', 'i32.le_u': 'le', 'i32.gt_u': 'gt', 'i32.ge_u': 'ge', 'i64.lt_u': 'lt', 'i64.le_u': 'le', 'i64.gt_u': 'gt', 'i64.ge_u': 'ge' }
const FLIP = { eq: 'eq', ne: 'ne', lt: 'gt', le: 'ge', gt: 'lt', ge: 'le' }
const NOT = { eq: 'ne', ne: 'eq', lt: 'ge', le: 'gt', gt: 'le', ge: 'lt' }

// The boxes ToNumber reads as NaN, undefined and a hole, which convert as NaN does: as an
// `f64.const` writes them, and as their bits (`missingBits`)
const MISSING = new Set([`nan:${atomNanHex(ATOM.UNDEF)}`, `nan:${TOMB_NAN}`].map(s => s.toLowerCase()))
const missingConst = n => typeof n[1] === 'string' && MISSING.has(n[1].replace(/^[-+]/, '').toLowerCase())
const missingBits = n => { const b = constBits(n); return b != null && (b === BigInt(atomNanHex(ATOM.UNDEF)) || b === BigInt(TOMB_NAN)) }
const numConst = n => isArr(n) && (n[0] === 'f64.const' || n[0] === 'i32.const' || n[0] === 'i64.const') ? constValue(n) : null
const constValue = n => {
  const v = n[1]
  // Intervals use Number endpoints. An i64 payload beyond its exact integer
  // range must not round onto a neighbouring value and prove a false equality.
  if (n[0] === 'i64.const') {
    try {
      const c = Number(BigInt.asIntN(64, BigInt(typeof v === 'string' ? v.replace(/_/g, '') : v)))
      return Number.isSafeInteger(c) ? c : null
    } catch { return null }
  }
  if (typeof v === 'number') return v
  if (typeof v === 'bigint') return Number(BigInt.asIntN(64, v))
  if (typeof v !== 'string') return null
  if (n[0] === 'f64.const') return /^[-+]?(?:\d|\.\d)/.test(v) && !/^[-+]?0x/i.test(v) ? Number(v) : v === 'inf' || v === '+inf' ? Infinity : v === '-inf' ? -Infinity : null
  try { return Number(BigInt.asIntN(64, BigInt(v.replace(/_/g, '')))) } catch { return null }
}
// (the bits of an `i64.const`: address.js, which this file imports, reads them too)
export { constBits }
/** Whether the bits are a boxed value's: a NaN with a payload, which no number carries. */
export const boxBits = b => b != null && (b & 0x7FF0000000000000n) === 0x7FF0000000000000n && (b & 0x0007FFFFFFFFFFFFn) !== 0n
const f64bits = new BigUint64Array(1), f64of = new Float64Array(f64bits.buffer)
/** Whether an `f64.const` is the NaN a number can be (not a box, whose payload names a value). */
export const plainNaN = n => {
  if (!isArr(n) || n[0] !== 'f64.const') return false
  if (typeof n[1] === 'string') return n[1] === 'nan' || n[1] === '-nan' || n[1] === '+nan'
  if (!Number.isNaN(n[1])) return false
  f64of[0] = n[1]
  return (f64bits[0] & 0x7FFFFFFFFFFFFFFFn) === 0x7FF8000000000000n
}

// Discarding a decided operand needs both no effect and no trap. Use the
// shared scalar IR authority; an unlisted operation remains evaluated.
export const pure = n => !isArr(n) || isPureIR(n)

/** The product a block is and its bound, where the block leaves first at the product's magnitude past
 *  that bound: a specialized loop's tested product (specialize.js `exactProduct`), within the bound
 *  past its test, and of integers the exact product.
 *    (block (result f64) (br_if $out (f64.gt (f64.abs (f64.mul a b)) (f64.const C))) (f64.mul a b))
 *  (a product tested inside an operand is bare in the test, `bareOf`). Returns [the product, C] or null. */
export const testedProduct = n => {
  if (n.length !== 4 || n[1]?.[0] !== 'result' || n[1][1] !== 'f64') return null
  const [, , by, p] = n, t = by?.[0] === 'br_if' && by.length === 3 ? by[2] : null
  if (t?.[0] !== 'f64.gt' || t[1]?.[0] !== 'f64.abs' || t[2]?.[0] !== 'f64.const' || p?.[0] !== 'f64.mul' || p.length !== 3) return null
  const q = t[1][1], c = constValue(t[2])
  return q?.[0] === 'f64.mul' && c > 0 && c < Infinity && pure(q) && bareOf(q, p) ? [p, c] : null
}
// Whether `q` is `p` with each product `p` tests bare, the block that tests it the product alone.
const bareOf = (q, p) => {
  if (!isArr(q) || !isArr(p)) return Object.is(q, p)
  const t = p[0] === 'block' && testedProduct(p)
  if (t) return bareOf(q, t[0])
  if (q.length !== p.length) return false
  for (let i = 0; i < p.length; i++) if (!bareOf(q[i], p[i])) return false
  return true
}

/** The parts of an `if`: its test, and its arms where it has them. A kernel
 *  written as text keeps its comments among its children. */
export const conditional = n => {
  let test = null, then = null, otherwise = null
  for (let i = 1; i < n.length; i++) {
    const c = n[i]
    if (!isArr(c) || c[0] === 'result' || c[0] === 'param' || c[0] === 'type') continue
    if (c[0] === 'then') then = c
    else if (c[0] === 'else') otherwise = c
    else if (test == null) test = c
    else if (then == null) then = c        // an arm written without its keyword
    else otherwise = c
  }
  return { test, then, otherwise }
}

// A rounding of a number equals it exactly where it is an integer (or infinite).
const ROUNDS = new Set(['f64.trunc', 'f64.floor', 'f64.ceil', 'f64.nearest'])
/** How `y` reads the local `x` back: 'self' (the local itself: equal where
 *  it is a number), 'whole' (its truncation: equal where it is an integer),
 *  'i32', 'u32', 'i64' (its truncation through that integer: equal where it
 *  is one the integer holds), or null. A tee on the way keeps the value.
 *  `chosen`: where a test of `x` against `y` holds, a word chosen apart from a
 *  constant (`select(w, 0, c)`, ToInt32's NaN arm) is `w` or that constant,
 *  an i32 either way; a test that only may hold reads it as no way back. */
export const readBack = (y, x, chosen = false) => {
  const ops = []
  while (isArr(y) && y[0] !== 'local.get') {
    if (y[0] === 'local.tee' && y.length === 3) { y = y[2]; continue }
    if (chosen && y[0] === 'select' && y.length === 4 && ops.length === 1 && ops[0] === 'f64.convert_i32_s' && isArr(y[2]) && y[2][0] === 'i32.const') { y = y[1]; continue }
    if (y.length !== 2 || ops.length === 3) return null
    ops.push(y[0])
    y = y[1]
  }
  if (!isArr(y) || y[1] !== x) return null
  const [out, inner, third] = ops
  if (third) return out === 'f64.convert_i32_s' && inner === 'i32.wrap_i64' && third === 'i64.trunc_sat_f64_s' ? 'i32' : null
  return out == null ? 'self' : inner == null ? (ROUNDS.has(out) ? 'whole' : null)
    : out === 'f64.convert_i32_s' && inner === 'i32.trunc_sat_f64_s' ? 'i32'
    : out === 'f64.convert_i32_u' && inner === 'i32.trunc_sat_f64_u' ? 'u32'
    : out === 'f64.convert_i64_s' && inner === 'i64.trunc_sat_f64_s' ? 'i64' : null
}
// A conversion of a word and the same conversion of its saved value agree.
// Only the left operand may write: the right reads the exact tee result, or
// an unchanged local. Do not equate a saved read with a later assignment.
const readsSaved = (x, y) => {
  while (isArr(x) && isArr(y) && x[0] === y[0] && x.length === 2 && y.length === 2 &&
    (x[0] === 'f64.convert_i32_s' || x[0] === 'f64.convert_i32_u' || x[0] === 'f64.convert_i64_s')) {
    x = x[1]; y = y[1]
  }
  if (!isArr(y) || y[0] !== 'local.get') return false
  while (isArr(x) && x[0] === 'local.tee') {
    if (x[1] === y[1]) return true
    x = x[2]
  }
  return isArr(x) && x[0] === 'local.get' && x[1] === y[1]
}
// The ToInt32 read of a saved signed word. Its exact-conversion guard
// excludes +Infinity, which the proved word cannot be. The select must be
// inert, so neither its other arm nor its test can change the local first.
const wordRead = (n, name, converted) => {
  if (n?.[0] === 'select' && n.length === 4) {
    const c = n[3]
    if (converted || c?.[0] !== 'f64.ne' || c[1]?.[0] !== 'local.get' || c[1][1] !== name || numConst(c[2]) !== Infinity || !pure(n)) return false
    n = n[1]
  }
  if (!converted) {
    if (n?.[0] === 'i32.wrap_i64' && n[1]?.[0] === 'i64.trunc_sat_f64_s') n = n[1][1]
    else if (n?.[0] === 'i32.trunc_sat_f64_s') n = n[1]
    else return false
  }
  return n?.[0] === 'local.get' && n[1] === name
}
// Subtracting selected bits clears them without borrowing: x-(x&mask) is
// x&~mask for signed words. A tee may retain the mask for subsequent uses.
const clearsBits = (x, y, stack) => {
  const converted = x?.[0] === 'f64.convert_i32_s'
  if (converted) x = x[1]
  if (x?.[0] !== 'local.get' || y?.[0] !== 'f64.convert_i32_s') return false
  let mask = y[1]
  while (mask?.[0] === 'local.tee') mask = mask[2]
  if (mask?.[0] === 'local.get') {
    // A separately saved mask must be the immediately preceding statement.
    // The current plain assignment has no earlier operand that could change
    // x, and the producer itself must leave x untouched. Branches, loops and
    // intervening statements deliberately supply no alias proof.
    const statement = stack[stack.length - 2], parent = stack[stack.length - 3]
    if (statement?.[0] !== 'local.set' || statement[2] !== stack[stack.length - 1] ||
        parent?.[0] !== 'loop' && parent?.[0] !== 'block') return false
    const at = parent.indexOf(statement)
    if (at < 1 || parent.lastIndexOf(statement) !== at) return false
    const previous = parent[at - 1]
    if (previous?.[0] !== 'local.set' || previous[1] !== mask[1] || previous[1] === x[1] || previous[2]?.[0] !== 'i32.and' || writesLocal(previous[2], x[1])) return false
    mask = previous[2]
  }
  if (mask?.[0] !== 'i32.and') return false
  return wordRead(mask[1], x[1], converted) || pure(mask[1]) && wordRead(mask[2], x[1], converted)
}
// The values each way of reading back holds exactly.
const BACK = { whole: [-Infinity, Infinity], i32: [-(2 ** 31), 2 ** 31 - 1], u32: [0, 2 ** 32 - 1], i64: [-(2 ** 63), 2 ** 63] }
// A local the collection forwards into itself (`x = fwd(x)`, a loop's compaction arm):
// a number it holds stays as it is, so the write moves no bound and closes no cycle.
const forwarded = (v, x) => isArr(v) && v[0] === 'call' && v[1] === '$__gc_fwd' && v.length === 3 &&
  ((v[2]?.[0] === 'local.get' && v[2][1] === x) || (v[2]?.[0] === 'i64.reinterpret_f64' && v[2][1]?.[0] === 'local.get' && v[2][1][1] === x))
const selfForward = m => m.length === 3 && (forwarded(m[2], m[1]) || (m[2]?.[0] === 'f64.reinterpret_i64' && forwarded(m[2][1], m[1])))

export const KIND = /^\$__is_(str_key|nullish|null|object)$/
// The runtime's question whether a value names memory a call may have made
// (module/core.js `__esc_new`): a Number names none.
export const MADE = '$__esc_new'

/** The remainder the emitter lowers `x % K` to for a constant K:
 *  `copysign(x - trunc(x / K) * K, x)` with `x` written out three times, or
 *  teed once and read twice. Returns { x, k, again } or null. */
export const remainderOf = n => {
  if (!isArr(n) || n[0] !== 'f64.copysign' || n.length !== 3) return null
  const sub = n[1], mul = sub?.[2], tr = mul?.[1], div = tr?.[1]
  if (sub?.[0] !== 'f64.sub' || mul?.[0] !== 'f64.mul' || tr?.[0] !== 'f64.trunc' || div?.[0] !== 'f64.div') return null
  const k = numConst(div[2])
  if (k == null || !Number.isInteger(k) || k === 0 || Math.abs(k) > 2 ** 31 || numConst(mul[2]) !== k) return null
  const x = sub[1], again = [div[1], n[2]]
  if (!isArr(x)) return null
  const read = x[0] === 'local.tee' ? ['local.get', x[1]] : x
  if (x[0] !== 'local.tee' && !pure(x)) return null
  return again.every(a => nodeEqual(a, read)) ? { x, k, again } : null
}
/** `trunc(x / K)` for a constant K, the quotient of `(x / K) | 0`. */
export const quotientOf = n => {
  if (!isArr(n) || n[0] !== 'f64.trunc' || n[1]?.[0] !== 'f64.div') return null
  const k = numConst(n[1][2])
  return k != null && Number.isInteger(k) && k !== 0 && k !== -1 && Math.abs(k) <= 2 ** 31 ? { x: n[1][1], k } : null
}

/**
 * Walk `fn` and return what its values hold:
 *   av      node → interval, for every value node reached
 *   types   local → wasm type
 *   writes  local → its `local.set`/`local.tee` nodes
 *   loops   write node → the loops around it
 *   reads   local → [read node, ancestors] (a tee is a read of its own value)
 *   entry   node of `regions` → the intervals of the locals where it starts
 * or null when the control flow has a shape the walk does not follow (a
 * `try`). `assume` maps a node to the intervals of the locals a test in front
 * of it established (a specialized loop's entry). `numeric`: every f64 the
 * function holds is a Number, a box none (what a reader of a value the emitter
 * converts or compares as a Number may assume): an f64 nothing bounds is any
 * Number or NaN, and the bits of none are known. `words`: a word's bound
 * widens to the literals first (the readers of words: a counter that wraps from
 * [0, ∞) is any word); without it, to no bound. `census`: `writes`, `loops` and
 * `reads` are taken (int-narrow reads them; a reader of `av` alone leaves them empty:
 * the compiler built by itself frees nothing within a compile, and a read's
 * ancestors are a list a read). `once`: one walk, a loop's head knowing nothing of
 * what the loop writes, and nothing of the arrays the function makes (a load the walk
 * meets before a store of a later round would not see it): no fixpoint, the facts a
 * reader that runs where the integer narrowing does not can afford.
 *
 * Hosted, the solve runs through the kernel's phase checkpoint (`checkpointWalks`): what its
 * walks made that its result does not hold goes when it returns.
 */
export function intRanges(fn, bodyStart, assume = null, regions = null, numeric = false, words = false, census = true, once = false) {
  const solve = () => walkRanges(fn, bodyStart, assume, regions, numeric, words, census, once)
  return checkpoint ? checkpoint(solve) : solve()
}
// The compiler built by itself frees nothing within a compile but what a phase checkpoint
// releases (scripts/self.js checkpointPhase), which the kernel installs here: a solve's walks
// allocate many times what it returns, and rfft's compile at the speed tier, its loops
// specialized, ran out of its 4 GiB address space holding them, where it takes 783 MiB
// without. Natively none: each session starts without one (session.js beginSession), and
// the kernel installs it after.
let checkpoint = null
export const checkpointWalks = (phase) => { checkpoint = phase }
function walkRanges(fn, bodyStart, assume, regions, numeric, words, census, once) {
  const types = new Map(), params = new Set()
  const tested = new Map()   // a product a block tests → the bound past which it leaves (`testedProduct`)
  for (let i = 2; i < bodyStart; i++) {
    const d = fn[i]
    if (isArr(d) && (d[0] === 'param' || d[0] === 'local') && typeof d[1] === 'string') {
      types.set(d[1], d[2])
      if (d[0] === 'param') params.add(d[1])
    }
  }
  const tracked = name => { const t = types.get(name); return t === 'f64' || t === 'i32' || t === 'i64' }
  // The locals on a cycle of writes (a counter, a running sum, a pair that feed each
  // other): the ones a loop can move without end, which widen; the rest follow them.
  const feeds = new Map()
  const readsOf = (n, out) => { if (!isArr(n)) return out; if ((n[0] === 'local.get' || n[0] === 'local.tee') && typeof n[1] === 'string') out.add(n[1]); for (let i = 1; i < n.length; i++) readsOf(n[i], out); return out }
  const noteWrites = n => { if (!isArr(n)) return; if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string' && !selfForward(n)) { const out = feeds.get(n[1]) ?? feeds.set(n[1], new Set()).get(n[1]); for (let i = 2; i < n.length; i++) readsOf(n[i], out) } for (let i = 1; i < n.length; i++) noteWrites(n[i]) }
  for (let i = bodyStart; i < fn.length; i++) noteWrites(fn[i])
  const cyclic = new Set()
  // The typed arrays this function makes (`__alloc_hdr_n`, zeroed) and reads and
  // writes through locals alone (`elements`): a load of one is bounded by what
  // the function stores into it. A local is one of them where its every write is
  // an allocation, boxed or not; an alias where its every write copies, boxes or
  // unboxes one; the array escapes where a local of it is read anywhere but an
  // address, a header, a fill, a copy, a box, an unbox or a compare of its box,
  // and where a box or an unbox of it goes anywhere but into another, an alias or
  // a compare (a call's argument, a stored value: `fill(-1)`, a closure's capture).
  const wexprs = new Map()
  const noteExprs = n => { if (!isArr(n)) return; if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string' && n.length === 3) (wexprs.get(n[1]) ?? wexprs.set(n[1], []).get(n[1])).push(n[2]); for (let i = 1; i < n.length; i++) noteExprs(n[i]) }
  for (let i = bodyStart; i < fn.length; i++) noteExprs(fn[i])
  const isAlloc = e => isArr(e) && e[0] === 'call' && typeof e[1] === 'string' && /^\$__alloc_hdr_n(_|$)/.test(e[1])
  const boxed = e => isArr(e) && e[0] === 'f64.reinterpret_i64' && e[1]?.[0] === 'i64.or' && e[1].length === 3 && (e[1][1]?.[0] === 'i64.const' || e[1][1]?.[0] === 'global.get') && e[1][2]?.[0] === 'i64.extend_i32_u' ? e[1][2][1] : null
  const mkptr = e => isArr(e) && e[0] === 'call' && typeof e[1] === 'string' && /^\$__mkptr(_|$)/.test(e[1]) && e.length > 2 ? e[e.length - 1] : null
  const unboxed = e => isArr(e) && e[0] === 'i32.wrap_i64' && e.length === 2 ? (e[1]?.[0] === 'i64.and' && e[1][2]?.[0] === 'i64.const' && e[1][1]?.[0] === 'i64.reinterpret_f64' ? e[1][1][1] : e[1]?.[0] === 'i64.reinterpret_f64' ? e[1][1] : null) : null
  const fresh = e => isAlloc(e) || (boxed(e) ? fresh(boxed(e)) : mkptr(e) ? fresh(mkptr(e)) : false)
  const nameRead = e => isArr(e) && (e[0] === 'local.get' || e[0] === 'local.tee') && typeof e[1] === 'string' ? e[1] : null
  // the local an alias form reads, or null
  const aliasOf = e => nameRead(e) ?? (boxed(e) ? nameRead(boxed(e)) : mkptr(e) ? nameRead(mkptr(e)) : unboxed(e) ? nameRead(unboxed(e)) : null)
  const rootOf = new Map()
  for (const [x, es] of wexprs) if (es.every(fresh)) rootOf.set(x, x)
  for (let changed = true; changed;) {
    changed = false
    for (const [x, es] of wexprs) {
      if (rootOf.has(x)) continue
      const roots = new Set(es.map(e => { const y = aliasOf(e); return y == null ? null : rootOf.get(y) ?? null }))
      if (roots.size === 1 && !roots.has(null)) { rootOf.set(x, [...roots][0]); changed = true }
    }
  }
  const escaped = new Set()
  // the base local an address reads, through the adds of an index
  const baseOf = e => { if (!isArr(e)) return null; if (nameRead(e) != null) return rootOf.has(nameRead(e)) ? nameRead(e) : null; if (e[0] === 'i32.add' && e.length === 3) return baseOf(e[1]) ?? baseOf(e[2]); return null }
  const LOAD = /^(i32|i64|f32|f64)\.(load|store)/
  // the operand a box or an unbox of a pointer re-encodes (its tag, its bits, its word), or null
  const isTag = e => isArr(e) && (e[0] === 'i64.const' || e[0] === 'global.get')
  const encodes = e => {
    if (!isArr(e)) return null
    if ((e[0] === 'i64.extend_i32_u' || e[0] === 'f64.reinterpret_i64' || e[0] === 'i64.reinterpret_f64' || e[0] === 'i32.wrap_i64') && e.length === 2) return e[1]
    if (e[0] === 'i64.or' && e.length === 3) return isTag(e[1]) ? e[2] : isTag(e[2]) ? e[1] : null
    if (e[0] === 'i64.and' && e.length === 3 && e[2]?.[0] === 'i64.const') return e[1]
    return mkptr(e)
  }
  // the array a box or an unbox carries
  const carried = e => { const x = nameRead(e); if (x != null) return rootOf.get(x) ?? null; const c = encodes(e); return c == null ? null : carried(c) }
  const escapes = (n, parent, at) => {
    if (!isArr(n)) return
    const x = nameRead(n)
    if (x == null && encodes(n) != null) {
      const r = carried(n), p = parent?.[0]
      if (r != null && !(encodes(parent) === n || ((p === 'local.set' || p === 'local.tee') && rootOf.has(parent[1])) || /^(i32|i64|f64)\.(eq|ne)$/.test(p))) escaped.add(r)
    }
    if (x != null && rootOf.has(x)) {
      const p = parent?.[0]
      const ok = (LOAD.test(p) && at === 1 && baseOf(n) != null) ||
        (p === 'i32.add' && at !== 0) || (p === 'i32.sub' && at === 1 && parent[2]?.[0] === 'i32.const') ||
        (p === 'memory.fill' && at === 1) || ((p === 'local.set' || p === 'local.tee') && rootOf.has(parent[1])) ||
        p === 'i64.extend_i32_u' || p === 'i64.reinterpret_f64' || (mkptr(parent) != null && at === parent.length - 1) ||
        /^(i64|f64)\.(eq|ne)$/.test(p)
      if (!ok) escaped.add(rootOf.get(x))
      if (n[0] === 'local.get') return
    }
    // (an add or a header offset is an address where its own use is one; the chain ends at a load or a store)
    if (n[0] === 'i32.add' || n[0] === 'i32.sub') { const b = baseOf(n); if (b != null && !(LOAD.test(parent?.[0]) && at === 1) && !(parent?.[0] === 'i32.add' || parent?.[0] === 'i32.sub' || parent?.[0] === 'memory.fill')) escaped.add(rootOf.get(b)) }
    if (n[0] === 'memory.copy' || n[0] === 'memory.init') { const b = baseOf(n[1]); if (b != null) escaped.add(rootOf.get(b)) }
    for (let i = 1; i < n.length; i++) escapes(n[i], n, i)
  }
  for (let i = bodyStart; i < fn.length; i++) escapes(fn[i], null, 0)
  const elements = new Map()   // root → { hull, ones, unknown }: what the function stored, whether it filled with ones
  if (!once) for (const r of new Set(rootOf.values())) if (!escaped.has(r)) elements.set(r, { hull: exact(0), ones: false, unknown: false, moves: 0 })
  let elementsMoved = false
  const rootAt = e => { const b = baseOf(e); return b == null ? null : elements.get(rootOf.get(b)) ?? null }
  const stored = (el, v, fits) => {
    if (el.unknown) return
    const next = v && !v.of && v.int && !v.nan && fits(v) ? hull(el.hull, v) : null
    if (!next) { el.unknown = true; elementsMoved = true }
    // (a hull that keeps growing, a chain of arrays feeding one another, is any word after a few rounds)
    else if (!within(next, el.hull)) { el.hull = ++el.moves > 3 ? val(I32.lo, I32.hi) : next; elementsMoved = true }
  }
  const FITS = { 'i32.store': v => v.lo >= I32.lo && v.hi <= I32.hi, 'i64.store32': v => v.lo >= I32.lo && v.hi <= I32.hi, 'i32.store16': v => v.lo >= -32768 && v.hi <= 65535, 'i32.store8': v => v.lo >= -128 && v.hi <= 255 }
  const loaded = (el, op) => {
    if (!el || el.unknown) return null
    const range = op === 'i32.load8_u' ? [0, 255] : op === 'i32.load8_s' ? [-128, 127] : op === 'i32.load16_u' ? [0, 65535] : op === 'i32.load16_s' ? [-32768, 32767] : [I32.lo, I32.hi]
    let h = el.hull
    if (el.ones) h = hull(h, exact(range[0] === 0 ? range[1] : -1))
    // (a store of a wider element than the load reads gives the bytes the load's kind reads: any)
    return h.lo >= range[0] && h.hi <= range[1] ? h : null
  }
  // A local is on a cycle where it feeds itself or shares a strong component of
  // the feeds with another: the components, taken once (Tarjan, iteratively).
  {
    const index = new Map(), low = new Map(), onStack = new Set(), comp = []
    let next = 0
    for (const start of feeds.keys()) {
      if (index.has(start)) continue
      const frames = [[start, [...feeds.get(start)], 0]]
      index.set(start, next); low.set(start, next++); comp.push(start); onStack.add(start)
      while (frames.length) {
        const fr = frames[frames.length - 1], x = fr[0]
        if (fr[2] < fr[1].length) {
          const y = fr[1][fr[2]++]
          if (y === x) cyclic.add(x)
          if (!index.has(y)) {
            index.set(y, next); low.set(y, next++); comp.push(y); onStack.add(y)
            frames.push([y, [...(feeds.get(y) ?? [])], 0])
          } else if (onStack.has(y) && index.get(y) < low.get(x)) low.set(x, index.get(y))
          continue
        }
        frames.pop()
        if (frames.length) { const up = frames[frames.length - 1][0]; if (low.get(x) < low.get(up)) low.set(up, low.get(x)) }
        if (low.get(x) !== index.get(x)) continue
        const members = []
        let m
        do { m = comp.pop(); onStack.delete(m); members.push(m) } while (m !== x)
        if (members.length > 1) for (const v of members) cyclic.add(v)
      }
    }
  }
  const av = new Map(), writes = new Map(), reads = new Map(), loops = new Map(), entry = new Map()
  const labels = [], stack = []
  const heads = new Map(), backs = new Map(), widened = new Map()
  let abort = false, provisional = 0, phase = 'up', round = 0, moved = false
  const note = (n, v) => {
    if (provisional) return v
    av.set(n, av.has(n) ? hull(av.get(n), v) : v)
    return v
  }
  // (a label by its depth counts every construct around, a conditional's among them)
  const frameOf = name => {
    if (typeof name === 'number' || /^\d+$/.test(name)) { const f = labels[labels.length - 1 - Number(name)]; if (f && f !== UNNAMED) return f }
    else for (let i = labels.length - 1; i >= 0; i--) if (labels[i].name === name) return labels[i]
    abort = true
    return null
  }
  /** The label that leads from the copy of a loop (`$loop.f1`) to the loop as written (`$__sp.f1s`, specialize.js), or null. */
  const writtenOf = name => {
    for (let i = labels.length - 1; i >= 0; i--) {
      const l = labels[i].name
      if (typeof l === 'string' && l.startsWith('$__sp') && l.endsWith('s') && name.endsWith(l.slice(5, -1))) return l
    }
    return null
  }
  // The interval of an integer word read as the number it converts to.
  const word = v => v && v.int && !v.nan ? v : null

  // The interval each operand had when its operator ran (the recorded `av` is
  // the hull of every visit; a refinement uses this visit's).
  const seenAt = new Map()
  // (a conditional's parts, read once a solve rather than once a walk)
  const parts = new Map()
  const partsOf = n => { let p = parts.get(n); if (!p) parts.set(n, p = conditional(n)); return p }
  // A comparison describes the value read by each operand. A later operand
  // can overwrite that local before either arm starts. Walk each guard once
  // backwards to exclude those stale reads from its refinements.
  const staleGuards = new Map()
  const staleReads = c => {
    if (staleGuards.has(c)) return staleGuards.get(c)
    const stale = new Set(), written = new Set()
    const scan = n => {
      if (!isArr(n)) return
      if ((n[0] === 'local.get' || n[0] === 'local.tee') && written.has(n[1])) stale.add(n)
      if (n[0] === 'local.set' || n[0] === 'local.tee') written.add(n[1])
      for (let i = n.length - 1; i > 0; i--) scan(n[i])
    }
    scan(c)
    staleGuards.set(c, stale)
    return stale
  }
  // What a test establishes: the intervals of the locals it compares, in the
  // environment where it holds (`truth`) or fails.
  const readName = x => isArr(x) && (x[0] === 'local.get' || x[0] === 'local.tee') && typeof x[1] === 'string' && tracked(x[1]) ? x[1] : null
  const absRead = (x, stale) => isArr(x) && x[0] === 'f64.abs' && x.length === 2 && !stale.has(x[1]) ? readName(x[1]) : null
  let definitions
  const publish = (env, name, value, proof = null) => {
    if (proof && --proof.left < 0) return
    bind(env, name, value)
    if (!proof || proof.active.has(name)) return
    proof.active.add(name)
    const take = other => {
      if (other === name || proof.active.has(other)) return
      const old = boundOf(env, other)
      if (old?.of) return
      const lo = Math.max(old ? old.lo : -Infinity, value.lo), hi = Math.min(old ? old.hi : Infinity, value.hi)
      if (lo <= hi) publish(env, other, { lo, hi, int: value.int || !!old?.int,
        nz: types.get(other) === 'f64' && (old ? old.nz : true) && lo <= 0 && hi >= 0, nan: value.nan && (!old || old.nan) }, proof)
    }
    for (const [a, b] of proof.links) { if (a === name) take(b); else if (b === name) take(a) }
    const d = definitions.get(name, proof.path)
    const follow = (n, path) => {
      if (!isArr(n)) return
      if (n[0] === 'local.get') {
        if (definitions.current(n[1], path, proof.path, proof.guard)) take(n[1])
      } else if (n[0] === 'local.tee') {
        if (definitions.holds(n, proof.path, path)) take(n[1])
        follow(n[2], [...path, n[2]])
      } else if (n[0] === 'select') {
        const c = n[3], v = c?.[0] === 'local.get' ? boundOf(env, c[1]) : null
        const at = c?.[0] === 'local.get' && definitions.current(c[1], [...path, c], proof.path, proof.guard)
          ? v?.lo > 0 || v?.hi < 0 ? 1 : v?.lo === 0 && v?.hi === 0 ? 2 : 0 : 0
        if (at) follow(n[at], [...path, n[at]])
      }
    }
    if (d) follow(d.value, d.path)
    proof.active.delete(name)
  }
  // The ends of the intervals the function's tests compare a word with, each and one on
  // either side: where a widened word's bound rests that its own loop names no literal for.
  // (the loop a test stands in: the ends of the interval it bounds a word by are where that
  // loop's counters rest; of a test of two words, the bound of the first one it names: the
  // second, where both are locals, is the bound, and its own interval a counter's)
  // A counter stepped by a literal under a test of the stepped value (`i + c < n`, `<=`, and
  // counting down `i - c > n`, `>=`, the step stored by a tee or after): what the test holds
  // the stepped value to is where the counter's head rests, n's top less one for `<`. The
  // head is inductive there where the step from it does not wrap, which the walks check:
  // `i + 1 < np` with np any word holds i in [0, 2^31 - 2], from which `i + 1` does not
  // wrap. (Only the stepped local's: the bound's own refinements, `n > i + 1`, are a
  // counter's interval, and would step a widening one value at a time.)
  const inLoops = [], loopSteps = new Map(), loopRests = new Map(), allSteps = new Set([0])
  const steppedOf = e => {
    let x = null, v = e
    if (isArr(e) && e[0] === 'local.tee' && e.length === 3) { x = e[1]; v = e[2] }
    if (!isArr(v) || v.length !== 3 || (v[0] !== 'i32.add' && v[0] !== 'i32.sub')) return null
    let r = v[1], k = v[2]
    if (v[0] === 'i32.add' && isArr(k) && k[0] === 'local.get') { r = v[2]; k = v[1] }
    const c = isArr(k) && k[0] === 'i32.const' ? constValue(k) : null
    if (!isArr(r) || r[0] !== 'local.get' || c == null || (x != null && r[1] !== x) || types.get(r[1]) !== 'i32') return null
    const step = v[0] === 'i32.sub' ? -int32(c) : int32(c)
    return step === 0 ? null : { name: r[1], step }
  }
  const stepRest = (e, rel, o) => {
    const L = inLoops[inLoops.length - 1], s = L && o && !o.of ? steppedOf(e) : null
    if (!s) return
    const t = s.step > 0 ? (rel === 'lt' ? o.hi - 1 : rel === 'le' ? o.hi : NaN) : (rel === 'gt' ? o.lo + 1 : rel === 'ge' ? o.lo : NaN)
    if (!Number.isFinite(t)) return
    // (each test's latest: a bound that moves with an outer loop rests where it stands now)
    let tests = loopRests.get(L)
    if (!tests) loopRests.set(L, tests = new Map())
    tests.set(e, t)
  }
  const stops = o => {
    if (!o || o.of) return
    if (Number.isFinite(o.lo)) allSteps.add(o.lo)
    if (Number.isFinite(o.hi)) allSteps.add(o.hi)
    const L = inLoops[inLoops.length - 1]
    if (!L) return
    let set = loopSteps.get(L)
    if (!set) loopSteps.set(L, set = new Set([0]))
    if (Number.isFinite(o.lo)) set.add(o.lo)
    if (Number.isFinite(o.hi)) set.add(o.hi)
  }
  // (`nan`: the test may have failed on a NaN, which the value keeps where it may be one)
  const bound = (env, name, rel, o, floats, proof = null, nan = false) => {
    const x = boundOf(env, name) ?? (types.get(name) === 'i32' ? I32 : null)
    if (x?.of || o.of || (nan && !x)) return
    // An integer's strict bound steps to the next integer.
    const whole = x ? x.int : !floats
    let lo = x && !none(x) ? x.lo : -Infinity, hi = x && !none(x) ? x.hi : Infinity
    const up = v => whole ? Math.floor(v) : v, down = v => whole ? Math.ceil(v) : v
    if (rel === 'lt') hi = Math.min(hi, whole && Number.isInteger(o.hi) ? o.hi - 1 : up(o.hi))
    else if (rel === 'le') hi = Math.min(hi, up(o.hi))
    else if (rel === 'gt') lo = Math.max(lo, whole && Number.isInteger(o.lo) ? o.lo + 1 : down(o.lo))
    else if (rel === 'ge') lo = Math.max(lo, down(o.lo))
    else if (rel === 'eq') { lo = Math.max(lo, down(o.lo)); hi = Math.min(hi, up(o.hi)) }
    else if (rel === 'ne') {
      if (!x || !whole || o.lo !== o.hi) return
      if (lo === o.lo) lo++
      if (hi === o.lo) hi--
      if (lo <= hi) publish(env, name, { lo, hi, int: x.int, nz: x.nz && lo <= 0 && hi >= 0, nan: x.nan }, proof)
      return
    }
    if (!(lo <= hi)) return
    // A comparison that holds has numbers on both sides: NaN fails it, and a
    // box is a NaN.
    publish(env, name, { lo, hi, int: whole, nz: (x ? x.nz : floats) && lo <= 0 && hi >= 0, nan: nan && x.nan }, proof)
  }
  // The word `i32.trunc_sat_f64_s(x)` of an integer that is never NaN equals x
  // wherever it lies inside the i32 range: a checked read's index test on the
  // word (`word <u n`) bounds the number it was truncated from.
  const truncated = (env, w, hi, stale, root, proof) => {
    if (w?.[0] === 'local.tee') w = w[2]
    else if (w?.[0] === 'local.get' && types.get(w[1]) === 'i32' && !stale.has(w)) {
      definitions ||= guardDefinitions(wexprs)
      w = definitions.saved(w[1], proof?.path ?? stack, root)?.value
    }
    // (a missing index's -1 passes no unsigned bound: the word that passed is the truncation)
    if (w?.[0] === 'select' && w.length === 4 && w[2]?.[0] === 'i32.const' && Number(w[2][1]) === -1) w = w[1]
    if (w?.[0] !== 'i32.trunc_sat_f64_s' || stale.has(w[1])) return
    const x = readName(w[1]), v = x && boundOf(env, x)
    if (!v || v.of || !v.int || v.nan || hi >= I32.hi) return
    const lo = Math.max(v.lo, 0), top = Math.min(v.hi, hi)
    if (!(lo <= top)) return
    // (published along the copies the number was saved from)
    definitions ||= guardDefinitions(wexprs)
    proof ||= { path: stack.slice(), guard: root, links: [], active: new Set(), left: 256 }
    publish(env, x, { lo, hi: top, int: true, nz: v.nz && lo <= 0, nan: false }, proof)
  }
  const refine = (c, truth, env, stale = staleReads(c), root = c, proof = null) => {
    if (!isArr(c)) return
    const op = c[0]
    if (op === 'i32.eqz') return refine(c.find(isArr), !truth, env, stale, root, proof)
    if ((op === 'i32.and' && truth) || (op === 'i32.or' && !truth)) { for (const k of c) if (isArr(k)) refine(k, truth, env, stale, root, proof); return }
    if (op === 'if' && c[1]?.[0] === 'result' && c[1][1] === 'i32') {
      const { test, then, otherwise } = partsOf(c)
      const kept = truth ? then : otherwise, other = truth ? otherwise : then
      const value = other?.length === 2 ? other[1] : null
      const saved = value?.[0] === 'local.get' && value[1] === readName(test)
      const constant = value?.[0] === 'i32.const' ? constValue(value) : null
      if (kept?.length === 2 && (saved || constant != null && Boolean(constant) !== truth)) {
        refine(test, truth, env, stale, root, proof)
        refine(kept[1], truth, env, stale, root, proof)
      }
      return
    }
    if ((op === 'local.get' || op === 'local.tee') && types.get(c[1]) === 'i32') {
      if (!stale.has(c)) {
        definitions ||= guardDefinitions(wexprs)
        const d = op === 'local.get' ? definitions.saved(c[1], proof?.path ?? stack, root) : null
        if (d && (!proof || proof.left-- > 0 && !proof.active.has(c[1]))) {
          proof ||= { path: stack.slice(), guard: root, links: [], active: new Set(), left: 256 }
          proof.active.add(c[1])
          refine(d.value, truth, env, staleReads(d.value), root, proof)
          proof.active.delete(c[1])
        }
        bound(env, c[1], truth ? 'ne' : 'eq', { lo: 0, hi: 0 }, false, proof)
      }
      // (a condition saved as it is tested, `a || b` keeping `a` for its arm: what it tests holds too)
      if (op === 'local.tee') refine(c[2], truth, env, stale, root, proof)
      return
    }
    let p = null, q = null
    for (let i = 1; i < c.length && q === null; i++) if (isArr(c[i])) { if (p === null) p = c[i]; else q = c[i] }
    // The bits of a number against the bits of its way back through an integer:
    // equal where it is that integer, which is never -0 (a box's, a NaN's and
    // -0's bits are no integer's).
    const bits = (op === 'i64.eq' || op === 'i64.ne') && p?.[0] === 'i64.reinterpret_f64' && q?.[0] === 'i64.reinterpret_f64' && !stale.has(p) && !stale.has(q)
    if (bits) { p = p[1]; q = q[1] }
    const same = bits ? 'i64.eq' : 'f64.eq', differ = bits ? 'i64.ne' : 'f64.ne'
    // (a word nothing bounds is any word, which a test still bounds)
    const word32 = op.startsWith('i32.'), a = seenAt.get(p) ?? (word32 ? I32 : null), b = seenAt.get(q) ?? (word32 ? I32 : null)
    let x = stale.has(p) ? null : readName(p)
    const y = stale.has(q) ? null : readName(q)
    const floats = op in F64_CMP
    let back = (op === same || op === differ) && x != null ? readBack(q, x, true) : null
    let converted = q
    if (!back && (op === same || op === differ) && y != null) {
      back = readBack(p, y, true)
      if (back) { x = y; converted = p }
    }
    if (bits && (back === 'self' || back === 'whole')) back = null
    if (back) {
      // (where it fails the value is a box, a NaN, or a number the way back does not hold)
      if (truth !== (op === same)) return
      const v = boundOf(env, x)
      if (v && none(v)) return
      if (back === 'self') { bind(env, x, v ? { lo: v.lo, hi: v.hi, int: v.int, nz: v.nz, nan: false } : { lo: -Infinity, hi: Infinity, int: false, nz: true, nan: false }); return }
      const lo = Math.max(v ? Math.ceil(v.lo) : -Infinity, BACK[back][0]), hi = Math.min(v ? Math.floor(v.hi) : Infinity, BACK[back][1])
      if (lo <= hi) {
        if (proof && back === 'i32') {
          const word = converted?.[1], alias = readName(word)
          if (alias && types.get(alias) === 'i32') proof.links.push([x, alias])
        }
        publish(env, x, { lo, hi, int: true, nz: !bits && (v ? v.nz : true) && lo <= 0 && hi >= 0, nan: false }, proof)
        // (the word the test reads the number back through is the number where it holds: `n ===
        // (n$ = n | 0)`, an integral copy's entry test, holds the word in the number's interval)
        const word = back === 'i32' && !stale.has(converted?.[1]) ? converted?.[1] : null, alias = readName(word)
        if (alias && alias !== x && types.get(alias) === 'i32') {
          const w = boundOf(env, alias), wlo = w && !w.of ? w.lo : -Infinity, whi = w && !w.of ? w.hi : Infinity
          if (Math.max(lo, wlo) <= Math.min(hi, whi)) publish(env, alias, { lo: Math.max(lo, wlo), hi: Math.min(hi, whi), int: true, nz: false, nan: false }, proof)
        }
      }
      return
    }
    if (bits) return
    // `|x| < c` or `|x| <= c` where it holds: x is a number within c of zero
    const ax = absRead(p, stale), ay = absRead(q, stale)
    if ((ax && b && real(b) && truth && (op === 'f64.lt' || op === 'f64.le')) || (ay && a && real(a) && truth && (op === 'f64.gt' || op === 'f64.ge'))) {
      const name = ax ?? ay, c = ax ? b : a, rel = ax ? F64_CMP[op] : FLIP[F64_CMP[op]]
      bound(env, name, rel, c, true, proof)
      bound(env, name, rel === 'lt' ? 'gt' : 'ge', { lo: -c.hi, hi: -c.lo }, true, proof)
      return
    }
    let rel = F64_CMP[op] ?? INT_CMP[op]
    if (word32) { if (x && types.get(x) === 'i32') stops(b); else if (y && types.get(y) === 'i32') stops(a) }
    if (rel == null) {
      rel = UNSIGNED_CMP[op]
      if (rel == null) return
      // (an unsigned test fails where the opposite one holds: no NaN is either side)
      const held = truth
      if (!truth) rel = NOT[rel]
      // `x <u n` with n non-negative holds for 0 ≤ x < n alone.
      if ((rel === 'lt' || rel === 'le') && x && b && b.lo >= 0) { bound(env, x, 'ge', { lo: 0, hi: 0 }, false, proof); bound(env, x, rel, b, false, proof) }
      if ((rel === 'gt' || rel === 'ge') && y && a && a.lo >= 0) { bound(env, y, 'ge', { lo: 0, hi: 0 }, false, proof); bound(env, y, FLIP[rel], a, false, proof) }
      // (two words of known sign, neither negative, compare as signed ones)
      if ((rel === 'gt' || rel === 'ge') && x && a && a.lo >= 0 && b && b.lo >= 0) bound(env, x, rel, b, false, proof)
      if ((rel === 'lt' || rel === 'le') && y && b && b.lo >= 0 && a && a.lo >= 0) bound(env, y, FLIP[rel], a, false, proof)
      if (!held) return
      if ((rel === 'lt' || rel === 'le') && b && b.lo >= 0) truncated(env, p, b.hi - (rel === 'lt' ? 1 : 0), stale, root, proof)
      if ((rel === 'gt' || rel === 'ge') && a && a.lo >= 0) truncated(env, q, a.hi - (rel === 'gt' ? 1 : 0), stale, root, proof)
      return
    }
    // Where an f64 test fails, either operand may be NaN: only numbers that
    // are none turn the failure into the opposite test.
    if (floats && (truth ? rel === 'ne' : rel !== 'ne') && !(real(a) && real(b))) {
      // (but a failed test of a number that may be NaN against one that is not holds the
      // opposite test of it, or it is NaN: `v > K` failed, a clamp's arm that did not
      // clamp, holds v at most K or NaN; a value that may be a box, which fails as NaN
      // does, gains nothing)
      if (truth) return
      rel = NOT[rel]
      if (x && real(b) && !none(b)) bound(env, x, rel, b, floats, proof, true)
      if (y && real(a) && !none(a)) bound(env, y, FLIP[rel], a, floats, proof, true)
      return
    }
    if (!truth) rel = NOT[rel]
    if (word32 && (rel === 'lt' || rel === 'le' || rel === 'gt' || rel === 'ge')) { stepRest(p, rel, b); stepRest(q, FLIP[rel], a) }
    // (a counter's bound: the compared local on a cycle of its writes, the locals a loop steps)
    const bq = x && b && !proof && !floats && cyclic.has(x) ? narrower(b, reachedBy(q, env, b, rel)) : b
    const ap = y && a && !proof && !floats && cyclic.has(y) ? narrower(a, reachedBy(p, env, a, FLIP[rel])) : a
    if (x && bq && !none(bq)) bound(env, x, rel, bq, floats, proof)
    if (y && ap && !none(ap)) bound(env, y, FLIP[rel], ap, floats, proof)
  }

  const answer = t => val(t, t)
  const decide = (rel, a, b) => {
    if (!real(a) || !real(b)) return BOOL
    const one = a.lo === a.hi && b.lo === b.hi && a.lo === b.lo, apart = a.hi < b.lo || a.lo > b.hi
    const t = rel === 'eq' ? (one ? 1 : apart ? 0 : null)
      : rel === 'ne' ? (one ? 0 : apart ? 1 : null)
      : rel === 'lt' ? (a.hi < b.lo ? 1 : a.lo >= b.hi ? 0 : null)
      : rel === 'le' ? (a.hi <= b.lo ? 1 : a.lo > b.hi ? 0 : null)
      : rel === 'gt' ? (a.lo > b.hi ? 1 : a.hi <= b.lo ? 0 : null)
      : (a.lo >= b.hi ? 1 : a.hi < b.lo ? 0 : null)
    return t == null ? BOOL : answer(t)
  }

  // The value a select yields: its first operand where its condition holds,
  // its second where it fails. An operand that reads a local its condition
  // compares (or the condition of a select it is an operand of, `conds`, with
  // the way each went) is that local within the comparison: `r < lo ? lo :
  // r > hi ? hi : r`, a clamp, lies within [lo, hi]. The operands ran before
  // the condition, so the read is the value compared where nothing else in the
  // outermost select writes the local.
  const chosen = (n, conds, outer = n) => {
    const arm = (k, truth) => {
      const e = n[k], v = seenAt.get(e) ?? null, more = [...conds, [n[3], truth]]
      return e?.[0] === 'select' && e.length === 4 ? chosen(e, more, outer) : compared(e, v, more, outer)
    }
    return hull(arm(1, true), arm(2, false))
  }
  const writesBesides = (n, x, e) => {
    if (!isArr(n)) return false
    if (n !== e && (n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === x) return true
    for (let i = 1; i < n.length; i++) if (writesBesides(n[i], x, e)) return true
    return false
  }
  const compared = (e, v, conds, outer) => {
    const x = readName(e)
    if (!x || !v || v.of || none(v) || writesBesides(outer, x, e)) return v
    let lo = v.lo, hi = v.hi, nan = v.nan
    const whole = v.int, up = t => whole ? Math.floor(t) : t, down = t => whole ? Math.ceil(t) : t
    for (const [c, truth] of conds) {
      const op = c?.[0], floats = op in F64_CMP
      let rel = F64_CMP[op] ?? INT_CMP[op]
      if (rel == null) continue
      let p = null, q = null
      for (let i = 1; i < c.length && q === null; i++) if (isArr(c[i])) { if (p === null) p = c[i]; else q = c[i] }
      let o
      if (readName(p) === x) o = seenAt.get(q)
      else if (readName(q) === x) { o = seenAt.get(p); rel = FLIP[rel] }
      else continue
      if (!o || o.of || none(o)) continue
      // (a failed float comparison holds of a NaN too: only numbers turn it into the opposite one)
      if (!truth) { if (floats && !(real(v) && real(o))) continue; rel = NOT[rel] }
      else if (floats) nan = false
      if (rel === 'lt') hi = Math.min(hi, whole && Number.isInteger(o.hi) ? o.hi - 1 : up(o.hi))
      else if (rel === 'le') hi = Math.min(hi, up(o.hi))
      else if (rel === 'gt') lo = Math.max(lo, whole && Number.isInteger(o.lo) ? o.lo + 1 : down(o.lo))
      else if (rel === 'ge') lo = Math.max(lo, down(o.lo))
      else if (rel === 'eq') { lo = Math.max(lo, down(o.lo)); hi = Math.min(hi, up(o.hi)) }
    }
    // (an operand no value of which the comparisons let through keeps its own interval)
    return lo <= hi ? { lo, hi, int: v.int, nz: v.nz && lo <= 0 && hi >= 0, nan } : v
  }

  // (a bare `unreachable` or `return` among the statements ends the way)
  const seq = (list, st) => {
    let last = null
    for (const s of list) { if (!st.env) return null; if (s === 'unreachable' || s === 'return') st.env = null; else last = ev(s, st) }
    return st.env ? last : null
  }
  // (each way out takes a stretch of its own: a `br_table` leaves to several labels from
  // one point, and the code a label's join starts writes the intervals it was handed)
  // (the way out takes the environment it is handed: a `br` leaves its own, a `br_if` the fork
  // its test refines; a `br_table` hands each label a fork of the one it has)
  const exitTo = (name, st, value) => {
    const f = frameOf(name)
    if (!f || !st.env) return
    if (f.loop) f.backs.push(st.env)
    else { f.exits.push(st.env); f.values.push(value) }
  }

  // A comparison's operand, a local the write that reaches it computes from locals no write has
  // changed since (guard-defs.js `saved`: a value the loop-invariant hoist took ahead of a loop,
  // `$__li = (i32.wrap_i64 n)`, or a copy of one), holds what that computation gives over the
  // intervals at the comparison: a guard tested between, on what the computation reads (`n >=
  // -2^31`, a version's test the hoist took out too), bounds it as it bounds `n`. A bound declared
  // before a loop and tested in one inside it is the same bound there (decode-qoa's slice length
  // `n = min(20, samples - s)`, taken out of the channel loop: the sample loop's `57 - 3 * i` ran
  // in i64). Asked where the answer decides something, a counter's bound at its comparison, and
  // in the walk that records alone; taken in a copy of the computation, in an environment of its
  // own, recording nothing.
  const pathTo = (from, target, path) => {
    if (from === target) return path
    if (!isArr(from)) return null
    for (let i = 1; i < from.length; i++) if (isArr(from[i])) { path.push(from[i]); if (pathTo(from[i], target, path)) return path; path.pop() }
    return null
  }
  // (asked where the bound's end the comparison reads is a word's or open: one a write already
  // bounds holds that bound; and of a word some write of which copies one or makes one of a
  // number, the hoisted word of a bound the guard holds in range)
  const WORD_TOP = 2 ** 31 - 1, WORD_BOTTOM = -(2 ** 31)
  const open = (v, rel) => rel === 'lt' || rel === 'le' ? v.hi >= WORD_TOP : rel === 'gt' || rel === 'ge' ? v.lo <= WORD_BOTTOM : false
  const askable = new Map()   // a local → whether some write of it computes or copies (read once a walk's run)
  const asks = (name) => {
    let ok = askable.get(name)
    if (ok === undefined) { const ws = wexprs.get(name); askable.set(name, ok = types.get(name) === 'i32' && !!ws && ws.length <= 4 && ws.some(e => isArr(e) && (e[0] === 'local.get' || wordOfNumber(e)))) }
    return ok
  }
  const reachedBy = (read, env, v, rel) => {
    if (provisional || !open(v, rel) || !isArr(read) || read[0] !== 'local.get' || !tracked(read[1]) || !asks(read[1])) return null
    const top = stack[stack.length - 1], path = pathTo(top, read, [...stack])
    if (!path) return null
    definitions ||= guardDefinitions(wexprs)
    let name = read[1]
    for (let depth = 0; depth < 4; depth++) {
      const ws = wexprs.get(name)
      if (!ws || ws.length > 4) return null
      const d = definitions.saved(name, path, read)
      if (!d || !isArr(d.value)) return null
      // (a copy: the local it copies, unchanged since the copy, is what the comparison reads)
      if (d.value[0] === 'local.get' && typeof d.value[1] === 'string') { name = d.value[1]; continue }
      if (!readsAnyLocal(d.value)) return null
      const was = provisional
      provisional = 1
      try { const w = ev(cloneNode(d.value), { env: fork(env) }); return w && !w.of ? w : null } finally { provisional = was }
    }
    return null
  }
  const narrower = (v, w) => {
    if (!w) return v
    if (!v) return w
    const lo = Math.max(v.lo, w.lo), hi = Math.min(v.hi, w.hi)
    return lo <= hi ? { lo, hi, int: v.int || w.int, nz: v.nz && w.nz, nan: v.nan && w.nan } : v
  }
  const ev = (n, st) => {
    if (abort || !st.env || !isArr(n)) return null
    stack.push(n)
    try { return note(n, n.numHull ? summed(n, visit(n, st)) : visit(n, st)) } finally { stack.pop() }
  }
  // An element read the summary bounds (module/array.js numHullOf): a Number within its
  // hull where it is present, -0 only where the hull may hold it; one that may miss may be
  // the undefined box, any value, or where every f64 is a Number (`numeric`, a box read as
  // the NaN it is), one within the hull or NaN.
  const summed = (n, v) => {
    const h = n.numHull, miss = !!h.raw
    if ((miss && !numeric) || !(h.lo <= h.hi)) return v
    const s = val(h.lo, h.hi, !!h.int, !h.nz && h.lo <= 0 && h.hi >= 0, miss)
    return !v || v.of ? s : val(Math.max(v.lo, s.lo), Math.min(v.hi, s.hi), v.int || s.int, v.nz && s.nz, miss && v.nan) ?? s
  }
  const args = (n, st, from = 1) => { const out = []; for (let i = from; i < n.length; i++) out.push(isArr(n[i]) ? ev(n[i], st) : null); return out }
  const given = (n, st) => {
    if (assume?.has(n)) for (const [k, v] of assume.get(n)) {
      // An integer certificate adds to the bounds of the path that reached it.
      const prior = boundOf(st.env, k)
      let next = v
      if (prior && v && !prior.of && !v.of) {
        const int = prior.int || v.int
        const lo = Math.max(prior.lo, v.lo), hi = Math.min(prior.hi, v.hi)
        next = val(int ? Math.ceil(lo) : lo, int ? Math.floor(hi) : hi,
          int, prior.nz && v.nz, prior.nan && v.nan) ?? v
      }
      bind(st.env, k, next)
    }
  }
  const starts = (n, st) => {
    if (provisional || !regions?.has(n)) return
    const here = fork(st.env)
    entry.set(n, entry.has(n) ? joinEnv(entry.get(n), here) : here)
  }

  const visit = (n, st) => {
    const op = n[0]
    given(n, st)
    starts(n, st)
    if (op === 'local.get') {
      if (typeof n[1] !== 'string') { abort = true; return null }
      if (census && !provisional && tracked(n[1])) (reads.get(n[1]) ?? reads.set(n[1], []).get(n[1])).push([n, stack.slice(0, -1)])
      return boundOf(st.env, n[1])
    }
    if (op === 'local.set' || op === 'local.tee') {
      if (typeof n[1] !== 'string') { abort = true; return null }
      // (the value is the operand; one taken from the stack is any value)
      let v = null
      for (let i = 2; i < n.length; i++) if (isArr(n[i])) v = i === 2 && n.length === 3 ? ev(n[i], st) : (ev(n[i], st), null)
      if (!st.env) return null
      if (tracked(n[1])) {
        bind(st.env, n[1], v ?? (numeric && types.get(n[1]) === 'f64' ? NUMBER : null))
        if (census && !provisional) {
          const ws = writes.get(n[1]) ?? writes.set(n[1], []).get(n[1])
          if (!ws.includes(n)) { ws.push(n); loops.set(n, stack.reduce((d, p) => d + (p[0] === 'loop'), 0)) }
          if (op === 'local.tee') (reads.get(n[1]) ?? reads.set(n[1], []).get(n[1])).push([n, stack.slice(0, -1)])
        }
      }
      return op === 'local.tee' ? v : null
    }
    if (op === 'f64.const' || op === 'i32.const' || op === 'i64.const') {
      if (op === 'f64.const' && (plainNaN(n) || numeric && missingConst(n))) return NAN
      const c = constValue(n)
      if (c == null || Number.isNaN(c)) return null
      return Number.isFinite(c) ? exact(op === 'i32.const' ? c | 0 : c) : val(c, c, false)
    }
    if (op === 'block' || op === 'loop') {
      const t = op === 'block' && testedProduct(n)
      if (t) tested.set(t[0], t[1])
      return region(n, st)
    }
    if (op === 'if') return branch(n, st)
    if (op === 'br') {
      const value = n.find(isArr), v = value ? ev(value, st) : null
      exitTo(n[1], st, v)
      st.env = null
      return null
    }
    if (op === 'br_if') {
      // (its operands: the value it carries, where it has one, and its test, the last)
      let first = null, c = null
      for (let i = 1; i < n.length; i++) if (isArr(n[i])) { if (first === null) first = n[i]; c = n[i] }
      const v = first !== c ? ev(first, st) : null
      const t = ev(c, st)
      if (!st.env) return null
      const here = st.env
      if (!never(t)) { const taken = { env: fork(here) }; refine(c, true, taken.env); exitTo(n[1], taken, v) }
      if (always(t)) { st.env = null; return null }
      st.env = fork(here)
      refine(c, false, st.env)
      return v
    }
    if (op === 'br_table') {
      for (let i = 1; i < n.length; i++) if (isArr(n[i])) ev(n[i], st)
      if (st.env) for (let i = 1; i < n.length; i++) if (typeof n[i] === 'string') exitTo(n[i], { env: fork(st.env) }, null)
      st.env = null
      return null
    }
    if (OPAQUE.has(op)) { abort = true; return null }
    if (LEAVES.has(op)) { args(n, st); st.env = null; return null }
    if (op === 'select' && n.length === 4) {
      const a = ev(n[1], st), b = ev(n[2], st), c = ev(n[3], st)
      seenAt.set(n[1], a); seenAt.set(n[2], b); seenAt.set(n[3], c)
      return c && c.lo === c.hi ? (c.lo ? a : b) : chosen(n, [])
    }
    // The operands are the children that are nodes: a memory argument, or a
    // comment a kernel written as text keeps, is none.
    // (the operands, each as it ran, the first two by name: no list a visit, the compiler
    // built by itself keeping every one a walk made)
    let a = null, b = null, x = null, y = null, kids = 0
    for (let i = 1; i < n.length; i++) {
      const k = n[i]
      if (!isArr(k)) continue
      const v = ev(k, st)
      seenAt.set(k, v)
      if (kids === 0) { a = v; x = k } else if (kids === 1) { b = v; y = k }
      kids++
    }
    if (!st.env) return null
    if (FITS[op] && kids === 2) { const el = rootAt(x); if (el) stored(el, b, FITS[op]) }
    // (a store of another width, a lift's whole vector: any element)
    else if (op.includes('.store') && kids === 2) { const el = rootAt(x); if (el) stored(el, null) }
    else if (op === 'memory.fill' && kids === 3) { const el = rootAt(x); if (el && !el.unknown) { if (b && b.lo === b.hi && (b.lo & 255) === 0) {} else if (b && b.lo === b.hi && (b.lo & 255) === 255) { if (!el.ones) { el.ones = true; elementsMoved = true } } else { el.unknown = true; elementsMoved = true } } }
    const r = kids === n.length - 1 ? remainderOf(n) : null
    if (r) {
      // (the lowering is the remainder where its quotient is exact: an integer within 2^52)
      const v = seenAt.get(r.x) ?? (numeric ? NUMBER : null)
      // (of any other number, one of its sign below the divisor and the dividend in magnitude,
      // NaN where the dividend is infinite)
      if (isInt(v)) return ofNum(nrBinary('%', numOf(v), nrPoint(r.k)))
      if (!v || v.of) return null
      if (none(v)) return NAN
      const m = Math.min(Math.abs(r.k), Math.max(-v.lo, v.hi))
      return val(v.lo >= 0 ? 0 : -m, v.hi <= 0 ? 0 : m, false, v.nz || v.lo < 0, v.nan || unbounded(v))
    }
    return value(n, op, a, b, x, y)
  }

  // Whether `x` and `y`, one a local and the other its way back through an integer (readBack), are known equal, as
  // Numbers or `byBits`: null where they are no such two. `a` and `b` are what the two hold.
  const comesBack = (x, y, a, b, byBits) => {
    const after = readName(x) == null && isArr(y) && y[0] === 'local.get' && readName(y) != null && !writesLocal(x, y[1])
    const back = after ? readBack(x, y[1]) : readName(x) != null ? readBack(y, readName(x)) : null
    if (!back) return null
    const v = after ? b : a
    if (!real(v) || back === 'self') return real(v)
    return v.int && v.lo >= BACK[back][0] && v.hi <= BACK[back][1] && (back === 'whole' || !unbounded(v) && !(byBits && v.nz))
  }
  // A sum or a product of numbers is a number; of reals within bounds, a real.
  const arith = (lo, hi, a, b, nz, infinite = unbounded(a) || unbounded(b)) => Number.isNaN(lo) || Number.isNaN(hi) ? NUMBER
    : { lo, hi, int: a.int && b.int, nz, nan: a.nan || b.nan || (infinite && !(a.int && b.int)) }

  // The interval of an operator over the intervals of its operands.
  const value = (n, op, a, b, x, y) => {
    if (numeric && (op in F64_CMP || FLOAT_OPS.has(op))) { a ??= NUMBER; if (y) b ??= NUMBER }
    switch (op) {
      // (a word holds no more than its width: a bound a loop widened past it is the width's)
      case 'f64.convert_i32_s': case 'i64.extend_i32_s': return word(a) ? val(Math.max(a.lo, I32.lo), Math.min(a.hi, I32.hi)) ?? I32 : I32
      case 'f64.convert_i32_u': case 'i64.extend_i32_u': return word(a) && a.lo >= 0 ? val(a.lo, Math.min(a.hi, 2 ** 32 - 1)) ?? a : val(0, 2 ** 32 - 1)
      case 'f64.convert_i64_s': return word(a)
      case 'f64.promote_f32': return NUMBER
      case 'i64.reinterpret_f64': return numeric ? null : bitsOf(a?.of ? null : a)
      case 'f64.reinterpret_i64': return a?.of && a.mask == null ? a.of : numeric && missingBits(x) ? NAN : null
      case 'i64.and': {
        const m = constBits(y) ?? constBits(x), v = constBits(y) != null ? a : b
        return v?.of && m != null && (m & EXPONENT) === EXPONENT ? bitsOf(v.of, v.mask == null ? m : v.mask & m) : null
      }
      // An f64 slot holds any value, boxes included: an element of an array, a
      // field. A Float64Array's element is a number where its read says so
      // (the emitter's mark on a read it proved, a specialized loop's on one
      // it tests).
      case 'f64.load': return n.presentNumRead || n.numberRead || numeric ? NUMBER : null
      case 'i32.wrap_i64': return fitsI32(a) ? a : I32
      case 'i64.trunc_sat_f64_s': {
        if (!a) return null
        if (none(a)) return answer(0)
        const lo = Math.min(Math.trunc(a.lo), a.nan ? 0 : Infinity), hi = Math.max(Math.trunc(a.hi), a.nan ? 0 : -Infinity)
        // Saturation can change the magnitude; its i64 endpoints are not
        // exactly representable as Numbers. Keep only exact interior bounds.
        return Number.isSafeInteger(lo) && Number.isSafeInteger(hi) ? val(lo, hi) : null
      }
      case 'i32.trunc_sat_f64_s': return !a ? I32 : none(a) ? answer(0)
        : val(Math.max(I32.lo, Math.min(Math.trunc(a.lo), a.nan ? 0 : Infinity)), Math.min(I32.hi, Math.max(Math.trunc(a.hi), a.nan ? 0 : -Infinity)))
      case 'i32.trunc_sat_f64_u': return real(a) && a.lo >= 0 && a.hi <= I32.hi ? val(Math.trunc(a.lo), Math.trunc(a.hi)) : I32
      case 'f64.add': case 'f64.sub': case 'i64.add': case 'i64.sub': {
        if (!a || !b) return null
        if (none(a) || none(b)) return NAN
        const sub = op.endsWith('sub')
        const lo = sub ? a.lo - b.hi : a.lo + b.lo, hi = sub ? a.hi - b.lo : a.hi + b.hi
        if (op[0] === 'i' && !(lo >= -LIMIT && hi <= LIMIT)) return null
        if (op === 'f64.sub' && fitsI32(a) && !a.nz && clearsBits(x, y, stack))
          return val(Math.max(a.lo >= 0 ? 0 : I32.lo, lo), Math.min(a.lo >= 0 ? a.hi : I32.hi, hi))
        // -0 + -0, and -0 - 0, are the sums that give -0; two infinities of opposite
        // signs the only sum that gives NaN (of one sign, the only difference).
        const opposed = sub ? (a.hi === Infinity && b.hi === Infinity) || (a.lo === -Infinity && b.lo === -Infinity)
          : (a.hi === Infinity && b.lo === -Infinity) || (a.lo === -Infinity && b.hi === Infinity)
        const r = arith(lo, hi, a, b, sub ? a.nz && b.lo <= 0 && b.hi >= 0 : a.nz && b.nz, opposed)
        // Two integers of any magnitude sum past every double: an infinity, which is no integer
        // (a counter doubled a round, `i += i`). One below 2^969 is under half the last double's step.
        return op[0] === 'f' && r.int && !(modest(a) || modest(b)) ? { ...r, int: false } : r
      }
      case 'f64.mul': case 'i64.mul': {
        if (!a || !b) return null
        if (none(a) || none(b)) return NAN
        const p = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi]
        if (p.some(Number.isNaN)) return NUMBER
        let lo = Math.min(...p), hi = Math.max(...p)
        // (a product its block leaves at past a bound, within that bound: `testedProduct`)
        const m = tested.get(n)
        if (m && lo <= m && hi >= -m) { lo = Math.max(lo, -m); hi = Math.min(hi, m) }
        if (op[0] === 'i' && !(lo >= -LIMIT && hi <= LIMIT)) return null
        // A product past every double is an infinity, which is no integer.
        if (!(lo >= -(2 ** 500) && hi <= 2 ** 500)) return { ...NUMBER, nan: a.nan || b.nan || unbounded(a) || unbounded(b) }
        const zero = v => v.lo <= 0 && v.hi >= 0
        return arith(lo, hi, a, b, a.nz || b.nz || (zero(a) && b.lo < 0) || (zero(b) && a.lo < 0))
      }
      case 'f64.div': {
        if (!a || !b) return null
        // A one-sided denominator has no reciprocal discontinuity. A zero
        // endpoint is usable only when it is +0: -0 reverses infinity's sign.
        if (none(a) || none(b) || !(b.lo > 0 || b.hi < 0 || b.lo >= 0 && !b.nz)) return NUMBER
        const p = [a.lo / b.lo, a.lo / b.hi, a.hi / b.lo, a.hi / b.hi]
        if (p.some(Number.isNaN)) return NUMBER
        // Negative quotients may underflow to -0 between the endpoints;
        // 0/0 may likewise be interior when the numerator spans zero.
        return val(Math.min(...p), Math.max(...p), false,
          a.nz || b.nz || a.lo < 0 && b.hi > 0 || a.hi >= 0 && b.lo < 0,
          a.nan || b.nan || a.lo <= 0 && a.hi >= 0 && b.lo === 0)
      }
      case 'f64.neg': return a && (none(a) ? NAN : val(-a.hi, -a.lo, a.int, a.lo <= 0 && a.hi >= 0, a.nan))
      case 'f64.abs': return a && (none(a) ? NAN : val(a.lo > 0 ? a.lo : a.hi < 0 ? -a.hi : 0, Math.max(-a.lo, a.hi), a.int, false, a.nan))
      case 'f64.min': return a && b && (none(a) || none(b) ? NAN : val(Math.min(a.lo, b.lo), Math.min(a.hi, b.hi), a.int && b.int, a.nz || b.nz, a.nan || b.nan))
      case 'f64.max': return a && b && (none(a) || none(b) ? NAN : val(Math.max(a.lo, b.lo), Math.max(a.hi, b.hi), a.int && b.int, a.nz || b.nz, a.nan || b.nan))
      case 'f64.sqrt': return a && (a.hi < 0 || none(a) ? NAN : val(Math.sqrt(Math.max(0, a.lo)), Math.sqrt(a.hi), false, a.nz, a.nan || a.lo < 0))
      // (the magnitude of the first operand under either sign)
      case 'f64.copysign': {
        if (!a || a.of) return null
        if (none(a)) return NAN
        const m = Math.max(-a.lo, a.hi)
        return val(-m, m, a.int, a.nz || (a.lo <= 0 && a.hi >= 0), a.nan)
      }
      case 'f64.floor': return a && (none(a) ? NAN : val(Math.floor(a.lo), Math.floor(a.hi), true, a.int ? a.nz : a.lo <= 0 && a.hi >= 0, a.nan))
      case 'f64.ceil': return a && (none(a) ? NAN : val(Math.ceil(a.lo), Math.ceil(a.hi), true, a.int ? a.nz : a.lo <= 0 && a.hi > -1, a.nan))
      case 'f64.trunc': return a && (none(a) ? NAN : val(Math.trunc(a.lo), Math.trunc(a.hi), true, a.int ? a.nz : a.lo <= 0 && a.hi > -1, a.nan))
      case 'f64.nearest': return a && (none(a) ? NAN : val(Math.floor(a.lo), Math.ceil(a.hi), true, a.int ? a.nz : a.lo <= 0 && a.hi >= -0.5, a.nan))
      case 'i32.add': case 'i32.sub': case 'i32.mul': {
        if (!a || !b) return n.irange ? val(n.irange[0], n.irange[1]) : I32
        const p = op === 'i32.add' ? [a.lo + b.lo, a.hi + b.hi] : op === 'i32.sub' ? [a.lo - b.hi, a.hi - b.lo]
          : [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi]
        const lo = Math.min(...p), hi = Math.max(...p)
        return lo >= I32.lo && hi <= I32.hi ? val(lo, hi) : I32
      }
      case 'i32.and': {
        const ha = a && a.lo >= 0 ? a.hi : Infinity, hb = b && b.lo >= 0 ? b.hi : Infinity
        return Math.min(ha, hb) === Infinity ? I32 : val(0, Math.min(ha, hb))
      }
      case 'i32.shr_u': {
        const k = numConst(y)
        // (by a count that is not known: anything from the value down to zero)
        if (k == null) return a && a.lo >= 0 ? val(0, a.hi) : I32
        if ((k & 31) === 0) return a && a.lo >= 0 ? a : I32
        return a && a.lo >= 0 ? val(Math.floor(a.lo / 2 ** (k & 31)), Math.floor(a.hi / 2 ** (k & 31))) : val(0, 2 ** (32 - (k & 31)) - 1)
      }
      case 'i32.shr_s': {
        const k = numConst(y), v = a ?? I32
        return k == null ? I32 : val(Math.floor(v.lo / 2 ** (k & 31)), Math.floor(v.hi / 2 ** (k & 31)))
      }
      case 'i32.shl': {
        const k = numConst(y)
        if (!a || k == null) return I32
        const lo = a.lo * 2 ** (k & 31), hi = a.hi * 2 ** (k & 31)
        return lo >= I32.lo && hi <= I32.hi ? val(lo, hi) : I32
      }
      case 'i32.rem_s': case 'i64.rem_s': {
        const k = numConst(y)
        if (k == null || k === 0) return op === 'i32.rem_s' ? I32 : null
        return ofNum(nrBinary('%', numOf(a && !a.of ? a : op === 'i32.rem_s' ? I32 : INTEGER, true), nrPoint(k)), true)
      }
      // (an unsigned remainder by a positive constant is below it, whatever the dividend's word;
      // of two words neither negative, the remainder of the values)
      case 'i32.rem_u': {
        const k = numConst(y)
        if (k > 0) return val(0, a && a.lo >= 0 ? Math.min(a.hi, k - 1) : k - 1)
        return a && b && a.lo >= 0 && b.lo > 0 ? ofNum(nrBinary('%', numOf(a, true), numOf(b, true)), true) ?? I32 : I32
      }
      case 'i32.div_u': return a && b && a.lo >= 0 && b.lo > 0 ? val(Math.floor(a.lo / b.hi), Math.floor(a.hi / b.lo)) : I32
      // (of words neither negative, the bits either sets: below the next power of two. Of
      // words either may be negative, an `or` is negative where either is, and then no
      // lower than it; two words within [-2^k, 2^k) agree in every bit from k up, so
      // their `xor` lies there too: `-(n & 1) | 1` is -1 or 1)
      case 'i32.or': case 'i32.xor': {
        if (!a || !b || a.lo < I32.lo || b.lo < I32.lo || a.hi > I32.hi || b.hi > I32.hi) return I32
        if (a.lo >= 0 && b.lo >= 0) return val(op === 'i32.or' ? Math.max(a.lo, b.lo) : 0, setBits(Math.max(a.hi, b.hi)))
        if (op === 'i32.or') return val(Math.min(a.lo, b.lo), a.hi < 0 || b.hi < 0 ? -1 : setBits(Math.max(a.hi, b.hi)))
        const m = setBits(Math.max(-1 - Math.min(a.lo, b.lo), a.hi, b.hi))
        return val(-m - 1, m)
      }
      case 'i64.eqz': case 'f32.eq': case 'f32.ne': case 'f32.lt': case 'f32.le': case 'f32.gt': case 'f32.ge': return BOOL
      case 'i32.div_s': case 'i64.div_s': {
        const k = numConst(y), v = a ?? (op === 'i32.div_s' ? I32 : null)
        if (k == null || k === 0 || k === -1 || !v) return op === 'i32.div_s' ? I32 : null
        const p = [Math.trunc(v.lo / k), Math.trunc(v.hi / k)]
        return val(Math.min(...p), Math.max(...p))
      }
      case 'i32.load': return loaded(rootAt(x), op)
      case 'i32.load8_u': return loaded(rootAt(x), op) ?? val(0, 255)
      case 'i32.load8_s': return loaded(rootAt(x), op) ?? val(-128, 127)
      case 'i32.load16_u': return loaded(rootAt(x), op) ?? val(0, 65535)
      case 'i32.load16_s': return loaded(rootAt(x), op) ?? val(-32768, 32767)
      // (a lane read out of a vector is its lane's width, extended)
      case 'i8x16.extract_lane_u': return val(0, 255)
      case 'i8x16.extract_lane_s': return val(-128, 127)
      case 'i16x8.extract_lane_u': return val(0, 65535)
      case 'i16x8.extract_lane_s': return val(-32768, 32767)
      case 'i32.eqz': return a && (a.lo > 0 || a.hi < 0) ? answer(0) : a && a.lo === 0 && a.hi === 0 ? answer(1) : BOOL
      case 'i32.popcnt': case 'i32.clz': case 'i32.ctz': return val(0, 32)
    }
    if (op in F64_CMP) {
      if ((op === 'f64.eq' || op === 'f64.ne') && real(a) && readsSaved(x, y)) return answer(op === 'f64.eq' ? 1 : 0)
      // A number that is never NaN equals itself, an integer its truncation:
      // the tests of what kind of value it is.
      // (either way round: a key's integer test converts first, `convert(w = trunc(t)) == t`,
      // ir/numeric.js keyIndex, and reads `t` after, which the conversion did not write)
      const eq = op === 'f64.eq' || op === 'f64.ne', back = eq ? comesBack(x, y, a, b, false) : null
      if (back !== null) return back ? answer(op === 'f64.eq' ? 1 : 0) : BOOL
      return decide(F64_CMP[op], a, b)
    }
    if ((op === 'i32.eq' || op === 'i32.ne' || op === 'i64.eq' || op === 'i64.ne') && readsSaved(x, y)) return answer(op.endsWith('.eq') ? 1 : 0)
    if (op === 'i64.eq' || op === 'i64.ne') {
      // (the same by bits, which a -0 fails)
      if (a?.of && b?.of && a.mask == null && b.mask == null && x[0] === 'i64.reinterpret_f64' && y[0] === 'i64.reinterpret_f64') {
        const back = comesBack(x[1], y[1], a.of, b.of, true)
        if (back !== null) return back ? answer(op === 'i64.eq' ? 1 : 0) : BOOL
      }
      // A number's bits are no box's: the test for a boxed value fails.
      const box = constBits(y) ?? constBits(x), v = constBits(y) != null ? a : constBits(x) != null ? b : null
      if (v?.of) {
        // A finite number has no all-ones exponent, including after a mask
        // that retains that exponent. This also discharges stale NaN/infinity
        // guards on a word already converted to f64.
        const special = box != null && (box & EXPONENT) === EXPONENT && real(v.of) && Number.isFinite(v.of.lo) && Number.isFinite(v.of.hi)
        return (boxBits(box) || special) && (v.mask == null || (box & v.mask) === box) ? answer(op === 'i64.eq' ? 0 : 1) : BOOL
      }
      if (a?.of || b?.of) return BOOL
    }
    if (op in INT_CMP) return a?.of || b?.of ? BOOL : decide(INT_CMP[op], a, b)
    if (op in UNSIGNED_CMP) {
      if (a?.of || b?.of) return BOOL
      if (a && b && a.lo >= 0 && b.lo >= 0) return decide(UNSIGNED_CMP[op], a, b)
      // A word of known sign against any word: `-1 <u n` holds for no n, the
      // test of a key that names no element (emit-assign.js storeArrayPayload).
      // (i32 alone: 2^64 is past the integers an interval's ends hold exactly)
      return op.startsWith('i32.') ? decide(UNSIGNED_CMP[op], unsignedWord(a), unsignedWord(b)) : BOOL
    }
    if (n.irange) return val(n.irange[0], n.irange[1])
    // A number is no string key, no missing value and no object; two values
    // are equal or they are not.
    if (op === 'call' && typeof n[1] === 'string' && KIND.test(n[1])) return a?.of && a.mask == null ? answer(0) : BOOL
    if (op === 'call' && n[1] === MADE && n.length === 3) return real(a) ? answer(0) : BOOL
    if (op === 'call' && n[1] === '$__eq_strict') return BOOL
    // A collection moves boxes: a number's bits, which are no box, it forwards as they are
    // (a loop's compaction arm forwards every float local it may hold a pointer in).
    if (op === 'call' && n[1] === '$__gc_fwd' && x && !y) return a?.of && a.mask == null ? a : null
    return null
  }

  const region = (n, st) => {
    let i = 1, name = null
    if (typeof n[i] === 'string') name = n[i++]
    while (isArr(n[i]) && (n[i][0] === 'result' || n[i][0] === 'param' || n[i][0] === 'type')) i++
    const body = n.slice(i)
    if (n[0] === 'block') {
      const frame = { name, loop: false, exits: [], values: [] }
      labels.push(frame)
      let v = seq(body, st)
      labels.pop()
      let reached = !!st.env
      for (let k = 0; k < frame.exits.length; k++) {
        st.env = joinEnv(st.env, frame.exits[k])
        v = reached ? hull(v, frame.values[k]) : frame.values[k]
        reached = true
      }
      return v
    }
    // The loop as written may be entered from ahead of its copy, where the copy's guards go in the end (guards.js
    // `combine`), whatever test of the copy stands on the way to them now.
    const written = name === null ? null : writtenOf(name)
    if (written !== null) exitTo(written, { env: st.env && fork(st.env) }, null)
    // One head per loop, kept across the walks of the function: the hull of
    // what enters and what its back edges carried on the walk before. (Walked
    // once, what enters less what the loop writes.)
    const entering = once ? forgot(st.env, n) : joinEnv(st.env, backs.get(n) ?? null)
    let head = once ? entering : heads.get(n)
    if (once) {}
    else if (phase === 'up') {
      if (!head) { head = entering; moved = true }
      else if (!envWithin(entering, head)) {
        if (round > 2) { let counts = widened.get(n); if (!counts) widened.set(n, counts = new Map()); head = widen(head, entering, openIn(n), words ? stopsIn(n) : null, counts) }
        else head = joinEnv(head, entering)
        moved = true
      }
    } else if (phase === 'down' && head && envWithin(entering, head)) head = entering
    else if (!head) head = entering
    heads.set(n, head)
    const frame = { name, loop: true, backs: [] }
    labels.push(frame)
    const inner = { env: fork(head) }
    inLoops.push(n)
    const v = seq(body, inner)
    inLoops.pop()
    labels.pop()
    let back = null
    for (const b of frame.backs) back = joinEnv(back, b)
    backs.set(n, back)
    st.env = inner.env
    return v
  }

  const branch = (n, st) => {
    const { test: c, then, otherwise } = partsOf(n)
    const t = ev(c, st)
    if (!st.env) return null
    const arm = (a, truth) => {
      if (truth ? never(t) : always(t)) return { env: null, v: null }
      const s = { env: fork(st.env) }
      refine(c, truth, s.env)
      if (a == null) return { env: s.env, v: null }
      stack.push(a)
      try {
        given(a, s)
        const v = a[0] === 'then' || a[0] === 'else' ? seq(a.slice(1), s) : ev(a, s)
        return { env: s.env, v }
      } finally { stack.pop() }
    }
    // (the arms are the conditional's label's: a branch to it leaves to its end)
    // (an unnamed one, the most, holds the place of its label in the depths: a branch to it by depth
    // gives the walk up, as one to a label it cannot find does)
    const frame = typeof n[1] === 'string' ? { name: n[1], loop: false, exits: [], values: [] } : UNNAMED
    labels.push(frame)
    const yes = arm(then, true), no = arm(otherwise, false)
    labels.pop()
    st.env = joinEnv(yes.env, no.env)
    let v = !yes.env ? no.v : !no.env ? yes.v : hull(yes.v, no.v), reached = !!st.env
    for (let k = 0; k < frame.exits.length; k++) {
      st.env = joinEnv(st.env, frame.exits[k])
      v = reached ? hull(v, frame.values[k]) : frame.values[k]
      reached = true
    }
    return v
  }

  const env = envOf(new Map())
  // (the environment `e` with every local loop `n` writes any value of its type)
  const loopWrites = new Map()
  const forgot = (e, n) => {
    let names = loopWrites.get(n)
    if (!names) {
      names = new Set()
      const scan = m => { if (!isArr(m)) return; if ((m[0] === 'local.set' || m[0] === 'local.tee') && typeof m[1] === 'string' && tracked(m[1])) names.add(m[1]); for (let i = 1; i < m.length; i++) scan(m[i]) }
      scan(n)
      loopWrites.set(n, names)
    }
    const out = fork(e)
    for (const name of names) bind(out, name, types.get(name) === 'i32' ? I32 : numeric && types.get(name) === 'f64' ? NUMBER : null)
    return out
  }
  // The slots a loop's head widens: the locals on a cycle of writes that the loop
  // itself writes. One it leaves alone enters each pass as it entered the first,
  // and the loop around that writes it widens it there (an outer counter keeps the
  // bound its own test gives it through every loop nested inside).
  const openSlots = new Map()
  const openIn = loop => {
    let slots = openSlots.get(loop)
    if (slots) return slots
    const mine = new Set()
    const scan = m => { if (!isArr(m)) return; if ((m[0] === 'local.set' || m[0] === 'local.tee') && cyclic.has(m[1]) && !selfForward(m)) mine.add(m[1]); for (let i = 1; i < m.length; i++) scan(m[i]) }
    scan(loop)
    slots = new Set()
    for (const [name, i] of env.index) if (mine.has(name)) slots.add(i)
    openSlots.set(loop, slots)
    return slots
  }
  // The literals a loop's tests of words name, each and one on either side: where its
  // counters rest. (Climbing every bound the function names, a counter ran out of walks
  // among the bounds of the loops before its own and lost its range.)
  const ownStops = new Map()
  let wordSlots = null
  const stopsIn = loop => {
    let own = ownStops.get(loop)
    if (!own) {
      own = []
      const scan = m => {
        if (!isArr(m)) return
        if (m.length === 3 && (INT_CMP[m[0]] || UNSIGNED_CMP[m[0]]) && m[0].startsWith('i32.'))
          for (let i = 1; i < 3; i++) { const k = isArr(m[i]) && m[i][0] === 'i32.const' ? constValue(m[i]) : null; if (k != null) own.push(int32(k)) }
        for (let i = 1; i < m.length; i++) scan(m[i])
      }
      scan(loop)
      ownStops.set(loop, own)
    }
    if (!wordSlots) { wordSlots = new Set(); for (const [name, i] of env.index) if (types.get(name) === 'i32') wordSlots.add(i) }
    return { own, rests: loopRests.get(loop) ?? NO_RESTS, steps: loopSteps.get(loop) ?? NO_STEPS, all: allSteps, words: wordSlots }
  }
  // (a parameter no call bounds is any value; one whose calls do is, for the tags
  // (`numeric`), a Number within their hull, or NaN: compile/emit-func.js `paramRanges`. The
  // other readers take nothing from the calls: a word int-narrow narrows at the function
  // from such a hull may be NaN, and takes the truncation there, where the tail proves the
  // body it was inlined into a NaN-free integer and takes the rounding add instead
  // (worley ran 1.113 times main's time on x64, six such conversions)
  const entryOf = (name, type) => !params.has(name) ? exact(0) : type === 'i32' ? I32
    : type === 'f64' && numeric && fn.paramRanges?.has(name) ? val(fn.paramRanges.get(name).lo, fn.paramRanges.get(name).hi, false, true, true)
    : type === 'f64' && numeric ? NUMBER : null
  for (const [name, type] of types) if (type === 'f64' || type === 'i32' || type === 'i64') bind(env, name, entryOf(name, type))
  const body = fn.slice(bodyStart)
  const walk = () => seq(body, { env: fork(env) })
  const holdsLoop = (n) => { if (!isArr(n)) return false; if (n[0] === 'loop') return true; for (let i = 1; i < n.length; i++) if (holdsLoop(n[i])) return true; return false }
  // Up: heads grow until a walk moves none (a bound still moving after two
  // walks widens). Down: two walks take back what the loops' tests bound.
  // Then the walk that records.
  // A function with no loop: its first walk records where it moves no element
  // (the walks after it repeat it); where one moves, a later walk reads it, and
  // the records start over with the walks below, as from their second round.
  if (once) {
    provisional = 0
    phase = 'last'
    walk()
    return abort ? null : { av, types, params, writes, reads, loops, entry }
  }
  const loopy = body.some(holdsLoop)
  if (!loopy) {
    provisional = 0
    phase = 'last'
    elementsMoved = false
    walk()
    if (abort) return null
    if (!elementsMoved) return { av, types, params, writes, reads, loops, entry }
    av.clear(); writes.clear(); reads.clear(); loops.clear(); entry.clear()
    phase = 'up'
    round = 1
  }
  provisional = 1
  for (moved = true; moved && !abort; round++) {
    if (round > 24) return null
    moved = false
    elementsMoved = false
    walk()
    if (elementsMoved) moved = true
  }
  phase = 'down'
  // (what they take back is a loop head's: a function with no loop has none, and its walk repeats the one before)
  if (loopy) for (let k = 0; k < 2 && !abort; k++) walk()
  phase = 'last'
  provisional = 0
  walk()
  return abort ? null : { av, types, params, writes, reads, loops, entry }
}

const HEADER = new Set(['param', 'result', 'type'])
const writesOf = (n, name) => { let k = 0; const w = m => { if (!isArr(m)) return; if ((m[0] === 'local.set' || m[0] === 'local.tee') && m[1] === name) k++; for (let i = 1; i < m.length; i++) w(m[i]) }; w(n); return k }
/** The most passes a loop runs per entry, by the intervals `av` gives (intRanges), or
 *  Infinity: a counter the loop writes once, `i = i + k` (k > 0) as a statement of its body
 *  or as a tee its one way back tests last, steps on every pass that goes round, never past
 *  the word (the read it adds to lies at least k under the word's top), so a pass that goes
 *  round takes one more of the values its read holds, and one pass more may leave before the step. */
export function loopTrips(loop, av) {
  const label = loop[1]
  if (!isArr(loop) || loop[0] !== 'loop' || typeof label !== 'string') return Infinity
  let i = 2
  while (isArr(loop[i]) && HEADER.has(loop[i][0])) i++
  const body = loop.slice(i), last = body[body.length - 1]
  if (!isArr(last) || (last[0] !== 'br' && last[0] !== 'br_if') || last[1] !== label) return Infinity
  let backs = 0
  const count = (n) => {
    if (!isArr(n)) return
    if ((n[0] === 'br' || n[0] === 'br_if') && n[1] === label) backs++
    else if (n[0] === 'br_table' && n.includes(label)) backs += 2
    for (let j = 1; j < n.length; j++) count(n[j])
  }
  count(loop)
  if (backs !== 1) return Infinity
  // the steps: statements of the body, and a tee the way back compares
  const steps = []
  const step = (n) => { const s = isArr(n) && (n[0] === 'local.set' || n[0] === 'local.tee') && stepOf(n[1], n[2]); return s && s.op === 'i32.add' && !s.swapped && s.by > 0 ? n : null }
  for (const s of body.slice(0, -1)) if (isArr(s) && s[0] === 'local.set' && step(s)) steps.push(s)
  if (last[0] === 'br_if') {
    let c = last[last.length - 1]
    if (isArr(c) && c[0] === 'i32.eqz') c = c[1]
    if (isArr(c) && c.length === 3 && (INT_CMP[c[0]] || UNSIGNED_CMP[c[0]]) && c[0].startsWith('i32.')) for (const o of [c[1], c[2]]) if (isArr(o) && o[0] === 'local.tee' && step(o)) steps.push(o)
  }
  let trips = Infinity
  for (const s of steps) {
    if (writesOf(loop, s[1]) !== 1) continue
    const r = av.get(s[2][1]), by = wordOf(s[2][2])
    if (!r || r.of || !(r.lo >= I32.lo) || !(r.hi + by <= I32.hi)) continue
    trips = Math.min(trips, Math.floor((r.hi - r.lo) / by) + 2)
  }
  return trips
}

/** Tag each read of an f64 local or parameter of `fn` with the interval the walk holds it
 *  to there (`node.range`, `{ lo, hi }`), which ir/numeric.js f64Range reads where a NaN
 *  converts as a number does (the interval admits one); none where the walk does not follow
 *  the function. A clamp is a guarded write: after `if (v > K) v = K; else if (v < L) v = L`
 *  the local lies in [L, K] or is NaN, where every definition-based range sees three writers.
 *  The tags describe the tree as it stands: `clearFlowRanges` drops them. */
export function tagFlowRanges(fn, bodyStart, once = false) {
  // (a read the tags serve is one the emitter converts or compares as a Number)
  const facts = intRanges(fn, bodyStart, null, null, true, true, false, once)
  if (!facts) return
  for (const [n, v] of facts.av)
    if (n[0] === 'local.get' && facts.types.get(n[1]) === 'f64' && v && !v.of && v.lo <= v.hi) n.range = { lo: v.lo, hi: v.hi }
}

/** Drop every flow tag: the tags describe the tree as it was when tagged. */
export function clearFlowRanges(fn) {
  const w = n => {
    if (!isArr(n)) return
    if (n[0] === 'local.get') { if (n.range) n.range = null; return }
    for (let i = 1; i < n.length; i++) w(n[i])
  }
  w(fn)
}
