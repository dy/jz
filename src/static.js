/**
 * Compile-time static evaluation — literals, property keys, schema ids.
 * The shared `intExprRange` query accepts the emitter's carrier bounds for names, and every
 * intermediate must stay within exact Number integers; a large rounded product cannot cancel into a
 * small index and borrow this proof (`test/index-key.js`).
 *
 * @module static
 */
import { I32_MIN, I32_MAX, RELATIONAL_OPS, isBrand, isReassigned, nodeKey, hasOwnContinue, some } from './ast.js'
import { ctx } from './ctx.js'
import { keptLen, repOf, VAL } from './reps.js'
import { STRING, K, tagOf, paramOf, typedAux, UNKNOWN } from './summary/kind.js'
import { TYPED_ELEM_CODE, DATA_VIEW_FLAG } from '../layout.js'
import { typedCtorName } from './typed-provenance.js'
import { nrBinary, nrInts, nrSpan, int32 } from './summary/num-range.js'

// A loop guard's relational operators.

// Compile-time ToInt32 must stay exact when this compiler runs as Wasm too: its
// runtime bitwise conversion saturates outside i64 (summary/num-range.js `int32`).
// A count or an operand read off the source goes through it before any `&`, `|`, shift.
export { int32 }

// Byte width per TYPED_ELEM_CODE index (0..7) — parallel to module/typedarray.js's
// own private SHIFT table (log2 of this), duplicated here (layout.js-adjacent, no
// compiler-state dependency) since that module isn't importable from this leaf file.
const TYPED_ELEM_BYTE_WIDTH = [1, 1, 2, 2, 4, 4, 4, 8]

// Bare-name typed-array ctor resolution — the raw 'new.X' / 'new.X.view' string,
// same multi-source chain resolveElem (module/typedarray.js) and this compiler's
// own typed-dispatch sites read for a receiver NAME: a per-function narrowing
// overlay first, then the whole-function map, then the module-global map.
/** The most elements a typed array of this name holds in a 2^32-byte memory, by
 *  its element width (its length word and the word at 0 no allocation takes
 *  aside), where that fits a signed word: two bytes or more. Null otherwise. */
export const typedLengthCap = (name, raw = typedCtorRawOf(name)) => {
  const width = typedElemWidth(name, raw)
  if (width == null) return null
  const cap = Math.floor((0x100000000 - 16) / width)
  return cap <= 0x7fffffff ? cap : null
}
/** The bytes an element of the typed array this name holds takes, or null. */
export const typedElemWidth = (name, raw = typedCtorRawOf(name)) => {
  const code = raw == null ? null : TYPED_ELEM_CODE[typedCtorName(raw)]
  return code != null ? TYPED_ELEM_BYTE_WIDTH[code] ?? null : null
}
export const typedCtorRawOf = (name) =>
  ctx.func?.localTypedElemsOverlay?.get(name) ?? ctx.func?.typedElem?.get(name) ?? ctx.scope?.globalTypedElem?.get(name) ?? null

/** Extract integer value from AST literal node. Returns null if not a 32-bit integer
 *  (-0 is none: an i32 holds no sign of zero, and `[-0, 1]` promoted to words read +0). */
export function intLiteralValue(expr) {
  let v = null
  if (typeof expr === 'number') v = expr
  else if (Array.isArray(expr) && expr[0] == null && typeof expr[1] === 'number') v = expr[1]
  else if (Array.isArray(expr) && expr[0] === 'u-' && typeof expr[1] === 'number') v = -expr[1]
  else if (typeof expr === 'string') v = repOf(expr)?.intConst ?? ctx.scope.constInts?.get(expr) ?? null
  return v != null && Number.isInteger(v) && v >= I32_MIN && v <= I32_MAX && !Object.is(v, -0) ? v : null
}

/** Non-negative integer literal — used for string/typed-array index bounds. */
export const nonNegIntLiteral = (node) => { const n = intLiteralValue(node); return n != null && n >= 0 ? n : null }

/** Flat-array slot key for a *bare* non-negative integer index literal `[null, k]`
 *  — returns the stringified index ("0","1",…) so an array `a[k]` resolves through
 *  the same SRoA `name#i` machinery as an object `o.key`. Only a literal index
 *  qualifies (not a const-folded identifier): the key must be unambiguous at scan
 *  time, before any rep is known. Null for dynamic / non-integer / huge indices. */
export const staticIndexKey = (node) =>
  Array.isArray(node) && node[0] == null && Number.isInteger(node[1]) && node[1] >= 0 && node[1] < 0x100000000
    ? String(node[1]) : null

/** Evaluate pure numeric syntax; the caller owns which bindings are constant.
 *  Unknown values and operations return null. No coercion, calls or member reads. */
export function constNumExpr(node, resolve) {
  if (typeof node === 'number') return node
  if (typeof node === 'string') return resolve ? resolve(node) : null
  if (!Array.isArray(node)) return null
  if (node[0] == null) return typeof node[1] === 'number' ? node[1] : null
  const op = node[0]
  if (op === '?:' && node.length === 4) {
    const test = node[1]
    let condition
    if (Array.isArray(test) && test.length === 3 &&
        (RELATIONAL_OPS.has(test[0]) || test[0] === '===' || test[0] === '!==')) {
      const a = constNumExpr(test[1], resolve), b = constNumExpr(test[2], resolve)
      if (a == null || b == null) return null
      condition = test[0] === '<' ? a < b : test[0] === '<=' ? a <= b
        : test[0] === '>' ? a > b : test[0] === '>=' ? a >= b
        : test[0] === '===' ? a === b : a !== b
    } else condition = constNumExpr(test, resolve)
    if (condition == null) return null
    return constNumExpr(node[condition ? 2 : 3], resolve)
  }
  const x = constNumExpr(node[1], resolve)
  if (x == null) return null
  if (node.length === 2) {
    if (op === 'u-' || op === '-') return -x
    if (op === 'u+' || op === '+') return +x
    if (op === '~') return ~int32(x)
    return null
  }
  if (node.length !== 3) return null
  const y = constNumExpr(node[2], resolve)
  if (y == null) return null
  if (op === '**') return x ** y
  const r = numBinOp(op, x, y)
  return r === undefined ? null : r
}

/** A Number-only binary operator over two Numbers (bitwise ops through ToInt32);
 *  undefined for any other op. `**` is excluded: jz folds it bit-exact to its own pow. */
export function numBinOp(op, x, y) {
  switch (op) {
    case '+': return x + y
    case '-': return x - y
    case '*': return x * y
    case '/': return x / y
    case '%': return x % y
    case '&': return int32(x) & int32(y)
    case '|': return int32(x) | int32(y)
    case '^': return int32(x) ^ int32(y)
    case '<<': return int32(x) << int32(y)
    case '>>': return int32(x) >> int32(y)
    case '>>>': return int32(x) >>> int32(y)
  }
}

/** Known i32-range value; retain -0 for exact literal substitution. */
export function constIntExpr(node) {
  const value = constNumExpr(node, intLiteralValue)
  return Number.isInteger(value) && value >= I32_MIN && value <= I32_MAX ? value : null
}


/** The integer a sum is where its names cancel (`2 * q - 2 * (q - 1)` is 2), or
 *  null: literals and literal multiples of names that hold integers (a range
 *  rep or a known value), added, subtracted and negated. Each partial sum's
 *  hull stays within 2^53, so every float64 step is exact and the source
 *  computes the same integer: a +0 where the names cancel to zero (a term of
 *  each sign is +0 at x = ±0). `isInt(name)` admits a name: one that holds an
 *  integer Number, never missing, in a word (signed or unsigned) where no
 *  range rep bounds it more tightly. */
