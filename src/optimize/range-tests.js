/**
 * Tests of a word against the ends of ranges, one unsigned comparison each: the
 * conjunction of a bounds check, the letters of either case, the head of a round testing
 * the numbers it carries. The peephole folds those the source wrote (optimize/peephole.js),
 * the integer pass those it makes of numbers it holds in integer registers
 * (optimize/int-narrow.js).
 *
 * @module optimize/range-tests
 */
import { quiet } from './op-sets.js'

// Two tests of one word against the ends of a range, in one conjunction:
// `x >= A & x <= B` (A <= B) is `x - A <=u B - A`: subtracting A moves the range to
// start at zero, and a word below it wraps past every such bound unsigned. From
// zero it is `x <u B + 1`. The tests may sit anywhere in a chain of `i32.and`s (the
// conjunction of a bounds check `x >= 0 && x < W && y >= 0 && y < H`): the pair
// becomes one test where its first stood. A 64-bit word folds the same, its ends safe
// integers. Words below one power of two share the test: each is where their bits
// joined are, `(x - A | y - C) <u 2^k` (a grid of a power-of-two side, the head of a
// round testing the numbers it carries, optimize/specialize.js), where nothing in the
// chain writes or calls. Null when nothing folds.
const I32_MAX = 2147483647, I32_MIN = -2147483648, I64_END = 2 ** 53 - 2
/** The literal `n` of an `ty` ('i32' or 'i64') word: an i32 signed, an i64 a safe integer
 *  within ±I64_END; null for any other node. */
const constOf = (n, ty) => {
  if (!Array.isArray(n) || n[0] !== ty + '.const') return null
  const v = Number(n[1])
  return !Number.isInteger(v) ? null : ty === 'i32' ? v | 0 : Math.abs(v) <= I64_END ? v : null
}
const constI32 = (n) => constOf(n, 'i32')
const sameWord = (a, b) => Array.isArray(a) && Array.isArray(b) && a[0] === 'local.get' && b[0] === 'local.get' && a[1] === b[1] && a.length === 2 && b.length === 2
/** A binary test of an integer word: its type and operator (`['i64', 'ge_s']`), or null. */
const wordTest = (t) => {
  if (!Array.isArray(t) || t.length !== 3 || typeof t[0] !== 'string') return null
  const ty = t[0].slice(0, 3)
  return ty === 'i32' || ty === 'i64' ? [ty, t[0].slice(4)] : null
}
/** `x >= A` (as x >= A, x > A-1, A <= x, A-1 < x): [x, A, type], or null. */
const atLeast = (t) => {
  const w = wordTest(t)
  if (!w) return null
  const ty = w[0], op = w[1], end = ty === 'i32' ? I32_MAX : I64_END, c1 = constOf(t[1], ty), c2 = constOf(t[2], ty)
  if (op === 'ge_s' && c2 != null) return [t[1], c2, ty]
  if (op === 'gt_s' && c2 != null && c2 < end) return [t[1], c2 + 1, ty]
  if (op === 'le_s' && c1 != null) return [t[2], c1, ty]
  if (op === 'lt_s' && c1 != null && c1 < end) return [t[2], c1 + 1, ty]
  return null
}
/** `x <= B` (as x <= B, x < B+1, B >= x, B+1 > x): [x, B, type], or null. */
const atMost = (t) => {
  const w = wordTest(t)
  if (!w) return null
  const ty = w[0], op = w[1], end = ty === 'i32' ? I32_MIN : -I64_END, c1 = constOf(t[1], ty), c2 = constOf(t[2], ty)
  if (op === 'le_s' && c2 != null) return [t[1], c2, ty]
  if (op === 'lt_s' && c2 != null && c2 > end) return [t[1], c2 - 1, ty]
  if (op === 'ge_s' && c1 != null) return [t[2], c1, ty]
  if (op === 'gt_s' && c1 != null && c1 > end) return [t[2], c1 - 1, ty]
  return null
}
/** `x <u b`: a 64-bit word below 2^31 as at most its last value, `x <=u 2^31 - 1`, the bound
 *  x64 reads in the instruction (a 64-bit compare's immediate is 32 bits, sign-extended). */
const below = (x, b, ty) => ty === 'i64' && b === 2147483648 ? ['i64.le_u', x, ['i64.const', b - 1]]
  : [ty + '.lt_u', x, [ty + '.const', ty === 'i32' ? b | 0 : b]]
/** The test that `x` lies in [lo, hi], one comparison. */
const inRange = (x, lo, hi, ty) => lo === 0 ? below(x, hi + 1, ty)
  : [ty + '.le_u', [ty + '.sub', x, [ty + '.const', ty === 'i32' ? lo | 0 : lo]], [ty + '.const', ty === 'i32' ? (hi - lo) | 0 : hi - lo]]
