// The guards of a specialized loop, decided once for many reads.
//
// A loop's specialized copy (optimize/specialize.js) tests each read that may
// miss where the read is: `(br_if $left (i32.eqz (i32.lt_u index length)))`.
// After the integer pass the indices are integer sums, and two things about
// them show:
//
//   - An index the loop leaves alone, or the loop's counter times a constant
//     plus what the loop leaves alone, is within its array for every round
//     when it is for the first and the last. The two are tested ahead of the
//     loop, once, and the loop as written runs where either fails.
//
//   - Reads of one array at `x`, `x + 1`, `x + 2` are all within it when the
//     first and the last are. The first guard tests both and the others go,
//     where the first runs whenever they do and leaves to the same statement.
//
//   - An index that is an integer wider than a word (`xy[(off[k] + c) * 2]`)
//     reaches its test saturated into one (int-narrow.js `saturateI32`: a
//     wrap, and a choice for each side it may pass). The wide integer answers
//     the test itself, and where the test holds it lies within the array, its
//     low half the index: a guard's test or a read's own, in a copy or not.
//     Its sum is then one of the first two kinds (`data[r * cols + c]`, `cols`
//     and the row's start numbers the copy found whole).
//
// A test that fails ahead of its read leaves earlier than the read would:
// the loop as written decides the read then, as it does every read it runs.
// A read the program itself keeps within its array (a test of its index on the
// way to it) is left where it stands.
//
// Runs after the integer pass, over what the specialization built.

import { cloneIR } from '../ir.js'
import { constBits, conditional } from './int-range.js'
import { nodeKey } from '../ast.js'

const isArr = Array.isArray
const DECL = new Set(['param', 'local', 'result', 'export', 'type'])
const TAG = /(\.f\d+)$/
// (where a sum is read for the statements ahead of the loop, not for a node in it)
const AHEAD = Object.freeze(['ahead'])
const ANSWER = /^i(32|64)\.(eqz|eq|ne|[lg][te]_[su])$/
const typeOf = (n, types) => n[0] === 'local.get' ? types.get(n[1])
  : ANSWER.test(n[0]) || n[0] === 'i32.wrap_i64' ? 'i32' : n[0].startsWith('i64.extend') ? 'i64'
  : n[0].startsWith('i32.') ? 'i32' : n[0].startsWith('i64.') ? 'i64' : null

// The wide integer a word saturates: `{ t, low }`, `low` the wrap of the tee of
// `t`, under a choice of the least word where `t` is below it, of the greatest
// where it is above, or both.
const I32_LEAST = -2147483648, I32_MOST = 2147483647
const saturated = e => {
  let t = null, sides = 0
  const side = (edge, op) => {
    const c = e?.[0] === 'select' && e.length === 4 && e[1]?.[0] === 'i32.const' && Number(e[1][1]) === edge ? e[3] : null
    if (c?.[0] !== op || c[1]?.[0] !== 'local.get' || c[2]?.[0] !== 'i64.const' || Number(c[2][1]) !== edge || (t != null && t !== c[1][1])) return
    t = c[1][1]; e = e[2]; sides++
  }
  side(I32_MOST, 'i64.gt_s')
  side(I32_LEAST, 'i64.lt_s')
  return sides && e?.[0] === 'i32.wrap_i64' && e[1]?.[0] === 'local.tee' && e[1].length === 3 && e[1][1] === t ? { t, low: e } : null
}
// The same where the word is asked first whether it holds the integer, -1 where it does not (a plain array's
// key, the emitter's): `(select (local.get $w) (i32.const -1) (local.get $fits))` past the statement
// `(local.set $fits (i64.eq (i64.extend_i32_s (local.tee $w (i32.wrap_i64 $t))) (local.get $t)))`, its last
// ahead of `end` in `list`.
const chosen = e => e?.[0] === 'select' && e.length === 4 && e[1]?.[0] === 'local.get' && e[2]?.[0] === 'i32.const' && Number(e[2][1]) === -1 && e[3]?.[0] === 'local.get'
const fitted = (e, list, end) => {
  const w = e[1][1], fits = e[3][1]
  let i = end - 1
  while (i > 0 && !writesTo(list[i], w) && !writesTo(list[i], fits)) i--
  const set = i > 0 && list[i][0] === 'local.set' && list[i][1] === fits ? list[i] : null, eq = set?.[2]
  const word = eq?.[0] === 'i64.eq' && eq[1]?.[0] === 'i64.extend_i32_s' ? eq[1][1] : null, low = word?.[0] === 'local.tee' && word[1] === w ? word[2] : null
  const of = low?.[0] === 'i32.wrap_i64' && (low[1]?.[0] === 'local.tee' || low[1]?.[0] === 'local.get') ? low[1][1] : null
  return of != null && eq[2]?.[0] === 'local.get' && eq[2][1] === of ? { t: of, low: e[1], set, word } : null
}