export function cancelledIntExpr(n, isInt) {
  const LIM = 2 ** 53
  const fits = (t) => t && t.lo >= -LIM && t.hi <= LIM ? t : null
  const scale = (t, c) => {
    const terms = new Map()
    for (const [x, v] of t.terms) terms.set(x, v * c)
    return fits({ k: t.k * c, terms, lo: Math.min(t.lo * c, t.hi * c), hi: Math.max(t.lo * c, t.hi * c) })
  }
  const add = (a, b) => {
    const terms = new Map(a.terms)
    for (const [x, v] of b.terms) terms.set(x, (terms.get(x) ?? 0) + v)
    return fits({ k: a.k + b.k, terms, lo: a.lo + b.lo, hi: a.hi + b.hi })
  }
  const walk = (e) => {
    const c = constIntExpr(e)
    if (c != null) return { k: c, terms: new Map(), lo: c, hi: c }
    if (typeof e === 'string') {
      const r = isInt(e) ? intExprRange(e) ?? [-(2 ** 31), 2 ** 32 - 1] : null
      return r ? fits({ k: 0, terms: new Map([[e, 1]]), lo: r[0], hi: r[1] }) : null
    }
    if (!Array.isArray(e)) return null
    const op = e[0]
    if ((op === '()' || op === 'u+') && e.length === 2) return walk(e[1])
    if ((op === '-' || op === 'u-') && e.length === 2) { const a = walk(e[1]); return a && scale(a, -1) }
    if ((op === '+' || op === '-') && e.length === 3) {
      const a = walk(e[1]), b = a && walk(e[2])
      return b && add(a, op === '-' ? scale(b, -1) : b)
    }
    if (op === '*' && e.length === 3) {
      const ka = constIntExpr(e[1]), kb = ka == null ? constIntExpr(e[2]) : null
      const t = ka != null ? walk(e[2]) : kb != null ? walk(e[1]) : null
      return t && scale(t, ka ?? kb)
    }
    return null
  }
  const t = walk(n)
  if (!t || !t.terms.size) return null
  for (const v of t.terms.values()) if (v !== 0) return null
  return t.k
}

/** Closed integer hull [lo, hi] of an int expression, or null. Resolves names
 *  through constIntExpr (module const-ints + per-function intConst reps) and
 *  models the range-bearing operators: masks (`x & m` ⇒ [0, m]), unsigned
 *  shifts, ternary hulls, and ± / * interval arithmetic. The canonical range
 *  evaluator — narrow's typed-value-range walk and emit's i32-provability
 *  (product safety, power-of-two division strength reduction) share it.
 *  `nameRange` supplies a caller's bounds when a binding has no stored hull. */
