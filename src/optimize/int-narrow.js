// Integer registers for integer values.
//
// A number that holds an integer is an f64 wherever its range was unknown when
// its local was typed: an element index `f * 3` may pass 2^31, the difference
// `table[slot] - 1` may fall below -2^31, a counter may start from a
// parameter. Every index it reaches then converts, its remainder divides in
// floating point (`x - trunc(x / 3) * 3`), and a comparison with an element
// converts the element.
//
// Below 2^53 the integers are exact in f64, so a sum, difference or product of
// integers that stays within 2^52 is the same number computed in i64, its
// remainder by a constant is `rem_s`, its quotient under a truncation is
// `div_s`, and a comparison of two such values compares the integers. The pass
// reads each value's interval (optimize/int-range.js), carries an f64 local in
// an i32 or an i64 when every write of it is such an integer, and computes the
// integer form of each expression an integer consumer reads: a truncation, a
// comparison with another integer, a write of a narrowed local. A test the
// intervals decide (the NaN test of an integer, the boxed-value test of a
// number) folds to its answer.
//
// A narrowed local reads through a conversion wherever f64 code reads it, so a
// local narrows only when it removes more conversions than it adds, weighted
// by loop depth, or as many where it is a sum, a difference or a product that
// integers alone read. A value that may be -0 narrows only when nothing can see the
// sign of its zero: every read is an integer consumer's.

import { intRanges, isInt, fitsI32, remainderOf, quotientOf, pure, plainNaN, conditional, KIND, MADE, LIMIT } from './int-range.js'
import { int32 } from '../static.js'
import { simplifyCast } from 'watr/optimize'
import { rewriteBy, immediate, WORDS, LATE } from './rules.js'
import { foldRangeChecks } from './range-tests.js'

const isArr = Array.isArray
const RESULT = n => isArr(n) && n[0] === 'result' ? n[1] : null
const copy = n => Object.assign([], n)
const CMP = { 'f64.eq': 'eq', 'f64.ne': 'ne', 'f64.lt': 'lt_s', 'f64.le': 'le_s', 'f64.gt': 'gt_s', 'f64.ge': 'ge_s' }
const TEST = new Set([...Object.keys(CMP), 'i64.eq', 'i64.ne', 'i32.eq', 'i32.ne', 'i32.eqz', 'i32.lt_s', 'i32.le_s', 'i32.gt_s', 'i32.ge_s', 'i32.lt_u', 'i32.le_u', 'i32.gt_u', 'i32.ge_u'])
// (every comparison answers 0 or 1)
const BOOLEAN = new Set([...TEST, ...['i64.eqz', 'i64.lt_s', 'i64.le_s', 'i64.gt_s', 'i64.ge_s', 'i64.lt_u', 'i64.le_u', 'i64.gt_u', 'i64.ge_u']])
// a comparison, or a block whose value is one
const answersBit = e => isArr(e) && (BOOLEAN.has(e[0]) || e[0] === 'block' && RESULT(e[1]) === 'i32' && answersBit(e[e.length - 1]))
const ARITH = { 'f64.add': 'add', 'f64.sub': 'sub', 'f64.mul': 'mul' }
const ROUND = new Set(['f64.floor', 'f64.ceil', 'f64.trunc', 'f64.nearest'])
const TRUNC = new Set(['i64.trunc_sat_f64_s', 'i32.trunc_sat_f64_s', 'i32.trunc_sat_f64_u'])
const DIVISION = 8   // what a floating division costs beside a conversion
// What a truncation of a value within `v` yields (NaN truncates to 0).
const truncation = v => v && { lo: Math.min(Math.trunc(v.lo), v.nan ? 0 : Infinity), hi: Math.max(Math.trunc(v.hi), v.nan ? 0 : -Infinity), int: true, nz: false, nan: false }

// The value positions of a conditional or a block with a result.
const shape = n => {
  let i = 1
  if (typeof n[i] === 'string') i++
  if (RESULT(n[i]) == null) return null
  const resultAt = i++
  if (n[0] === 'if') {
    const then = n[i + 1], els = n[i + 2]
    if (!isArr(then) || then[0] !== 'then' || then.length < 2 || !isArr(els) || els[0] !== 'else' || els.length < 2) return null
    return { resultAt, arms: [[then, then.length - 1], [els, els.length - 1]] }
  }
  return n[0] === 'block' && n.length > i ? { resultAt, arms: [[n, n.length - 1]] } : null
}
// A NaN constant, a number's or a box's: what a truncation takes to zero.
const nanConst = n => isArr(n) && n[0] === 'f64.const' && (plainNaN(n) || (typeof n[1] === 'number' && Number.isNaN(n[1])) || (typeof n[1] === 'string' && /^[-+]?nan/.test(n[1])))

/** The whole multiple of `name` the value `n` takes (`name * 10 + d`), 0 where it takes none. */
export const multipleOf = (n, name) => {
  if (!isArr(n) || n.length !== 3) return 0
  if (n[0] === 'f64.add' || n[0] === 'f64.sub') return Math.max(multipleOf(n[1], name), multipleOf(n[2], name))
  if (n[0] !== 'f64.mul') return 0
  const k = isArr(n[2]) && n[2][0] === 'f64.const' ? 2 : 1, of = n[3 - k]
  if (!isArr(n[k]) || n[k][0] !== 'f64.const' || !isArr(of) || of[0] !== 'local.get' || of[1] !== name) return 0
  const by = Math.abs(Number(n[k][1]))
  return Number.isInteger(by) && by >= 2 && by <= 65536 ? by : 0
}
// What an integer saves a round that takes a multiple of itself to the next, in conversions: its
// product and sum are the path the rounds wait on, four cycles for a float's eight, where a conversion off
// that path is one operator.
const CHAINED = 8

const declsOf = fn => {
  let bodyStart = 2
  const decls = new Map()
  for (; bodyStart < fn.length; bodyStart++) {
    const d = fn[bodyStart]
    if (!isArr(d) || (d[0] !== 'param' && d[0] !== 'local' && d[0] !== 'result' && d[0] !== 'export' && d[0] !== 'type')) break
    if (d[0] === 'local' && typeof d[1] === 'string' && d[2] === 'f64') decls.set(d[1], d)
  }
  return { bodyStart, decls }
}

/**
 * Which f64 locals of `fn` hold integers, and how their reads are consumed:
 *   facts   the intervals (int-range.js)
 *   N       local → 'i32' | 'i64', the locals worth narrowing
 *   early   the locals of N that hold a truncation taken where they are written
 *   use     (ancestors, read) → 'int' | 'f64' | 'gone'
 * or null when the intervals could not be read. `only` limits the locals
 * considered.
 */
