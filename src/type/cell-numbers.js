/**
 * The numbers of cells. A cell is what code outside one walk may write: a
 * binding its function's closures or the module's functions write, a parameter
 * (each call stores its argument), a field of a layout. Every store of a cell
 * stands in some flow, a function's frame, a closure or the module's
 * statements, and the interval proof (type/interval-proof.js) gives the number
 * each stores there.
 *
 * What a cell holds is a rung (summary/num-range.js `RUNGS`): a word, a word of
 * either sign, an integer wherever finite, or nothing. Each starts at the
 * highest it may take, every flow is walked with each cell holding its rung
 * wherever the walk knows no more of it, and a store below a cell's rung lowers
 * it: a greatest fixpoint, so an update that reads its own cell
 * (`p.x = hit ? p.x : nx`, `w = (w + 1) % n`) keeps it. A flow is walked again
 * only where a rung it read has moved.
 *
 * The ends of a module's binding come the other way, up from what the module's
 * statements store (`cellHulls`).
 *
 * @module type/cell-numbers
 */
import { I32_MIN, I32_MAX, MUTATE_OPS, walkAst, someDeep } from '../ast.js'
import { ctx } from '../ctx.js'
import { intExprRange } from '../static.js'
import { K, hasTag, tagOf } from '../summary/kind.js'
import { nrInts, nrRung, nrSpan, nrWord, RUNGS, WORD } from '../summary/num-range.js'
import { enterActiveFunction, restoreActiveFunction } from '../compile/active-function.js'
import { scanIntervalIdx, paramEntry } from './interval-proof.js'

/** A cell at its highest rung; `stored` once a store of it is met, `bare` where a declaration leaves it undefined. */
export const numberCell = (rung = WORD) => ({ rung, stored: false, bare: false })
/** Nothing is known of what the cell holds: a store no walk values. */
export const openCell = (c) => { if (c) { c.rung = 0; c.stored = true } }

/** The flows of `roots` ([{ body, sig, names, current, sids }]: `names` maps the bindings that are cells to them;
 *  `current` walks in the active function's frame, with its local facts): each root and each closure inside one, a
 *  flow of its own that runs whenever it is called, its parameters its own. `stores` maps each node that stores into
 *  cells to them: a write of a name to its cell, any other node to what `cellsOf(node)` answers, a cell or one a value
 *  (a call's arguments, an object literal's fields). A write of `exempt` stores no wider than its binding holds (a step
 *  a loop's test bounds: type/bounded-counters.js). A pattern's, a loop head's and a parameter default's write of a name opens its cell; a
 *  declaration of a name counts as a write of it (a shadow holds no less). */
export function cellFlows(roots, cellsOf = null, exempt = null) {
  const flows = []
  const gather = (body, root, own, names) => {
    const stores = new Map()
    const open = (n) => someDeep(n, x => { if (typeof x === 'string') openCell(names.get(x)); return false })
    walkAst(body, { enter: n => {
      const op = n[0], to = n[1]
      if (op === '=>') {
        const params = []
        // (a parameter's default runs with the call, outside the body a walk values)
        someDeep(to, x => {
          if (typeof x === 'string') params.push(x)
          else if (names && Array.isArray(x) && MUTATE_OPS.has(x[0]) && typeof x[1] === 'string') openCell(names.get(x[1]))
          return false
        })
        // (a parameter of the closure's own name is no cell of the frame's)
        let seen = names
        for (const x of params) if (names?.has(x)) { if (seen === names) seen = new Map(names); seen.delete(x) }
        if (n[2] != null) gather(n[2], root, params, seen)
        return false
      }
      if (names) {
        if (MUTATE_OPS.has(op)) {
          if (typeof to === 'string') { const c = names.get(to); if (c) { c.stored = true; if (!exempt?.has(n)) stores.set(n, c) } }
          else if (Array.isArray(to) && to[0] !== '[]' && to[0] !== '.') open(to)
        } else if (op === 'for' && Array.isArray(to) && (to[0] === 'of' || to[0] === 'in')) open(to[1])
        else if (op === 'let' || op === 'const') for (let i = 1; i < n.length; i++) {
          const d = n[i]
          if (typeof d === 'string') { const c = names.get(d); if (c) c.bare = true }
          else if (Array.isArray(d) && d[0] === '=' && typeof d[1] !== 'string') open(d[1])
        }
      }
      const cells = cellsOf?.(n, root)
      if (cells) stores.set(n, cells)
    } })
    if (stores.size) flows.push({ body, root, own, names, stores, reads: null })
  }
  for (const root of roots) gather(root.body, root, null, root.names ?? null)
  return flows
}