const ROUNDINGS = { 'math.floor': Math.floor, 'math.ceil': Math.ceil, 'math.trunc': Math.trunc, 'math.round': Math.round }
export function intExprRange(n, nameRange = null) {
  const c = constIntExpr(n)
  // (an integer hull holds no -0: a remainder's sign and a reciprocal's keep it)
  if (c != null && Number.isInteger(c) && !Object.is(c, -0)) return [c, c]
  if (typeof n === 'string') {
    // Branch-local range refinements (flow-types: `x >= 0 && x < W` inside the
    // guarded arm) intersect with the binding's durable range rep. Analyze-time
    // stamping never sees refinements (they install only during emit), so decl
    // range reps stay context-free.
    const rf = ctx.func?.refinements?.get(n)
    const rep = repOf(n)?.range ?? nameRange?.(n)
    let lo = rep ? rep[0] : -Infinity, hi = rep ? rep[1] : Infinity
    if (rf?.rlo != null && rf.rlo > lo) lo = rf.rlo
    if (rf?.rhi != null && rf.rhi < hi) hi = rf.rhi
    return Number.isFinite(lo) && Number.isFinite(hi) ? [lo, hi] : null
  }
  if (!Array.isArray(n)) return null
  const op = n[0]
  if (op === 'u+' && n.length === 2) return intExprRange(n[1], nameRange)
  // A present typed element retains the all-writers hull proved for its
  // receiver. A possible miss is undefined, not an integer in that hull.
  if (op === '[]' && n.length === 3 && typeof n[1] === 'string') {
    // (an element of a dense array of words read inside its length: summary wordReadRange)
    const view = ctx.summary?.at(ctx.func.current), words = view?.wordReadRange?.(n)
    if (words) return words
    const rep = repOf(n[1]), range = rep?.arrayElemRange
    if (range) {
      const len = ctx.func?.typedLen?.get(n[1]) ?? rep.arrayLen
      const index = intExprRange(n[2], nameRange)
      if (len != null && index && index[0] >= 0 && index[1] < len) return range
    }
    // (no hull of its writers: a typed array's integers are its width's, where the summary
    // holds the read inside the count, typedReadRange)
    return view?.typedReadRange?.(n) ?? null
  }
  // A typed array's `.length` (element count) is bounded by wasm32's own hard
  // linear-memory ceiling: a SINGLE allocation can span at most the whole
  // address space, 2^32 BYTES (WebAssembly core spec, memory32 limit — 65536
  // pages × 64 KiB), less the 8-byte length word before its data and the
  // word at address 0 no allocation takes, and elemCount = byteLength /
  // elementByteWidth exactly (no rounding — layout.js's SHIFT/stride
  // convention). This is universal and unconditional (no allocator-size-class
  // assumption, no `--memory` flag assumption) — it holds even for a receiver
  // that later grows to fill all of memory. Useful (≤ i32 range) for element
  // widths ≥ 2 bytes: a 1-byte element's ceiling is near 2^32, left unbounded.
  if (op === '.' && n.length === 3 && n[2] === 'length' && typeof n[1] === 'string') {
    const len = ctx.func?.typedLen?.get(n[1]) ?? repOf(n[1])?.arrayLen ?? keptLen(n[1])
    if (len != null) return [len, len]
    // An array's elements are eight bytes each in the same 2^32-byte memory:
    // its count is below 2^29, whatever it grows to.
    if (repOf(n[1])?.val === VAL.ARRAY) return [0, 0x1fffffff]
    const cap = typedLengthCap(n[1])
    if (cap != null) return [0, cap]
    // A typed array of a width the program does not name (a constructor a
    // table picks) reads its length as the signed word of its byte count's
    // shift (module/core.js `__len`): a word, whatever the count.
    if (typedElements(n[1])) return [I32_MIN, I32_MAX]
  }
  if (op === '?:' && n.length === 4) {
    const a = intExprRange(n[2], nameRange), b = intExprRange(n[3], nameRange)
    return a && b ? [Math.min(a[0], b[0]), Math.max(a[1], b[1])] : null
  }
  if (op === '|' && n.length === 3 && constIntExpr(n[2]) === 0) {
    const x = n[1]
    let a
    if (Array.isArray(x) && x[0] === '/' && x.length === 3) {
      const v = intExprRange(x[1], nameRange), d = constNumExpr(x[2])
      if (!v || !Number.isFinite(d) || d === 0) return null
      const lo = Math.trunc(v[0] / d), hi = Math.trunc(v[1] / d)
      a = [Math.min(lo, hi), Math.max(lo, hi)]
    } else a = intExprRange(x, nameRange)
    // ToInt32 is monotone only inside one signed word; a wrapped hull must
    // stay unknown. Keeping the quotient bound also bounds its later products.
    return a && a[0] >= I32_MIN && a[1] <= I32_MAX ? a : null
  }
  if (op === '&' && n.length === 3) {
    const m = constIntExpr(n[1]) ?? constIntExpr(n[2])
    // `&` is ToInt32: for m ≥ 2^31 the mask bit is the SIGN bit, so the result
    // can be negative (x & 0x80000000 → 0 or -2^31) — only i31-safe masks
    // yield the [0, m] hull.
    if (m != null && m >= 0 && m <= 0x7fffffff) return [0, m]
    // A non-negative word operand bounds the result the same way: `&` only
    // clears its bits (`x & (63 & y)` is [0, 63]).
    const a = intExprRange(n[1], nameRange), b = intExprRange(n[2], nameRange)
    const ha = a && a[0] >= 0 && a[1] <= 0x7fffffff ? a[1] : Infinity
    const hb = b && b[0] >= 0 && b[1] <= 0x7fffffff ? b[1] : Infinity
    if (Math.min(ha, hb) !== Infinity) return [0, Math.min(ha, hb)]
  }
  if (op === '>>>' && n.length === 3) {
    const sh = constIntExpr(n[2])
    if (sh != null) {
      const shift = sh & 31, a = intExprRange(n[1], nameRange)
      // ToUint32 is monotone within either half of one word, but crosses a
      // discontinuity at zero for a signed interval. Otherwise use the full
      // operator bound (only a nonzero shift fits signed integer storage).
      if (a && (a[0] >= 0 && a[1] <= 0xFFFFFFFF || a[0] >= I32_MIN && a[1] < 0))
        return [a[0] >>> shift, a[1] >>> shift]
      if (shift !== 0) return [0, 0xFFFFFFFF >>> shift]
    }
  }
  // `>>` is ToInt32 then a SIGNED shift: the result is always a genuine i32,
  // shifted — sound for ANY operand (even one with no known range of its own,
  // e.g. an unbounded param) purely from the operator's own semantics, same
  // "derive from the op, not the operand" reasoning as `&`/`>>>` just above.
  // Tightened against the operand's own hull when one is known.
  if (op === '>>' && n.length === 3) {
    const sh = constIntExpr(n[2])
    if (sh != null) {
      const s = sh & 31
      const a = intExprRange(n[1], nameRange)
      return a && a[0] >= I32_MIN && a[1] <= I32_MAX
        ? [a[0] >> s, a[1] >> s] : [I32_MIN >> s, I32_MAX >> s]
    }
  }
  // (the negation of a hull that holds 0 may be -0, which no integer hull holds)
  if ((op === 'u-' || op === '-') && n.length === 2) {
    const a = intExprRange(n[1], nameRange)
    return a && (a[0] > 0 || a[1] < 0) ? [-a[1], -a[0]] : null
  }
  // `x % y` of integer hulls (summary/num-range.js): the dividend's sign, below
  // the divisor's magnitude (a `>>>`/`&` form is non-negative by the rules
  // above, so `(s >>> 8) % 6` is [0, 5]). A uint32 dividend (`x >>> 0`, or a
  // name carrying that draw, beyond the i32 hull) is non-negative by
  // construction: `rnd() % 101` is [0, 100].
  if (op === '%' && n.length === 3) {
    const a = intExprRange(n[1], nameRange) ?? ((Array.isArray(n[1]) && n[1][0] === '>>>' && n[1].length === 3)
      || (typeof n[1] === 'string' && repOf(n[1])?.unsigned === true) ? [0, 0xFFFFFFFF] : null)
    const b = a && intExprRange(n[2], nameRange)
    return b ? nrSpan(nrBinary('%', nrInts(a[0], a[1]), nrInts(b[0], b[1]))) : null
  }
  // A rounding is monotone: of a hull, the rounded ends; of a quotient by a
  // literal (`Math.floor(len / 2)`), the quotient's ends rounded.
  if (op === '()' && n.length === 3 && ROUNDINGS[n[1]] && !(Array.isArray(n[2]) && n[2][0] === ',')) {
    const x = n[2]
    let a
    if (Array.isArray(x) && x[0] === '/' && x.length === 3) {
      const v = intExprRange(x[1], nameRange), d = constNumExpr(x[2])
      if (!v || !Number.isFinite(d) || d === 0) return null
      a = [Math.min(v[0] / d, v[1] / d), Math.max(v[0] / d, v[1] / d)]
    } else a = intExprRange(x, nameRange)
    return a ? [ROUNDINGS[n[1]](a[0]), ROUNDINGS[n[1]](a[1])] : null
  }
  // Postfix yields the operand's old numeric value; prefix yields the update.
  if (op === 'postfix' && Array.isArray(n[1]) &&
      (n[1][0] === '++' || n[1][0] === '--') && typeof n[1][1] === 'string')
    return intExprRange(n[1][1], nameRange)
  if ((op === '++' || op === '--') && n.length === 2 && typeof n[1] === 'string') {
    const a = intExprRange(n[1], nameRange)
    return a ? (op === '++' ? [a[0] + 1, a[1] + 1] : [a[0] - 1, a[1] - 1]) : null
  }
  // `Math.imul(a, b)`: the product where it fits one signed word (exact there), any word otherwise
  if (op === '()' && n.length === 3 && n[1] === 'math.imul' && Array.isArray(n[2]) && n[2][0] === ',' && n[2].length === 3) {
    const a = intExprRange(n[2][1], nameRange), b = intExprRange(n[2][2], nameRange)
    if (a && b) {
      const p = [a[0] * b[0], a[0] * b[1], a[1] * b[0], a[1] * b[1]], lo = Math.min(...p), hi = Math.max(...p)
      if (lo >= I32_MIN && hi <= I32_MAX) return [lo, hi]
    }
    return [I32_MIN, I32_MAX]
  }
  if ((op === '+' || op === '-' || op === '*') && n.length === 3) {
    const a = intExprRange(n[1], nameRange), b = intExprRange(n[2], nameRange)
    if (!a || !b) return null
    if (op === '+') return [a[0] + b[0], a[1] + b[1]]
    if (op === '-') return [a[0] - b[1], a[1] - b[0]]
    const p = [a[0] * b[0], a[0] * b[1], a[1] * b[0], a[1] * b[1]]
    return [Math.min(...p), Math.max(...p)]
  }
  return null
}

/** A rounding of a word by a positive literal that one word holds
 *  (`Math.floor(len / 2)`): `{ op, x, d }`, `x` the dividend `isWord` answers
 *  for, where the result's hull fits i32 and no -0 comes out: a floor keeps a
 *  word's zero positive under a positive divisor, a ceiling or a truncation
 *  needs a dividend that is no negative. Storage (type/expr-type.js) and
 *  emission (module/math.js) read the same answer. */
const WORD_ROUNDINGS = { 'math.floor': 'f64.floor', 'math.ceil': 'f64.ceil', 'math.trunc': 'f64.trunc' }
export function roundedQuotient(e, isWord) {
  if (!Array.isArray(e) || e[0] !== '()' || e.length !== 3 || !WORD_ROUNDINGS[e[1]]) return null
  const q = e[2]
  if (!Array.isArray(q) || q[0] !== '/' || q.length !== 3) return null
  const d = constNumExpr(q[2])
  if (!Number.isFinite(d) || d <= 0 || !isWord(q[1])) return null
  const r = intExprRange(e)
  if (!r || r[0] < I32_MIN || r[1] > I32_MAX) return null
  const a = intExprRange(q[1])
  if (e[1] !== 'math.floor' && (!a || a[0] < 0)) return null
  return { op: WORD_ROUNDINGS[e[1]], x: q[1], d, nonNegative: !!a && a[0] >= 0 }
}

/** Multiplying integer carriers cannot produce -0 when no zero-valued
 *  operand can meet a negative one. The operands themselves must exclude -0. */
export const mulRangesKeepZeroSign = (a, b) =>
  !(a[0] <= 0 && a[1] >= 0 && b[0] < 0 || b[0] <= 0 && b[1] >= 0 && a[0] < 0)

