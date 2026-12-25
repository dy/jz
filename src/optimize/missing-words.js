// A word that may be missing, in two integer registers.
//
// An element read past an array's end is `undefined`, so a local that keeps an
// integer element no proof bounds is a number or a box: an f64. What reads it
// mostly converts it: `a = o[p >> 2]; … a = a + b | 0; d ^= a`. Each sum then
// adds in floating point and truncates, though under ToInt32 a sum, a difference
// or a product of integers below 2^53 is the same operation on their words; the
// miss alone stands in the way, for `undefined + b` is NaN and its word 0, not b.
//
// Such a local is its word and whether it is missing (0 while it is), both i32:
//   a = o[i]            $a.w = i < length ? load : 0,  $a.m = i >= length
//   a = b, a = 5, a = w | 0      $b.w and $b.m,  5 and 0,  w and 0
//   a | 0, a >>> 7, m[j] = a     $a.w
//   a + b - 3 | 0       ($a.m | $b.m) ? 0 : $a.w + $b.w - 3
//   a < b, a ? x : y    ($a.w < $b.w) & !($a.m | $b.m),  $a.w != 0
// and the checked read itself takes part in a sum the same way, unnamed.
//
// A local qualifies where every write of it is one of the first two lines (or a
// sum that stays within a word's magnitude) and every read of it is a write of
// another that qualifies, a comparison, or stands under a conversion in the ring
// (the greatest set of which that holds). A few reads by arithmetic of a number that is
// neither, a sum with a fraction, take nothing from the others: the number is made
// again there, select(f64($a.w), nan, $a.m = 0). One that is never missing, and shares
// no conversion with one that may be, is `narrowInts`' (int-narrow.js), which
// needs no second register.
//
// Runs on both sides of the loops specialized on reads that hit (specialize.js). A
// value read before a loop and carried into it is no read of that loop's: its
// registers are made ahead, and the loop has nothing left to assume of them. Reads
// a loop makes itself are the specializer's, one test for all of a round's where it
// can (`s = s + a[i] + b[i]`); the loops it leaves (too large, too many) are taken
// after it.

import { int32Operand, guardedInt32Operand, maskBound } from '../ir/numeric.js'
import { ATOM, atomNanHex } from '../../layout.js'

const isArr = Array.isArray
const CONVERT = { 'f64.convert_i32_s': 2 ** 31, 'f64.convert_i32_u': 2 ** 32 }
const either = (a, b) => ({ mag: Math.max(a.mag, b.mag), is: a.is && b.is, zero: a.zero && b.zero })
const RING = { 'f64.add': 'i32.add', 'f64.sub': 'i32.sub', 'f64.mul': 'i32.mul' }
const COMPARE = { 'f64.eq': 'i32.eq', 'f64.ne': 'i32.ne', 'f64.lt': 'i32.lt_s', 'f64.le': 'i32.le_s', 'f64.gt': 'i32.gt_s', 'f64.ge': 'i32.ge_s' }
const ARITHMETIC = new Set([...Object.keys(RING), ...Object.keys(COMPARE), 'f64.neg', 'f64.div', 'f64.abs', 'f64.sqrt', 'f64.floor', 'f64.ceil', 'f64.trunc', 'f64.nearest', 'f64.min', 'f64.max', 'i32.trunc_sat_f64_s', 'i64.trunc_sat_f64_s'])
const FEW = 4   // the reads a local has for each one its number is made again for
const LISTS = new Set(['func', 'block', 'loop', 'then', 'else']), HEAD = new Set(['export', 'import', 'type', 'param', 'result', 'local'])
const EXACT = 2 ** 53, WORD = 2 ** 32, SIGNED = 2 ** 31
const CONST = (v) => ['i32.const', v]
const get = (name) => ['local.get', name]
const isTee = (n) => isArr(n) && n[0] === 'local.tee'
const isGet = (n, name) => isArr(n) && n[0] === 'local.get' && n[1] === name
const f64Result = (n) => isArr(n[1]) && n[1][0] === 'result' && n[1].length === 2 && n[1][1] === 'f64'
const nanConst = (n) => isArr(n) && n[0] === 'f64.const' && (typeof n[1] === 'number' ? n[1] !== n[1] : typeof n[1] === 'string' && (n[1].startsWith('nan') || n[1].startsWith('-nan')))
/** An integer a number constant is, never -0. */
const intConst = (n) => {
  if (!isArr(n) || n[0] !== 'f64.const') return null
  const v = Number(n[1])
  return Number.isInteger(v) && !Object.is(v, -0) && Math.abs(v) < 2 ** 52 ? v : null
}
/** Whether a branch in `n` leaves to `label`. */
const leavesTo = (n, label) => isArr(n) && n.some((c, i) => i && (c === label || leavesTo(c, label)))

