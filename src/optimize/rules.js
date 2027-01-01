/**
 * Local rewrites of WAT as one table. A row claims that one tree computes what
 * another does, under a condition on the first tree's constants and in a stated
 * sense of "the same" (its relation, below); one matcher applies the rows, and a
 * pass that rewrites trees bottom-up applies a list of them where its chain of
 * tests stood: fusedRewrite's walk (WALK, and HELPERS outside the helpers' own
 * bodies), foldWrappedWords (WORDS, and LATE after watr), foldLoadCasts (LOADS).
 *
 * A row is `[name, relation, match, out, when]`:
 *   match  a tree with holes: `'?x'` any subtree (or, in a constant's immediate,
 *          its value), `'?'` any subtree unnamed, `['?x', P]` a subtree matching
 *          P named x, `'?*m'` (last in a list) the rest of the list. A constant's
 *          immediate is matched by the value it spells: an i32 as its word (so
 *          `(i32.const 4294967295)` is -1), an i64 as a BigInt of 64 bits, a
 *          float as a number; a NaN's payload spells no value and matches no
 *          constant. Every node matches with its own arity.
 *   out    the replacement: a tree in which a named hole is the subtree it named
 *          (the node itself, with what the emitter marked on it), a rest hole is
 *          spliced and a function is called with the holes' values in the order
 *          they first appear in match; or such a function giving the whole tree.
 *   when   null, or a function of the holes' values (the same order): the row's
 *          condition on its constants.
 *
 * Relations: what "computes the same" means for a row, checked as stated.
 *   EXACT        the same bits on every input, and a trap exactly where the
 *                pattern traps.
 *   NAN          EXACT but for a NaN's payload (arithmetic leaves it to the
 *                engine).
 *   FEWER_TRAPS  the same where neither side traps; the replacement traps on
 *                a subset of the inputs the pattern traps on, never on another.
 *                A row removes a trap only under an invariant of jz's that makes
 *                the trap unreachable, named in its comment.
 * The rules that stay code (peephole.js and its neighbours) state theirs in the
 * same terms, two more among them: equal where an address sum does not wrap
 * (the memarg fold), and equal up to memory after a trap (merged byte stores).
 *
 * test/rules.js checks every row: for each tuple of constants on a grid that
 * the row's condition admits (each constant spelled as the IR holds it: numbers,
 * a word past 2^31, hex, a sign, `_`), it assembles both trees with watr and runs
 * them over a grid of arguments of each hole's type: the edges of i32 and i64
 * (zero, ±1, the words' bounds, powers of two and their neighbours), of f64 passed
 * as bits (zeros of both signs, the infinities, NaNs of several payloads and both
 * signs, the integer and word bounds, subnormals), NaN boxes of every tag where a
 * runtime helper reads one, addresses at both ends of one page of memory, and
 * random values. It fails where the trees differ on an admitted input by the
 * row's relation. A tuple the condition refuses on which both sides agree is
 * reported, not failed: a condition stricter than the weakest true one. Checked
 * means run on that grid: evidence, not a proof.
 *
 * @module optimize/rules
 */
import { LAYOUT, atomNanHex, BOX_TAG0 } from '../../layout.js'

export const EXACT = 'exact', NAN = 'nan', FEWER_TRAPS = 'fewer traps'
// (the two relations of rules that stay code)
export const NO_WRAP = 'no wrap', AFTER_TRAP = 'memory after a trap'

// ── the matcher ───────────────────────────────────────────────────────────

const isHole = (p) => typeof p === 'string' && p.charCodeAt(0) === 63   // '?'
const isRest = (p) => isHole(p) && p.charCodeAt(1) === 42               // '?*'
const CONSTS = new Set(['i32.const', 'i64.const', 'f32.const', 'f64.const'])