/** A numeric product that preserves both signed-i32 magnitude and zero sign.
 *  The callers separately require i32 operands; squaring the same i32 binding
 *  therefore cannot produce -0, even when its interval spans both signs. */
export function mulRangeFitsI32(a, b) {
  const ra = intExprRange(a), rb = intExprRange(b)
  if (!ra || !rb) return false
  if (!(typeof a === 'string' && a === b) && !mulRangesKeepZeroSign(ra, rb)) return false
  const p = [ra[0] * rb[0], ra[0] * rb[1], ra[1] * rb[0], ra[1] * rb[1]]
  return Math.min(...p) >= I32_MIN && Math.max(...p) <= I32_MAX
}

/** Negation must neither overflow signed i32 nor erase the sign of zero. */
export function negRangeFitsI32(a) {
  const r = intExprRange(a)
  return !!r && r[0] > I32_MIN && r[1] <= I32_MAX && (r[1] < 0 || r[0] > 0)
}

/** Interval hull (min-of-los, max-of-his) — null-safe, a missing side returns
 *  the other side's own range unchanged. Generic interval-merge shared by the
 *  typed-value-range family below and any other range-lattice join. */
export function hull(a, b) { return !a ? b && [...b] : !b ? [...a] : [Math.min(a[0], b[0]), Math.max(a[1], b[1])] }

// Dictionary allocation and fixed probes must use the same mask. The largest
// admitted capacity (2^27) fits wasm32 even with 28-byte entries and a header.
export function dictCapacity(length) {
  if (!Number.isInteger(length) || length < 0 || length > 0x2000000) return null
  return length ? 2 ** (32 - Math.clz32(length * 4 - 1)) : 2
}

// Store summaries run without a current function. Resolve only immutable
// module bindings through the same numeric evaluator; never consult local reps.
export function typedValueLiteral(n) {
  const value = constNumExpr(n, name => ctx.scope.constInts?.get(name) ?? null)
  return Number.isInteger(value) ? value : null
}

/** Closed integer hull of an expression, restricted to typedValueLiteral's own
 *  literal-composition-only resolution — see the doc comment above it. */
export function typedValueExprRange(n) {
  const c = typedValueLiteral(n)
  if (c != null) return [c, c]
  if (!Array.isArray(n)) return null
  const op = n[0]
  if (op === '?:') { const a = typedValueExprRange(n[2]), b = typedValueExprRange(n[3]); return a && b ? hull(a, b) : null }
  if (op === '&') {
    const m = typedValueLiteral(n[1]) ?? typedValueLiteral(n[2])
    if (m != null && m >= 0 && m <= 0x7fffffff) return [0, m]
  }
  if (op === '>>>') {
    const s = typedValueLiteral(n[2])
    if (s != null && (int32(s) & 31) !== 0) return [0, 0xFFFFFFFF >>> (int32(s) & 31)]
  }
  if (op === 'u-' || op === '-') {
    if (n.length === 2) { const a = typedValueExprRange(n[1]); return a ? [-a[1], -a[0]] : null }
  }
  if (op === '+' || op === '-' || op === '*') {
    const a = typedValueExprRange(n[1]), b = typedValueExprRange(n[2])
    if (!a || !b) return null
    if (op === '+') return [a[0] + b[0], a[1] + b[1]]
    if (op === '-') return [a[0] - b[1], a[1] - b[0]]
    const p = [a[0] * b[0], a[0] * b[1], a[1] * b[0], a[1] * b[1]]
    return [Math.min(...p), Math.max(...p)]
  }
  return null
}

// Loop-counter RANGE-PROOF lever (audit-#8 P1-2 follow-up to 3b50d504/16f2d7c8):
// a bare counted loop `for (let i = C; i < B; i++)` proves nothing about `i` to
// opBound/intExprRange today — `i` is written by the step, so it never qualifies
// for the decl-range stamp analyze.js gives a never-reassigned local (its own
// "closed integer hull for never-reassigned decls" comment, src/compile/
// analyze.js). Without a range, `i*K`/`i+j`/`B-i` shapes fall through
// addFitsI32/mulFitsI32's magnitude-blind default (opBound's unproven ceiling,
// 2^31 — ONE more than 0x7fffffff, so it fails by construction) all the way to
// the f64 round-trip, which cascades into the vectorizer pattern-matchers
// (they match the raw i32.add/i32.mul shapes) declining.
//
// Lives here (not emit.js) since forCounterRange has exactly ONE dependency —
// intExprRange/constIntExpr, both already leaf-level in this file — and BOTH
// an emit-time consumer (emit.js's ctx.func.refinements channel) and an
// ANALYZE-TIME consumer (analyze-scans.js's stampLoopCounterRanges, through
// forCounterBounds) need the identical proof: the whole point of "the
// canonical range evaluator... shared" (intExprRange's own doc, above).
//
// Returns a real, closed [lo, hi] hull for `name` — sound for the ENTIRE body
// of exactly this loop, nothing more — or null. Two independent proof
// obligations, both required:
//   1. `init` is a decl/assign of `name` to an expression intExprRange can hull
//      (a literal is itself; a name chains through its own already-proven
//      decl-range/refinement — same resolver every other intExprRange consumer
//      shares, so composition is free).
//   2. `cond` is `name < B` / `name <= B` and intExprRange(B) hulls too — a
//      const bound is itself; a typed-array `.length`/module-const bound
//      chains the same way; an unbounded dynamic bound (a raw param, an
//      unproven global) returns null here and admits NOTHING — no heuristic
//      fallback, matching the "the range proof must be REAL" floor.
// `step` must be a KNOWN, monotone integer constant in the SAME direction as
// the guard: increasing (`i++`, `i += K`, `i = i + K`, guard `i < B`/`i <=
// B`) OR, symmetrically, decreasing (`i--`, `i -= K`, `i = i - K`, guard `i >
// B`/`i >= B` — sort's heap-extract `for (end = n-1; end > 0; end--)`):
// monotone motion is what makes the guard's tightened bound a true ceiling
// (increasing) or floor (decreasing) and the init a true floor/ceiling on the
// OTHER side; an unknown/non-self/direction-mismatched step proves nothing
// (and is rejected). Reassignment elsewhere in the body (a closure capture, a
// mid-body write) is NOT checked here — withRefinements (flow-types.js), the
// sole caller, already refuses to install a refinement for any name
// isReassigned finds written in that exact body.
//
// `expr ≡ name + K` for a compile-time integer K (K may be negative) — the
// constant SHIFT a guard comparand can carry without changing which name the
// comparison is really about. `name` itself is K=0. `K - name` is EXCLUDED:
// that's `-name + K`, a sign-flipped (decreasing-into-K) relationship, never
// a same-direction rewrite of `name`'s own motion — same exclusion
// forCounterRange's own step-matcher already applies below. Lets a SHIFTED
// guard (`i + 3 <= n`, base64's `encode`/`decode` shape — INDUCTION-VARIABLE
// FACT project, see .work/archive/todo.md) reuse the identical lo/hi arithmetic as a
// bare-name guard, just against a bound pre-shifted by `-K`.
export function nameShift(expr, name) {
  if (expr === name) return 0
  if (!Array.isArray(expr) || expr.length !== 3) return null
  if (expr[0] === '+') {
    if (expr[1] === name) { const k = constIntExpr(expr[2]); return Number.isInteger(k) ? k : null }
    if (expr[2] === name) { const k = constIntExpr(expr[1]); return Number.isInteger(k) ? k : null }
    return null
  }
  if (expr[0] === '-' && expr[1] === name) { const k = constIntExpr(expr[2]); return Number.isInteger(k) ? -k : null }
  return null
}