/**
 * @param fn  a func node, rewritten in place
 * @param late  after the loops specialized on their reads: whatever is left
 * @param slots  the program's slots that hold an integer or undefined, no read taking more than the word
 *   and whether it is there (compile/narrow/words.js): `params`, a function's name to the names of its
 *   parameters, null for any other, and `results`, the functions that hand one back
 * @returns whether anything changed
 */
export function splitMissingWords(fn, late = false, slots = NO_SLOTS) {
  const f64s = new Set(), names = new Set(), given = new Map(), mine = slots.params.get(fn[1])
  let last = 1
  for (let i = 2; i < fn.length; i++) {
    const c = fn[i]
    if (!isArr(c)) continue
    if (c[0] === 'local') { names.add(c[1]); if (c[2] === 'f64') f64s.add(c[1]); last = i }
    else if (c[0] === 'param' || c[0] === 'result' || c[0] === 'type' || c[0] === 'export' || c[0] === 'import') {
      if (c[0] === 'param') { names.add(c[1]); if (c[2] === 'f64' && mine?.includes(c[1])) { f64s.add(c[1]); given.set(c[1], ['local.set', c[1], ['given', c[1]]]) } }
      last = i
    }
    else break
  }

  // Every conversion, test of presence, write and read, a node shared by two places counted at each.
  const roots = new Map(), tests = new Map(), sets = new Map(), reads = new Map(), own = new Map()
  const count = (m, k, by = 1) => m.set(k, (m.get(k) ?? 0) + by)
  const looped = new Set()   // (the conversions and the writes in a loop)
  // Every read, by the conversion, the test or the write it stands under, and whether arithmetic makes
  // it (to which one missing is any NaN; another reader may tell undefined from it).
  const loose = [], around = new Map()   // (what a local.tee stands under: its value is a part of that where the local is not split)
  let under = null
  const within = (site, n, sums = false) => { const was = under; under = site; scan(n, sums); under = was }
  let checks = false, loops = 0
  // A number given to such a slot, by its place: its word and whether it is there, made one again.
  const gives = new Map(), back = slots.results.has(fn[1]), isGiven = (n) => n[0] === 'call' && slots.results.has(n[1])
  const give = (n, i) => {
    if (!gives.has(n)) gives.set(n, new Map())
    const at = gives.get(n)
    if (!at.has(i)) at.set(i, { times: 0 })
    at.get(i).times++
  }
  const scan = (n, sums = false) => {
    if (n[0] === 'local.get') { if (f64s.has(n[1])) { count(reads, n[1]); loose.push(n[1], under, sums) } return }
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && f64s.has(n[1])) {
      if (!sets.has(n[1])) sets.set(n[1], new Set())
      sets.get(n[1]).add(n)
      if (loops) looped.add(n)
      if (isTee(n)) { count(reads, n[1]); loose.push(n[1], under, sums) }   // (its value is a read)
      if (nanConst(n[2])) checks = true
      if (isTee(n)) around.set(n, under)
      if (isArr(n[2])) within(n, n[2])
      return
    }
    const e = converts(n)
    if (isArr(e)) {
      count(roots, n)
      if (loops) looped.add(n)
      // (a conversion's guard reads its operand, or the temporary that keeps it, again)
      const again = guardReads(n, e)
      if (again) count(reads, e[1], again)
      if (isTee(e)) count(own, e[1], 1 + again)
      return within(n, e)
    }
    // (one made the plain NaN where it is missing is a number to any reader)
    const plain = canonical(n)
    if (plain && f64s.has(plain.of[1])) {
      scan(plain.of, true)
      if (plain.reads) { count(reads, plain.of[1]); loose.push(plain.of[1], under, true) } else scan(n[3])
      return
    }
    if (tested(n)) {
      count(tests, n)
      const name = exactTest(n)?.name ?? truthTest(n)
      if (name) return count(reads, name, readsIn(n, name))
    }
    else if (!checks && (variableRead(n) || checkedRead(n))) checks = true
    if (n[0] === 'call' && slots.params.has(n[1])) slots.params.get(n[1]).forEach((name, k) => { if (name !== null) give(n, k + 2) })
    if (n[0] === 'return' && back) give(n, 1)
    if (isGiven(n)) checks = true
    if (n[0] === 'loop') loops++
    const at = gives.get(n), adds = ARITHMETIC.has(n[0])
    for (let i = 1; i < n.length; i++) if (isArr(n[i])) within(at?.get(i) ?? (COMPARE[n[0]] ? n : under), n[i], adds)
    if (n[0] === 'loop') loops--
  }
  for (let i = last + 1; i < fn.length; i++) if (isArr(fn[i])) scan(fn[i])
  if (back && fn.length > last + 1 && isArr(fn[fn.length - 1])) give(fn, fn.length - 1)
  for (const [name, set] of given) if (reads.has(name)) { if (!sets.has(name)) sets.set(name, new Set()); sets.get(name).add(set); checks = true }
  if (!roots.size || !checks) return false

  const words = new Set([...sets.keys()].filter(name => !(own.get(name) > 0 && own.get(name) === reads.get(name))))
  const missing = new Set(), unsigned = new Set()   // (unsigned: a local not always its signed word)
  let uses = null, make = false, fresh = 0, order = null
  const added = []
  const local = (name, type = 'i32') => { while (names.has(name)) name += '_'; names.add(name); added.push(['local', name, type]); return name }
  const temp = (tag, type) => make ? local(`$${tag}${fresh++}`, type) : `$${tag}`
  const W = new Map(), M = new Map()
  const wordOf = (name) => make ? W.get(name) : name
  const missOf = (name) => !missing.has(name) ? null : make ? M.get(name) : name
  const or = (a, b) => a && b ? ['i32.or', a, b] : a ?? b

  // `n`, a number: its word, whether it is missing (read after the word; null where it never is),
  // how far from zero it may be, whether it `is` its signed word (the ring's is its low 32 bits),
  // and whether a missing one's word is 0. Null for any other.
  const split = (n) => {
    if (!isArr(n)) return null
    const op = n[0]
    if (CONVERT[op]) return { word: n[1], miss: null, mag: Math.min(CONVERT[op], op === 'f64.convert_i32_s' || maskBound(n[1]) < SIGNED ? maskBound(n[1]) : WORD), is: op === 'f64.convert_i32_s' || maskBound(n[1]) < SIGNED, zero: true }
    if (nanConst(n)) return { word: CONST(0), miss: CONST(1), mag: 0, is: true, zero: true }
    const v = intConst(n)
    if (v != null) return { word: CONST(v | 0), miss: null, mag: Math.abs(v), is: (v | 0) === v, zero: true }
    if (op === 'local.get') return words.has(n[1]) ? (uses?.push(n[1]), held(n)) : null
    if (op === 'local.tee') {
      const s = split(n[2])
      if (!s || !words.has(n[1])) return s && own.get(n[1]) === reads.get(n[1]) ? s : null
      if (s.mag > WORD) return null
      uses?.push(n[1])
      return { ...held(n), word: ['block', ['result', 'i32'], ...stores(n[1], s), get(wordOf(n[1]))] }
    }
    if (op === 'block' && f64Result(n)) {
      const s = split(n[n.length - 1])
      return s && { ...s, word: ['block', ['result', 'i32'], ...n.slice(2, -1), s.word] }
    }
    if (op === 'block' && typeof n[1] === 'string' && isArr(n[2]) && n[2][0] === 'result' && n[2][1] === 'f64' && !leavesTo(n.slice(2), n[1])) return split(['block', ...n.slice(2)])
    const same = canonical(n)
    if (same) {
      const s = split(same.of)
      if (s && words.has(same.of[1])) for (let i = 0; i < same.reads; i++) uses?.push(same.of[1])
      return words.has(same.of[1]) ? s : null
    }
    if (op === 'given') return { word: wordIn(get(n[1])), miss: ['f64.ne', get(n[1]), get(n[1])], mag: WORD, is: false, zero: true, checked: true }
    if (isGiven(n)) { const at = temp('got', 'f64'); return { word: wordIn(['local.tee', at, n]), miss: ['f64.ne', get(at), get(at)], mag: WORD, is: false, zero: true, checked: true } }
    const shared = variableRead(n)
    if (shared) {
      const s = { word: shared.word, miss: shared.miss, mag: SIGNED, is: true, zero: true, checked: true }
      if (!make || !writesGlobals(site)) return s
      const at = temp('at')   // (written again before the sum's end: what it was here)
      return { ...s, word: ['block', ['result', 'i32'], ['local.set', at, s.miss], s.word], miss: get(at) }
    }
    const hit = checkedRead(n)
    if (hit) {
      const at = temp('at')
      return { word: hit.branch ? ['if', ['result', 'i32'], ['local.tee', at, hit.test], ['then', hit.word], ['else', CONST(0)]]
        : ['select', hit.word, CONST(0), ['local.tee', at, hit.test]], miss: ['i32.eqz', get(at)], mag: hit.mag, is: hit.mag === SIGNED, zero: true, checked: true }
    }
    if (op === 'if' && f64Result(n) && n.length === 5 && n[3]?.[0] === 'then' && n[4]?.[0] === 'else') {
      const a = split(n[3][n[3].length - 1]), b = a && split(n[4][n[4].length - 1])
      if (!b) return null
      const arm = (k, s, m) => [k === 3 ? 'then' : 'else', ...n[k].slice(1, -1), ...m == null ? [s.word] : [['local.set', m[0], s.word], ['local.set', m[1], s.miss ?? CONST(0)], get(m[0])]]
      const m = a.miss || b.miss ? [temp('aw'), temp('am')] : null
      return { word: ['if', ['result', 'i32'], n[2], arm(3, a, m), arm(4, b, m)], miss: m && get(m[1]), ...either(a, b) }
    }
    if (op === 'select' && n.length === 4) {
      const a = split(n[1]), b = a && split(n[2])
      if (!b) return null
      if (!a.miss && !b.miss) return { word: ['select', a.word, b.word, n[3]], miss: null, ...either(a, b) }
      const at = temp('at')
      return { word: ['select', a.word, b.word, ['local.tee', at, n[3]]], miss: ['select', a.miss ?? CONST(0), b.miss ?? CONST(0), get(at)], ...either(a, b) }
    }
    if (RING[op] && n.length === 3) {
      const a = split(n[1]), b = a && split(n[2])
      const mag = b && (op === 'f64.mul' ? a.mag * b.mag : a.mag + b.mag)
      if (!b || !(mag < EXACT)) return null
      const miss = or(a.miss, b.miss)
      return { word: [RING[op], a.word, b.word], miss, mag, is: mag < SIGNED, zero: !miss }
    }
    if (op === 'f64.neg') { const a = split(n[1]); return a && { ...a, word: ['i32.sub', CONST(0), a.word], is: a.mag < SIGNED } }
    return null
  }
  // A local read: its registers. The second is read after the whole sum, so where a later
  // operand writes the local the read keeps what it was.
  const held = (n) => {
    const name = n[1], miss = missOf(name), s = { word: get(wordOf(name)), miss: miss && get(miss), mag: unsigned.has(name) ? WORD : SIGNED, is: !unsigned.has(name), zero: true }
    if (!miss || !make) return s
    order ??= writesAfter(site)
    if (!order(n)) return s
    const at = temp('at')
    return { ...s, word: ['block', ['result', 'i32'], ['local.set', at, s.miss], s.word], miss: get(at) }
  }
  let site = null
  const stores = (name, s) => [['local.set', wordOf(name), s.word], ...missOf(name) ? [['local.set', missOf(name), s.miss ?? CONST(0)]] : [],
    ...s.miss && !s.zero ? [['local.set', wordOf(name), ['select', get(wordOf(name)), CONST(0), ['i32.eqz', get(missOf(name))]]]] : []]
  // (writes of locals that qualify, by their place in the order the site evaluates)
  const writesAfter = (root) => {
    const at = new Map(), wrote = new Map()
    let k = 0
    const walk = (n) => {
      for (let i = 1; i < n.length; i++) if (isArr(n[i])) walk(n[i])
      if (n[0] === 'local.get') at.set(n, k++)
      else if (n[0] === 'local.set' || n[0] === 'local.tee') { at.set(n, k); wrote.set(n[1], k++) }
    }
    walk(root)
    return (n) => (wrote.get(n[1]) ?? -1) > at.get(n)
  }

  // A test of a local: whether it is its own conversion (a specialized loop's head), whether it is
  // true, how it compares with a word. A missing one compares as NaN does.
  const test = (n) => {
    const exact = exactTest(n)
    if (exact) return words.has(exact.name) && !(exact.signed && unsigned.has(exact.name)) ? (uses?.push(exact.name), exact.signed != null && uses?.push(exact.name), exact.signed == null || !missOf(exact.name) ? CONST(0) : get(missOf(exact.name))) : null
    const truth = truthTest(n)
    if (truth) return words.has(truth) ? (uses?.push(truth, truth, truth), ['i32.ne', get(wordOf(truth)), CONST(0)]) : null
    const a = split(n[1]), b = a && split(n[2])
    if (!b || !a.is || !b.is) return null
    const miss = or(a.miss, b.miss), hit = [COMPARE[n[0]], a.word, b.word]
    return !miss ? hit : n[0] === 'f64.ne' ? ['i32.or', hit, miss] : ['i32.and', hit, ['i32.eqz', miss]]
  }

  const standsIn = (site) => { while (isTee(site) && !words.has(site[1])) site = around.get(site); return site }
  // What a local holds where it is missing: undefined, null's box, the plain NaN, '' where it never is, null where
  // it may be either (what it is given from outside).
  let nans = null
  const nanOf = (name) => {
    if (!nans) {
      nans = new Map([...sets.keys()].map(k => [k, '']))
      for (let grew = true; grew;) {
        grew = false
        for (const [k, at] of sets) for (const n of at) { const v = joined(nans.get(k), nanIn(n[2])); if (v !== nans.get(k)) { nans.set(k, v); grew = true } }
      }
    }
    return nans.get(name) ?? null
  }
  const joined = (a, b) => a === '' || a === b ? b : b === '' ? a : null
  const nanIn = (n) => {
    if (!isArr(n)) return null   // (the second result of a call, off the stack)
    const op = n[0]
    if (nanConst(n)) return typeof n[1] !== 'string' || !n[1].includes(':0x') ? PLAIN_NAN : n[1].toLowerCase().endsWith(UNDEF.slice(2)) ? UNDEF_NAN : n[1]
    if (op === 'local.get') return nans.get(n[1]) ?? null
    if (op === 'local.tee' || op === 'block') return nanIn(n[n.length - 1])
    if (canonical(n) || variableRead(n) || RING[op] || op === 'f64.neg') return PLAIN_NAN
    if (op === 'if' && n.length === 5) return joined(nanIn(n[3][n[3].length - 1]), nanIn(n[4][n[4].length - 1]))
    if (op === 'select' && n.length === 4) return joined(nanIn(n[1]), nanIn(n[2]))
    return CONVERT[op] || op === 'f64.const' ? '' : null
  }

  // The greatest set of locals each of whose writes is one and each of whose reads is taken.
  // (the number made again, from a word that is it: worth it for a read among many)
  const used = new Map(), again = new Map()
  const few = (name) => { const k = again.get(name) ?? 0; return k > 0 && !unsigned.has(name) && k * FEW <= reads.get(name) && !(told.has(name) && nanOf(name) === null) ? k : 0 }
  const told = new Set()   // (those among them a reader may tell undefined of)
  for (let settled = false; !settled;) {
    settled = true
    used.clear()
    const taken = new Map()
    const ask = (node, value, times, whole) => {
      uses = []
      const s = split(value), ok = s && (!whole || s.mag <= WORD)
      used.set(node, ok ? { names: uses, checked: s.miss != null } : null)
      if (ok) for (const u of uses) count(taken, u, times)
      return ok ? s : null
    }
    for (const [n, times] of roots) {
      const e = converts(n)
      if (ask(n, e, times) && words.has(e[1])) count(taken, e[1], times * guardReads(n, e))
    }
    for (const [n, at] of gives) for (const [i, g] of at) ask(g, n[i], g.times, true)
    for (const [n, times] of tests) {
      uses = []
      const t = test(n)
      used.set(n, t ? { names: uses, checked: false } : null)
      if (t) for (const u of uses) count(taken, u, times)
    }
    for (const name of words) for (const n of sets.get(name)) {
      const s = ask(n, n[2], isTee(n) ? 0 : 1, true)   // (a tee's reads are taken with the conversion that holds it)
      if (!s) { words.delete(name); settled = false; break }
      if (!s.is && !unsigned.has(name)) { unsigned.add(name); settled = false }
    }
    again.clear(); told.clear()
    for (let i = 0; i < loose.length; i += 3) if (words.has(loose[i]) && !used.get(standsIn(loose[i + 1]))) {
      count(again, loose[i])
      if (!loose[i + 2]) told.add(loose[i])
    }
    for (const name of words) if ((taken.get(name) ?? 0) + few(name) !== (reads.get(name) ?? 0)) { words.delete(name); settled = false }
  }
  uses = null

  // The ones that may be missing, and the ones a conversion or a write joins them with.
  for (let grew = true; grew;) {
    grew = false
    for (const name of words) if (!missing.has(name)) for (const n of sets.get(name)) if (split(n[2]).miss) { missing.add(name); grew = true; break }
  }
  const up = new Map([...words].map(w => [w, w])), top = (w) => { while (up.get(w) !== w) w = up.get(w); return w }
  const parties = [...[...used].filter(([, u]) => u).map(([n, u]) => (n[0] === 'local.set' || n[0] === 'local.tee') && words.has(n[1]) ? [n[1], ...u.names] : u.names)]
  for (const p of parties) for (let i = 1; i < p.length; i++) up.set(top(p[i]), top(p[0]))
  const now = (n) => late || !looped.has(n)
  const live = new Set([...missing].filter(name => [...sets.get(name)].some(n => now(n) && split(n[2]).miss)).map(top))
  for (const [n, u] of used) if (u?.checked && u.names.length && roots.has(n) && now(n)) live.add(top(u.names[0]))
  for (const name of [...words]) if (!live.has(top(name))) words.delete(name)

  // The rewrite: a conversion, a test and a write each in place, what it holds rewritten with it.
  make = true
  const splice = new Set()
  for (const name of words) { W.set(name, local(name + '.w')); if (missing.has(name)) M.set(name, local(name + '.m')) }
  const work = []
  for (const [n] of roots) {
    const u = used.get(n)
    if (!u || (u.names.length ? !words.has(u.names[0]) : !(u.checked && now(n)))) continue
    site = n; order = null
    const s = split(converts(n))
    work.push([n, s.miss && !s.zero ? ['select', s.word, CONST(0), ['i32.eqz', s.miss]] : s.word])
  }
  for (const [n, at] of gives) {
    let by = null
    for (const [i, g] of at) if (used.get(g)?.names.some(name => words.has(name))) {
      site = n[i]; order = null
      const s = split(n[i]), number = ['f64.convert_i32_s', s.word]
      by ??= [...n]
      by[i] = s.miss ? ['select', number, ['f64.const', 'nan'], ['i32.eqz', s.miss]] : number
    }
    if (by) work.push([n, by])
  }
  for (const [n] of tests) if (used.get(n)?.names.some(name => words.has(name))) { site = n; order = null; work.push([n, test(n)]) }
  for (const name of words) for (const n of sets.get(name)) if (n[0] === 'local.set') {
    site = n[2]; order = null
    const to = stores(name, split(n[2]))
    work.push([n, to.length === 1 ? to[0] : ['block', ...to]])
    if (to.length > 1) splice.add(n)
  }
  const number = (name, sums) => {
    const value = ['f64.convert_i32_s', get(W.get(name))]
    return M.has(name) ? ['select', ['f64.const', sums ? PLAIN_NAN : nanOf(name) || PLAIN_NAN], value, get(M.get(name))] : value
  }
  for (const name of again.keys()) if (words.has(name)) for (const n of sets.get(name)) if (isTee(n) && !used.get(standsIn(around.get(n)))) {
    site = n[2]; order = null
    work.push([n, ['block', ['result', 'f64'], ...stores(name, split(n[2])), number(name, !told.has(name))]])
  }
  if (!work.length) return false
  for (const [n, by] of work) { n.length = 0; n.push(...by) }
  if (again.size) {
    const made = (n, sums) => {
      const of = canonical(n)?.of
      if (of) sums = true
      const read = of?.[0] === 'local.get' && words.has(of[1]) ? of : n
      if (read[0] === 'local.get' && words.has(read[1])) { const by = number(read[1], sums); n.length = 0; n.push(...by) }
      else for (let i = 1; i < n.length; i++) if (isArr(n[i])) made(n[i], ARITHMETIC.has(n[0]))
    }
    made(fn, false)
  }
  const flat = (n) => {
    for (let i = 1; i < n.length; i++) if (isArr(n[i])) {
      flat(n[i])
      if (splice.has(n[i]) && LISTS.has(n[0])) { const by = n[i].slice(1); n.splice(i, 1, ...by); i += by.length - 1 }
    }
  }
  flat(fn)
  const first = [...given].flatMap(([name, set]) => !words.has(name) ? [] : set[0] === 'block' ? set.slice(1) : [set])
  fn.splice(last + 1, 0, ...added, ...first)
  for (let i = fn.length - 1; i > 1; i--) if (isArr(fn[i]) && fn[i][0] === 'local' && words.has(fn[i][1])) fn.splice(i, 1)
  return true
}

