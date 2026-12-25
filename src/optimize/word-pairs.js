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
 * same two words, a few operations dearer, and is not taken. The mates are read off the carries,
 * the shifts and the products (findMates), and from them to what they are made of and what is made
 * of them. A pair is computed where its parts are first known (buildPairs), past the test of the
 * loop that opens with them; a loop's own in a local of the pair set ahead of the loop and of each
 * branch back, a pair that ways bring at the end of each.
 * Pairs joined by an operation are taken together, and only where the function's operations,
 * those in a loop counted eight times each depth, are fewer with them: what no read takes any more
 * is dropped (joinWordPairs).
 *
 * One scan a function finds a carry or two shifts that meet, and a function with neither costs that
 * scan. What it does not do:
 *   - a pair stored as two words is two stores, and two words read under a bounds check each stay
 *     two reads; two plain reads side by side are one;
 *   - no comparison of two 64-bit values is one;
 *   - a function called is read as words where it holds no branch: a rotate by a count, its case of
 *     32 and more an `if`, is joined inside itself or where it is inlined, not across its call;
 *   - a function whose control this does not follow (a value carried by a conditional branch, a loop
 *     with a result, a `try`) is left as it is.
 *
 * @module optimize/word-pairs
 */
import { findBodyStart, nextLocalId, localsWritten } from '../ir.js'
import { carry } from './address.js'
import { NO_MODULE } from './effects.js'
import { HEADS, readBody, seeded } from './word-values.js'

const isArr = Array.isArray
const last = (n) => isArr(n) ? n[n.length - 1] : null

// ---- Which word goes with which ----

