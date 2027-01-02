// Loops specialized on what their values hold.
//
// A typed element read that may miss yields the element or `undefined`, so
// every value it reaches is a number or a box: it stays an f64, its index
// converts through a box test, and an integer it holds never reaches an
// integer register. An engine that watches the program run compiles the loop
// for the values it saw and leaves that code when another value appears.
// Ahead of time the same loop is compiled twice: a copy for reads that hit and
// integers that are integers, and the loop as written for everything else.
//
//   (block $done
//     (block $brk                              the loop's own exit, as written
//       (block $go
//           (block $slow
//             (block $at2
//               (block $at1
//                 (br_if $slow ¬(each integer the copy assumes is one))
//                 entry: the copy's own locals take the values of the ones it renames
//                 COPY: a read that may miss leaves where it would
//                         (br_if $at1 ¬in-bounds), then loads
//                 exit: the renamed locals give their values back
//                 (br $done))
//               the renamed locals that statement 1 finds live give their values back
//               (local.set $from 1) (br $go))
//             the same for statement 2
//             (local.set $from 2) (br $go))
//           what the loop as written computes ahead of itself)
//       (loop                                  the loop as written, which
//         (local.set $at (local.get $from))    starts at the statement `$from` names
//         (local.set $from 0)
//         (block $in2
//           (block $in1
//             (block $in0 (br_table $in1 $in2 $in0 (at - 1)))
//             its statements up to the first one a read left from)
//           up to the second)
//         the rest)))
//
// A read leaves to a statement of the loop as written that every way to the
// read passes, with no store and no call between the two: the first of the
// stretch the read is in. The loop as written runs again from there, on the
// memory the copy left and on the locals as they stood there: a local the
// stretch read and then wrote is put back from a copy taken where the stretch
// starts, one it wrote first is written again. A block or a conditional that
// holds the statement is entered at it: a block jumps past the statements
// before, a conditional takes the arm without its test.
//
// A conditional that tests what kind of value a local holds (a number, an
// integer, a box) and calls the runtime in the arm a number does not take is
// the same case: the copy leaves where that arm would run. So is the checked
// twin of a loop the emitter versioned on its extents. So is a product of two
// integers past what a double keeps exact, which the copy computes as an
// integer: it leaves where the product's magnitude passes 2^51, as an engine
// leaves its code where a multiply of small integers overflows. So is a number
// read digit by digit (`n = n * 10 + d`), and a string read a unit at a time,
// which the copy takes for one in memory: one packed in its value has six
// units at most.
//
// The copy's locals are its own, so the integer pass (int-narrow.js) types
// them by the copy's values alone. A copy that narrows nothing is dropped.
//
// Runs where a versioned loop may keep its original beside it (speed tiers).
//
// Loops rewind by the label as written, so a copy rewinds with its original
// (`optimize/loop-rewind.js`).

import { integerPlan, multipleOf } from './int-narrow.js'
import { packedRead } from './unswitch.js'
import { plainNaN, conditional, boundOf, boxBits, constBits, pure, testedProduct, LIMIT } from './int-range.js'
import { helperKind, mathKernel } from './effects.js'
import { IR_FULL, kernelLoopIR } from '../growth.js'
import { TOMB_NAN, atomNanHex, ATOM } from '../../layout.js'
import { shareFacts } from '../ir.js'
import { wordRead } from '../ir/word-slot.js'

const isArr = Array.isArray
const isLabel = s => typeof s === 'string' && s[0] === '$'
const marks = n => { const m = {}; for (const k of Object.keys(n)) if (!/^\d+$/.test(k)) m[k] = n[k]; return m }
const clone = n => isArr(n) ? Object.assign(n.map(clone), marks(n)) : n
// (lanes weigh nothing, a strip with the bound and the tests ahead of it, or one a test of its operands' places
// admits, with the locals set about it: the loop they stand ahead of is copied or not as it was without them)
const strip = n => isArr(n) && n[0] === 'block' && isLabel(n[1]) && n[1].startsWith('$__simd_brk')
const led = n => strip(n) || isArr(n) && (n[0] === 'if' ? n.length === 3 && isArr(n[2]) && sets(n[2]) : n[0] === 'block' && sets(n))
const sets = n => n.some(led) && n.every((s, i) => i === 0 || !isArr(s) || s[0] === 'local.set' || led(s))
const size = n => !isArr(n) || led(n) ? 0 : n[0] === 'block' && n.some(s => led(s) || isArr(s) && s[0] === 'if' && isArr(s[s.length - 1]) && s[s.length - 1].some(led)) ? size(n[n.length - 1]) : 1 + n.reduce((s, c) => s + size(c), 0)
// A copy of a local made where a read leaves: it runs once, whatever loop is
// around it, and the integer pass weighs it so (int-narrow.js).
const once = (to, from) => Object.assign(['local.set', to, Object.assign(['local.get', from], { cold: true })], { cold: true })
const ASSUMED = LIMIT / 2   // the magnitude an assumed integer is tested for
// The test that a number is the one its conversion gives back, bit for bit: no fraction, no NaN, no -0, nothing past the conversion's ends.
const exact = (name, slow, to, back) => ['br_if', slow, ['i64.ne', ['i64.reinterpret_f64', [back, [to, ['local.get', name]]]], ['i64.reinterpret_f64', ['local.get', name]]]]
// Whether `n` writes `name` what an integer was converted to: the loop as written holds it a float between two conversions.
const convertedIn = (n, name) => isArr(n) && ((n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === name && isArr(n[2]) && typeof n[2][0] === 'string' && n[2][0].startsWith('f64.convert_i') || n.some(c => convertedIn(c, name)))
const WORDS = [[-2147483648, 2147483647, 'i32.trunc_sat_f64_s', 'f64.convert_i32_s'], [0, 4294967295, 'i32.trunc_sat_f64_u', 'f64.convert_i32_u']]
const SMALL = 12, PLAIN = 32, LARGE = 24000
// The magnitude a counter the loop carries is tested below at the head of each round: what a
// round's own steps take it past stays a word (`heads`). (2^30: the range [-2^30, 2^30) is
// one unsigned test of a power of two, for each register's type the counters share,
// optimize/range-tests.js)
const HEAD = 1073741824
// Whether the plan holds a head-tested number where its test serves: a counter the loop decides its rounds by
// in a word; a number the round steps by its own truncation or takes a multiple of (`wide`) in any integer
// register, its conversion, or a float's product, gone from the path one round hands the next.
const holds = (plan, h) => h.wide ? plan.N.has(h.own) : plan.N.get(h.own) === 'i32'

const STORE = /\.store|^memory\.|^table\.|^atomic|^global\.set$/
const LEAVES = new Set(['return', 'unreachable', 'throw', 'throw_ref', 'rethrow', 'return_call', 'return_call_indirect', 'return_call_ref'])
// A read its holder takes whole, as it is: a call's argument, a value returned or stored, a box's
// address. An integer held of it would be converted back there.
const CALLS = new Set(['call', 'call_indirect', 'call_ref', 'return_call', 'return_call_indirect', 'return_call_ref', 'return'])
const handsOn = (holder, n) => !!holder && (CALLS.has(holder[0]) || holder[0] === 'i32.wrap_i64' || STORE.test(holder[0]) && holder[holder.length - 1] === n)
// A call that writes nothing the loop as written could read differently: the
// math kernels, the integer conversion, the tests of a value's kind, an
// allocation (the block it bumped is unreachable), a moved array's forwarding
// chase (it reads the headers on its way, and every read of a plain array holds
// its test of the one word: without it no such read left a copy).
const quiet = name => mathKernel(name) || name === '$__to_int32' || name === '$__rem' || name === '$__ptr_offset_fwd' || /^\$__(alloc|mkptr|is_|word_)/.test(name)
const calls = n => n[0] === 'call' || n[0] === 'return_call' ? !(typeof n[1] === 'string' && quiet(n[1])) : n[0] === 'call_indirect' || n[0] === 'call_ref'
// A call to a function of the program, by its name or through a table: none of the runtime's.
const callsProgram = n => isArr(n) && ((n[0] === 'call' || n[0] === 'return_call') && typeof n[1] === 'string' && (!n[1].startsWith('$__') && !quiet(n[1]) || helperKind(n[1]) === 'program') ||
  n[0] === 'call_indirect' || n[0] === 'call_ref' || n[0] === 'return_call_indirect' || n[0] === 'return_call_ref' || n.some(callsProgram))
// Whether a read's test holds the chase: the read of a plain array, whose element is of any kind. Past
// its guard such an element is what it was unless the emitter marked it a Number's, so the read is
// worth a copy only there: a loop that drains a queue of closures gains nothing by one.
const chases = n => isArr(n) && (n[0] === 'call' && n[1] === '$__ptr_offset_fwd' || n.some(chases))
const typed = n => n.some(c => isArr(c) && (c[0] === 'result' || c[0] === 'param'))
const writesMemory = n => isArr(n) && (STORE.test(n[0]) || calls(n) || n.some(writesMemory))

const nanConst = n => isArr(n) && n[0] === 'f64.const' && (plainNaN(n) || (typeof n[1] === 'number' && Number.isNaN(n[1])) || (typeof n[1] === 'string' && /^[-+]?nan/.test(n[1])))
const zeroConst = n => isArr(n) && n[0] === 'i32.const' && Number(n[1]) === 0
const LOADS = /^(f64\.load|f32\.load|i32\.load|i64\.load)/
// A Number normalized on its way into a generic slot (ir/sentinels.js
// canonicalNumberIR): `(block (result f64) (local.set $t V) (select nan $t ($t != $t)))`. The value V, or null.
const canonOf = n => isArr(n) && n[0] === 'block' && n.length === 4 && n[1]?.[0] === 'result' && n[1][1] === 'f64' &&
  n[2]?.[0] === 'local.set' && n[3]?.[0] === 'select' && n[3][1]?.[0] === 'f64.const' && n[3][1][1] === 'nan' &&
  n[3][2]?.[0] === 'local.get' && n[3][2][1] === n[2][1] && n[3][3]?.[0] === 'f64.ne' ? n[2][2] : null
const loads = n => isArr(n) && (LOADS.test(n[0]) || ((n[0] === 'f64.convert_i32_s' || n[0] === 'f64.convert_i32_u' || n[0] === 'f64.promote_f32') && loads(n[1])) ||
  loads(canonOf(n)))
const wordLoad = n => isArr(n) && /^i32\.load/.test(n[0])
// The clamp of a checked read's address: `select(index, 0, valid)`.
const clampOf = (n, valid) => isArr(n) && n[0] === 'select' && n.length === 4 && n[2]?.[0] === 'i32.const' && Number(n[2][1]) === 0 &&
  n[3]?.[0] === 'local.get' && n[3][1] === valid
const hasClamp = (n, valid) => isArr(n) && (clampOf(n, valid) || n.some(c => hasClamp(c, valid)))
const unclamp = (n, valid) => !isArr(n) ? n : clampOf(n, valid) ? n[1] : Object.assign(n.map(c => unclamp(c, valid)), marks(n))
// A boxed array's cell read as a value (ir/arrays.js arrayValue), its hole
// reading as undefined:
//   (select undefined (local.tee $v (f64.load …)) (i64.eq (i64.reinterpret_f64 (local.get $v)) TOMB))
// Where the array's present elements are Numbers (module/array.js marks such
// a read `holeNumRead`), whatever else a cell holds is a NaN's bits (a hole,
// undefined or null): the copy loads the cell, a Number that is no NaN, and
// leaves where it is a NaN (a NaN element leaves too: the loop as written
// reads it). Returns { v, load }, or null.
const TOMB = BigInt(TOMB_NAN)
const undefConst = n => nanConst(n) || isArr(n) && n[0] === 'f64.reinterpret_i64' && n.length === 2 && boxBits(constBits(n[1]))
const cellRead = n => {
  if (!isArr(n) || n[0] !== 'select' || n.length !== 4 || !undefConst(n[1])) return null
  const [, , v, test] = n
  if (!isArr(v) || v[0] !== 'local.tee' || typeof v[1] !== 'string' || !isArr(v[2]) || v[2][0] !== 'f64.load') return null
  if (!isArr(test) || test[0] !== 'i64.eq' || test.length !== 3 || constBits(test[2]) !== TOMB ||
      !isArr(test[1]) || test[1][0] !== 'i64.reinterpret_f64' || readOf(test[1][1]) !== v[1] || test[1][1][0] !== 'local.get') return null
  return { v: v[1], load: v[2] }
}
// The operators a number goes through as a number, to the local a value is written to.
const NUMBERED = new Set(['f64.add', 'f64.sub', 'f64.mul', 'f64.neg', 'f64.abs', 'f64.min', 'f64.max', 'f64.trunc', 'f64.floor', 'f64.ceil', 'f64.nearest', 'select', 'local.tee', 'block', 'if', 'then', 'else'])
// The truncations: where a number is asked for an integer.
const TRUNCATES = new Set(['i64.trunc_sat_f64_s', 'i32.trunc_sat_f64_s', 'i32.trunc_sat_f64_u'])
// (the truncation ToInt32 is, under its wrap: what it keeps of a number is its bits, where the others
// saturate, an index's past its bounds)
const WRAPS = new Set(['i64.trunc_sat_f64_s'])
const CONVERTS = new Set(['f64.convert_i32_s', 'f64.convert_i32_u', 'f64.convert_i64_s', 'f64.convert_i64_u'])
const REWIDTHS = new Set(['i32.wrap_i64', 'i64.extend_i32_s', 'i64.extend_i32_u'])
/** The numbers `loop` indexes by at more places than it writes them: each read as an integer where it
 *  stands, itself or a constant away (`st[sp]`, `st[sp - 1]`), straight or through a local written
 *  from it once (a key's own local). */
const indexedIn = (loop) => {
  // (the local a value is, constants added or taken away)
  const based = n => {
    while (isArr(n) && n.length === 3 && (n[0] === 'f64.add' || n[0] === 'f64.sub')) {
      if (isArr(n[2]) && n[2][0] === 'f64.const') n = n[1]
      else if (n[0] === 'f64.add' && isArr(n[1]) && n[1][0] === 'f64.const') n = n[2]
      else return null
    }
    return isArr(n) && (n[0] === 'local.get' || (n[0] === 'local.tee' && n.length === 3)) ? n[1] : null
  }
  const writes = new Map(), from = new Map(), keys = new Map()
  // (`back`: the node is a conversion to a number, or a change of width under one)
  const walk = (n, back) => {
    if (!isArr(n)) return
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && n.length === 3) {
      const base = based(n[2])
      from.set(n[1], writes.has(n[1]) || base === n[1] ? null : base)
      writes.set(n[1], (writes.get(n[1]) ?? 0) + 1)
    } else if (TRUNCATES.has(n[0]) && !back) {
      const x = based(n[1])
      if (x != null) keys.set(x, (keys.get(x) ?? 0) + 1)
    }
    const b = CONVERTS.has(n[0]) || (back && REWIDTHS.has(n[0]))
    for (let i = 1; i < n.length; i++) walk(n[i], b)
  }
  walk(loop, false)
  const places = new Map()
  for (const [x, k] of keys) {
    let y = x
    const seen = new Set([x])
    while (from.get(y) != null && !seen.has(from.get(y))) { y = from.get(y); seen.add(y) }
    places.set(y, (places.get(y) ?? 0) + k)
  }
  const out = new Set()
  for (const [x, k] of places) if (k > (writes.get(x) ?? 0)) out.add(x)
  return out
}
/** The numbers `loop` takes to the next round by a whole multiple of themselves, and the largest
 *  multiple of each: a number read digit by digit (`n = n * 10 + d`), a power (`p = p * 2`). */