const NO_SLOTS = { params: new Map(), results: new Set() }
/** The word of `x`, an integer below 2^53 or NaN. */
const wordIn = (x) => ['i32.wrap_i64', ['i64.trunc_sat_f64_s', x]]
/** The number `n` converts by ToInt32, or null: the conversions of ir/numeric.js, and the guarded one
 *  whose operand a range proved small, both its arms the same truncation. */
const converts = (n) => int32Operand(n) ?? guardedInt32Operand(n) ?? (n[0] === 'if' && n.length === 5 && n[2]?.[0] === 'f64.lt' && n[2][1]?.[0] === 'f64.abs' &&
  n[3]?.[0] === 'then' && n[3].length === 2 && n[4]?.[0] === 'else' && n[4].length === 2 && int32Operand(n[3][1])?.[0] === 'local.get' && int32Operand(n[4][1])?.[0] === 'local.get' &&
  int32Operand(n[3][1])[1] === int32Operand(n[4][1])[1] && (isTee(n[2][1][1]) || n[2][1][1]?.[0] === 'local.get') && n[2][1][1][1] === int32Operand(n[3][1])[1] ? n[2][1][1] : null)
/** How often a conversion `n` reads the local its operand `e` is or is kept in, past the once `e` does. */
const guardReads = (n, e) => e[0] === 'local.get' || isTee(e) ? readsIn(n, e[1]) - readsIn(e, e[1]) : 0
const readsIn = (n, name) => {
  if (!isArr(n)) return 0
  if (n[0] === 'local.get') return n[1] === name ? 1 : 0
  let k = 0
  for (let i = 1; i < n.length; i++) if (isArr(n[i])) k += readsIn(n[i], name)
  return k
}

