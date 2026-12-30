// What the values of a pass can be, and the pass as they settle it.
//
// A lift asks two things of a scalar value: the numbers it can hold, by which lanes narrower than
// its register hold it whole, and whether two readings of it are one. `facts` answers for the flat
// list of a pass (flat.js), a local by its definition where it is read. `settled` is that list with
// what the answers decide taken: a bounds test no pass fails, the word of a Number that is whole.
// The scalar loop's later passes find the same, so it is the pass a strip is weighed against.
import { nodeEqual, nodeKey, walkAst } from '../../ast.js'
import { guardedInt32Operand } from '../../ir/numeric.js'
import { immediate } from '../rules.js'
import { constNum, isI32Const, isLocalGet, laneAccess } from './addr-model.js'
import { PURE } from './hoist-splats.js'
import { wordsOf } from './state.js'
import { f64PosInf, isArr, looped } from './node-utils.js'

export const COMPARE = /^([if](?:32|64))\.(eq|ne|[lg][te])(_[su])?$/
export const FLIP = { eq: 'eq', ne: 'ne', lt: 'gt', le: 'ge', gt: 'lt', ge: 'le' }
/** The operators whose low bits are those of their operands' low bits. */
export const SUM = { add: 'add', sub: 'sub', mul: 'mul' }

// ---- Ranges ----
//
// `{ lo, hi, int, nan }`: the numbers a value holds lie in lo..hi, `int` whole, `nan` NaN beside
// them. A word is read signed. Null where nothing is known.
/** The bytes of a lane. */
export const BYTES = { i8: 1, i16: 2, i32: 4, i64: 8, f32: 4, f64: 8, round: 4 }
export const I32_MIN = -0x80000000, I32_MAX = 0x7fffffff
export const span = (lo, hi, int = true, nan = false) => lo !== lo || hi !== hi ? null : { lo, hi, int, nan }
export const ANY = { lo: -Infinity, hi: Infinity, int: false, nan: true }
const endless = (x) => x === Infinity || x === -Infinity
const word = (r) => r && r.int && r.lo >= I32_MIN && r.hi <= I32_MAX ? r : null
/** How the lanes of `bits` hold a value of the range: 'u', 's', 'b' both, null neither. */
export const fits = (r, bits) => {
  if (!r || !r.int || r.nan) return null
  const s = r.lo >= -(2 ** (bits - 1)) && r.hi < 2 ** (bits - 1), u = r.lo >= 0 && r.hi < 2 ** bits
  return s && u ? 'b' : s ? 's' : u ? 'u' : null
}
const LOADED = { 'i32.load8_u': [0, 255], 'i32.load8_s': [-128, 127], 'i32.load16_u': [0, 65535], 'i32.load16_s': [-32768, 32767] }
export const union = (a, b) => a && b ? { lo: Math.min(a.lo, b.lo), hi: Math.max(a.hi, b.hi), int: a.int && b.int, nan: a.nan || b.nan } : null
const extremes = (a, b, f) => {
  const p = [f(a.lo, b.lo), f(a.lo, b.hi), f(a.hi, b.lo), f(a.hi, b.hi)]
  return p.some(x => x !== x) ? null : [Math.min(...p), Math.max(...p)]
}

/** `to`, the load `from` written again: the numbers its element holds, where the summary bounds them
 *  (module/array.js numHullOf), are still what it says. */
export const hulled = (from, to) => { if (from.numHull) to.numHull = from.numHull; return to }

export const constValue = (n) => {
  if (!isArr(n) || !(n[0] === 'f64.const' || n[0] === 'f32.const' || n[0] === 'i32.const')) return null
  return n[0] === 'i32.const' ? constNum(n) : immediate('f64.const', n[1])
}

/** The Number a ToInt32 or a truncation reads and the way it is read: 'word' the low word of the
 *  64-bit truncation, 'uword' of the unsigned one, 'call' ToInt32 exactly, 'select' the word with
 *  Infinity taken to zero, 'sat' and 'usat' the 32-bit truncation. Null for anything else. */
