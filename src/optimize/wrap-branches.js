/**
 * A counter's wrap, and a phase's, is a branch.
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
 * A phase is the same local with another step: an oscillator's `ph += dph; if
 * (ph >= 1) ph -= 1`, a resampler's position stepped by a ratio. The amount is
 * no constant, but the loop leaves it alone, and the bound and what the wrap
 * takes off with it (a constant, a constant global, a local or a global the
 * loop does not write), so the wrap comes on the phase's own period too. Words
 * and floats alike; a float's test where the select kept the step under it is
 * the branch where the test fails, which a NaN does. The bench's synth, a sine
 * of such a phase through a biquad, ran 0.84 of its time on an Apple M4.
 *
 * Only a local's own step. A value that takes in data (a clamp, `x += d[i]; if
 * (x > 255) x = 255`; a checksum's sum; a step by an amount the loop writes)
 * wraps as its data will and keeps its select, as does a recurrence that is no
 * step (`crc & 1 ? … : …`) and a choice between two values the loop moves (a
 * least, a most: `if (ins < m) m = ins`), which no branch predicts.
 *
 * An index's fold is a branch too. A value a loop folds back into a range and then
 * reads an element at,
 *
 *   xx = x + kx[k]; if (xx < 0) xx += W; else if (xx >= W) xx -= W; … a[yy * W + xx]
 *
 * is tested against the edge of what it indexes: a neighbourhood's wrap on a torus, a
 * position's on a ring. Such a test holds as a bound check fails, at the edges, and
 * the select the one-armed test became runs its arm every pass: the add, the test and
 * the choice, for each coordinate of each read. So `(local.set $v (select Z $v C))`,
 * alone or as the arm of a conditional that sets `$v`, is `(if C (then (local.set $v
 * Z)))` where C tests `$v` against a constant or what the loop leaves alone, Z is
 * `$v` and such a value added or subtracted, and `$v` reaches the address of a load
 * or a store of the loop. A gather over a torus ran 0.72 of its time on an EPYC 9V45
 * (bench/_loops/fold.mjs), lenia's frame 0.88 on a Xeon 6975P-C. A value held at a
 * bound (a clamp at a border, a table index held to its table) is a select with
 * nothing to compute and stays one (1.14 as branches there); so does a least or a
 * most, which compares two values the loop moves, and a fold of a value that indexes
 * nothing.
 *
 * @module optimize/wrap-branches
 */
import { wordOf } from './address.js'
const isArr = Array.isArray
const CONSTS = new Set(['i32.const', 'f64.const', 'f32.const'])
const ADD = new Set(['i32.add', 'f64.add', 'f32.add']), SUB = new Set(['i32.sub', 'f64.sub', 'f32.sub'])
const getOf = (n, x) => isArr(n) && n[0] === 'local.get' && n[1] === x && n.length === 2
const tee = (n) => isArr(n) && n[0] === 'local.tee' && n.length === 3 && typeof n[1] === 'string' ? n : null
const has = (n, pred) => isArr(n) && (pred(n) || n.some(c => has(c, pred)))
// a comparison of words and the one that holds where it fails; a comparison of floats, which has none (a NaN fails both)
const NOT = new Map([['i32.eq', 'i32.ne'], ['i32.ne', 'i32.eq'], ['i32.lt_s', 'i32.ge_s'], ['i32.ge_s', 'i32.lt_s'], ['i32.lt_u', 'i32.ge_u'], ['i32.ge_u', 'i32.lt_u'],
  ['i32.gt_s', 'i32.le_s'], ['i32.le_s', 'i32.gt_s'], ['i32.gt_u', 'i32.le_u'], ['i32.le_u', 'i32.gt_u']])
const FLOAT_TESTS = new Set(['f64.lt', 'f64.le', 'f64.gt', 'f64.ge', 'f32.lt', 'f32.le', 'f32.gt', 'f32.ge'])

