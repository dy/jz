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
 * is the reads that count: a local is live where one of those may read it.
 *
 * @module optimize/liveness
 */
const BR = new Set(['br', 'br_if', 'br_table'])
const HEAD = new Set(['result', 'param', 'type'])
const NONE = new Set()
const union = (a, b) => { for (const x of b) a.add(x); return a }

// What is live where a branch to `label` lands. Each node asked about that the branch leaves
// (`open`: the ones the walk stands in, the innermost last) takes it: one that holds the
// label's own block or loop had not the label in reach where the walk came to it.
const landing = (label, env, asks) => {
  const live = env.get(label)
  if (!live) return NONE
  for (const o of asks.open) if (o.env.get(label) === live) for (const x of live) if (!o.live.has(x)) {
    if (o.live === o.out) o.live = new Set(o.out)
    o.live.add(x)
  }
  return live
}

// (`asks`: the caller's `at`, `past` and `reads`, and `open`)
const liveIn = (n, out, env, asks, keep) => {
  if (!Array.isArray(n)) return out
  if (asks.past?.has(n) && asks.open.at(-1)?.node !== n) {
    const here = { node: n, env, out, live: out }
    asks.open.push(here)
    const live = liveIn(n, out, env, asks, keep)
    asks.open.pop()
    asks.past.set(n, here.live)
    return live
  }
  const op = n[0], { at } = asks
  if (op === 'local.get') { if (out.has(n[1]) || asks.reads?.has(n) === false) return out; return union(new Set(out), [n[1]]) }
  if (op === 'local.set' || op === 'local.tee') { const live = new Set(out); if (!keep.has(n[1])) live.delete(n[1]); return liveIn(n[2], live, env, asks, keep) }
  if (BR.has(op)) {
    // (its operands run before it goes: each sees what is live where it lands)
    let live = out
    for (const c of n) if (typeof c === 'string' && c !== op) live = union(new Set(live), landing(c, env, asks))
    for (let i = n.length - 1; i >= 1; i--) if (Array.isArray(n[i])) live = liveIn(n[i], live, env, asks, keep)
    return live
  }
  if (op === 'block' || op === 'loop') {
    const label = typeof n[1] === 'string' ? n[1] : null
    if (op !== 'loop' || !label) {
      if (at.has(n)) at.set(n, out)
      return seqIn(n, out, label ? new Map(env).set(label, out) : env, asks, keep)
    }
    // a branch back to the loop brings in its own live-in: the least fixed
    // point, from what is live past the loop
    const inner = new Map(env)
    let live = out
    for (;;) {
      inner.set(label, live)
      const next = seqIn(n, out, inner, asks, keep)
      if ([...next].every(x => live.has(x))) { live = next; break }
      live = union(new Set(live), next)
    }
    if (at.has(n)) at.set(n, live)
    return live
  }
  if (op === 'try_table') {
    // a throw anywhere in the body reaches a handler: what is live past each
    // is live throughout the body, whatever the body writes
    let held = keep
    for (const c of n) if (Array.isArray(c) && typeof c[0] === 'string' && c[0].startsWith('catch')) held = union(new Set(held), landing(c[c.length - 1], env, asks))
    return seqIn(n, union(new Set(out), held), env, asks, held)
  }
  if (op === 'if') {
    let arms = null, hasElse = false, cond = out
    if (typeof n[1] === 'string') env = new Map(env).set(n[1], out)
    for (let i = n.length - 1; i >= 1; i--) {
      const c = n[i]
      if (!Array.isArray(c)) continue
      // (an arm's live set may be the one past the `if`, which other paths share: the join is a set of its own)
      if (c[0] === 'then' || c[0] === 'else') { arms = union(new Set(seqIn(c, out, env, asks, keep)), arms ?? NONE); if (c[0] === 'else') hasElse = true }
    }
    cond = arms ? (hasElse ? arms : union(arms, out)) : out
    for (let i = n.length - 1; i >= 1; i--) {
      const c = n[i]
      if (Array.isArray(c) && !HEAD.has(c[0]) && c[0] !== 'then' && c[0] !== 'else') cond = liveIn(c, cond, env, asks, keep)
    }
    return cond
  }
  return seqIn(n, out, env, asks, keep)
}
// The children of a node in order, each seeing what the next needs (`keep`: what the
// handlers around read, live at every point).
const seqIn = (n, out, env, asks, keep) => {
  let live = out
  for (let i = n.length - 1; i >= 1; i--) if (Array.isArray(n[i]) && !HEAD.has(n[i][0])) live = liveIn(n[i], live, env, asks, keep)
  return live
}
/** The live set before the children of `n`, run in order with `out` live past them (`env`:
 *  what is live at each label in reach). */
export const liveSeq = (n, out, env, at, past = null, reads = null) => seqIn(n, out, env, { at, past, reads, open: [] }, NONE)
