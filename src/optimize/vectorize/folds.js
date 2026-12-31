// The folds of a loop: a local each pass takes one operator further and nothing else reads.
//
//   s += x      s -= x      p *= x      b ^= x      m = Math.max(m, x)      if (x > m) m = x      if (c) n++
//
// Such an operator may take its terms in any order, so each lane of a strip folds the passes it runs into an
// accumulator of its own, and those fold into the local past the strips. A sum of words wraps the same in any
// order; a Number's sum rounds by its order, which only `relaxedFloat` gives up (README, "Float sums in lanes").
//
// `foldsOf` reads the folds off the flat pass (flat.js): what a statement makes of the local's running value,
// as the terms it takes in there. superword.js strips them.
import { nodeEqual, nodeKey, walkAst } from '../../ast.js'
import { memop } from '../address.js'
import { isLocalGet, laneAccess } from './addr-model.js'
import { matchCanonSelect } from './idioms.js'
import { STORE_OPS, LOAD_OPS } from './lane-tables.js'
import { isArr, looped } from './node-utils.js'
import { COMPARE, FLIP, bare, choiceOf, hulled } from './values.js'
import { ATOM, atomNanHex } from '../../../layout.js'

const HOLE_NAN = atomNanHex(ATOM.UNDEF)

// The operator a statement's own is a fold by, by its suffix: a difference is a sum of what it takes away.
const FOLD = { add: 'add', sub: 'add', mul: 'mul', and: 'and', or: 'or', xor: 'xor', min: 'min', max: 'max' }
/** What leaves a value as it is under a fold: `[type][op]`, a constant. */
export const NEUTRAL = {
  i32: { add: 0, mul: 1, and: -1, or: 0, xor: 0, min: 0x7fffffff, max: -0x80000000 },
  i64: { add: 0, mul: 1, and: -1, or: 0, xor: 0 },
  f64: { add: 0, mul: 1, min: Infinity, max: -Infinity },
}
NEUTRAL.f32 = NEUTRAL.f64
const literal = (type, k) => [type + '.const', k === Infinity ? 'inf' : k === -Infinity ? '-inf' : k]
export const neutral = (type, op) => literal(type, NEUTRAL[type][op])

// The value of an element a test has found greater or less than another: no hole and no NaN, so the choice that
// answers for either (`select(nan, x, x != x)`) is the element.
const number = (n) => {
  if (!isArr(n) || n[0] !== 'select' || n.length !== 4 || !isArr(n[1]) || n[1][0] !== 'f64.const' || String(n[1][1]).toLowerCase() !== 'nan') return n
  const [, , x, t] = n
  const of = isArr(t) && t[0] === 'i64.eq' && isArr(t[1]) && t[1][0] === 'i64.reinterpret_f64' && isArr(t[2]) && t[2][1] === HOLE_NAN ? t[1][1]
    : isArr(t) && t[0] === 'f64.ne' && nodeEqual(t[1], t[2]) ? t[1] : null
  return of && nodeEqual(x, of) ? number(x) : n
}

/**
 * The flat pass `list` with each element it folds into in place (`v[i] += a[j]`, over `j`) held in a local: one no
 * pass moves (`moves`, the locals the loop writes), read by every pass before the pass stores it. `{ list, loads,
 * stores, names, at }`: the locals set from memory ahead of the strips and stored past them, or null for none. The strips
 * then touch it at neither end of a pass, so none of the loop's other accesses may be of it, over all it runs: what
 * alias.js gateStrips asks of a store that stays in one place (`at`, the accesses of the loop held so). A store some passes alone make (`if (a[j] > v[i]) v[i] =
 * a[j]`) is made past the strips whatever they found, of an element every pass reads; not where the memory is `shared`.
 * `from`: the accesses each of the list's stands for.
 */
