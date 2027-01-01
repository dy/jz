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
 * A set is a row of bits, one a local something reads (a local nothing reads is live
 * nowhere), in one typed array: the live set is its first row and changes in place, a set a
 * label, an arm or a caller's node keeps is a row above it, given back where its construct
 * ends. The walk makes no set a node, so what a function costs is its own size and no more:
 * nothing it made is let go before the step that asked is done (scripts/self.js).
 *
 * @module optimize/liveness
 */
const BR = new Set(['br', 'br_if', 'br_table'])
const HEAD = new Set(['result', 'param', 'type'])
export const NONE = new Set()
export const within = (a, b) => { for (const x of a) if (!b.has(x)) return false; return true }

// A walk's state `s`: `ids` the bit of each local read, `names` the same by bit, `w` the words of
// a row, `rows` the rows, `top` the first word free; `at`, `past`, `reads`, `dead` the caller's;
// `open` the nodes of `past` the walk stands in, the innermost last; `tops` the live-in each loop
// came to. An `env` is a chain of the labels in reach, `{ label, row, up }`.
const LIVE = 0
const join = (s, to, from) => {
  const { rows, w } = s
  let grew = 0
  for (let i = 0; i < w; i++) { const had = rows[to + i], all = had | rows[from + i]; grew |= had ^ all; rows[to + i] = all }
  return grew !== 0
}
const copy = (s, to, from) => { const { rows, w } = s; for (let i = 0; i < w; i++) rows[to + i] = rows[from + i] }
// a row of its own for the live set as it stands
const hold = (s) => {
  const at = s.top
  s.top = at + s.w
  if (s.top > s.rows.length) { const rows = new Int32Array(2 * s.top); rows.set(s.rows); s.rows = rows }
  copy(s, at, LIVE)
  return at
}
const has = (s, row, id) => (s.rows[row + (id >> 5)] >> (id & 31) & 1) === 1
// a row kept past the walk, a node's latest
const note = (s, found, n, row) => {
  let own = found.get(n)
  if (!own) { own = new Int32Array(s.w); found.set(n, own) }
  for (let i = 0; i < s.w; i++) own[i] = s.rows[row + i]
}
const namesOf = (s, words) => { const out = new Set(); for (let id = 0; id < s.names.length; id++) if (words[id >> 5] >> (id & 31) & 1) out.add(s.names[id]); return out }
const number = (s, name) => { if (!s.ids.has(name)) { s.ids.set(name, s.names.length); s.names.push(name) } }
const readsIn = (n, s) => {
  if (n[0] === 'local.get' && s.reads?.has(n) !== false) number(s, n[1])
  for (let i = 1; i < n.length; i++) if (Array.isArray(n[i])) readsIn(n[i], s)
}

const find = (env, label) => { while (env !== null && env.label !== label) env = env.up; return env }
// What is live where a branch to `label` lands comes to the row `to`, and to each node asked about
// that the branch leaves: one that holds the label's own block or loop had not the label in reach
// where the walk came to it.
const land = (s, env, label, to) => {
  const there = find(env, label)
  if (there === null) return
  join(s, to, there.row)
  for (const o of s.open) if (find(o.env, label) === there) join(s, o.row, there.row)
}