export function conversion(e) {
  const op = e[0]
  if (op === 'i32.trunc_sat_f64_s' || op === 'i32.trunc_sat_f64_u') return { x: e[1], how: op.endsWith('u') ? 'usat' : 'sat' }
  if (op === 'call') return e[1] === '$__to_int32' ? { x: e[2], how: 'call' } : null
  if (op === 'i32.wrap_i64') {
    const t = e[1]
    return isArr(t) && (t[0] === 'i64.trunc_sat_f64_s' || t[0] === 'i64.trunc_sat_f64_u') ? { x: t[1], how: t[0].endsWith('u') ? 'uword' : 'word' } : null
  }
  if (op === 'select') {
    const w = isArr(e[1]) && isI32Const(e[2]) && constNum(e[2]) === 0 ? conversion(e[1]) : null
    return w?.how === 'word' && isArr(e[3]) && e[3][0] === 'f64.ne' && f64PosInf(e[3][2]) && nodeEqual(e[3][1], w.x) ? { x: w.x, how: 'select' } : null
  }
  const held = op === 'if' ? guardedInt32Operand(e) : null
  return held ? { x: held, how: 'call' } : null
}

/** The whole constant k of `x - trunc(x / k) * k`, by its magnitude, or 0. */
const dividesOut = (e) => {
  const m = e[2], t = isArr(m) && m[0] === 'f64.mul' ? m[1] : null, q = isArr(t) && t[0] === 'f64.trunc' ? t[1] : null
  if (!isArr(q) || q[0] !== 'f64.div' || !nodeEqual(q[1], e[1]) || !nodeEqual(q[2], m[2])) return 0
  const k = constValue(m[2])
  return k != null && Number.isInteger(k) ? Math.abs(k) : 0
}

/** The whole number an f64 rounding makes of `x`; `nearest`, of either side, the one above or the one below. */
const roundedBy = (f, x, up) => f === 'floor' ? Math.floor(x) : f === 'ceil' ? Math.ceil(x) : f === 'trunc' ? Math.trunc(x) : up ? Math.ceil(x) : Math.floor(x)

// A plain array's cell read as a word holds that word exactly, as a Number (the emitter's mark `wordOf`,
// ir/numeric.js exactWord), and its lanes are the Number's.
const cellOf = (x) => isArr(x) && x[0] === 'i32.trunc_sat_f64_s' && x.length === 2 && x.wordOf != null && x.wordOf === x[1] ? x[1] : null
const numberOf = (x) => cellOf(x) ?? (isI32Const(x) ? ['f64.const', constNum(x)] : null)
const CELL_ORDER = { 'i32.gt_s': 'f64.gt', 'i32.lt_s': 'f64.lt', 'i32.ge_s': 'f64.ge', 'i32.le_s': 'f64.le', 'i32.eq': 'f64.eq', 'i32.ne': 'f64.ne' }
/** `n` with two such cells, or one and a constant, compared as the Numbers they are, and one read as a word and made
 *  a Number again as the cell. What holds none is the node itself. */
export const asCells = (n) => {
  if (!isArr(n)) return n
  if (n[0] === 'f64.convert_i32_s' && cellOf(n[1])) return asCells(cellOf(n[1]))
  const order = n.length === 3 && (cellOf(n[1]) || cellOf(n[2])) ? CELL_ORDER[n[0]] : null, a = order && numberOf(n[1]), b = a && numberOf(n[2])
  if (b) return [order, asCells(a), asCells(b)]
  const out = n.map(asCells)
  return out.some((c, i) => c !== n[i]) ? n[0] === 'loop' ? looped(n, out) : hulled(n, out) : n
}
/** A choice as `[then, else, condition]`, a `select` or an `if` of values, or null. */
export const choiceOf = (e) => !isArr(e) ? null : e[0] === 'select' && e.length === 4 ? [e[1], e[2], e[3]]
  : e[0] === 'if' && e.length === 5 && e[3][0] === 'then' && e[3].length === 2 ? [e[3][1], e[4][1], e[2]] : null
/** The condition itself, a test against zero taken off. */
export const bare = (c) => {
  while (isArr(c) && c[0] === 'i32.ne' && isI32Const(c[2]) && constNum(c[2]) === 0) c = c[1]
  return c
}

// ---- The locals of a pass ----

/** Every local a flat list sets, with its values. */
const setsOf = (list) => {
  const sets = new Map()
  for (const s of list) walkAst(s, { enter: n => { if (n[0] === 'local.set') sets.has(n[1]) ? sets.get(n[1]).push(n[2]) : sets.set(n[1], [n[2]]) } })
  return sets
}


/** Whether what the pass sets the local `name` to is what a read of it finds, of the locals `of` it is made: no trip of a
 *  loop sets one between the two. */