/** A test of `X` below a power of two (`X <u 2^k`, `X <=u 2^k - 1`): [X, 2^k, type], or null. */
const belowPow2 = (t) => {
  const w = wordTest(t)
  if (!w || w[1] !== 'lt_u' && w[1] !== 'le_u') return null
  const c = constOf(t[2], w[0])
  if (c == null) return null
  let b = (w[0] === 'i32' ? c >>> 0 : c) + (w[1] === 'le_u' ? 1 : 0)
  // (an i32 bound of 2^32 is no test at all)
  if (b < 1 || w[0] === 'i32' && b > 2147483648) return null
  for (let r = b; r > 1; r /= 2) if (r % 2) return null
  return [t[1], b, w[0]]
}
export function foldRangeChecks(node) {
  const terms = []
  const flat = (n) => { if (Array.isArray(n) && n[0] === 'i32.and' && n.length === 3) { flat(n[1]); flat(n[2]) } else terms.push(n) }
  flat(node)
  let did = false
  for (let i = 0; i < terms.length; i++) {
    const lo = atLeast(terms[i])
    if (!lo) continue
    for (let j = 0; j < terms.length; j++) {
      const hi = j !== i && atMost(terms[j])
      if (!hi || hi[2] !== lo[2] || !sameWord(lo[0], hi[0]) || lo[1] > hi[1] || !Number.isSafeInteger(hi[1] - lo[1])) continue
      terms[i] = inRange(lo[0], lo[1], hi[1], lo[2])
      terms.splice(j, 1)
      if (j < i) i--
      did = true
      break
    }
  }
  if (terms.length > 1 && terms.every(quiet)) for (let i = 0; i < terms.length; i++) {
    const a = belowPow2(terms[i])
    if (!a) continue
    let x = a[0]
    for (let j = i + 1; j < terms.length; j++) {
      const b = belowPow2(terms[j])
      if (!b || b[1] !== a[1] || b[2] !== a[2]) continue
      x = [a[2] + '.or', x, b[0]]
      terms.splice(j--, 1)
    }
    if (x !== a[0]) { terms[i] = below(x, a[1], a[2]); did = true }
  }
  return did ? terms.reduce((a, b) => ['i32.and', a, b]) : null
}

// Two ranges of one word a bit apart, in one disjunction: `x in [A, B] | x in [A + k,
// B + k]` with k a power of two and bit k clear across [A, B] (the letters of either
// case, `[65, 90] | [97, 122]`, k = 32) is `(x | k) in [A + k, B + k]`: a word with
// bit k set is itself, one with it clear moves up by k, onto the second range from
// the first. The tests are the folded range tests above, anywhere in a chain of
// `i32.or`s; the pair becomes one test where its first stood. Null when no pair is found.
/** `x in [lo, hi]` as folded (x <u C, x - A <=u W), A >= 0: [x, lo, hi], or null. */
const rangeTest = (t) => {
  if (!Array.isArray(t) || t.length !== 3) return null
  const c = constI32(t[2])
  if (c == null || c < 0) return null
  if (t[0] === 'i32.lt_u' && c > 0 && Array.isArray(t[1]) && t[1][0] === 'local.get') return [t[1], 0, c - 1]
  if (t[0] === 'i32.le_u' && Array.isArray(t[1]) && t[1][0] === 'i32.sub' && t[1].length === 3) {
    const a = constI32(t[1][2])
    if (a != null && a >= 0 && a + c <= I32_MAX && Array.isArray(t[1][1]) && t[1][1][0] === 'local.get') return [t[1][1], a, a + c]
  }
  return null
}
export function foldRangeUnions(node) {
  const terms = []
  const flat = (n) => { if (Array.isArray(n) && n[0] === 'i32.or' && n.length === 3) { flat(n[1]); flat(n[2]) } else terms.push(n) }
  flat(node)
  let did = false
  for (let i = 0; i < terms.length; i++) {
    const a = rangeTest(terms[i])
    if (!a) continue
    for (let j = 0; j < terms.length; j++) {
      const b = j !== i && rangeTest(terms[j])
      if (!b || !sameWord(a[0], b[0])) continue
      const [lo, hi] = a[1] < b[1] ? [a, b] : [b, a], k = hi[1] - lo[1]
      // (bit k clear across the lower range: its ends agree on every bit from k up, and bit k is clear)
      if (hi[2] - hi[1] !== lo[2] - lo[1] || k <= 0 || (k & (k - 1)) || (lo[1] & k) || Math.floor(lo[1] / k) !== Math.floor(lo[2] / k)) continue
      terms[i] = ['i32.le_u', ['i32.sub', ['i32.or', a[0], ['i32.const', k]], ['i32.const', hi[1]]], ['i32.const', hi[2] - hi[1]]]
      terms.splice(j, 1)
      if (j < i) i--
      did = true
      break
    }
  }
  return did ? terms.reduce((x, y) => ['i32.or', x, y]) : null
}
