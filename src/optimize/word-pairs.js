/**
 * Two words that are the halves of one 64-bit value, computed as that value.
 *
 * A program without 64-bit integers keeps one as two words and spells each operation on both: a
 * sum adds the low words, compares to find the carry and adds that to the high words; a rotate
 * takes four shifts; a product, four products of half words. Written J(lo, hi) the value is
 * lo + hi·2^32, and each spelling is an identity of it, true for every lo and hi:
 *
 *   J(x + y, a + b + (x + y <u x))      J(x, a) + J(y, b)      (the carry of x + y)
 *   J(x - y, a - b - (x <u y))          J(x, a) - J(y, b)
 *   J(f(l, h, k), f(h, l, k))           J(l, h) rotated right by k, f(l, h, k) = l >>> k | h << 32 - k
 *   J(f(l, h, k), h >>> k)              J(l, h) >>> k          (`>> k` where the high word keeps its sign)
 *   J(l << k, f(l, h, 32 - k))          J(l, h) << k
 *   J(x ^ y, a ^ b)                     J(x, a) ^ J(y, b)      (`&` and `|` the same)
 *   J(x * y, mulhi(x, y) + r)           ext(x) * ext(y) + J(0, r)
 *   J(h, l)                             J(l, h) rotated by 32
 *   J(l, 0), J(l, l >> 31), J(lo P, hi P)   l widened, l sign-extended, P
 *
 * So which word goes with which is a choice of cost alone: a pair no program meant computes the
 * same two words, only dearer. The mates are read off the carries, the shifts and the products, and
 * from them to what they are made of and what is made of them (findMates). A pair is computed where
 * its parts are first known, past the test of the loop that opens with them; one that ways bring, to
 * where they meet or into a loop, is set at the end of each (buildPairs). The function is rewritten
 * where its operations, those in a loop counted eight times each depth, are fewer with all its pairs
 * than with none, and what no read takes any more is dropped (joinWordPairs).
 *
 * One scan finds a carry or two shifts that meet, and a function with neither costs that scan. What
 * it does not do:
 *   - a pair in memory stays two reads and two stores, and a comparison of two pairs one of words;
 *   - the pairs of a function are taken all or none: one that pays is lost beside more that do not;
 *   - an arm that leaves a word as the other arm's and a number brings no pair;
 *   - a function called is read as words where it holds no branch: a rotate by a count, its case of
 *     32 and more an `if`, is joined inside itself or where it is inlined, not across its call;
 *   - a carry counted by its opposite (`t >= x ? 0 : 1`), or in fractions by a division by 2^32, is
 *     none it reads;
 *   - a function whose control this does not follow (a value carried by a branch, more than one
 *     result, a loop with a result, a `try`) is left as it is.
 *
 * @module optimize/word-pairs
 */
import { carry, findBodyStart, nextLocalId, localsWritten } from '../ir.js'
import { NO_MODULE } from './effects.js'
import { BRANCHES, HEADS, readBody, seeded } from './word-values.js'

const isArr = Array.isArray
const last = (n) => isArr(n) ? n[n.length - 1] : null

// ---- Which word goes with which ----

