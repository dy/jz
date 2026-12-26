/**
 * What every round of a loop computes again from the same operands runs once, ahead of it: a
 * run of its statements, inner loops and all (with optimize/still-loads.js, which moves the
 * reads and the calls the same way).
 *
 * `for (…) h = mix(h, dot(a, b))`, `dot` spliced: the sum's loop reads two arrays nothing in
 * the outer loop writes, starts from `s = 0` and `i = 0`, and leaves the same `s` in every
 * round. No optimizer after jz sees it: V8 and watr move expressions out of a loop, and a loop
 * is none; clang and LLVM's wasm neither, once the call is spliced. The compiler that takes the
 * call out before it splices it (FTLC: what each function writes, known ahead) ran bench/dotprod
 * 30 times faster, and a loop written in place it would not move.
 *
 * The loop writes nothing but locals (still-loads.js `opaque`), so a statement's result is a
 * function of the locals it reads. A set of its statements moves where
 * - every round runs them, before anything can leave it: they stand ahead of the first
 *   statement that may, and nothing that stays ahead of them may throw;
 * - what they read is theirs, or no round changes it: a local one of them reads before it
 *   writes is written by them alone in the loop, or by nothing;
 * - what they write is theirs: nothing that stays writes it, reads it before their last write
 *   of it in the round, or reads the round before's.
 * The first round then leaves every local as each round does, and the set, in its own order
 * ahead of the loop, leaves what the first round would. A trap or a throw of theirs is the
 * first round's: nothing ahead of it in the round is seen from outside, the locals among it
 * where the function has no handler.
 *
 * Only a set that holds a loop or a call moves, with the statements it needs: watr's LICM
 * moves the arithmetic.
 *
 * @module optimize/still-runs
 */
const isArr = Array.isArray
const LABELLED = new Set(['block', 'loop', 'if', 'try', 'try_table'])
const RETURNS = new Set(['return', 'return_call', 'return_call_indirect', 'return_call_ref'])
const THROWS = new Set(['throw', 'throw_ref', 'rethrow', 'delegate'])

const label = (n) => typeof n[1] === 'string' && n[1][0] === '$' ? n[1] : null
const some = (n, f) => isArr(n) && (f(n) || n.some((c, i) => i > 0 && some(c, f)))
const branches = (n) => some(n, m => typeof m[0] === 'string' && (m[0] === 'br' || m[0].startsWith('br_')) || RETURNS.has(m[0]))

// whether `n` may leave for a label outside it (`held`: those inside), or return
const leaves = (n, held) => {
  if (!isArr(n)) return false
  const op = n[0]
  if (RETURNS.has(op)) return true
  if (op === 'br' || op === 'br_if') { if (!held.includes(n[1])) return true }
  else if (op === 'br_table') { for (let i = 1; i < n.length && !isArr(n[i]); i++) if (!held.includes(n[i])) return true }
  else if (typeof op === 'string' && op.startsWith('br_')) return true
  const own = LABELLED.has(op) ? label(n) : null, inner = own ? [...held, own] : held
  for (let i = 1; i < n.length; i++) if (leaves(n[i], inner)) return true
  return false
}

// The locals `n` reads where nothing before in `n` surely wrote them, into `open`; `done`, the
// locals surely written so far, gains those `n` surely writes.
const expose = (n, done, open) => {
  if (!isArr(n)) return
  const op = n[0]
  if (op === 'local.get') { if (!done.has(n[1])) open.add(n[1]); return }
  if (op === 'if') {
    const arms = []
    for (let i = 1; i < n.length; i++) {
      const c = n[i]
      if (!isArr(c)) continue
      if (c[0] !== 'then' && c[0] !== 'else') { expose(c, done, open); continue }
      const mine = new Set(done)
      for (let k = 1; k < c.length; k++) expose(c[k], mine, open)
      arms.push(mine)
    }
    // (an arm a branch may cut short writes nothing for sure)
    if (arms.length === 2 && !branches(n)) for (const x of arms[0]) if (arms[1].has(x)) done.add(x)
    return
  }
  // (past the first statement that may branch, a block's or a loop's run on some paths)
  let after = done
  const nest = LABELLED.has(op)
  for (let i = 1; i < n.length; i++) {
    if (!isArr(n[i])) continue
    if (nest && after === done && branches(n[i])) after = new Set(done)
    expose(n[i], after, open)
  }
  if (op === 'local.set' || op === 'local.tee') done.add(n[1])
}