// The reads of `x` in `n`, and whether `n` writes it.
const readsOf = (n, x) => {
  if (!isArr(n)) return 0
  if (n[0] === 'local.get') return n[1] === x ? 1 : 0
  let k = 0
  for (let i = 1; i < n.length; i++) k += readsOf(n[i], x)
  return k
}
const writesTo = (n, x) => isArr(n) && (((n[0] === 'local.set' || n[0] === 'local.tee') && n[1] === x) || n.some(c => writesTo(c, x)))
const RUN = new Set(['block', 'loop', 'then', 'else'])
const below = (n, x) => n?.[0] === 'i32.lt_u' && n.length === 3 && n[1]?.[0] === 'local.get' && n[1][1] === x
const leavesUnless = (n, holds) => n?.[0] === 'br_if' && n.length === 3 && n[2]?.[0] === 'i32.eqz' && holds(n[2][1])
// (the value a write gives, past the statements of a block that ends in it)
const valueOf = e => e?.[0] === 'block' && e.length > 2 && e[1]?.[0] === 'result' ? e[e.length - 1] : e
/** The tests of saturated words in `fn`, each as a test of the wide integer.
 *  A word's write, a statement or the test's own operand, is read by what
 *  follows it in its run of statements, up to the next that writes the word: a
 *  loop's copy and the loop as written share the emitter's temps, each setting
 *  one before it reads it. A word qualifies where those are all its reads, and
 *  the saturated write's are the test and reads the test let through. The two tests answer alike against a word
 *  below 2^31, as a length is (under a greater bound the greatest word passes
 *  where the wide integer it stands for may not): the bound is one by its
 *  form. Where the test held, the word is the wide integer's low half.
 *  Returns whether any test changed. */
