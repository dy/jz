/**
 * A test a loop's own steps decide is a branch.
 *
 * A conditional update that rarely holds, an oscillator's wrap, a triangle's turn,
 * a bounce, a counter's reset,
 *
 *   ph += 0.0137; if (ph >= 1) ph -= 1        x += vx * 0.01; if (x > 1 || x < 0) vx = -vx
 *
 * comes here as a select: the source's own conditional, or the one-armed `if` the
 * optimizer folded (watr's ifset). A select is taken every pass, so its compare and
 * its choice stand on the path the local carries from pass to pass: three operations
 * where the step is one. A branch the predictor gets right leaves the step alone on
 * that path. A table read by a phase stepped by 37 and wrapped at 1,024 ran 0.76 ns
 * an element as a select and 0.35 as a branch on an Apple M4, a delay line's cursor
 * under the ternary 0.76 and 0.51; an oscillator's phase, a triangle and a bounce ran
 * 2.8, 2 and 3.8 times Node's time as selects on an Apple M4 Max, 0.9, 0.85 and 0.6 as
 * branches (bench/_loops/steps.mjs holds them).
 *
 * Which test a predictor gets right: one the loop's own steps decide, and not its
 * data. A local of a loop is REGULAR when each write of it in the loop is
 *
 *   - a step, `v = v ± a`, by an amount `a` of regular locals and what the loop
 *     leaves alone (a constant, a constant global, a local or a global it does not
 *     write), with no load and no call;
 *   - or stands under a regular test, a choice whose other way leaves `v` as it is
 *     or steps it (the wrap, the flip: any such value, `v` itself among it);
 *   - or is such a value with no `v` in it (a temporary the step was kept in),
 *
 * and a REGULAR TEST is a value of regular locals and what the loop leaves alone.
 * The two are one fixpoint: `x` steps by `vx`, and `vx` is written only under a test
 * of `x`. The amounts and values each write depends on must reach no local back
 * (`regularOf`): a local multiplied into itself, `x = x * a + c` (a checksum, an
 * LCG's seed, `crc & 1 ? … : …`: a choice whose every way moves it), feeds on its
 * own value and its tests are the data's; so are those of a value that takes in
 * data (a clamp of `x += d[i]`; a least, a most of what the data holds, `if (ins <
 * m) m = ins`). They keep their selects.
 *
 * A regular value is a place on a line, or on a circle: sums and differences, a
 * scale, a shift, a mask or a modulo by what the loop leaves alone, float
 * arithmetic, tests and their `and` and `or`. Two words the loop moves mixed by any
 * other operator (`t ^ t >>> 15`, a product of two), or one rotated or its bits
 * counted, is a pattern of bits, and a test of it is the data's whatever steps it
 * came from: a counter put through two rounds of a mixer (a stateless generator's
 * draw, a hash) flips a coin. As branches a flip, a count and a choice of two values
 * under such a draw ran 18 ms for three million passes on an Apple M4 Max where the
 * selects ran 3.1, 2.4 and 2.0; one round, a product's bit, is a rotation's coding,
 * which the predictor holds (0.17 of the select's time, bench/_loops/steps.mjs).
 *
 * Then a select of a loop whose test is regular is a branch, wherever it stands
 * (`branchOf`): `(if (result t) C (then A) (else B))` in its place, and the statement
 * `(local.set $x (select A (local.get $x) C))` the one-armed `(if C (then (local.set
 * $x A)))` (`settle`). Exact: a select runs A, B and C in turn and takes one; the
 * branch runs C, then the arm taken. So each arm is calm (no load, no call, no trap,
 * no write) and reads nothing the test writes, but for one write, the step teed in
 * an arm: it moves into the test, at the test's first read of its local (no write
 * of the test ahead of it, none of that local after it), nothing run before it in
 * the select reads that local, and the arm reads it back. Where an arm reads the
 * step back and the statement sets another local, that local takes the step in the
 * test (a temporary something else reads is still written there) and the arm is the
 * local as it is. A float's test where the select kept the step under it is the
 * branch where the test fails, which a NaN does. A site that is none of these is
 * left as it was.
 *
 * And a test of the data is a select (`selectOf`). watr leaves a conditional of two
 * small values a branch where its test writes a local the values read, a select
 * running its test last:
 *
 *   let j = (v[i] * 255) | 0; if (j < 0) j = 0; else if (j > 255) j = 255; … lut[j]
 *
 * is `(if (result i32) (i32.lt_s (local.tee $j X) 0) (then 0) (else (select 255 $j
 * …)))`, the lower bound a branch the data decides and the upper a select. The write
 * moves to the values' first read of the local, which the select runs before its
 * test, and the conditional is the select the rest of a clamp is. On data that leaves
 * the table one read in four the lookup ran 0.49 to 0.93 of its time on four x64
 * processors and 0.74 to 0.87 on an Apple M4, and on data that never leaves it 1.01 to
 * 1.19 (bench/_loops/fold.mjs).
 *
 * A word stepped by constants wraps as the constants say (`often`): a wrap no
 * oftener than a pass in eight is the branch's to predict whatever its period; where
 * they do not say, a step of one (a ring's). Oftener, the select stays.
 *
 * Bytes: the one-armed form costs none (an `if`, its block type and its `end` where the
 * select and the read of the local stood); the branch in place of a value three a site
 * (`if`, its type, `else` and `end` where the select stood): an oscillator's phase in
 * four rounds and the loop after them, fifteen. The size tier keeps its selects
 * (`branchWraps: false`).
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
import { TESTS, scalarOp, traps } from './op-sets.js'
const isArr = Array.isArray
const CONSTS = new Set(['i32.const', 'f64.const', 'f32.const'])
const ADD = new Set(['i32.add', 'i64.add', 'f64.add', 'f32.add']), SUB = new Set(['i32.sub', 'i64.sub', 'f64.sub', 'f32.sub'])
const getOf = (n, x) => isArr(n) && n[0] === 'local.get' && n[1] === x && n.length === 2
const tee = (n) => isArr(n) && n[0] === 'local.tee' && n.length === 3 && typeof n[1] === 'string' ? n : null
const has = (n, pred) => isArr(n) && (pred(n) || n.some(c => has(c, pred)))
const getsIn = (n, into) => { if (!isArr(n)) return into; if (n[0] === 'local.get' && typeof n[1] === 'string') into.add(n[1]); for (let i = 1; i < n.length; i++) getsIn(n[i], into); return into }
// a comparison of words and the one that holds where it fails (a comparison of floats has none: a NaN fails both)
// The word operators that mix the bits of two words (any but a sum, a difference and a test), and those that turn or count one's
const MIX = new Set(), TURNS = new Set(), LOGIC = new Set(['i32.and', 'i32.or', 'i32.xor'])
for (const t of ['i32.', 'i64.']) {
  for (const o of ['and', 'or', 'xor', 'mul', 'shl', 'shr_s', 'shr_u', 'rem_s', 'rem_u', 'div_s', 'div_u']) MIX.add(t + o)
  for (const o of ['rotl', 'rotr', 'popcnt', 'clz', 'ctz']) TURNS.add(t + o)
}
const NOT = new Map([['i32.eq', 'i32.ne'], ['i32.ne', 'i32.eq'], ['i32.lt_s', 'i32.ge_s'], ['i32.ge_s', 'i32.lt_s'], ['i32.lt_u', 'i32.ge_u'], ['i32.ge_u', 'i32.lt_u'],
  ['i32.gt_s', 'i32.le_s'], ['i32.le_s', 'i32.gt_s'], ['i32.gt_u', 'i32.le_u'], ['i32.le_u', 'i32.gt_u']])

/** A choice, `(select A B C)` or `(if (result t) C (then A) (else B))`: [C, A, B], or null. */
const choiceOf = (n) => !isArr(n) ? null : n[0] === 'select' && n.length === 4 ? [n[3], n[1], n[2]]
  : n[0] === 'if' && n.length === 5 && isArr(n[1]) && n[1][0] === 'result' && isArr(n[3]) && n[3][0] === 'then' && n[3].length === 2 &&
    isArr(n[4]) && n[4][0] === 'else' && n[4].length === 2 ? [n[2], n[3][1], n[4][1]] : null

