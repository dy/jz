/**
 * What each expression of a function computes, as values of 32-bit words: two that compute one word
 * are one value, however each is spelled (optimize/word-pairs.js reads which are the halves of one
 * 64-bit value off them).
 *
 * A sum is its constant and its terms with a coefficient each, an exclusive or the set of its words
 * and a constant, so their order is no part of them. The carry of a sum and the borrow of a
 * difference are one form (`<`: whether x + y wrapped, whichever operand it is compared with), a
 * condition that adds one a sum with it, two shifts that share no bit a window on two words (`f`),
 * and four products of half words, added with their carries, the high word of one product (`H`).
 *
 * The values are read in the order the function runs. A local or a global holds what its last write
 * gave it; where ways meet, one value if every way brings it, else one of its own (`join`), and at a
 * loop's head one of its own (`phi`) for each local the loop writes. A load is one value with
 * another of the same address where nothing between them may write memory. A call is read as the
 * words it computes where its function is register operations alone (wordCalls).
 *
 * @module optimize/word-values
 */
import { findBodyStart, localsWritten } from '../ir.js'
import { carry, wordOf } from './address.js'
import { TESTS } from './op-sets.js'

const isArr = Array.isArray
const last = (n) => isArr(n) ? n[n.length - 1] : null
const FLIP = { 'i32.lt_u': [0, 0], 'i32.gt_u': [1, 0], 'i32.ge_u': [0, 1], 'i32.le_u': [1, 1] }   // [operands swapped, negated] of `<u`
const NEGATED = { 'i32.eq': 'i32.ne', 'i32.ne': 'i32.eq', 'i32.lt_s': 'i32.ge_s', 'i32.ge_s': 'i32.lt_s', 'i32.gt_s': 'i32.le_s', 'i32.le_s': 'i32.gt_s' }
const WORDS = 24, TERMS = 96   // the words an exclusive or, the terms a sum is read to: past them an operand is one

// ---- Whether a function holds a seed: one scan ----

const below = (n) => isArr(n) && (FLIP[n[0]] !== undefined || n[0] === 'i32.eqz' && below(n[1]))
const plusOne = (n) => isArr(n) && (n[0] === 'i32.add' || n[0] === 'i32.sub') && Math.abs(wordOf(n[2]) ?? 0) === 1
const COUNTS = new Set(['i32.add', 'i32.sub', 'local.set', 'local.tee', 'global.set'])
/** Whether `n` holds a carry (an unsigned comparison counted), or two shifts of different words that meet in one. */
export const seeded = (n, calls = null) => {
  if (!isArr(n)) return false
  const op = n[0]
  if (op === 'call' && calls?.get(n[1])?.seed) return true
  if (COUNTS.has(op) && (below(n[1]) || below(n[2]))) return true
  if (op === 'select' && below(n[3]) && (plusOne(n[1]) || plusOne(n[2]))) return true
  if (op === 'if') { const i = n.findIndex((c, j) => j > 0 && isArr(c) && c[0] === 'then'); if (i > 0 && below(n[i - 1])) { const t = last(n[i]); if (plusOne(t) || isArr(t) && plusOne(t[2])) return true } }
  if ((op === 'i32.or' || op === 'i32.add' || op === 'i32.xor') && isArr(n[1]) && isArr(n[2])) {
    const [a, b] = n[1][0] === 'i32.shl' ? [n[1], n[2]] : [n[2], n[1]]
    if (a[0] === 'i32.shl' && b[0] === 'i32.and' && wordOf(a[2]) === 16 && (wordOf(b[2]) === 65535 || wordOf(b[1]) === 65535)) return true
    if (a[0] === 'i32.shl' && b[0] === 'i32.shr_u') { const s = wordOf(a[2]), t = wordOf(b[2]); if (s > 0 && t > 0 && s + t === 32 || rounds(a[2], b[2]) || rounds(b[2], a[2])) return true }
  }
  for (let i = 1; i < n.length; i++) if (seeded(n[i], calls)) return true
  return false
}
const rounds = (x, y) => isArr(x) && x[0] === 'i32.sub' && wordOf(x[1]) === 32 && y[0] === 'local.get' && x[2][0] === 'local.get' && x[2][1] === y[1]

// ---- The values ----

// A value: `op` over the values `a`, or a constant `c`. A sum is kept as its terms, `k` and value →
// coefficient (`+`), an exclusive or as its set and constant (`^`), so two orders of one are one
// value; `bit`, it is 0 or 1. `a` of a sum or an exclusive or are the operands it was first read of.
const valueOf = (id, op, a, m) => ({ id, op, a, c: m.c ?? null, k: m.k ?? 0, terms: m.terms ?? null, set: m.set ?? null, bit: m.bit ?? false,
  // of a comparison `x <u y`, its operands and x - y; of a load, its offset and the memory it read
  x: m.x ?? null, y: m.y ?? null, d: m.d ?? null, off: m.off ?? null, mem: m.mem ?? 0,
  // of a loop's variable, the loop and its name; where ways meet, those and what each brought
  loop: m.loop ?? null, name: m.name ?? null, ways: m.ways ?? null, ins: m.ins ?? null,
  // where it stands, what reads it, whether another operation than a sum of sums does; its other half and which it is;
  // what `partial` and `crossed` said of it
  sites: [], users: [], whole: false, mate: null, low: false, part: undefined, cross: undefined })
