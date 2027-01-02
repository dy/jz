/**
 * The numbers a value can be, and one transfer rule per operator over them:
 * the table every level that bounds a number reads (the summary's array
 * elements, the source's integer hulls, the optimizer's intervals of locals).
 *
 * A value is `{ lo, hi, int, whole, nz, nan, gap }`: every value that is not
 * NaN lies in `[lo, hi]` (an infinite end leaves that side open), is a finite
 * integer where `int` (so `int` with an infinite end is an integer of any
 * magnitude, never an infinity), an integer wherever it is finite where
 * `whole` (an infinity at an open end besides: what `Math.floor` makes of any
 * number, and what a sum or a product of such keeps), is never -0 where `nz`,
 * may be NaN where `nan`, and is at least `gap` from zero. Null is any value at all (a string, an object, a
 * number the caller cannot bound). `NR_NONE` is the empty set, what a cell
 * holds before any number is stored in it; `NUMBER` is any number.
 *
 * No rule reads a name, a tree or a node: a caller converts at its edge
 * (`nrInts` and `nrSpan` for an integer hull `[lo, hi]`) and resolves its
 * constants before it asks.
 *
 * @module summary/num-range
 */

export const NR_NONE = Object.freeze({ lo: Infinity, hi: -Infinity, int: true, whole: true, nz: true, nan: false, gap: Infinity })
export const NUMBER = Object.freeze({ lo: -Infinity, hi: Infinity, int: false, whole: false, nz: false, nan: true, gap: 0 })
/** Any number integral wherever finite: -0, NaN and the infinities among them (what `Math.floor` makes of any value). */
export const NR_WHOLE = Object.freeze({ lo: -Infinity, hi: Infinity, int: false, whole: true, nz: false, nan: true, gap: 0 })
const NAN = Object.freeze({ lo: Infinity, hi: -Infinity, int: true, whole: true, nz: true, nan: true, gap: Infinity })

const I32_MIN = -0x80000000, I32_MAX = 0x7fffffff

/** A value with its facts read off its ends: one sign alone keeps clear of zero,
 *  -0 among it, and a value integral wherever finite between finite ends is
 *  integral. An end no arithmetic could name (an infinity less itself) leaves
 *  its side open. */
const make = (lo, hi, int, nz, nan, gap = 0, whole = int) => {
  if (Number.isNaN(lo)) lo = -Infinity
  if (Number.isNaN(hi)) hi = Infinity
  if (Number.isNaN(gap)) gap = 0
  if (lo > hi) return nan ? NAN : NR_NONE
  const g = Math.max(gap, lo > 0 ? lo : hi < 0 ? -hi : 0)
  return { lo, hi, int: int || whole && Number.isFinite(lo) && Number.isFinite(hi), whole: whole || int, nz: nz || g > 0, nan, gap: g }
}
const empty = v => v.lo > v.hi
// (an infinity among the values: an open end of a value that is no integer)
const posInf = v => v.hi === Infinity && !v.int, negInf = v => v.lo === -Infinity && !v.int
const zero = v => v.lo <= 0 && v.hi >= 0 && v.gap === 0
// (a sum of integers that cannot round to an infinity: one operand below 2^969 in magnitude)
const small = v => v.lo > -(2 ** 969) && v.hi < 2 ** 969

/** A value of these facts, the edge a caller converts its own at. */
export const nrValue = (lo, hi, int, nz, nan, whole = int) => make(lo, hi, int, nz, nan, 0, whole)

/** The integers from lo to hi: a counter's, an index's (-0 only where an end is). */
export const nrInts = (lo, hi) => make(lo, hi, true, !Object.is(lo, -0) && !Object.is(hi, -0), false)

export const nrPoint = (v) => typeof v !== 'number' ? null : Number.isNaN(v) ? NAN
  : make(v, v, Number.isInteger(v), !Object.is(v, -0), false, Math.abs(v), !Number.isFinite(v))

/** Every value of either. */
export function nrJoin(a, b) {
  if (a === NR_NONE) return b
  if (b === NR_NONE) return a
  if (!a || !b) return null
  // (a holds b where every fact a states of its values holds of b's)
  if (a.lo <= b.lo && a.hi >= b.hi && (!a.int || b.int) && (!a.whole || b.whole) && (!a.nz || b.nz) && (a.nan || !b.nan) && a.gap <= b.gap) return a
  return make(Math.min(a.lo, b.lo), Math.max(a.hi, b.hi), a.int && b.int, a.nz && b.nz, a.nan || b.nan, Math.min(a.gap, b.gap), a.whole && b.whole)
}

