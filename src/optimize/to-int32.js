// ToInt32 of a number of unknown range, as the IR writes it: the low word of
// its 64-bit truncation, Infinity taken to zero
//   (select (i32.wrap_i64 (i64.trunc_sat_f64_s x)) (i32.const 0) (f64.ne x inf))
// exact for every number of magnitude under 2^63; past it the truncation
// saturates and the word reads -1, or 0 when negative (README, "Bitwise operands
// under 2^63"). On x64 V8 runs the 64-bit truncation at several times
// the cost of the 32-bit one (bench/lowering.mjs), and a number nearly always
// lies inside the 32-bit range, where the 32-bit truncation is the integer. One
// test of the magnitude takes that path and keeps the exact form for the rest
// (NaN fails the test and reads zero there).
// With `add` (wordTruncation: 'add') the path is wider and has no conversion at
// all: within ±2^51 the truncation plus 1.5·2^52 holds the integer in its low
// bits. The sum itself is the test: it is exact, with the exponent 52, exactly
// where the truncation lies in [-2^51, 2^51), and NaN, ±Infinity and anything
// past read another. Testing its bits takes integer instructions where a test
// of the magnitude took two floating-point ones (the absolute value and its
// comparison), and a floating-point loop issues those on the pipes its own
// arithmetic queues for: V8's arm64 code runs a pixel's ToInt32 in three
// floating-point instructions instead of five (bench/lowering.mjs). The same
// test guards every other 64-bit truncation, and an element key's exactness
// test takes the sum's bits as its word.
// The rounding in that sum is what x64 charges for: `roundsd` writes the low half
// of its destination and keeps the upper one, so it waits on whatever last wrote that
// register, and V8 picks the destination without regard to that. Where the number
// dies at the rounding, V8 rounds it in its own register; where it lives on, in a
// loop the register is often the iteration's last result, and the next index waits
// for it: resample ran 2.4× slower on every x64 model, none of it on arm64. (The
// magnitude test escaped this by accident: the register the rounding took held the
// test's own operand, the absolute value or the bound, written just before.) So a
// number read after its rounding is rounded through its negation, a value made to
// die there, and a number made for its conversion takes the truncation into its own
// local, the test's other arm reading that in its place.
// It runs after watr: every pass before reads the exact form. The functions are
// then whole, with the bodies watr inlined, and their intervals
// (optimize/int-range.js) bound what a helper's parameter could not: a number
// within ±2^51 that is never NaN takes the add with no test (a saturating
// truncation too, where its interval keeps it inside the word), and an integer
// takes it with no truncation.
//
// ToInt32 of a value whose range is proven finite and below 2^63 (`f64Range`: literals, counters,
// `Math.floor` of a bounded product, a checked byte read) is `i32.wrap_i64(i64.trunc_sat_f64_s)`
// with no ±∞ guard: V8's arm64 lowering of `i32.trunc_sat_f64_s` adds a float round-trip and range
// checks (bytebeat 1521 → 1370 µs; a 5e7-iteration micro 294 ns against 446).

import { intRanges } from './int-range.js'
import { liveSeq } from './liveness.js'

const isArr = Array.isArray
const isInf = n => isArr(n) && n[0] === 'f64.const' && (n[1] === Infinity || /^\+?inf$/i.test(String(n[1])))
const isZero = n => isArr(n) && n[0] === 'i32.const' && Number(n[1]) === 0

/** The local the exact form reads its number from, where `n` is that form. */
const exactForm = n => {
  if (!isArr(n) || n[0] !== 'select' || n.length !== 4 || !isZero(n[2])) return null
  const [, w, , c] = n
  if (!isArr(w) || w[0] !== 'i32.wrap_i64' || !isArr(w[1]) || w[1][0] !== 'i64.trunc_sat_f64_s') return null
  if (!isArr(c) || c[0] !== 'f64.ne' || !isInf(c[2]) || !isArr(c[1]) || c[1][0] !== 'local.get') return null
  const x = w[1][1], name = c[1][1]
  return isArr(x) && (x[0] === 'local.tee' || x[0] === 'local.get') && x[1] === name ? { x, name } : null
}