export function integerPlan(fn, assume = null, regions = null) {
  const { bodyStart, decls } = declsOf(fn)
  const facts = intRanges(fn, bodyStart, assume, regions)
  if (!facts) return null
  const { av, writes, reads, loops } = facts
  const at = n => av.get(n) ?? null
  const whole = n => isInt(at(n))

  // The integer-valued locals: every write the walk reached is an integer. A
  // local every read of which is truncated on the spot holds the truncation
  // instead (`early`): the quotient temp of `(x / 3) | 0`.
  const N = new Map(), early = new Set()
  const bounded = v => !!v && (v.lo > v.hi || (v.lo >= -LIMIT && v.hi <= LIMIT))
  // A test the intervals decide reads nothing: it folds to its answer.
  const decided = (chain) => {
    const p = chain[chain.length - 1], t = p?.[0] === 'i64.reinterpret_f64' ? chain[chain.length - 2] : p
    const v = t && at(t)
    return !!v && v.lo === v.hi && TEST.has(t[0]) && pure(t)
  }
  const truncatedOnly = name => (reads.get(name) ?? []).every(([r, chain]) => {
    const p = chain[chain.length - 1]
    if (p && p[1] === r && (p[0] === 'i64.trunc_sat_f64_s' || (p[0] === 'i32.trunc_sat_f64_s' && fitsI32(truncation(at(r)))))) return true
    return r[0] === 'local.get' && decided(chain)
  })
  for (const [name] of decls) {
    const ws = writes.get(name)
    if (!ws?.length) continue
    if (!ws.every(w => whole(w[2]))) {
      if (!ws.every(w => bounded(at(w[2]))) || !reads.get(name)?.length || !truncatedOnly(name)) continue
      early.add(name)
    }
    N.set(name, ws.every(w => fitsI32(truncation(at(w[2])))) ? 'i32' : 'i64')
  }

  // A use inside a loop runs more often: each level weighs four times the one around it.
  const weight = d => 4 ** Math.min(d, 4)
  const depth = chain => weight(chain.reduce((d, p) => d + (p[0] === 'loop'), 0))
  // How an integer reads: what its consumer is, found through the integer
  // operators above it. `int` consumers take the integer form; a `gone` read
  // disappears with its test or with the repeat of a remainder's dividend.
  const use = (chain, node) => {
    if (decided(chain)) return 'gone'
    if (early.has(node[1])) return 'int'
    let child = node
    for (let i = chain.length - 1; i >= 0; i--) {
      const p = chain[i], op = p[0]
      if (TRUNC.has(op)) return 'int'
      if (op in CMP) return whole(p[1] === child ? p[2] : p[1]) && compares(p[1], p[2]) ? 'int' : 'f64'
      if (op === 'local.set' || op === 'local.tee') {
        // (a copy kept of the local is carried as the local is)
        if (p[2] === child && decls.get(p[1])?.copyOf === node[1] && child === node) return 'gone'
        return p[2] === child && N.has(p[1]) ? 'int' : 'f64'
      }
      if (op === 'f64.copysign') {
        if (!remainderOf(p)) return 'f64'
        if (p[2] === child) return 'gone'
        if (!whole(p)) return 'f64'
        child = p
        continue
      }
      if (op === 'f64.sub' && chain[i - 1]?.[0] === 'f64.copysign' && chain[i - 1][1] === p && remainderOf(chain[i - 1])) {
        if (p[1] !== child) return 'gone'   // under the product: a repeat of the dividend
        child = p
        continue
      }
      if (op === 'f64.div') {
        const t = chain[i - 1]
        if (p[1] !== child || !t) return 'f64'
        if (t[0] === 'f64.trunc' && chain[i - 2]?.[0] === 'f64.mul' && chain[i - 3]?.[0] === 'f64.sub' && remainderOf(chain[i - 4])) return 'gone'
        if (!quotientOf(['f64.trunc', p]) || !whole(child)) return 'f64'
        if (TRUNC.has(t[0])) return 'int'
        if (t[0] !== 'f64.trunc' || !whole(t)) return 'f64'
        child = t; i--
        continue
      }
      if ((op in ARITH || op === 'f64.neg' || op === 'f64.abs' || op === 'f64.min' || op === 'f64.max' || ROUND.has(op)) && whole(p)) { child = p; continue }
      if (op === 'select' && p.length === 4 && (p[1] === child || p[2] === child) && whole(p)) { child = p; continue }
      if ((op === 'then' || op === 'else') && p[p.length - 1] === child) { child = p; continue }
      const s = (op === 'if' || op === 'block') && shape(p)
      if (s && p[s.resultAt][1] === 'f64' && whole(p) && s.arms.some(([c]) => c === child || c[c.length - 1] === child)) { child = p; continue }
      return 'f64'
    }
    return 'f64'
  }
  // What the integer form of a value does to its conversions: `gain` counts
  // the ones it removes (an integer converted to f64, a floating division as
  // several), `cost` the truncations it adds (a value that stays f64), `held`
  // the narrowed locals it reads, which the f64 form would convert.
  const tally = (v, t = { gain: 0, cost: 0, held: 0 }) => {
    if (!isArr(v)) return t
    const op = v[0]
    if (op === 'f64.const') return t
    if (op === 'f64.convert_i32_s' || op === 'f64.convert_i32_u' || op === 'f64.convert_i64_s') { t.gain++; return t }
    if (op === 'local.get') { if (N.has(v[1])) t.held++; else t.cost++; return t }
    if (op === 'local.tee') { if (N.has(v[1])) { t.held++; return tally(v[2], t) } t.cost++; return t }
    const q = quotientOf(v)
    if (q && whole(q.x)) { t.gain += DIVISION; return tally(q.x, t) }
    if (!whole(v)) { t.cost++; return t }
    const r = remainderOf(v)
    if (r && whole(r.x)) { t.gain += DIVISION; return tally(r.x, t) }
    if (op in ARITH || op === 'f64.min' || op === 'f64.max') return whole(v[1]) && whole(v[2]) ? tally(v[2], tally(v[1], t)) : (t.cost++, t)
    if (op === 'f64.neg' || op === 'f64.abs' || ROUND.has(op)) return whole(v[1]) ? tally(v[1], t) : (t.cost++, t)
    if (op === 'select' && v.length === 4) {
      // (one the intervals decide is the operand it takes)
      const c = at(v[3])
      if (c && c.lo === c.hi && pure(v[3]) && pure(c.lo ? v[2] : v[1])) return tally(c.lo ? v[1] : v[2], t)
      return whole(v[1]) && whole(v[2]) ? tally(v[2], tally(v[1], t)) : (t.cost++, t)
    }
    // (a conditional the intervals decide is the arm it takes: the rewrite keeps that arm alone)
    if (op === 'if') {
      const { test, then, otherwise } = conditional(v), c = test && at(test)
      if (c && !c.of && c.lo === c.hi) {
        const arm = c.lo ? then : otherwise, value = arm?.length > 1 ? arm[arm.length - 1] : null
        if (isArr(value) && whole(value)) return tally(value, t)
      }
    }
    const s = (op === 'if' || op === 'block') && shape(v)
    if (s && v[s.resultAt][1] === 'f64' && s.arms.every(([c, k]) => whole(c[k]))) { for (const [c, k] of s.arms) tally(c[k], t); return t }
    t.cost++
    return t
  }
  // A comparison of integers takes their integer form where it truncates fewer
  // operands than it spares conversions: an operand that stays f64 truncates,
  // several instructions where its range is unknown, where the f64 form
  // converts a word in one (`c < n`, c an f64 counter, n a word: `c < f64(n)`).
  const compares = (a, b) => { const t = tally(b, tally(a)); return t.cost < t.gain + t.held }
  // What an early truncation holds: the quotient of a division by a constant
  // is a value of its own, any other fraction truncates where it is written.
  const held = v => whole(v) ? v : v[0] === 'f64.div' && quotientOf(['f64.trunc', v]) && whole(v[1]) ? ['f64.trunc', v] : v
  const zero = name => !early.has(name) && writes.get(name).some(w => at(w[2]).nz)
  const score = name => {
    let n = 0, floats = false
    // a narrowed local a write reads converts unless this one narrows too
    // (a copy made where a read leaves a specialized loop runs once: it
    // counts for the sign of a zero it would show, not for its conversion)
    for (const w of writes.get(name)) { if (w.cold) continue; const t = tally(held(w[2])); n += (t.gain + t.held - t.cost + (loops.get(w) && multipleOf(w[2], name) ? CHAINED : 0)) * weight(loops.get(w) ?? 0) }
    for (const [r, chain] of reads.get(name) ?? []) {
      const u = use(chain, r)
      if (r.cold) { if (u === 'f64') floats = true; continue }
      if (u === 'f64') { n -= depth(chain); floats = true } else if (u === 'int') n += depth(chain)
    }
    if (floats && zero(name)) return -Infinity
    // (as many conversions either way, every read an integer's: the sum itself takes a cycle there, three or four in f64)
    return n === 0 && !floats && writes.get(name).some(w => !w.cold && w[2]?.[0] in ARITH) ? 1 : n
  }
  for (let changed = true; changed;) {
    changed = false
    for (const [name] of N) {
      if (score(name) > 0) continue
      N.delete(name)
      early.delete(name)
      changed = true
    }
  }
  // A copy of a narrowed local (the value a specialized loop keeps of it at the
  // top of an iteration) is carried as the local is.
  for (const [name, d] of decls) if (d.copyOf != null && N.has(d.copyOf) && !early.has(d.copyOf) && writes.get(name)?.every(w => w[2][0] === 'local.get' && w[2][1] === d.copyOf)) N.set(name, N.get(d.copyOf))
  return { bodyStart, decls, facts, N, early, use, tally, compares, held, score, at, whole }
}

/** Carry the integer-valued f64 locals of `fn` in integer registers. `assume`
 *  is the entry facts of specialized loops (int-range.js). `expand` permits
 *  integer clamps in place of compact saturating conversions. Returns whether
 *  the function changed. */
// The same read twice: one node, or two reads of one local.
const sameRead = (p, q) => p === q || (Array.isArray(p) && Array.isArray(q) && p[0] === 'local.get' && q[0] === 'local.get' && p[1] === q[1])

/** `words`, how a truncation keeps its word: 'wide' (`i64.trunc_sat_f64_s`, then
 *  its low word), 'narrow' (`i32.trunc_sat_f64_s` where the value is within the
 *  word) or 'add' (also: a value within ±2^51 that is no NaN, its truncation
 *  plus 1.5·2^52 read as bits — no conversion instruction at all). */