/** An `if`'s test and arms, [C, then, else or null], or null. */
const ifParts = (n) => {
  let i = 1
  while (typeof n[i] === 'string' || isArr(n[i]) && (n[i][0] === 'result' || n[i][0] === 'param' || n[i][0] === 'type')) i++
  return isArr(n[i + 1]) && n[i + 1][0] === 'then' ? [n[i], n[i + 1], isArr(n[i + 2]) && n[i + 2][0] === 'else' ? n[i + 2] : null] : null
}

/**
 * How a write moves `v` to `e`. Through the choices in `e` and the temporaries teed in it, each value it may take
 * is `v` as it is, a step of `v` (its amount into `steps`) or another value (into `others`); `held` where one is
 * `v` or a step of it, the other ways a choice's tests decide.
 */
const movesOf = (e, v) => {
  const env = new Map(), seen = new Set(), m = { steps: [], others: [], held: false }
  const tees = (n) => { if (!isArr(n)) return; for (let i = 1; i < n.length; i++) tees(n[i]); if (tee(n)) env.set(n[1], n[2]) }
  const go = (n) => {
    if (tee(n)) { go(n[2]); env.set(n[1], n[2]); return }
    if (isArr(n) && n[0] === 'local.get' && n[1] !== v && env.has(n[1]) && !seen.has(n[1])) { seen.add(n[1]); go(env.get(n[1])); seen.delete(n[1]); return }
    const ch = choiceOf(n)
    if (ch) { if (n[0] === 'if') tees(ch[0]); go(ch[1]); go(ch[2]); return }
    tees(n)
    const step = isArr(n) && n.length === 3 && (ADD.has(n[0]) || SUB.has(n[0])) ? (getOf(n[1], v) ? n[2] : ADD.has(n[0]) && getOf(n[2], v) ? n[1] : null) : null
    if (step) { m.held = true; m.steps.push(step) } else if (getOf(n, v)) m.held = true; else m.others.push(n)
  }
  go(e)
  return m
}