/** Every fact both values state of one value: what a test leaves of a name, a theorem's cap. */
export const nrMeet = (a, b) => nrValue(Math.max(a.lo, b.lo), Math.min(a.hi, b.hi), a.int || b.int, a.nz || b.nz, a.nan && b.nan, a.whole || b.whole)
export const nrEqual = (a, b) => a === b || !!a && !!b && a.lo === b.lo && a.hi === b.hi && a.int === b.int && a.whole === b.whole && a.nz === b.nz && a.nan === b.nan && a.gap === b.gap

/** A word: every value an integer of one signed 32-bit word, never -0 nor NaN. */
export const nrWord = (r) => !!r && !empty(r) && r.int && r.nz && !r.nan && r.lo >= I32_MIN && r.hi <= I32_MAX

/** The integers of a word of either sign, never -0: what `| 0` and `>>> 0` leave between them. ToInt32 of one is its low word. */
export const nrEitherWord = (r) => !!r && !empty(r) && r.int && r.nz && !r.nan && r.lo >= I32_MIN && r.hi <= 2 ** 32 - 1

/** What a place many stores write is held to, as rungs: a word, a word of either sign, an integer wherever finite, or
 *  nothing (0). Each rung holds every value of the one above it. */
export const WHOLE = 1, EITHER_WORD = 2, WORD = 3
export const NR_WORD = nrInts(I32_MIN, I32_MAX)
export const RUNGS = [null, NR_WHOLE, nrInts(I32_MIN, 2 ** 32 - 1), NR_WORD]
/** The highest rung that holds a value (one no execution gives is held by each). */
export const nrRung = (r) => !r ? 0 : nrWord(r) || empty(r) && !r.nan ? WORD : nrEitherWord(r) ? EITHER_WORD : r.whole ? WHOLE : 0

/** The integer hull `[lo, hi]` of a value that is a finite integer and never NaN, or null. */
export const nrSpan = (r) => r && !empty(r) && r.int && !r.nan && Number.isFinite(r.lo) && Number.isFinite(r.hi) ? [r.lo, r.hi] : null

/** The hull `[lo, hi]` of a value that is never NaN and of finite ends, or null. */
export const nrHull = (r) => r && !empty(r) && !r.nan && Number.isFinite(r.lo) && Number.isFinite(r.hi) ? [r.lo, r.hi] : null

/** The value where its numbers are finite and never NaN, or null: a bound that
 *  holds every value it may be (the summary's elements and parameters). */
export const nrReal = (r) => r && (r === NR_NONE || !r.nan && Number.isFinite(r.lo) && Number.isFinite(r.hi)) ? r : null

const U32_MAX = 0xffffffff
/** ToInt32 of a number, exact where this compiler runs as wasm too: its own bitwise
 *  conversion takes a number past 2^63 for -1 (README, "Bitwise operands under 2^63"),
 *  so a number of the source is reduced below 2^32 before it is converted. */
export const int32 = n => (n > -0x100000000 && n < 0x100000000 ? n : n % 0x100000000) | 0
const UWORD = make(0, U32_MAX, true, true, false)
const nonNegative = v => v.lo >= 0 && v.nz
const words = (lo, hi) => make(lo, hi, true, true, false)

