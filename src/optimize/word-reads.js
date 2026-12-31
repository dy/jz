/**
 * A boxed value the code asks for its word is chosen as a word, and a hole is told with the
 * nullish values it is thrown for (speed tier, after watr and the settled tests).
 *
 * A read of an array's cell that may be a hole chooses between `undefined` and the cell, as
 * Numbers, and a member read of it takes the choice's bits: is the low word zero (null,
 * undefined), else the address it is:
 *
 *   (if (i32.eqz (i32.wrap_i64 (local.tee $t (i64.reinterpret_f64
 *         (select (f64.const nan:UNDEF) (f64.reinterpret_i64 (local.tee $w (i64.load …)))
 *                 (i64.eq (local.get $w) (i64.const HOLE)))))))
 *     (then (call $__throw_property_nullish) (unreachable)))
 *
 * V8 lowers a float `select` on x64 to a branch around a move, and the word goes into a vector
 * register and back on the way to the address the next load waits for.
 *
 * So the bits of a choice are the choice of the bits: `i64.reinterpret_f64` goes into the arms of
 * an `if`, a `select`, a block's last value, where a load reads the word, a literal is its bits and
 * a cast undone is what it cast. An arm that is none of these keeps the cast, the one transfer
 * there was: of a `select`, which computes both its arms, one arm at the most. So is a value
 * stored, where no arm needs a cast and one undid its own (`i64.store` of the word).
 *
 * And of a guard as above the hole's test goes. A hole's low word is -1, the nullish values' is 0,
 * so one test of the word tells both, `low + 1 < 2` unsigned, and past it the cell is the value.
 * No other value has a low word of -1 there: the emitter asks the low word alone only of a value
 * whose kinds are held in memory at an address, or missing (ir/sentinels.js `isMissing`), and the
 * arm that raises a nullish receiver's error is that question's. A hole then goes where
 * `undefined` did: the local holds the hole's bits and not undefined's, which nothing reads, the
 * arm throwing and no handler of the function around it.
 *
 * A local lives in one register file too. After the inliner a variable of the program that holds a
 * record (`const w = list[i]`) is a float local written from words, read as an address, copied and
 * stored: a transfer at each of the first two. So a local is a word where that takes fewer transfers
 * (`wordLocals`): of its writes a load, a literal and a copy of a word come free, what a call or
 * arithmetic computes does not; of its reads an address, a store and a copy to a word do, a Number's
 * operator and a call's argument do not. Each counts by the loops around it, one in an arm that
 * throws or calls what the runtime calls seldom for nothing; copies hold locals together, so the
 * choice moves by one local at a time while the whole takes fewer, from all of one kind and from all
 * of the other, and the better end stands.
 *
 * @module optimize/word-reads
 */
import { TOMB_NAN } from '../../layout.js'
import { constBits, wordsOf } from './address.js'
import { leaves as thrown, rare } from './cold-arms.js'

const isArr = Array.isArray
const TOMB = BigInt(TOMB_NAN), THROWS = '$__throw_property_nullish'
const LEAVES = new Set(['unreachable', 'throw', 'throw_ref', 'return'])
/** Whether a list's last statement leaves the function. */
const ends = (list) => { const n = list[list.length - 1]; return isArr(n) && (LEAVES.has(n[0]) || n[0] === 'drop' && ends(n)) }
const typeOf = (n) => isArr(n[1]) && n[1][0] === 'result' && n[1].length === 2 ? n[1][1] : null

const hex = (w) => (w >>> 0).toString(16).padStart(8, '0')
/** The word a float literal is, or null. */
const literal = (n) => { const w = wordsOf(n); return w && ['i64.const', '0x' + hex(w[1]) + hex(w[0])] }

/** The bits of the Number `n`, an i64: { n, free, boxed }, `free` where no arm needs a cast, `boxed` where one undid its own; null
 *  where that is no better than the cast it had. */
const bitsOf = (n) => {
  if (!isArr(n)) return null
  const op = n[0]
  if (op === 'f64.reinterpret_i64' && n.length === 2) return { n: n[1], free: true, boxed: true }
  if (op === 'f64.load') return { n: ['i64.load', ...n.slice(1)], free: true }
  if (op === 'f64.const') { const c = literal(n); return c && { n: c, free: true } }
  if (op === 'select' && n.length === 4) {
    const a = bitsOf(n[1]), b = bitsOf(n[2])
    // (both arms are computed: two casts would be one more than there was)
    if (!a && !b || !a?.free && !b?.free) return null
    return { n: ['select', a ? a.n : cast(n[1]), b ? b.n : cast(n[2]), n[3]], free: !!(a?.free && b?.free), boxed: !!(a?.boxed || b?.boxed) }
  }
  if (op === 'if' && typeOf(n) === 'f64' && n.length === 5) {
    let free = true, any = false, boxed = false
    const arms = [n[3], n[4]].map((arm) => {
      if (ends(arm)) return arm
      const last = arm[arm.length - 1], b = bitsOf(last)
      if (b) { any = true; if (b.boxed) boxed = true }
      if (!b?.free) free = false
      return [...arm.slice(0, -1), b ? b.n : cast(last)]
    })
    return any ? { n: ['if', ['result', 'i64'], n[2], ...arms], free, boxed } : null
  }
  // (a block no branch leaves by name)
  if (op === 'block' && typeOf(n) === 'f64') {
    const b = bitsOf(n[n.length - 1])
    return b && { n: ['block', ['result', 'i64'], ...n.slice(2, -1), b.n], free: b.free, boxed: b.boxed }
  }
  return null
}
const cast = (n) => ['i64.reinterpret_f64', n]

