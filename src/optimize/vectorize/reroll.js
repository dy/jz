// A pass that does one thing to several elements side by side (`d[o] = f(s[o]); d[o + 1] = f(s[o + 1]); …`, a pixel's
// channels, a point's coordinates) is that many passes of one: written once, its strips read whole vectors in place and
// sort no lanes apart.
//
//   Larsen and Amarasinghe, "Exploiting superword level parallelism with multimedia instruction sets", PLDI 2000: the
//   statements side by side, found from their stores back.
import { walkAst } from '../../ast.js'
import { byCounter, difference, index } from '../address.js'
import { setsIn } from './nest.js'
import { isArr } from './node-utils.js'
import { BYTES, hulled } from './values.js'

const holds = (s) => isArr(s) && (s[0] === 'if' || s[0] === 'loop')
/** The lists a statement holds. */
const listsOf = (s) => s[0] === 'loop' ? [s] : s.slice(2).filter(isArr)
const within = (n, x) => n === x || isArr(n) && n.some(c => within(c, x))
const COMMON = -1

/**
 * The flat pass `list` as `m` passes of its first copy, `{ m, list, of, common }`, `lane` the local that counts them, or
 * null: `of`, an access there → its place in the pass; `common`, the locals the copies share. A copy is what the stores
 * of one slot are computed by, each its fellows' statement for statement: the same operators over elements one further
 * on, over indices one past the last copy's, over locals of its own, and over what every pass of a strip reads alike.
 * Any other local says only where they read. `alone`: strips of one pass, whose copies read alike what the pass
 * does. `at`: the places and the locals of the pass (superword.js placesOf), whose counter is `iv`.
 */