// What ToInt32 (ToUint32 where `top` is 2^32 - 1) makes of a value: its
// integer part where the type holds every value (NaN and -0 to 0), one
// number's own word (a shift by -1 is by 31), any word else.
const toWord = (v, top = I32_MAX) => {
  const all = top === I32_MAX ? NR_WORD : UWORD
  if (v && v.lo === v.hi && !v.nan) { const w = top === I32_MAX ? int32(v.lo) : int32(v.lo) >>> 0; return words(w, w) }
  // (the other half of the 2^32 values a word has: of an unsigned one from 2^31, or of a signed one below zero)
  const half = top === I32_MAX ? -(2 ** 32) : 2 ** 32
  if (v && !v.nan && !empty(v) && (half < 0 ? v.lo >= 2 ** 31 && v.hi <= U32_MAX : v.lo >= I32_MIN && v.hi <= -1)) return words(Math.trunc(v.lo) + half, Math.trunc(v.hi) + half)
  if (!v || !(v.lo >= (top === I32_MAX ? I32_MIN : 0) && v.hi <= top || empty(v))) return all
  if (empty(v)) return words(0, 0)
  const lo = Math.trunc(v.lo) || 0, hi = Math.trunc(v.hi) || 0
  return words(v.nan ? Math.min(lo, 0) : lo, v.nan ? Math.max(hi, 0) : hi)
}
// The bits below the highest a non-negative word m may set: 2^k - 1 covering m.
// Integer arithmetic on purpose: a transcendental (`Math.log2`) may differ in
// its last bit between the native and the self-hosted compiler, and a bound must not.
const fieldAbove = (m) => m <= 0 ? 0 : 2 ** (32 - Math.clz32(m)) - 1
// The counts a shift reads (ToUint32 & 31), as [least, most].
const countOf = (b) => {
  const c = toWord(b, U32_MAX)
  return c.lo === c.hi ? [c.lo & 31, c.lo & 31] : c.hi <= 31 ? [c.lo, c.hi] : [0, 31]
}

/** A bitwise operator over two values: every operand is its word first. */
function bitwise(op, a, b) {
  if (op === '>>>') {
    const [k0, k1] = countOf(b), u = toWord(a, U32_MAX)
    return words(u.lo >>> k1, u.hi >>> k0)
  }
  const x = toWord(a)
  if (op === '>>') {
    // (monotone in the word; toward zero, or toward -1, as the count grows)
    const [k0, k1] = countOf(b)
    return words(Math.min(x.lo >> k0, x.lo >> k1), Math.max(x.hi >> k0, x.hi >> k1))
  }
  if (op === '<<') {
    // (a shift that stays in the word scales it; one past it wraps to any)
    const [k0, k1] = countOf(b), p = [x.lo * 2 ** k0, x.lo * 2 ** k1, x.hi * 2 ** k0, x.hi * 2 ** k1]
    const lo = Math.min(...p), hi = Math.max(...p)
    return lo >= I32_MIN && hi <= I32_MAX ? words(lo, hi) : NR_WORD
  }
  const y = toWord(b)
  // (`&` clears bits: a non-negative operand bounds the result; `|` and `^`
  // set none above the higher of two non-negative operands' highest bit)
  if (op === '&') return x.lo >= 0 || y.lo >= 0 ? words(0, Math.min(x.lo >= 0 ? x.hi : I32_MAX, y.lo >= 0 ? y.hi : I32_MAX)) : NR_WORD
  if (y.lo === 0 && y.hi === 0) return x
  if (x.lo === 0 && x.hi === 0) return y
  if (x.lo < 0 || y.lo < 0) return NR_WORD
  return words(op === '|' ? Math.max(x.lo, y.lo) : 0, fieldAbove(Math.max(x.hi, y.hi)))
}