const MAGIC = () => ['f64.const', 6755399441055744], NEAR = 2 ** 51
const isMagic = n => isArr(n) && n[0] === 'f64.const' && Number(n[1]) === 6755399441055744
const isRead = n => isArr(n) && (n[0] === 'local.get' || n[0] === 'local.tee')
const NONE = new Set()
// each rounding's image under negation: -floor(x) is ceil(-x), and the sum subtracts it
const MIRROR = { 'f64.trunc': 'f64.trunc', 'f64.nearest': 'f64.nearest', 'f64.floor': 'f64.ceil', 'f64.ceil': 'f64.floor' }
// Whether x stays in its register past a rounding of it: a read of a local, or a
// write of one live past the conversion (`s.live`: what is live past the conversion
// that rounds a tee, guardToInt32), or of a read.
const outlives = (x, s) => isRead(x) && (x[0] === 'local.get' || !!s.live(x)?.has(x[1]) || isRead(x[2]))
// `op` of x plus 1.5·2^52: that of x's negation subtracted where x outlives the rounding
const rounded = (op, x, s, add = MAGIC()) => outlives(x, s) ? ['f64.sub', add, [MIRROR[op], ['f64.neg', x]]] : ['f64.add', [op, x], add]
// the sum for x (`whole`: x is an integer already, its own truncation)
const sum = (x, s, whole) => whole ? ['f64.add', x, MAGIC()] : rounded('f64.trunc', x, s)
// the integer of x (|x| < 2^51, no NaN) in its word or its 64 bits, by the add
const added = (x, w, s, whole = false) => {
  const bits = ['i64.reinterpret_f64', sum(x, s, whole)]
  return w === 'i32' ? ['i32.wrap_i64', bits] : ['i64.sub', bits, ['i64.const', '0x4338000000000000']]
}
// Whether x truncates into [-2^51, 2^51), the bits of its truncation plus 1.5·2^52 teed
// into the i64 local `b`: the sum then lies in [2^52, 2^53), exact, and its exponent field
// reads 0x433 (52 biased); a sum anywhere else, NaN or ±Infinity reads another. A local
// nothing else reads takes the truncation, so the number dies at the rounding: the arm
// the test fails to reads that local, and its forms answer alike for x and x's truncation.
const inNear = (b, x, s, whole = false) => {
  if (!whole && x[0] === 'local.tee' && !outlives(x, s)) x = ['local.tee', x[1], ['f64.trunc', x[2]]], whole = true
  return ['i64.eq', ['i64.shr_u', ['local.tee', b, ['i64.reinterpret_f64', sum(x, s, whole)]], ['i64.const', 52]], ['i64.const', 0x433]]
}
// what `inNear` holds in `b`, as the word or the 64 bits
const nearWord = (b, w) => w === 'i32' ? ['i32.wrap_i64', ['local.get', b]] : ['i64.sub', ['local.get', b], ['i64.const', '0x4338000000000000']]
// the word or 64 bits a truncation keeps, where `n` is one: [operand slot, width]
const wideOf = n => isArr(n) && n[0] === 'i32.wrap_i64' && isArr(n[1]) && n[1][0] === 'i64.trunc_sat_f64_s' ? { of: n[1], w: 'i32' }
  : isArr(n) && n[0] === 'i64.trunc_sat_f64_s' ? { of: n, w: 'i64' } : null
// the range a saturating truncation keeps inside its word, by its signedness
const SAT = new Map([['i32.trunc_sat_f64_s', [-(2 ** 31) - 1, 2 ** 31]], ['i32.trunc_sat_f64_u', [-1, 2 ** 32]]])
// a number never NaN strictly inside (lo, hi)
const inside = (v, lo, hi) => !!v && !v.nan && v.lo > lo && v.hi < hi

const isSum = n => n[0] === 'f64.add' && n.length === 3 && isMagic(n[2]) && isArr(n[1]) && n[1][0] in MIRROR && n[1].length === 2