// A wrapped sum, difference or product of extended words is the word operation,
// exact modulo 2^32 (`avail & -avail` negates in the word): the i32 node, or null.
const WRAPPED_WORD_OPS = new Map([['i64.add', 'i32.add'], ['i64.sub', 'i32.sub'], ['i64.mul', 'i32.mul']])
const wrappedWordOp = (node, rewrite = (x) => x) => {
  if (!Array.isArray(node) || !WRAPPED_WORD_OPS.has(node[0]) || node.length !== 3) return null
  const word = (x) => x?.[0] === 'i64.extend_i32_s' ? rewrite(x[1]) : x?.[0] === 'i64.const' && Number.isInteger(Number(x[1])) && Math.abs(Number(x[1])) <= 0x7fffffff ? ['i32.const', Number(x[1])] : null
  const a = word(node[1]), b = a && word(node[2])
  return a && b ? [WRAPPED_WORD_OPS.get(node[0]), a, b] : null
}
/** Every wrapped word operation of a module's functions folded to the word
 *  operation, a tee of a wide temporary read nowhere else dropped on the way
 *  (the saturation's temporary, whose test the interval removed). */
// A word converted to a Number and rounded back to its int32 (the 2^52 + 2^51 addend's
// low word, optimize/to-int32.js) is the word: `x`'s own bits, signed or unsigned. So is one
// with whole literals added on the way (`q[f] - 1`), or folded into the addend or into the bias
// taken off its bits: every sum of a word and a literal within the word is exact, and its
// integer is the word's plus the literal.
const ROUNDER = 6755399441055744, BIAS = 0x4338000000000000n
const converted = (n) => n?.[0] === 'f64.trunc' ? converted(n[1]) : n?.[0] === 'f64.convert_i32_s' || n?.[0] === 'f64.convert_i32_u' ? n : null
const wholeLit = (n) => {
  const v = n?.[0] === 'f64.const' ? immediate('f64.const', n[1]) : null
  return Number.isSafeInteger(v) ? v : null
}
// ([the conversion, what is added to it] of the Number whose bits `n` reads past the addend, `off`
// taken off after; each literal within a word, so no sum on the way rounds)
const small = (k) => Math.abs(k) <= 0x7fffffff
const rounded = (n, off = 0) => {
  if (n?.[0] !== 'i64.reinterpret_f64' || n[1]?.[0] !== 'f64.add') return null
  const top = wholeLit(n[1][2])
  if (top === null || !small(top - ROUNDER) || !small(off)) return null
  let x = n[1][1], k = top - ROUNDER + off
  for (let by; (x?.[0] === 'f64.add' || x?.[0] === 'f64.sub') && (by = wholeLit(x[2])) !== null && small(by); x = x[1]) k += x[0] === 'f64.add' ? by : -by
  const c = converted(x)
  return c && small(k) ? [c, k] : null
}
const roundedWord = (n) => {
  const r = rounded(n)
  return r && (r[1] === 0 ? r[0][1] : ['i32.add', r[0][1], ['i32.const', r[1]]])
}
// (the rounded bits less the addend's: the word's integer in i64)
const roundedWide = (n) => {
  if (n?.[0] !== 'i64.sub' || n[1]?.[0] !== 'i64.reinterpret_f64' || n[2]?.[0] !== 'i64.const') return null
  const bias = immediate('i64.const', n[2][1]), r = bias !== null && rounded(n[1], Number(BIAS - bias))
  if (!r) return null
  const word = [r[0][0] === 'f64.convert_i32_u' ? 'i64.extend_i32_u' : 'i64.extend_i32_s', r[0][1]]
  return r[1] === 0 ? word : ['i64.add', word, ['i64.const', r[1]]]
}
export function foldWrappedWords(module, late = false) {
  if (!Array.isArray(module)) return module
  for (const fn of module) {
    if (!Array.isArray(fn) || fn[0] !== 'func') continue
    // (a tee is a store: with no get of its local anywhere, each is a pass-through)
    const got = new Set()
    const census = (n) => { if (!Array.isArray(n)) return; if (n[0] === 'local.get' && typeof n[1] === 'string') got.add(n[1]); for (let i = 1; i < n.length; i++) census(n[i]) }
    census(fn)
    const fold = (n) => {
      if (!Array.isArray(n)) return n
      for (let i = 1; i < n.length; i++) n[i] = fold(n[i])
      // (a word rounded back stored as a word: the low word of the i64 is the word; truncated, a word is itself)
      if (n[0] === 'i64.store32') { const w = roundedWord(n[n.length - 1]); if (w) return ['i32.store', ...n.slice(1, -1), w] }
      // (a literal word converted is the literal Number: the table's rows, optimize/rules.js; a word truncated
      // is itself, watr's)
      const r = rewriteBy(WORDS, n) ?? (late ? rewriteBy(LATE, n) : null) ?? simplifyCast(n)
      if (r) return r
      if (n[0] === 'i64.sub') return roundedWide(n) ?? n
      if (n[0] !== 'i32.wrap_i64') return n
      let x = n[1]
      if (x?.[0] === 'local.tee' && !got.has(x[1])) x = x[2]
      return roundedWord(x) ?? wrappedWordOp(x) ?? n
    }
    for (let i = 1; i < fn.length; i++) fn[i] = fold(fn[i])
  }
  return module
}

/** A flag in an f64 local, written small integer literals alone and read only against
 *  literals (the inliner's `done`, a found/seen mark): an i32 local, its tests integer
 *  comparisons; a read elsewhere converts the word. A read before every write on its
 *  path keeps the local (zero is the same number either way, but the rule is one). */
const FLAG_CMP = { 'f64.eq': 'i32.eq', 'f64.ne': 'i32.ne', 'f64.lt': 'i32.lt_s', 'f64.le': 'i32.le_s', 'f64.gt': 'i32.gt_s', 'f64.ge': 'i32.ge_s' }
// The arms around a node, a chain up to the root (null), one link per arm entered and shared
// by everything under it (the hosted compiler frees nothing within a compile: no copies).
// A write's arms are a prefix of a read's when the write's link is on the read's chain.
const ARMS = new Set(['then', 'else', 'loop', 'block'])
const armsOf = (n, arms) => Array.isArray(n) && ARMS.has(n[0]) ? { up: arms } : arms
// The links a local is written at are a set, and a read walks its own chain up
// through it: the writes of a local in each of thousands of arms (a guard list)
// were a list each later write and read walked, quadratic in the arms.
const note = (written, l, arms) => { let ws = written.get(l); if (!ws) written.set(l, ws = new Set()); if (!writtenBefore(written, l, arms)) ws.add(arms) }
const writtenBefore = (written, l, arms) => {
  const ws = written.get(l)
  if (!ws) return false
  for (let a = arms; a; a = a.up) if (ws.has(a)) return true
  return ws.has(null)
}
const f64Decls = (fn, decls, params) => {
  let any = false
  for (const d of fn) if (Array.isArray(d) && (d[0] === 'local' || d[0] === 'param') && typeof d[1] === 'string') { decls.set(d[1], d); if (d[0] === 'param') params.add(d[1]); if (d[2] === 'f64') any = true }
  return any
}
const smallLit = (n) => n?.[0] === 'f64.const' && Number.isInteger(Number(n[1])) && Math.abs(Number(n[1])) <= 0x7fffffff && !Object.is(Number(n[1]), -0) ? Number(n[1]) : null
export function narrowFlagLocals(fn) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return false
  const decls = new Map(), params = new Set()
  if (!f64Decls(fn, decls, params)) return false
  const flags = new Set(), bad = new Set(), written = new Map()
  // (a read in arithmetic would convert the word: every read is a comparison against a literal)
  const compared = (parent) => parent && FLAG_CMP[parent[0]] && parent.length === 3 && (smallLit(parent[1]) != null || smallLit(parent[2]) != null)
  const census = (n, arms, parent) => {
    if (!Array.isArray(n)) return
    const op = n[0], l = n[1]
    if ((op === 'local.set' || op === 'local.tee') && typeof l === 'string' && decls.get(l)?.[2] === 'f64') {
      // (the value first: a write inside it is a write too)
      census(n[2], arms, n)
      if (smallLit(n[2]) == null || params.has(l) || op === 'local.tee') bad.add(l); else flags.add(l)
      note(written, l, arms)
      return
    }
    if (op === 'local.get' && typeof l === 'string' && decls.get(l)?.[2] === 'f64' && (!compared(parent) || !writtenBefore(written, l, arms))) bad.add(l)
    for (let i = 1; i < n.length; i++) census(n[i], armsOf(n[i], arms), n)
  }
  census(fn, null, null)
  const chosen = new Set([...flags].filter(l => !bad.has(l)))
  if (!chosen.size) return false
  const rw = (n) => {
    if (!Array.isArray(n)) return n
    const op = n[0]
    if (FLAG_CMP[op] && n.length === 3) {
      const [, a, b] = n
      if (a?.[0] === 'local.get' && chosen.has(a[1]) && smallLit(b) != null) return [FLAG_CMP[op], a, ['i32.const', smallLit(b)]]
      if (b?.[0] === 'local.get' && chosen.has(b[1]) && smallLit(a) != null) return [FLAG_CMP[op], ['i32.const', smallLit(a)], b]
    }
    if (op === 'local.set' && chosen.has(n[1])) return ['local.set', n[1], ['i32.const', smallLit(n[2])]]
    if (op === 'local.tee' && chosen.has(n[1])) return ['f64.convert_i32_s', ['local.tee', n[1], ['i32.const', smallLit(n[2])]]]
    if (op === 'local.get' && chosen.has(n[1])) return ['f64.convert_i32_s', n]
    for (let i = 1; i < n.length; i++) n[i] = rw(n[i])
    return n
  }
  for (let i = 1; i < fn.length; i++) fn[i] = rw(fn[i])
  for (const l of chosen) decls.get(l)[2] = 'i32'
  return true
}