/**
 * The regular locals of `loop` (the header's), and how far each word is stepped a pass where every step is by
 * a constant (null where one is not). `w`: what the loop writes; `fixedGlobal(g)`: the loop leaves global g alone.
 */
const regularOf = (loop, w, fixedGlobal) => {
  // a pattern of bits: two words the loop moves mixed (`t ^ t >>> 15`, a product of two), one turned or counted;
  // the `and`, `or` of two tests is the tests' own
  const truth = (n) => isArr(n) && (TESTS.has(n[0]) || LOGIC.has(n[0]) && n.length === 3 && truth(n[1]) && truth(n[2]))
  const moved = (n) => has(n, m => (m[0] === 'local.get' || m[0] === 'local.tee') && w.locals.has(m[1]))
  const mixes = (n) => TURNS.has(n[0]) ? moved(n[1]) : MIX.has(n[0]) && n.length === 3 && moved(n[1]) && moved(n[2]) && !truth(n)
  // a value of registers: constants, locals, globals the loop leaves alone, the scalar operators but a load and but
  // a pattern of bits, choices of them
  const plain = (n) => {
    if (!isArr(n)) return true
    if (n[0] === 'global.get') return fixedGlobal(n[1])
    if (n[0] === 'local.tee') return plain(n[2])
    if (mixes(n)) return false
    const ch = n[0] === 'if' ? choiceOf(n) : null
    if (ch) return plain(ch[0]) && plain(ch[1]) && plain(ch[2])
    return scalarOp(n[0], false) && n.every((c, i) => i === 0 || plain(c))
  }
  // each write: [local, value, the tests of the `if`s it stands under that have a way past it]
  const writes = []
  const walk = (n, under) => {
    if (!isArr(n)) return
    if ((n[0] === 'local.set' || n[0] === 'local.tee') && n.length === 3 && typeof n[1] === 'string') writes.push([n[1], n[2], under])
    const p = n[0] === 'if' ? ifParts(n) : null
    if (p) {
      walk(p[0], under)
      // (a local both arms set at their top is set either way: no test is over it)
      const top = (arm) => new Set(arm.filter(s => isArr(s) && (s[0] === 'local.set' || s[0] === 'local.tee')).map(s => s[1]))
      const els = p[2] ? top(p[2]) : new Set()
      const over = [...under, [p[0], new Set([...top(p[1])].filter(x => els.has(x)))]]
      walk(p[1], over)
      if (p[2]) walk(p[2], over)
      return
    }
    for (let i = 1; i < n.length; i++) walk(n[i], under)
  }
  for (let i = 1; i < loop.length; i++) walk(loop[i], [])
  // what each local's writes read, depend on, and step by; and the locals a write of which takes in data
  const data = new Set(), reads = new Map(), deps = new Map(), by = new Map()
  const add = (m, v, from) => { const s = m.get(v) ?? m.set(v, new Set()).get(v); for (const u of from) s.add(u) }
  for (const [v, e, under] of writes) {
    const tests = under.map(g => g[0])
    if (!plain(e) || !tests.every(plain)) data.add(v)
    const r = getsIn(e, new Set())
    for (const c of tests) getsIn(c, r)
    add(reads, v, r)
    const m = movesOf(e, v)
    for (const a of m.steps) { const k = wordOf(a), was = by.get(v); by.set(v, k === null || was === null ? null : Math.max(was ?? 0, Math.abs(k))) }
    // (under a test with a way past it, the write is the test's; a choice that may leave v or step it hangs on
    // the steps' amounts; any other write on what it reads)
    const guarded = under.some(g => !g[1].has(v))
    const d = guarded ? new Set() : m.held ? new Set() : r
    if (!guarded && m.held) for (const a of m.steps) getsIn(a, d)
    add(deps, v, d)
  }
  // a local whose writes depend on its own value, through itself or other locals of the loop, is no step's: it
  // is grounded where all it depends on is (Kahn's order), and what is not grounded feeds on itself
  const users = new Map(), left = new Map(), queue = []
  for (const v of w.locals) {
    let k = 0
    for (const u of deps.get(v) ?? []) if (w.locals.has(u)) { k++; (users.get(u) ?? users.set(u, []).get(u)).push(v) }
    left.set(v, k)
    if (!k) queue.push(v)
  }
  const ground = new Set(queue)
  while (queue.length) for (const v of users.get(queue.pop()) ?? []) { const k = left.get(v) - 1; left.set(v, k); if (!k) { ground.add(v); queue.push(v) } }
  // what is not regular: what takes in data or feeds on itself, and what a write of reads it
  const off = new Set(data), readers = new Map()
  for (const v of w.locals) if (!ground.has(v)) off.add(v)
  for (const [v, r] of reads) for (const u of r) if (w.locals.has(u)) (readers.get(u) ?? readers.set(u, []).get(u)).push(v)
  const out = [...off]
  while (out.length) for (const v of readers.get(out.pop()) ?? []) if (!off.has(v)) { off.add(v); out.push(v) }
  const regular = (c) => plain(c) && [...getsIn(c, new Set())].every(u => !off.has(u))
  return { regular, by }
}