const widen = (fn, bodyStart) => {
  const reads = new Map(), words = new Set(), writes = new Map(), holder = new Map()
  const census = (n, up) => {
    if (n[0] === 'local.get') { reads.set(n[1], (reads.get(n[1]) ?? 0) + 1); return }
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && n.length === 3) {
      if (saturated(valueOf(n[2])) || chosen(valueOf(n[2]))) words.add(n[1])
      const at = writes.get(n[1])
      if (at) at.push({ d: n, up }); else writes.set(n[1], [{ d: n, up }])
    }
    for (let i = 1; i < n.length; i++) if (isArr(n[i])) { holder.set(n[i], n); census(n[i], n) }
  }
  for (let i = bodyStart; i < fn.length; i++) if (isArr(fn[i])) census(fn[i], fn)
  const within = (n, st) => { for (; n; n = holder.get(n)) if (n === st) return true; return false }
  // A word with its top bit clear: a constant, a shift down, a narrow load, a
  // mask by one, a local every write of which is one.
  const length = (n, deep = 0) => {
    if (!isArr(n) || deep > 4) return false
    const op = n[0]
    if (op === 'i32.const') return Number(n[1]) >= 0 && Number(n[1]) <= I32_MOST
    if (op === 'i32.load8_u' || op === 'i32.load16_u') return true
    if (op === 'i32.shr_u') return n[2]?.[0] === 'i32.const' && (Number(n[2][1]) & 31) !== 0
    if (op === 'i32.and') return length(n[1], deep + 1) || length(n[2], deep + 1)
    if (op === 'local.tee') return length(n[2], deep + 1)
    return op === 'local.get' && !!writes.get(n[1])?.every(w => length(w.d[2], deep + 1))
  }
  let did = false
  // Each write's span, the statements that read it; null where some read is in none.
  const spansOf = (x) => {
    let claimed = 0
    const spans = new Map()
    for (const { d, up: over } of writes.get(x)) {
      let up = over, from = 0
      if (d[0] === 'local.set') from = up.indexOf(d) + 1
      else {
        // (a test's own operand: the statement the test stands in is the first to read the word, and writes it once)
        let st = d
        while (up && !RUN.has(up[0])) { st = up; up = holder.get(up) }
        if (over[0] !== 'i32.lt_u' || over[1] !== d || readsOf(d, x) || writes.get(x).some(w => w.d !== d && within(w.d, st))) return null
        up ??= fn
        from = up.indexOf(st)
      }
      let to = d[0] === 'local.set' ? from : from + 1
      while (to < up.length && !writesTo(up[to], x)) to++
      for (let k = from; k < to; k++) claimed += readsOf(up[k], x)
      spans.set(d, { up, from, to })
    }
    return claimed === (reads.get(x) ?? 0) ? spans : null
  }
  for (const x of words) {
    for (const [d, { up, from, to }] of spansOf(x) ?? []) {
      const e = valueOf(d[2]), s = saturated(e) ?? (!chosen(e) ? null : e !== d[2] ? fitted(e, d[2], d[2].length - 1) : fitted(e, up, d[0] === 'local.set' ? from - 1 : from))
      if (!s || writes.get(s.t).length !== 1) continue
      // The test, the first of the span's reads: in the bit a statement sets, or
      // where it decides (a branch's, a conditional's, a choice's).
      let test = null, bit = null
      const find = n => isArr(n) ? below(n, x) || n[0] === 'i32.lt_u' && n[1] === d ? n : n.reduce((at, c) => at ?? find(c), null) : null
      for (let i = from; i < to && !test; i++) {
        test = find(up[i])
        if (test && up[i][0] === 'local.set' && up[i][2] === test) { bit = up[i][1]; for (let k = i + 1; k < to; k++) if (writesTo(up[k], bit)) test = null; break }
      }
      if (!test || d[0] === 'local.tee' && test[1] !== d || !length(test[2])) continue
      const tested = c => bit ? c?.[0] === 'local.get' && c[1] === bit : c === test
      // Whether each read of the word in `n` is one the test let through: `on`,
      // past a branch that leaves unless it held; the arm of a conditional it
      // decides; the side of a choice it takes.
      const through = (n, on) => {
        if (!isArr(n) || n === test) return true
        if (n[0] === 'local.get') return n[1] !== x || on
        if (n[0] === 'select' && n.length === 4 && tested(n[3]) && n[1]?.[0] === 'local.get') return through(n[2], on) && through(n[3], on)
        const arm = n[0] === 'if' && tested(conditional(n).test) ? conditional(n).then : null
        const run = RUN.has(n[0])
        for (let i = 1; i < n.length; i++) {
          if (!through(n[i], on || n[i] === arm)) return false
          if (run && leavesUnless(n[i], tested)) on = true
        }
        return true
      }
      if (!through(['block', ...up.slice(from, to)], false)) continue
      // (nothing but the choice asks whether the word holds the integer: its statement gives the word alone)
      const asked = s.set && spansOf(s.set[1])?.get(s.set)
      if (asked && readsOf(['block', ...asked.up.slice(asked.from, asked.to)], s.set[1]) === 1) { s.set[1] = s.word[1]; s.set[2] = s.word[2] }
      const run = valueOf(d[2]) === d[2] ? [] : d[2].slice(2, -1)
      if (d[0] === 'local.set') { if (run.length) d[2][d[2].length - 1] = s.low; else d[2] = s.low }
      test[0] = 'i64.lt_u'
      test[1] = d[0] === 'local.set' ? ['local.get', s.t] : ['block', ['result', 'i64'], ...run, ['local.set', x, s.low], ['local.get', s.t]]
      test[2] = ['i64.extend_i32_u', test[2]]
      did = true
    }
  }
  return did
}