/** A pointer boxed into an f64 local the function reads mostly unboxed (a record of
 *  several shapes held by an inlined parameter, read field by field): the local holds
 *  the pointer, an i32; each unbox is the local itself, each other read boxes it again
 *  with the one tag every write boxed it with. A read no write of the local comes
 *  before on every path keeps the local as it is (the box of a zero is not a zero).
 *  A box the function reads only as bits (an unbox, a tag test), written from loads
 *  or boxes of several tags (an element of a list of records): the local holds the
 *  bits, an i64, a load of them where it was a load of the Number. */
const boxed = (n) => {
  if (n?.[0] !== 'f64.reinterpret_i64' || n[1]?.[0] !== 'i64.or' || n[1].length !== 3) return null
  const [, a, b] = n[1]
  if (a?.[0] === 'i64.const' && b?.[0] === 'i64.extend_i32_u') return [String(a[1]), b[1]]
  if (b?.[0] === 'i64.const' && a?.[0] === 'i64.extend_i32_u') return [String(b[1]), a[1]]
  return null
}
// (the value a pattern's assignment leaves, `(drop (local.get $x))`: no read)
const unread = (n) => n[0] === 'drop' && n[1]?.[0] === 'local.get'
export function narrowBoxedLocals(fn) {
  if (!Array.isArray(fn) || fn[0] !== 'func') return false
  const decls = new Map(), params = new Set()
  if (!f64Decls(fn, decls, params)) return false
  // every write a box of one tag; every read after a write on its path (the arms around the write a prefix of the read's)
  const tags = new Map(), bad = new Set(), written = new Map()
  // (a read as a Number, boxed again, would cost what the unboxes save: every read is an unbox or a tag test)
  const census = (n, arms, parent) => {
    if (!Array.isArray(n) || unread(n)) return
    const op = n[0], l = n[1]
    if ((op === 'local.set' || op === 'local.tee') && typeof l === 'string' && decls.get(l)?.[2] === 'f64') {
      census(n[2], arms, n)
      const b = boxed(n[2])
      if (!b || params.has(l) || (tags.has(l) && tags.get(l) !== b[0]) || (op === 'local.tee' && parent?.[0] !== 'i64.reinterpret_f64')) bad.add(l); else tags.set(l, b[0])
      note(written, l, arms)
      return
    }
    if (op === 'local.get' && typeof l === 'string' && decls.get(l)?.[2] === 'f64' && (parent?.[0] !== 'i64.reinterpret_f64' || !writtenBefore(written, l, arms))) bad.add(l)
    for (let i = 1; i < n.length; i++) census(n[i], armsOf(n[i], arms), n)
  }
  census(fn, null, null)
  const chosen = new Set([...tags.keys()].filter(l => !bad.has(l)))
  // (the bits: every read of the local is through `i64.reinterpret_f64`, its writes any Number; or is the
  // whole value written to a local held so too, a receiver's copy for a compound store among them, where
  // some write of the local is a load or a box's bits, an integer's once the local holds bits: a copy of
  // a call's result held so only moves the one reinterpretation from the copy to the write)
  const reads = new Map(), bits = new Set()
  const open = (l) => typeof l === 'string' && decls.get(l)?.[2] === 'f64' && !params.has(l) && !chosen.has(l)
  const of = (l) => reads.get(l) ?? reads.set(l, { bits: 0, other: 0, into: null, written: false, loaded: false }).get(l)
  const walkReads = (n, parent) => {
    if (!Array.isArray(n) || unread(n)) return
    if (n[0] === 'local.get' && open(n[1])) {
      const r = of(n[1])
      if (parent?.[0] === 'i64.reinterpret_f64') r.bits++
      else if ((parent?.[0] === 'local.set' || parent?.[0] === 'local.tee') && parent[2] === n && open(parent[1]) && parent[1] !== n[1]) (r.into ||= new Set()).add(parent[1])
      else r.other++
    }
    // (a write of a value on the stack, `(local.set $x)` after its value: no value to hold as bits)
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && open(n[1])) {
      const r = of(n[1])
      if (n.length < 3) r.other++
      else { r.written = true; if (n[2]?.[0] === 'f64.load' || n[2]?.[0] === 'f64.reinterpret_i64') r.loaded = true }
    }
    for (let i = 1; i < n.length; i++) walkReads(n[i], n)
  }
  walkReads(fn, null)
  // (a copy is free where its target is held as bits, and worth holding where some copy of it is read as bits)
  const held = new Set()
  for (const [l, r] of reads) if (r.written && !r.other && (r.into ? r.loaded : r.bits)) held.add(l)
  for (let moved = true; moved;) {
    moved = false
    for (const l of [...held]) { const r = reads.get(l); if (r.into && [...r.into].some(t => !held.has(t))) { held.delete(l); moved = true } }
  }
  for (let moved = true; moved;) {
    moved = false
    for (const l of held) if (!bits.has(l)) { const r = reads.get(l); if (r.bits || (r.into && [...r.into].some(t => bits.has(t)))) { bits.add(l); moved = true } }
  }
  if (!chosen.size && !bits.size) return false
  const box = (l, inner) => ['f64.reinterpret_i64', ['i64.or', ['i64.const', tags.get(l)], ['i64.extend_i32_u', inner]]]
  const asBits = (v) => v?.[0] === 'f64.reinterpret_i64' ? v[1] : v?.[0] === 'f64.load' ? ['i64.load', ...v.slice(1)] : ['i64.reinterpret_f64', v]
  const rw = (n) => {
    if (!Array.isArray(n)) return n
    const op = n[0]
    if (op === 'i32.wrap_i64' && n[1]?.[0] === 'i64.reinterpret_f64') {
      const x = n[1][1]
      if (x?.[0] === 'local.get' && chosen.has(x[1])) return x
      if (x?.[0] === 'local.tee' && chosen.has(x[1])) return ['local.tee', x[1], rw(boxed(x[2])[1])]
    }
    if (op === 'i64.reinterpret_f64') {
      const x = n[1]
      if (x?.[0] === 'local.get' && chosen.has(x[1])) return ['i64.or', ['i64.const', tags.get(x[1])], ['i64.extend_i32_u', x]]
      if (x?.[0] === 'local.tee' && chosen.has(x[1])) return ['i64.or', ['i64.const', tags.get(x[1])], ['i64.extend_i32_u', ['local.tee', x[1], rw(boxed(x[2])[1])]]]
    }
    if (op === 'local.set' && chosen.has(n[1])) return ['local.set', n[1], rw(boxed(n[2])[1])]
    if (op === 'local.tee' && chosen.has(n[1])) return box(n[1], ['local.tee', n[1], rw(boxed(n[2])[1])])
    if (op === 'local.get' && chosen.has(n[1])) return box(n[1], n)
    if (op === 'i64.reinterpret_f64' && n[1]?.[0] === 'local.get' && bits.has(n[1][1])) return n[1]
    if (op === 'i64.reinterpret_f64' && n[1]?.[0] === 'local.tee' && bits.has(n[1][1])) return ['local.tee', n[1][1], asBits(rw(n[1][2]))]
    if (op === 'local.set' && bits.has(n[1])) return ['local.set', n[1], asBits(rw(n[2]))]
    if (op === 'local.tee' && bits.has(n[1])) return ['f64.reinterpret_i64', ['local.tee', n[1], asBits(rw(n[2]))]]
    if (op === 'local.get' && bits.has(n[1])) return ['f64.reinterpret_i64', n]
    for (let i = 1; i < n.length; i++) n[i] = rw(n[i])
    return n
  }
  for (let i = 1; i < fn.length; i++) fn[i] = rw(fn[i])
  for (const l of chosen) decls.get(l)[2] = 'i32'
  for (const l of bits) decls.get(l)[2] = 'i64'
  return true
}

