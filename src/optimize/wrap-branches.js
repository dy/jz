/**
 * A counter's wrap is a branch.
 *
 * A local a loop steps by a constant and takes back where the step reaches a bound,
 *
 *   ph += 37; if (ph >= 1024) ph -= 1024          p = p + 1 === M ? 0 : p + 1
 *
 * comes here as a select: the source's own conditional, or the one-armed `if`
 * the optimizer folded (watr's ifset, speed tier):
 *
 *   (local.set $x (select Z S C))        S the step, Z what the wrap leaves, C the step against the bound
 *
 * A select is taken every pass, so its compare and its choice stand on the path
 * the local carries from pass to pass: three operations where the step is one. A
 * local that only steps by a constant wraps on its own period, which a branch
 * predicts. So the statement becomes
 *
 *   (if (C, over (local.tee $x STEP)) (then (local.set $x Z)))
 *
 * the form `if (++p >= m) p -= m` already has, and the one ring-laps.js reads a
 * ring's step in. A table read by a phase stepped by 37 and wrapped at 1,024 ran
 * 0.76 ns an element as a select and 0.35 as a branch on an Apple M4, a delay
 * line's cursor under the ternary 0.76 and 0.51.
 *
 * Exact. A select evaluates its operands in order and takes one: the step is
 * teed in the first operand that holds it, and the rest read it back. The test
 * reads the step and a constant or a local the statement does not write, so
 * evaluating it first, with the step's tee inside it, leaves the same step in
 * the same local; Z reads only the step, constants and such locals, and is
 * evaluated where it is taken, with nothing to trap. A temporary the step was
 * kept in is still written, in the test.
 *
 * Only a local's own step by a constant. A value that takes in data (a clamp,
 * `x += d[i]; if (x > 255) x = 255`; a checksum's sum) wraps as its data will
 * and keeps its select, as does a recurrence that is no step (`crc & 1 ? … : …`).
 *
 * @module optimize/wrap-branches
 */
const isArr = Array.isArray
const constOf = (n) => isArr(n) && n[0] === 'i32.const' && n.length === 2 && Number.isInteger(Number(n[1])) ? Number(n[1]) | 0 : null
const getOf = (n, x) => isArr(n) && n[0] === 'local.get' && n[1] === x && n.length === 2
const tee = (n) => isArr(n) && n[0] === 'local.tee' && n.length === 3 && typeof n[1] === 'string' ? n : null
const has = (n, pred) => isArr(n) && (pred(n) || n.some(c => has(c, pred)))
// a comparison of words, and the one that holds where it fails
const NOT = new Map([['i32.eq', 'i32.ne'], ['i32.ne', 'i32.eq'], ['i32.lt_s', 'i32.ge_s'], ['i32.ge_s', 'i32.lt_s'], ['i32.lt_u', 'i32.ge_u'], ['i32.ge_u', 'i32.lt_u'],
  ['i32.gt_s', 'i32.le_s'], ['i32.le_s', 'i32.gt_s'], ['i32.gt_u', 'i32.le_u'], ['i32.le_u', 'i32.gt_u']])

/** `x` stepped by a constant: `x + c` either order, `x - c`, c no zero. */
const stepOf = (e, x) => {
  if (!isArr(e) || e.length !== 3 || (e[0] !== 'i32.add' && e[0] !== 'i32.sub')) return false
  const c = getOf(e[1], x) ? constOf(e[2]) : e[0] === 'i32.add' && getOf(e[2], x) ? constOf(e[1]) : null
  return c !== null && c !== 0
}

/**
 * The branch for `(local.set $x (select A B C))`, or null: the statements that take its place.
 * `lone(t)`: nothing but this statement reads local t.
 */