/** Tells which values are the halves of one: `v.mate` the other half, `v.low` whether `v` is the low one. */
const findMates = ({ V, info, loops }) => {
  const known = (v) => v.sites.length > 0
  const atoms = (v) => v.op === '^' ? [...v.set] : v.a.filter(x => x.op !== 'c')
  const todo = [], waits = [], watch = new Map(), feeds = new Map()
  for (const l of loops) for (const [, d] of l.phis) d.v.ins = d.ins.map(x => x?.v ?? null)
  for (const m of V.list) if (m.op === 'phi' || m.op === 'join') m.ins.forEach((v, i) => { if (v && v !== m && v.op !== 'c') { let f = feeds.get(v); if (!f) feeds.set(v, f = []); f.push([m, i]) } })
  // (where what two values hold comes from: a loop's rounds, or the ways that meet)
  const meets = (x, y) => x.op === y.op && (x.op === 'phi' ? x.loop === y.loop : x.op === 'join' && x.ways === y.ways)
  // (of two locals one value comes round to, the one that is read first)
  const taken = (v) => v.sites.some(s => s.node) ? 2 : feeds.has(v) ? 1 : 0
  for (const f of feeds.values()) if (f.length > 1) f.sort((x, y) => taken(y[0]) - taken(x[0]))
  const learn = (l, h) => {
    if (l === h || l.op === 'c' || h.op === 'c' || l.mate || h.mate) return
    l.mate = h; h.mate = l; l.low = true; h.low = false
    todo.push(l)
  }
  // which half a value leans to, by what reads it and what it is made of: above 0, the low one
  const leans = (v, deep = 0) => {
    let n = 0
    if (v.op === '^' || v.op === '&' || v.op === '|') for (const x of atoms(v)) if (x.mate) n += x.low ? 1 : -1
    for (const u of v.users) if (u.mate && (u.op === '+' || u.op === '^' || u.op === '&' || u.op === '|')) n += u.low ? 1 : -1
    if (deep < 2) for (const [p] of feeds.get(v) ?? []) n += p.mate ? (p.low ? 1 : -1) : leans(p, deep + 1)
    return n
  }
  const either = (x, y) => leans(x) - leans(y) < 0 ? learn(y, x) : learn(x, y)
  // how alike two values are, as two halves of one are: 2, no other word is as alike; 1, the same operation
  const alike = (x, y, deep = 0) => {
    if (x.mate || y.mate) return x.mate === y ? 2 : 0
    if (x.op !== y.op) return x.op === 'f' && (y.op === '>>>' || y.op === '>>') || y.op === 'f' && (x.op === '>>>' || x.op === '>>' || x.op === '<<') ? 1 : 0
    if (x.op === 'f') return x.k === y.k && x.a[0] === y.a[1] && x.a[1] === y.a[0] ? 2 : x.k === y.k ? 1 : 0
    if (x.op === 'phi') return x.loop === y.loop ? x.ins[0] && y.ins[0] && x.ins[0].op !== 'phi' && alike(x.ins[0], y.ins[0]) === 2 ? 2 : 1 : 0
    if (x.off !== null) { const d = V.sub(y.a[0], x.a[0]), o = offsetOf(y) - offsetOf(x); return x.mem !== y.mem || d.op !== 'c' ? 1 : Math.abs(d.c + o) === 4 ? 2 : 0 }
    if (x.op === '^' && deep < 2 && x.set.size === y.set.size && [...x.set].every(a => [...y.set].some(b => alike(a, b, deep + 1) === 2))) return 2
    return x.a.length === y.a.length ? 1 : 0
  }
  // the operands of two exclusive ors (ands, ors) that are halves: each goes with the one like it, the last with the last
  const match = (g) => {
    g.x = g.x.filter(v => !(v.mate && g.y.includes(v.mate))); g.y = g.y.filter(v => !(v.mate && g.all.includes(v.mate)))
    if (!g.x.length || !g.y.length) return true
    if (g.x.length === 1 && g.y.length === 1) { either(g.x[0], g.y[0]); return true }
    for (const want of [2, 1]) for (const x of g.x) {
      const ys = g.y.filter(y => alike(x, y) >= want)
      if (ys.length === 1 && g.x.filter(z => alike(z, ys[0]) >= want).length === 1) { either(x, ys[0]); if (x.mate) return match(g) }
    }
    return false
  }
  const group = (xs, ys) => {
    const g = { x: xs, y: ys, all: xs }
    if (!match(g)) { waits.push(g); for (const v of [...xs, ...ys]) { let w = watch.get(v); if (!w) watch.set(v, w = []); w.push(g) } }
  }
  const down = (l, h) => {
    if (meets(l, h)) { for (let i = 0; i < l.ins.length; i++) if (l.ins[i] && h.ins[i]) learn(l.ins[i], h.ins[i]) }
    else if (l.op === h.op && (l.op === '^' || l.op === '&' || l.op === '|')) group(atoms(l), atoms(h))
    else if (l.op === 'f' && h.op === 'f' && l.k === h.k && l.a[0] === h.a[1] && l.a[1] === h.a[0]) either(l.a[0], l.a[1])
    else if (l.op === 'f' && (h.op === '>>>' || h.op === '>>') && h.k === l.k && h.a[0] === l.a[1]) learn(l.a[0], l.a[1])
    else if (l.op === '<<' && h.op === 'f' && l.k + h.k === 32 && l.a[0] === h.a[0]) learn(h.a[0], h.a[1])
    else if (l.op === '*' && product(V, l, h)) { const p = product(V, l, h); for (const [x, y] of [p.x, p.y]) if (y.op !== 'c' && !(y.op === '>>' && y.k === 31 && y.a[0] === x)) learn(x, y) }
    else if (l.op === '+' || h.op === '+') {
      const c = carryOf(V, l, h)
      if (!c) return
      const s = split(V, l, c, alike)
      if (s.sure) { if (worth(s.a)) learn(c.x, s.a); if (worth(s.b)) learn(c.y, s.b) }
      else waits.push({ l, c, x: null })
    }
  }
  const worth = (v) => known(v) || v.op === '+' && [...v.terms.keys()].some(t => t.op === '<')
  const up = (v) => {
    const m = v.mate
    for (const [p, i] of feeds.get(v) ?? []) for (const [q, j] of feeds.get(m) ?? []) if (i === j && meets(p, q) && (i > 0 || p.op === 'join')) v.low ? learn(p, q) : learn(q, p)
    for (const u of v.users) {
      if (u.mate) continue
      if (u.op === 'f') { const w = V.table.get(`f${u.k}:${u.a[1].id},${u.a[0].id}`); if (w && u.a[0].mate === u.a[1]) u.a[0].low ? either(u, w) : either(w, u); continue }
      if (u.op !== '^' && u.op !== '&' && u.op !== '|') continue
      const xs = atoms(u)
      if (!xs.length || !xs.every(x => x.mate)) continue
      for (const w of m.users) if (w.op === u.op && !w.mate) {
        const ys = atoms(w)
        if (ys.length === xs.length && xs.every(x => ys.includes(x.mate))) { xs.filter(x => x.low).length * 2 >= xs.length ? learn(u, w) : learn(w, u); break }
      }
    }
  }
  const drain = () => {
    while (todo.length) {
      const l = todo.pop(), h = l.mate
      down(l, h); up(l); up(h)
      for (const v of [l, h]) for (const g of watch.get(v) ?? []) if (g.x) match(g)
    }
  }
  // the carries: of a word's candidates for its high half, the one no other is made of
  const highs = new Map()
  for (const h of V.list) if (h.op === '+' && !h.bit && known(h)) for (const t of h.terms.keys()) if (t.op === '<') {
    const n = h.terms.get(t), l = n === 1 ? t.x : n === -1 ? t.d : null
    if (!l || !known(l) || l.op === 'c') continue
    // (the carry of a sum whose sum goes on, its own carry counted beside: the next one's to tell)
    const inner = (w) => [...w.terms.keys()].some(o => o !== t && o.op === '<' && (Math.abs(w.terms.get(o)) === 1) && (o.y === l || o.d === l || o.x === l && w.terms.get(o) === -1))
    // (and a carry added to what is then taken away, `a - (b + (x <u y))`: a borrow)
    if (inner(h) || h.users.some(u => u.op === '+' && known(u) && u.terms.has(t) && (inner(u) || u.terms.get(t) === -n && known(n === 1 ? t.d : t.x)))) continue
    if (!highs.has(l)) highs.set(l, [])
    highs.get(l).push(h)
  }
  for (const h of V.list) if (known(h) && (h.op === 'H' || h.op === '+')) for (const [t, n] of V.terms(h)) if (t.op === 'H' && n === 1) {
    const l = V.table.get(`*:${t.a[0].id},${t.a[1].id}`)
    if (!l || !known(l) || [...V.terms(h).keys()].some(o => o.op === '<')) continue
    if (!highs.has(l)) highs.set(l, [])
    highs.get(l).push(h)
  }
  // (a high word has a term for each of the low one's, beside the carries)
  const off = (l, h) => { let n = V.k(h) && !V.k(l) ? 1 : 0; for (const t of h.terms.keys()) if (t.op !== '<') n++; return Math.abs(n - V.terms(l).size) }
  for (const [l, hs] of highs) {
    let h = l.op === '*' ? hs.filter(x => product(V, l, x)?.rest === V.word(0)).pop() : null
    if (!h) for (const x of hs) if (!h || off(l, x) < off(l, h) || off(l, x) === off(l, h) && x.a.includes(h)) h = x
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
  for (const f of V.list) if (f.op === 'f' && f.a[0] !== f.a[1] && known(f) && !f.mate) { const w = turned(f); if (w) { either(f, w); drain() } }
  // an exclusive or whose words all have their halves: the exclusive or of those; all but one, the one that has those halves
  // and one word more
  for (const u of V.list) if (u.op === '^' && !u.mate && known(u)) {
    let n = 0, lone = null, some = null, more = 0
    for (const x of u.set) if (x.mate) { n += x.low ? 1 : -1; some = x } else { lone = x; more++ }
    if (!some || more > 1) continue
    const has = (w) => w.op === '^' && !w.mate && w !== u && w.set.size === u.set.size && known(w) && [...u.set].every(x => x === lone || w.set.has(x.mate))
    const w = more ? some.mate.users.find(w => has(w) && [...w.set].some(y => !y.mate && y.op === lone.op)) : V.either(u.k, new Set([...u.set].map(x => x.mate)))
    if (w && known(w) && !w.mate) { n < 0 ? learn(w, u) : learn(u, w); drain() }
  }
  // what nothing told: the first of the halves written goes with the first
  for (let i = 0; i < waits.length; i++) {
    const g = waits[i]
    if (g.x) { while (!match(g)) {
      const x = g.x.find(v => !v.mate), ys = g.y.filter(v => !v.mate)
      if (!x || !ys.length) break
      const best = ys.reduce((b, y) => alike(x, y) > alike(x, b) ? y : b)
      either(x, best)
      if (x.mate !== best) break
      drain()
    } }
    else { const s = split(V, g.l, g.c, alike); if (worth(s.a)) learn(g.c.x, s.a); if (worth(s.b)) learn(g.c.y, s.b) }
    drain()
  }
}
const offsetOf = (v) => { const i = v.off.indexOf('offset='); return i < 0 ? 0 : parseInt(v.off.slice(i + 7), 10) }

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
  let r = null
  for (const [t, n] of V.terms(h)) if (t.op === '<') {
    if (n === 1 && t.x === l && l.op !== 'c') r = { x: t.y, y: t.d, rest: V.sub(h, t), minus: false }
    else if (n === -1 && t.d === l) return { x: t.x, y: other(V, t), rest: V.add(h, t), minus: true }
  }
  return r
}
// (the operand `t`, an unsigned comparison of `t.x`, compares it with)
const other = (V, t) => V.sub(t.x, t.d)
// How the rest of a high word falls to the two halves of `l` = x + y (x - y): `a` beside x, `b` beside y, `r` a constant beside
// neither, a + b + r the rest (a - b + r); `sure`, told by what is known and not by the order it is written in.
const split = (V, l, c, alike) => {
  const s = divide(V, l, c, alike)
  // (a constant goes with the half that has nothing else)
  if (s.r.c) for (const k of c.minus ? ['a'] : ['b', 'a']) if (s[k].c === 0) { s[k] = s.r; s.r = V.word(0); break }
  return s
}
const divide = (V, l, { x, y, rest, minus }, alike) => {
  const size = (v) => V.terms(v).size, zero = V.word(0)
  let r = zero
  if (x.op !== 'c' && y.op !== 'c' && V.k(rest)) { r = V.word(V.k(rest)); rest = V.sub(rest, r) }
  const byA = (a) => ({ a, b: minus ? V.sub(a, rest) : V.sub(rest, a), r, sure: true })
  const byB = (b) => ({ a: minus ? V.add(rest, b) : V.sub(rest, b), b, r, sure: true })
  if (x.mate && x.low && size(byA(x.mate).b) + size(x.mate) === size(rest)) return byA(x.mate)
  if (y.mate && y.low && size(byB(y.mate).a) + size(y.mate) === size(rest)) return byB(y.mate)
  if (y.op === 'c') return byB(V.word(minus ? -V.k(rest) : V.k(rest)))
  if (x.op === 'c') return byA(V.word(V.k(rest)))
  if (!size(rest)) return byA(zero)
  // (a half that is a sum of its own, its carry counted in the rest: the most of the rest a value of the program holds)
  for (const v of [x, y]) for (const [t, n] of V.terms(rest)) if (t.op === '<' && (n === 1 && t.x === v || n === -1 && t.d === v)) {
    let best = null
    for (const u of t.users) if (u.op === '+' && u.sites.length) { const m = size(V.sub(rest, u)); if (m > 0 && m + size(u) === size(rest) && (!best || size(u) > size(best))) best = u }
    if (best) return v === x ? byA(best) : byB(best)
  }
  // (a product: its high word, the products of its cross terms)
  for (const v of [x, y]) if (v.op === '*') { const p = product(V, v, rest); if (p) { const a = V.sub(rest, p.rest); if (!minus || v === y) return v === x ? byA(a) : byB(minus ? V.sub(V.word(0), a) : a) } }
  const ts = [...V.terms(rest)].filter(([t]) => t.op !== '<'), one = ([t, n]) => V.sum(0, new Map([[t, n]]))
  if (minus) return byB(V.sum(0, new Map(ts.filter(([, n]) => n < 0).map(([t, n]) => [t, -n]))))
  if (ts.length === 1) return alike(y, ts[0][0]) > alike(x, ts[0][0]) ? byB(one(ts[0])) : byA(rest)
  if (ts.length === 2) {
    const [p, q] = ts, straight = alike(x, p[0]) + alike(y, q[0]), crossed = alike(x, q[0]) + alike(y, p[0])
    const s = byB(one(crossed > straight || crossed === straight && l.a[0] === y ? p : q))
    s.sure = straight !== crossed && Math.max(straight, crossed) >= 2
    return s
  }
  return ts.length ? { ...byB(one(ts[ts.length - 1])), sure: false } : byA(rest)
}