/** What `x` is stepped by in `e` (`x + c` either order, `x - c`), or null. */
const stepBy = (e, x) => !isArr(e) || e.length !== 3 || !(ADD.has(e[0]) || SUB.has(e[0])) ? null
  : getOf(e[1], x) ? e[2] : ADD.has(e[0]) && getOf(e[2], x) ? e[1] : null

/**
 * The branch for `(local.set $x (select A B C))`, or null: the statements that take its place.
 * `lone(t)`: nothing but this statement reads local t. `still(n)`: the loop around the statement leaves
 * what `n` reads alone (a constant, a constant global, a local or a global it does not write).
 */
const branchOf = (s, lone, still) => {
  if (!isArr(s) || s[0] !== 'local.set' || s.length !== 3 || typeof s[1] !== 'string') return null
  const x = s[1], e = s[2]
  if (!isArr(e) || e[0] !== 'select' || e.length !== 4) return null
  const [, a, b, c] = e
  if (!isArr(c) || c.length !== 3 || !(NOT.has(c[0]) || FLOAT_TESTS.has(c[0]))) return null
  // the step: teed once in the operand evaluated first that holds it (alone, or under an arithmetic of it and a
  // constant or a local), and read back after
  const under = (n) => tee(n) ?? (isArr(n) && n.length === 3 && (SUB.has(n[0]) || ADD.has(n[0])) ? tee(n[1]) : null)
  const first = under(a), t = first ?? tee(b)
  const amount = t && stepBy(t[2], x)
  if (!amount) return null
  const T = t[1]
  // (teed in the second operand: the first is evaluated before it, and may not read the step)
  if (!first && has(a, n => n[0] === 'local.get' && (n[1] === T || n[1] === x))) return null
  const read = (n) => n === t || getOf(n, T)
  const quiet = (n) => isArr(n) && n.length === 2 && (CONSTS.has(n[0]) || n[0] === 'global.get' || n[0] === 'local.get' && n[1] !== x && n[1] !== T)
  // the test: the step against a bound, either side for an equality
  const bound = read(c[1]) ? c[2] : (c[0] === 'i32.eq' || c[0] === 'i32.ne') && read(c[2]) ? c[1] : null
  if (!bound || !quiet(bound)) return null
  // one arm is the step, the other what the wrap leaves: a constant, a local, or the step and one of them added or subtracted
  const left = (n) => quiet(n) || isArr(n) && n.length === 3 && (SUB.has(n[0]) || ADD.has(n[0])) && read(n[1]) && quiet(n[2])
  const wraps = read(b) && left(a), stays = read(a) && left(b)
  if (!wraps && !stays) return null
  const z = wraps ? a : b
  const by = wordOf(amount) === null ? null : Math.abs(wordOf(amount))
  if (by !== null) {
    // A word stepped by a constant. How far the wrap takes it back, where the constants say: the bound less a
    // constant it leaves, or the amount it adds or subtracts. A wrap no oftener than a pass in eight is the
    // branch's to predict whatever its period; where they do not say, a step of one (a ring's).
    const far = wordOf(z) !== null ? (wordOf(bound) !== null ? Math.abs(wordOf(bound) - wordOf(z)) : null) : quiet(z) ? null : wordOf(z[2])
    if (far === null ? by !== 1 : by * 8 > Math.abs(far)) return null
  // A phase: stepped by an amount, wrapped at a bound and by an amount, each of which its loop leaves alone
  // (`ph += dph; if (ph >= 1) ph -= 1`). It wraps on its own period, as the word does.
  } else if (!still || !still(amount) || !still(bound) || !(quiet(z) ? still(z) : still(z[2]))) return null
  // the step into the local, through its temporary where something else reads it
  const step = T === x || lone(T) ? ['local.tee', x, t[2]] : ['local.tee', x, ['local.tee', T, t[2]]]
  const over = (n) => read(n) ? ['local.get', x] : isArr(n) ? n.map(over) : n
  // (the step first: an equality with the bound on the left reads the same either way round)
  const holds = [c[0], step, read(c[1]) ? c[2] : c[1]]
  const test = wraps ? holds : NOT.has(c[0]) ? [NOT.get(c[0]), holds[1], holds[2]] : ['i32.eqz', holds]
  return ['if', test, ['then', ['local.set', x, over(z)]]]
}