/**
 * A module's variable held the same way, over the whole module at once: its number crosses from
 * function to function as two i32 globals, and the locals it is read into and written from are the
 * rewrite above's to split.
 *   global.set $s v    global.set $s.w (word of v), global.set $s.m (v != v)
 *   global.get $s      select(NaN, f64($s.w), $s.m)
 * `names`: those that hold an integer below 2^32 or undefined, every read of which takes the word or
 * that of a sum (compile/plan/scope.js inferModuleIntGlobals), so that a missing one is as good as NaN.
 *
 * @param declare  `(name, type, init)`: a global of the module's
 */
export function splitMissingGlobals(funcs, names, globals, declare) {
  const held = new Map()
  for (const name of names) {
    const g = globals.get(name), init = g?.type === 'f64' && !g.export && !isArr(g.init) ? Number(g.init) : null
    if (init == null || init === init && !(Number.isInteger(init) && Math.abs(init) < WORD)) continue
    held.set('$' + name, { word: `$${name}.w`, miss: `$${name}.m` })
    declare(name + '.w', 'i32', init | 0)
    declare(name + '.m', 'i32', init === init ? 0 : 1)
  }
  if (!held.size) return false
  const done = new Set()
  for (const fn of funcs) {
    let kept = null
    const keep = () => { if (!kept) for (kept = '$kept'; fn.some(c => isArr(c) && c[1] === kept);) kept += '_'; return kept }
    const walk = (n) => {
      if (done.has(n)) return
      done.add(n)
      // (a conversion of the variable, its guard with it, is its word)
      const e = int32Operand(n) ?? guardedInt32Operand(n), of = isArr(e) && e[0] === 'global.get' ? held.get(e[1]) : null
      if (of) { n.length = 0; n.push('global.get', of.word); return }
      for (let i = 1; i < n.length; i++) if (isArr(n[i])) walk(n[i])
      const to = n[0] === 'global.get' || n[0] === 'global.set' ? held.get(n[1]) : null
      if (!to) return
      let by
      if (n[0] === 'global.get') by = ['select', ['f64.const', 'nan'], ['f64.convert_i32_s', ['global.get', to.word]], ['global.get', to.miss]]
      else {
        const v = n[2], c = intConst(v), nan = nanConst(v)
        by = c != null || nan ? ['block', ['global.set', to.word, CONST(c | 0)], ['global.set', to.miss, CONST(nan ? 1 : 0)]]
          : v[0] === 'f64.convert_i32_s' ? ['block', ['global.set', to.word, v[1]], ['global.set', to.miss, CONST(0)]]
          : ['block', ['local.set', keep(), v], ['global.set', to.word, wordIn(get(kept))], ['global.set', to.miss, ['f64.ne', get(kept), get(kept)]]]
      }
      n.length = 0
      n.push(...by)
    }
    walk(fn)
    if (!kept) continue
    let at = 2
    while (at < fn.length && (!isArr(fn[at]) || HEAD.has(fn[at][0]))) at++
    fn.splice(at, 0, ['local', kept, 'f64'])
  }
  return true
}