/** Lower `n`'s conversions; `s` is { add, temp, at, read } (`at`: the operand's interval or null). */
const lower = (n, s) => {
  if (!isArr(n)) return n
  const f = exactForm(n)
  if (f) {
    const v = s.at(f.x)
    if (f.x[0] === 'local.tee') f.x[2] = lower(f.x[2], s)
    if (inside(v, -NEAR, NEAR)) return s.add ? added(f.x, 'i32', s, v.int) : ['i32.wrap_i64', ['i64.trunc_sat_f64_s', f.x]]
    const get = () => ['local.get', f.name]
    const exact = ['select', ['i32.wrap_i64', ['i64.trunc_sat_f64_s', get()]], ['i32.const', 0], ['f64.ne', get(), ['f64.const', Infinity]]]
    // (new nodes throughout: the form may be shared, and its other reader keeps its tee)
    if (s.add) { const b = s.temp('i64'); return ['if', ['result', 'i32'], inNear(b, f.x, s, v?.int), ['then', nearWord(b, 'i32')], ['else', exact]] }
    return ['if', ['result', 'i32'], ['f64.lt', ['f64.abs', f.x], ['f64.const', 2147483648]], ['then', ['i32.trunc_sat_f64_s', get()]], ['else', exact]]
  }
  // A 64-bit truncation, or the word of one, with `add`: the add where its
  // interval keeps it within ±2^51, else the add where a test finds it there and
  // the truncation itself past it (NaN fails the test and truncates to zero there).
  // One of a load stays (int-narrow.js provenForm writes it for an element that may
  // be missing and is no integer, and for one bounded past ±2^51): its number dies
  // at the conversion, one instruction on arm64, where the test would put a
  // rounding, an add and the test on the word's path.
  const wide = s.add && wideOf(n)
  if (wide && isArr(wide.of[1]) && wide.of[1][0] === 'f64.load') { wide.of[1] = lower(wide.of[1], s); return n }
  if (wide) {
    const v = s.at(wide.of[1])
    const x = wide.of[1] = lower(wide.of[1], s)
    if (inside(v, -NEAR, NEAR)) return added(x, wide.w, s, v.int)
    const t = isArr(x) && (x[0] === 'local.get' || x[0] === 'local.tee') ? x[1] : s.temp()
    const get = () => ['local.get', t], first = isArr(x) && (x[0] === 'local.get' || x[0] === 'local.tee') ? x : ['local.tee', t, x]
    const b = s.temp('i64')
    return ['if', ['result', wide.w], inNear(b, first, s, v?.int), ['then', nearWord(b, wide.w)],
      ['else', wide.w === 'i32' ? ['i32.wrap_i64', ['i64.trunc_sat_f64_s', get()]] : ['i64.trunc_sat_f64_s', get()]]]
  }
  // A saturating truncation whose interval stays inside the word saturates nowhere: the add.
  const sat = s.add && SAT.get(n[0])
  if (sat && n.length === 2) {
    const v = s.at(n[1])
    n[1] = lower(n[1], s)
    return inside(v, sat[0], sat[1]) ? added(n[1], 'i32', s, v.int) : n
  }
  // A sum narrowing wrote before watr, on a rounding its interval bounded.
  if (s.add && isSum(n)) {
    const [, r, add] = n
    r[1] = lower(r[1], s)
    return rounded(r[0], r[1], s, add)
  }
  for (let i = 0; i < n.length; i++) n[i] = lower(n[i], s)
  return n
}

// An element key's test, as keyIndex writes it: the key is an i32 integer
// exactly when its word, converted back, equals it
//   (f64.eq (f64.convert_i32_s [(local.tee $i] (i32.wrap_i64 (i64.trunc_sat_f64_s x)))) x)
// Any word that equals x for every i32 integer x answers alike, and x plus
// 1.5·2^52 read as bits is one: exact for those, while a fraction rounds, and
// NaN, ±Infinity and anything past ±2^51 leave a word no conversion maps back
// to x. The word itself stays the element's index only where the test holds
// (every read the test's word reaches a `select` on the local the test's answer is in).
const sameRead = (a, b) => isArr(a) && isArr(b) && b[0] === 'local.get' && (a[0] === 'local.get' || a[0] === 'local.tee') && a[1] === b[1]
const keyTest = n => {
  if (!isArr(n) || n[0] !== 'f64.eq' || n.length !== 3) return null
  for (const [c, b] of [[n[1], n[2]], [n[2], n[1]]]) {
    if (!isArr(c) || c[0] !== 'f64.convert_i32_s') continue
    const tee = isArr(c[1]) && c[1][0] === 'local.tee' ? c[1] : null, w = tee ? tee[2] : c[1]
    if (!isArr(w) || w[0] !== 'i32.wrap_i64' || !isArr(w[1]) || w[1][0] !== 'i64.trunc_sat_f64_s' || !sameRead(w[1][1], b)) continue
    return { holder: tee ?? c, at: tee ? 2 : 1, word: tee?.[1] ?? null, x: w[1][1] }
  }
  return null
}