/**
 * Take out of `loop`, which writes nothing but locals and calls only functions that write nothing
 * (still-loads.js `opaque`), the statements every round repeats: them, in order, or null.
 * `fx`: what a call does (optimize/effects.js); `handled`: the function has a handler.
 */
export function stillRuns(loop, fx, handled) {
  const start = label(loop) ? 2 : 1
  // (a thrower's call, which a trap follows, is no work)
  const heavy = (s) => some(s, n => n[0] === 'loop' || n[0] === 'call' && fx().still(n[1]))
  // the statements ahead of the first that may leave the round
  let end = start
  while (end < loop.length && !leaves(loop[end], [])) end++
  let any = false
  for (let k = start; k < end && !any; k++) any = heavy(loop[k])
  if (!any) return null

  // each statement: the locals it reads, those it reads before it writes them, its writes, counted;
  // and of the round, the locals read before the round wrote them, the writes in all
  const list = [], round = new Set(), done = new Set(), total = new Map()
  for (let k = start; k < loop.length; k++) {
    const s = loop[k], reads = new Set(), writes = new Map(), open = new Set()
    let risky = false
    some(s, n => {
      const op = n[0]
      if (op === 'local.get') reads.add(n[1])
      else if (op === 'local.set' || op === 'local.tee') { writes.set(n[1], (writes.get(n[1]) ?? 0) + 1); total.set(n[1], (total.get(n[1]) ?? 0) + 1) }
      else if (THROWS.has(op) || op === 'call' && fx().throws(n[1])) risky = true
      return false
    })
    if (k < end) expose(s, new Set(), open)
    expose(s, done, round)
    list.push({ s, reads, writes, open, risky })
  }

  // the greatest set that may move: all of them, less those that may not beside the rest
  const lead = end - start, inside = new Array(list.length).fill(false)
  for (let k = 0; k < lead; k++) inside[k] = !(handled && list[k].risky)
  const count = new Map(), last = new Map()
  for (let again = true; again;) {
    again = false
    count.clear(); last.clear()
    for (let k = 0; k < lead; k++) if (inside[k]) for (const [x, n] of list[k].writes) { count.set(x, (count.get(x) ?? 0) + n); last.set(x, k) }
    // (a local the set writes that a statement that stays reads ahead of the set's last write of it)
    const early = new Set()
    let stuck = false
    for (let k = 0; k < lead; k++) {
      const it = list[k]
      if (!inside[k]) { for (const x of it.reads) if (last.get(x) > k) early.add(x); stuck ||= it.risky; continue }
      if (stuck) { inside[k] = false; again = true }
    }
    for (let k = 0; k < lead; k++) {
      if (!inside[k]) continue
      const { writes, open } = list[k]
      let ok = true
      for (const x of writes.keys()) if (round.has(x) || early.has(x) || count.get(x) !== total.get(x)) ok = false
      for (const x of open) if (total.has(x) && count.get(x) !== total.get(x)) ok = false
      if (!ok) { inside[k] = false; again = true }
    }
  }

  // of it, what holds a loop or a call, and what that needs: every write of the locals it names, and,
  // ahead of its last statement, one that reads a local it writes again later or that may throw
  const take = new Array(lead).fill(false), names = new Set(), mine = new Map()
  for (let k = 0; k < lead; k++) take[k] = inside[k] && heavy(list[k].s)
  if (!take.includes(true)) return null
  for (let again = true; again;) {
    again = false
    for (let k = 0; k < lead; k++) if (take[k]) {
      for (const x of list[k].reads) names.add(x)
      for (const x of list[k].writes.keys()) { names.add(x); if (!(mine.get(x) >= k)) mine.set(x, k) }
    }
    for (let k = 0; k < lead; k++) {
      if (take[k] || !inside[k]) continue
      let needed = list[k].risky && take.lastIndexOf(true) > k
      for (const x of list[k].writes.keys()) needed ||= names.has(x)
      for (const x of list[k].reads) needed ||= mine.get(x) > k
      if (needed) take[k] = again = true
    }
  }
  const out = []
  for (let k = lead - 1; k >= 0; k--) if (take[k]) { out.unshift(list[k].s); loop.splice(start + k, 1) }
  return out
}