/** Tells which values are the halves of one: `v.mate` the other half, `v.low` whether `v` is the low one. */
const findMates = ({ V }) => {
  const known = (v) => v.sites.length > 0
  const atoms = (v) => v.op === '^' ? [...v.set] : v.a.filter(x => x.op !== 'c')
  const todo = [], feeds = new Map()
  for (const m of V.list) if (m.ways) m.ins.forEach((v, i) => { if (v && v !== m && v.op !== 'c') { let f = feeds.get(v); if (!f) feeds.set(v, f = []); f.push([m, i]) } })
  // (of two locals one value comes round to, the one that is read first)
  const taken = (v) => v.sites.some(s => s.node) ? 2 : feeds.has(v) ? 1 : 0
  for (const f of feeds.values()) if (f.length > 1) f.sort((x, y) => taken(y[0]) - taken(x[0]))
  const learn = (l, h) => {
    if (l === h || l.op === 'c' || h.op === 'c' || l.mate || h.mate) return
    l.mate = h; h.mate = l; l.low = true; h.low = false
    todo.push(l)
  }
  // which half a value leans to, by what reads it and what it is made of: above 0, the low one
  const leans = (v) => {
    let n = 0
    if (v.op === '^') for (const x of v.set) if (x.mate) n += x.low ? 1 : -1
    for (const u of v.users) if (u.mate) n += u.low ? 1 : -1
    return n
  }
  const either = (x, y) => leans(x) - leans(y) < 0 ? learn(y, x) : learn(x, y)
  // what the halves `l` and `h` are made of
  const down = (l, h) => {
    if (l.op === h.op && (l.op === '^' || l.op === '&' || l.op === '|')) {
      // (where one word of each is left without its half, those two)
      const xs = atoms(l), ys = atoms(h), x = xs.filter(v => !ys.includes(v.mate)), y = ys.filter(v => !xs.includes(v.mate))
      if (x.length === 1 && y.length === 1) either(x[0], y[0])
    }
    else if (l.op === 'f' && h.op === 'f' && l.k === h.k && l.a[0] === h.a[1] && l.a[1] === h.a[0]) either(l.a[0], l.a[1])
  }
  // what is made of `v` and its half: what the same way brings two places; an exclusive or (an and, an or) of such words
  const up = (v) => {
    for (const [p, i] of feeds.get(v) ?? []) for (const [q, j] of feeds.get(v.mate) ?? []) if (i === j && p.ways === q.ways) v.low ? learn(p, q) : learn(q, p)
    for (const u of v.users) if ((u.op === '^' || u.op === '&' || u.op === '|') && !u.mate) {
      const xs = atoms(u), w = xs.every(x => x.mate) && v.mate.users.find(w => w.op === u.op && !w.mate && atoms(w).length === xs.length && xs.every(x => atoms(w).includes(x.mate)))
      if (w) either(u, w)
    }
  }
  const drain = () => { while (todo.length) { const l = todo.pop(), h = l.mate; down(l, h); up(l); up(h) } }
  // the carries: of a word's candidates for its high half, the one no other is made of
  const highs = new Map()
  for (const h of V.list) if (h.op === '+' && known(h)) for (const t of h.terms.keys()) if (t.op === '<') {
    const n = h.terms.get(t), l = n === 1 ? t.a[0] : n === -1 ? t.d : null
    if (!l || !known(l) || l.op === 'c') continue
    // (a word less than another the program takes it away from: the borrow of that difference, beside what is taken away)
    if (n === 1 && l.op !== '+' && known(t.d)) continue
    // (the carry of a sum whose sum goes on, its own carry counted beside: the next one's to tell)
    if ([...h.terms.keys()].some(o => o !== t && o.op === '<' && o.d === l)) continue
    if (!highs.has(l)) highs.set(l, [])
    highs.get(l).push(h)
  }
  for (const h of V.list) if (known(h) && (h.op === 'H' || h.op === '+')) for (const [t, n] of V.terms(h)) if (t.op === 'H' && n === 1) {
    const l = V.table.get(`*:${t.a[0].id},${t.a[1].id}`)
    if (!l || !known(l)) continue
    if (!highs.has(l)) highs.set(l, [])
    highs.get(l).push(h)
  }
  // (a high word has a term for each of the low one's, beside the carries)
  const off = (l, h) => { let n = V.k(h) && !V.k(l) ? 1 : 0; for (const t of h.terms.keys()) if (t.op !== '<') n++; return Math.abs(n - V.terms(l).size) }
  for (const [l, hs] of highs) {
    let h = l.op === '*' ? hs.filter(x => product(V, l, x)?.rest === V.word(0)).pop() : null
    if (!h) for (const x of hs) if (!h || off(l, x) <= off(l, h)) h = x
    learn(l, h)
  }
  // the shifts of a pair (where both ways round are written it is a rotate, below)
  const turned = (f) => { const w = V.table.get(`f${f.k}:${f.a[1].id},${f.a[0].id}`); return w && known(w) ? w : null }
  for (const f of V.list) if (f.op === 'f' && f.a[0] !== f.a[1] && known(f) && !turned(f)) {
    const [l, h] = f.a
    const at = (op, k, v) => { const w = V.table.get(`${op}${k}:${v.id}`); return w && known(w) ? w : null }
    const hi = at('>>>', f.k, h) ?? at('>>', f.k, h), lo = at('<<', 32 - f.k, l)
    if (hi) learn(f, hi); else if (lo) learn(lo, f)
  }
  drain()
  // the rotates: which half is the low one is any of the two, until a neighbour tells
  for (const f of V.list) if (f.op === 'f' && f.a[0] !== f.a[1] && known(f)) { const w = turned(f); if (w) either(f, w) }
  drain()
  // an exclusive or all but one of whose words have their halves: with the one that has those halves and one word more
  for (const u of V.list) if (u.op === '^' && !u.mate && known(u)) {
    const some = [...u.set].find(x => x.mate), alone = [...u.set].filter(x => !x.mate)
    if (!some || alone.length !== 1) continue
    const w = some.mate.users.find(w => w.op === '^' && !w.mate && w !== u && w.set.size === u.set.size && known(w) && [...u.set].every(x => x === alone[0] || w.set.has(x.mate)))
    if (w) { either(u, w); drain() }
  }
}