// The number an immediate spells (a sign, `_` between digits, decimal or hex, `inf`), or null.
const NUMERAL = /^(?:0x[0-9a-f]+|\d+(?:\.\d*)?(?:e[-+]?\d+)?)$/i
const spelled = (v) => {
  if (typeof v === 'number') return v
  if (typeof v !== 'string') return null
  const s = v.replace(/_/g, ''), neg = s[0] === '-', body = neg || s[0] === '+' ? s.slice(1) : s
  if (body === 'inf') return neg ? -Infinity : Infinity
  if (!NUMERAL.test(body)) return null
  return neg ? -Number(body) : Number(body)
}
/** The value the immediate `v` of a constant `op` denotes, or null: an i32 its word, an i64 a BigInt, a float a number. */
export const immediate = (op, v) => {
  if (op === 'i64.const') {
    if (typeof v === 'bigint') return BigInt.asIntN(64, v)
    const n = spelled(v)
    if (n === null || !Number.isInteger(n)) return null
    if (typeof v === 'number') return BigInt.asIntN(64, BigInt(v))
    const s = v.replace(/_/g, ''), neg = s[0] === '-'
    const big = BigInt(neg || s[0] === '+' ? s.slice(1) : s)
    return BigInt.asIntN(64, neg ? -big : big)
  }
  const n = spelled(v)
  if (n === null) return null
  return op === 'i32.const' ? (Number.isInteger(n) ? n | 0 : null) : n
}

// Whether `n` matches pattern `p`, pushing the holes' values on `v` in the order they appear.
const match = (p, n, v) => {
  if (isHole(p)) { if (p.length > 1) v.push(n); return true }
  if (!Array.isArray(p)) return p === n
  if (!Array.isArray(n)) return false
  if (isHole(p[0])) { v.push(n); return match(p[1], n, v) }
  const rest = isRest(p[p.length - 1]), len = rest ? p.length - 1 : p.length
  if (rest ? n.length < len : n.length !== len) return false
  if (p[0] !== n[0]) return false
  if (CONSTS.has(p[0]) && len === 2) {
    const k = immediate(p[0], n[1])
    if (k === null) return false
    if (isHole(p[1])) { if (p[1].length > 1) v.push(k); return true }
    return k === p[1]
  }
  for (let i = 1; i < len; i++) if (!match(p[i], n[i], v)) return false
  if (rest) v.push(n.slice(len))
  return true
}

// The tree `t` with its holes filled from `v` (named by `names`).
const build = (t, v, names) => {
  if (typeof t === 'function') return t(...v)
  if (isHole(t)) return v[names.indexOf(t)]
  if (!Array.isArray(t)) return t
  const out = []
  for (const x of t) {
    if (isRest(x)) out.push(...v[names.indexOf(x)])
    else out.push(build(x, v, names))
  }
  return out
}

// The named holes of a pattern in the order they appear.
const holes = (p, out = []) => {
  if (isHole(p)) { if (p.length > 1) out.push(p); return out }
  if (!Array.isArray(p)) return out
  for (const x of p) holes(x, out)
  return out
}

/** A row of the table: `[name, relation, match, out, when, holes]`. */
export const rule = (name, relation, match, out, when = null) => [name, relation, match, out, when, holes(match)]

/** A list of rows as a matcher applies it: by the op at their pattern's root, in the list's order. */
export const rulesOf = (rows) => {
  const byOp = new Map()
  for (const r of rows) {
    const op = r[2][0]
    let l = byOp.get(op)
    if (!l) byOp.set(op, l = [])
    l.push(r)
  }
  return byOp
}