const LOADS = new Set(['i32.load', 'i64.load', 'f32.load', 'f64.load', 'i32.load8_s', 'i32.load8_u', 'i32.load16_s', 'i32.load16_u',
  'i64.load8_s', 'i64.load8_u', 'i64.load16_s', 'i64.load16_u', 'i64.load32_s', 'i64.load32_u', 'v128.load'])
const STORES = new Set(['i32.store', 'i64.store', 'f32.store', 'f64.store', 'i32.store8', 'i32.store16', 'i64.store8', 'i64.store16', 'i64.store32', 'v128.store'])
const TESTS = new Set([...NOT.keys(), ...FLOAT_TESTS, 'i64.lt_s', 'i64.ge_s', 'i64.gt_s', 'i64.le_s', 'i64.lt_u', 'i64.ge_u', 'i64.gt_u', 'i64.le_u', 'i64.eq', 'i64.ne', 'f64.eq', 'f64.ne'])
const FOLD_ADD = new Set([...ADD, 'i64.add']), FOLD_SUB = new Set([...SUB, 'i64.sub'])
const WIDENS = new Set(['i64.extend_i32_s', 'i64.extend_i32_u', 'f64.convert_i32_s', 'f64.convert_i32_u', 'f64.convert_i64_s', 'f64.promote_f32', 'i32.wrap_i64'])

/** The locals of `loop` that reach an address: read in the address of a load or a store of it, or in what a local so read is set to. */
const indexesOf = (loop) => {
  const idx = new Set(), sets = []
  const reads = (n, into) => { if (!isArr(n)) return; if (n[0] === 'local.get' && typeof n[1] === 'string') into.add(n[1]); for (const c of n) reads(c, into) }
  const walk = (n) => {
    if (!isArr(n)) return
    if (LOADS.has(n[0]) || STORES.has(n[0])) { let i = 1; while (typeof n[i] === 'string') i++; reads(n[i], idx) }
    else if ((n[0] === 'local.set' || n[0] === 'local.tee') && typeof n[1] === 'string' && n.length === 3) sets.push(n)
    for (const c of n) walk(c)
  }
  walk(loop)
  for (let grew = true; grew;) {
    grew = false
    for (const s of sets) if (idx.has(s[1])) { const k = idx.size; reads(s[2], idx); if (idx.size > k) grew = true }
  }
  return idx
}

/**
 * The branches for `(local.set $v E)` where E folds `$v` into a range by selects, or null. `still(n)`: the loop
 * leaves `n` alone. A select of the fold's own value and what the fold leaves, under a test of the value against
 * a bound, is an `if` that sets the local; a conditional whose arms are such folds (or the value, or any value)
 * keeps its test and sets the local in each arm.
 */
const foldOf = (s, still) => {
  const v = s[1]
  let folds = 0
  const mine = (n) => getOf(n, v)
  // (a bound, or one widened or converted: the wide form of a word the loop leaves alone)
  const bound = (n) => isArr(n) && n.length === 2 && (CONSTS.has(n[0]) || n[0] === 'i64.const' || still(n) || WIDENS.has(n[0]) && isArr(n[1]) && n[1].length === 2 && still(n[1]))
  // what the fold leaves: the value and a bound added or subtracted. (A value held at a bound, a clamp, is a
  // select with nothing to compute, and stays one: a stencil held at its border ran 1.14 as branches.)
  const left = (n) => isArr(n) && n.length === 3 && (FOLD_ADD.has(n[0]) && (mine(n[1]) && bound(n[2]) || mine(n[2]) && bound(n[1])) || FOLD_SUB.has(n[0]) && mine(n[1]) && bound(n[2]))
  const test = (c) => isArr(c) && c.length === 3 && TESTS.has(c[0]) && (mine(c[1]) && bound(c[2]) || mine(c[2]) && bound(c[1]))
  // the statements that set `v` to `e`, [] where `e` is `v`; null where `e` holds no fold
  const into = (e, top) => {
    if (mine(e)) return top ? null : []
    if (isArr(e) && e[0] === 'select' && e.length === 4 && test(e[3])) {
      const [, a, b, c] = e
      if (mine(b) && left(a)) { folds++; return [['if', c, ['then', ['local.set', v, a]]]] }
      if (mine(a) && left(b)) { folds++; return [['if', ['i32.eqz', c], ['then', ['local.set', v, b]]]] }
    }
    if (isArr(e) && e[0] === 'if' && e.length === 5 && isArr(e[1]) && e[1][0] === 'result' && isArr(e[3]) && e[3][0] === 'then' && e[3].length === 2 &&
      isArr(e[4]) && e[4][0] === 'else' && e[4].length === 2) {
      const was = folds
      const t = into(e[3][1], false) ?? [['local.set', v, e[3][1]]], f = into(e[4][1], false) ?? [['local.set', v, e[4][1]]]
      if (folds === was) return null
      return [f.length ? ['if', e[2], ['then', ...t], ['else', ...f]] : ['if', e[2], ['then', ...t]]]
    }
    return null
  }
  const out = into(s[2], true)
  return out && folds ? out : null
}