const branchOf = (s, lone) => {
  if (!isArr(s) || s[0] !== 'local.set' || s.length !== 3 || typeof s[1] !== 'string') return null
  const x = s[1], e = s[2]
  if (!isArr(e) || e[0] !== 'select' || e.length !== 4) return null
  const [, a, b, c] = e
  if (!isArr(c) || c.length !== 3 || !NOT.has(c[0])) return null
  // the step: teed once in the operand evaluated first that holds it (alone, or under an arithmetic of it and a
  // constant or a local), and read back after
  const under = (n) => tee(n) ?? (isArr(n) && n.length === 3 && (n[0] === 'i32.sub' || n[0] === 'i32.add') ? tee(n[1]) : null)
  const first = under(a), t = first ?? tee(b)
  if (!t || !stepOf(t[2], x)) return null
  const T = t[1], by = Math.abs(constOf(getOf(t[2][1], x) ? t[2][2] : t[2][1]))
  // (teed in the second operand: the first is evaluated before it, and may not read the step)
  if (!first && has(a, n => n[0] === 'local.get' && (n[1] === T || n[1] === x))) return null
  const read = (n) => n === t || getOf(n, T)
  const quiet = (n) => constOf(n) !== null || isArr(n) && n[0] === 'local.get' && n.length === 2 && n[1] !== x && n[1] !== T
  // the test: the step against a bound, either side for an equality
  const bound = read(c[1]) ? c[2] : (c[0] === 'i32.eq' || c[0] === 'i32.ne') && read(c[2]) ? c[1] : null
  if (!bound || !quiet(bound)) return null
  // one arm is the step, the other what the wrap leaves: a constant, a local, or the step and one of them added or subtracted
  const left = (n) => quiet(n) || isArr(n) && n.length === 3 && (n[0] === 'i32.sub' || n[0] === 'i32.add') && read(n[1]) && quiet(n[2])
  const wraps = read(b) && left(a), stays = read(a) && left(b)
  if (!wraps && !stays) return null
  const z = wraps ? a : b
  // How far the wrap takes the local back, where the constants say: the bound less a constant it leaves, or the
  // amount it adds or subtracts. A wrap no oftener than a pass in eight is the branch's to predict whatever its
  // period; where they do not say, a step of one (a ring's).
  const far = constOf(z) !== null ? (constOf(bound) !== null ? Math.abs(constOf(bound) - constOf(z)) : null) : quiet(z) ? null : constOf(z[2])
  if (far === null ? by !== 1 : by * 8 > Math.abs(far)) return null
  // the step into the local, through its temporary where something else reads it
  const step = T === x || lone(T) ? ['local.tee', x, t[2]] : ['local.tee', x, ['local.tee', T, t[2]]]
  const over = (n) => read(n) ? ['local.get', x] : isArr(n) ? n.map(over) : n
  // (the step first: an equality with the bound on the left reads the same either way round)
  const test = [wraps ? c[0] : NOT.get(c[0]), step, read(c[1]) ? c[2] : c[1]]
  return ['if', test, ['then', ['local.set', x, over(z)]]]
}

/** Rewrite the wraps of function `fn`. */
const rewriteFunc = (fn) => {
  const gets = new Map()
  const count = (n) => { if (!isArr(n)) return; if (n[0] === 'local.get' && typeof n[1] === 'string') gets.set(n[1], (gets.get(n[1]) ?? 0) + 1); for (const c of n) count(c) }
  count(fn)
  const visit = (n) => {
    if (!isArr(n)) return
    for (let j = 1; j < n.length; j++) {
      const s = n[j]
      if (!isArr(s)) continue
      visit(s)
      let mine = 0
      const lone = (t) => { mine = 0; const own = (m) => { if (!isArr(m)) return; if (m[0] === 'local.get' && m[1] === t) mine++; for (const c of m) own(c) }; own(s); return gets.get(t) === mine }
      const out = branchOf(s, lone)
      if (out) n[j] = out
    }
  }
  visit(fn)
}

/** Take each counter's wrap of `ast` (a module) as a branch. */
export function branchWraps(ast) {
  if (!isArr(ast)) return ast
  for (const fn of ast) if (isArr(fn) && fn[0] === 'func') rewriteFunc(fn)
  return ast
}