// (a typed read the summary proves to hit: an index a fixed length holds)
const present = (n) => { const k = ctx.summary?.at(ctx.func.current)?.kindOfExpr(n); return k != null && tagOf(k) === K.NUMBER && !hasTag(k, K.ABSENT) && !hasTag(k, K.NULLISH) }

/** What each store of a flow stores, by node, where a name `assume` answers and a field `slot` answers hold that. */
const storedIn = ({ body, root, own, stores }, assume, slot) => {
  const values = new Map()
  for (const n of stores.keys()) values.set(n, undefined)
  const entry = paramEntry()
  // (a closure runs whenever it is called: what a parameter of its frame entered with is no fact there)
  if (own) for (const name of entry.keys()) entry.set(name, null)
  const walk = () => scanIntervalIdx(body, () => null, { values, calls: values, entry, own, assume, slot, present })
  if (root.current) { walk(); return values }
  const prev = enterActiveFunction(ctx, { sig: root.sig, body })
  try { walk() } finally { restoreActiveFunction(ctx, prev) }
  return values
}

/** Bring the cells the flows store into down to what every store of them keeps. `fieldOf(member, root)` is the cell a
 *  field read reads; `memo` (body → { values, reads }) answers for a body walked before while the rungs it read stand.
 *  A name's store the walk does not reach never runs; an argument or a field's is taken for anything. */
export function settleCells(flows, fieldOf = null, memo = null) {
  const stands = (reads) => { for (const [c, rung] of reads) if (c.rung !== rung) return false; return true }
  const live = (f) => {
    for (const to of f.stores.values()) if (Array.isArray(to) ? to.some(c => c && c.rung > 0) : to && to.rung > 0) return true
    return false
  }
  for (let lowered = true; lowered;) {
    lowered = false
    const lower = (c, v) => { const r = nrRung(v); if (r < c.rung) { c.rung = r; lowered = true } }
    for (const f of flows) {
      if (f.reads && stands(f.reads) || !live(f)) continue
      const hit = memo?.get(f.body)
      let values
      if (hit && stands(hit.reads)) { values = hit.values; f.reads = hit.reads }
      else {
        const reads = f.reads = new Map(), read = (c) => { if (!c) return null; reads.set(c, c.rung); return RUNGS[c.rung] }
        values = storedIn(f, f.names && (name => read(f.names.get(name))), fieldOf && (e => read(fieldOf(e, f.root))))
        memo?.set(f.body, { values, reads })
      }
      for (const [n, to] of f.stores) {
        const v = values.get(n)
        if (Array.isArray(to)) { for (let k = 0; k < to.length; k++) if (to[k]) lower(to[k], v?.[k]) }
        else if (to && (v !== undefined || typeof n[1] !== 'string')) lower(to, v)
      }
    }
  }
}

/** The ends each cell of the names `live` stays within over every flow that stores into it, where its stores prove
 *  any: name → [lo, hi], both int32s, the binding an integer between them and never -0. An inductive hull: a binding
 *  holds its guess wherever a walk knows no more of it (a function's entry, past a call), and the guess stands where
 *  every store under it is inside it. The guess rises from what the module's own statements store by what each round's
 *  stores give under the round before; an end still rising after two rounds goes to the next mark past it, one of the
 *  integers the flows compare against and its neighbours (`w++; if (w >= n) w = 0` stands at n - 1, which no count of
 *  rounds reaches), and after two more to the word's end, from where the guess comes down once to what the stores give
 *  under that. A name with a store no walk gives such ends, or whose guess never stands, has none. */