// `(f64.eq (f64.convert_i64_s (local.get w)) (local.get x))`, either way round: { w, read } (`read`: that of w)
const wideTest = n => {
  if (!isArr(n) || n[0] !== 'f64.eq' || n.length !== 3) return null
  for (const [c, b] of [[n[1], n[2]], [n[2], n[1]]]) {
    if (!isArr(c) || c[0] !== 'f64.convert_i64_s' || !isArr(c[1]) || c[1][0] !== 'local.get' || !isArr(b) || b[0] !== 'local.get') continue
    return { w: c[1][1], read: c[1] }
  }
  return null
}

const exactKeys = fn => {
  // each local's writes, and its reads with their parents
  const writes = new Map(), reads = new Map(), tests = []
  const wide = new Map()   // a wide key's word: its tests' reads
  const walk = (n, parent) => {
    if (!isArr(n)) return
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string') writes.set(n[1], [...writes.get(n[1]) ?? [], n])
    else if (n[0] === 'local.get' && typeof n[1] === 'string') reads.set(n[1], [...reads.get(n[1]) ?? [], [n, parent]])
    const t = keyTest(n)
    if (t) tests.push({ ...t, test: n, held: (parent?.[0] === 'local.set' || parent?.[0] === 'local.tee') && parent[2] === n ? parent[1] : null })
    const k = wideTest(n)
    if (k) wide.set(k.w, [...wide.get(k.w) ?? [], k.read])
    for (const c of n) walk(c, n)
  }
  for (let i = 2; i < fn.length; i++) walk(fn[i], fn)
  const reached = (asked, by) => {
    const past = new Map(asked.map(n => [n, NONE]))
    if (by.length) liveSeq(fn, NONE, new Map(), new Map(), past, new Set(by))
    return past
  }
  // A word and its test's local travel together, loop copies included: every write of either is such a test, and
  // every read of the word selects on it. Where watr gave either's slot to another value too, as far as the writes
  // reach: no test's word comes to another read, and nothing else written to the local to a select of the pair.
  const pairs = new Map()
  const paired = (word, held) => {
    const known = pairs.get(word)?.get(held)
    if (known !== undefined) return known
    const own = tests.filter(t => t.word === word && t.held === held), words = own.map(t => t.holder), answers = own.map(t => t.test)
    const by = [], strays = writes.get(held).filter(w => !answers.includes(w[2]))
    for (const [r, p] of reads.get(word) ?? []) {
      const select = p?.[0] === 'select' && p[1] === r && p[3]?.[0] === 'local.get' && p[3][1] === held
      if (!select) by.push(r)
      else if (strays.length) by.push(p[3])
    }
    const past = reached([...words, ...strays], by)
    const ok = words.every(w => !past.get(w).has(word)) && strays.every(w => !past.get(w).has(held))
    if (!pairs.has(word)) pairs.set(word, new Map())
    pairs.get(word).set(held, ok)
    return ok
  }
  for (const t of tests) if (t.word == null || t.held != null && paired(t.word, t.held))
    t.holder[t.at] = ['i32.wrap_i64', ['i64.reinterpret_f64', ['f64.add', t.x, MAGIC()]]]
  // A checked access's wide key (emit/dispatch.js emitIndex): `w = trunc(x)`,
  // tested by `convert(w) == x` and met against the length in i64, its word
  // the address under both. Where both hold, w is x, whichever integer stands
  // in for a key no integer equals, so x plus 1.5·2^52 read as bits, less the
  // bias, serves: exact within ±2^51; past it, or for a fraction or NaN, a w
  // whose conversion is not x, or which no length admits. (The test reads the
  // value the write truncated; watr may have the two read it through different
  // locals, a copy or a shared slot, so the pair is told by w alone: what such a
  // write leaves in w a test reads, and nothing but a key's check does. Asked of
  // each write, not of the local: watr gives a key's word any slot free there, a
  // pointer's or another number's.)
  const words = [], checks = [], others = []
  for (const [w, tested] of wide) {
    for (const n of writes.get(w) ?? []) if (isArr(n[2]) && n[2][0] === 'i64.trunc_sat_f64_s' && isRead(n[2][1])) words.push(n)
    checks.push(...tested)
    for (const [r, p] of reads.get(w)) if (!tested.includes(r) && p?.[0] !== 'i32.wrap_i64' && !(p?.[0] === 'i64.lt_u' && p[1] === r)) others.push(r)
  }
  if (!words.length) return
  const tested = reached(words, checks), other = reached(words, others)
  for (const n of words) if (tested.get(n).has(n[1]) && !other.get(n).has(n[1]))
    n[2] = ['i64.sub', ['i64.reinterpret_f64', ['f64.add', n[2][1], MAGIC()]], ['i64.const', '0x4338000000000000']]
}