const holds = (list, name, of) => {
  const get = (n) => isArr(n) && (n[0] === 'local.get' ? n[1] === name : n.some(get)), put = (n) => isArr(n) && (n[0] === 'local.set' && of.has(n[1]) || n.some(put))
  const at = list.findIndex(s => isArr(s) && s[0] === 'local.set' && s[1] === name)
  if (at < 0) { const by = list.filter(get); return by.length < 2 && by.every(s => s[0] === 'loop' && holds(s, name, of)) }
  if (list.slice(0, at + 1).some(get)) return false
  let last = list.length - 1
  while (last > at && !get(list[last])) last--
  return !list.slice(at + 1, last).some(put) && !(isArr(list[last]) && list[last][0] === 'loop' && put(list[last]))
}

const NONE = new Set()
/** How the pass `list` of the loop `bl` holds its locals: `sets`, every one it sets with the values;
 *  `defs`, a local every write of which is one value of register arithmetic, written before it is
 *  read; `moves(name)`, a counter; `still(n)`, a value no pass changes; `alike(n)`, one every pass of a strip
 *  has where it stands, of those and the locals `shared` (nest.js); `registers(n)`, one of register arithmetic. */
export function localsOf(list, bl, shared = NONE) {
  const iv = bl.incVar, ivs = bl.ivs ?? [], sets = setsOf(list), defs = new Map()
  const registers = (n) => !isArr(n) || ((PURE.test(n[0]) || n[0] === 'select' || n[0] === 'if' || n[0] === 'then' || n[0] === 'else' || n[0] === 'result' || n[0] === 'local.get' || n[0] === 'global.get') && n.every(registers))
  for (const [name, values] of sets) {
    if (!values.every(registers) || laneAccess(list, name, null) !== 'write') continue
    const key = nodeKey(values[0])
    if (!shared.has(name) && values.every(v => nodeKey(v) === key)) defs.set(name, values[0])
  }
  if (shared.size) {
    const of = new Map(), made = (name) => {
      if (!of.has(name)) { const out = new Set(); of.set(name, out); walkAst(defs.get(name), { enter: n => { if (n[0] === 'local.get') { if (shared.has(n[1])) out.add(n[1]); else if (defs.has(n[1])) for (const x of made(n[1])) out.add(x) } } }) }
      return of.get(name)
    }
    for (const name of [...defs.keys()]) made(name)
    for (const [name, by] of of) if (by.size && (sets.get(name).length > 1 || !holds(list, name, by))) defs.delete(name)
  }
  const moves = (name) => name === iv || ivs.some(k => k.name === name)
  const still = (n) => !isArr(n) || (n[0] === 'local.get' ? !moves(n[1]) && !sets.has(n[1]) : registers([n[0]]) && n.every(still))
  const alike = (n) => !isArr(n) || (n[0] === 'local.get' ? shared.has(n[1]) || !moves(n[1]) && !sets.has(n[1]) : registers([n[0]]) && n.every(alike))
  return { sets, defs, moves, still, alike: shared.size ? alike : still, registers }
}

/** What is known of the values of a pass whose locals are `at` (localsOf). An environment is the
 *  locals set so far, the latest first. `count()`: the loop's counter in a pass, { name, lo, hi }, or null. */