// `l` = x·y with its high word in `h`: the pairs whose product J(l, h) is, `rest` the words of `h` that are no part of it.
const product = (V, l, h) => {
  const [x, y] = l.a, zero = V.word(0), over = V.over(x, y)
  if (V.terms(h).get(over) !== 1) return null
  let rest = V.sub(h, over), xh = zero, yh = zero
  for (const [t, n] of V.terms(rest)) if (t.op === '*' && n >= 1) {
    if (x === y) { if (n === 2 && t.a.includes(x) && xh === zero) { xh = yh = t.a[0] === x ? t.a[1] : t.a[0]; rest = V.linear(rest, t, -2) } continue }
    const at = (f) => t.a[0] === f ? t.a[1] : t.a[1] === f ? t.a[0] : null
    if (yh === zero && at(x)) { yh = at(x); rest = V.sub(rest, t) }
    else if (xh === zero && at(y)) { xh = at(y); rest = V.sub(rest, t) }
  }
  return { x: [x, xh], y: [y, yh], rest }
}
// The carry or the borrow `h` counts of `l`: `l` = x + y (x - y where `minus`), `h` = `rest` + the carry; null where it counts none.
const carryOf = (V, l, h) => {
  if (h.op !== '+' && h.op !== '<') return null
  for (const [t, n] of V.terms(h)) if (t.op === '<') {
    if (n === 1 && t.a[0] === l && l.op !== 'c') return { x: t.a[1], y: t.d, rest: V.sub(h, t), minus: false }
    if (n === -1 && t.d === l) return { x: t.a[0], y: t.a[1], rest: V.add(h, t), minus: true }
  }
  return null
}
// How the rest of a high word falls to the two halves of `l` = x + y (x - y): `a` beside x, `b` beside y, a + b the rest (a - b).
const split = (V, { x, y, rest, minus }) => {
  const size = (v) => V.terms(v).size
  const byA = (a) => ({ a, b: minus ? V.sub(a, rest) : V.sub(rest, a) }), byB = (b) => ({ a: minus ? V.add(rest, b) : V.sub(rest, b), b })
  if (x.mate && x.low && size(byA(x.mate).b) + size(x.mate) === size(rest)) return byA(x.mate)
  if (y.mate && y.low && size(byB(y.mate).a) + size(y.mate) === size(rest)) return byB(y.mate)
  if (y.op === 'c') return byB(V.word(V.k(rest)))
  if (x.op === 'c') return byA(V.word(V.k(rest)))
  // (a product: its high word, the products of its cross terms)
  if (!minus) for (const v of [x, y]) if (v.op === '*') { const p = product(V, v, rest); if (p) return (v === x ? byA : byB)(V.sub(rest, p.rest)) }
  const ts = [...V.terms(rest)].filter(([t]) => t.op !== '<')
  if (minus) return byB(V.sum(0, new Map(ts.filter(([, n]) => n < 0).map(([t, n]) => [t, -n]))))
  return ts.length > 1 ? byB(V.sum(0, new Map([ts[ts.length - 1]]))) : byA(rest)
}

// ---- The pairs ----

const within = (up, r) => up.n <= r.n && r.n <= up.end
/** Whether what is done at `p` is done wherever `d` runs. */
const before = (p, d) => p.seq === 0 || p.seq <= d.seq && within(p.region, d.region)