// (the holes' values of the row being tried: one list for every match, the hosted compiler freeing nothing within a compile)
const V = []
/** The replacement the first row of `rules` (a `rulesOf` list) matching `n` gives, or null. */
export function rewriteBy(rules, n) {
  const rows = rules.get(n[0])
  if (!rows) return null
  for (const r of rows) {
    V.length = 0
    if (match(r[2], n, V) && (r[4] === null || r[4](...V))) return marked(n, build(r[3], V, r[5]))
  }
  return null
}
// A load a row makes of a load it matched, at the matched one's address (a word of a slot, the
// other type's load of its bytes), reads the region the emitter marked on the matched one
// (src/ir/mem-alias.js): the mark goes with it.
const marked = (n, out) => {
  if (!Array.isArray(out) || typeof out[0] !== 'string' || !out[0].includes('.load') || out.mem != null) return out
  const addr = out[out.length - 1]
  const find = (x) => { if (!Array.isArray(x)) return null; if (x !== out && x.mem != null && x[x.length - 1] === addr) return x; for (let i = 1; i < x.length; i++) { const f = find(x[i]); if (f) return f } return null }
  const from = find(n)
  if (from) out.mem = from.mem
  return out
}

// ── the rows ──────────────────────────────────────────────────────────────

// (a power of two as a word, 2^31 among them: its exponent)
const pow2 = (k) => k !== 0 && (k & (k - 1)) === 0
const log2 = (k) => 31 - Math.clz32(k)
// (a mask keeping every bit a shift right by k leaves)
const keeps = (k, m) => { const low = (-1 >>> (k & 31)) | 0; return (m & low) === low }
// (a mask clearing only bits a shift by k drops, on its way left, right and right with the sign)
const DROPS = {
  'i32.shl': (m, k) => m << (k & 31) === -1 << (k & 31),
  'i32.shr_u': (m, k) => m >>> (k & 31) === -1 >>> (k & 31),
  'i32.shr_s': (m, k) => m >> (k & 31) === -1,
}
// (two counts that make one turn of a word)
const turn = (a, b) => (a & 31) + (b & 31) === 32
// (an operand duplicated by a row: a local's read or a constant)
const cheapF64 = (x) => (x[0] === 'local.get' && typeof x[1] === 'string') || (x[0] === 'f64.const' && typeof x[1] === 'number')
const extend = (x) => (x[0] === 'i64.extend_i32_u' || x[0] === 'i64.extend_i32_s') && x.length === 2
// (a memarg for a four-byte access: an alignment past four bytes, which it may not claim, dropped)
const word = (m) => m.filter(x => !(typeof x === 'string' && x.startsWith('align=') && Number(x.slice(6)) > 4))
const NULL_BITS = atomNanHex(1), UNDEF_BITS = atomNanHex(2)

// A constant on its way out of a sum to the root of an address, where the memarg fold makes it the
// access's offset (optimize/peephole.js). An offset adds without wrapping, so the address without
// the constant has to stand inside memory still. A constant below zero leaves a rest above the sum
// it left. One above zero leaves only a sum whose other operand is known to be at least zero:
// `rest0`, which the emitter marks on an index `x + K` where it holds x so (compile/emit/dispatch.js
// emitIndex). `a[i + 3]` from i = -3 reads a[0] at the array's own address; with the 3 in the
// offset the rest is 24 bytes below the array, and below zero for an array that stands under 24.
const leaves = (sum, k) => k < 0 || sum.rest0 === true
// `(x << h) + (k << h)`: a sum whose rest is at least zero where x was (a constant above zero left
// only such a sum)
const scaledSum = (x, k, h) => {
  const sum = ['i32.add', ['i32.shl', x, ['i32.const', h]], ['i32.const', k << h]]
  if (k > 0) sum.rest0 = true
  return sum
}

