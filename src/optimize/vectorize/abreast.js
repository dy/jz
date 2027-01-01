// Statements abreast: a straight line that does one thing to several elements side by side (`out[0] = a[0] + b[0];
// out[1] = a[1] + b[1]; …`: a matrix's row, a pixel's channels, a record's fields) is a loop of that many passes
// written out. Read back as that loop's one pass it takes the lanes any loop takes (superword.js), at the same price.
//
//   Larsen and Amarasinghe, "Exploiting superword level parallelism with multimedia instruction sets", PLDI 2000.
//
// A row is stores of one width at places side by side. What each copy stores is read back through the locals the line
// sets, `m` values at a time: the same operator over like operands, elements side by side, one value all share, or, where
// the copies part, a value of each copy's own (`rows`). The strip stands where the last of the rows' stores stood: what it
// reads and stores moves there past no access that may touch the same bytes, and a statement whose value nothing but the
// copies read goes; so does one whose value only what stands past the strip reads, which takes it out of its lane.
import { cloneNode, nodeEqual, walkAst } from '../../ast.js'
import { difference, index, marksMeet, termsKey } from '../address.js'
import { NONE, liveSeq, within } from '../liveness.js'
import { collectWrites } from './addr-model.js'
import { isWorthLine } from './cost-model.js'
import { flatten } from './flat.js'
import { LOAD_OPS, STORE_OPS } from './lane-tables.js'
import { isArr } from './node-utils.js'
import { lineOf } from './superword.js'
import { BYTES, choiceOf, hulled, localsOf } from './values.js'

// (the condition of an `if`, a version of a local of its own)
const TEST = '$if', LISTS = new Set(['block', 'loop', 'then', 'else'])
// (what `u op e` leaves of `u` whatever it is, -0 and the infinities too; what computes on a value, its own NaN with it)
const SAME = { add: -0, sub: 0, mul: 1, div: 1 }, COMPUTES = /^f(?:32|64)\.(?:add|sub|mul|div|min|max|sqrt|ceil|floor|trunc|nearest|eq|ne|lt|gt|le|ge)$/
const SWAPS = /^(?:i32|i64|f32|f64)\.(?:add|mul|and|or|xor|min|max|eq|ne)$/
const get = (name) => ['local.get', name], i32 = (k) => ['i32.const', k]
const base = (version) => { const at = version.lastIndexOf('@'); return at < 0 ? version : version.slice(0, at) }
const { registers } = localsOf([], { incVar: null })
// (a line is asked by pairs of its accesses: one longer than any a program writes by hand is taken in parts)
const LONGEST = 512
const MAKES = new Set(['$__alloc', '$__alloc_hdr', '$__alloc_hdr_n'])
// (the statements flat.js `flatten` may take into a line; those it surely does: nothing in one calls, leaves or sets
// what is not a local)
const STATEMENTS = new Set(['local.set', 'drop', 'nop', 'if', 'block', 'loop']), FLAT = /^(?:(?:i32|i64|f32|f64|local)\.|(?:drop|nop|if|then|else|result|select|global\.get|memory\.size)$)/
const isStatement = (n) => isArr(n) && (STATEMENTS.has(n[0]) || !!STORE_OPS[n[0]])
const isFlat = (n) => FLAT.test(n[0]) && n.every((c, i) => !i || !isArr(c) || isFlat(c))
const goesOn = (n) => isArr(n) ? isStatement(n) && isFlat(n) : n === 'drop' || n === 'nop'
const offset = (n) => { let k = 0, i = 1; for (; !isArr(n[i]); i++) if (n[i].startsWith('offset=')) k = Number(n[i].slice(7)); return [k, i] }

/**
 * Pack the lines of the statement lists of `fn` from `start`. `types`: its locals, those made here added, `decls` theirs;
 * `live(past)`: the locals read past each statement `past` names, set in it; `pointer(name)`: whether a local holds an allocation's start; `views`: whether two arrays may be parts of one; `skip`: the nodes a loop's lift took.
 */