/** Rewrite the wraps of function `fn`; `fixed`, the module's globals that are constants. */
const rewriteFunc = (fn, fixed) => {
  const gets = new Map()
  const count = (n) => { if (!isArr(n)) return; if (n[0] === 'local.get' && typeof n[1] === 'string') gets.set(n[1], (gets.get(n[1]) ?? 0) + 1); for (const c of n) count(c) }
  count(fn)
  // what a loop writes: its locals, its globals, and any global where it calls
  const writesOf = (loop) => {
    const w = { locals: new Set(), globals: new Set(), calls: false }
    const walk = (n) => {
      if (!isArr(n)) return
      if (n[0] === 'local.set' || n[0] === 'local.tee') w.locals.add(n[1])
      else if (n[0] === 'global.set') w.globals.add(n[1])
      else if (n[0] === 'call' || n[0] === 'call_indirect' || n[0] === 'call_ref' || n[0] === 'return_call') w.calls = true
      for (const c of n) walk(c)
    }
    walk(loop)
    return w
  }
  const visit = (n, w) => {
    if (!isArr(n)) return
    if (n[0] === 'loop') { w = writesOf(n); w.loop = n }
    const still = w && ((m) => isArr(m) && m.length === 2 && (CONSTS.has(m[0]) || m[0] === 'local.get' && !w.locals.has(m[1]) ||
      m[0] === 'global.get' && (fixed.has(m[1]) || !w.calls && !w.globals.has(m[1]))))
    for (let j = 1; j < n.length; j++) {
      const s = n[j]
      if (!isArr(s)) continue
      visit(s, w)
      let mine = 0
      const lone = (t) => { mine = 0; const own = (m) => { if (!isArr(m)) return; if (m[0] === 'local.get' && m[1] === t) mine++; for (const c of m) own(c) }; own(s); return gets.get(t) === mine }
      const out = branchOf(s, lone, still)
      if (out) { n[j] = out; continue }
      // an index's fold: a local the loop reads an element at, set from selects of itself
      if (!w || s[0] !== 'local.set' || s.length !== 3 || typeof s[1] !== 'string' || !has(s[2], m => m[0] === 'select')) continue
      const fold = foldOf(s, still)
      if (!fold || !(w.indexes ??= indexesOf(w.loop)).has(s[1])) continue
      n.splice(j, 1, ...fold)
      j += fold.length - 1
    }
  }
  visit(fn, null)
}

/** Take each counter's and each phase's wrap of `ast` (a module) as a branch. */
export function branchWraps(ast) {
  if (!isArr(ast)) return ast
  const fixed = new Set()
  for (const g of ast) if (isArr(g) && g[0] === 'global' && typeof g[1] === 'string' && !g.some(c => isArr(c) && c[0] === 'mut')) fixed.add(g[1])
  for (const fn of ast) if (isArr(fn) && fn[0] === 'func') rewriteFunc(fn, fixed)
  return ast
}