export function facts({ defs, alike }, types, consts, count = () => null) {
  // ---- values of the pass, one definition each ----
  // A cell is one definition of a local: its value `e` as of `env`, its lanes made where it stands
  // (`slot`) in each width asked for (`lanes`), its truth the same way (`masks`). `of`: another
  // cell seen under a test, its range within lo..hi. `cond`: the choice of `a` or `b` past an `if`.
  const cell = (e, v, slot) => ({ e, env: v, slot, lanes: new Map(), masks: new Map(), of: null, lo: -Infinity, hi: Infinity, nan: true, cond: null, a: null, b: null, guard: null, serial: null, passes: [], range: undefined, single: undefined, rounds: undefined, exact: undefined })
  // (the conditions a pass is under where a value is read: bound like a local's cell)
  const guardOf = (v) => find('$if', v)?.guard ?? null
  const guarding = (v, g) => { const c = cell(null, null, null); c.guard = g; return bind('$if', c, v) }
  const find = (name, v) => { for (let x = v; x; x = x.up) if (x.name === name) return x.cell; return null }
  const bind = (name, c, v) => ({ name, cell: c, up: v })

  const typeOf = (e) => {
    const op = e[0]
    if (op === 'local.get') return types.get(e[1]) ?? null
    if (op === 'global.get') return null
    if (op === 'select') return typeOf(e[1]) ?? typeOf(e[2])
    if (op === 'if') return e[1][1]
    if (op === 'rows') return typeOf(e[1])
    if (op === 'call') return e[1] === '$__to_int32' ? 'i32' : 'f64'
    return COMPARE.test(op) || op.endsWith('.eqz') ? 'i32' : op.slice(0, 3)
  }
  let counts
  const counter = () => counts === undefined ? counts = count() : counts
  const fixed = new Map()
  const invariant = (e) => { let r = fixed.get(e); if (r === undefined) fixed.set(e, r = alike(e)); return r }

  // ---- ranges ----
  const LOCAL_WORD = span(I32_MIN, 0xffffffff)
  // (what a cell can hold is asked of it once: a value stands on another many times over)
  const rangeOfCell = (c) => c.range !== undefined ? c.range : c.range = rangeIn(c)
  const rangeIn = (c) => {
    if (c.serial) return c.serial.range ?? null
    if (c.of) {
      const r = rangeOfCell(c.of) ?? ANY
      return { lo: Math.max(r.lo, c.lo), hi: Math.min(r.hi, c.hi), int: r.int, nan: r.nan && c.nan }
    }
    if (c.cond) return union(rangeOfCell(c.a), rangeOfCell(c.b))
    return range(c.e, c.env)
  }
  // (a word's range is always known: the whole of it where nothing says less)
  const wide = (e, r) => r ?? (typeOf(e) === 'i32' ? span(I32_MIN, I32_MAX) : null)
  const range = (e, v) => {
    const op = e[0], c = constValue(e)
    if (c != null) return c === c ? span(c, c, Number.isInteger(c)) : null
    if (op.endsWith('.const')) return null
    if (LOADED[op]) return span(...LOADED[op])
    if (e.numHull) return span(e.numHull.lo, e.numHull.hi, !!e.numHull.int, !!e.numHull.raw)
    if (op === 'local.get') {
      const x = find(e[1], v)
      if (x) return rangeOfCell(x)
      if (defs.has(e[1])) return range(defs.get(e[1]), v)
      if (types.get(e[1]) === 'i32' && counter()?.name === e[1]) return span(counter().lo, counter().hi)
      const k = consts?.get(e[1])
      return k != null ? k === k ? span(k, k, Number.isInteger(k)) : null : wordsOf().has(e[1]) ? LOCAL_WORD : null
    }
    if (COMPARE.test(op) || op.endsWith('.eqz')) return span(0, 1)
    if (op === 'rows') return e.slice(1).map(x => wide(x, range(x, v))).reduce(union)
    const p = choiceOf(e)
    if (p) {
      const w = conversion(e)
      if (w) return truncated(range(w.x, v))
      return union(wide(p[0], range(p[0], under(v, p[2], true))), wide(p[1], range(p[1], under(v, p[2], false))))
    }
    if (op === 'call' || e.length < 2 || !isArr(e[1])) return op === 'call' && e[1] === '$__to_int32' ? truncated(range(e[2], v)) : null
    const f = op.slice(4), a = range(e[1], v), b = isArr(e[2]) ? range(e[2], v) : null
    if (op.startsWith('f64.')) switch (f) {
      case 'convert_i32_s': return word(a) ?? span(I32_MIN, I32_MAX)
      case 'convert_i32_u': return a && a.int && a.lo >= 0 ? a : span(0, 0xffffffff)
      case 'promote_f32': return a
      case 'neg': return a && { lo: -a.hi, hi: -a.lo, int: a.int, nan: a.nan }
      case 'abs': return a ? { lo: a.lo > 0 ? a.lo : a.hi < 0 ? -a.hi : 0, hi: Math.max(Math.abs(a.lo), Math.abs(a.hi)), int: a.int, nan: a.nan } : { lo: 0, hi: Infinity, int: false, nan: true }
      case 'floor': case 'ceil': case 'trunc': case 'nearest': {
        return a && { lo: roundedBy(f, a.lo, false), hi: roundedBy(f, a.hi, true), int: true, nan: a.nan }
      }
      case 'min': return a || b ? { lo: Math.min(a?.lo ?? -Infinity, b?.lo ?? -Infinity), hi: Math.min(a?.hi ?? Infinity, b?.hi ?? Infinity), int: !!a?.int && !!b?.int, nan: (a?.nan ?? true) || (b?.nan ?? true) } : null
      case 'max': return a || b ? { lo: Math.max(a?.lo ?? -Infinity, b?.lo ?? -Infinity), hi: Math.max(a?.hi ?? Infinity, b?.hi ?? Infinity), int: !!a?.int && !!b?.int, nan: (a?.nan ?? true) || (b?.nan ?? true) } : null
      case 'add': return a && b ? span(a.lo + b.lo, a.hi + b.hi, a.int && b.int, a.nan || b.nan || (endless(a.hi) && endless(b.lo)) || (endless(a.lo) && endless(b.hi))) : null
      case 'copysign': {
        const m = a ? Math.max(Math.abs(a.lo), Math.abs(a.hi)) : Infinity
        return a && { lo: b && !b.nan && b.lo > 0 ? 0 : -m, hi: b && !b.nan && b.hi < 0 ? 0 : m, int: a.int, nan: a.nan }
      }
      case 'sub': {
        // (a whole Number less the multiples of a whole constant in it is its remainder)
        const k = a && dividesOut(e)
        if (k && whole53(a) && whole53(span(0, k))) return span(a.lo >= 0 ? 0 : Math.max(a.lo, 1 - k), a.hi <= 0 ? 0 : Math.min(a.hi, k - 1))
        return a && b ? span(a.lo - b.hi, a.hi - b.lo, a.int && b.int, a.nan || b.nan || (endless(a.hi) && endless(b.hi)) || (endless(a.lo) && endless(b.lo))) : null
      }
      case 'mul': { const p = a && b ? extremes(a, b, (x, y) => x * y) : null; return p && span(p[0], p[1], a.int && b.int, a.nan || b.nan || endless(a.lo) || endless(a.hi) || endless(b.lo) || endless(b.hi)) }
    }
    if (!op.startsWith('i32.')) return null
    const w = conversion(e)
    if (w) return truncated(range(w.x, v))
    const k = isI32Const(e[2]) ? constNum(e[2]) : null
    switch (f) {
      case 'add': return a && b ? word(span(a.lo + b.lo, a.hi + b.hi)) : null
      case 'sub': return a && b ? word(span(a.lo - b.hi, a.hi - b.lo)) : null
      case 'mul': { const p = a && b ? extremes(a, b, (x, y) => x * y) : null; return p && word(span(p[0], p[1])) }
      case 'and': return a?.lo >= 0 || b?.lo >= 0 ? span(0, Math.min(a?.lo >= 0 ? a.hi : I32_MAX, b?.lo >= 0 ? b.hi : I32_MAX)) : null
      case 'or': case 'xor': return a?.lo >= 0 && b?.lo >= 0 ? span(0, 2 ** (32 - Math.clz32(Math.max(a.hi, b.hi))) - 1) : null
      case 'shl': return a && k != null ? word(span(a.lo * 2 ** (k & 31), a.hi * 2 ** (k & 31))) : null
      case 'shr_s': return k != null ? span((a?.lo ?? I32_MIN) >> (k & 31), (a?.hi ?? I32_MAX) >> (k & 31)) : a?.lo >= 0 ? span(0, a.hi) : null
      case 'shr_u': return k != null ? a?.lo >= 0 ? span(a.lo >>> (k & 31), a.hi >>> (k & 31)) : k & 31 ? span(0, 0xffffffff >>> (k & 31)) : null : a?.lo >= 0 ? span(0, a.hi) : null
      // (by a constant past zero)
      case 'div_u': if (!(a?.lo >= 0)) return null
      case 'div_s': { if (!(k > 0)) return null; const r = a ?? span(I32_MIN, I32_MAX); return span(Math.trunc(r.lo / k), Math.trunc(r.hi / k)) }
      case 'rem_u': if (!(a?.lo >= 0)) return null
      case 'rem_s': { if (!(k > 0)) return null; const r = a ?? span(I32_MIN, I32_MAX); return span(r.lo < 0 ? Math.max(r.lo, 1 - k) : 0, r.hi > 0 ? Math.min(r.hi, k - 1) : 0) }
      case 'extend8_s': return span(-128, 127)
      case 'extend16_s': return span(-32768, 32767)
    }
    return null
  }
  // (the word of a truncated Number: NaN is 0)
  const truncated = (r) => r && r.lo > I32_MIN - 1 && r.hi < I32_MAX + 1
    ? span(Math.trunc(r.nan ? Math.min(r.lo, 0) : r.lo), Math.trunc(r.nan ? Math.max(r.hi, 0) : r.hi)) : null
  /** `v` where the condition `c` is `yes`: a local it tests against a known number within it. */
  const under = (v, c, yes) => {
    c = bare(c)
    if (!isArr(c)) return v
    if (c[0] === 'i32.eqz') return under(v, c[1], !yes)
    if (c[0] === (yes ? 'i32.and' : 'i32.or') && truth(c[1], v) && truth(c[2], v)) return under(under(v, c[1], yes), c[2], yes)
    const m = COMPARE.exec(c[0])
    if (!m || m[3] === '_u' || m[1] === 'i64') return v
    const see = (v, x, rel, y) => {
      const old = isLocalGet(x) ? find(x[1], v) : null, r = old ? range(y, v) ?? (m[1] === 'i32' ? null : ANY) : null
      if (!r) return v
      const step = m[1] === 'i32' ? 1 : 0, c = cell(null, null, null)
      c.of = old
      if (!yes) rel = { lt: 'ge', le: 'gt', gt: 'le', ge: 'lt', eq: 'ne', ne: 'eq' }[rel]
      // (a comparison that holds, or an inequality that does not, is of numbers; one that does not hold beside a NaN says nothing)
      if (yes || rel === 'eq') c.nan = false
      else if (r.nan) return v
      if (rel === 'lt') c.hi = r.hi - step; else if (rel === 'le') c.hi = r.hi
      else if (rel === 'gt') c.lo = r.lo + step; else if (rel === 'ge') c.lo = r.lo
      else if (rel === 'eq') { c.lo = r.lo; c.hi = r.hi } else return v
      return bind(x[1], c, v)
    }
    return see(see(v, c[1], m[2], c[2]), c[2], FLIP[m[2]], c[1])
  }

  const whole53 = (r) => !!r && r.int && !r.nan && Math.max(Math.abs(r.lo), Math.abs(r.hi)) <= 2 ** 53
  const exact = (e, v) => {
    const op = e[0], f = op.slice(4)
    if (!whole53(range(e, v))) return false
    if (constValue(e) != null || f === 'convert_i32_s' || f === 'convert_i32_u') return true
    if (op === 'local.get') { const c = find(e[1], v); return c ? exactCell(c) : invariant(e) }
    if (op === 'rows' || SUM[f] || f === 'neg' || f === 'floor' || f === 'ceil' || f === 'trunc' || f === 'nearest') return e.slice(1).every(x => exact(x, v))
    const p = choiceOf(e)
    return !!p && exact(p[0], under(v, p[2], true)) && exact(p[1], under(v, p[2], false))
  }
  /** Whether a Number is +0 or above it: no -0, no NaN. */
  const above = (e, v) => {
    const op = e[0], f = op.slice(4), c = constValue(e)
    if (c != null) return c > 0 || Object.is(c, 0)
    if (op === 'local.get') { const x = find(e[1], v); return !!x && aboveCell(x) }
    if (f === 'add' || f === 'mul') return above(e[1], v) && above(e[2], v) && whole53(range(e, v))
    const r = f === 'sub' || f === 'convert_i32_s' || f === 'convert_i32_u' ? range(e, v) : null
    return whole53(r) && r.lo >= 0 && (f !== 'sub' || above(e[1], v))
  }
  const aboveCell = (c) => c.serial ? false : c.of ? aboveCell(c.of) : c.cond ? aboveCell(c.a) && aboveCell(c.b) : above(c.e, c.env)
  const exactCell = (c) => c.exact ??= c.serial ? false : c.of ? exactCell(c.of) : c.cond ? exactCell(c.a) && exactCell(c.b) : exact(c.e, c.env)
  /** Whether a condition is 0 or 1 by its own form, a comparison or such joined. */
  const truth = (c, v) => {
    if (!isArr(c)) return false
    const op = c[0]
    if (COMPARE.test(op) || op.endsWith('.eqz')) return true
    if (op === 'i32.const') return constNum(c) === 0 || constNum(c) === 1
    if (op === 'i32.and' || op === 'i32.or' || op === 'i32.xor') return truth(c[1], v) && truth(c[2], v)
    if (op === 'local.get') { const x = find(c[1], v); return !!x && !x.of && !x.cond && !x.serial && truth(x.e, x.env) }
    const p = typeOf(c) === 'i32' ? choiceOf(c) : null
    return !!p && truth(p[0], v) && truth(p[1], v)
  }
  return { cell, guardOf, guarding, find, bind, typeOf, invariant, rangeOfCell, wide, range, truncated, under, whole53, exact, above, truth }
}