// Which name does a relational guard's LHS actually compare — bare, or
// shifted by a compile-time constant (nameShift's own shapes)? Both
// forCounterRange callers need this BEFORE they can even name which
// counter to ask forCounterRange to prove a hull for — `cond[1]` alone
// (the old, pre-shift assumption both call sites made) is only ever a bare
// name for an UNSHIFTED guard; a shifted one (`i + 3 <= n`) has an
// expression there instead.
export function guardCounterName(cond) {
  if (!Array.isArray(cond) || !RELATIONAL_OPS.has(cond[0])) return null
  const lhs = cond[1]
  if (typeof lhs === 'string') return lhs
  if (Array.isArray(lhs) && lhs.length === 3 && lhs[0] === '+') {
    if (typeof lhs[1] === 'string' && constIntExpr(lhs[2]) != null) return lhs[1]
    if (typeof lhs[2] === 'string' && constIntExpr(lhs[1]) != null) return lhs[2]
  }
  if (Array.isArray(lhs) && lhs.length === 3 && lhs[0] === '-' && typeof lhs[1] === 'string' && constIntExpr(lhs[2]) != null) return lhs[1]
  return null
}
// The value a loop's `init` gives `name`, or null. Both source multi-declarations and
// lowering's cached-length sequence may accompany the initializer; a second write rejects it.
export function counterInit(init, name) {
  const inits = Array.isArray(init) && (init[0] === ';' || init[0] === ',') ? init.slice(1) : [init]
  let initExpr = null
  for (const n of inits) {
    const ds = Array.isArray(n) && (n[0] === 'let' || n[0] === 'const') ? n.slice(1) : [n]
    for (const d of ds) {
      if (Array.isArray(d) && d[1] === name) {
        if (d[0] !== '=' || initExpr != null) return null
        initExpr = d[2]
      } else if (isReassigned(d, name)) return null
    }
  }
  return initExpr
}

// A string's length is an i32 field (abi/string.js): below 2^31 by construction.
const STRING_LENGTH_TOP = 0x7fffffff
// An array's elements are eight bytes each in a 2^32-byte memory: fewer than 2^29
// of them (module/core.js DENSE_MAX, the allocation's own limit, is below this).
export const ARRAY_LENGTH_TOP = 0x1fffffff

/** The most elements a receiver of this name can hold, by its kind alone, or null:
 *  an array's are eight bytes each in a 2^32-byte memory, a typed array's of two
 *  bytes or more no more than that memory holds, a string's length an i32 field. */
const lengthTop = (name) => {
  const k = ctx.summary?.at?.(ctx.func?.current)?.kindOfExpr?.(name)
  if (repOf(name)?.val === VAL.ARRAY || k != null && tagOf(k) === K.ARRAY) return ARRAY_LENGTH_TOP
  return typedLengthCap(name) ?? (isStringName(name) ? STRING_LENGTH_TOP : null)
}
/**
 * A counter each pass of a `for` takes up by one, admitted only by the truth of
 * an element read at it: `(d = R[i++])` (the read at the old value, the counter one
 * on, the loop no step of it) or `R[i]` under the step `i++`. An index past the end
 * reads undefined, which is false, so the counter rises only through indices of
 * elements R holds, whatever R the read finds: a test passes below R's length, the
 * step after it reaches the length at most, and a failing `R[i++]` steps once more.
 * → { name, recv, post, top } (post: the step is the read's own; top: the largest
 * value the counter takes, its last step included), else null. The start, and the
 * loop writing neither the counter elsewhere nor the receiver, are the caller's to check.
 */
export function elementCounter(cond, step) {
  const held = (e) => Array.isArray(e) && e[0] === '=' && e.length === 3 && typeof e[1] === 'string' ? e[2] : e
  // A unit's code compared (`s.charCodeAt(i) >= 0`, what a string's `s[i]` tested is written as,
  // plan/unit-codes.js; `s.charCodeAt(i) === 32`): past the string's ends the code is NaN, which
  // fails the comparison as undefined fails the test.
  let test = cond
  if (Array.isArray(cond) && cond.length === 3 && NAN_FAILS.has(cond[0])) test = unitRead(held(cond[1])) ? cond[1] : unitRead(held(cond[2])) ? cond[2] : cond
  const read = held(test), unit = unitRead(read)
  if (!unit && (!Array.isArray(read) || read[0] !== '[]' || read.length !== 3 || typeof read[1] !== 'string')) return null
  const recv = unit ? read[1][1] : read[1], idx = read[2]
  const post = Array.isArray(idx) && idx[0] === 'postfix' && Array.isArray(idx[1]) && idx[1][0] === '++' && typeof idx[1][1] === 'string'
  const name = post ? idx[1][1] : typeof idx === 'string' ? idx : null
  if (!name || name === recv || read !== test && (test[1] === name || test[1] === recv)) return null
  if (post ? step != null && isReassigned(step, name) : !unitStep(step, name)) return null
  const top = unit ? (isStringName(recv) ? STRING_LENGTH_TOP : null) : lengthTop(recv)
  if (top == null) return null
  const last = post ? top + 1 : top
  return last <= I32_MAX ? { name, recv, post, top: last } : null
}
// The comparisons NaN fails, and a string's unit read as its code (`s.charCodeAt(i)`).
const NAN_FAILS = new Set(['>=', '>', '<', '<=', '===', '=='])
const unitRead = (e) => Array.isArray(e) && e[0] === '()' && e.length === 3 && Array.isArray(e[1]) && e[1][0] === '.' && e[1][2] === 'charCodeAt' && typeof e[1][1] === 'string'
// `++i` as a loop's whole step (a Number's step by one, src/normalize.js; a step's postfix is its update).
export const unitStep = (s, name) => Array.isArray(s) && s[0] === '++' && s.length === 2 && s[1] === name
// The induction variable a statement increments by exactly +1, else null: `++i`, the
// step of every Number (src/normalize.js; a statement's postfix is its update), and the
// step of a loop copy's word, `i = (i + 1) | 0` (plan/integral-loops.js: the word's own
// wrap is the step, made after normalization and read by the passes after the copy).
const isLit = (n, k) => Array.isArray(n) && n.length === 2 && n[0] == null && n[1] === k
export function unitIncVar(stmt) {
  if (!Array.isArray(stmt) || typeof stmt[1] !== 'string') return null
  if (stmt[0] === '++') return stmt[1]
  const sum = stmt[0] === '=' && Array.isArray(stmt[2]) && stmt[2][0] === '|' && isLit(stmt[2][2], 0) ? stmt[2][1] : null
  return Array.isArray(sum) && sum[0] === '+' && sum[1] === stmt[1] && isLit(sum[2], 1) ? stmt[1] : null
}

// A step that moves `name` by a fixed amount per pass: `++x`, `--x`, `x += S`, `x -= S`
// (a Number's every step, src/normalize.js) → { name, by, sign }, else null.
export function counterStep(s) {
  if (!Array.isArray(s) || typeof s[1] !== 'string') return null
  const [op, x, v] = s
  if ((op === '++' || op === '--') && s.length === 2) return { name: x, by: 1, sign: op === '++' ? 1 : -1 }
  if (op === '+=' || op === '-=') return { name: x, by: v, sign: op === '+=' ? 1 : -1 }
  return null
}

// The one step moving `iv` each pass (compile/loop-model.js loopFacts): the loop's own,
// alone or beside other counters' (`++i`, `i += 2`, `lo++, hi--`), or where it has none,
// a `while` body's last statement when nothing else there writes it →
// { sign, by } with `by` a positive integer, else null.
export function counterMove(step, body, iv) {
  const of = (s) => {
    const m = counterStep(s)
    if (!m || m.name !== iv) return null
    const by = typeof m.by === 'number' ? m.by : constIntExpr(m.by)
    return Number.isInteger(by) && by > 0 ? { sign: m.sign, by } : null
  }
  if (step != null) {
    const steps = Array.isArray(step) && step[0] === ',' ? step.slice(1) : [step]
    const moves = steps.filter(s => isReassigned(s, iv))
    return moves.length === 1 && !isReassigned(body, iv) ? of(moves[0]) : null
  }
  if (!Array.isArray(body) || body[0] !== ';' || body.length < 2) return null
  const last = body[body.length - 1], m = of(last)
  return m && !isReassigned([';', ...body.slice(1, -1)], iv) ? m : null
}