const scaledIn = (loop) => {
  const out = new Map()
  const walk = n => {
    if (!isArr(n)) return
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && n.length === 3) { const by = multipleOf(n[2], n[1]); if (by > (out.get(n[1]) ?? 0)) out.set(n[1], by) }
    n.forEach(walk)
  }
  walk(loop)
  return out
}
/** The locals `loop` writes from what an integer operation on a truncation of their own value reads,
 *  through the locals written between: `p` where `q = p >> 3` (a truncation of `p`) addresses the load
 *  `v` is read from and `p = p + v`; `m` where `m = m - (k * m >> 9)`. Not one written as its own
 *  truncation converted back (`p = (p + 1) | 0`, a word by its writes). */
const selfTruncated = (loop) => {
  const edges = new Map()   // a local → [the local written from it, whether through a truncation]
  // (`back`: the node is a conversion to a number, or a change of width under one)
  const reads = (n, cut, to, back = false) => {
    if (!isArr(n)) return
    if (n[0] === 'local.get') { (edges.get(n[1]) ?? edges.set(n[1], []).get(n[1])).push([to, cut]); return }
    const c = cut || (TRUNCATES.has(n[0]) && !back), b = CONVERTS.has(n[0]) || (back && REWIDTHS.has(n[0]))
    for (let i = 1; i < n.length; i++) reads(n[i], c, to, b)
  }
  const writes = n => { if (!isArr(n)) return; if ((n[0] === 'local.set' || n[0] === 'local.tee') && n.length === 3) reads(n[2], false, n[1]); n.forEach(writes) }
  writes(loop)
  const out = new Set()
  for (const x of edges.keys()) {
    const seen = new Set(), work = [[x, false]]
    while (work.length && !out.has(x)) {
      const [at, cut] = work.pop()
      for (const [to, t] of edges.get(at) ?? []) {
        const c = cut || t, key = to + (c ? '!' : '')
        if (to === x && c) { out.add(x); break }
        if (!seen.has(key)) { seen.add(key); work.push([to, c]) }
      }
    }
  }
  return out
}
/** The locals `n` reads as numbers: through those operators alone (and those `keep` keeps). */
const numbersOf = (n, out = new Set(), keep = null) => { if (!isArr(n)) return out; if (n[0] === 'local.get') out.add(n[1]); else if (NUMBERED.has(n[0]) && (!keep || keep(n))) for (const c of n) numbersOf(c, out, keep); return out }
/** The locals of `loop` a truncation (of `by`) reads as numbers (`cut`: an index, a shift's operand),
 *  and `reach`, the locals a local's value is written to as a number, itself among them (through the
 *  operators `keep` keeps). */
const truncationsOf = (loop, by = TRUNCATES, keep = null) => {
  const from = new Map(), cut = new Set()
  const walk = n => {
    if (!isArr(n)) return
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && n.length === 3) for (const r of numbersOf(n[2], new Set(), keep)) (from.get(r) ?? from.set(r, new Set()).get(r)).add(n[1])
    if (by.has(n[0])) numbersOf(n[1], cut, keep)
    n.forEach(walk)
  }
  walk(loop)
  const reach = (name, out = new Set()) => { if (!out.has(name)) { out.add(name); for (const x of from.get(name) ?? []) reach(x, out) } return out }
  return { cut, reach }
}
/** The products of integers copy `b` computes that `plan` puts past the magnitude a double keeps
 *  exact and whose bits are asked for (`pb * mb`, an adaptive mean's step: a factor the copy assumes
 *  an integer and a mean it holds as one, the product past 2^52 by their intervals, under ToInt32), by
 *  the nodes of the loop as written they copy. A product only compared, stored or summed is as fast a
 *  double, and so is an index's: past 2^53 it is out of bounds as a double too (the truncation
 *  saturates); its test would cost a multiply more. */
const productsOf = (b, plan) => {
  // (an integer the product stays through: past a fraction, `q * w - 0.5`, its rounding is the value)
  const integral = n => !n[0].startsWith('f64.') || !!plan.at(n)?.int
  const { cut, reach } = truncationsOf(b.fastLoop, WRAPS, integral), out = new Set(), chain = []
  const asked = name => [...reach(name)].some(x => cut.has(x))
  // (the value the chain holds, through the operators an integer goes through: truncated, or written to
  // a local an integer is asked of)
  const truncated = () => {
    for (let i = chain.length - 1; i >= 0; i--) {
      const op = chain[i][0]
      if (WRAPS.has(op) || (op === 'local.set' || op === 'local.tee') && asked(chain[i][1])) return true
      if (op === 'local.set' || !NUMBERED.has(op) || !integral(chain[i])) return false
    }
    return false
  }
  const walk = n => {
    if (!isArr(n)) return
    if (n[0] === 'f64.mul' && n.length === 3) {
      const v = plan.at(n), x = plan.at(n[1]), y = plan.at(n[2]), src = b.twin.get(n)
      if (src && v?.int && x?.int && y?.int && !(v.lo >= -LIMIT && v.hi <= LIMIT) && pure(n[1]) && pure(n[2]) && truncated()) out.add(src)
    }
    chain.push(n)
    for (let i = 1; i < n.length; i++) walk(n[i])
    chain.pop()
  }
  walk(b.fastLoop)
  return out
}
/** The tests of copy `b` (`productsOf`) that serve no integer: whose product `plan` neither takes
 *  as one (into a local it holds as one, truncated) nor reads of operands it holds as integers. */