/** A module's variable as `splitMissingGlobals` reads it: its word, 0 where it is missing, and that. */
const variableRead = (n) => n[0] === 'select' && n.length === 4 && nanConst(n[1]) && n[2]?.[0] === 'f64.convert_i32_s' && n[2][1]?.[0] === 'global.get' && n[3]?.[0] === 'global.get' ? { word: n[2][1], miss: n[3] } : null
/** Whether a global may be written while `n` is evaluated. */
const writesGlobals = (n) => isArr(n) && (n[0] === 'global.set' || typeof n[0] === 'string' && n[0].startsWith('call') || n.some(writesGlobals))

/** A load of an integer element behind its bounds test, NaN on a miss: the test, the word. */
const checkedRead = (n) => {
  const branch = n[0] === 'if'
  if (branch ? !(n.length === 5 && f64Result(n) && n[3]?.[0] === 'then' && n[3].length === 2 && n[4]?.[0] === 'else' && n[4].length === 2 && nanConst(n[4][1])) : !(n[0] === 'select' && n.length === 4 && nanConst(n[2]))) return null
  const v = branch ? n[3][1] : n[1]
  return isArr(v) && CONVERT[v[0]] ? { branch, test: branch ? n[2] : n[3], word: v[1], mag: CONVERT[v[0]] } : null
}