// Within ±2^51 and no NaN, the truncation plus 1.5·2^52 holds the integer in its
// low bits, exactly: the integer of `node`, an integer there, in its word or its 64
// bits, with no conversion at all.
const NEAR = 2 ** 51
const added = (node, w) => {
  const bits = ['i64.reinterpret_f64', ['f64.add', node, ['f64.const', 6755399441055744]]]
  return w === 'i64' ? ['i64.sub', bits, ['i64.const', BIAS]] : ['i32.wrap_i64', bits]
}

// What the emitter proved of the number a truncation `t` converts, one read off
// memory, where the intervals know nothing of a load: `wordOf` on the truncation, an
// integer of one signed word (module/array.js, a dense array of words; module/core.js,
// a field every write of which is one); `numHull` on the operand, a Number within the
// hull, and where `raw` a missing element's box besides, a NaN (ir/numeric.js hullWord).
const WORD = { lo: -(2 ** 31), hi: 2 ** 31 - 1, int: true, nan: false }
const provenOf = (t, x) => t.wordOf != null ? WORD
  : isArr(x) && x.numHull ? { lo: x.numHull.lo, hi: x.numHull.hi, int: x.numHull.int, nan: x.numHull.raw != null } : null
/** `t`, a truncation of a number read off memory the emitter bounded, in the form
 *  `words` gives it, its operand rewritten by `F`; null where `t` is none, or where
 *  its own saturation could fire inside the bound (a position's truncation keeps it).
 *  Under 'add', within ±2^51: the truncation plus 1.5·2^52 read as bits, no conversion
 *  and no test; where the number may be a missing value, a NaN, that sum's exponent
 *  tested, the NaN's arm 0, as every truncation takes it (`temp`: an i64 local). An
 *  element that may be missing and is no integer keeps the 64-bit truncation, which
 *  takes the NaN to 0 itself, and the tail keeps it (to-int32.js): the tested sum
 *  over its rounding put a rounding, an add and the test on the word's path, where
 *  that truncation is one conversion, and on the M4 an index array of such elements
 *  (bench/polytri at speed) ran 1.04 times the 32-bit truncation's time, the 64-bit
 *  truncation 0.94, the same array summed with no rounding 1.00.
 *  Otherwise the truncation the level keeps: the 32-bit one under 'narrow', else the
 *  low word of the 64-bit one (bench/lowering.mjs: on x64 V8 the 32-bit one is the
 *  dearest where its number outlives it, on arm64 the 64-bit one is the cheaper). */
const provenForm = (t, words, temp, F) => {
  const op = t[0], wide = op === 'i32.wrap_i64' && isArr(t[1]) && t[1][0] === 'i64.trunc_sat_f64_s'
  if (!wide && op !== 'i32.trunc_sat_f64_s' && op !== 'i64.trunc_sat_f64_s' || t.length !== 2) return null
  const x = wide ? t[1][1] : t[1], v = provenOf(t, x)
  if (!v || (op === 'i32.trunc_sat_f64_s' ? !fitsI32(truncation(v)) : !(v.lo > -(2 ** 63) && v.hi < 2 ** 63))) return null
  const w = op === 'i64.trunc_sat_f64_s' ? 'i64' : 'i32', node = F(x)
  if (words === 'add' && v.lo > -NEAR && v.hi < NEAR && (v.int || !v.nan)) {
    const s = v.int ? node : ['f64.trunc', node]
    if (!v.nan) return added(s, w)
    const b = temp('i64'), bits = ['local.tee', b, ['i64.reinterpret_f64', ['f64.add', s, ['f64.const', 6755399441055744]]]]
    return ['select', w === 'i64' ? ['i64.sub', bits, ['i64.const', BIAS]] : ['i32.wrap_i64', bits], [w + '.const', 0],
      ['i64.eq', ['i64.shr_u', ['local.get', b], ['i64.const', 52]], ['i64.const', 0x433]]]
  }
  if (w === 'i64') return ['i64.trunc_sat_f64_s', node]
  return words === 'narrow' && fitsI32(truncation(v)) ? ['i32.trunc_sat_f64_s', node] : ['i32.wrap_i64', ['i64.trunc_sat_f64_s', node]]
}
// A function's temporaries of the integer forms, `$__in<k>` past those it declares.
const tempsOf = (fn, bodyStart) => {
  let next = 0
  for (let i = 2; i < bodyStart; i++) {
    const m = isArr(fn[i]) && typeof fn[i][1] === 'string' && /^\$__in(\d+)$/.exec(fn[i][1])
    if (m) next = Math.max(next, +m[1] + 1)
  }
  const temps = []
  return { temps, temp: type => { const name = `$__in${next++}`; temps.push(['local', name, type]); return name } }
}
// A function the intervals could not read (int-range.js: a `try`, a branch to a label
// it does not know): its words read off memory take the level's form all the same.
const provenWords = (fn, words) => {
  const { bodyStart } = declsOf(fn), { temps, temp } = tempsOf(fn, bodyStart)
  let did = false
  const walk = n => {
    if (!isArr(n)) return n
    const p = provenForm(n, words, temp, walk)
    if (p) { did = true; return p }
    for (let i = 1; i < n.length; i++) n[i] = walk(n[i])
    return n
  }
  for (let i = bodyStart; i < fn.length; i++) fn[i] = walk(fn[i])
  if (temps.length) fn.splice(bodyStart, 0, ...temps)
  return did
}