const combine = (loop, holder, tag, types) => {
  const prefix = `$__sp${tag}a`, slow = `$__sp${tag}s`
  // (`place` numbers the nodes as the loop is written: a node before its operands)
  const writes = new Map(), up = new Map(), place = new Map(), guards = []
  const census = (n) => {
    place.set(n, place.size)
    if (n[0] === 'local.set' || n[0] === 'local.tee') (writes.get(n[1]) ?? writes.set(n[1], []).get(n[1])).push(n)
    else if (n[0] === 'br_if' && n.length === 3 && typeof n[1] === 'string' && n[1].startsWith(prefix) && n[2]?.[0] === 'i32.eqz') guards.push(n)
    for (let i = 1; i < n.length; i++) if (isArr(n[i])) { up.set(n[i], [n, i]); census(n[i]) }
  }
  census(loop)
  if (!guards.length) return false
  const still = name => !writes.has(name)
  const word = name => types.get(name) === 'i32' || types.get(name) === 'i64'

  // The counter: one step at the end of every round, one test at the top.
  // (the copies a stretch takes of its locals stand ahead of the test)
  let first = 2
  while (loop[first]?.[0] === 'local.set' && loop[first][2]?.[0] === 'local.get' && /\.t\d+_\d+$/.test(loop[first][1])) first++
  const n = loop.length, top = loop[first], step = loop[n - 2], again = loop[n - 1]
  let counter = null, bound = null
  if (n > first + 2 && again?.[0] === 'br' && again[1] === loop[1] && step?.[0] === 'local.set' && types.get(step[1]) === 'i32' && writes.get(step[1]).length === 1 &&
      step[2]?.[0] === 'i32.add' && step[2][1]?.[0] === 'local.get' && step[2][1][1] === step[1] && step[2][2]?.[0] === 'i32.const' && Number(step[2][2][1]) === 1 &&
      top?.[0] === 'br_if' && top.length === 3) {
    // The bound the test leaves by, or one of the tests it leaves by (`!flag || j >= n`,
    // `!(flag && j < n)`): a round that runs has j < n whatever the others said.
    const isCounter = e => e?.[0] === 'local.get' && e[1] === step[1]
    const above = e => e?.[0] === 'i32.ge_s' && isCounter(e[1]) ? e[2] : e?.[0] === 'i32.eqz' ? below(e[1]) : e?.[0] === 'i32.or' ? (above(e[1]) ?? above(e[2])) : null
    const both = e => e?.[0] === 'if' && e.length === 5 && e[1]?.[0] === 'result' && e[3]?.[0] === 'then' && e[3].length === 2 && e[4]?.[0] === 'else' && e[4].length === 2 && e[4][1]?.[0] === 'i32.const' && Number(e[4][1][1]) === 0 ? [e[2], e[3][1]] : null
    const below = e => e?.[0] === 'i32.lt_s' && isCounter(e[1]) ? e[2] : e?.[0] === 'i32.eqz' ? above(e[1]) : e?.[0] === 'i32.and' ? (below(e[1]) ?? below(e[2])) : both(e) ? (below(both(e)[0]) ?? below(both(e)[1])) : null
    const limit = above(top[2])
    if (limit && (limit[0] === 'i32.const' || (limit[0] === 'local.get' && types.get(limit[1]) === 'i32' && still(limit[1])))) { counter = step[1]; bound = limit }
  }

  // Whether `a` runs before `b` in every round that reaches `b`: `a` stands
  // earlier in a run the two share, under nothing that may skip it.
  const chains = new Map()
  const chain = node => {
    let out = chains.get(node)
    if (!out) { out = []; for (let at = up.get(node); at; at = up.get(at[0])) out.unshift(at); chains.set(node, out) }
    return out
  }
  const runsBefore = (a, b) => {
    const p = chain(a), q = chain(b)
    let i = 0
    while (i < p.length && i < q.length && p[i][0] === q[i][0] && p[i][1] === q[i][1]) i++
    if (i >= p.length || i >= q.length || p[i][0] !== q[i][0] || p[i][1] >= q[i][1]) return false
    const shared = p[i][0]
    if (shared[0] === 'if' && shared[p[i][1]]?.[0] === 'then') return false   // the two arms
    for (let k = i + 1; k < p.length; k++) {
      const h = p[k][0]
      if (h[0] === 'then' || h[0] === 'else' || h[0] === 'loop') return false
      if (h[0] === 'block' && typeof h[1] === 'string') return false   // a branch to its end skips what follows in it
    }
    return true
  }
  // The write of `x` that `at` reads, where one write reaches it whatever
  // way the round took: the last one that runs before it, with no write
  // after that one which may have run.
  const holds = (w, at) => chain(at).some(([p]) => p === w)
  const defOf = (x, at) => {
    if (at === AHEAD) return null
    let d = null
    for (const w of writes.get(x)) {
      if (place.get(w) > place.get(at)) break
      if (!holds(w, at)) d = runsBefore(w, at) ? w : null   // (a write around `at` has not run yet)
    }
    return d
  }
  // What the statements ahead of the loop give the locals the loop leaves
  // alone (`$__li = p + 1`), each as the sum it is: `later` names the ones
  // not written yet where the walk of those statements stands.
  const later = new Set(), given = new Map()

  // `e` as c + a·counter + Σ k·term: a term is a local, or an expression of
  // locals that computes and reads nothing else. `moves` where a term is of
  // this round (a local the loop writes, the counter under an operator).
  const leaf = (key, node, type, moves) => ({ c: 0, a: 0, moves, terms: new Map([[key, { k: 1, node, type }]]) })
  const sum = (p, q, s) => {
    const terms = new Map(p.terms)
    for (const [x, t] of q.terms) { const k = (terms.get(x)?.k ?? 0) + s * t.k; if (k) terms.set(x, { k, node: t.node, type: t.type }); else terms.delete(x) }
    return { c: p.c + s * q.c, a: p.a + s * q.a, moves: p.moves || q.moves, terms }
  }
  const times = (p, k) => ({ c: p.c * k, a: p.a * k, moves: p.moves, terms: new Map([...p.terms].map(([x, t]) => [x, { k: t.k * k, node: t.node, type: t.type }])) })
  const small = p => Math.abs(p.c) < 2 ** 40 && Math.abs(p.a) < 2 ** 20 && p.terms.size < 8 && [...p.terms.values()].every(t => Math.abs(t.k) < 2 ** 20)
  const constant = p => !p.a && !p.terms.size
  // An expression that only computes, over locals that hold at `at`: what
  // names it ({ key, moves }: the locals by the writes they hold, `moves`
  // where one is of this round), or null.
  const COMPUTES = /^i(32|64)\.(add|sub|mul|and|or|xor|shl|shr_[su]|rem_[su]|div_[su]|wrap_i64|extend_i32_[su]|eqz|eq|ne|[lg][te]_[su])$/
  const plain = (e, at) => {
    if (!isArr(e)) return { key: String(e), moves: false }
    if (e[0] === 'local.get') {
      const x = e[1]
      if (!word(x) || later.has(x)) return null
      if (still(x)) return { key: x, moves: false }
      if (at === AHEAD) return null
      if (x === counter) return { key: x, moves: true }
      const d = defOf(x, at)
      return d ? { key: x + '@' + place.get(d), moves: true } : null
    }
    if (e[0] === 'i32.const' || e[0] === 'i64.const') return { key: e[0] + ' ' + e[1], moves: false }
    if (e[0] === 'local.tee' && e.length === 3 && word(e[1])) return plain(e[2], at)
    if (!COMPUTES.test(e[0])) return null
    // (a division by what may be zero traps where it stands)
    if (/(rem|div)_[su]$/.test(e[0]) && !((e[2]?.[0] === 'i32.const' || e[2]?.[0] === 'i64.const') && Number(e[2][1]) !== 0 && Number(e[2][1]) !== -1)) return null
    let key = '(' + e[0], moves = false
    for (let i = 1; i < e.length; i++) { const v = plain(e[i], at); if (!v) return null; key += ' ' + v.key; moves = moves || v.moves }
    return { key: key + ')', moves }
  }
  // `whole`: as the integer the expression is, not to 2^32. A word under an extension is then a local, the
  // counter or a constant: a sum of words may have wrapped.
  const linear = (e, at, deep = 0, whole = false) => {
    if (!isArr(e) || deep > 12) return null
    const op = e[0], next = (n, from = at) => linear(n, from, deep + 1, whole)
    let r = null
    if (op === 'i32.const' || op === 'i64.const') {
      const bits = op === 'i64.const' ? constBits(e) : null
      const v = bits != null ? Number(BigInt.asIntN(64, bits)) : op === 'i32.const' && Number.isFinite(Number(e[1])) ? Number(e[1]) | 0 : NaN
      r = Number.isSafeInteger(v) ? { c: v, a: 0, moves: false, terms: new Map() } : null
    } else if (op === 'local.get') {
      const x = e[1]
      if (!word(x)) return null
      if (x === counter) r = at === AHEAD ? null : { c: 0, a: 1, moves: false, terms: new Map() }
      else if (still(x)) r = (whole ? null : given.get(x)) ?? (later.has(x) ? null : leaf(x, e, types.get(x), false))
      else { const d = defOf(x, at); r = d ? ((whole && types.get(x) === 'i32' ? wordOf(d[2], d, deep + 1) : next(d[2], d)) ?? leaf(x + '@' + place.get(d), e, types.get(x), true)) : null }
    } else if ((op === 'i32.add' || op === 'i32.sub' || op === 'i64.add' || op === 'i64.sub') && e.length === 3) {
      const p = next(e[1]), q = p && next(e[2])
      r = q && sum(p, q, op.endsWith('add') ? 1 : -1)
    } else if ((op === 'i32.mul' || op === 'i64.mul') && e.length === 3) {
      const p = next(e[1]), q = p && next(e[2])
      const k = q && (constant(p) ? p : constant(q) ? q : null)
      r = k && times(k === p ? q : p, k.c)
    } else if ((op === 'i32.shl' || op === 'i64.shl') && e.length === 3 && (e[2]?.[0] === 'i32.const' || e[2]?.[0] === 'i64.const')) {
      const p = next(e[1])
      r = p && times(p, 2 ** (Number(e[2][1]) & (op === 'i32.shl' ? 31 : 63)))
    } else if (whole && op === 'i64.extend_i32_s') r = wordOf(e[1], at, deep + 1)
    else if (!whole && (op === 'i32.wrap_i64' || op === 'i64.extend_i32_s' || op === 'i64.extend_i32_u') && e.length === 2) r = next(e[1])
    // (a tee is the value it stores, where the index temp the emitter keeps is set; a block the value it ends in)
    else if (op === 'local.tee' && e.length === 3 && word(e[1])) r = next(e[2])
    else if (valueOf(e) !== e) r = next(valueOf(e), valueOf(e))
    // (the sums are taken to 2^32, where an extension and a wrap are the value they take)
    if (!r && op !== 'local.get') {
      const v = plain(e, at), type = typeOf(e, types)
      r = v && type ? leaf(v.key, e, type, v.moves) : null
    }
    return r && small(r) ? r : null
  }
  // A word whose sum is the integer it holds: the counter, a constant, a local.
  const wordOf = (e, at, deep) => {
    const r = linear(e, at, deep, true)
    if (!r) return null
    const only = r.terms.size === 1 ? [...r.terms.values()][0] : null
    return constant(r) || !r.c && (r.a === 1 && !r.terms.size || !r.a && only?.k === 1 && only.type === 'i32') ? r : null
  }
  // The sum as an i64, the counter at `j` (an i64 expression), plus `more`.
  const wide = (p, j, more = 0) => {
    let out = null
    const add = x => { out = out ? ['i64.add', out, x] : x }
    for (const t of p.terms.values()) {
      const v = t.type === 'i64' ? cloneIR(t.node) : ['i64.extend_i32_s', cloneIR(t.node)]
      add(t.k === 1 ? v : ['i64.mul', v, ['i64.const', String(t.k)]])
    }
    if (p.a) add(p.a === 1 ? j : ['i64.mul', j, ['i64.const', String(p.a)]])
    if (p.c + more || !out) add(['i64.const', String(p.c + more)])
    return out
  }
  // The sum as the word an index is.
  const narrow = (p, more = 0) => {
    const only = p.terms.size === 1 && !p.a ? [...p.terms.values()][0] : null
    if (only && only.k === 1 && only.type === 'i32') return p.c + more ? ['i32.add', cloneIR(only.node), ['i32.const', p.c + more]] : cloneIR(only.node)
    if (!p.terms.size && p.a === 1) return p.c + more ? ['i32.add', ['local.get', counter], ['i32.const', p.c + more]] : ['local.get', counter]
    return ['i32.wrap_i64', wide(p, ['i64.extend_i32_s', ['local.get', counter]], more)]
  }
  // (one write each, read in the order they are written: a local written
  // further on is not yet what its sum would say)
  const before = holder.slice(0, holder.indexOf(loop)).filter(st => isArr(st) && st[0] === 'local.set')
  const once = new Map()
  for (const st of before) { later.add(st[1]); once.set(st[1], (once.get(st[1]) ?? 0) + 1) }
  for (const st of before) {
    if (once.get(st[1]) !== 1) continue   // (it stays in `later`: no sum reads it)
    const form = still(st[1]) && word(st[1]) ? linear(st[2], AHEAD) : null
    later.delete(st[1])
    if (form) given.set(st[1], form)
  }
  const keyOf = p => nodeKey([p.a, p.c, [...p.terms].map(([x, t]) => [x, t.k]).sort((u, v) => u[0] < v[0] ? -1 : 1)])
  const less = (p, c) => ({ c, a: p.a, moves: p.moves, terms: p.terms })

  // A read the program keeps from an index it does not take (`i > 0 ? a[i - 1]
  // : 0`, a stencil's border) is tested where it stands: ahead of the test that
  // keeps it, its guard would leave on a round that reads nothing. Such a read
  // is one a test on the way to it shields: a conditional it is an arm of, or
  // a branch it comes after, that reads a local its index is made of.
  const expand = (e, out, deep = 0) => {
    if (!isArr(e) || /\.load/.test(e[0])) return out
    if (e[0] === 'local.get' || e[0] === 'local.tee') {
      if (!out.has(e[1])) {
        out.add(e[1])
        if (deep < 4 && !still(e[1]) && e[1] !== counter) for (const w of writes.get(e[1])) expand(w[2], out, deep + 1)
      }
      if (e[0] === 'local.get') return out
    }
    // (a value is what its expression computes: a block's last, a conditional's
    // arms, one of a select's; the tests and the sets on the way to it bound nothing)
    if (e[0] === 'block' || e[0] === 'then' || e[0] === 'else') return expand(e[e.length - 1], out, deep)
    if (e[0] === 'if') { for (let i = 3; i < e.length; i++) expand(e[i], out, deep); return out }
    for (let i = 1, n = e[0] === 'select' && e.length === 4 ? 3 : e.length; i < n; i++) expand(e[i], out, deep)
    return out
  }
  const madeOf = form => {
    const out = new Set()
    if (form.a) out.add(counter)
    for (const t of form.terms.values()) expand(t.node, out)
    return out
  }
  // (a guard is no branch of the program's: where it leaves, the loop as written goes on)
  const guard = n => (n[0] === 'br_if' || n[0] === 'br') && typeof n[1] === 'string' && n[1].startsWith('$__sp')
  const leaves = n => isArr(n) && !guard(n) && (n[0] === 'br' || n[0] === 'br_if' || n[0] === 'br_table' || n[0] === 'return' || n.some(leaves))
  // (the tests of what stands in `n`: a branch's, a conditional's that holds one)
  const gather = (n, out) => {
    if (!isArr(n) || n === top || guard(n)) return
    if (n[0] === 'br_if') out.push(n[n.length - 1])
    else if (n[0] === 'if' && n.some(c => isArr(c) && (c[0] === 'then' || c[0] === 'else') && leaves(c))) out.push(conditional(n).test)
    for (let i = 1; i < n.length; i++) gather(n[i], out)
  }
  const crossed = (from, node) => {
    const out = [], q = chain(node), p = from ? chain(from) : []
    let i = 0
    while (i < p.length && i < q.length && p[i][0] === q[i][0] && p[i][1] === q[i][1]) i++
    for (let k = i; k < q.length; k++) {
      const [h, at] = q[k]
      if (h[0] === 'if') { if (h[at]?.[0] === 'then' || h[at]?.[0] === 'else') out.push(conditional(h).test); continue }
      for (let j = k === i && from ? p[i][1] + 1 : 1; j < at; j++) gather(h[j], out)
    }
    return out
  }
  // What a test bounds: the locals it orders, or equates with a constant (`!x`
  // included), through the boolean operators. A load it tests, or two locals it
  // equates, bound no index.
  const ORDER = /^(i32|i64|f64)\.(lt|gt|le|ge)(_[su])?$/, EQUAL = /^(i32|i64|f64)\.(eq|ne)$/
  const isConst = e => isArr(e) && /\.const$/.test(e[0])
  const bounds = (t, out) => {
    if (!isArr(t)) return out
    if (ORDER.test(t[0])) { expand(t[1], out); expand(t[2], out) }
    else if (EQUAL.test(t[0])) { if (isConst(t[1])) expand(t[2], out); else if (isConst(t[2])) expand(t[1], out) }
    else if (t[0] === 'i32.eqz' || t[0] === 'i64.eqz') { if (t[1]?.[0] === 'local.get' || t[1]?.[0] === 'local.tee') expand(t[1], out); else bounds(t[1], out) }
    else if (/^i32\.(and|or)$/.test(t[0]) || t[0] === 'select' || t[0] === 'if' || t[0] === 'then' || t[0] === 'else' || t[0] === 'block') for (let i = 1; i < t.length; i++) bounds(t[i], out)
    return out
  }
  const shielded = (from, g) => {
    const made = madeOf(g.index)
    if (!made.size) return false
    for (const t of crossed(from, g.by)) for (const x of bounds(t, new Set())) if (made.has(x)) return true
    return false
  }

  // Each guard: its index less its constant, its length, what it leaves to.
  const read = []
  for (const by of guards) {
    let test = by[2][1]
    if (test?.[0] === 'local.get' && !still(test[1])) { const d = defOf(test[1], by); test = d ? d[2] : null }
    const whole = test?.[0] === 'i64.lt_u' && test[2]?.[0] === 'i64.extend_i32_u'
    if (!whole && test?.[0] !== 'i32.lt_u' || test.length !== 3) continue
    const index = linear(test[1], by, 0, whole), length = index && linear(whole ? test[2][1] : test[2], by)
    if (!length) continue
    read.push({ by, index, length, whole, key: (whole ? 'w' : '') + keyOf(less(index, 0)) + '<' + keyOf(length), c: index.c })
  }
  if (!read.length) return false

  // A test that goes, or is rewritten, keeps the temps it tees: the loads after it read them.
  const tees = (n, out) => { if (isArr(n)) { if (n[0] === 'local.tee' && n.length === 3) out.push(['local.set', n[1], n[2]]); else if (valueOf(n) !== n) for (let i = 2; i < n.length; i++) { if (n[i][0] === 'local.set') out.push(n[i]); else tees(n[i], out) } else for (let i = 1; i < n.length; i++) tees(n[i], out) } return out }
  const gone = by => { const keep = tees(by[2], []); by.length = 0; if (!keep.length) by.push('nop'); else if (keep.length === 1) by.push(...keep[0]); else by.push('block', ...keep) }
  // Ahead of the loop: the indices of no round, and the counter's.
  const ahead = new Map()
  for (const g of read) {
    if (g.index.moves || g.length.moves || g.length.a || shielded(null, g)) continue
    const at = ahead.get(g.key)
    if (at) { at.lo = Math.min(at.lo, g.c); at.hi = Math.max(at.hi, g.c) } else ahead.set(g.key, { g, lo: g.c, hi: g.c })
    g.done = true
    gone(g.by)
  }
  const tests = [], asked = new Set()
  const ask = test => { const key = nodeKey(test); if (!asked.has(key)) { asked.add(key); tests.push(['br_if', slow, test]) } }
  for (const { g, lo, hi } of ahead.values()) {
    const base = less(g.index, 0), len = wide(g.length, null)
    if (!base.a) {
      ask(['i64.ge_u', wide(base, null, lo), cloneIR(len)])
      if (hi !== lo) ask(['i64.ge_u', wide(base, null, hi), len])
      continue
    }
    const first = ['i64.extend_i32_s', ['local.get', counter]], last = ['i64.sub', ['i64.extend_i32_s', cloneIR(bound)], ['i64.const', '1']]
    ask(['i64.lt_s', wide(base, base.a > 0 ? first : last, lo), ['i64.const', '0']])
    ask(['i64.ge_s', wide(base, base.a > 0 ? cloneIR(last) : cloneIR(first), hi), len])
  }
  if (tests.length) holder.splice(holder.indexOf(loop), 0, ...tests)

  // In the round: the first guard of each run of one array's neighbours.
  const led = new Map()
  let merged = false
  for (const g of read) {
    if (g.done) continue
    const key = g.by[1] + ' ' + g.key, at = led.get(key)
    if (at && runsBefore(at.g.by, g.by) && !shielded(at.g.by, g)) { at.lo = Math.min(at.lo, g.c); at.hi = Math.max(at.hi, g.c); at.rest.push(g) }
    else led.set(key, { g, lo: g.c, hi: g.c, rest: [] })
  }
  for (const { g, lo, hi, rest } of led.values()) {
    if (!rest.length) continue
    const base = less(g.index, 0)
    const within = c => g.whole ? ['i64.lt_u', wide(base, ['i64.extend_i32_s', ['local.get', counter]], c), wide(g.length, null)] : ['i32.lt_u', narrow(base, c), narrow(g.length)]
    const keep = tees(g.by[2], []), test = ['i32.eqz', lo === hi ? within(lo) : ['i32.and', within(lo), within(hi)]]
    if (keep.length) { const br = ['br_if', g.by[1], test]; g.by.length = 0; g.by.push('block', ...keep, br) } else g.by[2] = test
    for (const r of rest) gone(r.by)
    merged = true
  }
  return merged || tests.length > 0
}

/** Combine the guards of the specialized loops of `fn`. Returns whether the
 *  function changed. */
export function combineGuards(fn) {
  if (!isArr(fn) || fn[0] !== 'func') return false
  const types = new Map()
  let bodyStart = 2
  for (; bodyStart < fn.length; bodyStart++) {
    const d = fn[bodyStart]
    if (!isArr(d) || !DECL.has(d[0])) break
    if ((d[0] === 'param' || d[0] === 'local') && typeof d[1] === 'string') types.set(d[1], d[2])
  }
  const loops = []
  const find = (n, holder) => {
    if (!isArr(n)) return
    if (n[0] === 'loop' && typeof n[1] === 'string' && TAG.test(n[1])) loops.push([n, holder])
    for (let i = 1; i < n.length; i++) find(n[i], n)
  }
  for (let i = bodyStart; i < fn.length; i++) find(fn[i], fn)
  let did = widen(fn, bodyStart)
  for (const [loop, holder] of loops) if (combine(loop, holder, TAG.exec(loop[1])[1], types)) did = true
  return did
}