export function cellHulls(flows, names) {
  const guess = new Map(), live = new Set(names)
  const assume = name => { const g = guess.get(name); return g && live.has(name) ? nrInts(g[0], g[1]) : null }
  const writesLive = (f) => { for (const n of f.stores.keys()) if (live.has(n[1])) return true; return false }
  // what the stores of the names still standing give under the guesses, joined by name
  const stored = (first) => {
    const out = new Map()
    for (const f of flows) {
      // (the module's statements: no function's flow, nor a closure's among them)
      if (first && (f.root.sig != null || f.own != null) || !writesLive(f)) continue
      for (const [n, v] of storedIn(f, assume, null)) {
        const name = n[1]
        if (v === undefined || !live.has(name)) continue
        const s = nrWord(v) ? nrSpan(v) : null
        if (!s) { live.delete(name); continue }
        const h = out.get(name)
        out.set(name, h ? [Math.min(h[0], s[0]), Math.max(h[1], s[1])] : s)
      }
    }
    return out
  }
  // (a name that leaves was read under its guess by the stores asked before it: they are asked again until none leaves)
  const standing = () => { for (;;) { const asked = live.size, out = stored(false); if (live.size === asked) return out } }
  // the module's own statements first: what each binding holds before any function runs
  for (const [name, s] of stored(true)) guess.set(name, s)
  for (const name of [...live]) if (!guess.has(name)) live.delete(name)
  if (!live.size) return new Map()
  // the marks: each integer a flow that stores into one of the names compares against, and its neighbours
  const marks = new Set()
  for (const f of flows) if (writesLive(f)) walkAst(f.body, { enter: n => {
    if (!COMPARISONS.has(n[0]) || n.length !== 3 || marks.size > 48) return
    for (let i = 1; i < 3; i++) {
      const e = n[i], c = Array.isArray(e) && e[0] === '.' && e[2] === 'length' && typeof e[1] === 'string' ? ctx.scope?.globalTypedLen?.get(e[1]) : intExprRange(e)
      const k = Array.isArray(c) ? c[0] === c[1] ? c[0] : null : c
      if (Number.isInteger(k) && k > I32_MIN && k < I32_MAX) { marks.add(k - 1); marks.add(k); marks.add(k + 1) }
    }
  } })
  const above = (h) => { let best = I32_MAX; for (const m of marks) if (m >= h && m < best) best = m; return best }
  const below = (l) => { let best = I32_MIN; for (const m of marks) if (m <= l && m > best) best = m; return best }
  const inside = (s, g) => s[0] >= g[0] && s[1] <= g[1]
  // (two rounds as stored, two to a mark, then the word's end, the way down and the last asking: eight at most)
  for (let round = 0; live.size && round < 8; round++) {
    const now = standing()
    let rose = false
    for (const name of [...live]) {
      const s = now.get(name), g = guess.get(name)
      if (!s || inside(s, g)) continue
      rose = true
      guess.set(name, round < 2 ? [Math.min(g[0], s[0]), Math.max(g[1], s[1])]
        : round < 4 ? [s[0] < g[0] ? below(s[0]) : g[0], s[1] > g[1] ? above(s[1]) : g[1]]
        : [s[0] < g[0] ? I32_MIN : g[0], s[1] > g[1] ? I32_MAX : g[1]])
    }
    if (rose) continue
    // every store inside its guess. A guess at the word's end comes down first, to what the stores
    // give under it (the module's statements' among them), and is asked again.
    let narrowed = false
    for (const name of live) {
      const g = guess.get(name), s = now.get(name)
      if (!s || g[0] !== I32_MIN && g[1] !== I32_MAX) continue
      if (s[0] !== g[0] || s[1] !== g[1]) { guess.set(name, s); narrowed = true }
    }
    if (narrowed) continue
    const out = new Map()
    for (const name of live) out.set(name, guess.get(name))
    return out
  }
  return new Map()
}
const COMPARISONS = new Set(['<', '<=', '>', '>=', '==', '===', '!=', '!=='])