const UNDEF = atomNanHex(ATOM.UNDEF).toLowerCase(), PLAIN_NAN = 'nan', UNDEF_NAN = 'nan:' + atomNanHex(ATOM.UNDEF)
/** The local `n` reads, a missing one made the plain NaN: `select(nan, x, x != x)`,
 *  `select(nan, x, bits(x) == undefined)`. How often its test reads it
 *  where that is no test `test` takes. */
const canonical = (n) => {
  if (n[0] !== 'select' || n.length !== 4 || !nanConst(n[1]) || !isArr(n[2]) || n[2][0] !== 'local.get' && n[2][0] !== 'local.tee' || !isArr(n[3])) return null
  const [op, a, b] = n[3], x = n[2][1]
  if (op === 'f64.ne' && isGet(a, x) && isGet(b, x)) return { of: n[2], reads: 0 }   // (a test of its own)
  return op === 'i64.eq' && a?.[0] === 'i64.reinterpret_f64' && isGet(a[1], x) && b?.[0] === 'i64.const' && String(b[1]).toLowerCase() === UNDEF ? { of: n[2], reads: 1 } : null
}

const tested = (n) => COMPARE[n[0]] || exactTest(n) || truthTest(n)
/** The local a specialized loop's head tests: whether it is not the integer its conversion gives
 *  back, or lies past the magnitude of the integers assumed (specialize.js `exact`, `ASSUMED`). */