// ---- The pairs ----

const within = (up, r) => up.n <= r.n && r.n <= up.end
/** Whether what is done at `p` is done wherever `d` runs. */
const before = (p, d) => p.seq === 0 || p.seq <= d.seq && within(p.region, d.region)

/** The pairs of the values `findMates` paired: each `{ op, args, l, h, at }`, `at` the place it is computed at. */
const buildPairs = ({ V, loops, head }) => {
  const memo = new Map(), pairs = [], zero = V.word(0)
  const alike = () => 0
  // where a value's site leaves it in a local: past its statement, or at the head of its list
  const place = (s) => s.stmt ? (s.stmt.plain ? { seq: s.stmt.to, region: s.stmt.region, stmt: s.stmt } : null) : { seq: s.seq, region: s.region, head: s.head }
  const later = (a, b) => !a || !b ? null : a.seq >= b.seq ? a : b
  // a word read from a local: the first of its sites that has run at `d`; a sum of no site, the sum of its terms
  const leaf = (v, d) => {
    if (v.op === 'c') return { v, at: head }
    for (const s of v.sites) { const at = place(s); if (at && before(at, d)) return { v, site: s, at } }
    if (v.op !== '+' || v.sites.length) return null
    let at = head
    const parts = []
    for (const [t, n] of v.terms) { if (n !== 1 && n !== -1) return null; const q = leaf(t, d); if (!q) return null; parts.push([q, n]); at = later(at, q.at) }
    return { v, parts, at }
  }
  const make = (op, l, h, args, leaves, k = 0, at = null) => {
    for (const p of args) { if (!p) return null; at = at ? later(at, p.at) : p.at }
    for (const q of leaves) { if (!q) return null; at = at ? later(at, q.at) : q.at }
    for (const p of args) if (at.seq > p.until) return null
    if (op === 'r' && k === 0) return args[0]
    const p = { id: pairs.length, op, l, h, args, leaves, k, at, until: Infinity, ins: null, loop: null, ways: null, halves: null, from: null, on: false, mark: 0, name: null, first: 0, last: 0, to: null }
    pairs.push(p)
    return p
  }
  const plain = (l, h, d) => {
    if (l.op === 'c' && h.op === 'c') return make('c', l, h, [], [], 0, head)
    if (h === zero) return make('u', l, h, [], [leaf(l, d)])
    if (h.op === '>>' && h.k === 31 && (h.a[0] === l || l.op === '>>' && h.a[0] === l.a[0])) return make('s', l, h, [], [leaf(l, d)])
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
    if (l.op === 'lo' && h.op === 'hi' && l.a[0] === h.a[0]) return make('v', l, h, [], [leaf(l.a[0], d)])
    if (l.op === 'phi' && h.op === 'phi' && l.loop === h.loop && l.mate === h) {
      const own = l.loop
      if (own.stmt?.node !== own.node) return null
      const p = make('p', l, h, [], [], 0, { seq: own.seq, region: own.region, head: l.sites[0].head })
      p.loop = own
      // (a branch back that may not be taken: past it the local holds the next round's)
      for (const b of own.backs) if (b.stmt.node[0] !== 'br') p.until = Math.min(p.until, b.stmt.from)
      return p
    }
    if ((l.op === 'join' || h.op === 'join') && l.mate === h) {
      // (one of the two may be the same whichever way was taken)
      const { ways } = l.op === 'join' ? l : h, s = (l.op === 'join' ? l : h).sites.find(s => s.def?.ways === ways && s.stmt?.plain)
      if (!s || !ways.every(w => w.stmt || w.end || w.skip)) return null
      const at = place(s), halves = [leaf(l, at), leaf(h, at)]
      if (halves.includes(null)) return null
      const p = make('i', l, h, [], [], 0, at)
      p.ways = ways; p.halves = halves
      return p
    }
    if (l.op === '^' || l.op === '&' || l.op === '|') {
      if (h.op !== l.op) return null
      const xs = l.op === '^' ? [...l.set] : l.a, ys = l.op === '^' ? [...h.set] : [...h.a]
      if (l.op !== '^') {
        const [x, y] = l.a, [a, b] = h.a, straight = goes(x, a) + goes(y, b), crossed = goes(x, b) + goes(y, a)
        return straight >= crossed ? make(l.op, l, h, [on(x, a), on(y, b)], []) : make(l.op, l, h, [on(x, b), on(y, a)], [])
      }
      if (l.op === '^') for (const [x, y] of [l.a, [l.a[1], l.a[0]]]) if (x?.op !== 'c' && y) {
        // (as the low word was written: its operand, and beside it the words that go with that operand's)
        const a = x.mate ?? (x.op === '^' && [...x.set].every(v => v.mate) ? V.either(0, new Set([...x.set].map(v => v.mate))) : null)
        const b = a && V.xor(h, a)
        if (b && (b.set?.size ?? 1) + (a.set?.size ?? 1) <= (h.set?.size ?? 1) + 1) return make('^', l, h, [on(x, a), on(y, b)], [])
      }
      const left = new Set(ys), args = []
      for (const x of xs) if (x.mate && left.has(x.mate)) { left.delete(x.mate); args.push(on(x, x.mate)) } else args.push(x)
      for (let i = 0; i < args.length; i++) if (args[i]?.op === undefined || args[i]?.sites) { const y = left.size ? [...left][0] : zero; left.delete(y); args[i] = on(args[i], y) }
      for (const y of left) args.push(on(zero, y))
      if (l.k || h.k) args.push(plain(V.word(l.k), V.word(h.k), d))
      let p = args[0]
      for (let i = 1; i < args.length; i++) { const all = i === args.length - 1; p = make('^', all ? l : null, all ? h : null, [p, args[i]], []) }
      return p
    }
    if (l.op === 'f' && h.op === 'f' && l.k === h.k && l.a[0] === h.a[1] && l.a[1] === h.a[0]) {
      const [a, b] = l.a, q = on(a, b)
      return q && (q.op === 'r' ? make('r', l, h, q.args, [], (q.k + l.k) & 63) : make('r', l, h, [q], [], l.k))
    }
    if (l.op === 'f' && (h.op === '>>>' || h.op === '>>') && h.k === l.k && h.a[0] === l.a[1]) return make(h.op, l, h, [on(l.a[0], l.a[1])], [], l.k)
    if (l.op === '<<' && h.op === 'f' && l.k + h.k === 32 && l.a[0] === h.a[0]) return make('<<', l, h, [on(h.a[0], h.a[1])], [], l.k)
    if (l.op === '<<' && h.op === '>>>' && l.k + h.k === 32 && l.a[0] === h.a[0]) return make('<<', l, h, [on(l.a[0], zero)], [], l.k)
    if (l.off !== null && h.off !== null && l.op === 'i32.load' && h.op === 'i32.load' && l.mem === h.mem) {
      const by = V.sub(h.a[0], l.a[0]), a = leaf(l, d), b = leaf(h, d)
      if (by.op !== 'c' || by.c + offsetOf(h) - offsetOf(l) !== 4 || !a || !b || a.site.node?.[0] !== 'i32.load' || b.site.node?.[0] !== 'i32.load') return null
      const at = later(a.at, b.at), addr = leaf(l.a[0], d)
      if (!addr || at.stmt.mem !== l.mem || addr.at.seq > at.seq) return null
      const p = make('m', l, h, [], [addr], 0, at)
      if (p) p.from = a.site.node
      return p
    }
    if (l.op === '*') {
      const p = product(V, l, h)
      if (!p) return null
      const all = p.rest === zero, m = make('*', all ? l : null, all ? h : null, [on(...p.x), on(...p.y)], [])
      return m && !all ? make('+', l, h, [m, plain(zero, p.rest, d)], []) : m
    }
    const c = carryOf(V, l, h)
    if (!c) return null
    const s = split(V, l, c, alike)
    const sum = s.r === zero ? [l, h] : [null, null], p = make(c.minus ? '-' : '+', ...sum, [on(c.x, s.a), on(c.y, s.b)], [])
    return p && s.r !== zero ? make('+', l, h, [p, plain(zero, s.r, d)], []) : p
  }
  const goes = (x, y) => x.mate === y || x.op === 'c' && y.op === 'c' ? 2 : x.mate || y.mate ? 0 : 1
  // each where both its halves are known first (where one of them is, the other a value no local takes)
  for (const l of V.list) if (l.mate && l.low) {
    const ls = l.sites.map(place).filter(o => o), hs = l.mate.sites.map(place).filter(o => o)
    for (const h of hs) { const at = leaf(l, h)?.at ?? ls.find(o => before(h, o)); if (at || !ls.length) J(l, l.mate, at ? later(at, h) : h) }
    if (!hs.length) for (const o of ls) J(l, l.mate, o)
  }
  // a loop's pair: what it holds from before the loop and from the end of each round
  for (let i = 0; i < pairs.length; i++) {
    const p = pairs[i]
    if (p.op === 'i') {
      const of = (v, j) => v.ways === p.ways ? v.ins[j] : v
      p.ins = p.ways.map((w, j) => {
        // (an arm the program does not write: set ahead of the test)
        const by = w.stmt ?? w.skip, at = { seq: by ? by.from : w.seq, region: w.skip?.region ?? w.region }, q = J(of(p.l, j), of(p.h, j), at)
        return q && before(q.at, at) && q.until >= at.seq ? { p: q, stmt: by, end: w.end, region: at.region, seq: at.seq } : null
      })
      if (p.ins.includes(null)) { p.op = 'j'; p.ins = null; p.leaves = p.halves }
    }
    if (p.op !== 'p') continue
    const own = p.loop, dl = own.phis.get(p.l.name).ins, dh = own.phis.get(p.h.name).ins
    p.ins = dl.map((d, j) => {
      const e = j ? own.backs[j - 1] : null, stmt = e ? e.stmt : own.stmt
      if (!d || !dh[j] || e && (stmt.node[0] !== 'br' && stmt.node[0] !== 'br_if')) return null
      const at = { seq: stmt.from, region: e ? e.region : own.region.up }
      const q = J(d.v, dh[j].v, at)
      return q && before(q.at, at) && q.until >= at.seq ? { p: q, stmt, end: null, region: null, seq: at.seq } : null
    })
    // (a way in that holds no pair: the halves the loop opens with)
    if (p.ins.includes(null)) { p.op = 'j'; p.ins = null; p.leaves = [p.l, p.h].map(v => ({ v, site: v.sites[0], at: p.at })) }
  }
  return pairs
}