// Where a value stands: at a node, or in a local (`get`, by its definition `def`) at the head of a list or past a statement
const siteOf = (region, seq, stmt, node, get = null, def = null, head = null) => ({ region, seq, stmt, node, get, def, head, name: null, mark: 0 })
// What a local or a global holds: by the node that writes it, or by the definitions `ins` that `ways` bring
const defOf = (v, name, node, ins, ways, stmt) => ({ v, name, node, ins, ways, stmt, mark: 0 })
class Values {
  constructor() { this.table = new Map(); this.list = [] }
  make(key, op, a, more = PLAIN) {
    let v = this.table.get(key)
    if (!v) {
      v = valueOf(this.list.length, op, a, more)
      this.list.push(v)
      this.table.set(key, v)
      for (const x of a) {
        x.users.push(v)
        if ((x.op === '^' || x.op === '+' && x.terms.size > 1) && op !== x.op && op !== '<' && v.off === null) x.whole = true
      }
    }
    return v
  }
  opaque(op, a = [], more = PLAIN) { return this.make('o:' + this.list.length, op, a, more) }
  word(c) { c |= 0; return this.make('c' + c, 'c', [], { c, bit: c === 0 || c === 1 }) }
  // a value read as a sum: its constant and its terms
  k(v) { return v.op === 'c' ? v.c : v.op === '+' ? v.k : 0 }
  terms(v) { return v.op === 'c' ? NONE : v.op === '+' ? v.terms : new Map([[v, 1]]) }
  sum(k, terms, a = []) {
    k |= 0
    if (!terms.size) return this.word(k)
    if (terms.size > 1) { const h = this.high(terms); if (h) terms = h }
    if (k === 0 && terms.size === 1) for (const [v, n] of terms) if (n === 1) return v
    const key = '+' + k + ',' + [...terms].map(([v, n]) => v.id + '*' + n).sort().join(',')
    let bit = false
    if (k === 1 && terms.size === 1) for (const [v, n] of terms) bit = n === -1 && v.bit
    return this.make(key, '+', a, { k, terms, bit })
  }
  // x + n·y. An operand is read as its terms: as one where the other holds it as one, and (`told`, as the program wrote
  // it) where something else has read it by then, so a sum of sums stays of the few words it was written with
  linear(x, y, n, told = false) {
    let tx = this.terms(x), ty = this.terms(y), k = this.k(x), m = this.k(y)
    const p = ty.has(x) || told && x.whole && !(n < 0 && tx.has(y)), q = tx.has(y) || told && y.whole && !(n < 0 && ty.has(x)), many = tx.size + ty.size > TERMS
    if (p || many) { if (x.op !== 'c') { tx = new Map([[x, 1]]); k = 0 } }
    if (q || many) { if (y.op !== 'c') { ty = new Map([[y, 1]]); m = 0 } }
    const t = new Map(tx)
    for (const [v, c] of ty) { const s = (t.get(v) ?? 0) + Math.imul(c, n) | 0; if (s) t.set(v, s); else t.delete(v) }
    return this.sum(k + Math.imul(m, n), t, [x, y])
  }
  add(x, y) { return this.linear(x, y, 1) }
  sub(x, y) { return this.linear(x, y, -1) }
  xor(x, y, told = false) {
    let c = 0
    const s = new Set()
    for (const [v, w] of [[x, y], [y, x]]) {
      if (v.op === 'c') c ^= v.c
      else if (v.op === '^' && !(told && v.whole) && !w.set?.has(v) && v.set.size + s.size <= WORDS) { c ^= v.k; for (const t of v.set) if (!s.delete(t)) s.add(t) }
      else if (!s.delete(v)) s.add(v)
    }
    return this.either(c, s, [x, y])
  }
  // the exclusive or of the words `s` and the constant `c`
  either(c, s, a = []) {
    if (!s.size) return this.word(c)
    if (c === 0 && s.size === 1) return [...s][0]
    return this.make('^' + c + ',' + [...s].map(v => v.id).sort((x, y) => x - y).join(','), '^', a, { k: c, set: s, bit: c >>> 0 <= 1 && [...s].every(v => v.bit) })
  }
  pure(op, a, k = '', more = PLAIN) { return this.make(op + k + ':' + a.map(v => v.id).join(','), op, a, more) }
  // `x <u y`: the carry of `y + (x - y)`, one value whichever operand it is compared with
  less(x, y) {
    if (x.op === 'c' && y.op === 'c') return this.word(x.c >>> 0 < y.c >>> 0 ? 1 : 0)
    if (y.op === 'c' && y.c === 0) return this.word(0)
    const d = this.sub(x, y)
    return this.pure('<', [x, d.id < y.id ? d : y], '', { bit: true, x, y, d })
  }
  mul(x, y) {
    if (x.op === 'c' || y.op !== 'c' && x.id > y.id) [x, y] = [y, x]
    if (x.op === 'c') return this.word(Math.imul(x.c, y.c))
    if (y.op === 'c' && y.c === 0) return y
    return y.op === 'c' && y.c === 1 ? x : this.pure('*', [x, y])
  }
  // the high word of the product of two words read unsigned
  over(x, y) { return (x.op === 'c' && x.c >>> 0 < 2) || (y.op === 'c' && y.c >>> 0 < 2) ? this.word(0) : this.pure('H', x.op === 'c' || y.op !== 'c' && x.id > y.id ? [y, x] : [x, y]) }
  // the word `v` is the low sixteen bits of (itself, where it has no more)
  wholeOf(v) { return v.op === 'c' ? (v.c >>> 16 ? null : v) : v.op === '&' && v.a[1].op === 'c' && !(v.a[1].c >>> 16) ? (v.a[1].c === 65535 ? v.a[0] : v) : null }
  // the words `v` is the low sixteen bits of: that one, and the one the other factors `q` hold the high half word of
  wholes(v, q) {
    const x = this.wholeOf(v), out = x ? [x] : []
    for (const f of q.a) if (f.op === '>>>' && f.k === 16 && f.a[0] !== x && this.and(f.a[0], this.word(65535)) === v) out.push(f.a[0])
    return out
  }
  // `t` = (x >>> 16) * w + (p >>> 16), p = (x & 65535) * w, w of sixteen bits: { x, w, p }, the product x * w without its low half word
  partial(t) {
    if (t.part !== undefined) return t.part
    t.part = null
    if (t.op !== '+' || t.k || t.terms.size !== 2) return null
    const [[a, m], [b, n]] = t.terms
    if (m === 1 && n === 1) for (const [q, s] of [[a, b], [b, a]]) if (s.op === '>>>' && s.k === 16 && s.a[0].op === '*') {
      const p = s.a[0]
      for (const [l, w] of [p.a, [p.a[1], p.a[0]]]) for (const x of this.wholes(l, q)) { if ((w.op === 'c' ? !(w.c >>> 16) : this.wholeOf(w)) && this.mul(this.shift('>>>', x, 16), w) === q) return t.part = { x, w, p } }
    }
    return null
  }
  // `t` = (x & 65535) * (y >>> 16) + (u & 65535), u the partial product of x and y's low half: { x, y, p, u }
  crossed(t) {
    if (t.cross !== undefined) return t.cross
    t.cross = null
    if (t.op !== '+' || t.k || t.terms.size !== 2) return null
    const [[a, m], [b, n]] = t.terms
    if (m === 1 && n === 1) for (const [q, s] of [[a, b], [b, a]]) if (s.op === '&' && s.a[1].op === 'c' && s.a[1].c === 65535) {
      const u = s.a[0], p = this.partial(u)
      if (!p) continue
      const low = this.and(p.x, this.word(65535))
      const ys = this.wholes(p.w, q)
      if (p.w.op === 'c' && q.op === '*' && q.a[0] === low && q.a[1].op === 'c' && !(q.a[1].c >>> 16)) ys.push(this.word(q.a[1].c << 16 | p.w.c))
      for (const y of ys) if (this.mul(low, this.shift('>>>', y, 16)) === q) return t.cross = { x: p.x, y, p: p.p, u }
    }
    return null
  }
  // a product's low word, of its last partial sum and its lowest half word
  low(s, r) {
    if (s.op !== '<<' || s.k !== 16 || r.op !== '&' || r.a[1].op !== 'c' || r.a[1].c !== 65535) return null
    const t = s.a[0], c = this.crossed(t) ?? this.partial(t)
    return c && c.p === r.a[0] ? this.mul(c.x, c.y ?? c.w) : null
  }
  // the terms of a sum that hold a product's high word in three, that word one
  high(terms) {
    for (const [t, n] of terms) if (n === 1 && t.op === '>>>' && t.k === 16) {
      const c = this.crossed(t.a[0])
      if (!c) continue
      const u = this.shift('>>>', c.u, 16), top = this.mul(this.shift('>>>', c.x, 16), this.shift('>>>', c.y, 16))
      if (terms.get(u) !== 1 || top.op !== 'c' && !terms.has(top)) continue
      const out = new Map(terms), h = this.over(c.x, c.y)
      out.delete(t); out.delete(u)
      if (top.op === 'c') { if (top.c) continue } else { const m = out.get(top) - 1; if (m) out.set(top, m); else out.delete(top) }
      out.set(h, (out.get(h) ?? 0) + 1)
      return out
    }
    return null
  }
  not(b) { return this.sub(this.word(1), b) }
  // whether `v` is not zero, as a number
  truth(v) { return v.bit ? v : v.op === 'c' ? this.word(v.c ? 1 : 0) : this.not(this.less(v, this.word(1))) }
  choice(c, x, y) {
    if (x === y) return x
    const d = this.sub(x, y)
    if (d.op === 'c' && (d.c === 1 || d.c === -1)) return this.linear(y, this.truth(c), d.c, true)
    return null
  }
  shift(op, x, k) {
    k &= 31
    if (k === 0) return x
    if (op === '>>>' && k === 16) { const p = this.partial(x); if (p) return this.over(p.x, p.w) }
    if (op === '>>>' && x.op === '&' && x.a[1].op === 'c' && !(x.a[1].c >>> k)) return this.word(0)
    if (x.op === 'c') return this.word(op === '<<' ? x.c << k : op === '>>>' ? x.c >>> k : x.c >> k)
    // (a mask over bits the shift drops)
    if (x.op === '&' && x.a[1].op === 'c') {
      const m = x.a[1].c, all = op === '<<' ? -1 << k : -1 >>> k
      if ((op === '<<' ? m << k : m >>> k) === (all | 0) || (op === '>>>' && m >>> k === all)) x = x.a[0]
    }
    if (op === '>>' && x.op === '>>') { k = Math.min(31, k + x.k); x = x.a[0] }
    return this.pure(op, [x], k, { k })
  }
  or(op, x, y) {   // of `|`, `+` or `^`: two shifts that share no bit are one word of a pair
    for (const [s, r] of [[x, y], [y, x]]) { const p = this.low(s, r); if (p) return p }
    for (const [s, r] of [[x, y], [y, x]]) if (s.op === '<<' && r.op === '>>>' && s.k + r.k === 32) {
      // (read here alone, neither shift is a word of its own)
      s.sites.pop(); r.sites.pop()
      return this.window(r.a[0], s.a[0], r.k)
    }
    return null
  }
  // the low word of J(l, h) >>> k
  window(l, h, k) { return this.pure('f', [l, h], k, { k }) }
  and(x, y) {
    if (x.op === 'c') [x, y] = [y, x]
    if (x.op === 'c') return this.word(x.c & y.c)
    if (y.op === 'c') {
      // (bits a shift leaves zero are kept or dropped alike; the low bits of two words' window, the low word's)
      if (x.op === '<<') y = this.word(y.c | (1 << x.k) - 1)
      else if (x.op === '>>>' && (y.c | ~(-1 >>> x.k)) === -1) return x
      else if (x.op === 'f' && !(y.c >>> 32 - x.k)) return this.and(this.shift('>>>', x.a[0], x.k), y)
      if (y.c === -1) return x
      if (y.c === 0) return y
      if (x.op === '&' && x.a[1].op === 'c') return this.and(x.a[0], this.word(x.a[1].c & y.c))
    } else if (x.id > y.id) [x, y] = [y, x]
    return this.pure('&', [x, y], '', { bit: x.bit || y.bit || y.c === 1 })
  }
  union(x, y) {
    if (x.op === 'c') [x, y] = [y, x]
    if (x.op === 'c') return this.word(x.c | y.c)
    if (y.c === 0) return x
    if (y.op !== 'c' && x.id > y.id) [x, y] = [y, x]
    return this.pure('|', [x, y], '', { bit: x.bit && y.bit })
  }
}
const NONE = new Map(), PLAIN = {}