export function rerolled(list, { places, alike, sets, defs }, types, iv, lane, alone) {
  const moving = [...places.values()].filter(p => p.kind !== 'still'), stores = moving.filter(p => p.store), size = (p) => BYTES[p.lane]
  // Two places' distance in bytes, or null where they are not of one address
  const past = (p, q) => {
    if (p.key != null) return p.key === q.key ? q.k - p.k : null
    if (q.key != null) return null
    const d = difference(index(q.site), index(p.site))
    return d.terms.size ? null : d.k + q.off - p.off
  }
  const rows = []
  for (const p of stores) { const row = rows.find(r => r[0].op === p.op && past(r[0], p) != null); if (row) row.push(p); else rows.push([p]) }
  const m = rows.length ? rows[0].length : 0
  if (m !== 2 && m !== 4 && m !== 8 || rows.some(row => row.length !== m) || !alone && !moving.every(p => p.kind === 'stride' && p.c === m * size(p))) return null

  // The copy each statement, local and place is of; and the first copy's statements and locals in each other
  const owner = new Map(), copy = new Map(), slot = new Map(), counted = new Set(), common = new Set(), twins = Array.from({ length: m }, () => new Map()), named = Array.from({ length: m }, () => new Map()), work = []
  const claim = (of, x, j) => { if (of.has(x)) return of.get(x) === j; of.set(x, j); return true }
  const paired = (a, b, j) => {
    const had = named[j].get(a)
    if (had != null) return had === b
    if (copy.has(b) || types.get(a) !== types.get(b) || !claim(copy, a, 0) || !claim(copy, b, j)) return false
    named[j].set(a, b)
    work.push([a, b, j])
    return true
  }
  const look = (n) => n[0] === 'local.get' && defs.has(n[1]) ? { e: defs.get(n[1]), look } : undefined
  // (an index that stands at the copy's own slot, `4 * i + j`: a count of the copies)
  const steps = (a, b, j) => {
    if (!(a[0].startsWith('i32.') || a[0] === 'local.get' && types.get(a[1]) === 'i32')) return false
    if (alone) { const d = difference(index(b, look), index(a, look)); if (d.terms.size || d.k !== j) return false }
    else { const x = byCounter(a, iv, sets, defs), y = x?.c === m && byCounter(b, iv, sets, defs); if (!y || y.c !== m || y.key !== x.key || y.k - x.k !== j) return false }
    counted.add(a)
    return true
  }
  const same = (a, b, j) => {
    if (!isArr(a) || !isArr(b)) return a === b
    const p = places.get(a), q = places.get(b)
    if (p || q) {
      const d = p && q && p.op === q.op && p.kind === q.kind ? past(p, q) : null
      if (d === 0 && (alone || p.kind === 'still')) return claim(slot, p, COMMON) && claim(slot, q, COMMON)
      return d === j * size(p ?? q) && (alone || p.kind !== 'still') && claim(slot, p, 0) && claim(slot, q, j)
    }
    if (steps(a, b, j)) return true
    if (a[0] !== b[0] || a.length !== b.length) return false
    if (a[0] !== 'local.get') return a.every((c, i) => !i || same(c, b[i], j))
    if (a[1] !== b[1]) return sets.has(a[1]) && sets.has(b[1]) && paired(a[1], b[1], j)
    common.add(a[1])
    return alone || alike(a)
  }
  const twin = (s, t, j) => {
    const had = twins[j].get(s)
    if (had) return had === t
    if (!isArr(s) || !isArr(t) || s === t || s[0] !== t[0] || s[0] === 'loop' || owner.has(t) || !claim(owner, s, 0)) return false
    owner.set(t, j)
    twins[j].set(s, t)
    if (s[0] === 'local.set') return paired(s[1], t[1], j) && same(s[2], t[2], j)
    if (s[0] !== 'if') return same(s, t, j) && (!places.has(s) || same(s[s.length - 1], t[t.length - 1], j))
    return s.length === t.length && same(s[1], t[1], j) && s.slice(2).every((arm, k) => arm.length === t[2 + k].length && arm.every((x, i) => !i || twin(x, t[2 + k][i], j)))
  }
  // Two stores, or all that sets two locals, side by side in the lists both stand in
  const beside = (list, a, b, j) => {
    const s = list.find(s => within(s, a)), t = list.find(s => within(s, b))
    if (s !== t) return twin(s, t, j)
    const own = holds(s) && listsOf(s).find(own => within(own, a))
    return !!own && within(own, b) && beside(own, a, b, j)
  }
  const follow = (list, a, b, j) => {
    const set = (name) => list.filter(s => isArr(s) && setsIn(s).has(name)), of = set(a), to = set(b)
    return of.length === to.length && of.every((s, i) => s === to[i] ? holds(s) && listsOf(s).every(own => follow(own, a, b, j)) : twin(s, to[i], j))
  }
  for (const row of rows) {
    row.sort((p, q) => past(q, p))
    for (let j = 1; j < m; j++) if (!beside(list, row[0].node, row[j].node, j)) return null
  }
  while (work.length) { const [a, b, j] = work.pop(); if (!follow(list, a, b, j)) return null }
  if (!alone && !moving.every(p => slot.has(p))) return null

  // Each copy's statements stand in one order about the loops and the tests the copies share, which pass alike, and
  // no statement between two of them sets what both read
  const orderly = (list) => {
    const row = (j) => list.filter(s => isArr(s) && (owner.has(s) ? owner.get(s) === j : holds(s))), one = row(0)
    for (let j = 1; j < m; j++) {
      const other = row(j)
      if (other.length !== one.length) return false
      for (let i = 0; i < one.length; i++) {
        if ((twins[j].get(one[i]) ?? one[i]) !== other[i]) return false
        const from = list.indexOf(one[i]), to = list.indexOf(other[i])
        for (let k = Math.min(from, to) + 1; k < Math.max(from, to); k++) if (isArr(list[k]) && !owner.has(list[k])) for (const name of setsIn(list[k])) if (common.has(name)) return false
      }
    }
    return list.every(s => !isArr(s) || owner.has(s) || (holds(s) ? (s[0] === 'loop' || alone || alike(s[1])) && listsOf(s).every(orderly) : s[0] !== 'exit' || alone || alike(s[1])))
  }
  if (!orderly(list)) return null
  // One copy's store in another's place is an order the passes of one do not keep; in what they share, one they keep
  // where that is read ahead of every copy
  const place = (n) => list.findIndex(s => within(s, n)), ahead = (p, q) => { const at = place(p.node); return at < place(q.node) && at < place(rows.find(r => r.includes(q))[0].node) }
  for (const p of places.values()) for (const q of stores) if (p !== q && (slot.get(p) ?? COMMON) !== slot.get(q)) {
    const d = difference(index(p.at), index(q.at)), k = d.k + p.off - q.off
    if (!d.terms.size && k > -size(p) && k < size(q) && !((slot.get(p) ?? COMMON) === COMMON && ahead(p, q))) return null
  }

  const count = ['local.get', lane], on = (at, k) => ['i32.add', at, k === 1 ? count : ['i32.mul', count, ['i32.const', k]]], of = new Map()
  const first = (n) => {
    if (!isArr(n)) return n
    if (counted.has(n)) return on(n, 1)
    const p = places.get(n), to = n.map((c, i) => p && slot.get(p) === 0 && i && isArr(c) && typeof n[i - 1] === 'string' ? on(c, size(p)) : first(c))
    if (p) of.set(to, p)
    return p || to.some((c, i) => c !== n[i]) ? hulled(n, to) : n
  }
  const once = (list) => list.flatMap(s => !isArr(s) ? [s] : owner.has(s) ? owner.get(s) ? [] : [first(s)] : s[0] === 'loop' ? [once(s)] : s[0] === 'if' ? [[s[0], s[1], ...s.slice(2).map(once)]] : [s])
  const out = once(list)
  // (what the copies share reads none of theirs but by the first's name)
  let own = true
  for (const s of out) walkAst(s, { enter: n => { if (n[0] === 'local.get' && copy.get(n[1]) > 0) own = false } })
  for (const name of common) if (copy.has(name)) own = false
  return own ? { m, list: out, of, copy } : null
}