export function nrBinary(op, a, b, powOf) {
  if (a === NR_NONE || b === NR_NONE) return a && b ? NR_NONE : null
  if (op === '|' || op === '^' || op === '&' || op === '<<' || op === '>>' || op === '>>>') return bitwise(op, a, b)
  if (op === '**') return nrMath('pow', [a, b], powOf)
  if (!a || !b) return null
  // (NaN is what arithmetic makes of a NaN)
  if (empty(a) || empty(b)) return NAN
  const nan = a.nan || b.nan
  // (a sum, a difference, a product or a remainder of numbers integral wherever
  // finite is one: an integer past every double rounds to an infinity)
  const whole = a.whole && b.whole
  if (op === '+') return make(a.lo + b.lo, a.hi + b.hi, a.int && b.int && (small(a) || small(b)),
    a.nz || b.nz, nan || posInf(a) && negInf(b) || negInf(a) && posInf(b), 0, whole)
  // (x - y is -0 only of x -0 and y +0)
  if (op === '-') return make(a.lo - b.hi, a.hi - b.lo, a.int && b.int && (small(a) || small(b)),
    a.nz || b.gap > 0, nan || posInf(a) && posInf(b) || negInf(a) && negInf(b), 0, whole)
  if (op === '*') {
    const p = [a.lo * b.lo, a.lo * b.hi, a.hi * b.lo, a.hi * b.hi]
    // (a product is -0 only where it is a zero, an operand's or an underflow's, and the signs differ;
    // an integer's past every double is an infinity; a zero times an infinity is NaN; of two
    // integers, one above zero, the zero is the other's, +0 where that is never -0: `2 * (q - 1)`)
    const lo = Math.min(...p), hi = Math.max(...p)
    const positive = (x, y) => x.int && y.int && x.lo > 0 && y.nz
    return make(lo, hi, a.int && b.int && Number.isFinite(lo) && Number.isFinite(hi), a.gap * b.gap > 0 || nonNegative(a) && nonNegative(b) || positive(a, b) || positive(b, a),
      nan || zero(a) && (posInf(b) || negInf(b)) || zero(b) && (posInf(a) || negInf(a)), a.gap * b.gap, whole)
  }
  if (op === '/') {
    // (two numbers, each one sign of zero or none: their own quotient)
    if (a.lo === a.hi && b.lo === b.hi && a.nz && b.nz && !nan) return nrPoint(a.lo / b.lo)
    if (!(b.gap > 0)) return NUMBER
    // (a divisor on both sides of zero is monotone on each side of its gap)
    const p = [a.lo / b.lo, a.lo / b.hi, a.hi / b.lo, a.hi / b.hi]
    if (b.lo < 0 && b.hi > 0) p.push(a.lo / b.gap, a.lo / -b.gap, a.hi / b.gap, a.hi / -b.gap)
    // (an integer but zero by a finite divisor is no zero: 1 / 2^1024 is above the least number; zero by one above zero is +0)
    const exact = a.int && a.nz && !posInf(b) && !negInf(b)
    return make(Math.min(...p), Math.max(...p), false, nonNegative(a) && b.lo > 0 || exact && (b.lo > 0 || a.gap > 0),
      nan || (posInf(a) || negInf(a)) && (posInf(b) || negInf(b)))
  }
  // A remainder keeps the dividend's sign (a zero dividend, -0 among them, its own)
  // under the divisor's magnitude, one less between integers, whatever the
  // dividend's magnitude: NaN of a zero divisor and of an infinite dividend, a
  // finite dividend itself of an infinite divisor (never an infinity).
  if (op === '%') {
    if (b.lo === 0 && b.hi === 0) return NAN
    const m = Math.max(-b.lo, b.hi), top = whole ? m - 1 : m
    return make(a.lo >= 0 ? 0 : Math.max(a.lo, -top), a.hi <= 0 ? 0 : Math.min(a.hi, top), whole,
      nonNegative(a), nan || !(b.gap > 0) || posInf(a) || negInf(a))
  }
  return null
}

/** A value by itself: the sign it has is both operands'. */
export function nrSquare(a) {
  if (a === NR_NONE) return NR_NONE
  if (empty(a)) return NAN
  const top = Math.max(-a.lo, a.hi), m = top * top
  return make(a.gap * a.gap, m, a.int && Number.isFinite(m), true, a.nan, a.gap * a.gap, a.whole)
}

export function nrUnary(op, a) {
  if (a === NR_NONE) return NR_NONE
  if (op === '~') { const x = toWord(a); return words(-x.hi - 1, -x.lo - 1) }
  if (!a) return null
  if (op === 'u+') return a
  // (-x is -0 of a +0)
  if (op === 'u-') return make(-a.hi, -a.lo, a.int, !zero(a), a.nan, a.gap, a.whole)
  return null
}

// A pow's ends as the caller's `powOf(x, y)` computes them, widened past any
// rounding an implementation within 2^-40 of the true power makes between
// them. The summary passes the runtime kernel (prepare/math-kernel.js
// `powRuntime`): a host's own pow may differ in its last bit between the
// native and the self-hosted compiler, and a bound must not. The table imports
// no kernel, so a bounds proof that reads it imports no emission
// (test/passes.js); with no `powOf`, a power other than 0 has no bound.
const POW_SLACK = 2 ** -40

// The lesser of two, or the greater: -0 is less than +0, so one below zero keeps a minimum
// off it, and one of zero and up a maximum.
const least = (a, b, min) => empty(a) || empty(b) ? NAN
  : make(min ? Math.min(a.lo, b.lo) : Math.max(a.lo, b.lo), min ? Math.min(a.hi, b.hi) : Math.max(a.hi, b.hi), a.int && b.int,
    a.nz && b.nz || (min ? a.hi < 0 || b.hi < 0 : nonNegative(a) || nonNegative(b)), a.nan || b.nan, Math.min(a.gap, b.gap), a.whole && b.whole)