/** The store sibling of `elementCounter`. An array holds fewer than 2^29
 *  elements: an element store at an index at or past every length it can
 *  reach throws the allocation's RangeError (module/core.js __dense_check,
 *  DENSE_MAX), where a store under a number no index names (2^32 - 1 and
 *  above, a negative one) stores a property and goes on. So a counter a `for`
 *  takes up by one, each round of which that reaches the step stores into a
 *  plain array at an index rising with it (`out[i] = v`, `sol[o + 2] = v`
 *  under `const o = i * 6`, a store statement of the body no `continue` before
 *  it skips), rises only while the store completes: past a store at `a·i + b`
 *  below the length's top, the step takes it to `⌊(top − 1 − b) / a⌋ + 1` at
 *  most, and the first index past the top the stores reach is still an index
 *  (its start's no larger than 2^32 − 2), whose store throws. → that top, the
 *  least of the stores', or null. `startHi` is the start's largest value; the
 *  counter written nowhere but its step, and its start, are the caller's. */
export function storeCounterTop(body, name, startHi) {
  const consts = new Map()
  let top = null
  const visit = (stmts) => {
    for (const s of stmts) {
      if (!Array.isArray(s)) continue
      if (s[0] === ';' || s[0] === '{}' && s.length === 2) { if (visit(statementsOf(s))) return true; continue }
      const lhs = s[0] === '=' && s.length === 3 ? s[1] : null
      if (Array.isArray(lhs) && lhs[0] === '[]' && lhs.length === 3 && arrayKindOf(lhs[1])) {
        const f = affineIn(lhs[2], name, consts, 0)
        if (f && f[0] >= 1 && f[0] <= I32_MAX && f[0] * startHi + f[1] <= 0xfffffffe) {
          const t = Math.floor((ARRAY_LENGTH_TOP - 1 - f[1]) / f[0]) + 1
          top = top == null ? t : Math.min(top, t)
        }
      }
      if (s[0] === 'const') for (let k = 1; k < s.length; k++) {
        const d = s[k]
        if (Array.isArray(d) && d[0] === '=' && typeof d[1] === 'string') consts.set(d[1], d[2])
      }
      // (a statement that may take the round to its step leaves the stores after it unproven)
      if (hasOwnContinue(s) || some(s, n => n[0] === 'continue' && n.length > 1)) return true
    }
    return false
  }
  visit(statementsOf(body))
  return top
}
const statementsOf = (b) => Array.isArray(b) && b[0] === '{}' && b.length === 2 ? statementsOf(b[1])
  : Array.isArray(b) && b[0] === ';' ? b.slice(1) : [b]
/** A receiver the summary types a plain array, perhaps missing: a store into it
 *  past every length throws, and so does one into a missing receiver. */
export const arrayKindOf = (recv) => {
  const k = ctx.summary?.at?.(ctx.func?.current)?.kindOfExpr?.(recv)
  return k != null && tagOf(k) === K.ARRAY
}
// `e` as `a·name + b`, literal a and b, through the body's constants declared
// before it (`const o = i * 6`), or null.
export const affineIn = (e, name, consts, depth = 0) => {
  if (e === name) return [1, 0]
  const c = constIntExpr(e)
  if (c != null) return [0, c]
  if (typeof e === 'string') return depth < 4 && consts.has(e) ? affineIn(consts.get(e), name, consts, depth + 1) : null
  if (!Array.isArray(e) || e.length !== 3) return null
  const op = e[0]
  if (op === '+' || op === '-') {
    const p = affineIn(e[1], name, consts, depth), q = p && affineIn(e[2], name, consts, depth)
    return q ? (op === '+' ? [p[0] + q[0], p[1] + q[1]] : [p[0] - q[0], p[1] - q[1]]) : null
  }
  if (op === '*') {
    const k = constIntExpr(e[1]), m = k == null ? constIntExpr(e[2]) : null
    const p = k != null ? affineIn(e[2], name, consts, depth) : m != null ? affineIn(e[1], name, consts, depth) : null
    const s = k ?? m
    return p ? [p[0] * s, p[1] * s] : null
  }
  return null
}
/** A typed array of elements, as the summary names it: no DataView, whose
 *  `length` is undefined (summary/kind.js isCount: an element aux proves it). */
const typedElements = (name) => {
  const k = ctx.summary?.at?.(ctx.func?.current)?.kindOfExpr?.(name)
  if (k == null || tagOf(k) !== K.TYPED || paramOf(k) === UNKNOWN) return false
  const aux = typedAux(k)
  return aux === UNKNOWN || !(aux & DATA_VIEW_FLAG)
}
const isStringName = (name) => repOf(name)?.val === VAL.STRING || ctx.summary?.at?.(ctx.func?.current)?.kindOfExpr?.(name) === STRING
const operands = (args) => Array.isArray(args) && args[0] === ',' ? args.slice(1) : [args]
/** The top of an expression's hull where the hull has no finite bottom: the least top
 *  of a minimum's operands, a string's length, a conditional's larger arm. */
export const topOf = (e, rangeOf = intExprRange) => {
  const r = rangeOf(e)
  if (r) return r[1]
  if (!Array.isArray(e)) return null
  // (an assignment's value is its right side)
  if (e[0] === '=' && e.length === 3 && typeof e[1] === 'string') return topOf(e[2], rangeOf)
  if (e[0] === '()' && e[1] === 'math.min' && e.length === 3) {
    const tops = operands(e[2]).map(a => topOf(a, rangeOf)).filter(t => t != null)
    return tops.length ? Math.min(...tops) : null
  }
  if (e[0] === '()' && e[1] === 'math.max' && e.length === 3) {
    const tops = operands(e[2]).map(a => topOf(a, rangeOf))
    return tops.every(t => t != null) ? Math.max(...tops) : null
  }
  if (e[0] === '?:' && e.length === 4) { const a = topOf(e[2], rangeOf), b = topOf(e[3], rangeOf); return a != null && b != null ? Math.max(a, b) : null }
  if (e[0] === '.' && e.length === 3 && e[2] === 'length' && typeof e[1] === 'string' && isStringName(e[1])) return STRING_LENGTH_TOP
  return null
}
/** The bottom of an expression's hull where the hull has no finite top: the mirror of `topOf`. */
export const bottomOf = (e, rangeOf = intExprRange) => {
  const r = rangeOf(e)
  if (r) return r[0]
  if (!Array.isArray(e)) return null
  if (e[0] === '()' && e[1] === 'math.max' && e.length === 3) {
    const bottoms = operands(e[2]).map(a => bottomOf(a, rangeOf)).filter(t => t != null)
    return bottoms.length ? Math.max(...bottoms) : null
  }
  if (e[0] === '()' && e[1] === 'math.min' && e.length === 3) {
    const bottoms = operands(e[2]).map(a => bottomOf(a, rangeOf))
    return bottoms.every(t => t != null) ? Math.min(...bottoms) : null
  }
  if (e[0] === '?:' && e.length === 4) { const a = bottomOf(e[2], rangeOf), b = bottomOf(e[3], rangeOf); return a != null && b != null ? Math.min(a, b) : null }
  if (e[0] === '.' && e.length === 3 && e[2] === 'length' && typeof e[1] === 'string' && isStringName(e[1])) return 0
  return null
}