/** The type of value `n`: a local's, a global's, a comparison's word, an operator's, or null. */
const typeOf = (n, types, gtypes) => {
  if (!isArr(n) || typeof n[0] !== 'string') return null
  if (n[0] === 'local.get' || n[0] === 'local.tee') return types.get(n[1]) ?? null
  if (n[0] === 'global.get') return gtypes.get(n[1]) ?? null
  if (n[0] === 'select') return typeOf(n[1], types, gtypes) ?? typeOf(n[2], types, gtypes)
  if (TESTS.has(n[0])) return 'i32'
  const t = n[0].slice(0, 3)
  return n[0][3] === '.' && (t === 'i32' || t === 'i64' || t === 'f32' || t === 'f64') ? t : null
}

/**
 * `(select A B C)` as `(if (result t) C' (then A') (else B'))`, the step teed in an arm moved into C', or null where
 * that is not the same program (the header's terms). C is a regular test: it writes nothing but locals. Returns
 * [the branch, the step moved or null].
 */
const branchOf = (sel, t) => {
  const [, a, b, c] = sel
  const tees = []
  const calm = (n) => {
    if (!isArr(n)) return true
    if (n[0] !== 'local.tee') return scalarOp(n[0], false) && !traps(n) && n.every((x, i) => i === 0 || calm(x))
    tees.push(n)
    return calm(n[2])
  }
  if (!calm(a) || !calm(b) || tees.length > 1) return null
  const step = tees[0] ?? null
  let test = c, yes = a, no = b
  if (step) {
    const s = step[1]
    // (nothing the select runs before the step reads its local)
    let past = false, early = false
    const before = (n) => { if (past || !isArr(n)) return; if (n === step) { past = true; return } if (getOf(n, s)) early = true; for (let i = 1; i < n.length; i++) before(n[i]) }
    before(a); before(b)
    // (the test's first read of it, no write of the test ahead of it, none of the local after, no choice over it)
    let at = null, ahead = false
    const find = (n) => { if (at || !isArr(n)) return; if (getOf(n, s)) { at = n; return } if (n[0] === 'local.tee' || n[0] === 'if') ahead = true; for (let i = 1; i < n.length; i++) find(n[i]) }
    find(c)
    if (early || !at || ahead || has(c, n => n[0] === 'local.tee' && n[1] === s)) return null
    const swap = (n, from, to) => n === from ? to : isArr(n) ? n.map(x => swap(x, from, to)) : n
    test = swap(c, at, step); yes = swap(a, step, ['local.get', s]); no = swap(b, step, ['local.get', s])
  }
  // (the arms read nothing the test writes but the step)
  const wrote = new Set()
  const writes = (n) => { if (!isArr(n)) return; if (tee(n) && n !== step) wrote.add(n[1]); for (let i = 1; i < n.length; i++) writes(n[i]) }
  writes(c)
  const reads = (n) => has(n, m => m[0] === 'local.get' && wrote.has(m[1]))
  if (reads(yes) || reads(no)) return null
  return [['if', ['result', t], test, ['then', yes], ['else', no]], step]
}