// ---- The pass, settled ----

/** The pass `list` with what its values decide taken: a comparison their ranges decide is its answer,
 *  a choice by it the arm it takes, the word of a Number that is whole its terms' own arithmetic, the
 *  remainder of one not below zero by a power of two the low bits of that word, a local set to one no
 *  pass changes that one (what is made of such is alike in every pass), and a local nothing reads goes. `F`: the facts of the list; `from`: the accesses of the loop as written
 *  each of the list's stands for, kept for the ones made here; `outside`: the locals read past the loop. */
export function settled(list, F, from, outside) {
  const { cell, find, bind, typeOf, wide, range, under, exact, above, truth, invariant } = F
  const i32 = (k) => ['i32.const', k], answer = (n) => isI32Const(n) ? constNum(n) !== 0 : null
  // whether a condition holds in every pass (true), in none (false), or null
  const decided = (c, v) => {
    if (isI32Const(c)) return constNum(c) !== 0
    if (c[0] === 'i32.eqz') { const d = decided(c[1], v); return d == null ? null : !d }
    const m = COMPARE.exec(c[0])
    if (!m) { const r = typeOf(c) === 'i32' ? range(c, v) : null; return !r ? null : r.lo > 0 || r.hi < 0 ? true : r.lo === 0 && r.hi === 0 ? false : null }
    const a = wide(c[1], range(c[1], v)), b = wide(c[2], range(c[2], v))
    if (!a || !b) return null
    // (no word is past the highest one read unsigned, or short of zero)
    if (m[1] === 'i32' && m[3] === '_u' && isI32Const(c[2])) {
      const k = constNum(c[2])
      if (k === -1 && (m[2] === 'le' || m[2] === 'gt')) return m[2] === 'le'
      if (k === 0 && (m[2] === 'ge' || m[2] === 'lt')) return m[2] === 'ge'
    }
    // (two words by one reading of both)
    if (m[1] === 'i32') { const s = a.hi <= I32_MAX && b.hi <= I32_MAX, u = a.lo >= 0 && b.lo >= 0; if (m[3] === '_s' ? !s : m[3] ? !u : !s && !u) return null }
    // (a NaN beside the numbers answers as a comparison that does not hold)
    const nan = a.nan || b.nan, sure = (holds, fails) => holds && !nan ? true : fails ? false : null
    const same = a.lo === a.hi && b.lo === b.hi && a.lo === b.lo, never = a.hi < b.lo || a.lo > b.hi
    switch (m[2]) {
      case 'lt': return sure(a.hi < b.lo, a.lo >= b.hi)
      case 'le': return sure(a.hi <= b.lo, a.lo > b.hi)
      case 'gt': return sure(a.lo > b.hi, a.hi <= b.lo)
      case 'ge': return sure(a.lo >= b.hi, a.hi < b.lo)
      case 'eq': return sure(same, never)
    }
    return never ? true : same && !nan ? false : null
  }
  // the word of the whole Number `x`
  const word = (x, v) => {
    const op = x[0], f = op.slice(4), c = constValue(x)
    if (c != null) return i32(c | 0)
    if (f === 'convert_i32_s' || f === 'convert_i32_u') return x[1]
    if (f === 'floor' || f === 'ceil' || f === 'trunc' || f === 'nearest') return word(x[1], v)
    if (f === 'neg') return ['i32.sub', i32(0), word(x[1], v)]
    if (SUM[f]) return ['i32.' + f, word(x[1], v), word(x[2], v)]
    const p = op === 'local.get' ? null : choiceOf(x)
    if (!p) return ['i32.wrap_i64', ['i64.trunc_sat_f64_s', x]]
    const a = word(p[0], under(v, p[2], true)), b = word(p[1], under(v, p[2], false))
    return op === 'if' ? ['if', ['result', 'i32'], p[2], ['then', a], ['else', b]] : ['select', a, b, p[2]]
  }
  const made = (e, v) => {
    if (!isArr(e) || invariant(e)) return e
    if (e[0] === 'local.get') {
      let c = find(e[1], v)
      while (c?.of) c = c.of
      return c?.e && !c.cond && !c.serial && (c.e[0] === 'local.get' || c.e[0].endsWith('.const')) && invariant(c.e) ? c.e : e
    }
    const w = conversion(e)
    if (w) {
      const x = made(w.x, v), sat = w.how === 'sat' || w.how === 'usat', r = sat ? range(x, v) : null
      if (exact(x, v) && (!sat || (r.lo >= (w.how === 'usat' ? 0 : I32_MIN) && r.hi <= (w.how === 'usat' ? 0xffffffff : I32_MAX)))) return word(x, v)
      if (e[0] === 'select' || e[0] === 'if') return e
    }
    const p = choiceOf(e)
    if (p) {
      const c = made(bare(p[2]), v), d = decided(c, v)
      if (d != null) return made(p[d ? 0 : 1], v)
      const a = made(p[0], under(v, c, true)), b = made(p[1], under(v, c, false))
      return a === p[0] && b === p[1] && c === p[2] ? e : e[0] === 'if' ? ['if', e[1], c, ['then', a], ['else', b]] : ['select', a, b, c]
    }
    let out = null
    for (let i = 1; i < e.length; i++) { const x = made(e[i], v); if (x !== e[i]) (out ??= e.slice())[i] = x }
    if (out && from.has(e)) from.set(hulled(e, out), from.get(e))
    const n = out ?? e, op = n[0]
    if (COMPARE.test(op) || op === 'i32.eqz') { const d = decided(n, v); return d == null ? n : i32(d ? 1 : 0) }
    if (op === 'f64.copysign' && above(n[1], v) && above(n[2], v)) return n[1]
    const k = op === 'f64.sub' ? dividesOut(n) : 0
    if (k > 1 && k <= 2 ** 31 && Number.isInteger(Math.log2(k)) && exact(n[1], v) && above(n[1], v)) return ['f64.convert_i32_s', ['i32.and', word(n[1], v), i32(k - 1)]]
    if ((op === 'i32.and' || op === 'i32.or') && truth(n, v)) for (const k of [1, 2]) {
      const d = answer(n[k])
      if (d != null) return d === (op === 'i32.and') ? n[3 - k] : i32(d ? 1 : 0)
    }
    return n
  }
  // (past an `if` one of whose arms sets a local that stands on no path before it: anything)
  const unknown = () => { const c = cell(null, null, null); c.serial = { name: null }; return c }
  let env = null
  const run = (list) => {
    const out = []
    for (const s of list) {
      if (!isArr(s)) continue
      if (s[0] === 'local.set') {
        const e = made(s[2], env)
        out.push(e === s[2] ? s : ['local.set', s[1], e])
        env = bind(s[1], cell(e, env, null), env)
      } else if (s[0] === 'if') {
        const c = made(bare(s[1]), env), d = decided(c, env)
        if (d != null) { const arm = s[d ? 2 : 3]; if (arm) out.push(...run(arm.slice(1))); continue }
        const base = env, cond = cell(c, base, null), names = new Set()
        const ends = [2, 3].map(i => { env = under(base, c, i === 2); const own = run((s[i] ?? []).slice(1)); return { own, env } })
        out.push(['if', c, ...ends.map((e, i) => [i ? 'else' : 'then', ...e.own]).slice(0, s.length - 2)])
        for (const e of ends) for (let x = e.env; x && x !== base; x = x.up) if (!x.cell.of) names.add(x.name)
        env = base
        for (const name of names) {
          const j = cell(null, base, null), a = find(name, ends[0].env), b = find(name, ends[1].env)
          j.cond = cond; j.a = a; j.b = b
          env = bind(name, a && b ? j : unknown(), env)
        }
      } else if (s[0] === 'loop') {
        // (a trip finds what the one before it left, and so does what follows the loop)
        const own = new Set()
        walkAst(s, { enter: n => { if (n[0] === 'local.set') own.add(n[1]) } })
        const base = env, blur = () => { for (const name of own) env = bind(name, unknown(), env) }
        blur()
        out.push(looped(s, ['loop', ...run(s)]))
        env = base
        blur()
      } else if (s[0] === 'exit') {
        const c = made(bare(s[1]), env), d = decided(c, env)
        if (d !== false) out.push(['exit', c])
        env = under(env, c, false)
      } else out.push(made(s, env))
    }
    return out
  }
  let out = run(list)
  // what nothing reads, and what that alone read
  for (let more = true; more;) {
    const read = new Set()
    for (const s of out) walkAst(s, { enter: n => { if (n[0] === 'local.get') read.add(n[1]) } })
    more = false
    const kept = (list) => list.filter(s => { const k = s[0] !== 'local.set' || read.has(s[1]) || outside?.has(s[1]); if (!k) more = true; return k })
      .map(s => s[0] === 'if' ? ['if', s[1], ...s.slice(2).map(a => [a[0], ...kept(a.slice(1))])] : s[0] === 'loop' ? looped(s, ['loop', ...kept(s.slice(1))]) : s)
      .filter(s => s[0] !== 'if' || s.slice(2).some(a => a.length > 1))
    out = kept(out)
  }
  return out
}