/** The pairs of the values `findMates` paired: each `{ op, args, l, h, at }`, `at` the place it is computed at. */
const buildPairs = ({ V, head, stmts }) => {
  const memo = new Map(), pairs = [], zero = V.word(0), loops = [...stmts.values()].filter(s => s.node[0] === 'loop')
  // where a value's site leaves it in a local: past its statement, or at the head of its list
  const place = (s) => s.stmt ? (s.stmt.plain ? { seq: s.stmt.to, region: s.stmt.region, stmt: s.stmt } : null) : { seq: s.seq, region: s.region, head: s.head }
  const later = (a, b) => !a || !b ? null : a.seq >= b.seq ? a : b
  // a word read from a local: the first of its sites that has run at `d`
  const leaf = (v, d) => {
    if (v.op === 'c') return { v, at: head }
    for (const s of v.sites) { const at = place(s); if (at && before(at, d)) return { v, site: s, at } }
    return null
  }
  const make = (op, l, h, args, leaves, k = 0, at = null) => {
    for (const p of args) { if (!p) return null; at = at ? later(at, p.at) : p.at }
    for (const q of leaves) { if (!q) return null; at = at ? later(at, q.at) : q.at }
    for (const p of args) if (at.seq > p.until) return null
    const p = { op, l, h, args, leaves, k, at, until: Infinity, ins: null, mark: 0, name: null, first: 0, last: 0, to: null }
    pairs.push(p)
    return p
  }
  const plain = (l, h, d) => {
    if (l.op === 'c' && h.op === 'c') return make('c', l, h, [], [], 0, head)
    // (of a word the carry is told by, what it is past the one it is compared with: a difference the program does not take)
    if (h === zero && !l.sites.length && l.op === '+' && !l.k && l.terms.size === 2) { const [[x, m], [y, n]] = l.terms; if (m === 1 && n === -1) return make('d', l, h, [], [leaf(x, d), leaf(y, d)]) }
    if (h === zero) return make('u', l, h, [], [leaf(l, d)])
    if (h.op === '>>' && h.k === 31 && h.a[0] === l) return make('s', l, h, [], [leaf(l, d)])
    return make('j', l, h, [], [leaf(l, d), leaf(h, d)])
  }
  const J = (l, h, d, deep = 0) => {
    const key = l.id + ',' + h.id
    let all = memo.get(key), p = null
    if (!all) memo.set(key, all = { made: [], failed: new Set(), busy: false })
    for (const q of all.made) if (before(q.at, d) && d.seq <= q.until) return q
    if (all.busy || all.failed.has(d.region)) return null
    all.busy = true
    if (deep < 400) {
      if (l.mate === h && !l.low) { const q = J(h, l, d, deep + 1); if (q) p = q.op === 'r' ? make('r', l, h, q.args, [], q.k ^ 32) : make('r', l, h, [q], [], 32) }
      else p = made(l, h, d, deep + 1)
    }
    p ??= plain(l, h, d)
    all.busy = false
    if (p) all.made.push(p); else all.failed.add(d.region)
    return p
  }
  const made = (l, h, d, deep) => {
    const on = (x, y) => J(x, y, d, deep)
    if (l.ways && l.ways === h.ways && l.mate === h) {
      const s = l.sites.find(s => s.def?.ways === l.ways && (!s.stmt || s.stmt.plain)), at = s ? place(s) : null
      if (!at || !l.ways.every(w => w.stmt || w.end)) return null
      // (a branch back that may not be taken: past it the local holds the next round's; where it stands in a loop of its own, from that loop on)
      let until = Infinity
      for (const { stmt: w } of l.ways) if (w?.from > at.seq && w.node[0] !== 'br') until = Math.min(until, w.from, ...loops.filter(s => s.from > at.seq && s.from < w.from && w.to < s.to).map(s => s.from))
      if (!before(at, d) || d.seq > until) return null
      const p = make('i', l, h, [], [], 0, at)
      p.until = until
      return p
    }
    if (l.op === '&' || l.op === '|') return h.op === l.op ? make(l.op, l, h, [on(l.a[0], h.a[0]), on(l.a[1], h.a[1])], []) : null
    if (l.op === '^') {
      if (h.op !== '^') return null
      for (const [x, y] of [l.a, [l.a[1], l.a[0]]]) if (x?.op !== 'c' && y) {
        // (as the low word was written: its operand, and beside it the words that go with that operand's)
        const a = x.mate, b = a && V.xor(h, a)
        if (b && (b.set?.size ?? 1) + (a.set?.size ?? 1) <= h.set.size + 1) return make('^', l, h, [on(x, a), on(y, b)], [])
      }
      if (l.k || h.k || l.set.size !== h.set.size || ![...l.set].every(x => h.set.has(x.mate))) return null
      return [...l.set].map(x => on(x, x.mate)).reduce((p, q, i, all) => make('^', ...i === all.length - 1 ? [l, h] : [null, null], [p, q], []))
    }
    if (l.op === 'f' && h.op === 'f' && l.k === h.k && l.a[0] === h.a[1] && l.a[1] === h.a[0]) {
      const [a, b] = l.a, q = on(a, b)
      return q && (q.op === 'r' ? make('r', l, h, q.args, [], (q.k + l.k) & 63) : make('r', l, h, [q], [], l.k))
    }
    if (l.op === 'f' && (h.op === '>>>' || h.op === '>>') && h.k === l.k && h.a[0] === l.a[1]) return make(h.op, l, h, [on(l.a[0], l.a[1])], [], l.k)
    if (l.op === '<<' && h.op === 'f' && l.k + h.k === 32 && l.a[0] === h.a[0]) return make('<<', l, h, [on(h.a[0], h.a[1])], [], l.k)
    if (l.op === '<<' && h.op === '>>>' && l.k + h.k === 32 && l.a[0] === h.a[0]) return make('<<', l, h, [on(l.a[0], zero)], [], l.k)
    if (l.op === '*') {
      const p = product(V, l, h)
      return p?.rest === zero ? make('*', l, h, [on(...p.x), on(...p.y)], []) : null
    }
    const c = carryOf(V, l, h)
    if (!c) return null
    const s = split(V, c)
    return make(c.minus ? '-' : '+', l, h, [on(c.x, s.a), on(c.y, s.b)], [])
  }
  // each where both its halves are known first (where one of them is, the other a value no local takes)
  for (const l of V.list) if (l.mate && l.low) {
    const ls = l.sites.map(place).filter(o => o), hs = l.mate.sites.map(place).filter(o => o)
    for (const h of hs) { const at = leaf(l, h)?.at ?? ls.find(o => before(h, o)); if (at || !ls.length) J(l, l.mate, at ? later(at, h) : h) }
  }
  // a pair that ways bring, into a loop or to where they meet: what it holds at the end of each; where one brings none, its halves
  for (let i = 0; i < pairs.length; i++) if (pairs[i].op === 'i') {
    const p = pairs[i]
    p.ins = p.l.ways.map((w, j) => {
      const at = { seq: w.stmt ? w.stmt.from : w.seq, region: w.region }, q = p.l.ins[j] && p.h.ins[j] ? J(p.l.ins[j], p.h.ins[j], at) : null
      return q && before(q.at, at) && at.seq <= q.until ? { p: q, at, to: w.stmt ?? w.end } : null
    })
    if (p.ins.includes(null)) { p.op = 'j'; p.ins = null; p.leaves = [leaf(p.l, p.at), leaf(p.h, p.at)] }
  }
  return pairs
}