const GLOBAL_WRITES = new Set(['global.set', 'call', 'call_indirect', 'call_ref'])
const nodes = (n) => { if (!isArr(n)) return 0; let k = 1; for (let i = 1; i < n.length; i++) k += nodes(n[i]); return k }
// (what a select may run whether or not it is chosen: at most this many operators, none that traps, reads memory or writes)
const SPECULATED = 6
const idle = (n) => !isArr(n) || n[0] !== 'local.tee' && scalarOp(n[0], false) && !traps(n) && n.every((x, i) => i === 0 || idle(x))

/**
 * `(if (result t) C (then A) (else B))` as `(select A' B' C')`, or null: C's first evaluation is a write of a local
 * the arms read (what kept the conditional a branch), and the write moves to the arms' first read of it. A select
 * runs A, B and C in turn where the branch ran C and one arm: the arms are idle and small, and but for that local
 * they read nothing C writes.
 */
const selectOf = (n) => {
  const [c, a, b] = choiceOf(n), t = n[1][1]
  if (n[1].length !== 2 || t !== 'i32' && t !== 'i64' && t !== 'f32' && t !== 'f64') return null
  if (!idle(a) || !idle(b) || nodes(a) > SPECULATED || nodes(b) > SPECULATED) return null
  // (operands run left to right: down the first operands of C's operators, what runs before the write is inside it)
  let step = c
  while (isArr(step) && !tee(step)) step = scalarOp(step[0]) ? step[1] : null
  if (!tee(step)) return null
  const s = step[1], wrote = new Set()
  let globals = false, again = false
  const writes = (m, inside) => {
    if (!isArr(m)) return
    if (m !== step && (m[0] === 'local.set' || m[0] === 'local.tee')) { if (m[1] === s && !inside) again = true; wrote.add(m[1]) }
    else if (GLOBAL_WRITES.has(m[0])) globals = true
    for (let i = 1; i < m.length; i++) writes(m[i], inside || m === step)
  }
  writes(c, false)
  wrote.delete(s)
  const arms = ['block', a, b]
  if (again || has(arms, m => m[0] === 'local.get' && wrote.has(m[1]) || globals && m[0] === 'global.get')) return null
  // (the first read of the local, A's then B's, takes the write)
  let at = null
  const first = (m) => { if (at || !isArr(m)) return; if (getOf(m, s)) { at = m; return } for (let i = 1; i < m.length; i++) first(m[i]) }
  first(a); first(b)
  if (!at) return null
  const swap = (m, from, to) => m === from ? to : isArr(m) ? m.map(x => swap(x, from, to)) : m
  return ['select', swap(a, at, step), swap(b, at, step), swap(c, step, ['local.get', s])]
}