export function forCounterRange(init, cond, step, name, rangeOf = intExprRange, body = null) {
  return forCounterBoundsIn(init, cond, step, name, rangeOf, false, body)
}

/** The counter's complete width, allowing a bounded positive step magnitude.
 *  A varying step has no exact stride: consumers needing trips/stride continue
 *  to use forCounterRange. Its largest step still bounds the final overshoot. */
export function forCounterBounds(init, cond, step, name, rangeOf = intExprRange, body = null) {
  return forCounterBoundsIn(init, cond, step, name, rangeOf, true, body)
}

function forCounterBoundsIn(init, cond, step, name, rangeOf, rangedStep, body) {
  if (!Array.isArray(cond) || !RELATIONAL_OPS.has(cond[0])) return null
  const shift = nameShift(cond[1], name)
  if (shift == null) return null
  const increasing = cond[0] === '<' || cond[0] === '<='
  const initExpr = counterInit(init, name)
  if (initExpr == null) return null
  const positive = e => {
    const k = constIntExpr(e)
    if (k != null && k > 0) return k
    if (!rangedStep) return null
    const r = rangeOf(e)
    return r && Number.isSafeInteger(r[0]) && Number.isSafeInteger(r[1]) && r[0] > 0 ? r : null
  }
  // (only the mutation matters in a discarded loop step: prepare and src/normalize.js drop its postfix)
  // A Number's step (src/normalize.js) is `++`/`--` or `+=`/`-=` an amount: the one moving
  // `name` in the guard's own direction. Exact-stride queries return a positive constant
  // magnitude. Width-only queries may instead accept its closed positive integer hull.
  const stepMatches = (s) => !Array.isArray(s) || s[1] !== name ? null
    : s[0] === (increasing ? '++' : '--') ? 1 : s[0] === (increasing ? '+=' : '-=') ? positive(s[2]) : null
  let stepOK = null
  for (const s of Array.isArray(step) && step[0] === ',' ? step.slice(1) : [step]) {
    const magnitude = stepMatches(s)
    if (magnitude != null) {
      if (stepOK != null) return null
      stepOK = magnitude
    } else if (isReassigned(s, name)) return null
  }
  if (stepOK == null) return null
  const initRange = rangeOf(initExpr)
  // A bound no hull closes on both sides still closes the counter on the side it
  // runs toward: `i < Math.min(len, s.length)` rises below a string's length.
  // (a bound the loop declares beside the counter holds its initializer where
  // the loop, `body` given, writes it nowhere: `l = l + 1` in the body moves it)
  let boundRange0 = rangeOf(cond[2])
  if (!boundRange0) {
    const b = cond[2], held = typeof b === 'string' && body != null && ![body, cond, step].some(r => r != null && isReassigned(r, b))
    const bound = (held ? counterInit(init, b) : null) ?? b
    const side = increasing ? topOf(bound, rangeOf) : bottomOf(bound, rangeOf)
    if (side != null) boundRange0 = increasing ? [-Infinity, side] : [side, Infinity]
  }
  if (!initRange || !boundRange0) return null
  const boundRange = [boundRange0[0] - shift, boundRange0[1] - shift]
  const lo = increasing ? initRange[0] : boundRange[0] + (cond[0] === '>' ? 1 : 0)
  const hi = increasing ? boundRange[1] - (cond[0] === '<' ? 1 : 0) : initRange[1]
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || lo > hi) return null
  const result = [lo, hi]
  result.step = typeof stepOK === 'number' ? stepOK : null
  const maxStep = typeof stepOK === 'number' ? stepOK : stepOK[1]
  // At the guard the counter holds its initial value or a body value one step on.
  result.test = increasing ? [lo, Math.max(initRange[1], hi + maxStep)] : [Math.min(initRange[0], lo - maxStep), hi]
  return result
}

export const NO_VALUE = Symbol('no-static-property-key')

/** A nonzero masked unsigned shift removes the uint32 sign bit. */
export function unsignedShiftFitsI32(count) {
  const shift = staticValue(count)
  return typeof shift === 'number' && (int32(shift) & 31) !== 0
}


export function staticPropertyKey(node) {
  const value = staticValue(node)
  return value === NO_VALUE ? null : String(value)
}

export function staticValue(node) {
  if (node === undefined) return undefined
  if (node === null || typeof node === 'number' || typeof node === 'boolean') return node
  if (typeof node === 'string') return ctx.scope.constStrs?.get(node) ?? NO_VALUE
  if (!Array.isArray(node)) return NO_VALUE

  const op = node[0]
  const arity = node.length - 1
  if (op == null) return arity ? node[1] : undefined
  if (op === 'str') return node[1]
  // parse.js's `NaN` marker: a value like any literal (`{NaN: v}` names "NaN").
  if (op === 'nan') return NaN
  // parse.js tags a literal bool as `['bool', 1|0]` (self-compile kernel boundary
  // marker — the same convention as bigint literals' `['bigint', decimalStr]`,
  // see kind.js), where native subscript's own literal shape `[, true]` would
  // also work (caught by op==null above) but degrades once self-compiled.
  // Recover the boolean from its 0/1 carrier so const-folded keys/conditions
  // resolve on the kernel leg (e.g. `{ [true ? 3 : 4]: 5 }`).
  if (op === 'bool') { const c = staticValue(node[1]); return c === NO_VALUE ? NO_VALUE : !!c }
  if (op === '[]' && arity === 1) return staticValue(node[1])
  // Member read of a module-const object-literal scalar field (`KIND.BARE`) —
  // registry populated at the const decl (prepare/index.js, beside constStrs).
  // has() before get(): a legitimately-undefined field must not fold.
  if (op === '.' && typeof node[1] === 'string' && typeof node[2] === 'string') {
    const fields = ctx.scope.constObjFields?.get(node[1]) ?? (ctx.scope.chain?.[node[1]] != null ? ctx.scope.constObjFields?.get(ctx.scope.chain[node[1]]) : undefined)
    if (fields?.has(node[2])) return fields.get(node[2])
    return NO_VALUE
  }
  if (op === '()' && node[1] === 'String' && arity === 2) {
    const value = staticValue(node[2])
    return value === NO_VALUE ? NO_VALUE : String(value)
  }
  if (op === '()' && node[1] === 'Number' && arity === 2) {
    const value = staticValue(node[2])
    return value === NO_VALUE ? NO_VALUE : Number(value)
  }
  if (op === '?:' || op === '?') {
    const cond = staticValue(node[1])
    return cond === NO_VALUE ? NO_VALUE : staticValue(cond ? node[2] : node[3])
  }
  if (op === '&&' || op === '||') {
    const left = staticValue(node[1])
    if (left === NO_VALUE) return NO_VALUE
    return op === '&&' ? (left ? staticValue(node[2]) : left) : (left ? left : staticValue(node[2]))
  }
  if (op === '??') {
    const left = staticValue(node[1])
    return left === NO_VALUE ? NO_VALUE : left == null ? staticValue(node[2]) : left
  }

  if (arity === 1) {
    const value = staticValue(node[1])
    if (value === NO_VALUE) return NO_VALUE
    // Parser emits raw `-`/`+` for both unary and binary; prep later normalizes
    // unary to `u-`/`u+`, but staticPropertyKey runs on raw parser AST.
    if (op === 'u+' || op === '+') return +value
    if (op === 'u-' || op === '-') return -value
    if (op === '!') return !value
    if (op === '~') return typeof value === 'bigint' ? ~value : ~int32(Number(value))
    return NO_VALUE
  }

  if (arity === 2) {
    const left = staticValue(node[1])
    const right = staticValue(node[2])
    if (left === NO_VALUE || right === NO_VALUE) return NO_VALUE
    switch (op) {
      case '+': return typeof left === 'string' || typeof right === 'string' ? String(left) + String(right) : Number(left) + Number(right)
      case '-': return Number(left) - Number(right)
      case '*': return Number(left) * Number(right)
      case '/': return Number(left) / Number(right)
      case '%': return Number(left) % Number(right)
      case '**': return Number(left) ** Number(right)
      case '&': return int32(Number(left)) & int32(Number(right))
      case '|': return int32(Number(left)) | int32(Number(right))
      case '^': return int32(Number(left)) ^ int32(Number(right))
      case '<<': return int32(Number(left)) << int32(Number(right))
      case '>>': return int32(Number(left)) >> int32(Number(right))
      case '>>>': return int32(Number(left)) >>> int32(Number(right))
      default: return NO_VALUE
    }
  }

  return NO_VALUE
}