// ---- What a call computes ----

/**
 * The functions of a module that compute words of their parameters and nothing else (a register operation each, and
 * globals set), by name: `{ params, body, work, seed }`, as they stand ahead of the function stage, whichever of them
 * it reaches first. A call of one is read as the values it computes: a program without 64-bit integers has its product
 * in a function of four words, the high one of the result left in a global.
 */
export const wordCalls = (funcs) => {
  const out = new Map()
  for (const fn of funcs) { const f = wordsOf(fn); if (f) out.set(fn[1], f) }
  return out
}
const wordsOf = (fn) => {
  const start = findBodyStart(fn), params = [], body = []
  let results = 0, size = 0, work = 0, ok = fn.length - start <= 64
  for (let i = 2; i < start && ok; i++) if (isArr(fn[i])) {
    if (fn[i][0] === 'param') { params.push(fn[i][1]); ok = fn[i].length === 3 && fn[i][2] === 'i32' }
    else if (fn[i][0] === 'result') results += fn[i].length - 1
    else ok = fn[i][0] === 'local' || fn[i][0] === 'export'
  }
  if (!ok || results !== 1) return null
  const sound = (n) => {
    const op = n[0]
    if (++size > 192 || typeof op !== 'string') return ok = false
    if (op === 'local.get' || op === 'i32.const' || op === 'i64.const') return ok
    if (!op.startsWith('local.')) work++
    if (op === 'global.set' || op === 'local.set' || op === 'local.tee' || op === 'drop' || op === 'select' || (op.startsWith('i32.') || op.startsWith('i64.')) && !UNSURE.some(s => op.includes(s))) { for (let i = 1; i < n.length; i++) if (isArr(n[i])) sound(n[i]) }
    else ok = false
    return ok
  }
  // (a block no branch names is its statements)
  const list = (ns, from, end) => {
    for (let i = from; i < ns.length && ok; i++) {
      const n = end && i === ns.length - 1 && ns[i][0] === 'return' && ns[i].length === 2 ? ns[i][1] : ns[i]
      if (!isArr(n)) ok = false
      else if (n[0] === 'block' && isArr(n[1]) && n[1][0] !== 'result') list(n, 1, false)
      else if (sound(n)) body.push(n)
    }
  }
  list(fn, start, true)
  return ok ? { params, body: body.map(copy), work, seed: body.some(n => seeded(n)) } : null
}
const UNSURE = ['load', 'store', 'div', 'rem', 'trunc', 'atomic']
/** The values `f` (wordCalls) computes of `a`: `{ v, sets }`, its result and the globals it sets. */
const called = (V, f, a) => {
  const env = new Map(f.params.map((p, i) => [p, a[i]])), sets = new Map()
  const of = (n) => {
    const op = n[0]
    if (op === 'i32.const') return V.word(wordOf(n) ?? 0)
    if (op === 'local.get') return env.get(n[1]) ?? V.word(0)
    if (op === 'local.set' || op === 'local.tee') { const v = of(n[2]); env.set(n[1], v); return v }
    if (op === 'global.set') { sets.set(n[1], of(n[2])); return null }
    const x = []
    let tail = ''
    for (let i = 1; i < n.length; i++) if (isArr(n[i])) x.push(of(n[i])); else tail += ' ' + n[i]
    return op === 'drop' ? null : compute(V, op, x, tail)
  }
  let v = null
  for (const n of f.body) v = of(n)
  return { v, sets }
}