/** `n`, a word, with each cell read as a value the cell itself; null where a way through it is neither that nor a throw. `tees`: the locals the choice was written to. */
const cellsOf = (n, tees) => {
  if (!isArr(n)) return null
  const op = n[0]
  if (op === 'local.tee' && n.length === 3) { const v = cellsOf(n[2], tees); if (v) tees.push(n[1]); return v && ['local.tee', n[1], v] }
  if (op === 'select' && n.length === 4) {
    const [, none, cell, test] = n, bits = constBits(none)
    if (bits === null || bits & 0xffffffffn || !isArr(cell) || cell[0] !== 'local.tee' || !isArr(test) || test[0] !== 'i64.eq' || test.length !== 3) return null
    return constBits(test[2]) === TOMB && isArr(test[1]) && test[1][0] === 'local.get' && test[1][1] === cell[1] ? cell : null
  }
  if (op === 'if' && typeOf(n) === 'i64' && n.length === 5) {
    const arms = [n[3], n[4]].map((arm) => {
      if (ends(arm)) return arm
      const v = cellsOf(arm[arm.length - 1], tees)
      return v && [...arm.slice(0, -1), v]
    })
    return arms[0] && arms[1] && !(ends(arms[0]) && ends(arms[1])) ? ['if', n[1], n[2], ...arms] : null
  }
  if (op === 'block' && typeOf(n) === 'i64') { const v = cellsOf(n[n.length - 1], tees); return v && [...n.slice(0, -1), v] }
  return null
}
const reads = (n, names) => isArr(n) && ((n[0] === 'local.get' || n[0] === 'local.tee' && n.length < 3) && names.includes(n[1]) || n.some((c) => reads(c, names)))
/** The guard `n` with the cells of its test told with the nullish values, or null. */
const guardOf = (n) => {
  const test = n[1], arm = n[2]
  if (n.length !== 3 || !isArr(test) || test[0] !== 'i32.eqz' || !isArr(test[1]) || test[1][0] !== 'i32.wrap_i64') return null
  if (!isArr(arm) || arm[0] !== 'then' || !ends(arm) || !arm.some((c) => isArr(c) && c[0] === 'call' && c[1] === THROWS)) return null
  const tees = [], word = cellsOf(test[1][1], tees)
  return word && !reads(arm, tees) ? ['if', ['i32.lt_u', ['i32.add', ['i32.wrap_i64', word], ['i32.const', 1]], ['i32.const', 2]], arm] : null
}