const idleTests = (b, plan) => {
  const at = new Map(b.exacted.map(e => [e.block, e])), out = [], chain = []
  const walk = n => {
    if (!isArr(n)) return
    const e = at.get(n)
    if (e && !(plan.use(chain, n) === 'int' && plan.tally(e.product).cost === 0)) out.push(e)
    chain.push(n)
    for (let i = 1; i < n.length; i++) walk(n[i])
    chain.pop()
  }
  walk(b.fastLoop)
  return out
}
// A value read back through a word, by its bits: false where it is that word (never -0, a NaN
// or a box: int-range.js reads the test).
const wordTest = v => ['i64.ne', ['i64.reinterpret_f64', ['f64.convert_i32_s', ['i32.trunc_sat_f64_s', ['local.get', v]]]], ['i64.reinterpret_f64', ['local.get', v]]]
/** A read that may miss: the element or what a miss reads as (a NaN, a
 *  number's or the undefined box; zero where its reader truncates), selected
 *  by its bounds test. Returns { type, valid } (the test's local), { type,
 *  test } (the test itself, of the branch form), or null. `cell`: the read
 *  is of a boxed array of Numbers, whose hit arm may test a hole (`cellRead`). */
const checkedRead = (n, cell = false) => {
  if (!isArr(n)) return null
  if (n[0] === 'select' && n.length === 4 && n[3]?.[0] === 'local.get' && typeof n[3][1] === 'string' && hasClamp(n[1], n[3][1])) {
    if (nanConst(n[2]) && loads(n[1])) return { type: 'f64', valid: n[3][1] }
    if (zeroConst(n[2]) && wordLoad(n[1])) return { type: 'i32', valid: n[3][1] }
    return null
  }
  if (n[0] === 'if' && n.length === 5 && n[1]?.[0] === 'result' && n[3]?.[0] === 'then' && n[3].length === 2 &&
      n[4]?.[0] === 'else' && n[4].length === 2 && !writesMemory(n[2])) {
    if (n[1][1] === 'f64' && nanConst(n[4][1]) && loads(n[3][1])) return { type: 'f64', test: n[2] }
    // (a cell that keeps words, its value or the index it names)
    if (nanConst(n[4][1]) || isArr(n[4][1]) && n[4][1][0] === 'i32.const' && n[4][1][1] === -1) { const word = wordRead(n[3][1]); if (word) return { type: n[1][1], test: n[2], word } }
    if (n[1][1] === 'f64' && cell && undefConst(n[4][1]) && cellRead(n[3][1])) return { type: 'f64', test: n[2], cell: cellRead(n[3][1]) }
    if (n[1][1] === 'i32' && zeroConst(n[4][1]) && wordLoad(n[3][1]) && n[2]?.[0] === 'i32.lt_u') return { type: 'i32', test: n[2] }
  }
  return null
}

// A test of what kind of value a local holds, by what it answers for a number
// that is an integer: a number equals itself and its own truncation, its bits
// are no box's and no key's. Null for a test of anything else.
const readOf = n => isArr(n) && (n[0] === 'local.get' || n[0] === 'local.tee') && typeof n[1] === 'string' ? n[1] : null
const BACK = new Set(['f64.trunc', 'f64.convert_i32_s', 'f64.convert_i32_u', 'f64.convert_i64_s', 'i32.trunc_sat_f64_s', 'i32.trunc_sat_f64_u', 'i64.trunc_sat_f64_s', 'i32.wrap_i64'])
const EXPONENT = 0x7FF0000000000000n
// The local whose bits these are, where a mask keeps the bits `of` is made of.
const bitsOf = (n, of) => {
  if (isArr(n) && n[0] === 'i64.and' && n.length === 3) {
    const mask = constBits(n[2])
    if (mask == null || (of != null && ((mask & EXPONENT) !== EXPONENT || (of & mask) !== of))) return null
    n = n[1]
  }
  if (isArr(n) && n[0] === 'i64.reinterpret_f64' && n.length === 2) n = n[1]
  return readOf(n)
}
const forNumber = n => {
  if (!isArr(n)) return null
  const op = n[0]
  if (op === 'i32.eqz') { const t = n.length === 2 ? forNumber(n[1]) : null; return t == null ? null : 1 - t }
  if (op === 'i32.and' || op === 'i32.or') {
    if (n.length !== 3) return null
    const a = forNumber(n[1]), b = forNumber(n[2]), stop = op === 'i32.and' ? 0 : 1
    return a === stop || b === stop ? stop : a == null || b == null ? null : 1 - stop
  }
  if (op === 'f64.eq' || op === 'f64.ne') {
    const x = readOf(n[1])
    if (n.length !== 3 || x == null) return null
    let y = n[2]
    while (isArr(y) && (y[0] === 'local.tee' ? y.length === 3 : y.length === 2 && BACK.has(y[0]))) y = y[y.length - 1]
    return readOf(y) !== x ? null : op === 'f64.eq' ? 1 : 0
  }
  if (op === 'i64.eq' || op === 'i64.ne') {
    if (n.length !== 3) return null
    const box = constBits(n[2]) ?? constBits(n[1]), of = constBits(n[2]) != null ? n[1] : n[2]
    return boxBits(box) && bitsOf(of, box) != null ? (op === 'i64.eq' ? 0 : 1) : null
  }
  if (op === 'call') return n.length === 3 && /^\$__is_(str_key|nullish|null|object)$/.test(n[1]) && bitsOf(n[2], null) != null ? 0 : null
  return null
}
// A test of a local for a missing value (the null box, the undefined box, or
// either): the read of the local it tests, a `local.get` or the `local.tee`
// that sets it, or null.
const NULL_BOX = BigInt(atomNanHex(ATOM.NULL)), UNDEF_BOX = BigInt(atomNanHex(ATOM.UNDEF))
const missingOf = n => {
  // (a pointer's word alone, ir/sentinels.js isNullish)
  if (isArr(n) && n.absent === true && n[0] === 'i32.eqz') { const of = n[1][1][1]; return readOf(of) != null ? of : null }
  if (!isArr(n) || n.length !== 3) return null
  if (n[0] === 'i32.or') { const a = missingOf(n[1]), b = missingOf(n[2]); return a && b && b[0] === 'local.get' && a[1] === b[1] ? a : null }
  const box = n[0] === 'i64.eq' ? constBits(n[2]) : null
  if (box !== NULL_BOX && box !== UNDEF_BOX) return null
  const of = isArr(n[1]) && n[1][0] === 'i64.reinterpret_f64' && n[1].length === 2 ? n[1][1] : n[1]
  return readOf(of) != null ? of : null
}
// A value that is no missing one: an element read marked so (`presentHit`,
// module/array.js) that left at its miss, a local of `held` (the ones that hold
// one), the bits of either, a block whose value it is.
const presentValue = (v, held) => isArr(v) && (v.present === true || v[0] === 'local.get' && held.has(v[1]) ||
  v[0] === 'i64.reinterpret_f64' && v.length === 2 && presentValue(v[1], held) ||
  v[0] === 'block' && v.length > 2 && !isLabel(v[1]) && presentValue(v[v.length - 1], held))
// (a local written where the walk does not follow the order of the writes holds a present value no longer)
const forget = (n, st) => { if (st.present.size && isArr(n)) { if (n[0] === 'local.set' || n[0] === 'local.tee') st.present.delete(n[1]); for (let i = 1; i < n.length; i++) forget(n[i], st) } }
// Whether the arm calls the runtime wherever it runs: a call under a conditional
// of its own counts where the other way calls it too.
const runtime = n => (n[0] === 'call' || n[0] === 'return_call') && typeof n[1] === 'string' && n[1].startsWith('$__') && !quiet(n[1])
const callsOut = n => {
  if (!isArr(n)) return false
  if (n[0] !== 'if') return runtime(n) || n.some(callsOut)
  const { test, then, otherwise } = conditional(n)
  return callsOut(test) || callsOut(then) && callsOut(otherwise)
}

const hasLoop = n => isArr(n) && (n[0] === 'loop' || n.some(hasLoop))
/** The loops of `node` that no other loop of it contains, each with the block
 *  that holds its hoisted values when it has one: { region, holder, at, loop }. */
const loopsOf = (node) => {
  const out = []
  const walk = (n) => {
    if (!isArr(n)) return
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      // A loop versioned on its extents keeps its checked twin in the other arm: the same nest,
      // entered when the test fails. It stays as it is (the emitter's mark, compile/emit/control-flow.js).
      if (!isArr(c) || c.checkedTwin === true) continue
      if (c[0] === 'loop') { out.push({ region: c, holder: n, at: i, loop: c }); continue }
      if (c[0] === 'block' && isLabel(c[1]) && !typed(c) &&
          isArr(c[c.length - 1]) && c[c.length - 1][0] === 'loop' && !c.slice(2, -1).some(hasLoop)) {
        out.push({ region: c, holder: n, at: i, loop: c[c.length - 1] })
        continue
      }
      walk(c)
    }
  }
  walk(node)
  return out
}

/** Whether `x` takes its operand off the stack, where the statement before left it (a multi-value
 *  result taken apart): no way in stands between the two. */
const stackFed = x => (x[0] === 'local.set' && x.length < 3) || (x[0] === 'drop' && x.length < 2)

/** The statements of a loop, a block or an arm: what a read can leave to. A
 *  block that only groups them and a conditional's arms hold their own; a
 *  loop inside is one statement, the one a test at the head of its rounds leaves to. */
const statementsOf = (list, start, out = []) => {
  for (let i = start; i < list.length; i++) {
    const x = list[i]
    if (!isArr(x)) continue
    if (x[0] === 'block' && !typed(x)) { statementsOf(x, isLabel(x[1]) ? 2 : 1, out); continue }
    out.push(x)
    if (x[0] === 'loop') continue
    if (x[0] === 'if' && !typed(x)) for (const arm of x) if (isArr(arm) && (arm[0] === 'then' || arm[0] === 'else')) statementsOf(arm, 1, out)
  }
  return out
}

/** Which locals are live where each of `targets` starts (`in`) and ends
 *  (`out`): read later on some path before they are written. One backward
 *  walk of the function; a loop's head settles in a few rounds. */