// ---- The walk ----

/**
 * Reads `fn` in the order it runs: `info`, what stands at each node (its value, its place, the definition a read
 * takes); `roots`, the nodes that do something. Null where the function holds a control form it does not follow.
 */
export const readBody = (fn, start, fx, calls = null) => {
  const V = new Values(), info = new Map(), stmts = new Map(), roots = [], loops = []
  const written = new WeakMap()
  // What each local and global holds (`env`), every change of it on a log: the ways into a place are told apart by what
  // each changed since they parted, never by a copy of all.
  const env = new Map(), log = [], globals = new Set()
  const set = (name, d) => { log.push(name, env.get(name)); env.set(name, d) }
  const since = (from) => { const m = new Map(); for (let i = from; i < log.length; i += 2) m.set(log[i], env.get(log[i])); return m }
  const undo = (from) => { while (log.length > from) { const d = log.pop(); env.set(log.pop(), d) } }
  const holds = (name, v, node = null, ins = null) => { const d = defOf(v, name, node, ins, null, stmt); globals.add(name); set(name, d); return d }
  // The writes of globals that something out of sight may read: what each holds where the function is left, calls or loops.
  const seen = []
  const shown = (clear, only) => { for (const k of globals) { const d = env.get(k); if (d && (!only || only(k.slice(2)))) { if (d.node || d.ins) seen.push([d, seq]); if (clear) set(k, undefined) } } }
  let seq = 0, alive = true, stmt = null, mem = 0, memories = 0
  // a region: code each statement of which runs where the one after it does; `up`, the region it is in
  const child = (up, depth = up.depth) => { const r = { up, depth, kids: [], n: 0, end: 0, cond: null, mark: 0 }; up?.kids.push(r); return r }
  let region = child(null, 0)
  const labels = [], body = { node: fn, from: start }
  const read = (get) => {
    const key = get[0] === 'local.get' ? get[1] : 'g:' + get[1]
    if (!env.get(key)) holds(key, V.opaque('global'))
    return env.get(key)
  }
  const top = region
  const locals = new Map()
  for (let i = 2; i < start; i++) if (isArr(fn[i]) && (fn[i][0] === 'param' || fn[i][0] === 'local') && typeof fn[i][1] === 'string') {
    const name = fn[i][1], d = defOf(null, name, null, null, null, null)
    locals.set(name, fn[i][2]); env.set(name, d)
    if (fn[i][0] === 'local' && fn[i][2] === 'i32') d.v = V.word(0)
    else (d.v = V.opaque('local')).sites.push(siteOf(top, 0, null, null, name, d, body))
  }
  const leave = (label, cond) => {
    for (let i = labels.length - 1; i >= 0; i--) if (labels[i].name === label) {
      const l = labels[i]
      if (l.loop) shown(false)
      out = Math.min(out, i)
      l.exits.push({ held: l.loop ? null : since(l.from), region, stmt, seq: ++seq, end: null, mem })
      if (l.loop) for (const [name, d] of l.phis) d.ins.push(env.get(name))
      else l.left = true
      return labels[i]
    }
    ok = false
    return null
  }
  let ok = true, out = Infinity   // (the outermost label left for in the form being read)
  // what holds where several ways meet: one definition where all agree
  const meet = (ways, c) => {
    const names = new Set()
    for (const w of ways) for (const name of w.held.keys()) names.add(name)
    for (const name of names) {
      const ds = ways.map(w => w.held.has(name) ? w.held.get(name) : env.get(name)), d = ds[0]
      if (ds.every(e => e === d)) { if (env.get(name) !== d) set(name, d); continue }
      const same = ds.every(e => e && e.v === d?.v)
      if (globals.has(name)) { if (ds.some(e => e)) holds(name, same ? d.v : V.opaque('global'), null, ds); continue }
      const v = same ? d.v : (c && locals.get(name) === 'i32' ? V.choice(c, ds[0].v, ds[1].v) : null) ?? V.opaque('join', ds.map(e => e.v), { ways, ins: ds.map(e => e.v) })
      const at = defOf(v, name, null, ds, ways, stmt)
      set(name, at); met.push([v, at]); joins.push(at)
    }
  }
  let met = []
  const joins = []
  const common = (ways, was) => {
    let r = ways[0].region
    for (const w of ways) { const up = new Set([was]); for (let x = w.region; x !== was; x = x.up) up.add(x); while (!up.has(r)) r = r.up }
    return r
  }
  // past a statement several ways lead out of: its place, and the values they met in there
  const after = (ways, was, n, c = null) => {
    if (!ways.length) { alive = false; region = was; return }
    alive = true
    mem = ways.every(w => w.mem === ways[0].mem) ? ways[0].mem : ++memories
    met = []
    meet(ways, c)
    region = common(ways, was)
    // (out of a loop, or past a form a way leads out of further than its end: what follows may not run where this does)
    if (region.depth > was.depth || out < labels.length) region = child(region, was.depth)
    // (the local holds it after the statement, where the statement is what the ways lead out of)
    if (stmt?.node === n) for (const [v, def] of met) v.sites.push(siteOf(region, ++seq, stmt, null, def.name, def))
  }
  const list = (n, from, values) => {
    for (let i = from; i < n.length; i++) {
      if (!isArr(n[i])) continue
      if (!alive) return
      // (a node two parents hold is a node at each)
      if (info.has(n[i])) n[i] = copy(n[i])
      const outer = stmt, s = { node: n[i], list: n, from: ++seq, to: 0, region, mem: 0, plain: i < n.length - values, whole: !BRANCHES.has(n[i][0]) }
      if (outer) outer.whole = false
      stmt = s
      stmts.set(s.node, s)
      visit(n[i], n, i)
      s.to = ++seq; s.mem = mem; s.region = region
      if (!alive) s.plain = false
      stmt = outer
    }
  }
  const note = (n, v) => { info.set(n, { node: n, v, seq: ++seq, region, stmt, def: null, mark: 0, root: false, tee: null, sets: null, work: 0, kept: 0 }); if (v && v.op !== 'c') v.sites.push(siteOf(region, seq, stmt, n)); return v }
  const val = (n, parent, i) => visit(n, parent, i) ?? V.opaque('?')
  const root = (n) => { roots.push(n); info.get(n).root = true }
  const visit = (n, parent, idx) => {
    if (!isArr(n) || !ok) return null
    // (a node two parents hold is a node at each)
    if (info.has(n)) n = parent[idx] = copy(n)
    const op = n[0]
    if (op === 'i32.const') return note(n, V.word(wordOf(n) ?? 0))
    if (op === 'local.get' || op === 'global.get') {
      const d = read(n), v = note(n, d.v)
      info.get(n).def = d
      return v
    }
    if (op === 'local.set' || op === 'local.tee') {
      const v = n.length === 3 ? val(n[2], n, 2) : V.opaque('?')
      const d = defOf(v, n[1], n, null, null, stmt)
      note(n, op === 'local.tee' ? v : null)
      info.get(n).def = d
      if (n.length !== 3) root(n)
      set(n[1], d)
      return op === 'local.tee' ? v : null
    }
    if (op === 'global.set') {
      const v = val(n[2], n, 2)
      note(n, null)
      info.get(n).def = holds('g:' + n[1], v, n)
      return null
    }
    if (op === 'if' || op === 'block') {
      const o = out
      out = Infinity
      const v = op === 'if' ? choose(n) : block(n)
      out = Math.min(o, out)
      return v
    }
    if (op === 'loop') return round(n)
    if (op === 'br') {
      for (let i = 2; i < n.length; i++) val(n[i], n, i)
      note(n, null); root(n); leave(n[1], false); alive = false
      return null
    }
    if (op === 'br_if') {
      if (n.length !== 3) { ok = false; return null }
      val(n[2], n, 2)
      note(n, null); root(n)
      const l = leave(n[1], true)
      // (what follows runs only where the branch is not taken)
      if (l && !l.loop) region = child(region)
      return null
    }
    if (op === 'br_table') {
      let i = 1
      const to = new Set()
      for (; typeof n[i] === 'string' || typeof n[i] === 'number'; i++) to.add(n[i])
      for (; i < n.length; i++) val(n[i], n, i)
      note(n, null); root(n)
      for (const l of to) leave(l, false)
      alive = false
      return null
    }
    if (LEAVES.has(op)) {
      for (let i = 1; i < n.length; i++) if (isArr(n[i]) && !HEADS.has(n[i][0])) val(n[i], n, i)
      note(n, null); root(n); shown(false); alive = false
      return null
    }
    if (op === 'call' || op === 'call_indirect') {
      const a = []
      for (let i = 1; i < n.length; i++) if (isArr(n[i]) && !HEADS.has(n[i][0])) a.push(val(n[i], n, i))
      const name = op === 'call' ? n[1] : null, f = name && calls?.get(name)
      if (f && ok) {
        const { v, sets } = called(V, f, a)
        note(n, v)
        const r = info.get(n)
        r.work = f.work; r.sets = [...sets].map(([g, x]) => holds('g:' + g, x, n))
        return v
      }
      shown(false)
      for (const k of globals) if (env.get(k) && (!name || fx.sets(name, k.slice(2)))) set(k, undefined)
      if (!name || fx.writes(name)) mem = ++memories
      const v = V.opaque('call', a)
      note(n, v); root(n)
      if (name && !fx.returns(name)) alive = false
      return v
    }
    if (op === 'nop') { note(n, null); return null }
    if (op === 'drop') { val(n[1], n, 1); note(n, null); return null }
    if (typeof op !== 'string' || !(op === 'select' || op.includes('.'))) { ok = false; return null }
    const a = []
    let tail = ''
    for (let i = 1; i < n.length; i++) if (isArr(n[i])) a.push(val(n[i], n, i)); else tail += ' ' + n[i]
    if (!ok) return null
    if (op.includes('.store') || op.startsWith('memory.') || op.startsWith('table.') || op.includes('atomic')) {
      if (op !== 'memory.size') mem = ++memories
      const v = note(n, op.includes('.store') || op.startsWith('memory.') && op !== 'memory.size' && op !== 'memory.grow' ? null : V.opaque(op, a))
      root(n)
      return v
    }
    if (op.includes('.load')) return note(n, V.pure(op, a, tail + '@' + mem, { off: tail, mem }))
    return note(n, compute(V, op, a, tail))
  }
  const typed = (n) => { for (let i = 1; i < 4 && i < n.length; i++) if (isArr(n[i]) && n[i][0] === 'result') return n[i]; return null }
  const block = (n) => {
    const res = typed(n), at = { name: typeof n[1] === 'string' ? n[1] : null, exits: [], loop: null, left: false, from: log.length }, was = region
    note(n, null)
    labels.push(at)
    list(n, res ? n.indexOf(res) + 1 : at.name ? 2 : 1, res ? 1 : 0)
    labels.pop()
    if (!ok) return null
    if (at.left) {
      if (alive) at.exits.push({ held: since(at.from), region, stmt: null, seq: ++seq, end: res ? null : n, mem })
      undo(at.from)
      after(at.exits, was, n)
    }
    if (!res) return null
    const v = at.left ? V.opaque('block') : info.get(last(n))?.v ?? V.opaque('?')
    info.get(n).v = v
    if (at.left) root(n)
    v.sites.push(siteOf(region, ++seq, stmt, n))
    return v
  }
  const choose = (n) => {
    const res = typed(n), t = n.findIndex((c, j) => j > 0 && isArr(c) && c[0] === 'then'), e = isArr(n[t + 1]) && n[t + 1][0] === 'else' ? n[t + 1] : null
    if (typeof n[1] === 'string' || t < 2) { ok = false; return null }
    const c = val(n[t - 1], n, t - 1), was = region, from = log.length, mem0 = mem, ways = [], vals = []
    note(n, null)
    for (const arm of [n[t], e]) {
      alive = true; mem = mem0
      region = child(was); region.cond = n[t - 1]
      if (arm) { list(arm, 1, res ? 1 : 0); if (!ok) return null }
      if (alive) { ways.push({ held: since(from), region, mem, stmt: null, seq: ++seq, end: res ? null : arm, skip: arm || stmt.node !== n ? null : stmt }); if (res) vals.push(info.get(last(arm))?.v ?? V.opaque('?')) }
      undo(from)
    }
    after(ways, was, n, ways.length === 2 ? c : null)
    if (!alive) return null
    if (!res) return null
    const i32 = res[1] === 'i32'
    const v = vals.length < 2 ? vals[0] : (i32 ? V.choice(c, vals[0], vals[1]) : null) ?? V.pure('if', [c, ...vals])
    info.get(n).v = v
    v.sites.push(siteOf(region, ++seq, stmt, n))
    return v
  }
  const round = (n) => {
    if (typed(n)) { ok = false; return null }
    const at = { name: typeof n[1] === 'string' ? n[1] : null, exits: [], loop: n, phis: new Map() }, was = region
    note(n, null)
    const own = { node: n, stmt, phis: at.phis, backs: at.exits, region: null, seq: 0 }
    loops.push(own)
    shown(true)
    mem = ++memories
    region = child(was, was.depth + 1)
    own.region = region; own.seq = ++seq
    for (const name of localsWritten(n, new Set(), written)) {
      const v = V.opaque('phi', [], { loop: own, name }), d = defOf(v, name, null, [env.get(name)], null, null)
      own.phis.set(name, d)
      set(name, d)
      v.sites.push(siteOf(region, seq, null, null, name, d, { node: n, from: at.name ? 2 : 1 }))
    }
    labels.push(at)
    list(n, at.name ? 2 : 1, 0)
    labels.pop()
    if (!ok) return null
    region = child(region, was.depth)
    return null
  }
  let results = 0
  for (let i = 2; i < start; i++) if (isArr(fn[i]) && fn[i][0] === 'result') results += fn[i].length - 1
  list(fn, start, results)
  if (!ok) return null
  if (alive) shown(false)
  // (what the function ends with: the values it hands back, or a call that hands back several)
  const ends = alive ? fn.slice(fn.length - results) : []
  if (results > 1 && alive && info.get(last(fn)).root) ends.length = 0
  else if (ends.some(n => !info.get(n)?.v)) return null
  // (whether one region is in another: by the order of a walk over them)
  let n = 0
  for (let r = top, i = [0]; r;) {
    if (!r.n) r.n = ++n
    const k = r.kids[i[i.length - 1]++]
    if (k) { r = k; i.push(0) } else { r.end = n; r = r.up; i.pop() }
  }
  return { V, info, stmts, roots, seen, loops, met: joins, start, head: { seq: 0, region: top, head: body }, results: ends }
}
export const HEADS = new Set(['type', 'param', 'result']), BRANCHES = new Set(['br', 'br_if', 'br_table', 'return', 'unreachable', 'throw', 'return_call', 'return_call_indirect']), LEAVES = new Set(['return', 'unreachable', 'throw', 'return_call', 'return_call_indirect'])
const copy = (n) => isArr(n) ? carry(n, n.map(copy)) : n