export function packLines(fn, start, { types, fresh, decls, consts, singles, live, pointer, views, skip }) {
  const isLine = (list) => { let stores = 0; for (const s of list) if (isArr(s) && STORE_OPS[s[0]]) stores++; return stores > 1 }
  // What is read past a statement: asked at once for every one a line may end at, those gathered once (a walk of the
  // function for each asked alone), and read again once a line packed may have changed it. One table serves the
  // function: a program's start is a list of thousands of statements with a line in every few.
  let past = null, stale = true
  const livePast = (s) => {
    if (!past) {
      past = new Map()
      const gather = (n) => { for (const c of n) if (isArr(c) && !skip.has(c)) gather(c); if ((n === fn || LISTS.has(n[0])) && isLine(n)) n.forEach((c, i) => { if (isStatement(c) && !(i + 1 < n.length && goesOn(n[i + 1]))) past.set(c, null) }) }
      gather(fn)
    }
    if (stale) { past.set(s, null); live(past); stale = false } else if (!past.has(s)) past.set(s, live(new Map([[s, null]])).get(s))
    return past.get(s)
  }
  // The statements `was` made `now` in their place: what is read past any other statement stays where the two read the
  // same of what stood ahead of them, and the first sets for good what the second does, but for what nothing reads past it
  const replaced = (was, now) => {
    const end = stale ? null : past.get(was.at(-1)), sets = new Set()
    for (const s of was) { collectWrites(s, sets); walkAst(s, { enter: n => { past.delete(n) } }) }
    stale = true
    if (!now.length) return
    past.set(now.at(-1), end)
    if (!end) return
    for (const s of now) collectWrites(s, sets)
    const before = (line, out) => liveSeq(['line', ...line], out, new Map(), new Map())
    const reads = before(was, NONE), readsNow = before(now, NONE), leaves = before(was, sets), leavesNow = before(now, sets)
    stale = !within(reads, readsNow) || !within(readsNow, reads) || !within(leaves, leavesNow) || [...leavesNow].some(x => !leaves.has(x) && end.has(x))
  }
  // The types of the function's locals and of those a line is read by: each is named once, whether its line packs or not
  let scratch = null
  const walk = (list, from, chain) => {
    for (let i = from; i < list.length; i++) if (isArr(list[i]) && !skip.has(list[i])) walk(list[i], 1, [...chain, [list, i]])
    if (!(list === fn || LISTS.has(list[0]))) return
    if (!isLine(list)) return
    // (a line packed ends ahead of its strip and opens again past it)
    for (let i = from; i < list.length;) i = line(list, i, chain) ?? i + 1
  }
  /** The line of `list` from statement `from`: packed, its own place again, else the statement past it; null where none opens there. */
  const line = (list, from, chain) => {
    const own = scratch ??= new Map(types), marks = new Map(), flat = []
    let to = from
    for (; to < list.length && flat.length < LONGEST; to++) {
      const s = list[to], some = isArr(s) && !skip.has(s) ? flatten([s], own, fresh, null, marks) : null
      if (!some || some.some(s => s[0] === 'loop')) break
      for (const f of some) flat.push({ s: f, at: to })
    }
    if (to === from) return null
    const loop = chain.findLast(([n]) => n[0] === 'loop')?.[0], again = list[0] === 'loop' ? list : loop ?? null
    // Whether the start `p` is a block's the list makes past the last set of the start `q`: the allocator hands out none a value points into
    const younger = (p, q) => {
      for (let k = to - 1; k > 0 && p[0] === 'local.get'; k--) {
        const s = list[k], sets = new Set(), name = base(p[1])
        if (!isArr(s)) continue
        if (s[0] === 'local.set' && s[1] === name) return isArr(s[2]) && s[2][0] === 'call' && MAKES.has(s[2][1])
        collectWrites(s, sets)
        let calls = false
        if (q[0] === 'global.get') walkAst(s, { enter: n => { if (n[0].startsWith?.('call') || n[0] === 'global.set') calls = true } })
        if (calls || sets.has(name) || q[0] === 'local.get' && sets.has(base(q[1]))) return false
      }
      return false
    }
    const packed = packs(flat, own, marks, () => livePast(list[to - 1]), again, younger)
    if (!packed) return to
    const out = [], { gone, keeps, strip, last } = packed
    for (let at = from, i = 0; at < to; at++) {
      const first = i
      while (i < flat.length && flat[i].at === at) i++
      const touched = (k) => gone.has(k) || keeps.has(k) || k === last
      let whole = true
      for (let k = first; k < i; k++) if (touched(k)) whole = false
      if (whole) { out.push(list[at]); continue }
      for (let k = first; k < i; k++) { if (!gone.has(k)) out.push(flat[k].s); out.push(...keeps.get(k) ?? []); if (k === last) out.push(...strip) }
    }
    out.unshift(...keeps.get(-1) ?? [])
    replaced(list.splice(from, to - from, ...out), out)
    const named = new Set()
    for (const s of out) collectWrites(s, named)
    for (const d of packed.decls) own.set(d[1], d[2])
    for (const name of named) if (!types.has(name)) { types.set(name, own.get(name)); decls.push(['local', name, own.get(name)]) }
    return from
  }

  /** What packs of the flat statements `flat`, `{ gone, keeps, strip, last, decls }`, or null. `loop`: the loop about them, or null. */
  const packs = (flat, types, marks, past, loop, younger) => {
    // ---- The line in versions: each set of a local a name of its own ----
    const defs = new Map(), sets = new Map(), of = new Map(), recs = [], accesses = []
    const now = (name) => of.get(name) ?? name
    const typed = (version) => types.get(version) ?? types.get(base(version))
    const versioned = (n, own = of) => {
      if (!isArr(n)) return n
      if (n[0] === 'local.get') { const v = own.get(n[1]); return v ? get(v) : n }
      const to = hulled(n, n.map(c => versioned(c, own)))
      if (marks.has(n)) to.mem = marks.get(n)[0].mem
      return to
    }
    const look = (n) => n[0] === 'local.get' && defs.has(n[1]) ? { e: defs.get(n[1]).e, look, token: 'l:' + n[1] } : undefined
    const spot = (n, i, store) => { const [k, at] = offset(n), lane = (store ? STORE_OPS : LOAD_OPS)[n[0]], f = index(n[at], look); return { n, i, store, bytes: BYTES[lane], f, k: f.k + k, key: termsKey(f), mem: n.mem, whole: true } }
    const read = (e, i) => walkAst(e, { enter: n => { if (LOAD_OPS[n[0]]) accesses.push(spot(n, i, false)) } })
    const set = (name, i, e) => { const v = `${name}@${defs.size}`; defs.set(v, { e, i }); return v }
    flat.forEach(({ s }, i) => {
      const rec = { i, s, reads: [], store: null, plain: true }
      recs.push(rec)
      if (s[0] === 'local.set') {
        const e = versioned(s[2])
        read(e, i)
        rec.reads.push(e)
        of.set(s[1], set(s[1], i, e))
      } else if (STORE_OPS[s[0]]) {
        const e = versioned(s)
        for (const c of e) if (isArr(c)) read(c, i)
        e.mem = marks.get(s)?.[0].mem
        accesses.push(rec.store = spot(e, i, true))
        rec.reads.push(e)
      } else {
        // (an `if` whose arms set registers alone sets each to a choice; any other is left where it stands)
        const c = versioned(s[1]), arms = s.slice(2), plain = arms.every(a => a.slice(1).every(x => x[0] === 'local.set' && registers(x[2])))
        read(c, i)
        rec.reads.push(c)
        rec.plain = plain
        if (plain) {
          const test = set(TEST, i, c), ends = arms.map(a => { const own = new Map(of); for (const x of a.slice(1)) own.set(x[1], set(x[1], i, versioned(x[2], own))); return own }), names = new Set(arms.flatMap(a => a.slice(1).map(x => x[1])))
          types.set(TEST, 'i32')
          const chosen = [...names].map(name => {
            const [a, b] = [0, 1].map(k => ends[k]?.get(name) ?? now(name))
            rec.reads.push(get(a), get(b), ...[a, b].filter(v => defs.get(v)?.i === i).map(v => defs.get(v).e))
            return [name, set(name, i, ['if', ['result', types.get(name)], get(test), ['then', get(a)], ['else', get(b)]])]
          })
          for (const [name, v] of chosen) of.set(name, v)
        } else {
          const names = new Set()
          collectWrites(s, names)
          walkAst(s, { enter: n => { if (LOAD_OPS[n[0]] || STORE_OPS[n[0]]) accesses.push({ n, i, store: !!STORE_OPS[n[0]], bytes: 0, f: null, k: 0, key: null, mem: marks.get(n)?.[0].mem, whole: false }) } })
          for (const a of arms) rec.reads.push(versioned(a))
          // (what a local held before may be what it holds past them: a path through the arms may write none)
          for (const name of names) { rec.reads.push(get(now(name))); const v = `${name}@${defs.size}`; defs.set(v, { e: null, i }); of.set(name, v) }
        }
      }
    })
    for (const [v, d] of defs) { const own = sets.get(base(v)); if (own) own.push([v, d.i]); else sets.set(base(v), [[v, d.i]]) }
    /** The version of `name` it holds past statement `i`. */
    const heldAt = (name, i) => { let v = name; for (const [own, at] of sets.get(name) ?? []) if (at <= i) v = own; return v }

    // ---- Which accesses may meet ----
    const starts = new Map()
    /** The sum of an access apart from the allocation's start it opens with, or null where it has no one start. */
    const started = (x) => {
      if (starts.has(x)) return starts.get(x)
      let start = null, many = false, node = null
      for (const [key, t] of x.f.terms) if (t.scale === 1 && (t.node[0] === 'global.get' || t.node[0] === 'local.get' && pointer(base(t.node[1])))) { if (start) many = true; start = key; node = t.node }
      const rest = start && !many ? { node, k: 0, terms: new Map([...x.f.terms].filter(([key]) => key !== start)) } : null
      starts.set(x, rest)
      return rest
    }
    const meet = (a, b) => {
      if (!marksMeet(a.mem, b.mem)) return false
      if (!a.whole || !b.whole) return true
      if (a.key === b.key) return a.k < b.k + b.bytes && b.k < a.k + a.bytes
      // Two starts are one array's or two disjoint ones': the bytes meet only where they do with the starts one
      const p = views ? null : started(a), q = p && started(b)
      if (!q) return true
      if (younger(p.node, q.node) || younger(q.node, p.node)) return false
      let g = 0
      for (const t of difference(p, q).terms.values()) { let x = Math.abs(t.scale), y = g; while (y) [x, y] = [y, x % y]; g = x }
      // (indices apart by multiples of g, a power of two as 2^32 is)
      g &= -g
      const c = a.k - b.k, r = g ? ((c % g) + g) % g : c
      return g ? r < b.bytes || r - g > -a.bytes : c < b.bytes && c > -a.bytes
    }

    // (the locals the next pass finds as this one leaves them: a sum of the others is another address then)
    const moved = new Set()
    if (loop) collectWrites(loop, moved)
    const same = new Map(), steady = (x) => { if (!same.has(x.key)) same.set(x.key, !!loop && [...x.f.terms.values()].every(t => { let on = true; walkAst(t.node, { enter: n => { if (n[0] === 'local.get' && moved.has(base(n[1])) || LOAD_OPS[n[0]]) on = false } }); return on })); return same.get(x.key) }

    // ---- Rows, and the copies back from them ----
    const runs = []
    {
      const near = new Map()
      for (const r of recs) if (r.store) { const key = r.store.n[0] + ' ' + r.store.key; near.has(key) ? near.get(key).push(r) : near.set(key, [r]) }
      for (const own of near.values()) {
        own.sort((a, b) => a.store.k - b.store.k)
        for (let i = 0, j; i < own.length; i = j) {
          for (j = i + 1; j < own.length && own[j].store.k === own[j - 1].store.k + own[j].store.bytes;) j++
          if (j - i > 1) runs.push(own.slice(i, j))
        }
      }
    }
    if (!runs.length) return null

    const attempt = (rows, m, taking = true) => {
      const lane = `$__lane${fresh.next++}`, own = types, made = new Set([lane]), out = [], memo = new Map(), from = new Map(), members = new Map()
      own.set(lane, 'i32')
      const name = (tag, type) => { const n = `$__${tag}${fresh.next++}`; own.set(n, type); made.add(n); return n }
      const typeOf = (n) => { const op = n[0]; return op === 'local.get' ? own.get(n[1]) ?? typed(n[1]) : op === 'select' ? typeOf(n[1]) : op === 'if' ? n[1][1] : op === 'rows' ? typeOf(n[1]) : op === 'call' ? n[1] === '$__to_int32' ? 'i32' : 'f64' : /\.(?:eqz?|ne|[lg][te](?:_[su])?)$/.test(op) ? 'i32' : op.slice(0, 3) }
      const step = (at, k) => ['i32.add', at, k === 1 ? get(lane) : ['i32.mul', get(lane), i32(k)]]
      const load = (n) => { const [k, at] = offset(n), f = index(n[at], look); return { key: termsKey(f), k: f.k + k } }
      const through = (n) => { while (isArr(n) && n[0] === 'local.get' && defs.get(n[1])?.e) n = defs.get(n[1]).e; return n }
      // (how like the operand `b` of copy `j` is to `a` of the first)
      const like = (a, b, j) => {
        if (nodeEqual(a, b)) return 3
        const x = through(a), y = through(b)
        if (!isArr(x) || !isArr(y) || x[0] !== y[0]) return 0
        if (!LOAD_OPS[x[0]]) return x[0] === 'local.get' || x[0].endsWith('.const') ? 1 : 2
        const p = load(x), q = load(y)
        return p.key === q.key && q.k - p.k === j * BYTES[LOAD_OPS[x[0]]] ? 4 : 1
      }
      // The access `to` made of the copies' own `ns`, each where it stood
      const stood = (to, ns, at) => { from.set(to, ns.map((n, j) => ({ n, i: at[j] }))); return to }
      const shared = (n, at) => { if (!isArr(n)) return n; if (n[0] === 'local.get' && base(n[1]) === TEST) return shared(defs.get(n[1]).e, at); const to = hulled(n, n.map(c => shared(c, at))); return LOAD_OPS[n[0]] ? stood(to, at.map(() => n), at) : to }
      // A value of each copy's own: a register's, a constant's, or computed ahead
      const apart = (ns, at) => ['rows', ...ns.map((n, j) => {
        if (n[0] === 'local.get' || n[0].endsWith('.const')) return n
        const t = name('own', typeOf(n))
        out.push({ s: ['local.set', t, shared(n, [at[j]])], at: Math.max(...at) })
        return get(t)
      })]
      // The copies' values `v`, what `ns` name in them, in a local of the strip's
      const row = (v, type, ns, at) => {
        const t = name('row', type)
        out.push({ s: ['local.set', t, v], at: Math.max(...at) })
        ns.forEach((n, j) => { if (n[0] === 'local.get' && COMPUTES.test(defs.get(n[1])?.e?.[0])) members.set(n[1], { t, j }) })
        return get(t)
      }
      // (one operation: an offset of a load's own aside)
      const kin = (ns) => ns.every(n => isArr(n) && n[0] === ns[0][0] && (n.length === ns[0].length || LOAD_OPS[n[0]]))
      // (`soft`: whatever reads the value computes on it: a NaN of another payload is the same to it)
      const one = (ns, at, soft = false) => {
        const a = ns[0]
        if (!isArr(a)) return ns.every(n => n === a) ? a : undefined
        if (ns.every(n => nodeEqual(n, a))) return shared(a, at)
        const type = typeOf(a)
        if (a[0] === 'local.get') {
          const own = ns.map(n => n[0] === 'local.get' ? defs.get(n[1]) : null)
          if (!own.every(d => d?.e) || new Set(ns.map(n => n[1])).size < ns.length || ns.some(n => typeOf(n) !== type)) return mixed(ns, at, soft)
          const key = ns.map(n => n[1]).join(' ') + (soft ? ' soft' : '')
          if (!memo.has(key)) {
            const size = out.length, v = one(own.map(d => d.e), own.map(d => d.i), soft)
            if (v[0] === 'rows') { out.length = size; memo.set(key, null) }
            else memo.set(key, row(v, type, ns, own.map(d => d.i))[1])
          }
          return memo.get(key) ? get(memo.get(key)) : ['rows', ...ns]
        }
        return kin(ns) ? alike(ns, at, soft) : mixed(ns, at, soft)
      }
      // (a local beside what another copy computes in place: the value it was set to)
      const mixed = (ns, at, soft) => {
        const to = ns.map(n => isArr(n) && n[0] === 'local.get' && defs.get(n[1])?.e ? defs.get(n[1]) : null), op = (to.find(Boolean)?.e ?? ns[0])[0], full = ns.map((n, j) => to[j]?.e ?? n)
        const own = at.map((i, j) => to[j]?.i ?? i), v = to.some(Boolean) && !to.every(Boolean) && op !== 'local.get' && kin(full) ? alike(full, own, soft) : soft && padded(ns, at) || apart(ns, at)
        return v[0] !== 'rows' && to.some(Boolean) ? row(v, typeOf(full[0]), ns, own) : v
      }
      // (an operator beside a value it takes in another copy as it is, `p.vy + g` beside `p.vx`: the same operator, by what
      // leaves its operand as it was)
      const padded = (ns, at) => {
        const own = ns.map((n, j) => { let i = at[j]; while (n[0] === 'local.get' && defs.get(n[1])?.e) ({ e: n, i } = defs.get(n[1])); return { n, i } })
        const op = own.find(({ n }) => /^f(?:32|64)\.(?:add|sub|mul|div)$/.test(n[0]))?.n[0]
        if (!op || !own.every(({ n }) => n[0] === op || LOAD_OPS[n[0]] || n[0] === 'local.get')) return null
        const own1 = own.map(o => o.i), v = one(own.map(({ n }) => n[0] === op ? n[1] : n), own1, true)
        return v === undefined || v[0] === 'rows' ? null : [op, v, one(own.map(({ n }) => n[0] === op ? n[2] : [op.slice(0, 4) + 'const', SAME[op.slice(4)]]), own1, true)]
      }
      const alike = (ns, at, soft) => {
        const a = ns[0], op = a[0]
        if (LOAD_OPS[op]) {
          const [k, i] = offset(a), size = BYTES[LOAD_OPS[op]], first = load(a)
          const far = ns.map(n => { const p = load(n); return p.key === first.key ? p.k - first.k : NaN })
          if (far.every(d => d === 0)) return shared(a, at)
          return far.every((d, j) => d === j * size) ? stood(hulled(a, [op, ...a.slice(1, i), step(cloneNode(a[i]), size)]), ns, at) : apart(ns, at)
        }
        if (op.endsWith('.const') || op === 'call' && ns.some(n => n[1] !== a[1])) return apart(ns, at)
        if (op.startsWith('i32.')) {
          // (one word a step further on in each copy)
          const f = index(a, look), d = ns.map(n => difference(index(n, look), f)), c = d[1].k
          if (c && d.every((x, j) => !x.terms.size && x.k === j * c) && registers(a)) return step(cloneNode(a), c)
        }
        const to = SWAPS.test(op) ? ns.map((n, j) => j && like(a[1], n[2], j) + like(a[2], n[1], j) > like(a[1], n[1], j) + like(a[2], n[2], j) ? [op, n[2], n[1]] : n) : ns
        const e = [op], calm = COMPUTES.test(op) || soft && choiceOf(a)
        for (let i = 1; i < a.length; i++) {
          const arm = isArr(a[i]) && (a[i][0] === 'then' || a[i][0] === 'else'), v = arm ? one(to.map(n => n[i][1]), at, calm) : one(to.map(n => n[i]), at, calm)
          if (v === undefined) return apart(ns, at)
          e.push(arm ? [a[i][0], v] : v)
        }
        // (scalars that would be set side by side twice over are computed and set side by side once)
        return !choiceOf(a) && e.filter(c => isArr(c) && c[0] === 'rows' && !c.slice(1).every(x => x[0].endsWith('.const'))).length > 1 ? apart(ns, at) : e
      }
      for (const row of rows) {
        const at = row.map(r => r.i), a = row[0].store.n, [, i] = offset(a), v = one(row.map(r => r.store.n.at(-1)), at)
        const s = [a[0], ...a.slice(1, i), step(cloneNode(a[i]), BYTES[STORE_OPS[a[0]]]), v]
        out.push({ s, at: Math.max(...at), row })
      }
      out.sort((a, b) => a.at - b.at)
      // (what nothing reads: a copy's part made and then not taken)
      for (let more = true; more;) {
        const read = new Set()
        for (const { s } of out) walkAst(s, { enter: n => { if (n[0] === 'local.get') read.add(n[1]) } })
        const kept = out.filter(({ s }) => s[0] !== 'local.set' || read.has(s[1]))
        more = kept.length < out.length
        out.splice(0, out.length, ...kept)
      }
      const last = Math.max(...rows.flat().map(r => r.i))

      // What stays: the stores of no row, what is read past the line or by the strip, and what those read, but for a value
      // of the lanes read past the strip alone (`takes`), where its lane costs less than what it was computed by
      const inRows = new Set(rows.flat()), used = new Set(), outside = past()
      for (const { s } of out) walkAst(s, { enter: n => { if (n[0] === 'local.get' && !made.has(n[1])) used.add(n[1]) } })
      const staying = (from) => {
        const needed = new Set(), stays = new Set(), takes = new Set()
        const need = (v, at) => { if (from && at > last && from.has(v)) { takes.add(v); return } if (needed.has(v)) return; needed.add(v); stay(recs[defs.get(v).i]) }
        const stay = (r) => { if (stays.has(r)) return; stays.add(r); for (const e of r.reads) walkAst(e, { enter: x => { if (x[0] === 'local.get' && defs.has(x[1])) need(x[1], r.i) } }) }
        for (const r of recs) if (!inRows.has(r) && (r.store || !r.plain)) stay(r)
        for (const [name, v] of of) if (outside.has(name)) need(v, Infinity)
        for (const v of used) if (defs.has(v)) need(v, -1)
        for (const v of needed) takes.delete(v)
        return { stays, takes }
      }
      let { stays, takes } = staying(null)
      if (taking) {
        const own = new Set(out.map(o => o.s[1])), less = staying(new Map([...members].filter(([, { t }]) => own.has(t))))
        let ops = 0
        for (const r of stays) if (!less.stays.has(r)) for (const e of r.reads) walkAst(e, { enter: n => { if (LOAD_OPS[n[0]] || COMPUTES.test(n[0])) ops++ } })
        if (less.takes.size < ops) ({ stays, takes } = less)
      }
      for (const v of used) own.set(v, typed(v))
      const taken = new Map()
      for (const v of takes) { const { t, j } = members.get(v), own = taken.get(t), to = [base(v), j]; own ? own.push(to) : taken.set(t, [to]) }

      // The order each access keeps against what may touch its bytes: in the strip by its statement there, and past the
      // statements left behind
      const slice = []
      out.forEach(({ s, row }, q) => {
        walkAst(s, { enter: n => { for (const { n: x, i } of from.get(n) ?? []) slice.push({ ...spot(x, i, false), q }) } })
        if (row) for (const r of row) slice.push({ ...r.store, q })
      })
      const ahead = (a, b) => a.i < b.i || a.i === b.i && !a.store, ordered = (a, b) => a.q < b.q || a.q === b.q && !a.store
      for (let i = 0; i < slice.length; i++) {
        const a = slice[i]
        for (let j = i + 1; j < slice.length; j++) { const b = slice[j]; if ((a.store || b.store) && ahead(a, b) !== ordered(a, b) && !(a.store && b.store && a.q === b.q) && meet(a, b)) return null }
        for (const b of accesses) if ((a.store || b.store) && b.i > a.i && b.i <= last && stays.has(recs[b.i]) && meet(a, b)) return null
      }

      // A load of the strip's whose bytes several stores ahead of it wrote waits for the last of them to leave the core:
      // those of this pass, and of the one before where the address stays
      const line = [...accesses.filter(x => x.whole && x.store && stays.has(recs[x.i])).map(x => ({ x, from: x.k, to: x.k + x.bytes, at: x.i, q: -1 }))]
      const wide = []
      for (const [q, { s, row }] of out.entries()) {
        const put = (own, store) => { const ks = own.map(x => x.k), x = own[0]; (store ? line : wide).push({ x, from: Math.min(...ks), to: Math.max(...ks) + x.bytes, at: last, q }) }
        walkAst(s, { enter: n => { const own = from.get(n); if (own && own.some(o => o.n !== own[0].n)) put(own.map(({ n: x, i }) => spot(x, i, false)), false) } })
        if (row) put(row.map(r => r.store), true)
      }
      const older = (a, b) => a.at - b.at || a.q - b.q
      line.sort((a, b) => older(b, a))
      const waits = wide.filter(w => {
        const over = line.filter(l => l.x.key === w.x.key && l.from < w.to && w.from < l.to)
        const newest = over.find(l => older(l, w) < 0) ?? (steady(w.x) ? over[0] : null)
        return newest && (newest.from > w.from || newest.to < w.to)
      }).length

      const s = lineOf(out.map(o => o.s), m, lane, own, fresh, { consts: { get: (v) => consts.get(base(v)), has: (v) => consts.has(base(v)) }, singles: () => ({ has: (v) => singles().has(base(v)) }), takes: taken.size ? taken : null })
      if (!s) return taken.size ? attempt(rows, m, false) : null
      // The versions the strip reads, as the locals hold them where it stands
      const keeps = new Map(), kept = new Map(), extra = []
      const held = (v) => {
        const name = base(v)
        if (heldAt(name, last) === v) return name
        if (!kept.has(v)) {
          const t = `$__was${fresh.next++}`, at = defs.get(v)?.i ?? -1, s = ['local.set', t, get(name)]
          kept.set(v, t)
          extra.push(['local', t, types.get(name)])
          keeps.has(at) ? keeps.get(at).push(s) : keeps.set(at, [s])
        }
        return kept.get(v)
      }
      const strip = s.body.map(function to(n) { return !isArr(n) ? n : n[0] === 'local.get' && used.has(n[1]) ? get(held(n[1])) : hulled(n, n.map(to)) })
      const gone = new Set(recs.filter(r => !stays.has(r)).map(r => r.i))
      if (!isWorthLine(recs.filter(r => gone.has(r.i)).map(r => r.s), [...[...keeps.values()].flat(), ...strip], waits)) return null
      return { gone, keeps, strip, last, decls: [...[...made].map(n => ['local', n, own.get(n)]), ...extra, ...s.decls] }
    }
    const best = (rows, m) => {
      const all = attempt(rows, m)
      if (all || rows.length < 2) return all
      const h = rows.length >> 1
      return best(rows.slice(0, h), m) ?? best(rows.slice(h), m)
    }
    for (const m of [16, 8, 4, 2]) {
      const rows = []
      for (const run of runs) { const size = run[0].store.bytes * m; if (size === 16 || size === 8 || size === 4 && m === 4) for (let i = 0; i + m <= run.length; i += m) rows.push(run.slice(i, i + m)) }
      rows.sort((a, b) => a[0].i - b[0].i)
      const won = rows.length ? best(rows, m) : null
      if (won) return won
    }
    return null
  }
  walk(fn, start, [])
}