const exactTest = (n) => {
  if (n[0] === 'i64.ne' && n[1]?.[0] === 'i64.reinterpret_f64' && n[2]?.[0] === 'i64.reinterpret_f64' && n[2][1]?.[0] === 'local.get') {
    const back = n[1][1], name = n[2][1][1], signed = back?.[0] === 'f64.convert_i32_s' && back[1]?.[0] === 'i32.trunc_sat_f64_s'
    return (signed || back?.[0] === 'f64.convert_i64_s' && back[1]?.[0] === 'i64.trunc_sat_f64_s') && isGet(back[1][1], name) ? { name, signed } : null
  }
  return n[0] === 'f64.gt' && n[1]?.[0] === 'f64.abs' && n[1][1]?.[0] === 'local.get' && n[2]?.[0] === 'f64.const' && Number(n[2][1]) >= WORD ? { name: n[1][1][1], signed: null } : null
}
/** The local whose truth `n` is: `x != 0 & x == x`. */
const truthTest = (n) => n[0] === 'i32.and' && n[1]?.[0] === 'f64.ne' && n[2]?.[0] === 'f64.eq' && n[1][1]?.[0] === 'local.get' && n[1][2]?.[0] === 'f64.const' && Number(n[1][2][1]) === 0 &&
  isGet(n[2][1], n[1][1][1]) && isGet(n[2][2], n[1][1][1]) ? n[1][1][1] : null