/**
 * The statement `(local.set x S)`, S now `br`: where an arm reads the step back (and nothing after the step reads
 * or writes x), x takes the step in the test, through the temporary where something else reads it (`lone(s)`:
 * nothing but this statement reads s); then an arm that is x as it is leaves a one-armed `if`.
 */
const settle = (x, br, step, lone) => {
  let c = br[2], a = br[3][1], b = br[4][1]
  const xs = (n) => n !== step && isArr(n) && (getOf(n, x) || n[0] === 'local.tee' && n[1] === x || n.some(m => xs(m)))
  if (step && step[1] !== x && (getOf(a, step[1]) || getOf(b, step[1])) && !xs(c) && !xs(a) && !xs(b)) {
    // (a temporary its own step reads is a local of its own: it keeps its write)
    const s = step[1], into = ['local.tee', x, lone(s) && !has(step[2], n => getOf(n, s)) ? step[2] : step]
    const over = (n) => n === step ? into : getOf(n, s) ? ['local.get', x] : isArr(n) ? n.map(over) : n
    c = over(c); a = over(a); b = over(b)
  }
  if (getOf(b, x)) return ['if', c, ['then', ['local.set', x, a]]]
  if (getOf(a, x)) return ['if', NOT.has(c[0]) ? [NOT.get(c[0]), c[1], c[2]] : ['i32.eqz', c], ['then', ['local.set', x, b]]]
  return ['local.set', x, ['if', br[1], c, ['then', a], ['else', b]]]
}

/**
 * Whether `x`'s wrap by `sel` comes oftener than a pass in eight: a word stepped by constants, at most `by` a pass,
 * taken back by how far the constants say: the bound less a constant the wrap leaves, or the amount it adds or
 * subtracts. Where they do not say, any step but one.
 */
const often = (by, sel, x) => {
  const m = movesOf(sel, x), c = sel[3]
  if (m.others.length !== 1 || !m.held) return false
  const z = m.others[0], k = wordOf(z), bound = isArr(c) && c.length === 3 ? wordOf(c[2]) ?? wordOf(c[1]) : null
  const far = k !== null ? (bound !== null ? Math.abs(bound - k) : null)
    : isArr(z) && z.length === 3 && (ADD.has(z[0]) || SUB.has(z[0])) && wordOf(z[2]) !== null ? Math.abs(wordOf(z[2])) : null
  return far === null ? by !== 1 : by * 8 > far
}

const LOADS = new Set(['i32.load', 'i64.load', 'f32.load', 'f64.load', 'i32.load8_s', 'i32.load8_u', 'i32.load16_s', 'i32.load16_u',
  'i64.load8_s', 'i64.load8_u', 'i64.load16_s', 'i64.load16_u', 'i64.load32_s', 'i64.load32_u', 'v128.load'])
