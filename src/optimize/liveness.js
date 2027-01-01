/**
 * Backward liveness over structured code, into expressions as well: the
 * locals live before a node, from those live after it. A `local.set` kills
 * its local, a read brings it in, a branch brings in what is live past its
 * target, a loop's own label the loop's live-in (its least fixed point), a
 * handler's what a throw anywhere in its body could reach; the children of
 * anything else run in order, so each sees what the next needs. Liveness is
 * the whole rule: a binding the body declares is written before it is read
 * in every iteration, so it is dead at the top, and a caller's local across
 * an inlined loop, or a specialized path's copy of one, is live where its
 * reads say so.
 *
 * A `try_table`'s catch clause is a branch to its label from every point of
 * its body that may throw: what is live where it lands (`keep`) is live at
 * every point of the body, and no write in the body kills it, since a throw
 * past the write reads what it wrote (as optimize/split-funcs.js holds it).
 *
 * `at` receives the live set before each loop the caller asked about, and
 * past each block it asked about; `past`, where given, the live set past each
 * node it asks about (a statement, a loop, an operand of any operator), by
 * every way out of it: where it ends, and where a branch or a catch clause
 * inside it lands outside it. `(br_if $loop (… (local.tee $b …)))` leaves `$b`
 * to the loop's next round, whatever follows the statement. `reads`, where given,
 * is the reads that count: a local is live where one of those may read it. `dead`, where given,
 * receives each write whose local is not live past it: asked at the write, of the set the walk
 * holds, where a set kept past every write of a function is a copy of one a write.
 *
 * The walk holds one live set (`live`) and changes it in place while it alone holds it (`own`);
 * a set a label, an arm or the caller has is copied at the next change, never at a node that
 * changes nothing. The splitter's walk (optimize/split-funcs.js) holds its set the same way.
 *
 * @module optimize/liveness
 */
const BR = new Set(['br', 'br_if', 'br_table'])
const HEAD = new Set(['result', 'param', 'type'])
export const NONE = new Set()
export const union = (a, b) => { for (const x of b) a.add(x); return a }
export const within = (a, b) => { for (const x of a) if (!b.has(x)) return false; return true }

let live = NONE, own = false
export const take = (set) => { live = set; own = false }
// the live set as it stands, for another to keep
export const share = () => { own = false; return live }
const mine = () => { if (!own) { live = new Set(live); own = true } return live }
export const gen = (name) => { if (!live.has(name)) mine().add(name) }
export const kill = (name) => { if (live.has(name)) mine().delete(name) }
export const genAll = (names) => { for (const x of names) gen(x) }

// What is live where a branch to `label` lands. Each node asked about that the branch leaves
// (`open`: the ones the walk stands in, the innermost last) takes it: one that holds the
// label's own block or loop had not the label in reach where the walk came to it.
const landing = (label, env, asks) => {
  const there = env.get(label)
  if (!there) return NONE
  for (const o of asks.open) if (o.env.get(label) === there) for (const x of there) if (!o.live.has(x)) {
    if (o.live === o.out) o.live = new Set(o.out)
    o.live.add(x)
  }
  return there
}

// `live`, from what it is past `n` to what it is before it.
// (`asks`: the caller's `at`, `past`, `reads` and `dead`, and `open`)
const liveIn = (n, env, asks, keep) => {
  if (!Array.isArray(n)) return
  if (asks.past?.has(n) && asks.open.at(-1)?.node !== n) {
    const out = share(), here = { node: n, env, out, live: out }
    asks.open.push(here)
    liveIn(n, env, asks, keep)
    asks.open.pop()
    asks.past.set(n, here.live)
    return
  }
  const op = n[0], { at } = asks
  if (op === 'local.get') { if (asks.reads?.has(n) !== false) gen(n[1]); return }
  if (op === 'local.set' || op === 'local.tee') {
    // (a loop's body is walked until what it leaves live settles: the last walk answers)
    if (asks.dead) { if (live.has(n[1])) asks.dead.delete(n); else asks.dead.add(n) }
    if (!keep.has(n[1])) kill(n[1])
    return liveIn(n[2], env, asks, keep)
  }
  if (BR.has(op)) {
    // (its operands run before it goes: each sees what is live where it lands)
    for (const c of n) if (typeof c === 'string' && c !== op) genAll(landing(c, env, asks))
    for (let i = n.length - 1; i >= 1; i--) if (Array.isArray(n[i])) liveIn(n[i], env, asks, keep)
    return
  }
  if (op === 'block' || op === 'loop') {
    const label = typeof n[1] === 'string' ? n[1] : null
    if (op !== 'loop' || !label) {
      if (at.has(n)) at.set(n, share())
      return seqIn(n, label ? new Map(env).set(label, share()) : env, asks, keep)
    }
    // a branch back to the loop brings in its own live-in: the least fixed
    // point, from what is live past the loop
    const inner = new Map(env), out = share()
    for (let top = out;;) {
      inner.set(label, top)
      take(out)
      seqIn(n, inner, asks, keep)
      const next = share()
      if (within(next, top)) break
      top = union(new Set(top), next)
    }
    if (at.has(n)) at.set(n, share())
    return
  }
  if (op === 'try_table') {
    // a throw anywhere in the body reaches a handler: what is live past each
    // is live throughout the body, whatever the body writes
    let held = keep
    for (const c of n) if (Array.isArray(c) && typeof c[0] === 'string' && c[0].startsWith('catch')) held = union(new Set(held), landing(c[c.length - 1], env, asks))
    genAll(held)
    return seqIn(n, env, asks, held)
  }
  if (op === 'if') {
    const out = share()
    let arms = null, hasElse = false
    if (typeof n[1] === 'string') env = new Map(env).set(n[1], out)
    for (let i = n.length - 1; i >= 1; i--) {
      const c = n[i]
      if (!Array.isArray(c) || c[0] !== 'then' && c[0] !== 'else') continue
      take(out)
      seqIn(c, env, asks, keep)
      if (arms) genAll(arms)
      arms = share()
      if (c[0] === 'else') hasElse = true
    }
    take(arms ?? out)
    if (arms && !hasElse) genAll(out)
    for (let i = n.length - 1; i >= 1; i--) {
      const c = n[i]
      if (Array.isArray(c) && !HEAD.has(c[0]) && c[0] !== 'then' && c[0] !== 'else') liveIn(c, env, asks, keep)
    }
    return
  }
  seqIn(n, env, asks, keep)
}
// The children of a node in order, each seeing what the next needs (`keep`: what the
// handlers around read, live at every point).
const seqIn = (n, env, asks, keep) => {
  for (let i = n.length - 1; i >= 1; i--) if (Array.isArray(n[i]) && !HEAD.has(n[i][0])) liveIn(n[i], env, asks, keep)
}
/** The live set before the children of `n`, run in order with `out` live past them (`env`:
 *  what is live at each label in reach). */
export const liveSeq = (n, out, env, at, past = null, reads = null, dead = null) => {
  take(out)
  seqIn(n, env, { at, past, reads, dead, open: [] }, NONE)
  const before = share()
  take(NONE)
  return before
}