// ---- What is worth joining ----

const LEAF = new Set(['c', 'u', 's', 'j', 'v'])
const COST = { c: 0, v: 0, p: 0, i: 0 }
const RUNS = [1, 8, 64, 512]   // how often a region runs, by its depth
/** Joins the pairs of `fn` whose words cost more than they do. */
export const joinWordPairs = (fn, fx = NO_MODULE, calls = null) => {
  const start = findBodyStart(fn)
  let seed = false
  for (let i = start; i < fn.length && !seed; i++) seed = seeded(fn[i], calls)
  if (!seed) return false
  const body = readBody(fn, start, fx, calls)
  if (!body) return false
  findMates(body)
  const pairs = buildPairs(body), { info, stmts, roots, seen, results } = body

  // a pair and the pairs it is made of join together or not at all
  const up = pairs.map((_, i) => i), find = (i) => { while (up[i] !== i) i = up[i] = up[up[i]]; return i }
  for (const p of pairs) if (!LEAF.has(p.op)) {
    for (const q of p.args) if (!LEAF.has(q.op)) up[find(q.id)] = find(p.id)
    if (p.ins) for (const q of p.ins) if (!LEAF.has(q.p.op)) up[find(q.p.id)] = find(p.id)
  }
  const groups = new Map(), holds = new Map()
  for (const p of pairs) if (!LEAF.has(p.op)) {
    const g = find(p.id)
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g).push(p)
    if (p.l) for (const v of [p.l, p.h]) { let w = holds.get(v); if (!w) holds.set(v, w = []); w.push(p) }
  }
  if (!groups.size) return false

  // The pair that holds what `n` computes, joined and run before it.
  const half = (r) => {
    if (r.root || !r.v) return null
    for (const p of holds.get(r.v) ?? []) if (p.on && p.at.seq < r.seq && r.seq < p.until && within(p.at.region, r.region)) return p
    return null
  }
  // The pair that holds what a call of words left in a global, past its statement: one that has no statements in it and
  // leaves nowhere, so that nothing comes between
  const kept = (d) => d.stmt?.plain && d.stmt.whole ? half({ v: d.v, seq: d.stmt.to + 0.5, region: d.stmt.region, root: false }) : null
  // The pair to set a local from where a way that defined it in a loop meets another past the loop: its own definition can go.
  const held = (d, w) => {
    if (d.name.startsWith('g:') || !w.stmt && !w.end || (d.node ? info.get(d.node).region : d.v.loop?.region)?.depth <= w.region.depth) return null
    return half({ v: d.v, seq: w.stmt ? w.stmt.from : w.seq, region: w.region, root: false })
  }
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
    if (d.ins) d.ins.forEach((e, i) => { const w = d.ways?.[i], p = w && held(e, w); if (p) { runs(w.region); cost(w.region, e.v === p.l ? 1 : 2); pair(p, w.stmt ? w.stmt.from : w.seq) } else def(e) })
  }
  // a global read at `seq`: by the call that set it, where that is in the same statement
  const shows = (d, seq) => { def(d); if (d?.node && info.get(d.node).sets && seq < d.stmt.to) whole(d.node) }
  const leaf = (q, at) => {
    if (q.parts) { cost(at.region, q.parts.length - 1); for (const [e] of q.parts) leaf(e, at) }
    else if (q.site) { q.site.mark = now; runs(q.site.region); if (q.site.node) node(q.site.node); else def(q.site.def) }
  }
  // (`seq`: where it is read; none for a pair made of it, which may move)
  const pair = (p, seq) => {
    const seen = p.mark === now
    if (!seen) { p.mark = now; p.first = Infinity; p.last = 0 }
    if (seq !== null) { p.first = Math.min(p.first, seq); p.last = Math.max(p.last, seq) }
    if (seen) return
    if (p.op === 'c') return
    runs(p.at.region)
    cost(p.at.region, p.op !== 'j' ? COST[p.op] ?? 1 : p.l.op === 'c' && p.l.c === 0 || p.h.op === 'c' ? 2 : p.l.op === 'c' ? 3 : 4)
    for (const q of p.leaves) leaf(q, p.at)
    for (const q of p.args) pair(q, null)
    if (p.ins) for (const q of p.ins) { if (q.region) runs(q.region); pair(q.p, q.seq) }
  }
  const measure = () => {
    now++; sum = 0
    for (const n of roots) { const r = info.get(n); runs(r.region); if (n[0] === 'block') node(last(n)); else parts(n) }
    for (const [d, seq] of seen) shows(d, seq)
    for (const n of results) node(n)
    return sum
  }
  let best = measure(), some = false
  for (const g of groups.values()) {
    for (const p of g) p.on = true
    const n = measure()
    if (n < best) { best = n; some = true } else for (const p of g) p.on = false
  }
  if (!some) return false
  measure()

  // ---- The joined function ----
  const locals = [], put = new Map(), heads = new Map(), ahead = new Map(), written = localsWritten(fn, new Set(), new WeakMap())
  let next = nextLocalId(fn, '__j')
  const fresh = (type) => { const name = `$__j${next++}`; locals.push(['local', name, type]); return name }
  const at = (p, first, st) => {
    const m = p.stmt ? put : heads, k = p.stmt ?? p.head.node
    let w = m.get(k)
    if (!w) m.set(k, w = { first: [], then: [] })
    ;(first ? w.first : w.then).push(st)
  }
  const got = (name) => ['local.get', name]
  const i64 = (hi, lo) => ['i64.const', '0x' + (hi >>> 0).toString(16) + (lo >>> 0).toString(16).padStart(8, '0')]
  // a word a pair is made of, read where the pair is computed
  const read = (q, p, type = 'i32') => {
    if (q.v.op === 'c') return ['i32.const', q.v.c]
    if (q.parts) return q.parts.reduce((e, [t, n]) => e ? [n < 0 ? 'i32.sub' : 'i32.add', e, read(t, p)] : n < 0 ? ['i32.sub', ['i32.const', 0], read(t, p)] : read(t, p), q.v.k ? ['i32.const', q.v.k] : null)
    const s = q.site
    if (!s.name) {
      // (a local the loop opens with, unwritten on the way down to where the pair is computed)
      if (p.to && !s.node && q.at.seq === p.at.seq && !p.at.head.node.some((c, i) => i >= p.at.head.from && isArr(c) && stmts.get(c)?.from < p.to.from && localsWritten(c, new Set(), down).has(s.get))) return got(s.get)
      if (s.node) info.get(s.node).tee = s.name = fresh(type)
      else if (!written.has(s.get)) s.name = s.get
      else at(q.at, true, ['local.set', s.name = fresh(type), got(s.get)])
    }
    return got(s.name)
  }
  const all = (p) => p.op === 'c' ? i64(p.h.c, p.l.c) : got(p.name)
  const wide = (e) => ['i64.extend_i32_u', e]
  const OPS = { '*': 'i64.mul', '+': 'i64.add', '-': 'i64.sub', '^': 'i64.xor', '&': 'i64.and', '|': 'i64.or' }, SHIFTS = { r: 'i64.rotr', '>>>': 'i64.shr_u', '>>': 'i64.shr_s', '<<': 'i64.shl' }
  const made = (p) => {
    const [x, y] = p.leaves
    if (p.op === 'v') return read(x, p, 'i64')
    if (p.op === 'u') return wide(read(x, p))
    if (p.op === 's') return ['i64.extend_i32_s', read(x, p)]
    if (p.op === 'm') return carry(p.from, ['i64.load', ...p.from.filter((c, i) => i > 0 && typeof c === 'string' && c.startsWith('offset=')), read(x, p)])
    if (p.op === 'j') {
      const hi = p.h.op === 'c' ? i64(p.h.c, 0) : ['i64.shl', wide(read(y, p)), ['i64.const', 32]]
      return p.l.op === 'c' && p.l.c === 0 ? hi : ['i64.or', p.l.op === 'c' ? i64(0, p.l.c) : wide(read(x, p)), hi]
    }
    return OPS[p.op] ? [OPS[p.op], all(p.args[0]), all(p.args[1])] : [SHIFTS[p.op], all(p.args[0]), ['i64.const', p.k]]
  }
  const on = pairs.filter(p => p.mark === now && p.op !== 'c')
  for (const p of on) p.name = fresh('i64')
  // one a loop opens with the parts of: past the test the loop opens with, down to where the program computes a word of it
  // or first reads it
  const early = new Map(), down = new WeakMap()
  for (let i = on.length - 1; i >= 0; i--) {
    const p = on[i], loop = p.at.head && p.op !== 'p' && p.op !== 'i' ? stmts.get(p.at.head.node) : null, first = Math.min(p.first, ...p.args.map(q => q.until), ...[p.l, p.h].flatMap(v => v ? v.sites.filter(s => s.node && s.seq > p.at.seq).map(s => s.seq) : []))
    if (loop && p.last <= loop.to && first > p.at.seq) p.to = p.at.head.node.map(c => isArr(c) ? stmts.get(c) : null).find(s => s && s.to >= first) ?? null
    const seq = p.to ? p.to.from : p.at.seq
    for (const q of p.args) { q.first = Math.min(q.first, seq); q.last = Math.max(q.last, seq) }
  }
  for (const p of on) if (p.op !== 'p' && p.op !== 'i') {
    const e = ['local.set', p.name, made(p)]
    if (!p.to) at(p.at, false, e); else if (early.has(p.to)) early.get(p.to).push(e); else early.set(p.to, [e])
  }
  // a loop's pairs, set together before it and before each branch back
  const ways = new Map()
  const ends = new Map()
  for (const p of on) if (p.op === 'i') for (const { p: q, stmt, end } of p.ins) { const m = stmt ? ahead : ends, k = stmt ?? end; if (!m.has(k)) m.set(k, []); m.get(k).push(['local.set', p.name, all(q)]) }
  for (const p of on) if (p.op === 'p') for (const { p: q, stmt } of p.ins) if (q !== p) { let w = ways.get(stmt); if (!w) ways.set(stmt, w = []); w.push([p, q]) }
  for (const [stmt, sets] of ways) {
    const out = []
    while (sets.length) {
      // (one no other set reads, else its value kept)
      let i = sets.findIndex(([p]) => !sets.some(([o, q]) => o !== p && q === p))
      if (i < 0) { i = 0; const p = sets[0][0], keep = { op: 'k', name: fresh('i64') }; out.push(['local.set', keep.name, all(p)]); for (const s of sets) if (s[1] === p) s[1] = keep }
      const [[p, q]] = sets.splice(i, 1)
      out.push(['local.set', p.name, all(q)])
    }
    ahead.set(stmt, [...ahead.get(stmt) ?? [], ...out])
  }
  const halfOf = (p, v) => ['i32.wrap_i64', v === p.l ? all(p) : ['i64.shr_u', all(p), ['i64.const', 32]]]
  for (const d of body.met) if (d.mark === now) d.ins.forEach((e, i) => {
    const w = d.ways[i], p = held(e, w)
    if (!p) return
    const m = w.stmt ? ahead : ends, k = w.stmt ?? w.end
    if (!m.has(k)) m.set(k, [])
    m.get(k).unshift(['local.set', d.name, halfOf(p, e.v)])
  })

  // (what a call of words left in a global, where the call is gone)
  for (const [n, r] of info) if (r.sets && r.kept !== now) for (const d of r.sets) if (d.mark === now) { const p = kept(d); at({ stmt: d.stmt }, false, ['global.set', d.name.slice(2), halfOf(p, d.v)]) }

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
    const out = [], add = (ss) => { for (const s of ss) out.push(s) }, head = heads.get(n)
    if (head) { add(head.first); add(head.then) }
    for (let i = from; i < n.length; i++) {
      const c = n[i]
      if (!isArr(c)) { out.push(c); continue }
      const s = stmts.get(c)
      if (!s) continue   // (code no way reaches)
      add(early.get(s) ?? [])
      add(ahead.get(s) ?? [])
      if (i < n.length - values) add(rest(c, true)); else if (used) out.push(value(c)); else add(rest(c))
      const p = put.get(s)
      if (p) { add(p.first); add(p.then) }
    }
    add(ends.get(n) ?? [])
    n.length = from
    for (const s of out) n.push(s)
  }
  list(fn, start, results.length, true)
  fn.splice(start, 0, ...locals)
  return true
}