const liveness = (fn, bodyStart, targets) => {
  const found = new Map()
  const frames = []
  const EMPTY = new Set()
  const add = (s, x) => s.has(x) ? s : new Set(s).add(x)
  const drop = (s, x) => { if (!s.has(x)) return s; const t = new Set(s); t.delete(x); return t }
  const union = (a, b) => { if (a === b || !b.size) return a; if (!a.size) return b; let t = a; for (const x of b) if (!t.has(x)) { if (t === a) t = new Set(a); t.add(x) } return t }
  const within = (a, b) => { for (const x of a) if (!b.has(x)) return false; return true }
  const at = name => { for (let i = frames.length - 1; i >= 0; i--) if (frames[i].name === name) return frames[i].live; return EMPTY }
  const seq = (n, from, out) => { for (let i = n.length - 1; i >= from; i--) out = live(n[i], out); return out }
  const live = (n, out) => {
    if (!isArr(n)) return out
    const op = n[0]
    let res
    if (op === 'local.get') res = add(out, n[1])
    else if (op === 'local.set' || op === 'local.tee') res = live(n[2], drop(out, n[1]))
    else if (op === 'block') {
      frames.push({ name: isLabel(n[1]) ? n[1] : null, live: out })
      res = seq(n, 1, out)
      frames.pop()
    } else if (op === 'loop') {
      let head = EMPTY
      for (;;) {
        frames.push({ name: isLabel(n[1]) ? n[1] : null, live: head })
        res = seq(n, 1, out)
        frames.pop()
        if (within(res, head)) break
        head = union(head, res)
      }
    } else if (op === 'if') {
      const { test, then, otherwise } = conditional(n)
      frames.push({ name: isLabel(n[1]) ? n[1] : null, live: out })
      const arm = x => !x ? out : x[0] === 'then' || x[0] === 'else' ? seq(x, 1, out) : live(x, out)
      const a = arm(then), b = arm(otherwise)
      frames.pop()
      res = live(test, union(a, b))
    } else if (op === 'br') res = seq(n, 2, at(n[1]))
    else if (op === 'br_if') res = seq(n, 2, union(at(n[1]), out))
    else if (op === 'br_table') {
      let t = EMPTY
      for (let i = 1; i < n.length; i++) if (!isArr(n[i])) t = union(t, at(n[i]))
      res = seq(n, 1, t)
    } else if (LEAVES.has(op)) res = seq(n, 1, EMPTY)
    else res = seq(n, 1, out)
    if (targets.has(n)) {
      const f = found.get(n)
      found.set(n, f ? { in: union(f.in, res), out: union(f.out, out) } : { in: res, out })
    }
    return res
  }
  let out = EMPTY
  for (let i = fn.length - 1; i >= bodyStart; i--) out = live(fn[i], out)
  return found
}

/** The loop as written with a way in at each of `targets` ({ id, stmt, path }:
 *  a statement and the blocks, arms and conditionals that hold it, from the
 *  loop down): built beside the loop, which stays whole for a copy that is
 *  dropped. `from` names the statement to start at, `taken` holds it while the
 *  iteration that starts there runs. */
const entered = (loop, targets, tag, from, taken) => {
  // what each holder holds: child → the first and the last target inside it
  const holds = new Map()
  for (const t of targets) {
    const chain = [...t.path, t.stmt]
    for (let i = 0; i + 1 < chain.length; i++) {
      const kids = holds.get(chain[i]) ?? holds.set(chain[i], new Map()).get(chain[i])
      const span = kids.get(chain[i + 1])
      if (span) { span[0] = Math.min(span[0], t.id); span[1] = Math.max(span[1], t.id) }
      else kids.set(chain[i + 1], [t.id, t.id])
    }
  }
  let labels = 0
  const at = () => ['local.get', taken]
  const within = span => ['i32.lt_u', ['i32.sub', at(), ['i32.const', span[0]]], ['i32.const', span[1] - span[0] + 1]]
  const enter = (n) => {
    const kids = holds.get(n)
    if (!kids) return n
    if (n[0] === 'if') {
      const { test, then, otherwise } = conditional(n)
      const a = then ? kids.get(then) : null, b = otherwise ? kids.get(otherwise) : null
      let t = test
      if (b) t = ['if', ['result', 'i32'], within(b), ['then', ['i32.const', 0]], ['else', t]]
      if (a) t = ['if', ['result', 'i32'], within(a), ['then', ['i32.const', 1]], ['else', t]]
      return Object.assign(n.map(c => c === test ? t : c === then || c === otherwise ? enter(c) : c), marks(n))
    }
    // a run of statements: the loop, a block, an arm
    const start = n[0] === 'then' || n[0] === 'else' ? 1 : isLabel(n[1]) ? 2 : 1
    const body = n.slice(start), made = body.map(c => kids.has(c) ? enter(c) : c)
    const spans = [...kids].map(([child, span]) => ({ span, at: body.indexOf(child) })).sort((p, q) => p.at - q.at)
    const lo = spans[0].span[0], hi = spans[spans.length - 1].span[1]
    const names = spans.map(() => `$__sp${tag}e${labels++}`), none = `$__sp${tag}e${labels++}`
    const table = []
    for (let k = lo; k <= hi; k++) { const i = spans.findIndex(s => k >= s.span[0] && k <= s.span[1]); table.push(i < 0 ? none : names[i]) }
    let inner = ['block', none, ['br_table', ...table, none, ['i32.sub', at(), ['i32.const', lo]]]]
    let prev = 0
    spans.forEach((s, i) => { inner = ['block', names[i], inner, ...made.slice(prev, s.at)]; prev = s.at })
    const first = n === loop ? [['local.set', taken, ['local.get', from]], ['local.set', from, ['i32.const', 0]]] : []
    return Object.assign([...n.slice(0, start), ...first, inner, ...made.slice(prev)], marks(n))
  }
  return enter(loop)
}

/** Specialize the loops of `fn`. Returns the entry facts of the copies for the
 *  integer pass, or null when nothing changed. `left.plan`, where `left` is
 *  given: the integer plan of the function as it leaves, where nothing changed
 *  it after the plan was read (the integer pass reads the same intervals). */