export function narrowInts(fn, assume = null, expand = true, words = 'wide', known = null) {
  if (!isArr(fn) || fn[0] !== 'func') return false
  // (`known`: the plan of this function and `assume` as they stand, read by the pass before)
  const plan = known ?? integerPlan(fn, assume)
  if (!plan) return provenWords(fn, words)
  const { bodyStart, decls, facts, N, early, tally, compares, held, at, whole } = plan
  const { av } = facts

  // Temporaries of the integer forms (the two operands of a minimum).
  const { temps, temp } = tempsOf(fn, bodyStart)
  let did = false

  const widthOf = (...es) => es.every(e => fitsI32(at(e))) ? 'i32' : 'i64'
  const as = (node, from, to) => from === to ? node : to === 'i64' ? ['i64.extend_i32_s', node] : wrappedWordOp(node) ?? ['i32.wrap_i64', node]
  const konst = (c, w) => w === 'i32' ? ['i32.const', int32(c)] : ['i64.const', String(Math.trunc(Number(c)) + 0)]   // (a fraction where every read truncates)
  // The truncation of `node` in width `w`, `of` its value before rewriting: the
  // conversion the value's interval admits (V8 prices them by architecture,
  // bench/lowering.mjs), the add (above) within ±2^51 and no NaN.
  const truncated = (node, w, of = node) => {
    const v = at(of)
    if (words === 'add' && v && !v.nan && v.lo > -(2 ** 51) && v.hi < 2 ** 51) return added(whole(of) ? node : ['f64.trunc', node], w)
    if (w === 'i64') return ['i64.trunc_sat_f64_s', node]
    return words !== 'wide' && fitsI32(truncation(v)) ? ['i32.trunc_sat_f64_s', node] : ['i32.wrap_i64', ['i64.trunc_sat_f64_s', node]]
  }
  const divisor = (x, k) => widthOf(x) === 'i32' && Math.abs(k) < 2 ** 31 ? 'i32' : 'i64'
  const answered = n => { const c = at(n); return c && c.lo === c.hi && pure(n) ? c.lo : null }
  // A checked key's integer (emit/dispatch.js emitIndex): `w = trunc(t)`,
  // the only write of w, right after the only write of t. Nothing runs between
  // the two and both start at zero, so w is t's truncation wherever it is read:
  // w → the read of t its write truncates.
  const truncOf = new Map()
  const once = name => facts.writes.get(name)?.length === 1
  const pairs = (n, from) => {
    for (let i = from; i < n.length; i++) {
      const a = n[i], b = n[i + 1]
      if (!isArr(a)) continue
      pairs(a, 1)
      if (a[0] !== 'local.set' || !isArr(b) || b[0] !== 'local.set' || !isArr(b[2]) || b[2][0] !== 'i64.trunc_sat_f64_s') continue
      const read = b[2][1]
      if (isArr(read) && read[0] === 'local.get' && read[1] === a[1] && once(a[1]) && once(b[1])) truncOf.set(b[1], read)
    }
  }
  pairs(fn, bodyStart)
  // w's word where t is an integer of the word, not negative: t's own where t
  // narrows to one, else w's low word.
  const truncWord = n => {
    const read = isArr(n) && n[0] === 'local.get' ? truncOf.get(n[1]) : null, v = read && at(read)
    if (!v || !whole(read) || v.lo < 0 || !fitsI32(v)) return null
    return N.get(read[1]) === 'i32' ? ['local.get', read[1]] : ['i32.wrap_i64', n]
  }

  // What a write of a narrowed local gives it (a local every read truncates holds the truncation: a NaN written there is its zero).
  const written = n => early.has(n[1]) ? I(held(n[2]), N.get(n[1]), true) : I(n[2], N.get(n[1]))
  /** The integer form of `e` in width `w`: the value when it fits, its low
   *  word otherwise (sums and products keep the low word). `e` is an integer
   *  within 2^52; under a truncation (`zero`) it may also be a conditional
   *  with a NaN arm, which truncates to 0. */
  const I = (e, w, zero = false) => {
    const op = e[0]
    if (op === 'f64.const') return zero && nanConst(e) ? konst(0, w) : konst(e[1], w)
    if (op === 'f64.convert_i32_s') return as(F(e[1]), 'i32', w)
    if (op === 'f64.convert_i32_u') return w === 'i32' ? F(e[1]) : ['i64.extend_i32_u', F(e[1])]
    if (op === 'f64.convert_i64_s') return as(F(e[1]), 'i64', w)
    if (op === 'local.get') return N.has(e[1]) ? as(e, N.get(e[1]), w) : truncated(e, w)
    if (op === 'local.tee') {
      if (!N.has(e[1])) return truncated(F(e), w, e)
      const t = copy(e)
      t[2] = written(e)
      return as(t, N.get(e[1]), w)
    }
    if (op === 'select' && e.length === 4) {
      const c = answered(e[3])
      if (c != null && pure(c ? e[2] : e[1])) return I(c ? e[1] : e[2], w, zero)
      if ([e[1], e[2]].every(a => whole(a) || (zero && nanConst(a)))) return ['select', I(e[1], w, zero), I(e[2], w, zero), F(e[3])]
      return truncated(F(e), w, e)
    }
    const s = (op === 'if' || op === 'block') && shape(e)
    if (s && op === 'if' && e[s.resultAt][1] === 'f64') {
      const arm = armOf(e), v = arm && arm[arm.length - 1]
      if (v && (whole(v) || zero && (nanConst(v) || integral(v)))) { const out = taken(e, arm, x => I(x, w, zero)); out[s.resultAt] = ['result', w]; return out }
    }
    if (s && e[s.resultAt][1] === 'f64' && s.arms.every(([c, k]) => whole(c[k]) || (zero && (nanConst(c[k]) || integral(c[k]))))) return retype(e, s, w, zero)
    const q = quotientOf(e)
    if (q && whole(q.x)) { const x = divisor(q.x, q.k); return as([x + '.div_s', I(q.x, x), konst(q.k, x)], x, w) }
    if (!whole(e)) return truncated(F(e), w, e)
    // `i++` as a value, written as the step taken back: the local as it was,
    // stepped behind it.
    const p = stepped(e)
    if (p) {
      const x = N.get(p.name), t = temp(x)
      return as(['block', ['result', x], ['local.set', p.name, [x + '.add', ['local.tee', t, ['local.get', p.name]], konst(p.by, x)]], ['local.get', t]], x, w)
    }
    const r = remainderOf(e)
    if (r && whole(r.x) && r.again.every(pure)) { const x = divisor(r.x, r.k); return as([x + '.rem_s', I(r.x, x), konst(r.k, x)], x, w) }
    if (op in ARITH) return whole(e[1]) && whole(e[2]) ? [w + '.' + ARITH[op], I(e[1], w), I(e[2], w)] : truncated(F(e), w, e)
    if (ROUND.has(op)) return whole(e[1]) ? I(e[1], w) : truncated(F(e), w, e)
    if (op === 'f64.neg' && whole(e[1])) return [w + '.sub', konst(0, w), I(e[1], w)]
    if (op === 'f64.abs' && whole(e[1])) {
      // a word's magnitude is its own low word, 2^31 among them
      const x = widthOf(e[1]) === 'i32' ? w : 'i64', t = temp(x)
      return as(['select', ['local.tee', t, I(e[1], x)], [x + '.sub', konst(0, x), ['local.get', t]], [x + '.ge_s', ['local.get', t], konst(0, x)]], x, w)
    }
    if ((op === 'f64.min' || op === 'f64.max') && whole(e[1]) && whole(e[2])) {
      const x = widthOf(e[1], e[2]), a = temp(x), b = temp(x)
      return as(['select', ['local.tee', a, I(e[1], x)], ['local.tee', b, I(e[2], x)],
        [x + (op === 'f64.min' ? '.lt_s' : '.gt_s'), ['local.get', a], ['local.get', b]]], x, w)
    }
    return truncated(F(e), w, e)
  }
  // The arm a conditional takes where the intervals decide its test (null: it has none there), undefined where
  // they do not.
  const armOf = n => {
    const { test, then, otherwise } = conditional(n), v = test && at(test)
    return v && v.lo === v.hi && !v.of && (!then || then[0] === 'then') && (!otherwise || otherwise[0] === 'else') ? v.lo ? then : otherwise : undefined
  }
  // Such a conditional is that arm, after what the test does on its way (a local it sets), its value by `value`.
  const taken = (n, arm, value) => {
    const { test } = conditional(n), out = ['block']
    for (let i = 1; n[i] !== test; i++) out.push(n[i])   // its label, its result
    if (!pure(test)) out.push(['drop', F(test)])
    if (arm) for (let i = 1; i < arm.length; i++) out.push((i === arm.length - 1 ? value : F)(arm[i]))
    did = true
    return out
  }
  // `(x = x + k) - k` over a narrowed local, k a constant: { name, by }.
  const stepped = e => {
    const tee = e[1], step = tee?.[2]
    if ((e[0] !== 'f64.sub' && e[0] !== 'f64.add') || e.length !== 3 || tee?.[0] !== 'local.tee' || !N.has(tee[1]) || early.has(tee[1])) return null
    if ((step?.[0] !== 'f64.sub' && step?.[0] !== 'f64.add') || step[0] === e[0] || step[1]?.[0] !== 'local.get' || step[1][1] !== tee[1]) return null
    if (step[2]?.[0] !== 'f64.const' || e[2]?.[0] !== 'f64.const' || typeof step[2][1] !== 'number' || step[2][1] !== e[2][1] || !Number.isInteger(e[2][1])) return null
    return whole(tee) && whole(step[1]) ? { name: tee[1], by: step[0] === 'f64.add' ? e[2][1] : -e[2][1] } : null
  }
  // A conditional whose every arm is an integer or a NaN: what a truncation reads as an integer.
  const integral = e => {
    if (!isArr(e)) return false
    if (whole(e) || nanConst(e)) return true
    if (e[0] === 'select' && e.length === 4) return integral(e[1]) && integral(e[2])
    const s = (e[0] === 'if' || e[0] === 'block') && shape(e)
    return !!s && e[s.resultAt][1] === 'f64' && s.arms.every(([c, k]) => integral(c[k]))
  }
  const retype = (n, s, w, zero) => {
    const out = copy(n)
    out[s.resultAt] = ['result', w]
    const arms = new Map(s.arms.map(([c, k]) => [c, k]))
    for (let i = s.resultAt + 1; i < out.length; i++) {
      const c = n[i]
      if (arms.has(c) && c !== n) {
        const arm = out[i] = copy(c), k = arms.get(c)
        for (let j = 1; j < arm.length; j++) arm[j] = j === k ? I(c[j], w, zero) : F(c[j])
      } else out[i] = n === s.arms[0][0] && i === s.arms[0][1] ? I(c, w, zero) : F(c)
    }
    return out
  }

  // Whether an integer consumer's operands cost no more conversions in their
  // integer form: a truncation is itself one the f64 form pays.
  const takes = (...es) => {
    const t = { gain: 0, cost: 0, held: 0 }
    for (const e of es) tally(e, t)
    return t.cost <= t.gain + t.held + (es.length === 1 ? 1 : 0)
  }
  const heldRead = e => isArr(e) && (e[0] === 'local.get' || e[0] === 'local.tee') && early.has(e[1])
  // A proved integer may exceed i32: clamp its integer form, rather than
  // convert it to f64 solely to saturate it back. The operand runs once,
  // before either comparison; the interval removes an unnecessary side.
  const saturateI32 = e => {
    const v = at(e), name = temp('i64'), get = ['local.get', name]
    let out = ['i32.wrap_i64', ['local.tee', name, I(e, 'i64')]]
    if (v.lo < -2147483648) out = ['select', ['i32.const', -2147483648], out, ['i64.lt_s', get, ['i64.const', '-2147483648']]]
    if (v.hi > 2147483647) out = ['select', ['i32.const', 2147483647], out, ['i64.gt_s', get, ['i64.const', '2147483647']]]
    return out
  }
  // A sum of integers with one product among them (`(y + dy) * w + x`),
  // whose interval may pass 2^52: below 2^53 the number is the integer; past
  // it the product rounds, but the rest lies under 2^52, so the number and
  // the integer lie past 2^52 on one side, where a saturating truncation
  // answers alike. Its i64 form, or null.
  const productSum = e => {
    let product = null, rest = 0
    const mag = v => Math.max(-v.lo, v.hi)
    const form = n => {
      if (isArr(n) && (n[0] === 'f64.add' || n[0] === 'f64.sub') && n.length === 3 && !whole(n)) {
        const a = form(n[1]), b = a && form(n[2])
        return b && [n[0] === 'f64.add' ? 'i64.add' : 'i64.sub', a, b]
      }
      if (isArr(n) && n[0] === 'f64.mul' && n.length === 3 && !whole(n) && !product && whole(n[1]) && whole(n[2]) &&
          mag(at(n[1])) * mag(at(n[2])) < 2 ** 62) { product = n; return ['i64.mul', I(n[1], 'i64'), I(n[2], 'i64')] }
      if (!whole(n)) return null
      rest += mag(at(n))
      return I(n, 'i64')
    }
    const out = form(e)
    return out && product && rest <= LIMIT ? out : null
  }
  // The operand of a truncation in its integer form, or null: an integer, a
  // quotient, or a conditional of integers and NaN.
  // `to` is the consumer: 'i64', 'i32' (saturating) or
  // 'low' (the low word of the i64 truncation).
  const truncates = (e, to) => {
    if (!isArr(e)) return null
    const w = to === 'low' ? 'i32' : to
    if (heldRead(e)) return I(e, w)
    if (whole(e)) {
      if (!takes(e)) return null
      if (to === 'i32' && !fitsI32(at(e))) return expand ? saturateI32(e) : null
      return I(e, w)
    }
    const q = e[0] === 'f64.div' && quotientOf(['f64.trunc', e])
    if (q && whole(q.x)) {
      const v = at(q.x)
      if (to === 'i32' && !(Math.abs(v.lo / q.k) < 2 ** 31 && Math.abs(v.hi / q.k) < 2 ** 31)) return null
      const x = divisor(q.x, q.k)
      return as([x + '.div_s', I(q.x, x), konst(q.k, x)], x, w)
    }
    if (to !== 'i32' && integral(e) && !nanConst(e)) return I(e, w, true)
    const sum = to === 'i32' && expand && productSum(e)
    if (sum) {
      const name = temp('i64'), get = ['local.get', name]
      return ['select', ['i32.const', 2147483647], ['select', ['i32.const', -2147483648], ['i32.wrap_i64', ['local.tee', name, sum]],
        ['i64.lt_s', get, ['i64.const', '-2147483648']]], ['i64.gt_s', get, ['i64.const', '2147483647']]]
    }
    return null
  }

  // A sum with an operand that cannot be -0 erases the other's zero sign.
  // Its bounded integer arithmetic can then use i32 even when the same
  // expression returned alone must preserve -0. Require a net conversion win.
  const summand = (e, other) => {
    if (!isArr(e) || !(e[0] in ARITH) || !fitsI32(at(e)) || !at(other) || at(other).nz) return null
    const t = tally(e)
    return t.cost + 1 < t.gain + t.held ? ['f64.convert_i32_s', I(e, 'i32')] : null
  }

  /** `n` in its own type: integer consumers read integer forms, a narrowed
   *  local converts where f64 code reads it. */
  const F = n => {
    if (!isArr(n)) return n
    const op = n[0]
    if (op === 'local.get' && N.has(n[1])) return [N.get(n[1]) === 'i32' ? 'f64.convert_i32_s' : 'f64.convert_i64_s', n]
    if ((op === 'local.set' || op === 'local.tee') && N.has(n[1])) {
      const w = copy(n)
      w[2] = written(n)
      did = true
      return op === 'local.tee' ? [N.get(n[1]) === 'i32' ? 'f64.convert_i32_s' : 'f64.convert_i64_s', w] : w
    }
    // A decided test still evaluates its operands, including tees and traps.
    // Keeping those children (rather than the original test) avoids repeating
    // the comparison while preserving left-to-right evaluation exactly once.
    if (TEST.has(op) && av.has(n)) {
      const c = at(n)
      if (c && !c.of && c.lo === c.hi) {
        let effects = null
        for (let i = 1; i < n.length; i++) if (isArr(n[i]) && !pure(n[i]))
          (effects ??= ['block', ['result', 'i32']]).push(['drop', F(n[i])])
        const value = ['i32.const', c.lo]
        did = true
        if (effects) { effects.push(value); return effects }
        return value
      }
    }
    if (op === 'if') {
      const arm = armOf(n)
      if (arm !== undefined) return taken(n, arm, F)
    }
    // What the runtime answers about a number: it is no key, no missing value,
    // no object and no memory made, and two numbers are equal as numbers are.
    if (op === 'call' && n.length === 3 && typeof n[1] === 'string' && (KIND.test(n[1]) || n[1] === MADE) && at(n)?.hi === 0) {
      did = true
      return pure(n[2]) ? ['i32.const', 0] : ['block', ['result', 'i32'], ['drop', F(n[2])], ['i32.const', 0]]
    }
    // The bits of an integer within 2^51 are the bits of its truncation converted back: the
    // test a copy makes of a number it assumes an integer is decided where the intervals know.
    if ((op === 'i64.ne' || op === 'i64.eq') && n.length === 3 && n[1]?.[0] === 'i64.reinterpret_f64' && n[2]?.[0] === 'i64.reinterpret_f64') {
      const back = n[1][1], v = n[2][1]
      if (back?.[0] === 'f64.convert_i64_s' && back[1]?.[0] === 'i64.trunc_sat_f64_s' && sameRead(back[1][1], v)) {
        const a = at(v)
        if (a && !a.of && a.int && !a.nan && !a.nz && a.lo >= -LIMIT && a.hi <= LIMIT) { did = true; return ['i32.const', op === 'i64.eq' ? 1 : 0] }
      }
    }
    // A number that is never NaN is truthy where it is not zero (a box is a NaN: not this).
    if (op === 'call' && n[1] === '$__is_truthy' && n.length === 3 && at(n[2])?.of && at(n[2]).mask == null && !at(n[2]).of.nan) {
      did = true
      return ['f64.ne', ['f64.reinterpret_i64', F(n[2])], ['f64.const', 0]]
    }
    if (op === 'call' && n[1] === '$__eq_strict' && n.length === 4 && at(n[2])?.of && at(n[3])?.of && at(n[2]).mask == null && at(n[3]).mask == null) {
      did = true
      return ['f64.eq', ['f64.reinterpret_i64', F(n[2])], ['f64.reinterpret_i64', F(n[3])]]
    }
    if (op === 'select' && n.length === 4) {
      const c = answered(n[3])
      if (c != null && pure(c ? n[2] : n[1])) { did = true; return F(c ? n[1] : n[2]) }
    }
    if ((op === 'i32.and' || op === 'i32.or') && n.length === 3) {
      // One side of a conjunction of tests decided: the other is the answer,
      // or nothing is left to ask. (The operators are bitwise: a side that is
      // not 0 or 1 is a word, not an answer.)
      const test = e => { const v = at(e); return !!v && v.lo >= 0 && v.hi <= 1 }
      for (const [k, o] of [[1, 2], [2, 1]]) {
        const c = answered(n[k])
        if (c !== 0 && c !== 1) continue
        if (c === (op === 'i32.and' ? 0 : 1)) { if (pure(n[o]) && (c === 0 || test(n[o]))) { did = true; return ['i32.const', c] } }
        else if (c === 0 || test(n[o])) { did = true; return F(n[o]) }
      }
    }
    // (a wrapped sum, difference or product of extended words is the word
    // operation, exact modulo 2^32: `avail & -avail` negates in the word)
    if (op === 'i32.wrap_i64') { const w = wrappedWordOp(n[1], F); if (w) { did = true; return w } }
    // (a truncation integer arithmetic does not absorb converts as the interval admits)
    const conversion = v => (did ||= v[0] !== op || v[1]?.[0] !== n[1]?.[0], v)
    // (each truncation: a number read off memory the emitter bounded, where the
    // intervals know no load, takes the level's form by that proof, provenForm)
    if (op === 'i32.wrap_i64' && n[1]?.[0] === 'i64.trunc_sat_f64_s') {
      const v = truncates(n[1][1], 'low')
      if (v) { did = true; return v }
      // (an element key the emitter proved an integer within the 32-bit address range)
      if (n.provenWord && words === 'add') { did = true; return added(F(n[1][1]), 'i32') }
      const p = provenForm(n, words, temp, F)
      if (p) { did = true; return p }
      return conversion(truncated(F(n[1][1]), 'i32', n[1][1]))
    }
    if (op === 'i64.trunc_sat_f64_s') {
      const v = truncates(n[1], 'i64')
      if (v) { did = true; return v }
      const p = provenForm(n, words, temp, F)
      if (p) { did = true; return p }
      return conversion(truncated(F(n[1]), 'i64', n[1]))
    }
    if (op === 'i32.trunc_sat_f64_s') {
      const v = truncates(n[1], 'i32')
      if (v) { did = true; return v }
      const p = provenForm(n, words, temp, F)
      if (p) { did = true; return p }
      if (words === 'add' && fitsI32(truncation(at(n[1])))) return conversion(truncated(F(n[1]), 'i32', n[1]))
    }
    if (op === 'i32.trunc_sat_f64_u' && fitsI32(at(n[1])) && at(n[1]).lo >= 0 && takes(n[1])) { did = true; return I(n[1], 'i32') }
    // The truncation of an integer is the integer: a key's integer test
    // (`convert(w) == t`) holds, and the key tests and addresses as a word
    // where it is one, not negative.
    if ((op === 'f64.eq' || op === 'f64.ne') && n.length === 3) {
      for (const [k, o] of [[1, 2], [2, 1]]) {
        const c = n[k], x = n[o]
        if (!isArr(c) || c[0] !== 'f64.convert_i64_s' || !isArr(c[1]) || c[1][0] !== 'local.get' || !isArr(x) || x[0] !== 'local.get') continue
        if (truncOf.get(c[1][1])?.[1] === x[1] && whole(x)) { did = true; return ['i32.const', op === 'f64.eq' ? 1 : 0] }
      }
    }
    if (op === 'i64.lt_u' && isArr(n[2]) && n[2][0] === 'i64.extend_i32_u') {
      const k = truncWord(n[1])
      if (k) { did = true; return ['i32.lt_u', k, F(n[2][1])] }
    }
    if (op === 'i32.wrap_i64') {
      const k = truncWord(n[1])
      if (k) { did = true; return k }
    }
    if (op in CMP && whole(n[1]) && whole(n[2]) && compares(n[1], n[2])) {
      const x = widthOf(n[1], n[2])
      did = true
      return [x + '.' + CMP[op], I(n[1], x), I(n[2], x)]
    }
    if (op === 'f64.add' && n.length === 3) {
      const a = summand(n[1], n[2]), b = summand(n[2], n[1])
      if (a || b) { did = true; return ['f64.add', a ?? F(n[1]), b ?? F(n[2])] }
    }
    // A remainder f64 code reads: the integers' remainder, converted, under
    // the sign of the dividend (the zero of a negative dividend is -0).
    const r = op === 'f64.copysign' && remainderOf(n)
    if (r && whole(r.x) && r.again.every(pure)) {
      const x = divisor(r.x, r.k), v = at(r.x), conv = x === 'i32' ? 'f64.convert_i32_s' : 'f64.convert_i64_s'
      did = true
      if (v.lo >= 0 && !v.nz) return [conv, [x + '.rem_s', I(r.x, x), konst(r.k, x)]]
      if (v.nz) {
        const t = temp('f64')
        return ['f64.copysign', [conv, [x + '.rem_s',
          truncated(['local.tee', t, F(r.x)], x, r.x), konst(r.k, x)]], ['local.get', t]]
      }
      const t = temp(x)
      return ['f64.copysign', [conv, [x + '.rem_s', ['local.tee', t, I(r.x, x)], konst(r.k, x)]], [conv, ['local.get', t]]]
    }
    const out = copy(n)
    for (let i = 1; i < out.length; i++) out[i] = F(out[i])
    // A conjunct its rewrite decided true (a key's integer test) leaves the other test.
    if (op === 'i32.and' && out.length === 3) for (const [k, o] of [[1, 2], [2, 1]])
      if (isArr(out[k]) && out[k][0] === 'i32.const' && out[k][1] === 1 && answersBit(out[o])) return out[o]
    // (the ends of a range of an integer it holds: one unsigned test, as of a word the source wrote)
    const range = op === 'i32.and' && out.length === 3 ? foldRangeChecks(out) : null
    if (range) { did = true; return range }
    return out
  }

  const body = []
  for (let i = bodyStart; i < fn.length; i++) body.push(F(fn[i]))
  if (!did && !N.size) return false
  for (let i = bodyStart; i < fn.length; i++) fn[i] = body[i - bodyStart]
  for (const [name, w] of N) decls.get(name)[2] = w
  if (temps.length) fn.splice(bodyStart, 0, ...temps)
  return true
}