export function cellsOf(list, moves, types, fresh, from, shared) {
  // the locals a pass sets once, first thing it does, to what no pass moves
  const still = new Map(), sets = new Map()
  for (const s of list) walkAst(s, { enter: n => { if (n[0] === 'local.set') sets.set(n[1], (sets.get(n[1]) ?? 0) + 1) } })
  const stays = (n) => !isArr(n) || !LOAD_OPS[n[0]] && n[0] !== 'call' && (n[0] === 'local.get' ? still.has(n[1]) || !moves(n[1]) && !sets.has(n[1]) : n.every(stays))
  for (const s of list) if (s[0] === 'local.set' && sets.get(s[1]) === 1 && laneAccess(list, s[1], null) === 'write' && stays(s[2])) still.set(s[1], s[2])
  const open = (n) => !isArr(n) ? n : n[0] === 'local.get' && still.has(n[1]) ? open(still.get(n[1])) : n.map(open)
  const loads = [], stores = [], names = new Set(), at = new Set()
  const places = new Map()
  for (const s of list) walkAst(s, { enter: n => {
    const T = /^(i32|i64|f32|f64)\.store$/.exec(n[0])?.[1], m = T && memop(n)
    if (!m || !stays(m.addr)) return
    const addr = open(m.addr), key = nodeKey([m.off, addr])
    if (!places.has(key)) places.set(key, { T, off: m.off, addr })
  } })
  for (const { T, off, addr } of places.values()) {
    const name = `$__cell${fresh.next++}`
    let whole = true
    const own = []
    const held = (n) => {
      if (!isArr(n)) return n
      const out = n.map(held), m = (LOAD_OPS[n[0]] || STORE_OPS[n[0]]) && memop(n)
      if (m && m.off === off && stays(m.addr) && nodeEqual(open(m.addr), addr)) {
        if (n[0] !== `${T}.${m.store ? 'store' : 'load'}`) whole = false
        own.push(...from.get(n) ?? [n])
        return m.store ? ['local.set', name, out[m.ai + 1]] : ['local.get', name]
      }
      if (out.every((c, i) => c === n[i])) return n
      if (from.has(n)) from.set(out, from.get(n))
      return n[0] === 'loop' ? looped(n, out) : hulled(n, out)
    }
    const next = list.map(held)
    if (!whole || !next.some(s => surely(s, name, shared)) || laneAccess(next, name, null) !== 'read') continue
    list = next
    types.set(name, T)
    names.add(name)
    for (const n of own) at.add(n)
    const place = off ? [`offset=${off}`, addr] : [addr]
    loads.push(['local.set', name, [`${T}.load`, ...place]])
    stores.push([`${T}.store`, ...place, ['local.get', name]])
  }
  return names.size ? { list, loads, stores, names, at } : null
}
// Whether every pass that runs the statement `n` reads the local `name` or writes it (`stores`: writes it), in no arm.
const surely = (n, name, stores) => isArr(n) && ((n[0] === 'local.set' || !stores && n[0] === 'local.get') && n[1] === name ||
  n[0] !== 'then' && n[0] !== 'else' && n[0] !== 'loop' && n.some(c => surely(c, name, stores)))

/**
 * The folds of the flat pass `list` over the locals `carried` from pass to pass: `{ folds, terms, held }`.
 * `folds`, a local → `{ name, type, op, by, canon, late }`: its operator, `by` how an extreme is chosen ('call' as
 * Math.max chooses, 'test' as a comparison does, which passes a NaN by), `canon` the NaN a result that is one
 * is written as. `terms`, a statement → the terms it takes in, `{ fold, x, minus }`. `held`: every local that
 * holds a running value in the pass, the folds' own among them. A local of `carried` that is no fold is in none.
 */
export function foldsOf(list, carried, types, outside) {
  const folds = new Map(), terms = new Map(), held = new Set()
  for (const name of carried) {
    const f = foldOf(list, name, types, outside)
    if (!f) continue
    if ([...f.held].some(x => held.has(x))) continue
    folds.set(name, f.fold)
    for (const x of f.held) held.add(x)
    for (const [s, ts] of f.terms) terms.set(s, [...terms.get(s) ?? [], ...ts])
  }
  return { folds, terms, held }
}