export function specializeLoops(fn, left = null) {
  if (!isArr(fn) || fn[0] !== 'func') return null
  // (the runtime's own functions are written in their types)
  if (typeof fn[1] === 'string' && (fn[1].startsWith('$__') || fn[1].startsWith('$math.'))) return null
  let bodyStart = 2
  const types = new Map()
  for (; bodyStart < fn.length; bodyStart++) {
    const d = fn[bodyStart]
    if (!isArr(d) || (d[0] !== 'param' && d[0] !== 'local' && d[0] !== 'result' && d[0] !== 'export' && d[0] !== 'type')) break
    if ((d[0] === 'param' || d[0] === 'local') && typeof d[1] === 'string') types.set(d[1], d[2])
    else if (d[0] === 'param' || d[0] === 'local') return null   // an unnamed local: indices alias names
  }
  let unsafe = false, id = 0
  const scan = n => {
    if (!isArr(n)) return
    if (/^(try|try_table|catch|catch_all|delegate)$/.test(n[0])) unsafe = true
    if (/^local\.(get|set|tee)$/.test(n[0]) && !isLabel(n[1])) unsafe = true
    if ((n[0] === 'block' || n[0] === 'loop' || n[0] === 'local') && isLabel(n[1])) { const m = /\.f(\d+)$/.exec(n[1]); if (m) id = Math.max(id, +m[1] + 1) }
    n.forEach(scan)
  }
  scan(fn)
  if (unsafe) return null
  // Copies of at most twice the function, and none of a loop that calls that
  // would take it past its growth budget (src/growth.js): a large function
  // keeps such loops as written and copies its kernel loops alone.
  const whole = size(fn)
  const budget = { left: Math.max(2 * whole, 400), room: IR_FULL - whole }
  const assume = new Map()

  const declare = (name, type) => {
    const d = ['local', name, type]
    fn.splice(bodyStart++, 0, d)
    types.set(name, type)
    return d
  }
  let last = null   // the latest plan, while nothing has changed the function since
  const undo = (b) => {
    last = null
    b.r.holder[b.r.holder.indexOf(b.whole)] = b.r.region
    assume.delete(b.fast)
    for (const d of b.decls) { fn.splice(fn.indexOf(d), 1); bodyStart--; types.delete(d[1]) }
    budget.left += b.size
    budget.room += b.size
  }
  const dropGuard = (b, g) => {
    last = null
    for (const t of g.tests) b.entry.splice(b.entry.indexOf(t), 1)
    assume.get(b.fast).delete(g.name)
  }
  // Copy `b` built again, its own locals where those of the copy it replaces stood (an engine's
  // registers follow their order); null where it has nothing left to specialize on.
  const rebuild = (b, plan0, alive, untested, exacts) => {
    const at = fn.indexOf(b.decls[0])
    undo(b)
    let again = build(b.r, plan0, alive, b.byMark, untested, exacts)
    if (again?.alone) { undo(again); again = build(b.r, plan0, alive, false, untested, exacts) }
    if (again && at >= 0) { for (const d of again.decls) fn.splice(fn.indexOf(d), 1); fn.splice(at, 0, ...again.decls) }
    return again
  }

  /** Build the specialized copy of one loop in place; null when it has
   *  nothing to specialize on or a shape that cannot leave cleanly. */
  // (`byMark`: whether an arm the emitter marked `slowElse` leaves; `untested`: the counters, by
  // their names as written, that take no head test; `exacts`: the products, as written, it tests
  // for a magnitude a double keeps exact, `productsOf`)
  const build = (r, plan0, alive, byMark = true, untested = null, exacts = null) => {
    const { region, loop } = r
    if (!alive.has(region)) return null
    const n0 = size(region)
    // (a loop is weighed against the budget once: built again, `rebuild`, it is not refused the room the
    // copies built after it took)
    if (!r.admitted && (n0 > LARGE || n0 > budget.left || n0 > budget.room && !kernelLoopIR(region))) return null
    if (!isLabel(loop[1]) || typed(loop)) return null
    const setup = region === loop ? [] : region.slice(2, -1)
    // Branches: inside the region, to the region's own exit, or outward without a value.
    const inside = new Set()
    const label = n => { if (!isArr(n)) return; if ((n[0] === 'block' || n[0] === 'loop' || n[0] === 'if') && isLabel(n[1])) inside.add(n[1]); n.forEach(label) }
    label(region)
    let bad = false
    const outward = new Set()
    const branches = n => {
      if (!isArr(n) || bad) return
      if (n[0] === 'br' || n[0] === 'br_if') {
        if (!isLabel(n[1])) bad = true
        else if (!inside.has(n[1])) { if (n.length > (n[0] === 'br' ? 2 : 3)) bad = true; outward.add(n[1]) }
      } else if (n[0] === 'br_table') { for (const l of n.slice(1)) if (!isArr(l) && !inside.has(l)) bad = true }
      else if (n[0] === 'br_on_null' || n[0] === 'br_on_non_null' || n[0] === 'br_on_cast' || n[0] === 'br_on_cast_fail') bad = true
      n.forEach(branches)
    }
    branches(region)
    if (bad) return null

    // Locals: what the region writes, what it reads, what is live around it.
    // (`boxes`: the locals whose low word the region takes, as the address a box holds)
    const written = new Set(), loopReads = new Set(), boxes = new Set()
    const census = n => {
      if (!isArr(n)) return
      if (n[0] === 'local.set' || n[0] === 'local.tee') written.add(n[1])
      else if (n[0] === 'i32.wrap_i64') { const x = bitsOf(n[1], null); if (x != null) boxes.add(x) }
      n.forEach(census)
    }
    census(region)
    // (and the locals a box is written from as it is, `q = p`: a read handed to one is no number's)
    const boxed = new Set(boxes)
    for (let again = true; again;) {
      again = false
      const flow = n => {
        if (!isArr(n)) return
        if ((n[0] === 'local.set' || n[0] === 'local.tee') && n.length === 3 && boxed.has(n[1])) for (const r of numbersOf(n[2])) if (!boxed.has(r)) { boxed.add(r); again = true }
        n.forEach(flow)
      }
      flow(region)
    }
    // An already guarded loop uses integer snapshots in its fast body. Reads
    // used only to construct that guard (or in its checked twin) cannot pay
    // for a second copy of the body. Their actual conversion costs remain in
    // integerPlan; this only identifies useful speculative entry assumptions.
    // (`computed`: the locals a read computes with, the reads a copy `q = p` takes being those of
    // `q`; a local the loop reads only to hand on, by its value or its bits, is no number it
    // computes with: an array handed to the runtime where a read misses)
    const computed = new Set(), copies = []
    const readsLoop = (n, up = null) => {
      if (!isArr(n) || n.checkedTwin === true || n.boundsSnapshot === true) return
      if (n[0] === 'if' && n.some(c => isArr(c) && c.checkedTwin === true)) {
        const arm = n.find(c => isArr(c) && c[0] === 'then')
        if (arm) readsLoop(arm, n)
        return
      }
      const read = n[0] === 'local.get' ? n : n[0] === 'i64.reinterpret_f64' && isArr(n[1]) && n[1][0] === 'local.get' ? n[1] : null
      if (read) {
        loopReads.add(read[1])
        if (up?.[0] === 'local.set' && read === n) copies.push([up[1], n[1]])
        else if (!handsOn(up, n)) computed.add(read[1])
        return
      }
      for (let i = 1; i < n.length; i++) readsLoop(n[i], n)
    }
    readsLoop(loop)
    for (let grew = true; grew;) { grew = false; for (const [to, from] of copies) if (computed.has(to) && !computed.has(from)) { computed.add(from); grew = true } }
    const entering = alive.get(region).in, leaving = alive.get(region).out

    const at0 = plan0.facts.entry.get(region)
    if (!at0) return null   // never reached
    const known = name => { const v = boundOf(at0, name); return !!v && v.int && !v.nan && v.lo >= -LIMIT && v.hi <= LIMIT }

    // The copy: its labels and the f64 locals it writes are its own.
    const tag = `.f${id++}`
    const own = new Map()
    for (const name of written) if (types.get(name) === 'f64') own.set(name, name + tag)
    // an integer it only reads is carried in a local of its own as well
    // (one it computes with: assumed of one it hands on, the integer serves no read, and its
    // test fails at every entry where the local holds a box)
    const assumed = []
    for (const name of entering) if (computed.has(name) && types.get(name) === 'f64' && !known(name) && !boxes.has(name)) { assumed.push(name); if (!own.has(name)) own.set(name, name + tag) }
    // (an own local holds what its name holds wherever the copy reads it: taken at the entry
    // where the name enters live, else written by the copy before a read; its facts follow)
    for (const [name, mine] of own) shareFacts(fn, name, mine)
    // a node of the copy → the node it copies; a node the region holds at two
    // places has two copies, and names no one place
    const twin = new Map(), times = new Map()
    const rename = n => {
      if (!isArr(n)) return n
      const c = Object.assign(n.map(rename), marks(n))
      if ((c[0] === 'local.get' || c[0] === 'local.set' || c[0] === 'local.tee') && own.has(c[1])) c[1] = own.get(c[1])
      else if ((c[0] === 'block' || c[0] === 'loop' || c[0] === 'if') && inside.has(c[1])) c[1] += tag
      else if ((c[0] === 'br' || c[0] === 'br_if') && inside.has(c[1])) c[1] += tag
      else if (c[0] === 'br_table') for (let i = 1; i < c.length; i++) if (!isArr(c[i]) && inside.has(c[i])) c[i] += tag
      twin.set(c, n)
      times.set(n, (times.get(n) ?? 0) + 1)
      return c
    }
    const named = new Map([...own].map(([name, mine]) => [mine, name]))   // a local of the copy → the one it renames
    const copy = rename(region)
    // A string the copy reads a unit at a time is asked once, where it enters, whether it stands in memory: one
    // packed in its value has six units at most, and the loop as written reads them.
    const packed = new Set()
    const inMemory = n => {
      if (!isArr(n)) return
      for (let i = 1; i < n.length; i++) {
        const read = packedRead(n[i])
        if (read && !written.has(read[0])) { packed.add(read[0]); n[i] = read[2] }
        inMemory(n[i])
      }
    }
    inMemory(copy)
    const fastLoop = region === loop ? copy : copy[copy.length - 1]
    const done = `$__sp${tag}d`, slow = `$__sp${tag}s`, go = `$__sp${tag}g`
    const from = `$__sp${tag}r`, taken = `$__sp${tag}t`
    const decls = []
    const local = (name, type) => { decls.push(declare(name, type)); return name }
    for (const mine of own.values()) local(mine, 'f64')

    // A stretch of statements that writes no memory and calls nothing: a read
    // anywhere in it leaves to its first statement, of the loop as written,
    // which every way to the read passes. The targets are the stretches a
    // read left.
    const targets = new Map()
    const stretchAt = (stmt, path, list) => ({ stmt, path, list, saves: new Map(), st: { dirty: false, must: new Set(), may: new Set(), exposed: new Set(), present: new Set() } })
    const placed = rg => {
      const chain = [...rg.path, rg.stmt].map(c => twin.get(c)), stmt = chain[chain.length - 1]
      let t = targets.get(stmt)
      if (t !== undefined) return t
      const live = alive.get(stmt)
      t = null
      if (live && chain.every(n => times.get(n) === 1)) {
        // the locals the statement finds live, of the ones the copy keeps in its own; and the ones live
        // where the copy starts, which every way out then hands back as the entry took them: two the
        // copy writes as one stay written as one (optimize/alias-locals.js)
        const back = []
        for (const [name, mine] of own) if (written.has(name) && (live.in.has(name) || entering.has(name))) back.push(once(name, mine))
        t = { id: 0, stmt, path: chain.slice(0, -1), saved: [], back, first: rg.stmt, list: rg.list, saves: rg.saves, uses: [] }
      }
      targets.set(stmt, t)
      return t
    }
    // What a stretch has done so far: whether it wrote memory or called out,
    // the locals every way through it wrote (`must`), the ones some way wrote
    // (`may`), the ones it read that some way had not written (`exposed`), and
    // the ones a statement of it set to a value that is no missing one (`present`).
    const fork = st => ({ dirty: st.dirty, must: new Set(st.must), may: new Set(st.may), exposed: new Set(st.exposed), present: new Set(st.present) })
    const join = (st, a, b) => {
      st.dirty = a.dirty || b.dirty
      st.present = new Set([...a.present].filter(x => b.present.has(x)))
      st.must = new Set([...a.must].filter(x => b.must.has(x)))
      st.may = new Set([...a.may, ...b.may])
      st.exposed = new Set([...a.exposed, ...b.exposed])
    }
    let guards = 0, weight = 0, saved = 0, ways = 0, marked = 0   // (`ways`: the leaves placed; `marked`: those at an arm the emitter marked)
    const words = []   // the reads that leave at anything but a word: { to, revert }
    const exacted = []   // the products tested for a magnitude a double keeps exact: { block, product, revert }
    // A number the loop carries from one round to the next, steps, and decides its rounds by (`i++`
    // behind `while (a[i] < p)`, `top--` behind `while (top > 0)`): tested at the head of each round
    // for a magnitude its steps keep a word, so the round's writes are words and the plan holds it
    // in an integer register, as an engine holds a small integer until a step overflows it. Its
    // step is the path one round hands the next. A number the loop's test does not read holds up no
    // round: its test costs each round what it gains where the round reads it as an integer. A stack
    // pointer under a dispatch (`st[sp - 1] = st[sp - 1] + st[sp]`, each arm), which the rounds index by
    // at more places than they step it (`indexedIn`), is tested as well: a word, it is each element's
    // address with no conversion and each store's key with no test for an index. A sum, a count kept for
    // later, a cursor read once in several rounds are not: their test would cost each round for
    // nothing (a decoder's bit count, read at one shift and written at three places, ran 1.5% more
    // operators tested). A number the round takes a whole multiple of (`scaledIn`: `n = n * 10 + d`) is, whatever
    // the rounds read it as: each waits for the product and the sum of the one before, eight cycles of a float's,
    // four of an integer's (a scan of 8.8 MB of digits took 0.6 of its time). The test's reads weigh nothing (`cold`): a counter narrows for
    // what its other reads gain, and keeps its test only then. A round that calls a function of the
    // program waits on the call, which the counter's step does not hold up: no test there, where a
    // copy kept for it doubles the call (a decoder's frame loop, whose one call watr's inliner had
    // taken in: it takes a function into its caller only where it has one).
    // A loop inside the copy carries its own (`while (i <= j) { while (a[i] < p) i++; … }`): tested at
    // the head of its rounds as well, the copy holds the counter a word across the loop inside, whose
    // own copy, one level down, takes it as the word it is, with no test where it starts and no
    // conversion either way. Such a test leaves to the loop inside as written, which runs on from the
    // round it was at: a loop started at its head with the locals as they stand is that round.
    // What decides that loop's rounds alone (`inside`): a number it indexes by is its own, tested in
    // its own copy, where a copy kept around a dispatch for its pointer's test took the room the
    // dispatch is copied in (a stack machine's rounds, 12.2G paid operators, ran 18.9G).
    // No copy is made for such tests alone (`inner`): a loop that reads and assumes nothing of its own
    // would double for a counter each loop inside starts anew.
    // (the loop's test: the exit its first statement takes, past the copies a round takes first, or
    // the branch back its last takes, where the loop was turned; not a guard the compiler put in,
    // which leaves under a test of its own)
    // (`carriedBy`: of a loop as written `at`, whose exit is `brk`, by the locals live where it starts,
    // the ones it writes and the ones it reads: { name, own, wide, by }, the copy's own local, whether any
    // integer register serves it, and the multiple of itself the round takes, 0 where it takes none)
    const gets = (n, out) => { if (!isArr(n)) return; if (n[0] === 'local.get' || n[0] === 'local.tee') out.add(n[1]); n.forEach(c => gets(c, out)) }
    const carriedBy = (at, brk, live, writes, reads, inside = false) => {
      if (callsProgram(at)) return []
      const steering = new Set(), stmts = at.slice(2)
      for (const x of stmts) {
        if (isArr(x) && x[0] === 'br_if' && x[1] === brk) { gets(x[x.length - 1], steering); break }
        if (!isArr(x) || x[0] !== 'local.set') break
      }
      const back = stmts[stmts.length - 1]
      if (isArr(back) && back[0] === 'br_if' && back[1] === at[1]) gets(back[back.length - 1], steering)
      // (and what the loop writes those from: `i = i·num + 1`)
      for (let grew = true; grew;) {
        grew = false
        const from = n => { if (!isArr(n)) return; if ((n[0] === 'local.set' || n[0] === 'local.tee') && steering.has(n[1])) { const k = steering.size; gets(n[2], steering); if (steering.size > k) grew = true } n.forEach(from) }
        from(at)
      }
      // (and a number the round steps by what its own truncation reads: a bit cursor, `p >> 3` the byte
      // the step is read from, its conversion on the path one round hands the next)
      const chained = selfTruncated(at), indexed = inside ? null : indexedIn(at), scaled = inside ? null : scaledIn(at)
      return [...own].filter(([name]) => (steering.has(name) || chained.has(name) || indexed?.has(name) || scaled?.has(name)) && live.has(name) && writes.has(name) && reads.has(name) && !boxed.has(name) && !plan0.N.has(name) && !untested?.has(name))
        .map(([name, mine]) => { const by = steering.has(name) ? 0 : scaled?.get(name) ?? 0; return { name, own: mine, wide: chained.has(name) || by > 0, by } })
    }
    const carried = carriedBy(loop, region === loop ? null : region[1], entering, written, loopReads)
    const heads = []
    let head = false
    const unweighed = name => Object.assign(['local.get', name], { cold: true })
    const headTest = (name, by = 0) => {
      let end = HEAD
      if (by) for (end = ASSUMED; end * by > ASSUMED;) end /= 2   // (a power of two its multiple is exact below)
      return ['i32.eqz', ['i32.and', ['f64.ge', unweighed(name), ['f64.const', -end]], ['f64.lt', unweighed(name), ['f64.const', end]]]]
    }
    /** The branch a read at this point leaves by, or null where its stretch
     *  cannot run again. A local the stretch read and then wrote is saved
     *  when the stretch starts. `worth`: what the copy gains by it. */
    const leaveBy = (rg, op, test, worth = 4) => {
      const st = rg.st
      if (st.dirty) return null
      const t = placed(rg)
      if (!t) return null
      for (const x of st.may) if (st.exposed.has(x) && !rg.saves.has(x)) {
        const s = local(`${x}.t${tag.slice(2)}_${saved++}`, types.get(x))
        decls[decls.length - 1].copyOf = x   // it takes the type its local is narrowed to
        rg.saves.set(x, s)
        t.saved.push(once(x, s))
      }
      if (worth) guards++
      weight += worth
      ways++
      const by = test ? [op, null, test] : [op, null]
      t.uses.push(by)
      return by
    }

    // (`num`: the read is one the emitter marked a number or a miss, on the
    // read itself or on the block it is the value of: a typed element. An
    // array's slot holds any value, a hole among them.)
    // (`cell`: the read is of a boxed array whose present elements are
    // Numbers, marked `holeNumRead`: its hit arm may test the cell for a hole.)
    const expr = (n, holder, at, rg, num = false, cell = false) => {
      if (!isArr(n)) return
      const op = n[0], st = rg.st
      if (n.checkedNumRead === true) num = true
      if (n.holeNumRead === true) cell = true
      if (op === 'loop') { st.dirty = true; forget(n, st); return }   // (a loop inside a statement runs its writes more than once)
      if (op === 'local.get') { if (!st.must.has(n[1])) st.exposed.add(n[1]); return }
      if (op === 'if') {
        const word = wordRead(n)
        if (word) { holder[at] = asCell(n, word, null, rg); return }
        const read = checkedRead(n, cell)
        if (!read) { branch(n, rg, null); return }
        expr(n[2], n, 2, rg)
        const by = leaveBy(rg, 'br_if', ['i32.eqz', n[2]], num || cell || read.word || !chases(n[2]) ? 4 : 0)
        if (by && read.word) { holder[at] = asCell(n[3][1], read.word, by, rg); return }
        if (by && read.cell) { holder[at] = present(n[3][1], read.cell, by, rg, integral(n) ? null : handed(n)); return }
        if (by) {
          const hit = n[3][1]
          const load = canonOf(hit) ?? hit
          if (num && load[0] === 'f64.load') load.numberRead = true   // a typed element, where it is read at all
          holder[at] = ['block', ['result', read.type], by, hit]
          if (n.presentHit === true) holder[at].present = true   // past the leave it is an element, and every element is present
          expr(hit, holder[at], 3, rg)
          asWord(holder, at, rg, read.type, n)
          return
        }
        expr(n[3][1], n[3], 1, rg)
        return
      }
      const read = op === 'select' ? checkedRead(n) : null
      if (read) {
        if (!st.must.has(read.valid)) st.exposed.add(read.valid)
        const by = leaveBy(rg, 'br_if', ['i32.eqz', ['local.get', read.valid]])
        if (by) {
          const hit = unclamp(n[1], read.valid)
          const load = canonOf(hit) ?? hit
          if (num && load[0] === 'f64.load') load.numberRead = true
          holder[at] = ['block', ['result', read.type], by, hit]
          expr(hit, holder[at], 3, rg)
          asWord(holder, at, rg, read.type, n)
          return
        }
      }
      const found = op === 'select' && cell ? cellRead(n) : null
      if (found) { holder[at] = present(n, found, null, rg, integral(n) ? null : handed(n)); return }
      const value = op === 'block' && (num || cell) ? n.length - 1 : 0
      for (let i = 1; i < n.length; i++) expr(n[i], n, i, rg, i === value && num, i === value && cell)
      if (op === 'f64.mul' && exacts?.has(twin.get(n))) exactProduct(holder, at, rg)
      if (op === 'local.set' || op === 'local.tee') { st.must.add(n[1]); st.may.add(n[1]); if (presentValue(n[2], st.present)) st.present.add(n[1]); else st.present.delete(n[1]) }
      else if (STORE.test(op) || calls(n)) st.dirty = true
      else if (op === 'block' && isLabel(n[1])) forget(n, st)   // (a branch to its end arrives from where a write had not yet run)
    }
    // A cell of an array of Numbers read in the copy (`cellRead`): its address
    // (whose own reads leave first), the load, and a leave where the cell holds
    // a NaN, which every value but a Number is; past it the cell is a Number
    // (int-range.js reads `$v` against itself). `by`: the leave of a miss
    // before it. Where the stretch cannot leave there, the hole test stays.
    // `to`, the local the read is handed to: the leave is where the cell is no
    // word (the Number read back through one: int-range.js `readBack`), so the
    // local is an integer from the read on, an index or a bound with no test
    // where it is used; the caller puts the NaN's test back where the plan
    // reads no integer of it, nor of a local written from it (`words`).
    const present = (hit, c, by, rg, to) => {
      const set = ['local.set', c.v, c.load]
      expr(c.load, set, 2, rg)
      rg.st.must.add(c.v); rg.st.may.add(c.v)
      const number = ['f64.ne', ['local.get', c.v], ['local.get', c.v]]
      const nan = leaveBy(rg, 'br_if', to ? wordTest(c.v) : number)
      if (!nan) { hit[2][2] = set[2]; return by ? ['block', ['result', 'f64'], by, hit] : hit }
      if (to) words.push({ to, revert: () => { nan[2] = number } })
      return ['block', ['result', 'f64'], ...(by ? [by] : []), set, nan, ['local.get', c.v]]
    }
    // A cell of an array that keeps whole Numbers as words (ir/word-slot.js), in the copy: its load, and a leave where
    // it holds anything else; past it the value is the word's.
    const asCell = (hit, c, by, rg) => {
      const set = ['local.set', c.w, c.load], low = () => ['i32.wrap_i64', ['local.get', c.w]]
      expr(c.load, set, 2, rg)
      rg.st.must.add(c.w); rg.st.may.add(c.w)
      const other = leaveBy(rg, 'br_if', ['i64.ne', ['i64.extend_i32_s', low()], ['local.get', c.w]])
      const type = ['result', c.key ? 'i32' : 'f64']
      if (!other) { hit[2][1][1][1][2] = set[2]; return by ? ['block', type, by, hit] : hit }
      return ['block', type, ...(by ? [by] : []), set, other, c.key ? low() : ['f64.convert_i32_s', low()]]
    }
    // A product the plan read as an integer too wide for a double to keep exact (`productsOf`): a
    // leave where its magnitude passes the one an assumed integer is tested for, the product taken
    // again for the test. Past it the product is the exact one, an integer of that magnitude
    // (int-range.js `testedProduct`), as an engine holds a product of small integers until it
    // overflows. (the test's copy of an operand: its reads weigh nothing, an integer it converts being
    // one the product reads as an integer; a product tested inside it is bare)
    const coldCopy = n => {
      const t = isArr(n) && n[0] === 'block' ? testedProduct(n) : null
      if (t) return coldCopy(t[0])
      if (!isArr(n)) return n
      const c = Object.assign(n.map(coldCopy), marks(n))
      if (c[0] === 'local.get') c.cold = true
      return c
    }
    const exactProduct = (holder, at, rg) => {
      const n = holder[at]
      const by = leaveBy(rg, 'br_if', ['f64.gt', ['f64.abs', ['f64.mul', coldCopy(n[1]), coldCopy(n[2])]], ['f64.const', ASSUMED]], 0)
      if (!by) return
      const block = holder[at] = ['block', ['result', 'f64'], by, n]
      exacted.push({ block, product: n, revert: () => { holder[at] = n; exacts.delete(twin.get(n)) } })
    }
    // A read that leaves at a miss, handed to a local as a number (a slot of any kind, a float
    // element): the same leave, past the read, with the local set on the way.
    const asWord = (holder, at, rg, type, read) => {
      const to = type === 'f64' && !integral(read) ? handed(read) : null
      if (!to) return
      rg.st.must.add(to); rg.st.may.add(to)
      // (worth what the plan narrows by it, and nothing of its own)
      const word = leaveBy(rg, 'br_if', wordTest(to), 0)
      if (!word) return
      guards++
      const plain = holder[at]
      holder[at] = ['block', ['result', 'f64'], ['local.set', to, plain], word, ['local.get', to]]
      words.push({ to, revert: () => { holder[at] = plain } })
    }
    // (the local a read is handed to as a number, the one its value is written to (`values`): none where the
    // region takes its low word for an address)
    const handed = n => { const to = values.get(n); return to != null && types.get(to) === 'f64' && !boxed.has(named.get(to) ?? to) ? to : null }
    // (a read the intervals already hold for an integer asks nothing more: an element of an array of words)
    const integral = n => { const src = twin.get(n); return src != null && plan0.whole(src) }
    // A conditional: its test, then its arms from what the test left. The arm
    // a number does not take, where it calls the runtime, leaves instead.
    // `seq` walks an arm that holds statements and answers the stretch it ends
    // in. Answers the stretch that goes on after the conditional, or null.
    const branch = (n, rg, seq) => {
      const { test, then, otherwise } = conditional(n)
      expr(test, n, n.indexOf(test), rg)
      // A test of a present value for a missing one never holds: with no other
      // arm, the conditional is what its test sets.
      const of = !otherwise && n.length === 3 ? missingOf(test) : null
      if (of && rg.st.present.has(of[1])) { n.length = 0; if (of[0] === 'local.tee') n.push('local.set', of[1], of[2]); else n.push('nop'); return rg }
      // (the checked twin of a loop the emitter versioned is the third case:
      // where the extents fail, the loop as written runs it. The arm it leaves
      // in the copy is as fast in the loop as written: no copy is worth it alone)
      const twin = then?.[0] === 'then' && otherwise?.checkedTwin === true
      // (and a conditional the emitter marked `slowElse`: an element store past its array's end, which
      // grows it, a Number key that names no element. The arm kept stores or reads in place.)
      const slow = byMark && n.slowElse === true
      const taken = twin || slow ? 1 : then?.[0] === 'then' && otherwise?.[0] === 'else' ? forNumber(test) : null
      const cold = taken == null ? null : taken ? otherwise : then, kept = cold && (taken ? then : otherwise)
      // (the emitter's mark is its word that the arm is the runtime's: a run's statements as written call under tests of their own)
      const by = cold && (twin || slow || (callsOut(cold) && !callsOut(kept))) ? leaveBy(rg, 'br', null, twin || slow ? 0 : 4) : null
      if (by && slow) marked++
      const walk = (arm, sub) => {
        if (!arm) return sub
        if (arm[0] !== 'then' && arm[0] !== 'else') { expr(arm, n, n.indexOf(arm), sub); return sub }
        if (seq) return seq(arm, sub)
        for (let k = 1; k < arm.length; k++) expr(arm[k], arm, k, sub)
        return sub
      }
      if (by) {
        cold.length = 1
        cold.push(by)
        return walk(kept, rg) === rg && !rg.st.dirty ? rg : null
      }
      // (each arm from the stretch the test leaves: an arm that stores or calls ends that stretch for
      // what follows the conditional, not for the reads of the other arm, which no way through it passes)
      const a = { stmt: rg.stmt, path: rg.path, list: rg.list, saves: rg.saves, st: fork(rg.st) }
      const b = { stmt: rg.stmt, path: rg.path, list: rg.list, saves: rg.saves, st: fork(rg.st) }
      const ra = walk(then, a), rb = walk(otherwise, b)
      join(rg.st, a.st, b.st)
      return ra === a && rb === b && !rg.st.dirty ? rg : null
    }
    // The statements of a block, a loop or an arm, one after another, from
    // the stretch `rg` (null: the first statement starts one). Answers the
    // stretch the last one ends in.
    const statements = (list, start, path, rg) => {
      const here = [...path, list]
      for (let i = start; i < list.length; i++) {
        const x = list[i]
        if (!isArr(x)) continue
        if (x[0] === 'loop') { within(x, list, here); rg = null; continue }   // a loop inside has a copy of its own; what follows starts anew
        if (rg && rg.st.dirty && !stackFed(x)) rg = null
        if (x[0] === 'block' && !typed(x)) {
          rg = statements(x, isLabel(x[1]) ? 2 : 1, here, rg)
          if (isLabel(x[1])) rg = null   // a branch to its end arrives from another stretch
          continue
        }
        if (!rg) {
          rg = stretchAt(x, here, list)
          // (the head of a round: the first statement of the copy's loop, where nothing has run yet)
          if (list === fastLoop && i === start && !head && carried.length) {
            for (const c of carried) { const by = leaveBy(rg, 'br_if', headTest(c.own, c.by), 0); if (by) heads.push({ ...c, node: by, list, first: x }) }
            head = heads.length > 0
          }
        }
        if (x[0] !== 'if' || typed(x)) { expr(x, list, i, rg); continue }
        rg = branch(x, rg, (arm, sub) => statements(arm, 1, [...here, x], sub))
        if (isLabel(x[1])) rg = null
      }
      return rg
    }
    // The counters a loop inside the copy carries (`carriedBy`), each with its test at the head of that
    // loop's rounds: a leave to the loop as written, the statement it is.
    const within = (x, list, here) => {
      const at = twin.get(x), live = alive.get(at)
      if (!live || !isLabel(x[1]) || typed(x) || !isArr(x[2])) return
      const brk = list[0] === 'block' && isLabel(list[1]) && list[list.length - 1] === x ? twin.get(list)[1] : null
      const writes = new Set(), reads = new Set()
      const census = n => { if (!isArr(n)) return; if (n[0] === 'local.set' || n[0] === 'local.tee') writes.add(n[1]); else if (n[0] === 'local.get') reads.add(n[1]); n.forEach(census) }
      census(at)
      const rg = stretchAt(x, here, list)
      for (const c of carriedBy(at, brk, live.in, writes, reads, true)) { const by = leaveBy(rg, 'br_if', headTest(c.own, c.by), 0); if (by) heads.push({ ...c, node: by, list: x, first: x[2], inner: true }) }
    }
    // The local each value of the copy is written to: a write's value, and the value of each arm of a
    // conditional or of a block that is one (`handed`): a checked read whose key is computed first,
    // `hi = stack[top]`, and either read of `k = c ? a[i] : b[j]`.
    const values = new Map()
    const valueOf = (v, to) => {
      if (!isArr(v)) return
      values.set(v, to)
      const r = v.findIndex(c => isArr(c) && c[0] === 'result')
      if (r < 0 || r > 2) return
      if (v[0] === 'if') { for (const arm of v) if (isArr(arm) && (arm[0] === 'then' || arm[0] === 'else') && arm.length > 1) valueOf(arm[arm.length - 1], to) }
      else if (v[0] === 'block' && v.length > r + 1) valueOf(v[v.length - 1], to)
    }
    const valuesIn = n => { if (!isArr(n)) return; if ((n[0] === 'local.set' || n[0] === 'local.tee') && n.length === 3) valueOf(n[2], n[1]); n.forEach(valuesIn) }
    valuesIn(fastLoop)
    statements(fastLoop, 2, [], null)
    // The targets in the order the loop as written runs them; each stretch
    // takes its copies where it starts.
    const spot = new Map(statementsOf(loop, 2).map((s, k) => [s, k]))
    const ids = [...targets.values()].filter(t => t && t.uses.length).sort((p, q) => spot.get(p.stmt) - spot.get(q.stmt))
    ids.forEach((t, k) => {
      t.id = k + 1
      for (const by of t.uses) by[1] = `$__sp${tag}a${t.id}`
      if (t.saves.size) t.list.splice(t.list.indexOf(t.first), 0, ...[...t.saves].map(([name, s]) => ['local.set', s, ['local.get', name]]))
    })
    // (the head tests run after the copies a round takes where it starts: a leave restores those)
    for (const h of heads) h.list.splice(h.list.indexOf(h.first), 0, h.node)
    if (!guards && heads.every(h => h.inner) && !assumed.length) { for (const d of decls) { fn.splice(fn.indexOf(d), 1); bodyStart--; types.delete(d[1]) } return null }

    // Entry: the integers the copy assumes, then its own locals' values.
    const get = name => ['local.get', name]
    const entry = [...packed].map(flag => ['br_if', slow, get(flag)]), guardList = []
    for (const name of assumed) {
      const tests = [exact(name, slow, 'i64.trunc_sat_f64_s', 'f64.convert_i64_s'), ['br_if', slow, ['f64.gt', ['f64.abs', get(name)], ['f64.const', ASSUMED]]]]
      entry.push(...tests)
      guardList.push({ name, own: own.get(name), tests, slow })
    }
    const facts = new Map(assumed.map(name => [name, { lo: -ASSUMED, hi: ASSUMED, int: true, nz: false, nan: false }]))
    const enter = [], leave = [], exit = []
    for (const [name, mine] of own) {
      if (entering.has(name)) enter.push(['local.set', mine, get(name)])
      if (written.has(name) && leaving.has(name)) leave.push(['local.set', name, get(mine)])
      if (written.has(name) && outward.size) exit.push(['local.set', name, get(mine)])
    }
    // Fallthrough liveness does not describe an outward branch's destination.
    // Restore every written copy there, including an enclosing copy's exits.
    if (exit.length) {
      const guardOut = (n) => {
        if (!isArr(n)) return n
        for (let i = 1; i < n.length; i++) n[i] = guardOut(n[i])
        if (n[0] === 'br' && outward.has(n[1])) return ['block', ...exit.map(clone), n]
        if (n[0] === 'br_if' && outward.has(n[1])) return ['if', n[2], ['then', ...exit.map(clone), ['br', n[1]]]]
        return n
      }
      guardOut(copy)
    }
    const fast = ['block', `$__sp${tag}f`, ...enter, copy, ...leave]
    assume.set(fast, facts)
    // the block the copy runs in: the tests of the assumed integers are its first statements
    const entryBlock = ['block', ids.length ? `$__sp${tag}a1` : slow, ...entry, fast, ['br', done]]
    let whole
    if (!ids.length) whole = ['block', done, entryBlock, region]
    else {
      local(from, 'i32')
      local(taken, 'i32')
      // Where a read leaves: the locals its statement saved, then the ones it
      // finds live, from the copy's own.
      let run = entryBlock
      for (let k = 1; k <= ids.length; k++)
        run = ['block', k < ids.length ? `$__sp${tag}a${k + 1}` : slow, run, ...ids[k - 1].saved, ...ids[k - 1].back, ['local.set', from, ['i32.const', k]], ['br', go]]
      const way = ['block', go, run, ...setup]
      const asWritten = entered(loop, ids, tag, from, taken)
      whole = region === loop ? ['block', done, way, asWritten] : ['block', done, ['block', region[1], way, asWritten]]
    }
    r.holder[r.holder.indexOf(region)] = whole
    last = null
    const grown = size(whole) - n0
    budget.left -= grown
    budget.room -= grown
    r.admitted = true
    // (`bare`: a copy built for its head tests alone)
    return { r, whole, fast, fastLoop, entry: entryBlock, guards: guardList, words, heads, bare: !guards && !assumed.length, byMark, untested, exacts, exacted, twin, own: named, reads: weight, decls, size: grown, alone: marked > 0 && ways === marked }
  }

  // One level of loops at a time: the loops no loop contains, then the loops
  // inside what was built (or inside what was left as written).
  const top = ['block', ...fn.slice(bodyStart)]
  let level = loopsOf(top)
  for (const r of level) if (r.holder === top) r.holder = fn   // the function holds its own statements
  // The intervals are read for every loop of the function at once, so the
  // walk that weighs one level's copies serves the next level where no copy
  // was dropped since.
  const everyLoop = () => {
    const out = new Set()
    const walk = n => { if (!isArr(n)) return; if (n[0] === 'loop') out.add(n); else if (n[0] === 'block' && isArr(n[n.length - 1]) && n[n.length - 1][0] === 'loop') out.add(n); n.forEach(walk) }
    for (let i = bodyStart; i < fn.length; i++) walk(fn[i])
    return out
  }
  let held = null
  for (let depth = 0; depth < 3 && level.length; depth++) {
    const plan0 = held ?? (last = integerPlan(fn, assume, everyLoop()))
    held = null
    if (!plan0) break
    const wanted = new Set(level.map(r => r.region))
    for (const r of level) for (const s of statementsOf(r.loop, 2)) wanted.add(s)
    const alive = liveness(fn, bodyStart, wanted)
    const built = []
    for (const r of level) {
      let b = build(r, plan0, alive)
      // A mark's leave is worth the loop as written behind it only where the copy leaves already: alone
      // it gives a copy that had no way out one, and the function both loops (a sieve's store loop, whose
      // store never grows its array, ran a quarter longer for it).
      if (b?.alone) { undo(b); b = build(r, plan0, alive, false) }
      // (the copy and its way back measured as built: past the budget, a loop that calls stays as written)
      if (b && budget.room < 0 && !kernelLoopIR(r.region)) undo(b)
      else if (b) built.push(b)
    }
    // Which copies narrow anything, and which assumed integers are read as integers.
    let kept = built
    if (built.length) {
      let plan = last = integerPlan(fn, assume, everyLoop())
      // (a copy whose plan reads integer products too wide for a double to keep exact is built again
      // with their tests, `productsOf`, and the plan taken again)
      if (plan) {
        let again = false
        for (let k = 0; k < built.length; k++) {
          const wide = productsOf(built[k], plan)
          if (!wide.size) continue
          const b = built[k], c = rebuild(b, plan0, alive, b.untested, wide)
          again = true
          if (c) built[k] = c
          else built.splice(k--, 1)
        }
        if (again) plan = last = integerPlan(fn, assume, everyLoop())
        // (one the plan reads no integer of, as it reads the words below, is put back to the product it
        // was, and left out of the copy built again, and the plan taken again)
        if (again && plan) {
          let back = false
          for (const b of built) if (b.exacted?.length) for (const e of idleTests(b, plan)) { e.revert(); back = true }
          if (back) plan = last = integerPlan(fn, assume, everyLoop())
        }
      }
      // (`settle`: the word tests and the words of the copies `copies`, against the plan, taken again
      // where either changes it)
      const settle = (copies) => {
        // First the reads tested for a word: one the plan reads no integer of is put back to the test it
        // had, and the plan is taken again, so a copy is weighed by what it keeps.
        if (plan && copies.some(b => b.words.length)) {
          let back = false
          for (const b of copies) {
            if (!b.words.length) continue
            // (the locals written from each as a number: `hi = k`, `k = miss == miss ? miss : NaN`, a sum of it;
            // not what is read through its bits, the field of a record it names)
            // An integer is asked of the number where the copy truncates it (an index, a shift's operand): two
            // coordinates compared with each other narrow by the test alone, and leave at every fraction.
            const { cut, reach } = truncationsOf(b.fastLoop)
            // (a local every read of which is truncated holds any number: no integer of the read's)
            const narrows = name => { const all = [...reach(name)]; return all.some(x => cut.has(x)) && all.some(x => plan.N.has(x) && !plan.early.has(x)) }
            for (const w of b.words) if (!narrows(w.to)) { w.revert(); back = true }
          }
          if (back) plan = last = integerPlan(fn, assume, everyLoop())
        }
        // A local the copy writes only with words (`w = (w + K) | 0`, a generator's state, a checksum; `h = … >>> 0`,
        // a hash; `a = (a + x) % 65521`, a sum under a modulus) or from another such local (`x = y; y = t`, states
        // handed round) is a word from its first round on whatever it entered as. As an integer of any size it
        // is none at the loop's head, and no integer register holds it; assumed a word of that sign, it is one
        // there too. The writes' intervals are the plan's, each assumed integer an integer in them.
        if (plan) {
          let tighter = false
          for (const b of copies) {
            const wide = new Map(b.guards.filter(g => plan.N.get(g.own) !== 'i32').map(g => [g.own, g])), writes = new Map()
            const census = n => { if (!isArr(n)) return; if ((n[0] === 'local.set' || n[0] === 'local.tee') && n.length === 3 && wide.has(n[1])) (writes.get(n[1]) ?? writes.set(n[1], []).get(n[1])).push(n[2]); n.forEach(census) }
            census(b.fastLoop)
            for (const [lo, hi, to, back] of WORDS) {
              const words = new Set([...writes.keys()].filter(x => !wide.get(x).word))
              const made = v => { if (v[0] === 'local.get' && wide.has(v[1])) return words.has(v[1]); const i = plan.at(v); return !!i && i.int && !i.nan && i.lo >= lo && i.hi <= hi }
              for (let left = true; left;) { left = false; for (const x of words) if (!writes.get(x).every(made)) { words.delete(x); left = true } }
              for (const x of words) {
                const g = wide.get(x), test = exact(g.name, g.slow, to, back)
                b.entry.splice(b.entry.indexOf(g.tests[0]), g.tests.length, test)
                g.tests = [test]
                g.word = true
                assume.get(b.fast).set(g.name, { lo, hi, int: true, nz: false, nan: false })
                tighter = true
              }
            }
          }
          if (tighter) plan = last = integerPlan(fn, assume, everyLoop())
        }
      }
      settle(built)
      // A head test serves a counter the plan holds in no integer register without it, and in a word
      // with it. One the copy's own bounds keep an integer (`i < n`, n an integer the copy assumes, holds
      // i in 64 bits) is in a register already: its test would cost each round for a narrower one, and
      // stand where the round's exit test stood, the top a rotated loop tests again at its back edge
      // (optimize/rotate-loops.js). The plan is taken without the tests to tell them, and a copy whose
      // test serves nothing is built again without it (and without its way back, where it left nowhere
      // else).
      // (a test whose counter the plan holds in no word drops whatever the plan without it says: that
      // plan is taken only where it tells a test, every solve's memory kept to the compile's end when
      // hosted; and a copy built for its tests alone, none of which stays, is the loop as written)
      const tested = plan ? built.filter(b => b.heads.length) : []
      if (tested.length) {
        let without = null
        if (tested.some(b => b.heads.some(h => holds(plan, h)))) {
          const off = tested.map(b => { const at = b.heads.map(h => h.list.indexOf(h.node)); for (let k = at.length - 1; k >= 0; k--) b.heads[k].list.splice(at[k], 1); return at })
          without = integerPlan(fn, assume, everyLoop())
          tested.forEach((b, j) => b.heads.forEach((h, k) => h.list.splice(off[j][k], 0, h.node)))
        }
        const drop = new Map()
        for (const b of tested) for (const h of b.heads) if (without?.N.has(h.own) || !holds(plan, h)) (drop.get(b) ?? drop.set(b, new Set(b.untested)).get(b)).add(h.name)
        if (drop.size) {
          const fresh = []
          for (const [b, untested] of drop) {
            const k = built.indexOf(b)
            if (b.bare && b.heads.every(h => h.inner || untested.has(h.name))) { undo(b); built.splice(k, 1); continue }
            const again = rebuild(b, plan0, alive, untested, b.exacts)
            if (!again) { built.splice(k, 1); continue }
            built[k] = again
            fresh.push(again)
          }
          plan = last = built.length ? integerPlan(fn, assume, everyLoop()) : null
          settle(fresh)
        }
      }
      // (a head test whose counter the plan holds in no word since, the word tests of a copy built
      // again narrowing less, stays out of the round)
      for (let round = 0; plan && round < 2; round++) {
        let dropped = false
        for (const b of built) for (const h of b.heads) {
          const k = h.list.indexOf(h.node)
          if (k >= 0 && !holds(plan, h)) { h.list.splice(k, 1); dropped = true }
        }
        if (!dropped) break
        plan = last = integerPlan(fn, assume, everyLoop())
      }
      kept = []
      for (const b of built) {
        if (!plan) { undo(b); continue }
        // (a copy built for its head tests, none of which stayed, is the loop as written)
        if (b.bare && !b.heads.some(h => !h.inner && h.list.includes(h.node))) { undo(b); continue }
        let gain = b.reads
        // (an integer the loop as written keeps in the same register is none the copy brings)
        for (const [name, of] of b.own) if (plan.N.has(name) && plan.N.get(name) !== plan0.N.get(of)) gain += Math.max(0, plan.score(name))
        // (an assumed integer the loop writes an integer's conversion to, in an integer register: the conversions
        // stood on the path one round hands the next, where each round waits for them, whatever their count. A
        // counter stepped as a float waits for its sum alone, and is weighed by its uses. So did the product and the
        // sum of a number the round takes a multiple of.)
        if (b.guards.some(g => plan.N.has(g.own) && convertedIn(b.fastLoop, g.own)) || b.heads.some(h => h.by && h.list.includes(h.node) && plan.N.has(h.own))) gain += PLAIN
        // (a loop inside a copy costs its own size alone: the copy around it is
        // there; a copy that tests no read is worth its size for more)
        if (gain < (depth ? 4 : b.reads ? SMALL : PLAIN)) { undo(b); continue }
        for (const g of b.guards) if (!plan.N.has(g.own)) dropGuard(b, g)
        kept.push(b)
      }
      // (a round's head tests leave as one, the conjunction of its counters' ranges)
      for (const b of kept) {
        const rounds = new Map()
        for (const h of b.heads) if (h.list.includes(h.node)) (rounds.get(h.list) ?? rounds.set(h.list, []).get(h.list)).push(h)
        for (const on of rounds.values()) {
          if (on.length < 2) continue
          on[0].node[2] = ['i32.eqz', on.map(h => h.node[2][1]).reduce((x, y) => ['i32.and', x, y])]
          for (const h of on.slice(1)) h.list.splice(h.list.indexOf(h.node), 1)
        }
      }
      // (the plan serves the next level only while nothing has changed since: a dropped entry test
      // leaves the integer it assumed unknown, and the next level asks it again)
      if (kept.length === built.length && last === plan) held = plan
    } else held = plan0
    const next = []
    for (const r of level) {
      const b = kept.find(k => k.r === r)
      next.push(...loopsOf(b ? b.fastLoop : r.loop))
    }
    level = next
  }
  if (left && last) left.plan = last
  return assume.size ? assume : null
}