// What WAT alone licenses.
const ROWS = [
  // x | 0 is x
  rule('or-zero', EXACT, ['i32.or', '?x', ['i32.const', 0]], '?x'),
  rule('or-zero-left', EXACT, ['i32.or', ['i32.const', 0], '?x'], '?x'),
  // `x >>> k` has 32 - k bits: a mask keeping all of them is idle (`(h >>> 23) & 511`)
  rule('and-after-shr_u', EXACT, ['i32.and', ['?s', ['i32.shr_u', '?', ['i32.const', '?k']]], ['i32.const', '?m']], '?s', (s, k, m) => keeps(k, m)),
  rule('and-after-shr_u-left', EXACT, ['i32.and', ['i32.const', '?m'], ['?s', ['i32.shr_u', '?', ['i32.const', '?k']]]], '?s', (m, s, k) => keeps(k, m)),
  // a word scale by a power of two is a shift, which exposes the byte stride to the lane recognizers
  rule('mul-pow2-left', EXACT, ['i32.mul', ['i32.const', '?k'], '?x'], ['i32.shl', '?x', ['i32.const', (k) => log2(k)]], pow2),
  rule('mul-pow2', EXACT, ['i32.mul', '?x', ['i32.const', '?k']], ['i32.shl', '?x', ['i32.const', (x, k) => log2(k)]], (x, k) => pow2(k)),
  // a scaled term moves out of a sum, so the constant beside it can reach the memarg
  rule('add-shl-assoc', EXACT, ['i32.add', '?a', ['i32.add', '?b', ['?c', ['i32.shl', '?', '?']]]], ['i32.add', ['i32.add', '?a', '?b'], '?c']),
  // the constant of a sum lifts to its root, where the memarg fold reads it (`leaves`, above the table)
  rule('add-const-assoc', EXACT, ['i32.add', '?a', ['?s', ['i32.add', '?b', ['?k', ['i32.const', '?v']]]]], ['i32.add', ['i32.add', '?a', '?b'], '?k'], (a, s, b, k, v) => leaves(s, v)),
  rule('add-const-assoc-2', EXACT, ['i32.add', '?a', ['?s', ['i32.add', ['?k', ['i32.const', '?v']], '?b']]], ['i32.add', ['i32.add', '?a', '?b'], '?k'], (a, s, k, v, b) => leaves(s, v)),
  rule('add-const-assoc-3', EXACT, ['i32.add', ['?s', ['i32.add', '?a', ['?k', ['i32.const', '?v']]]], '?b'], ['i32.add', ['i32.add', '?a', '?b'], '?k'], (s, a, k, v, b) => leaves(s, v)),
  rule('add-const-assoc-4', EXACT, ['i32.add', ['?s', ['i32.add', ['?k', ['i32.const', '?v']], '?a']], '?b'], ['i32.add', ['i32.add', '?a', '?b'], '?k'], (s, k, v, a, b) => leaves(s, v)),
  // a shift's count is taken mod 32
  rule('shl-zero', EXACT, ['i32.shl', '?x', ['i32.const', '?k']], '?x', (x, k) => (k & 31) === 0),
  // a constant shifted is a constant: an index written as one (`e[4]`), scaled to its bytes, is the
  // displacement the memarg fold takes into the access's offset
  rule('shl-const', EXACT, ['i32.shl', ['i32.const', '?a'], ['i32.const', '?b']], ['i32.const', (a, b) => a << (b & 31)]),
  // two shifts left are one by the sum of their counts, each taken mod 32, while it is below 32
  rule('shl-shl', EXACT, ['i32.shl', ['i32.shl', '?x', ['i32.const', '?a']], ['i32.const', '?b']], ['i32.shl', '?x', ['i32.const', (x, a, b) => (a & 31) + (b & 31)]], (x, a, b) => (a & 31) + (b & 31) < 32),
  // a shift distributes over a sum modulo 2^32: `(x + K) << S` is `(x << S) + (K << S)`, the memarg's constant
  rule('shl-add', EXACT, ['i32.shl', ['?s', ['i32.add', '?x', ['i32.const', '?k']]], ['i32.const', '?h']], (s, x, k, h) => scaledSum(x, k, h), (s, x, k, h) => h >= 0 && h < 32 && leaves(s, k)),
  rule('shl-add-left', EXACT, ['i32.shl', ['?s', ['i32.add', ['i32.const', '?k'], '?x']], ['i32.const', '?h']], (s, k, x, h) => scaledSum(x, k, h), (s, k, x, h) => h >= 0 && h < 32 && leaves(s, k)),
  // a word converted is a constant: signed by its word, unsigned by its bits
  rule('convert-const', EXACT, ['f64.convert_i32_s', ['i32.const', '?k']], ['f64.const', (k) => k]),
  rule('convert-const-u', EXACT, ['f64.convert_i32_u', ['i32.const', '?k']], ['f64.const', (k) => k >>> 0]),
  // a doubling of a value read once is a sum (an add is the shorter latency)
  rule('mul-two', NAN, ['f64.mul', ['f64.const', 2], '?x'], ['f64.add', '?x', '?x'], cheapF64),
  rule('mul-two-right', NAN, ['f64.mul', '?x', ['f64.const', 2]], ['f64.add', '?x', '?x'], cheapF64),
  // a product or a quotient by one is the value: what a store of 1 leaves where it is forwarded (a matrix's last row)
  rule('mul-one', NAN, ['f64.mul', '?x', ['f64.const', 1]], '?x'),
  rule('mul-one-left', NAN, ['f64.mul', ['f64.const', 1], '?x'], '?x'),
  rule('div-one', NAN, ['f64.div', '?x', ['f64.const', 1]], '?x'),
  // the low word of a high part or'ed with a word is the word: a NaN box's offset
  rule('wrap-or-extend', EXACT, ['i32.wrap_i64', ['i64.or', ['i64.const', '?h'], '?e']], (h, e) => e[1], (h, e) => (h & 0xFFFFFFFFn) === 0n && extend(e)),
  rule('wrap-or-extend-right', EXACT, ['i32.wrap_i64', ['i64.or', '?e', ['i64.const', '?h']]], (e, h) => e[1], (e, h) => (h & 0xFFFFFFFFn) === 0n && extend(e)),
  // a word converted and truncated is the convert (watr's simplifyCast holds it too, for the tail)
  rule('trunc-convert', EXACT, ['f64.trunc', ['?c', ['f64.convert_i32_s', '?']]], '?c'),
  rule('trunc-convert-u', EXACT, ['f64.trunc', ['?c', ['f64.convert_i32_u', '?']]], '?c'),
  // a load's bits are the other type's load of the same eight bytes
  rule('bits-of-load', EXACT, ['i64.reinterpret_f64', ['f64.load', '?*m']], ['i64.load', '?*m']),
  rule('float-of-load', EXACT, ['f64.reinterpret_i64', ['i64.load', '?*m']], ['f64.load', '?*m']),
  rule('bits-of-float', EXACT, ['i64.reinterpret_f64', ['f64.reinterpret_i64', '?v']], '?v'),
  // a narrow read its sign extended by a pair of shifts (`(lo | hi << 8) << 16 >> 16`, a sample of sixteen bits) is the signed read
  rule('signed-halfword', EXACT, ['i32.shr_s', ['i32.shl', ['i32.load16_u', '?*m'], ['i32.const', '?k']], ['i32.const', '?j']], ['i32.load16_s', '?*m'], (m, k, j) => k === 16 && j === 16),
  rule('signed-byte', EXACT, ['i32.shr_s', ['i32.shl', ['i32.load8_u', '?*m'], ['i32.const', '?k']], ['i32.const', '?j']], ['i32.load8_s', '?*m'], (m, k, j) => k === 24 && j === 24),
  rule('extended-halfword', EXACT, ['i32.extend16_s', ['i32.load16_u', '?*m']], ['i32.load16_s', '?*m']),
  rule('extended-byte', EXACT, ['i32.extend8_s', ['i32.load8_u', '?*m']], ['i32.load8_s', '?*m']),
]
// A shift drops the bits a mask cleared for it (`(x & 63) << 26`, `(x & -64) >>> 6`, a rotate that masks each half)
// and takes its count modulo 32 (`1 << (i & 31)`, a set of bits; `x >>> (32 - (n & 31))`, the other half of a rotate).
const MASKED = Object.entries(DROPS).flatMap(([op, drops]) => [
  rule(`${op.slice(4)}-of-mask`, EXACT, [op, ['i32.and', '?x', ['i32.const', '?m']], ['i32.const', '?k']], [op, '?x', ['i32.const', '?k']], (x, m, k) => drops(m, k)),
  rule(`${op.slice(4)}-of-mask-left`, EXACT, [op, ['i32.and', ['i32.const', '?m'], '?x'], ['i32.const', '?k']], [op, '?x', ['i32.const', '?k']], (m, x, k) => drops(m, k)),
  rule(`${op.slice(4)}-by-mask`, EXACT, [op, '?x', ['i32.and', '?n', ['i32.const', '?m']]], [op, '?x', '?n'], (x, n, m) => (m & 31) === 31),
  rule(`${op.slice(4)}-by-mask-left`, EXACT, [op, '?x', ['i32.and', ['i32.const', '?m'], '?n']], [op, '?x', '?n'], (x, m, n) => (m & 31) === 31),
  rule(`${op.slice(4)}-by-rest-of-mask`, EXACT, [op, '?x', ['i32.sub', '?w', ['i32.and', '?n', ['i32.const', '?m']]]], [op, '?x', ['i32.sub', '?w', '?n']], (x, w, n, m) => (m & 31) === 31),
  rule(`${op.slice(4)}-by-rest-of-mask-left`, EXACT, [op, '?x', ['i32.sub', '?w', ['i32.and', ['i32.const', '?m'], '?n']]], [op, '?x', ['i32.sub', '?w', '?n']], (x, w, m, n) => (m & 31) === 31),
])
// The two halves of one word shifted past each other are a rotate. By literals, joined by any operator of disjoint bits;
// by a count of the run (`x << n | x >>> 32 - n`, `x >>> n | x << (-n & 31)`), joined by `or` alone, since at 0 each
// half is the whole word. Each local is read twice, the first time maybe with the write ahead of it folded in.
const first = (x, t) => [[x, ['local.get', t]], [x, ['local.tee', t, '?']]]
const writes = (n, t) => Array.isArray(n) && ((n[0] === 'local.tee' || n[0] === 'local.set') && n[1] === t || n.some(c => writes(c, t)))
const how = (x) => x[1][0].slice(6)
const ROTATES = [['i32.shl', 'i32.shr_u', 'i32.rotl'], ['i32.shr_u', 'i32.shl', 'i32.rotr']].flatMap(([there, back, turned]) => first('?x', '?t').flatMap(x => [
  ...['or', 'xor', 'add'].map(op =>
    rule(`${turned.slice(4)}-${op}-${how(x)}`, EXACT, [`i32.${op}`, [there, x, ['i32.const', '?a']], [back, ['local.get', '?t'], ['i32.const', '?b']]], [turned, '?x', ['i32.const', '?a']], (x, t, a, u, b) => t === u && turn(a, b))),
  ...first('?n', '?m').flatMap(n => [
    rule(`${turned.slice(4)}-by-${how(x)}-${how(n)}`, EXACT, ['i32.or', [there, x, n], [back, ['local.get', '?t'], ['i32.sub', ['i32.const', '?w'], ['local.get', '?m']]]], [turned, '?x', '?n'], (x, t, n, m, u, w, v) => t === u && m === v && (w & 31) === 0 && !writes(n, t)),
    rule(`${turned.slice(4)}-by-right-${how(x)}-${how(n)}`, EXACT, ['i32.or', [back, x, ['i32.sub', ['i32.const', '?w'], n]], [there, ['local.get', '?t'], ['local.get', '?m']]], [turned, '?x', '?n'], (x, t, w, n, m, u, v) => t === u && m === v && (w & 31) === 0 && !writes(n, t)),
  ]),
]))
// What the heap licenses: a slot jz reads lies inside memory.
const SLOTS = [
  // the low word of an eight-byte slot is the word at its address (little-endian);
  // the four-byte read traps on fewer addresses than the eight-byte one (only where
  // the slot's last four bytes leave memory), and a slot jz reads lies inside it
  rule('wrap-box-load', FEWER_TRAPS, ['i32.wrap_i64', ['i64.reinterpret_f64', ['f64.load', '?*m']]], (m) => ['i32.load', ...word(m)]),
  // the low word of an i64 load is the i32 load at its address (as wrap-box-load)
  rule('wrap-load', FEWER_TRAPS, ['i32.wrap_i64', ['i64.load', '?*m']], (m) => ['i32.load', ...word(m)]),
]
// What the runtime licenses: what its functions compute.
const TAGS = [
  // the runtime's fixed tag tests, as their bodies (module/core.js) compute them
  rule('ptr-type', EXACT, ['call', '$__ptr_type', '?x'], ['i32.xor', ['i32.wrap_i64', ['i64.shr_u', '?x', ['i64.const', LAYOUT.TAG_SHIFT]]], ['i32.const', BOX_TAG0]]),
  rule('ptr-aux', EXACT, ['call', '$__ptr_aux', '?x'], ['i32.and', ['i32.wrap_i64', ['i64.shr_u', '?x', ['i64.const', LAYOUT.AUX_SHIFT]]], ['i32.const', LAYOUT.AUX_MASK]]),
  rule('is-null', EXACT, ['call', '$__is_null', '?x'], ['i64.eq', '?x', ['i64.const', NULL_BITS]]),
  // (the operand read twice: a local's bits)
  rule('is-nullish', EXACT, ['call', '$__is_nullish', ['?x', ['i64.reinterpret_f64', ['local.get', '?']]]], ['i32.or', ['i64.eq', '?x', ['i64.const', NULL_BITS]], ['i64.eq', '?x', ['i64.const', UNDEF_BITS]]]),
]