/** An i64 local every read of which keeps only its low word holds that word
 *  in an i32. A read keeps only the low word under `i32.wrap_i64`, and under
 *  a sum, difference, product, bitwise operation or constant left shift whose
 *  own low word is all that is read: the low word of each is the word
 *  operation of the operands' low words. An element offset `o = pc * 3` whose
 *  range the intervals left open (`pc` from an element) is such a local: its
 *  reads all index memory through a wrap. Returns whether a local narrowed. */
const LOW_WORD_OPS = new Map([['i64.add', 'i32.add'], ['i64.sub', 'i32.sub'], ['i64.mul', 'i32.mul'],
  ['i64.and', 'i32.and'], ['i64.or', 'i32.or'], ['i64.xor', 'i32.xor']])
const lowShift = n => n?.[0] === 'i64.const' && /^\d+$/.test(String(n[1])) && Number(n[1]) < 32 ? Number(n[1]) : null
// The low word of an i64 literal: a safe integer's, or a hex literal's last eight digits.
const lowConst = c => {
  if (typeof c === 'number') return Number.isSafeInteger(c) ? c | 0 : null
  const s = String(c), neg = s[0] === '-', m = /^0x([0-9a-f]+)$/i.exec(neg ? s.slice(1) : s)
  if (m) { const w = parseInt(m[1].slice(-8), 16); return neg ? -w | 0 : w | 0 }
  const n = Number(s)
  return Number.isSafeInteger(n) ? n | 0 : null
}
export function narrowWrappedWords(fn) {
  if (!isArr(fn) || fn[0] !== 'func') return false
  const decls = new Map()
  let bodyStart = 2
  for (; bodyStart < fn.length; bodyStart++) {
    const d = fn[bodyStart]
    if (!isArr(d) || (d[0] !== 'param' && d[0] !== 'local' && d[0] !== 'result' && d[0] !== 'export' && d[0] !== 'type')) break
    if (d[0] === 'local' && typeof d[1] === 'string' && d[2] === 'i64') decls.set(d[1], d)
  }
  if (!decls.size) return false
  const words = new Set(decls.keys())
  let changed = true
  const scan = (n, low) => {
    if (!isArr(n)) return
    const op = n[0]
    if (op === 'local.get' || op === 'local.tee') {
      if (!low && words.delete(n[1])) changed = true
      if (op === 'local.tee') scan(n[2], words.has(n[1]))
      return
    }
    if (op === 'local.set') return scan(n[2], words.has(n[1]))
    if (op === 'i32.wrap_i64') return scan(n[1], true)
    if (LOW_WORD_OPS.has(op) && n.length === 3) { scan(n[1], low); scan(n[2], low); return }
    if (op === 'i64.shl' && n.length === 3 && lowShift(n[2]) != null) return scan(n[1], low)
    for (let i = 1; i < n.length; i++) scan(n[i], false)
  }
  while (changed && words.size) { changed = false; for (let i = bodyStart; i < fn.length; i++) scan(fn[i], false) }
  if (!words.size) return false
  // The low word of `e`, an i64 expression whose low word alone is read.
  const low = e => {
    const op = e?.[0]
    if ((op === 'local.get' || op === 'local.tee') && words.has(e[1])) return op === 'local.get' ? e : ['local.tee', e[1], low(e[2])]
    if (op === 'i64.extend_i32_s' || op === 'i64.extend_i32_u') return rewrite(e[1])
    if (op === 'i64.const' && lowConst(e[1]) != null) return ['i32.const', lowConst(e[1])]
    if (LOW_WORD_OPS.has(op) && e.length === 3) return [LOW_WORD_OPS.get(op), low(e[1]), low(e[2])]
    if (op === 'i64.shl' && e.length === 3 && lowShift(e[2]) != null) return ['i32.shl', low(e[1]), ['i32.const', lowShift(e[2])]]
    return ['i32.wrap_i64', rewrite(e)]
  }
  const rewrite = n => {
    if (!isArr(n)) return n
    if (n[0] === 'i32.wrap_i64') return low(n[1])
    if (n[0] === 'local.set' && words.has(n[1])) return ['local.set', n[1], low(n[2])]
    const out = copy(n)
    for (let i = 1; i < out.length; i++) out[i] = rewrite(out[i])
    return out
  }
  for (let i = bodyStart; i < fn.length; i++) fn[i] = rewrite(fn[i])
  for (const name of words) decls.get(name)[2] = 'i32'
  return true
}