/** `Math.<name>(...args)` over the arguments' ranges. */
export function nrMath(name, args, powOf) {
  if (args.some(a => a === NR_NONE)) return args.every(a => a) ? NR_NONE : null
  // (the product of the two words where one word holds it: exact there, any word else)
  if (name === 'imul') {
    if (args.length !== 2) return NR_WORD
    const x = toWord(args[0]), y = toWord(args[1]), p = [x.lo * y.lo, x.lo * y.hi, x.hi * y.lo, x.hi * y.hi]
    const lo = Math.min(...p), hi = Math.max(...p)
    return lo >= I32_MIN && hi <= I32_MAX ? words(lo, hi) : NR_WORD
  }
  if (name === 'clz32') return make(0, 32, true, true, false)
  // (`Math` reads each argument by ToNumber: any value is any number)
  if (args.some(a => !a)) args = args.map(a => a ?? NUMBER)
  const a = args[0]
  if (!a) return null
  if (name === 'pow') return pow(a, args, powOf)
  if (empty(a)) return NAN
  // (a rounding of an integer is the integer, -0, NaN and an infinity their own; of a finite number an integer)
  if (a.whole && args.length === 1 && (name === 'round' || name === 'floor' || name === 'ceil' || name === 'trunc')) return a
  const finite = !posInf(a) && !negInf(a)
  switch (name) {
    case 'abs': return args.length === 1 ? make(a.lo >= 0 ? a.lo : a.hi <= 0 ? -a.hi : 0, Math.max(-a.lo, a.hi), a.int, true, a.nan, a.gap, a.whole) : null
    // (Math.sign(-0) is -0; a value clear of zero is one of -1 and 1)
    case 'sign': return args.length === 1 ? make(a.lo > 0 ? 1 : a.lo < 0 ? -1 : 0, a.hi < 0 ? -1 : a.hi > 0 ? 1 : 0, true, a.nz, a.nan, a.gap > 0 ? 1 : 0) : null
    // (rounding to -0: round of [-0.5, -0], ceil and trunc of (-1, -0], floor of -0 alone)
    case 'round': return args.length === 1 ? make(Math.round(a.lo), Math.round(a.hi), finite,
      nonNegative(a) || a.hi < -0.5 || a.gap > 0.5, a.nan, a.gap > 0.5 ? Math.ceil(a.gap - 0.5) : 0, true) : null
    case 'floor': return args.length === 1 ? make(Math.floor(a.lo), Math.floor(a.hi), finite, a.nz, a.nan, Math.floor(a.gap), true) : null
    case 'ceil': case 'trunc': return args.length === 1 ? make(name === 'ceil' ? Math.ceil(a.lo) : Math.trunc(a.lo), name === 'ceil' ? Math.ceil(a.hi) : Math.trunc(a.hi), finite,
      nonNegative(a) || a.hi <= -1 || a.gap >= 1, a.nan, Math.floor(a.gap), true) : null
    // (the root of a negative is NaN, of -0 itself)
    case 'sqrt': return args.length === 1 ? a.hi < 0 ? NAN : make(Math.sqrt(Math.max(0, a.lo)), Math.sqrt(a.hi), false, a.nz, a.nan || a.lo < 0, a.lo >= 0 ? Math.sqrt(a.gap) : 0) : null
    case 'min': case 'max': {
      let r = a
      for (let i = 1; i < args.length; i++) r = least(r, args[i], name === 'min')
      return r
    }
    default: return null
  }
}

// A positive base to a constant finite power: monotone in the base (any base,
// NaN among them, to the power 0 is 1).
function pow(a, args, powOf) {
  const b = args[1]
  if (args.length !== 2 || !b || empty(b) || b.lo !== b.hi || !Number.isFinite(b.lo)) return null
  const y = b.lo
  if (y === 0) return make(1, 1, true, true, b.nan)
  if (!powOf || empty(a) || !(a.lo > 0)) return null
  const p = powOf(a.lo, y), q = powOf(a.hi, y)
  const lo = Math.min(p, q) * (1 - POW_SLACK), hi = Math.max(p, q) * (1 + POW_SLACK)
  return make(lo, hi, false, true, a.nan || b.nan, lo)
}