const STORES = new Set(['i32.store', 'i64.store', 'f32.store', 'f64.store', 'i32.store8', 'i32.store16', 'i64.store8', 'i64.store16', 'i64.store32', 'v128.store'])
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

/** Rewrite the selects of function `fn`'s loops; `fixed`, the module's globals that are constants; `gtypes`, each global's type. */
const rewriteFunc = (fn, fixed, gtypes) => {
  const types = new Map(), gets = new Map()
  for (const d of fn) if (isArr(d) && (d[0] === 'param' || d[0] === 'local') && d.length === 3 && typeof d[1] === 'string' && typeof d[2] === 'string') types.set(d[1], d[2])
  const count = (n, by) => { if (!isArr(n)) return; if (n[0] === 'local.get' && typeof n[1] === 'string') gets.set(n[1], (gets.get(n[1]) ?? 0) + by); for (const c of n) count(c, by) }
  count(fn, 1)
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
  // the branch for select `sel` of the loop `w`, standing where `x` (or null) is set to it
  const branch = (sel, w, x) => {
    const t = typeOf(sel, types, gtypes)
    if (!t || !(w.facts ??= regularOf(w.loop, w, w.fixedGlobal)).regular(sel[3])) return null
    const by = x === null ? null : w.facts.by.get(x)
    if (typeof by === 'number' && often(by, sel, x)) return null
    return branchOf(sel, t)
  }
  const visit = (n, w) => {
    if (!isArr(n)) return
    if (n[0] === 'loop') { w = writesOf(n); w.loop = n; const v = w; w.fixedGlobal = (g) => fixed.has(g) || !v.calls && !v.globals.has(g) }
    const still = w && ((m) => isArr(m) && m.length === 2 && (CONSTS.has(m[0]) || m[0] === 'local.get' && !w.locals.has(m[1]) || m[0] === 'global.get' && w.fixedGlobal(m[1])))
    for (let j = 1; j < n.length; j++) {
      let s = n[j]
      if (!isArr(s)) continue
      // a conditional of two values the data decides (outside a loop, any) is a select
      if (s[0] === 'if' && choiceOf(s) && !(w && (w.facts ??= regularOf(w.loop, w, w.fixedGlobal)).regular(s[2]))) {
        const sel = selectOf(s)
        if (sel) n[j] = s = sel
      }
      if (w && s[0] === 'local.set' && s.length === 3 && typeof s[1] === 'string' && isArr(s[2]) && s[2][0] === 'select' && s[2].length === 4) {
        const br = branch(s[2], w, s[1])
        if (br) {
          let mine = 0
          if (br[1]) has(s, m => { if (getOf(m, br[1][1])) mine++; return false })
          const out = settle(s[1], br[0], br[1], (t) => gets.get(t) === mine)
          count(s, -1); count(out, 1)
          n[j] = s = out
        }
      } else if (w && s[0] === 'select' && s.length === 4) {
        const br = branch(s, w, (n[0] === 'local.tee' || n[0] === 'local.set') && j === 2 ? n[1] : null)
        if (br) n[j] = s = br[0]
      }
      visit(s, w)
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

/** Take each select of a loop whose test the loop's own steps decide as a branch, and each index's fold, in `ast` (a module). */
export function branchWraps(ast) {
  if (!isArr(ast)) return ast
  const fixed = new Set(), gtypes = new Map()
  for (const g of ast) {
    if (!isArr(g) || g[0] !== 'global' || typeof g[1] !== 'string') continue
    if (!g.some(c => isArr(c) && c[0] === 'mut')) fixed.add(g[1])
    for (const c of g) { const t = isArr(c) && c[0] === 'mut' ? c[1] : c; if (t === 'i32' || t === 'i64' || t === 'f32' || t === 'f64') { gtypes.set(g[1], t); break } }
  }
  for (const fn of ast) if (isArr(fn) && fn[0] === 'func') rewriteFunc(fn, fixed, gtypes)
  return ast
}