const VALUES = new Set(['if', 'select', 'block'])
/** The f64 locals of `fn` that take fewer transfers between the register files as words. */
const wordLocals = (fn) => {
  const at = new Map(), taken = []   // name → index; [as a Number, as a word] transfers, and its copies
  for (const d of fn) if (isArr(d) && d[0] === 'local' && d[2] === 'f64' && typeof d[1] === 'string') { at.set(d[1], taken.length); taken.push({ name: d[1], num: 0, word: 0, copies: new Map() }) }
  if (!taken.length) return null
  let open = true
  const copy = (a, b, w) => { if (a === b) return; const A = taken[a].copies, B = taken[b].copies; A.set(b, (A.get(b) ?? 0) + w); B.set(a, (B.get(a) ?? 0) + w) }
  // what reads the value of a node: a local, its bits, memory, or an operator on Numbers
  const BITS = -1, MEMORY = -2, NUMBER = -3
  // a value that is a Number's (`word` false) or a word's (true) where it is computed, read by `to`
  const comes = (word, to, w) => { if (to >= 0) { if (word) taken[to].num += w; else taken[to].word += w } }
  const reads = (l, to, w) => { if (to >= 0) copy(l, to, w); else if (to === BITS) taken[l].num += w; else if (to === NUMBER) taken[l].word += w }
  const walk = (n, to, w) => {
    if (!isArr(n)) return
    const op = n[0]
    if (op === 'local.get') { const l = at.get(n[1]); if (l !== undefined) reads(l, to, w); else comes(false, to, w); return }
    if (op === 'local.set' || op === 'local.tee') {
      const l = at.get(n[1])
      if (n.length < 3 && l !== undefined) { open = false; return }
      walk(n[2], l ?? NUMBER, w)
      if (op === 'local.tee') { if (l !== undefined) reads(l, to, w); else comes(false, to, w) }
      return
    }
    if (op === 'select' && n.length === 4) { walk(n[1], to, w); walk(n[2], to, w); walk(n[3], NUMBER, w); return }
    if (op === 'if' || op === 'block' || op === 'loop' || op === 'then' || op === 'else') {
      const inside = op === 'loop' ? Math.min(w * 8, 4096 * 8) : w, value = op !== 'if' && to !== NUMBER && op !== 'loop'
      for (let i = 1; i < n.length; i++) {
        const c = n[i]
        if (!isArr(c)) continue
        const arm = c[0] === 'then' || c[0] === 'else'
        walk(c, arm || value && i === n.length - 1 ? to : NUMBER, arm ? (thrown(c) || c.some((x) => isArr(x) && rare(x)) ? 0 : inside / 2) : inside)
      }
      return
    }
    if (op === 'f64.reinterpret_i64') { comes(true, to, w); walk(n[1], NUMBER, w); return }
    if (op === 'i64.reinterpret_f64') { walk(n[1], BITS, w); return }
    if (op === 'f64.store') { for (let i = 1; i < n.length; i++) walk(n[i], i === n.length - 1 ? MEMORY : NUMBER, w); return }
    if (op !== 'f64.load' && op !== 'f64.const') comes(false, to, w)
    for (let i = 1; i < n.length; i++) walk(n[i], NUMBER, w)
  }
  for (const n of fn) if (isArr(n) && !(n[0] === 'local' || n[0] === 'param' || n[0] === 'result')) walk(n, NUMBER, 8)
  if (!open) return null
  // from all of one kind, one local at a time while the whole takes fewer transfers
  const settle = (start) => {
    const as = taken.map(() => start)
    for (let moved = true; moved;) {
      moved = false
      for (let l = 0; l < taken.length; l++) {
        const t = taken[l]
        let num = t.num, word = t.word
        for (const [o, w] of t.copies) if (as[o]) num += w; else word += w
        const best = word < num
        if (word !== num && best !== as[l]) { as[l] = best; moved = true }
      }
    }
    let sum = 0
    for (let l = 0; l < taken.length; l++) { sum += (as[l] ? taken[l].word : taken[l].num) * 2; for (const [o, w] of taken[l].copies) if (as[o] !== as[l]) sum += w }
    return { as, sum }
  }
  const a = settle(false), b = settle(true), best = b.sum < a.sum ? b : a
  // (a local that is a word for nothing stays the Number it is)
  const out = new Set(taken.filter((t, l) => best.as[l] && (t.num || t.copies.size)).map((t) => t.name))
  return out.size ? out : null
}
/** Make the locals `names` of `fn` words. */
const holdWords = (fn, names) => {
  const held = (v) => bitsOf(v)?.n ?? cast(v)
  const rw = (n) => {
    if (!isArr(n)) return n
    const out = n.map((c, i) => i ? rw(c) : c), op = n[0]
    if (op === 'local' && names.has(n[1])) out[2] = 'i64'
    if (op === 'local.set' && names.has(n[1])) out[2] = held(out[2])
    if (op === 'local.tee' && names.has(n[1])) { out[2] = held(out[2]); return ['f64.reinterpret_i64', out] }
    return op === 'local.get' && names.has(n[1]) ? ['f64.reinterpret_i64', out] : out
  }
  for (let i = 1; i < fn.length; i++) fn[i] = rw(fn[i])
}

/** Choose the boxed values of every function of `ast` (a module) as words where their words are asked, their holes with the nullish. */
export function wordReads(ast) {
  const walk = (n, handled) => {
    if (n[0] === 'try_table' || n[0] === 'try') handled = true
    for (let i = 1; i < n.length; i++) {
      let c = n[i]
      if (!isArr(c)) continue
      walk(c, handled)
      if (c[0] === 'i64.reinterpret_f64' && c.length === 2) { const b = bitsOf(c[1]); if (b) c = n[i] = b.n }
      else if (c[0] === 'f64.store') {
        const at = c.length - 1, v = c[at]
        if (isArr(v) && (VALUES.has(v[0]) || v[0] === 'f64.reinterpret_i64')) { const b = bitsOf(v); if (b?.free && b.boxed) c = n[i] = ['i64.store', ...c.slice(1, at), b.n] }
      }
      else if (c[0] === 'if' && !handled) { const g = guardOf(c); if (g) c = n[i] = g }
    }
  }
  for (const fn of ast) {
    if (!isArr(fn) || fn[0] !== 'func') continue
    const names = wordLocals(fn)
    if (names) holdWords(fn, names)
    walk(fn, false)
  }
  return ast
}