// ---- What is worth joining ----

const LEAF = new Set(['c', 'u', 'd', 's', 'j'])   // a pair put together of two words
const RUNS = [1, 8, 64, 512]   // how often a region runs, by its depth
/** Joins the pairs of `fn` whose words cost more than they do (`dear`: whatever they cost, for a test of what is joined). */
export const joinWordPairs = (fn, fx = NO_MODULE, calls = null, dear = false) => {
  const start = findBodyStart(fn)
  if (!seeded(fn, start, calls)) return false
  const body = readBody(fn, start, fx, calls)
  if (!body) return false
  findMates(body)
  const pairs = buildPairs(body), { info, stmts, roots, seen, results } = body
  const holds = new Map()
  for (const p of pairs) if (p.l && !LEAF.has(p.op)) for (const v of [p.l, p.h]) { let w = holds.get(v); if (!w) holds.set(v, w = []); w.push(p) }
  if (!holds.size) return false

  // The pair that holds what `n` computes, joined and run before it.
  let on = false
  const half = (r) => {
    if (!on || r.root || !r.v) return null
    for (const p of holds.get(r.v) ?? []) if (p.at.seq < r.seq && r.seq < p.until && within(p.at.region, r.region)) return p
    return null
  }
  // The pair that holds what a call of words left in a global, past its statement: one that has no statements in it and
  // leaves nowhere, so that nothing comes between
  const kept = (d) => d.stmt?.plain && d.stmt.whole ? half({ v: d.v, seq: d.stmt.to + 0.5, region: d.stmt.region, root: false }) : null
  // What runs, from the roots down: `mark`, the measure that reached a node, a definition, a pair, a region; `sum`, its operations
  let now = 0, sum = 0
  const cost = (r, n) => { sum += n * RUNS[Math.min(r?.depth ?? 0, 3)] }
  const runs = (r) => { for (; r && r.mark !== now; r = r.up) { r.mark = now; if (r.cond) { cost(r.up, 1); node(r.cond) } } }
  const parts = (n) => { for (let i = 1; i < n.length; i++) if (isArr(n[i])) node(n[i]) }
  const node = (n) => {
    const r = info.get(n)
    if (!r || r.mark === now) return
    r.mark = now
    const op = n[0]
    if (op === 'local.tee') return node(n[2])
    const p = half(r)
    if (p) { cost(r.region, r.v === p.l ? 1 : 2); pair(p, r.seq); return }
    if (r.root) return
    if (r.sets) return whole(n)
    runs(r.region)
    if (op === 'local.get') return def(r.def)
    if (op === 'global.get') { cost(r.region, 1); return shows(r.def, r.seq) }
    if (op === 'if' || op === 'block') { for (const arm of op === 'if' ? n.filter(c => isArr(c) && (c[0] === 'then' || c[0] === 'else')) : [n]) { const e = last(arm); runs(info.get(e)?.region); node(e) } return }
    if (op !== 'i32.const') cost(r.region, 1)
    parts(n)
  }
  // a call of words that stays
  const whole = (n) => { const r = info.get(n); if (r.kept === now) return; r.kept = now; runs(r.region); cost(r.region, r.work + 4); parts(n) }
  const def = (d) => {
    if (!d || d.mark === now) return
    d.mark = now
    if (d.node && d.name.startsWith('g:')) {
      const p = info.get(d.node).sets ? kept(d) : null
      runs(info.get(d.node).region)
      if (p) { cost(d.stmt.region, d.v === p.l ? 2 : 3); pair(p, d.stmt.to) } else if (info.get(d.node).sets) whole(d.node); else { cost(info.get(d.node).region, 1); node(d.node[2]) }
      return
    }
    if (d.node) { runs(info.get(d.node).region); if (d.node.length === 3) node(d.node[2]) }
    if (d.ins) for (const e of d.ins) def(e)
  }
  // a global read at `seq`: by the call that set it, where that is in the same statement
  const shows = (d, seq) => { def(d); if (d?.node && info.get(d.node).sets && seq < d.stmt.to) whole(d.node) }
  // (`seq`: where it is read; none for a pair made of it, which may move)
  const pair = (p, seq) => {
    const seen = p.mark === now
    if (!seen) { p.mark = now; p.first = Infinity; p.last = 0 }
    if (seq !== null) { p.first = Math.min(p.first, seq); p.last = Math.max(p.last, seq) }
    if (seen) return
    if (p.op === 'c') return
    runs(p.at.region)
    cost(p.at.region, p.op === 'i' ? 0 : p.op === 'd' ? 2 : p.op !== 'j' ? 1 : p.l.op === 'c' && p.l.c === 0 || p.h.op === 'c' ? 2 : p.l.op === 'c' ? 3 : 4)
    for (const { site } of p.leaves) if (site) { runs(site.region); if (site.node) node(site.node); else def(site.def) }
    for (const q of p.args) pair(q, null)
    if (p.ins) for (const q of p.ins) { runs(q.at.region); pair(q.p, q.at.seq) }
  }
  const measure = () => {
    now++; sum = 0
    for (const n of roots) { const r = info.get(n); runs(r.region); parts(n) }
    for (const [d, seq] of seen) shows(d, seq)
    for (const n of results) node(n)
    return sum
  }
  const before = measure()
  on = true
  if (measure() >= before && !dear) return false

  // ---- The joined function ----
  // the statements to add: past a statement or at the head of a list (`past`), ahead of a statement or at the end of a list (`ahead`)
  const locals = [], past = new Map(), ahead = new Map(), written = localsWritten(fn, new Set(), new WeakMap())
  let next = nextLocalId(fn, '__j')
  const fresh = (type) => { const name = `$__j${next++}`; locals.push(['local', name, type]); return name }
  const put = (m, k, st, first) => { if (!m.has(k)) m.set(k, []); first ? m.get(k).unshift(st) : m.get(k).push(st) }
  const got = (name) => ['local.get', name]
  const i64 = (hi, lo) => ['i64.const', '0x' + (hi >>> 0).toString(16) + (lo >>> 0).toString(16).padStart(8, '0')]
  // a word a pair is made of, read where the pair is computed
  const read = (q, p) => {
    if (q.v.op === 'c') return ['i32.const', q.v.c]
    const s = q.site
    if (!s.name) {
      // (a local the loop opens with, unwritten on the way down to where the pair is computed)
      if (p.to && !s.node && q.at.seq === p.at.seq && !p.at.head.node.some((c, i) => i >= p.at.head.from && isArr(c) && stmts.get(c)?.from < p.to.from && localsWritten(c, new Set(), down).has(s.get))) return got(s.get)
      if (s.node) info.get(s.node).tee = s.name = fresh('i32')
      else if (!written.has(s.get)) s.name = s.get
      else put(past, q.at.stmt ?? q.at.head.node, ['local.set', s.name = fresh('i32'), got(s.get)], true)
    }
    return got(s.name)
  }
  const all = (p) => p.op === 'c' ? i64(p.h.c, p.l.c) : got(p.name)
  const wide = (e) => ['i64.extend_i32_u', e]
  const OPS = { '*': 'i64.mul', '+': 'i64.add', '-': 'i64.sub', '^': 'i64.xor', '&': 'i64.and', '|': 'i64.or' }, SHIFTS = { r: 'i64.rotr', '>>>': 'i64.shr_u', '>>': 'i64.shr_s', '<<': 'i64.shl' }
  const made = (p) => {
    const [x, y] = p.leaves
    if (p.op === 'u') return wide(read(x, p))
    if (p.op === 'd') return wide(['i32.sub', read(x, p), read(y, p)])
    if (p.op === 's') return ['i64.extend_i32_s', read(x, p)]
    if (p.op === 'j') {
      const hi = p.h.op === 'c' ? i64(p.h.c, 0) : ['i64.shl', wide(read(y, p)), ['i64.const', 32]]
      return p.l.op === 'c' && p.l.c === 0 ? hi : ['i64.or', p.l.op === 'c' ? i64(0, p.l.c) : wide(read(x, p)), hi]
    }
    return OPS[p.op] ? [OPS[p.op], all(p.args[0]), all(p.args[1])] : [SHIFTS[p.op], all(p.args[0]), ['i64.const', p.k]]
  }
  const joined = pairs.filter(p => p.mark === now && p.op !== 'c')
  for (const p of joined) p.name = fresh('i64')
  // one a loop opens with the parts of: past the test the loop opens with, down to where the program computes a word of it
  // or first reads it
  const down = new WeakMap()
  for (let i = joined.length - 1; i >= 0; i--) {
    const p = joined[i], loop = p.at.head && !p.ins ? stmts.get(p.at.head.node) : null, first = Math.min(p.first, ...p.args.map(q => q.until), ...[p.l, p.h].flatMap(v => v ? v.sites.filter(s => s.node && s.seq > p.at.seq).map(s => s.seq) : []))
    if (loop && p.last <= loop.to && first > p.at.seq) p.to = p.at.head.node.map(c => isArr(c) ? stmts.get(c) : null).find(s => s && s.to >= first) ?? null
    const seq = p.to ? p.to.from : p.at.seq
    for (const q of p.args) { q.first = Math.min(q.first, seq); q.last = Math.max(q.last, seq) }
  }
  for (const p of joined) if (!p.ins) put(p.to ? ahead : past, p.to ?? p.at.stmt ?? p.at.head.node, ['local.set', p.name, made(p)])
  // what a way brings, set together at its end
  const ways = new Map()
  for (const p of joined) if (p.ins) for (const { p: q, to } of p.ins) if (q !== p) put(ways, to, [p, q])
  for (const [to, sets] of ways) {
    // (one another of them is set from: its value of this round kept)
    const was = new Map(sets.filter(([p]) => sets.some(([, q]) => q === p)).map(([p]) => [p, fresh('i64')]))
    for (const [p, name] of was) put(ahead, to, ['local.set', name, all(p)])
    for (const [p, q] of sets) put(ahead, to, ['local.set', p.name, was.has(q) ? got(was.get(q)) : all(q)])
  }
  const halfOf = (p, v) => ['i32.wrap_i64', v === p.l ? all(p) : ['i64.shr_u', all(p), ['i64.const', 32]]]
  // (what a call of words left in a global, where the call is gone)
  for (const [n, r] of info) if (r.sets && r.kept !== now) for (const d of r.sets) if (d.mark === now) put(past, d.stmt, ['global.set', d.name.slice(2), halfOf(kept(d), d.v)])

  // `n` as the joined function computes it: its value taken (`value`), or no one's (`rest`, the statements it leaves)
  const value = (n) => {
    const r = info.get(n)
    if (!r) return n
    const p = n[0] === 'local.tee' ? null : half(r)
    let e = n
    if (p && r.kept === now) { for (let i = 2; i < n.length; i++) n[i] = value(n[i]); return ['block', ['result', 'i32'], r.tee ? ['local.set', r.tee, n] : ['drop', n], halfOf(p, r.v)] }
    if (p) {
      e = halfOf(p, r.v)
      const kept = left(n)
      if (kept.length) e = ['block', ['result', 'i32'], ...kept, e]
    }
    else if (n[0] === 'if' || n[0] === 'block') arms(n, true)
    else {
      for (let i = 1; i < n.length; i++) if (isArr(n[i]) && !HEADS.has(n[i][0])) n[i] = value(n[i])
      if (n[0] === 'local.tee' && r.def.mark !== now) e = n[2]
    }
    return r.tee ? ['local.tee', r.tee, e] : e
  }
  // the statements of a node whose value is not taken
  const left = (n) => {
    const op = n[0]
    if (op === 'if') {
      const t = n.findIndex((c, j) => j > 0 && isArr(c) && c[0] === 'then')
      arms(n, false)
      return n.some((c, i) => i >= t && c.length > 1) ? [carry(n, ['if', value(n[t - 1]), ...n.slice(t)])] : rest(n[t - 1])
    }
    if (op === 'block' || op === 'loop') { arms(n, false); return isArr(last(n)) ? [n] : [] }
    return inner(n)
  }
  const inner = (n) => { const out = []; for (let i = 1; i < n.length; i++) if (isArr(n[i])) for (const s of rest(n[i])) out.push(s); return out }
  const rest = (n, bare = false) => {
    const r = info.get(n), op = n[0]
    if (!r) return bare ? [n] : []
    if (r.sets && r.kept === now) { for (let i = 2; i < n.length; i++) n[i] = value(n[i]); return [r.tee ? ['local.set', r.tee, n] : ['drop', n]] }
    if (r.tee) { const e = value(n); return [['local.set', e[1], e[2]]] }
    if (op === 'local.set' || op === 'local.tee') {
      if (n.length !== 3) return [n]
      return r.def.mark === now ? [['local.set', n[1], value(n[2])]] : rest(n[2])
    }
    if (op === 'global.set') { if (r.def.mark === now) { n[2] = value(n[2]); return [n] } return rest(n[2]) }
    if (r.root) { const e = value(n); return [bare && op !== 'block' || !r.v ? e : ['drop', e]] }
    return left(n)
  }
  // the lists of a control form, in place
  const arms = (n, used) => {
    if (n[0] === 'if') {
      const valued = n.some(c => isArr(c) && c[0] === 'result')
      for (let i = 1; i < n.length; i++) if (isArr(n[i])) { if (n[i][0] === 'then' || n[i][0] === 'else') list(n[i], 1, valued ? 1 : 0, used); else if (used && n[i][0] !== 'result') n[i] = value(n[i]) }
      return
    }
    const i = n.findIndex((c, j) => j > 0 && isArr(c) && c[0] === 'result')
    if (i > 0 && !used) n.splice(i, 1)
    list(n, i > 0 ? used ? i + 1 : i : typeof n[1] === 'string' ? 2 : 1, i > 0 ? 1 : 0, used)
  }
  // (its last `values` leave one each; `used`, for a reader)
  const list = (n, from, values, used) => {
    const out = [], add = (ss) => { if (ss) for (const s of ss) out.push(s) }
    add(past.get(n))
    for (let i = from; i < n.length; i++) {
      const c = n[i]
      if (!isArr(c)) { out.push(c); continue }
      const s = stmts.get(c)
      // (code no way reaches: past a call that never returns it owes the list its values)
      if (!s) { if (!BRANCHES.has(last(out)?.[0])) out.push(['unreachable']); break }
      add(ahead.get(s))
      if (i < n.length - values) add(rest(c, true)); else if (used) out.push(value(c)); else add(rest(c))
      add(past.get(s))
    }
    add(ahead.get(n))
    n.length = from
    for (const s of out) n.push(s)
  }
  list(fn, start, results.length, true)
  // (a control form none of whose ways reaches its end held the type of the result)
  if (!body.ends && !BRANCHES.has(last(fn)[0])) fn.push(['unreachable'])
  fn.splice(start, 0, ...locals)
  return true
}