// The value of a register operation.
const compute = (V, op, a, tail) => {
  const [x, y] = a
  switch (op) {
    case 'i32.add': return V.or('+', x, y) ?? V.linear(x, y, 1, true)
    case 'i32.sub': return V.linear(x, y, -1, true)
    case 'i32.xor': return V.or('^', x, y) ?? V.xor(x, y, true)
    case 'i32.or': return V.or('|', x, y) ?? V.union(x, y)
    case 'i32.and': return V.and(x, y)
    case 'i32.shl': case 'i32.shr_u': case 'i32.shr_s': if (y.op === 'c') return V.shift(op === 'i32.shl' ? '<<' : op === 'i32.shr_u' ? '>>>' : '>>', x, y.c); break
    case 'i32.rotl': case 'i32.rotr': if (y.op === 'c') return y.c & 31 ? V.window(x, x, op === 'i32.rotr' ? y.c & 31 : 32 - (y.c & 31)) : x; break
    case 'i32.mul': return V.mul(x, y)
    case 'i32.eqz': return x.bit ? V.not(x) : V.less(x, V.word(1))
    case 'select': { const v = V.choice(a[2], x, y); if (v) return v; break }
    case 'i32.wrap_i64': return x.op === 'i64.shr_u' && x.a[1].op === '64' && x.a[1].c === '32' ? V.pure('hi', [x.a[0]]) : V.pure('lo', [x])
    case 'i64.const': return V.pure('64', [], tail, { c: tail.trim() })
  }
  const f = FLIP[op]
  if (f) { const b = f[0] ? V.less(y, x) : V.less(x, y); return f[1] ? V.not(b) : b }
  if (NEGATED[op] && NEGATED[op] < op) return V.not(V.pure(NEGATED[op], a, tail, { bit: true }))
  return V.pure(op, a, tail, { bit: TESTS.has(op) })
}