/** Decode a `['{}', ...]` AST's children into `{names, values}`, or null if any
 *  property is non-static-key (computed key, spread, shorthand). Matches the
 *  emitter's flatten rule for comma-grouped props. Used by collectProgramFacts,
 *  narrowSignatures, and objLiteralSchemaId; the emitter (module/object.js)
 *  does its own decoding because it must handle the spread/computed-key paths. */
/** The static props of an object literal: `{ names, values, brand }`, or null
 *  when a key is computed, spread or shorthand. A class instance's brand
 *  entry (ast.js BRAND) is the schema salt, not a slot: it is split off. */
export function staticObjectProps(args) {
  const raw = args.length === 1 && Array.isArray(args[0]) && args[0][0] === ',' ? args[0].slice(1) : args
  const names = [], values = []
  let brand = null
  for (const p of raw) {
    if (!Array.isArray(p) || p[0] !== ':' || typeof p[1] !== 'string') return null
    if (isBrand(p[1])) { brand = p[1]; continue }
    names.push(p[1]); values.push(p[2])
  }
  return names.length || brand ? { names, values, brand } : null
}

export function staticArrayElems(expr) {
  if (!Array.isArray(expr)) return null
  if (expr[0] === '[') return expr.slice(1)
  if (expr[0] !== '[]' || expr.length >= 3) return null
  const arg = expr[1]
  if (arg == null) return []
  return Array.isArray(arg) && arg[0] === ',' ? arg.slice(1) : [arg]
}

export function staticArrayLen(expr) {
  const elems = staticArrayElems(expr)
  return elems && !elems.some(e => Array.isArray(e) && e[0] === '...') ? elems.length : null
}

/** Schema-id for an object literal expression. Returns null on dynamic keys, spread, shorthand. */
export function objLiteralSchemaId(expr) {
  if (!Array.isArray(expr) || expr[0] !== '{}' || !ctx.schema?.register) return null
  const parsed = staticObjectProps(expr.slice(1))
  return parsed ? ctx.schema.register(parsed.names, parsed.brand) : null
}

/** Canonical content key for an inplace/structInline replace-store site —
 *  the ','-wrapper around literal props is normalized away between plan and
 *  emit, so flatten before serializing. Shared by scanInplaceStores (plan),
 *  structInlinePass (eligibility), and the emit arms; lives here so the
 *  three importers stay acyclic (the self-compile resolver rejects cycles). */
export const inplaceKey = (arrName, lit) => {
  const props = lit.slice(1)
  const flat = props.length === 1 && Array.isArray(props[0]) && props[0][0] === ',' ? props[0].slice(1) : props
  return `${arrName}|${nodeKey(flat)}`
}

/** K schema-ordered field-value AST nodes of an object literal `{S}` — the
 *  cell-store order for a structInline `.push({S})` / `a[i] = {S}` — or null if
 *  `lit` is not a plain static-key `{}` literal carrying exactly schema `sid`'s
 *  fields. Mapped by name into schema order so sites with differing key order
 *  flatten to the same cell run. */
export function structLiteralFields(lit, sid) {
  if (!Array.isArray(lit) || lit[0] !== '{}') return null
  const parsed = staticObjectProps(lit.slice(1))
  const schema = ctx.schema.list[sid]
  if (!parsed || parsed.names.length !== schema.length) return null
  const byName = new Map()
  for (let i = 0; i < parsed.names.length; i++) byName.set(parsed.names[i], parsed.values[i])
  const out = []
  for (const name of schema) {
    if (!byName.has(name)) return null
    out.push(byName.get(name))
  }
  return out
}

/** Resolve schemaId of an expression, given a per-function schemaId map for locals.
 *  Used for both intra-function arr elem-schema observation and func.arrayElemSchema
 *  return inference. Recognizes: object literals, var names with bound schemaId,
 *  user fn calls with narrowed result schema, ?: / && / || when both branches agree. */
export function exprSchemaId(expr, localSchemaMap) {
  if (typeof expr === 'string') {
    if (localSchemaMap?.has(expr)) return localSchemaMap.get(expr)
    return ctx.schema?.idOf?.(expr) ?? null
  }
  if (!Array.isArray(expr)) return null
  const op = expr[0]
  if (op === '{}') return objLiteralSchemaId(expr)
  if (op === '()' && typeof expr[1] === 'string') {
    const f = ctx.funcs.map?.get(expr[1])
    if (f?.valResult === VAL.OBJECT && f.sig?.ptrAux != null) return f.sig.ptrAux
    return null
  }
  if (op === '?:') {
    const a = exprSchemaId(expr[2], localSchemaMap)
    const b = exprSchemaId(expr[3], localSchemaMap)
    return a != null && a === b ? a : null
  }
  if (op === '&&' || op === '||') {
    const a = exprSchemaId(expr[1], localSchemaMap)
    const b = exprSchemaId(expr[2], localSchemaMap)
    return a != null && a === b ? a : null
  }
  return null
}

/** Whether the active frame may own an inline carrier. structInlinePass and
 *  unionInlinePass prove a layout per binding by walking named functions
 *  with their settled reps. The module start frame and closure frames settle
 *  their reps after that proof, so no walk ever owns their bindings: they hold
 *  plain arrays, and the passes verify them only as consumers. */
const carrierFrame = () => !ctx.func.atModuleScope && !ctx.func.closure

/** Closed-union inline carrier for `name` (Array of a packed heterogeneous
 *  union — unionInlinePass). Same function-local-only rule as
 *  inlineArraySid, keyed by the rep's canonical set. */
export function inlineArrayUnion(name) {
  if (typeof name !== 'string') return null
  if (ctx.scope.globals?.has(name) || !carrierFrame()) return null
  const set = ctx.func.localReps?.get(name)?.arrayElemSchemaSet
  if (!set || set.length < 2) return null
  const key = set.join(',')              // canonical key — tiny join, no expando on the shared rep array
  const u = ctx.schema.inlineUnion?.get(key)
  return u ? { key, sids: u.sids, stride: u.stride } : null
}

export function inlineArraySid(name) {
  if (typeof name !== 'string') return null
  // structInline is keyed on the per-function `localReps` rep, so it is only
  // consistent for a *function-local* array — a write site and a read site in the
  // same frame agree. A module-global array is read across functions whose frames
  // carry no rep for it, so the carrier would diverge: `G.push({a,b})` in one
  // function flattens the struct into K cells, while `G.length` / `G[i].a` in
  // another sees a plain array (K=1) and reads garbage. Never inline a global's
  // element struct — the plain Array<ptr> representation is consistent everywhere.
  if (ctx.scope.globals?.has(name) || !carrierFrame()) return null
  const sid = ctx.func.localReps?.get(name)?.arrayElemSchema
  return sid != null && ctx.schema.inlineArray?.has(sid) ? sid : null
}