// Whether `n` holds a conversion the lowering rewrites.
const converts = (n, add) => isArr(n) && (exactForm(n) != null || (add && (wideOf(n) != null || (SAT.has(n[0]) && n.length === 2) || isSum(n))) || n.some(c => converts(c, add)))

// The tee each conversion the add lowers rounds, by the outermost conversion that reads it
// (an exact form reads its tee's local in its own test): its value outlives the rounding
// where the local is live past that conversion (optimize/liveness.js). Read flow-blind, a
// local watr gave two values whose lives do not meet is read past each.
const teeOf = (n) => {
  const x = exactForm(n)?.x ?? wideOf(n)?.of[1] ?? (SAT.has(n[0]) && n.length === 2 ? n[1] : isSum(n) ? n[1][1] : null)
  return isArr(x) && x[0] === 'local.tee' ? x : null
}
const teesOf = (n, forms) => {
  if (!isArr(n)) return
  const x = teeOf(n)
  if (x && !forms.has(x)) forms.set(x, n)
  for (const c of n) teesOf(c, forms)
}

/** Guard each exact ToInt32 of `module`'s functions with the 32-bit path (`add`:
 *  the conversion-free one, which also answers each element key's test), and
 *  take the add with no test wherever the function's intervals bound the number. */
export function guardToInt32(module, add = false) {
  for (const node of module) if (isArr(node) && node[0] === 'func') {
    let k = 0, at = 2
    while (isArr(node[at]) && (node[at][0] === 'export' || node[at][0] === 'type' || node[at][0] === 'param' || node[at][0] === 'result' || node[at][0] === 'local')) at++
    let body = false
    for (let i = at; i < node.length && !body; i++) body = converts(node[i], add)
    if (!body) continue
    // (read before any rewrite: the intervals key the nodes the walk visited)
    const facts = intRanges(node, at, null, null, false, false, false)
    const av = facts?.av
    if (add) exactKeys(node)
    const decls = []
    const temp = (type = 'f64') => { const name = `$__w64_${k++}`; decls.push(['local', name, type]); return name }
    const forms = new Map(), past = new Map()
    if (add) for (let i = at; i < node.length; i++) teesOf(node[i], forms)
    if (forms.size) {
      for (const f of forms.values()) past.set(f, null)
      liveSeq(['func', ...node.slice(at)], new Set(), new Map(), new Map(), past)
    }
    const s = { add, temp, live: x => past.get(forms.get(x)), at: x => av?.get(x) ?? null }
    for (let i = at; i < node.length; i++) node[i] = lower(node[i], s)
    node.splice(at, 0, ...decls)
  }
  return module
}

// The size tier's ToInt32 of a Number of unknown range: the exact form is eleven
// bytes of a site, a call two. Three sites pay for the helper's body; fewer stay
// as they are. After every pass that reads the exact form.
const OUTLINE_SITES = 3
export function outlineToInt32(funcs, addFunc) {
  const sites = []
  const visit = (n) => {
    if (!isArr(n)) return
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (exactForm(c)) sites.push([n, i])
      visit(c)
    }
  }
  for (const fn of funcs) visit(fn)
  if (sites.length < OUTLINE_SITES) return
  for (const [p, i] of sites) { const e = p[i]; if (exactForm(e)) p[i] = ['call', '$__to_i32', exactForm(e).x] }
  addFunc(`(func $__to_i32 (param $x f64) (result i32)
    (select (i32.wrap_i64 (i64.trunc_sat_f64_s (local.get $x))) (i32.const 0) (f64.ne (local.get $x) (f64.const inf))))`)
}