// The live set, from what it is past `n` to what it is before it (`keep`: the row of what the
// handlers around read, live at every point; -1 where there is none).
const liveIn = (n, env, s, keep) => {
  if (s.past?.has(n) && s.open.at(-1)?.node !== n) {
    const row = hold(s)
    s.open.push({ node: n, env, row })
    liveIn(n, env, s, keep)
    s.open.pop()
    note(s, s.pasts, n, row)
    s.top = row
    return
  }
  const op = n[0]
  if (op === 'local.get') {
    if (s.reads?.has(n) === false) return
    const id = s.ids.get(n[1])
    s.rows[LIVE + (id >> 5)] |= 1 << (id & 31)
    return
  }
  if (op === 'local.set' || op === 'local.tee') {
    const id = s.ids.get(n[1]) ?? -1, live = id >= 0 && has(s, LIVE, id)
    // (a loop's body is walked until what it leaves live settles: the last walk answers)
    if (s.dead) { if (live) s.dead.delete(n); else s.dead.add(n) }
    if (live && !(keep >= 0 && has(s, keep, id))) s.rows[LIVE + (id >> 5)] &= ~(1 << (id & 31))
    if (Array.isArray(n[2])) liveIn(n[2], env, s, keep)
    return
  }
  if (BR.has(op)) {
    // (its operands run before it goes: each sees what is live where it lands)
    for (let i = 1; i < n.length; i++) if (typeof n[i] === 'string') land(s, env, n[i], LIVE)
    return seqIn(n, env, s, keep)
  }
  if (op === 'block' || op === 'loop') {
    const label = typeof n[1] === 'string' ? n[1] : null, out = hold(s)
    if (op !== 'loop' || !label) {
      if (s.at?.has(n)) note(s, s.ats, n, LIVE)
      seqIn(n, label ? { label, row: out, up: env } : env, s, keep)
    } else {
      // a branch back to the loop brings in its own live-in: the least fixed point, from what is
      // live past the loop, and from where a walk of it came to already, of a loop around it
      const top = hold(s), was = s.tops.get(n)
      if (was) for (let i = 0; i < s.w; i++) s.rows[top + i] |= was[i]
      const inner = { label, row: top, up: env }
      do { copy(s, LIVE, out); seqIn(n, inner, s, keep) } while (join(s, top, LIVE))
      note(s, s.tops, n, top)
      if (s.at?.has(n)) note(s, s.ats, n, LIVE)
    }
    s.top = out
    return
  }
  if (op === 'try_table') {
    // a throw anywhere in the body reaches a handler: what is live past each
    // is live throughout the body, whatever the body writes
    const held = hold(s)
    if (keep >= 0) copy(s, held, keep); else s.rows.fill(0, held, held + s.w)
    for (const c of n) if (Array.isArray(c) && typeof c[0] === 'string' && c[0].startsWith('catch')) land(s, env, c[c.length - 1], held)
    join(s, LIVE, held)
    seqIn(n, env, s, held)
    s.top = held
    return
  }
  if (op === 'if') {
    const out = hold(s), inner = typeof n[1] === 'string' ? { label: n[1], row: out, up: env } : env
    let arms = -1, hasElse = false
    for (let i = n.length - 1; i >= 1; i--) {
      const c = n[i]
      if (!Array.isArray(c) || c[0] !== 'then' && c[0] !== 'else') continue
      copy(s, LIVE, out)
      seqIn(c, inner, s, keep)
      if (arms < 0) arms = hold(s); else join(s, arms, LIVE)
      if (c[0] === 'else') hasElse = true
    }
    copy(s, LIVE, arms < 0 ? out : arms)
    if (!hasElse) join(s, LIVE, out)
    for (let i = n.length - 1; i >= 1; i--) {
      const c = n[i]
      if (Array.isArray(c) && !HEAD.has(c[0]) && c[0] !== 'then' && c[0] !== 'else') liveIn(c, inner, s, keep)
    }
    s.top = out
    return
  }
  seqIn(n, env, s, keep)
}
// The children of a node in order, each seeing what the next needs.
const seqIn = (n, env, s, keep) => {
  for (let i = n.length - 1; i >= 1; i--) if (Array.isArray(n[i]) && !HEAD.has(n[i][0])) liveIn(n[i], env, s, keep)
}

/**
 * The live set before the children of `n` (a function, or a list of statements), run in order with
 * `out` live past them (nothing, where not given).
 *
 * `at`, a Map, receives the live set before each loop it has for a key, and past each block;
 * `past` the live set past each node it has (a statement, a loop, an operand of any operator), by
 * every way out of it: where it ends, and where a branch or a catch clause inside it lands
 * outside it. `(br_if $loop (… (local.tee $b …)))` leaves `$b` to the loop's next round, whatever
 * follows the statement. A node the walk does not come to keeps what it had. `reads`, where
 * given, is the reads that count: a local is live where one of those may read it. `dead`, where
 * given, receives each write whose local is not live past it.
 */
export const liveSeq = (n, { out = NONE, at = null, past = null, reads = null, dead = null } = {}) => {
  const s = { ids: new Map(), names: [], w: 1, rows: null, top: 0, at, past, reads, dead, open: [], tops: new Map(), ats: new Map(), pasts: new Map() }
  readsIn(n, s)
  for (const x of out) number(s, x)
  s.w = s.top = (s.names.length >> 5) + 1
  s.rows = new Int32Array(16 * s.w)
  for (const x of out) { const id = s.ids.get(x); s.rows[id >> 5] |= 1 << (id & 31) }
  seqIn(n, null, s, -1)
  for (const [x, words] of s.ats) at.set(x, namesOf(s, words))
  for (const [x, words] of s.pasts) past.set(x, namesOf(s, words))
  return namesOf(s, s.rows)
}