function foldOf(list, name, types, outside) {
  const type = types.get(name), fold = { name, type, op: null, by: null, canon: null, late: false }, terms = new Map(), held = new Set([name])
  if (!NEUTRAL[type]) return null
  const stores = list.some(function writes(n) { return isArr(n) && (!!STORE_OPS[n[0]] || n.some(writes)) })
  // (a local set once in the pass, to what no store of it may change, is that value where it is compared)
  const sets = new Map()
  for (const s of list) walkAst(s, { enter: n => { if (n[0] === 'local.set') sets.set(n[1], sets.has(n[1]) ? null : n[2]) } })
  const loads = (n) => isArr(n) && (!!LOAD_OPS[n[0]] || n.some(loads))
  const open = (n, depth = 0) => {
    if (!isArr(n)) return n
    if (n[0] === 'local.get' && depth < 8) { const v = sets.get(n[1]); return v && !(stores && loads(v)) ? open(v, depth + 1) : n }
    return n.map(c => open(c, depth))
  }
  const same = (a, b) => nodeEqual(a, b) || nodeEqual(open(a), open(b))

  // `now`: the locals that hold the running value as it stands; any other of `held` is what it was
  let now = new Set([name])
  const running = (n) => isArr(n) && (n[0] === 'local.get' ? held.has(n[1]) : n.some(running))
  const is = (n) => isLocalGet(n) && now.has(n[1])
  const by = (op, how) => {
    if (fold.op != null && (fold.op !== op || fold.by !== how)) return false
    fold.op = op; fold.by = how
    return true
  }
  // The terms the value `e` adds to the running value it is made of, or null
  const taken = (e) => {
    if (is(e)) return []
    if (!isArr(e)) return null
    const canon = type[0] === 'f' && e[0] === 'select' ? matchCanonSelect(e, type) : null
    // (another constant in a NaN's place, `s = s !== s ? 0 : s`, is a value the passes after it add to)
    if (canon && String(canon.C[1]).toLowerCase().includes('nan') && running(canon.val)) {
      if (fold.canon && !nodeEqual(fold.canon, canon.C)) return null
      fold.canon = canon.C
      return taken(canon.val)
    }
    const p = choiceOf(e)
    if (p) {
      const c = bare(p[2])
      if (running(c)) { const x = extreme(p[0], p[1], c); return x && [x] }
      // (under a condition a term stands beside what leaves the value as it is)
      const a = taken(p[0]), b = a && taken(p[1])
      if (!b || fold.op == null) return a && b ? [] : null
      const side = (ts, yes) => ts.map(t => ({ ...t, x: ['if', ['result', type], c, ['then', yes ? t.x : neutral(type, fold.op)], ['else', yes ? neutral(type, fold.op) : t.x]] }))
      return [...side(a, true), ...side(b, false)]
    }
    if (e.length !== 3 || !e[0].startsWith(type + '.')) return null
    const f = e[0].slice(4), op = FOLD[f]
    if (!op || NEUTRAL[type][op] === undefined) return null
    const left = running(e[1])
    if (left === running(e[2]) || (f === 'sub' && !left)) return null
    const rest = taken(left ? e[1] : e[2])
    return rest && by(op, op === 'min' || op === 'max' ? 'call' : null) ? [...rest, { x: left ? e[2] : e[1], minus: f === 'sub' }] : null
  }
  // The signed word a Number of a word's was converted from, or null
  const word = (n) => n[0] === 'f64.convert_i32_s' || (n[0] === 'f64.convert_i32_u' && /^i32\.load(8|16)_u$/.test(open(bare(n[1]))[0])) ? n[1] : null
  // `c ? x : m`, `c` a comparison of `x` and the running value `m` that holds where `x` is past it: a NaN is past nothing
  const extreme = (x, m, c) => {
    const k = isArr(c) ? COMPARE.exec(c[0]) : null
    if (!k || k[3] === '_u' || !/^[lg]/.test(k[2])) return null
    let [a, rel, b] = [c[1], k[2], c[2]]
    // (two words compared as the Numbers they are)
    if (type === 'i32' && k[1] === 'f64') { a = word(a); b = word(b); if (!a || !b) return null }
    else if (k[1] !== type) return null
    if (is(a)) [a, rel, b] = [b, FLIP[rel], a]
    if (!is(b) || running(a)) return null
    // (two words one of which is chosen: whichever is left is the other)
    if (type[0] === 'i' && is(x) && !running(m)) { [x, m] = [m, x]; rel = { lt: 'ge', le: 'gt', gt: 'le', ge: 'lt' }[rel] }
    if (!is(m) || running(x) || !same(a, number(x))) return null
    if (rel[1] === 'e') fold.late = true
    return by(rel[0] === 'g' ? 'max' : 'min', 'test') ? { x: a, minus: false } : null
  }
  const note = (s, ts) => { if (ts.length) terms.set(s, [...terms.get(s) ?? [], ...ts.map(t => ({ fold, x: t.x, minus: t.minus }))]) }
  const run = (list) => {
    for (const s of list) {
      if (!isArr(s)) continue
      if (s[0] === 'local.set') {
        if (!running(s[2])) { if (now.delete(s[1]) && s[1] === name && !now.size) return false; continue }
        const ts = taken(s[2])
        if (!ts) return false
        note(s, ts)
        if (ts.length) now = new Set()
        now.add(s[1]); held.add(s[1])
      } else if (s[0] === 'if') {
        const c = bare(s[1])
        if (running(c)) {
          // `if (x > m) m = x`, or `m = x > m ? x : m`, an arm that sets one local whichever is taken; `x` staged in the arm or not
          const arms = s.slice(2).map(a => a.slice(1)).filter(a => a.length), lasts = arms.map(a => a[a.length - 1]), [last] = lasts
          if (s[2]?.length < 2 || lasts.some(l => !isArr(l) || l[0] !== 'local.set' || l[1] !== last[1])) return false
          if (arms.length < 2 && !(now.has(last[1]) && now.size === 1)) return false
          for (const a of arms) for (const t of a.slice(0, -1)) if (t[0] !== 'local.set' || running(t[2]) || held.has(t[1]) || outside?.has(t[1])) return false
          const x = extreme(last[2], lasts[1]?.[2] ?? ['local.get', last[1]], c)
          if (!x) return false
          note(s, [x])
          now = new Set([last[1]]); held.add(last[1])
          continue
        }
        const from = now, ends = []
        for (const a of s.slice(2)) { now = new Set(from); if (!run(a.slice(1))) return false; ends.push(now) }
        if (ends.length < 2) ends.push(from)
        now = new Set([...ends[0]].filter(x => ends[1].has(x)))
        if (!now.size) return false
      } else if (running(s)) return false
    }
    return true
  }
  if (!run(list) || !now.has(name) || fold.op == null) return null
  if (type[0] === 'f' && (fold.op === 'and' || fold.op === 'or' || fold.op === 'xor')) return null
  for (const x of held) if (x !== name && outside?.has(x)) return null
  return { fold, terms, held }
}