/** Every row, for the checker. */
export const TABLE = [...ROWS, ...MASKED, ...ROTATES, ...SLOTS, ...TAGS]
const named = (...names) => ROWS.filter(r => names.includes(r[0]))
const slot = (name) => SLOTS.find(r => r[0] === name)
/** fusedRewrite's walk, at every node. */
export const WALK = rulesOf([...MASKED, ...named('or-zero', 'or-zero-left', 'and-after-shr_u', 'and-after-shr_u-left', 'mul-pow2-left', 'mul-pow2',
  'add-shl-assoc', 'add-const-assoc', 'add-const-assoc-2', 'add-const-assoc-3', 'add-const-assoc-4', 'shl-zero', 'shl-const', 'shl-shl', 'shl-add', 'shl-add-left',
  'convert-const', 'convert-const-u', 'mul-two', 'mul-two-right', 'wrap-or-extend', 'wrap-or-extend-right', 'signed-halfword', 'signed-byte', 'extended-halfword', 'extended-byte'), slot('wrap-box-load')])
/** The walk outside the runtime's own tag-test bodies. */
export const HELPERS = rulesOf(TAGS)
/** foldWrappedWords, before watr and after it. */
export const WORDS = rulesOf(named('trunc-convert', 'trunc-convert-u', 'convert-const', 'convert-const-u'))
/** foldWrappedWords after watr alone, over what its propagation set together: a one beside an operator (ahead
 *  of watr the fold leaves a literal spelled as the source spelled it, which watr's pool of constants counts
 *  apart from its own), and a load under a cast (a pointer read once, its load carried into the one read:
 *  V8 loads a float and moves its bits where the integer load is one instruction). And the rotates, the mask of a
 *  half that a name held gone first: a lane has shifts and no rotate, so the vectorizer reads the two halves. */
export const LATE = rulesOf([...MASKED, ...ROTATES, ...named('mul-one', 'mul-one-left', 'div-one', 'bits-of-load', 'float-of-load', 'bits-of-float'), slot('wrap-load')])
/** joinReads (optimize/byte-reads.js), after watr: the sign of a read it joined. */
export const SIGNS = rulesOf(named('signed-halfword', 'signed-byte', 'extended-halfword', 'extended-byte'))
/** foldLoadCasts, a cast of a value at a time. */
export const LOADS = rulesOf([...named('bits-of-load', 'float-of-load', 'bits-of-float'), slot('wrap-load')])
